// The solver interface. Terms are built with the z3-solver wasm bindings (which also decide the small queries of the
// unit and oracle tests); every verification query is written out as SMT-LIB text and decided by an external native z3
// process, one process per query. A query that does not come back with exactly `sat` or `unsat` is never a verdict.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { init, type Context } from 'z3-solver';

/** The Z3 context, pinned to a single name so every expression of the package is interoperable. */
export type Z3 = Context<'main'>;
/** A Z3 integer expression in the context. */
export type Num = ReturnType<Z3['Int']['const']>;
/** A Z3 boolean expression in the context. */
export type Bool = ReturnType<Z3['Bool']['const']>;
/** A solver instance in the context. */
export type Z3Solver = InstanceType<Z3['Solver']>;

// Memoised on `process`: the wasm build allocates a WebAssembly.Memory that is never freed, so Z3 boots at most once
// per process. vitest resets the module registry between test files, which a module-level memo would not survive.
const CONTEXT_KEY = '__cashscript_verification_z3_context__';
type ProcessWithZ3 = NodeJS.Process & { [CONTEXT_KEY]?: Promise<Z3> };

/**
 * The shared Z3 context. `enable_concurrent_dec_ref` is required: the bindings drop references from a garbage-collection
 * finalizer on the main thread while `check()` runs in a worker thread, and the Z3 API is not thread-safe.
 */
export async function getContext(): Promise<Z3> {
  const holder = process as ProcessWithZ3;
  holder[CONTEXT_KEY] ??= init().then(({ Context, Z3: lowLevel }) => {
    const context = Context('main');
    lowLevel.enable_concurrent_dec_ref(context.ptr);
    return context;
  });
  return holder[CONTEXT_KEY];
}

/**
 * A wasm solver for the small queries of the tests. Everything the model emits is linear integer arithmetic over
 * booleans, so the logic is pinned to QF_LIA; the default auto-configuration was observed to stall on these problems.
 */
export function newSolver(z3: Z3): Z3Solver {
  const solver = new z3.Solver('QF_LIA');
  solver.set('arith.solver', 2);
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
  | { verdict: 'sat'; model: Map<string, string>; file: string; ms: number }
  | { verdict: 'unsat'; file: string; ms: number }
  | { verdict: 'unknown'; reason: string; file: string; ms: number };

/** The verdict of a run: the first token of z3's output, and nothing else will do. */
export function readVerdict(stdout: string): 'sat' | 'unsat' | 'unknown' | 'timeout' | null {
  const first = stdout.trimStart().split(/\s+/, 1)[0];
  if (first === 'sat' || first === 'unsat' || first === 'unknown' || first === 'timeout') return first;
  return null;
}

/** What a finished process reported, before interpretation. */
export interface ProcessOutcome {
  stdout: string;
  exitCode: number | null;
  killed: boolean;
  spawnError?: string;
}

/**
 * Interpret a finished z3 process. A non-zero exit is tolerated only when stdout carries a negative verdict: a
 * `(get-model)` after an unsat `(check-sat)` is an error z3 reports with exit code 1, and that run decided the query.
 * A `sat` that also failed is never accepted (its model may be truncated), and a killed process never is.
 */
export function interpretOutcome(
  outcome: ProcessOutcome,
): { verdict: 'sat'; stdout: string } | { verdict: 'unsat' } | { verdict: 'unknown'; reason: string } {
  if (outcome.spawnError !== undefined) return { verdict: 'unknown', reason: `z3 did not run: ${outcome.spawnError}` };
  if (outcome.killed) return { verdict: 'unknown', reason: 'timeout (the z3 process was stopped)' };
  const verdict = readVerdict(outcome.stdout);
  if (verdict === null) {
    return { verdict: 'unknown', reason: `z3 gave no verdict: ${firstLine(outcome.stdout) || '<no output>'}` };
  }
  if (verdict === 'timeout') return { verdict: 'unknown', reason: 'timeout' };
  if (verdict === 'unknown') return { verdict: 'unknown', reason: 'z3 answered unknown' };
  if (outcome.exitCode !== 0 && verdict === 'sat') {
    return { verdict: 'unknown', reason: `z3 answered sat but exited with code ${outcome.exitCode}` };
  }
  if (verdict === 'unsat') return { verdict: 'unsat' };
  return { verdict: 'sat', stdout: outcome.stdout };
}

function firstLine(text: string): string {
  return text.trim().split('\n', 1)[0].slice(0, 300);
}

let queryCounter = 0;
let defaultDirectory: string | undefined;

/** Write a query to its `.smt2` file and return the path. */
export function writeQuery(text: string, label: string, smtDir?: string): string {
  const directory = smtDir ?? (defaultDirectory ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cashscript-verify-')));
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(
    directory,
    `${String(++queryCounter).padStart(4, '0')}-${label.replace(/[^A-Za-z0-9_.-]+/g, '_')}.smt2`,
  );
  fs.writeFileSync(file, text);
  return file;
}

/** The z3 executable to run: the option, else `Z3_BIN`, else `z3` on the PATH. */
export function z3Binary(options: Pick<NativeSolverOptions, 'bin'>): string {
  return options.bin ?? process.env.Z3_BIN ?? 'z3';
}

/** Whether a usable native z3 is available (`z3 -version` runs and names itself). */
export async function probeZ3(options: Pick<NativeSolverOptions, 'bin'> = {}): Promise<string | null> {
  const outcome = await runProcess(z3Binary(options), ['-version'], 20_000);
  if (outcome.spawnError !== undefined || outcome.killed) return null;
  return /Z3 version/i.test(outcome.stdout) ? outcome.stdout.trim() : null;
}

/**
 * Decide an SMT-LIB query (declarations and assertions, without `check-sat`) in a native z3 process and, when it is
 * satisfiable, bring back the model as a `constant name -> value` map.
 */
export async function decideNative(text: string, label: string, options: NativeSolverOptions): Promise<Decision> {
  const seconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  const file = writeQuery(`(set-logic QF_LIA)\n${text}\n(check-sat)\n(get-model)\n`, label, options.smtDir);
  const started = Date.now();
  const args = [...(options.prefixArgs ?? []), `-T:${seconds}`, '-smt2', file];
  // The process limit backs up z3's own: a run that does not stop by itself is killed, and that is never a verdict
  const outcome = await runProcess(z3Binary(options), args, options.timeoutMs + 15_000);
  const ms = Date.now() - started;
  const result = interpretOutcome(outcome);
  if (result.verdict === 'unknown') return { verdict: 'unknown', reason: result.reason, file, ms };
  if (result.verdict === 'unsat') return { verdict: 'unsat', file, ms };
  return { verdict: 'sat', model: parseModel(result.stdout), file, ms };
}

function runProcess(bin: string, args: string[], timeoutMs: number): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1 << 28, windowsHide: true }, (error, stdout) => {
      if (error === null) {
        resolve({ stdout, exitCode: 0, killed: false });
        return;
      }
      const failure = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
      if (typeof failure.code === 'string') {
        resolve({ stdout: '', exitCode: null, killed: false, spawnError: `${failure.code} (${bin})` });
        return;
      }
      resolve({ stdout: stdout ?? '', exitCode: failure.code ?? null, killed: failure.killed === true });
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
