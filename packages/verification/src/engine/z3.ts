// The solver interface. Terms and SMT-LIB2 scripts are built in pure TypeScript (`smt.ts`) with zero WASM overhead;
// verification queries and `SmtSolver.check()` run against the native `z3` binary (via persistent `z3 -in` workers or
// one-shot processes), falling back to lazily-loaded `z3-solver` WASM only when no native `z3` binary is installed.
// A query that does not come back with exactly `sat` or `unsat` is never a verdict.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  createSmtContext,
  serializeSmtChunk,
  type SmtBool,
  type SmtCheckBackend,
  type SmtCheckResult,
  type SmtChunk,
  type SmtContext,
  type SmtInt,
  type SmtLogic,
  type SmtModel,
  type SmtOptimize,
  type SmtSolver,
} from './smt.js';

/** The pure-TS SMT context used to build expressions across the package. */
export type Z3 = SmtContext;
/** An integer expression in the SMT context. */
export type Num = SmtInt;
/** A boolean expression in the SMT context. */
export type Bool = SmtBool;
/** A solver instance in the SMT context. */
export type Z3Solver = SmtSolver;
export type { SmtChunk, SmtLogic, SmtModel, SmtOptimize };

const CONTEXT_KEY = '__cashscript_verification_smt_context__';
const WASM_LOADED_KEY = '__cashscript_verification_z3_wasm_loaded__';
const WASM_CONTEXT_KEY = '__cashscript_verification_z3_wasm_context__';
const NATIVE_POOLS_KEY = '__cashscript_verification_native_solver_pools__';

export interface WasmZ3FuncDecl {
  arity(): number;
  name(): string | number;
}

export interface WasmZ3Interp {
  sexpr?(): string;
  toString(): string;
}

export interface WasmZ3Model {
  decls(): WasmZ3FuncDecl[];
  getInterp(decl: WasmZ3FuncDecl): WasmZ3Interp | null | undefined;
}

type WasmZ3Context = {
  Solver: new (logic?: string) => {
    set(key: string, value: string | number | boolean): void;
    fromString(smt: string): void;
    check(): Promise<'sat' | 'unsat' | 'unknown'>;
    model(): WasmZ3Model;
  };
  Optimize: new () => {
    set(key: string, value: string | number | boolean): void;
    fromString(smt: string): void;
    check(): Promise<'sat' | 'unsat' | 'unknown'>;
    model(): WasmZ3Model;
  };
};

/** Extract 0-ary constant interpretations from a `z3-solver` WASM `Model` into the canonical `name -> value` map. */
export function extractWasmModel(model: WasmZ3Model): Map<string, string> {
  const result = new Map<string, string>();
  for (const decl of model.decls()) {
    if (decl.arity() !== 0) continue;
    const interp = model.getInterp(decl);
    if (interp === null || interp === undefined) continue;
    const rawName = String(decl.name());
    const name = rawName.startsWith('|') && rawName.endsWith('|') && rawName.length >= 2 ? rawName.slice(1, -1) : rawName;
    const rawVal = (typeof interp.sexpr === 'function' ? interp.sexpr() : interp.toString()).trim();
    const negMatch = /^\(\s*-\s*(\d+)\s*\)$/.exec(rawVal);
    result.set(name, negMatch ? `-${negMatch[1]}` : rawVal);
  }
  return result;
}

type ProcessWithSmt = NodeJS.Process & {
  [CONTEXT_KEY]?: Z3;
  [WASM_LOADED_KEY]?: boolean;
  [WASM_CONTEXT_KEY]?: Promise<WasmZ3Context>;
  [NATIVE_POOLS_KEY]?: Map<string, Z3WorkerPool>;
};

/** Returns true iff the `z3-solver` WASM fallback has been loaded in this process. */
export function isWasmLoaded(): boolean {
  return (process as ProcessWithSmt)[WASM_LOADED_KEY] === true;
}

const DEFAULT_SOLVER_CHECK_TIMEOUT_MS = 30_000;

function getNativeSolverPool(logic: SmtLogic): Z3WorkerPool {
  const holder = process as ProcessWithSmt;
  holder[NATIVE_POOLS_KEY] ??= new Map<string, Z3WorkerPool>();
  const bin = z3Binary({});
  const key = `${bin}::${logic}`;
  let pool = holder[NATIVE_POOLS_KEY].get(key);
  if (!pool) {
    pool = new Z3WorkerPool({
      bin,
      concurrency: 2,
      logic,
      idleTimeoutMs: 500,
    });
    holder[NATIVE_POOLS_KEY].set(key, pool);
  }
  return pool;
}

async function getWasmContextFallback(): Promise<WasmZ3Context> {
  const holder = process as ProcessWithSmt;
  holder[WASM_LOADED_KEY] = true;
  holder[WASM_CONTEXT_KEY] ??= import('z3-solver')
    .then(({ init }) => init())
    .then(({ Context, Z3: lowLevel }) => {
      const context = Context('main');
      lowLevel.enable_concurrent_dec_ref(context.ptr);
      return context as unknown as WasmZ3Context;
    })
    .catch((error) => {
      delete holder[WASM_CONTEXT_KEY];
      throw error;
    });
  return holder[WASM_CONTEXT_KEY];
}

function formatNativeOptionValue(value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (/^[A-Za-z0-9_.-]+$/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function normalizeNativeOptions(options: ReadonlyMap<string, string | number | boolean>): {
  timeoutMs: number;
  setOptionLines: string[];
  mutatesGlobalState: boolean;
} {
  let timeoutMs = DEFAULT_SOLVER_CHECK_TIMEOUT_MS;
  const setOptionLines: string[] = [];
  let mutatesGlobalState = false;
  for (const [rawKey, value] of options) {
    const cleanKey = rawKey.startsWith(':') ? rawKey.slice(1) : rawKey;
    if (cleanKey === 'timeout' && typeof value === 'number' && Number.isFinite(value) && value > 0) {
      timeoutMs = value;
      continue;
    }
    // Map z3-solver's short solver-local parameter names (e.g. `arith.solver`) to SMT-LIB2 module-qualified names.
    const smtKey = cleanKey.startsWith('arith.') ? `smt.${cleanKey}` : cleanKey;
    if (!(smtKey === 'smt.arith.solver' && value === 2)) {
      mutatesGlobalState = true;
    }
    setOptionLines.push(`(set-option :${smtKey} ${formatNativeOptionValue(value)})`);
  }
  return { timeoutMs, setOptionLines, mutatesGlobalState };
}

async function checkOptimizeNative(script: string, timeoutMs: number, setOptionLines: string[]): Promise<SmtCheckResult> {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const prefix = setOptionLines.length > 0 ? `${setOptionLines.join('\n')}\n` : '';
  const file = writeQuery(`${prefix}${script}\n(check-sat)\n(get-model)\n`, 'smt-optimize');
  try {
    const outcome = await runProcess(z3Binary({}), [`-T:${seconds}`, '-smt2', file], timeoutMs + 15_000);
    const result = interpretOutcome(outcome);
    if (result.verdict === 'sat') return { verdict: 'sat', model: parseModel(result.stdout) };
    if (result.verdict === 'unsat') return { verdict: 'unsat' };
    return { verdict: 'unknown' };
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

const defaultCheckBackend: SmtCheckBackend = {
  async check({ logic, script, options, optimize }): Promise<SmtCheckResult> {
    if (await supportsInteractiveZ3()) {
      const { timeoutMs, setOptionLines, mutatesGlobalState } = normalizeNativeOptions(options);
      if (optimize) {
        return checkOptimizeNative(script, timeoutMs, setOptionLines);
      }
      const pool = getNativeSolverPool(logic);
      const decision = await pool.withSession(async (session) => {
        if (setOptionLines.length > 0) session.send(`${setOptionLines.join('\n')}\n`);
        if (script.length > 0) session.send(`${script}\n`);
        const res = await session.checkSat(timeoutMs, true);
        // `(set-option ...)` is global across `(pop 1)`, so discard the worker if non-default options were mutated.
        if (mutatesGlobalState) session.discard();
        return res;
      });
      if (decision.verdict === 'sat') return { verdict: 'sat', model: decision.model };
      if (decision.verdict === 'unsat') return { verdict: 'unsat' };
      return { verdict: 'unknown' };
    }
    const wasmCtx = await getWasmContextFallback();
    const solver = optimize ? new wasmCtx.Optimize() : new wasmCtx.Solver(logic);
    for (const [key, value] of options) solver.set(key, value);
    if (script.length > 0) solver.fromString(script);
    const verdict = await solver.check();
    if (verdict === 'sat') {
      return { verdict: 'sat', model: extractWasmModel(solver.model()) };
    }
    return { verdict };
  },
};

/**
 * The shared pure-TS SMT context. Constructing expressions and serializing SMT-LIB2 runs entirely in TypeScript with
 * zero WASM boot; `.check()` routes through the native `z3` binary whenever installed.
 */
export async function getContext(): Promise<Z3> {
  const holder = process as ProcessWithSmt;
  holder[CONTEXT_KEY] ??= createSmtContext(defaultCheckBackend);
  return holder[CONTEXT_KEY];
}

/**
 * A solver for unit/oracle queries and SMT-LIB serialization. Logic defaults to `QF_LIA` (linear integer arithmetic
 * over booleans) and uses native `z3` when available, falling back to lazy `z3-solver` WASM otherwise.
 */
export function newSolver(z3: Z3, logic: 'QF_LIA' | 'QF_NIA' = 'QF_LIA'): Z3Solver {
  const solver = new z3.Solver(logic);
  if (logic === 'QF_LIA') solver.set('arith.solver', 2);
  return solver;
}

/** Sum a list of integer expressions (0 for the empty list). */
export function sum(z3: Z3, terms: Num[]): Num {
  return terms.reduce<Num>((acc, term) => acc.add(term), z3.Int.val(0));
}

/** How many of the conditions hold. */
export function countIf(z3: Z3, conditions: Bool[]): Num {
  return sum(
    z3,
    conditions.map((condition) => z3.If(condition, z3.Int.val(1), z3.Int.val(0))),
  );
}

/** Disjunction (false for the empty list). */
export function any(z3: Z3, conditions: Bool[]): Bool {
  if (conditions.length === 0) return z3.Bool.val(false);
  if (conditions.length === 1) return conditions[0];
  return z3.Or(...conditions);
}

/** Conjunction (true for the empty list). */
export function all(z3: Z3, conditions: Bool[]): Bool {
  if (conditions.length === 0) return z3.Bool.val(true);
  if (conditions.length === 1) return conditions[0];
  return z3.And(...conditions);
}

// ---- the native decision procedure ----

/** Where the native z3 is and how long a query may take. */
export interface NativeSolverOptions {
  /** Path to the z3 executable; defaults to `Z3_BIN`, then `z3` on the PATH. */
  bin?: string;
  /** Per-query limit in milliseconds. */
  timeoutMs: number;
  /** SMT-LIB logic to declare; defaults to `'QF_LIA'`. Use `'QF_NIA'` for nonlinear integer arithmetic. */
  logic?: 'QF_LIA' | 'QF_NIA';
  /** Directory the `.smt2` query files are written to; defaults to a fresh temporary directory per process. */
  smtDir?: string;
  /** Test hook: arguments placed before `-smt2 <file>` (a stub solver run through node). */
  prefixArgs?: string[];
}

/**
 * The outcome of one query. `unknown` covers everything that is not a decision: z3 answering `unknown`, its own
 * timeout, the process being killed, and a run that produced no verdict at all (`reason` says which). Callers must
 * treat it as "not decided", never as `unsat`.
 */
export type Decision =
  | { verdict: 'sat'; model: Map<string, string>; file?: string; ms: number }
  | { verdict: 'unsat'; file?: string; ms: number }
  | { verdict: 'unknown'; reason: string; file?: string; ms: number };

/** The verdict of a run: the first token of z3's output, and nothing else will do. */
export function readVerdict(stdout: string): 'sat' | 'unsat' | 'unknown' | 'timeout' | null {
  const first = stdout.trimStart().split(/\s+/, 1)[0];
  if (first === 'sat' || first === 'unsat' || first === 'unknown' || first === 'timeout') return first;
  return null;
}

/** What a finished process reported, before interpretation. */
export interface ProcessOutcome {
  stdout: string;
  stderr?: string;
  exitCode: number | null;
  signal?: string | null;
  killed: boolean;
  spawnError?: string;
}

/**
 * Interpret a finished z3 process. A non-zero exit is tolerated only when stdout carries `unsat` with exit code 1 and
 * no signal: a `(get-model)` after an unsat `(check-sat)` is an error z3 reports with exit code 1, and that run
 * decided the query. A `sat` that also failed, or any killed/signalled process, is never accepted.
 */
export function interpretOutcome(
  outcome: ProcessOutcome,
): { verdict: 'sat'; stdout: string } | { verdict: 'unsat' } | { verdict: 'unknown'; reason: string } {
  if (outcome.spawnError !== undefined) return { verdict: 'unknown', reason: `z3 did not run: ${outcome.spawnError}` };
  if (outcome.killed || (outcome.signal !== undefined && outcome.signal !== null)) {
    return {
      verdict: 'unknown',
      reason: outcome.killed ? 'timeout (the z3 process was stopped)' : `z3 terminated by signal ${outcome.signal}`,
    };
  }
  const verdict = readVerdict(outcome.stdout);
  if (verdict === null) {
    const detail = firstLine(outcome.stdout) || firstLine(outcome.stderr ?? '') || '<no output>';
    return { verdict: 'unknown', reason: `z3 gave no verdict: ${detail}` };
  }
  if (verdict === 'timeout') return { verdict: 'unknown', reason: 'timeout' };
  if (verdict === 'unknown') return { verdict: 'unknown', reason: 'z3 answered unknown' };
  if (outcome.exitCode !== 0 && verdict === 'sat') {
    return { verdict: 'unknown', reason: `z3 answered sat but exited with code ${outcome.exitCode}` };
  }
  if (verdict === 'unsat') {
    if (outcome.exitCode !== 0 && outcome.exitCode !== 1) {
      return { verdict: 'unknown', reason: `z3 answered unsat but exited with code ${outcome.exitCode}` };
    }
    return { verdict: 'unsat' };
  }
  return { verdict: 'sat', stdout: outcome.stdout };
}

function firstLine(text: string): string {
  return text.trim().split('\n', 1)[0].slice(0, 300);
}

let queryCounter = 0;

/** Write a query to its `.smt2` file inside `smtDir` (or a fresh temp directory if omitted) and return the path. */
export function writeQuery(text: string, label: string, smtDir?: string): string {
  const ephemeral = smtDir === undefined;
  const directory = ephemeral ? fs.mkdtempSync(path.join(os.tmpdir(), 'cashscript-verify-')) : path.resolve(smtDir);
  try {
    fs.mkdirSync(directory, { recursive: true });
    const slug = label.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 120);
    const file = path.join(directory, `${String(++queryCounter).padStart(4, '0')}-${slug}.smt2`);
    fs.writeFileSync(file, text);
    return file;
  } catch (error) {
    if (ephemeral) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** The z3 executable to run: the option, else `Z3_BIN`, else `z3` on the PATH. */
export function z3Binary(options: Pick<NativeSolverOptions, 'bin'>): string {
  return options.bin ?? process.env.Z3_BIN ?? 'z3';
}

const MIN_Z3_MAJOR = 4;
const MIN_Z3_MINOR = 12;

/** Whether a usable native z3 (>= 4.12) is available (`z3 -version` exits 0 and reports its version). */
export async function probeZ3(options: Pick<NativeSolverOptions, 'bin'> = {}): Promise<string | null> {
  const outcome = await runProcess(z3Binary(options), ['-version'], 20_000);
  if (outcome.spawnError !== undefined || outcome.killed || outcome.exitCode !== 0) return null;
  const match = /Z3 version\s+(\d+)\.(\d+)/i.exec(outcome.stdout);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < MIN_Z3_MAJOR || (major === MIN_Z3_MAJOR && minor < MIN_Z3_MINOR)) return null;
  return outcome.stdout.trim();
}

/**
 * Decide an SMT-LIB query (declarations and assertions, without `check-sat`) in a native z3 process and, when it is
 * satisfiable, bring back the model as a `constant name -> value` map.
 */
export async function decideNative(text: string, label: string, options: NativeSolverOptions): Promise<Decision> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, got ${options.timeoutMs}`);
  }
  const seconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  const keepFile = options.smtDir !== undefined;
  const logic = options.logic ?? 'QF_LIA';
  const file = writeQuery(`(set-logic ${logic})\n${text}\n(check-sat)\n(get-model)\n`, label, options.smtDir);
  const started = Date.now();
  const args = [...(options.prefixArgs ?? []), `-T:${seconds}`, '-smt2', file];
  try {
    // The process limit backs up z3's own: a run that does not stop by itself is killed, and that is never a verdict
    const outcome = await runProcess(z3Binary(options), args, options.timeoutMs + 15_000);
    const ms = Date.now() - started;
    const result = interpretOutcome(outcome);
    const saved = keepFile ? { file } : {};
    if (result.verdict === 'unknown') return { verdict: 'unknown', reason: result.reason, ...saved, ms };
    if (result.verdict === 'unsat') return { verdict: 'unsat', ...saved, ms };
    return { verdict: 'sat', model: parseModel(result.stdout), ...saved, ms };
  } finally {
    if (!keepFile) fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

function runProcess(bin: string, args: string[], timeoutMs: number): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1 << 28, windowsHide: true }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ stdout, stderr, exitCode: 0, signal: null, killed: false });
        return;
      }
      const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string; signal?: string | null };
      if (typeof failure.code === 'string') {
        resolve({
          stdout: '',
          stderr: stderr ?? '',
          exitCode: null,
          signal: null,
          killed: false,
          spawnError: `${failure.code} (${bin})`,
        });
        return;
      }
      resolve({
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        exitCode: failure.code ?? null,
        signal: failure.signal ?? null,
        killed: failure.killed === true,
      });
    });
  });
}

/** Parse z3's `(define-fun name () Sort value)` model output into a name -> value map. */
export function parseModel(text: string): Map<string, string> {
  const model = new Map<string, string>();
  const definition = /\(define-fun\s+(\|[^|]*\||[^\s()]+)\s*\(\s*\)\s*(?:Int|Bool)\s+/g;
  for (let match = definition.exec(text); match !== null; match = definition.exec(text)) {
    const end = closingParenthesis(text, definition.lastIndex);
    const raw = text.slice(definition.lastIndex, end).trim();
    const name = match[1].startsWith('|') ? match[1].slice(1, -1) : match[1];
    // negative integers come back as `(- 5)`
    model.set(name, /^\(\s*-\s*\d+\s*\)$/.test(raw) ? `-${raw.replace(/[^\d]/g, '')}` : raw);
  }
  return model;
}

function closingParenthesis(text: string, from: number): number {
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    const char = text[at];
    if (char === '(') depth += 1;
    else if (char === ')') {
      if (depth === 0) return at;
      depth -= 1;
    }
  }
  return text.length;
}

// ---- incremental SMT-LIB chunks & persistent `z3 -in` worker pool ----

/** Split SMT-LIB text (e.g. from `solver.toString()`) into top-level declarations and assertions. */
export function splitSmtChunk(text: string): SmtChunk {
  const decls = new Map<string, string>();
  const asserts: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    i = skipWsAndComments(text, i);
    if (i >= n) break;
    if (text[i] !== '(') {
      const start = i;
      while (i < n && text[i] !== '\n') i += 1;
      const line = text.slice(start, i).trim();
      if (line.length > 0) asserts.push(line);
      continue;
    }
    const start = i;
    i = scanBalancedSexpr(text, i);
    const form = text.slice(start, i);
    const declMatch = /^\(declare-(?:fun|const)\s+(\|[^|]*\||[^\s()]+)/.exec(form);
    if (declMatch) {
      const rawName = declMatch[1];
      const name = rawName.startsWith('|') ? rawName.slice(1, -1) : rawName;
      decls.set(name, form);
    } else {
      asserts.push(form);
    }
  }
  const assertsStr = asserts.join('\n');
  let bytes = Buffer.byteLength(assertsStr, 'utf8');
  for (const decl of decls.values()) bytes += Buffer.byteLength(decl, 'utf8') + 1;
  return { decls, asserts: assertsStr, bytes };
}

function skipWsAndComments(text: string, from: number): number {
  let i = from;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
    } else if (ch === ';') {
      while (i < n && text[i] !== '\n') i += 1;
    } else {
      break;
    }
  }
  return i;
}

function scanBalancedSexpr(text: string, from: number): number {
  let i = from;
  const n = text.length;
  let depth = 0;
  let inString = false;
  let inQuotedSym = false;
  while (i < n) {
    const ch = text[i];
    if (inString) {
      if (ch === '"') {
        if (i + 1 < n && text[i + 1] === '"') i += 2;
        else {
          inString = false;
          i += 1;
        }
      } else {
        i += 1;
      }
    } else if (inQuotedSym) {
      if (ch === '|') inQuotedSym = false;
      i += 1;
    } else if (ch === ';') {
      while (i < n && text[i] !== '\n') i += 1;
    } else if (ch === '"') {
      inString = true;
      i += 1;
    } else if (ch === '|') {
      inQuotedSym = true;
      i += 1;
    } else if (ch === '(') {
      depth += 1;
      i += 1;
    } else if (ch === ')') {
      depth -= 1;
      i += 1;
      if (depth === 0) break;
    } else {
      i += 1;
    }
  }
  return i;
}

/** Serialize SMT `Bool` assertions directly into a reusable `SmtChunk` with deduplicable declarations and compact `(let ...)` sharing. */
export function toSmtChunk(_z3: Z3, assertions: Bool[], _logic: 'QF_LIA' | 'QF_NIA' = 'QF_LIA'): SmtChunk {
  return serializeSmtChunk(assertions);
}

/** Combine multiple `SmtChunk`s into a single standalone SMT-LIB body (declarations deduplicated, no logic/check-sat). */
export function combineSmtChunks(chunks: ReadonlyArray<SmtChunk>): string {
  const decls = new Map<string, string>();
  const asserts: string[] = [];
  for (const chunk of chunks) {
    for (const [sym, decl] of chunk.decls) {
      if (!decls.has(sym)) decls.set(sym, decl);
    }
    if (chunk.asserts.length > 0) asserts.push(chunk.asserts);
  }
  const parts: string[] = [];
  if (decls.size > 0) parts.push([...decls.values()].join('\n'));
  if (asserts.length > 0) parts.push(asserts.join('\n'));
  return parts.join('\n');
}

const probeCache = new Map<string, Promise<string | null>>();

/** Cached `probeZ3` per binary path so interactive capability detection runs at most once per process. */
export function probeZ3Cached(options: Pick<NativeSolverOptions, 'bin'> = {}): Promise<string | null> {
  const bin = z3Binary(options);
  let cached = probeCache.get(bin);
  if (!cached) {
    cached = probeZ3({ bin }).then((version) => {
      if (version === null) probeCache.delete(bin);
      return version;
    });
    probeCache.set(bin, cached);
  }
  return cached;
}

/** Whether the configured solver binary is a real native Z3 (>= 4.12) supporting persistent `-in` sessions. */
export async function supportsInteractiveZ3(
  options: Pick<NativeSolverOptions, 'bin' | 'prefixArgs'> = {},
): Promise<boolean> {
  if (options.prefixArgs !== undefined && options.prefixArgs.length > 0) return false;
  return (await probeZ3Cached(options)) !== null;
}

/** Options for a persistent incremental `z3 -in` worker pool. */
export interface Z3PoolOptions {
  /** Path to the z3 executable; defaults to `Z3_BIN`, then `z3` on the PATH. */
  bin?: string;
  /** Test hook: arguments placed before `-in`. */
  prefixArgs?: string[];
  /** Maximum number of concurrent persistent `z3 -in` workers. */
  concurrency: number;
  /** SMT-LIB logic declared at worker startup (default: `'QF_LIA'`). */
  logic?: 'QF_LIA' | 'QF_NIA';
  /** Base SMT-LIB script loaded once per worker at frame depth 0 (declarations + assertions). */
  baseScript?: string;
  /** Maximum time in ms allowed for loading `baseScript` when spawning a worker (default: 60_000). */
  initTimeoutMs?: number;
  /** Idle time in ms before an unused worker exits cleanly (default: 2000; 0 disables auto-reap). */
  idleTimeoutMs?: number;
}

/** An exclusive handle to one persistent `z3 -in` worker inside a pushed query frame. */
export interface Z3Session {
  /** Send raw SMT-LIB declarations/assertions (without `check-sat`) to the current frame. */
  send(smt: string): void;
  /** Push `levels` assertion stack frames (default: 1). */
  push(levels?: number): void;
  /** Pop `levels` assertion stack frames (default: 1; cannot pop below the query's root frame). */
  pop(levels?: number): void;
  /**
   * Run `(check-sat)` with per-query `timeoutMs` (and `(get-model)` when `sat` and `wantModel !== false`).
   * On any timeout, `unknown`, error, or unexpected exit, the underlying worker is immediately killed and marked
   * broken so no stale state can ever leak across queries.
   */
  checkSat(timeoutMs: number, wantModel?: boolean): Promise<Decision>;
  /** True if the worker died, timed out, or was discarded; callers must not continue asserting into it. */
  readonly broken: boolean;
  /** Explicitly poison and kill this worker so it is not reused. */
  discard(): void;
}

/**
 * Tracks declared symbol names across `(push)`/`(pop)` scopes on a `Z3Session` so incremental chunks
 * never emit duplicate `(declare-fun ...)` commands in the same scope and cleanly re-declare after `(pop)`.
 */
export class FrameEmitter {
  private readonly session: Z3Session;
  private readonly baseDeclared: ReadonlySet<string>;
  private readonly scopes: Set<string>[] = [new Set()];
  private sentBytes = 0;

  constructor(session: Z3Session, baseDeclared: ReadonlySet<string> = new Set()) {
    this.session = session;
    this.baseDeclared = baseDeclared;
  }

  private isDeclared(sym: string): boolean {
    if (this.baseDeclared.has(sym)) return true;
    for (const scope of this.scopes) {
      if (scope.has(sym)) return true;
    }
    return false;
  }

  /** Push a nested frame on both the Z3 session and the declaration tracker. */
  push(): void {
    this.session.push(1);
    this.scopes.push(new Set());
  }

  /** Pop the top nested frame on both the Z3 session and the declaration tracker. */
  pop(): void {
    if (this.scopes.length <= 1) throw new Error('FrameEmitter: cannot pop root query scope');
    this.session.pop(1);
    this.scopes.pop();
  }

  /** Emit all undeclared symbols and assertions of `chunk` into the current scope. Returns bytes sent. */
  emitChunk(chunk: SmtChunk): number {
    const top = this.scopes[this.scopes.length - 1];
    const parts: string[] = [];
    for (const [sym, decl] of chunk.decls) {
      if (!this.isDeclared(sym)) {
        top.add(sym);
        parts.push(decl);
      }
    }
    if (chunk.asserts.length > 0) parts.push(chunk.asserts);
    if (parts.length === 0) return 0;
    const text = `${parts.join('\n')}\n`;
    this.session.send(text);
    const bytes = Buffer.byteLength(text, 'utf8');
    this.sentBytes += bytes;
    return bytes;
  }

  /** Total bytes emitted via this emitter since construction (or last `takeSentBytes()`). */
  takeSentBytes(): number {
    const n = this.sentBytes;
    this.sentBytes = 0;
    return n;
  }
}

const activeWorkerProcesses = new Set<ChildProcess>();
let processExitHookInstalled = false;

function registerWorkerProcess(child: ChildProcess): void {
  activeWorkerProcesses.add(child);
  if (!processExitHookInstalled) {
    processExitHookInstalled = true;
    process.once('exit', () => {
      for (const proc of activeWorkerProcesses) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore already-exited processes
        }
      }
      activeWorkerProcesses.clear();
    });
  }
}

function unregisterWorkerProcess(child: ChildProcess): void {
  activeWorkerProcesses.delete(child);
}

type WaitResult = { ok: true; lines: string[] } | { ok: false; reason: string };

interface SentinelWaiter {
  sentinel: string;
  lines: string[];
  resolve: (result: WaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RefableStream {
  ref?: () => void;
  unref?: () => void;
}

class Z3Worker {
  private readonly child: ChildProcess;
  private readonly nonce = Math.random().toString(36).slice(2, 10);
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private seq = 0;
  private lineBuffer = '';
  private pendingLines: string[] = [];
  private stderrTail = '';
  private writeBuffer: string[] = [];
  private waiter: SentinelWaiter | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private exitReason: string | null = null;
  broken = false;
  closed = false;

  constructor(bin: string, prefixArgs: string[]) {
    this.child = spawn(bin, [...prefixArgs, '-in'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    registerWorkerProcess(this.child);

    this.child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      this.markDead(`z3 stdin error: ${error.code ?? error.message}`);
    });
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.handleStdout(this.stdoutDecoder.write(chunk));
    });
    this.child.stdout?.on('end', () => {
      const tail = this.stdoutDecoder.end();
      if (tail.length > 0) this.handleStdout(tail);
    });
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + this.stderrDecoder.write(chunk)).slice(-4096);
    });
    this.child.stderr?.on('end', () => {
      const tail = this.stderrDecoder.end();
      if (tail.length > 0) this.stderrTail = (this.stderrTail + tail).slice(-4096);
    });
    this.child.on('error', (error: NodeJS.ErrnoException) => {
      const code = error.code ?? error.message;
      this.markDead(`z3 did not run: ${code} (${bin})`);
    });
    this.child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      unregisterWorkerProcess(this.child);
      const reason =
        signal !== null
          ? `z3 terminated by signal ${signal}`
          : code !== null && code !== 0
            ? `z3 exited unexpectedly with code ${code}`
            : 'z3 exited unexpectedly';
      this.markDead(reason);
    });
  }

  private markDead(reason: string): void {
    this.clearIdleTimer();
    this.broken = true;
    this.closed = true;
    this.exitReason ??= reason;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve({ ok: false, reason: this.exitReason });
    }
  }

  private handleStdout(text: string): void {
    this.lineBuffer += text;
    let nl = this.lineBuffer.indexOf('\n');
    while (nl !== -1) {
      const raw = this.lineBuffer.slice(0, nl);
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (this.waiter !== null) {
        if (line.trim() === this.waiter.sentinel) {
          const w = this.waiter;
          this.waiter = null;
          clearTimeout(w.timer);
          w.resolve({ ok: true, lines: w.lines });
        } else {
          this.waiter.lines.push(line);
        }
      } else {
        this.pendingLines.push(line);
      }
      nl = this.lineBuffer.indexOf('\n');
    }
  }

  private nextSentinel(tag: string): string {
    this.seq += 1;
    return `__CS_Z3_${tag}_${this.nonce}_${this.seq}__`;
  }

  enqueue(text: string): void {
    if (this.broken || this.closed || text.length === 0) return;
    this.writeBuffer.push(text);
  }

  private flush(): void {
    if (this.broken || this.closed || this.writeBuffer.length === 0) return;
    const payload = this.writeBuffer.join('');
    this.writeBuffer.length = 0;
    try {
      this.child.stdin?.write(payload);
    } catch (error) {
      this.markDead(`z3 write failed: ${(error as Error).message}`);
    }
  }

  private waitForSentinel(sentinel: string, timeoutMs: number): Promise<WaitResult> {
    const lines: string[] = [];
    while (this.pendingLines.length > 0) {
      const line = this.pendingLines.shift() as string;
      if (line.trim() === sentinel) return Promise.resolve({ ok: true, lines });
      lines.push(line);
    }
    if (this.exitReason !== null) {
      return Promise.resolve({ ok: false, reason: this.exitReason });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter?.sentinel !== sentinel) return;
        this.waiter = null;
        this.kill('timeout (the z3 process was stopped)');
        resolve({ ok: false, reason: 'timeout (the z3 process was stopped)' });
      }, timeoutMs);
      this.waiter = { sentinel, lines, resolve, timer };
    });
  }

  async init(logic: 'QF_LIA' | 'QF_NIA', baseScript: string | undefined, initTimeoutMs: number): Promise<boolean> {
    const sentinel = this.nextSentinel('INIT');
    this.enqueue(`(set-logic ${logic})\n`);
    if (baseScript && baseScript.length > 0) {
      this.enqueue(`${baseScript}\n`);
    }
    this.enqueue(`(echo "${sentinel}")\n`);
    this.flush();
    const res = await this.waitForSentinel(sentinel, initTimeoutMs);
    if (!res.ok) {
      this.kill(res.reason);
      return false;
    }
    const nonEmpty = res.lines.map((l) => l.trim()).filter((l) => l.length > 0);
    if (nonEmpty.length > 0) {
      this.kill(`z3 base initialization failed: ${nonEmpty[0].slice(0, 300)}`);
      return false;
    }
    return true;
  }

  async checkSat(timeoutMs: number, wantModel = true): Promise<Decision> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`timeoutMs must be a positive finite number, got ${timeoutMs}`);
    }
    const started = Date.now();
    if (this.broken || this.closed) {
      return { verdict: 'unknown', reason: this.exitReason ?? 'z3 worker is closed', ms: 0 };
    }
    const sentinel = this.nextSentinel('SAT');
    const softMs = Math.max(1, Math.round(timeoutMs));
    this.enqueue(`(set-option :timeout ${softMs})\n(check-sat)\n(echo "${sentinel}")\n`);
    this.flush();
    // Hard watchdog backs up Z3's internal :timeout so a hung solver is killed and never leaks state
    const res = await this.waitForSentinel(sentinel, timeoutMs + 5_000);
    if (!res.ok) {
      this.kill(res.reason);
      return { verdict: 'unknown', reason: res.reason, ms: Date.now() - started };
    }
    const nonEmpty = res.lines.map((l) => l.trim()).filter((l) => l.length > 0);
    if (nonEmpty.length === 0) {
      const detail = firstLine(this.stderrTail) || '<no output>';
      this.kill(`z3 gave no verdict: ${detail}`);
      return { verdict: 'unknown', reason: `z3 gave no verdict: ${detail}`, ms: Date.now() - started };
    }
    const errorLine = nonEmpty.find((l) => l.startsWith('(error') || l === 'unsupported');
    if (errorLine !== undefined) {
      const detail = errorLine.slice(0, 300);
      this.kill(`z3 reported error: ${detail}`);
      return { verdict: 'unknown', reason: `z3 reported error: ${detail}`, ms: Date.now() - started };
    }
    const verdict = nonEmpty.length === 1 ? readVerdict(nonEmpty[0]) : null;
    if (verdict === null) {
      const detail = nonEmpty[0].slice(0, 300);
      this.kill(`z3 gave no verdict: ${detail}`);
      return { verdict: 'unknown', reason: `z3 gave no verdict: ${detail}`, ms: Date.now() - started };
    }
    if (verdict === 'timeout' || verdict === 'unknown') {
      const reason = verdict === 'timeout' ? 'timeout' : 'z3 answered unknown';
      this.kill(reason);
      return { verdict: 'unknown', reason, ms: Date.now() - started };
    }
    if (verdict === 'unsat') {
      return { verdict: 'unsat', ms: Date.now() - started };
    }
    if (!wantModel) {
      return { verdict: 'sat', model: new Map(), ms: Date.now() - started };
    }
    const modelSentinel = this.nextSentinel('MODEL');
    this.enqueue(`(get-model)\n(echo "${modelSentinel}")\n`);
    this.flush();
    const modelRes = await this.waitForSentinel(modelSentinel, Math.max(10_000, timeoutMs));
    if (!modelRes.ok) {
      this.kill(modelRes.reason);
      return { verdict: 'unknown', reason: modelRes.reason, ms: Date.now() - started };
    }
    const modelErrorLine = modelRes.lines.map((l) => l.trim()).find((l) => l.startsWith('(error'));
    if (modelErrorLine !== undefined) {
      const detail = modelErrorLine.slice(0, 300);
      this.kill(`z3 model error: ${detail}`);
      return { verdict: 'unknown', reason: `z3 model error: ${detail}`, ms: Date.now() - started };
    }
    return { verdict: 'sat', model: parseModel(modelRes.lines.join('\n')), ms: Date.now() - started };
  }

  async popAndSync(levels: number): Promise<boolean> {
    if (this.broken || this.closed) return false;
    const sentinel = this.nextSentinel('POP');
    if (levels > 0) this.enqueue(`(pop ${levels})\n`);
    this.enqueue(`(echo "${sentinel}")\n`);
    this.flush();
    const res = await this.waitForSentinel(sentinel, 10_000);
    if (!res.ok || res.lines.some((l) => l.trim().length > 0)) {
      this.kill('z3 pop synchronization failed');
      return false;
    }
    return true;
  }

  setActive(): void {
    this.clearIdleTimer();
    this.child.ref();
    (this.child.stdin as RefableStream | null)?.ref?.();
    (this.child.stdout as RefableStream | null)?.ref?.();
    (this.child.stderr as RefableStream | null)?.ref?.();
  }

  setIdle(idleTimeoutMs: number, onReap: () => void): void {
    this.clearIdleTimer();
    this.child.unref();
    (this.child.stdin as RefableStream | null)?.unref?.();
    (this.child.stdout as RefableStream | null)?.unref?.();
    (this.child.stderr as RefableStream | null)?.unref?.();
    if (idleTimeoutMs > 0) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        onReap();
        void this.gracefulClose(false);
      }, idleTimeoutMs);
      this.idleTimer.unref();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  kill(reason = 'z3 worker terminated'): void {
    this.clearIdleTimer();
    this.broken = true;
    this.closed = true;
    this.exitReason ??= reason;
    if (this.waiter !== null) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve({ ok: false, reason: this.exitReason });
    }
    unregisterWorkerProcess(this.child);
    try {
      this.child.stdin?.destroy();
    } catch {
      // ignore
    }
    try {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill('SIGKILL');
      }
    } catch {
      // ignore
    }
  }

  gracefulClose(keepLoopAlive = true): Promise<void> {
    this.clearIdleTimer();
    this.broken = true;
    this.closed = true;
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      unregisterWorkerProcess(this.child);
      return Promise.resolve();
    }
    if (keepLoopAlive) this.child.ref();
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        unregisterWorkerProcess(this.child);
        resolve();
      };
      this.child.once('close', done);
      const forceTimer = setTimeout(() => {
        this.kill('z3 worker force-closed');
        done();
      }, 250);
      if (!keepLoopAlive) forceTimer.unref();
      try {
        this.child.stdin?.write('(exit)\n');
        this.child.stdin?.end();
      } catch {
        this.kill('z3 worker force-closed');
        done();
      }
    });
  }
}

/**
 * Pool of persistent incremental `z3 -in` worker processes sharing a pre-loaded base frame at stack depth 0.
 * Each `withSession` call runs inside a fresh `(push 1)` / `(pop 1)` frame; any timeout, error, or crash
 * immediately kills the worker so the next query spawns a clean process. Idle workers are unref'd and
 * automatically reaped after `idleTimeoutMs`, and `close()` terminates all workers immediately.
 */
export class Z3WorkerPool {
  private readonly bin: string;
  private readonly prefixArgs: string[];
  private readonly concurrency: number;
  private readonly logic: 'QF_LIA' | 'QF_NIA';
  private readonly baseScript: string | undefined;
  private readonly initTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly idleWorkers: Z3Worker[] = [];
  private readonly liveWorkers = new Set<Z3Worker>();
  private readonly waitQueue: (() => void)[] = [];
  private activeSlots = 0;
  private closed = false;

  constructor(options: Z3PoolOptions) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
      throw new RangeError(`concurrency must be a positive integer, got ${options.concurrency}`);
    }
    this.bin = z3Binary(options);
    this.prefixArgs = options.prefixArgs ?? [];
    this.concurrency = options.concurrency;
    this.logic = options.logic ?? 'QF_LIA';
    this.baseScript = options.baseScript;
    this.initTimeoutMs = options.initTimeoutMs ?? 60_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 2_000;
  }

  /** Number of worker processes currently alive in this pool. */
  get aliveCount(): number {
    let count = 0;
    for (const w of this.liveWorkers) {
      if (!w.closed) count += 1;
    }
    return count;
  }

  private acquireSlot(): Promise<void> {
    if (this.activeSlots < this.concurrency) {
      this.activeSlots += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
  }

  private releaseSlot(): void {
    const next = this.waitQueue.shift();
    if (next !== undefined) {
      next();
    } else {
      this.activeSlots -= 1;
    }
  }

  private async checkoutWorker(): Promise<Z3Worker> {
    while (this.idleWorkers.length > 0) {
      const candidate = this.idleWorkers.pop() as Z3Worker;
      if (!candidate.broken && !candidate.closed) {
        candidate.setActive();
        return candidate;
      }
      this.liveWorkers.delete(candidate);
      candidate.kill();
    }
    const worker = new Z3Worker(this.bin, this.prefixArgs);
    this.liveWorkers.add(worker);
    const ok = await worker.init(this.logic, this.baseScript, this.initTimeoutMs);
    if (!ok) {
      this.liveWorkers.delete(worker);
    }
    return worker;
  }

  /** Run `fn` on an exclusive persistent Z3 worker inside an isolated `(push 1)` / `(pop 1)` frame. */
  async withSession<T>(fn: (session: Z3Session) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Z3WorkerPool is closed');
    await this.acquireSlot();
    if (this.closed) {
      this.releaseSlot();
      throw new Error('Z3WorkerPool is closed');
    }
    let worker: Z3Worker | null = null;
    let depth = 0;
    let threw = false;
    try {
      worker = await this.checkoutWorker();
      if (this.closed) {
        throw new Error('Z3WorkerPool is closed');
      }
      if (!worker.broken && !worker.closed) {
        worker.enqueue('(push 1)\n');
        depth = 1;
      }
      const w = worker;
      const session: Z3Session = {
        send: (smt: string): void => {
          w.enqueue(smt);
        },
        push: (levels = 1): void => {
          if (levels <= 0) return;
          depth += levels;
          w.enqueue(`(push ${levels})\n`);
        },
        pop: (levels = 1): void => {
          if (levels <= 0) return;
          if (depth - levels < 1) throw new Error('Z3Session: cannot pop below query root frame');
          depth -= levels;
          w.enqueue(`(pop ${levels})\n`);
        },
        checkSat: (timeoutMs: number, wantModel = true): Promise<Decision> => w.checkSat(timeoutMs, wantModel),
        get broken(): boolean {
          return w.broken || w.closed;
        },
        discard: (): void => {
          w.kill('session discarded');
        },
      };
      return await fn(session);
    } catch (error) {
      threw = true;
      throw error;
    } finally {
      if (worker !== null) {
        if (threw || this.closed || worker.broken || worker.closed) {
          worker.kill();
          this.liveWorkers.delete(worker);
        } else {
          const synced = await worker.popAndSync(depth);
          if (!synced || this.closed) {
            worker.kill();
            this.liveWorkers.delete(worker);
          } else {
            const w = worker;
            w.setIdle(this.idleTimeoutMs, () => {
              const idx = this.idleWorkers.indexOf(w);
              if (idx !== -1) this.idleWorkers.splice(idx, 1);
              this.liveWorkers.delete(w);
            });
            this.idleWorkers.push(w);
          }
        }
      }
      this.releaseSlot();
    }
  }

  /** Shut down all worker processes cleanly and immediately. */
  async close(): Promise<void> {
    this.closed = true;
    const toClose = [...this.liveWorkers];
    this.idleWorkers.length = 0;
    this.liveWorkers.clear();
    await Promise.all(toClose.map((w) => w.gracefulClose()));
  }
}
