import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type AuthenticationProgramCommon,
  type AuthenticationProgramStateBch2026,
  type AuthenticationVirtualMachine,
  binToHex,
  createInstructionSetBch2026,
  createVirtualMachine,
  encodeDataPush,
  flattenBinArray,
  hexToBin,
  OpcodesBch,
  type Operation,
  type ResolvedTransactionCommon,
} from '@bitauth/libauth';
import { asmToBytecode, asmToScript, Op, scriptToBytecode } from '@cashscript/utils';
import type { CachedProofEntry, ProofOracle, ProofOracleOptions, ProofOracleResult, VerifiedRewrite } from './types.js';

export interface ConcreteOutcome {
  failed: boolean;
  error?: string;
  stack: string[];
  alt: string[];
  functions: Array<[string, string]>;
  cost: number;
}

const CLEAN_STACK_RE =
  /completed evaluation with an unexpected number of items on the stack|Unsuccessful evaluation: completed with a non-truthy value on top of the stack/;

function chargeFunctionBody(
  define: Operation<AuthenticationProgramStateBch2026>,
): Operation<AuthenticationProgramStateBch2026> {
  return (state) => {
    const bodyLength = state.stack.at(-2)?.length ?? 0;
    const { functionCount } = state;
    const { stackPushedBytes } = state.metrics;
    const nextState = define(state);
    if (nextState.functionCount > functionCount) {
      const charged = nextState.metrics.stackPushedBytes - stackPushedBytes;
      nextState.metrics.stackPushedBytes += Math.max(bodyLength - charged, 0);
    }
    return nextState;
  };
}

type Bch2026Vm = AuthenticationVirtualMachine<
  ResolvedTransactionCommon,
  AuthenticationProgramCommon,
  AuthenticationProgramStateBch2026
>;

function buildBch2026Vm(): Bch2026Vm {
  const instructionSet = createInstructionSetBch2026<AuthenticationProgramStateBch2026>(true);
  return createVirtualMachine({
    ...instructionSet,
    operations: {
      ...instructionSet.operations,
      [OpcodesBch.OP_DEFINE]: chargeFunctionBody(instructionSet.operations[OpcodesBch.OP_DEFINE]!),
    },
  });
}

let cachedVm: Bch2026Vm | undefined;

function getBch2026Vm(): Bch2026Vm {
  if (!cachedVm) {
    cachedVm = buildBch2026Vm();
  }
  return cachedVm;
}

const UNLOCK_PADDING = encodeDataPush(new Uint8Array(1_600));

function buildSetupBytecode(stack: Uint8Array[], alt: Uint8Array[], functions?: Record<string, string>): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(Op.OP_DROP)];
  if (functions) {
    for (const [idHex, bodyHex] of Object.entries(functions)) {
      parts.push(encodeDataPush(hexToBin(bodyHex)), encodeDataPush(hexToBin(idHex)), Uint8Array.of(Op.OP_DEFINE));
    }
  }
  for (const item of alt) {
    parts.push(encodeDataPush(item), Uint8Array.of(Op.OP_TOALTSTACK));
  }
  for (const item of stack) {
    parts.push(encodeDataPush(item));
  }
  return flattenBinArray(parts);
}

function evaluateLockingBytecode(lockingBytecode: Uint8Array): {
  state: AuthenticationProgramStateBch2026;
  error?: string;
} {
  const vm = getBch2026Vm();
  const states = vm.debug({
    inputIndex: 0,
    sourceOutputs: [{ lockingBytecode, valueSatoshis: 10_000n }],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [
        {
          outpointIndex: 0,
          outpointTransactionHash: new Uint8Array(32),
          sequenceNumber: 0,
          unlockingBytecode: UNLOCK_PADDING,
        },
      ],
      outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
    },
  });
  const failed = states.find((s) => s.error && !CLEAN_STACK_RE.test(s.error));
  return { state: states.at(-1)!, error: failed?.error };
}

export function runConcreteFragment(
  asm: string,
  stack: Uint8Array[],
  alt: Uint8Array[] = [],
  functions?: Record<string, string>,
): ConcreteOutcome {
  const setup = buildSetupBytecode(stack, alt, functions);
  const fragment = asm.trim() === '' ? new Uint8Array() : asmToBytecode(asm);
  const baseline = evaluateLockingBytecode(setup);
  const { state, error } = evaluateLockingBytecode(flattenBinArray([setup, fragment]));
  const fnEntries = Object.entries((state.functionTable ?? {}) as Record<string, Uint8Array>).map(
    ([id, body]): [string, string] => [id, binToHex(body)],
  );
  fnEntries.sort((a, b) => a[0].localeCompare(b[0]));
  return {
    failed: error !== undefined,
    error,
    stack: state.stack.map(binToHex),
    alt: state.alternateStack.map(binToHex),
    functions: fnEntries,
    cost: state.metrics.operationCost - baseline.state.metrics.operationCost,
  };
}

interface AdversarialCase {
  stack: Uint8Array[];
  alt: Uint8Array[];
}

function buildAdversarialCorpus(): AdversarialCase[] {
  const edgePool: Uint8Array[] = [
    new Uint8Array(), // 0 / empty
    Uint8Array.of(0x00), // non-minimal zero
    Uint8Array.of(0x80), // negative zero
    Uint8Array.of(0x01), // 1
    Uint8Array.of(0x81), // -1
    Uint8Array.of(0x02), // 2
    Uint8Array.of(0x7f), // 127
    Uint8Array.of(0x00, 0x80), // -32768 / non-minimal edge
    Uint8Array.of(0x01, 0x00), // non-minimal 1
    Uint8Array.of(0x05),
    Uint8Array.of(0xab, 0xcd, 0xef, 0x12, 0x34),
    Uint8Array.of(0x10, 0x27),
  ];

  const cases: AdversarialCase[] = [];

  // Rich adversarial stacks run FIRST so fail-fast kills >99.5% of invalid candidates on case #0.
  // Both `ADVERSARIAL_CORPUS` (used with custom function tables) and `getPrebuiltCorpus()` share this exact order.
  // Targeted adversarial 8-item stacks covering edge numbers, zeros, signs, blobs
  const targeted: Uint8Array[][] = [
    [
      new Uint8Array(),
      Uint8Array.of(0x00),
      Uint8Array.of(0x80),
      Uint8Array.of(0x01),
      Uint8Array.of(0x81),
      Uint8Array.of(0x02),
      Uint8Array.of(0x7f),
      Uint8Array.of(0x00, 0x80),
    ],
    [
      Uint8Array.of(0x05),
      Uint8Array.of(0x05),
      Uint8Array.of(0x02),
      Uint8Array.of(0x02),
      Uint8Array.of(0x01),
      Uint8Array.of(0x01),
      new Uint8Array(),
      new Uint8Array(),
    ],
    [
      Uint8Array.of(0xab, 0xcd, 0xef, 0x01, 0x02, 0x03),
      Uint8Array.of(0x01, 0x02),
      Uint8Array.of(0x04),
      Uint8Array.of(0x81),
      Uint8Array.of(0x00),
      Uint8Array.of(0x80),
      Uint8Array.of(0x03),
      Uint8Array.of(0x02),
    ],
    [
      Uint8Array.of(0x11, 0x22, 0x33, 0x44, 0x55),
      Uint8Array.of(0x66, 0x77),
      Uint8Array.of(0x88, 0x99, 0xaa),
      Uint8Array.of(0xbb),
      Uint8Array.of(0xcc, 0xdd),
      Uint8Array.of(0xee),
      Uint8Array.of(0x01, 0x00),
      Uint8Array.of(0xff, 0x00),
    ],
    [
      Uint8Array.of(0x0a),
      Uint8Array.of(0x09),
      Uint8Array.of(0x08),
      Uint8Array.of(0x07),
      Uint8Array.of(0x06),
      Uint8Array.of(0x05),
      Uint8Array.of(0x04),
      Uint8Array.of(0x03),
    ],
    // Divide-by-zero / negative split / out-of-bounds split / boolean truthiness
    [
      Uint8Array.of(0x01, 0x02, 0x03, 0x04),
      Uint8Array.of(0x05),
      Uint8Array.of(0x02),
      Uint8Array.of(0x81),
      Uint8Array.of(0x01),
      Uint8Array.of(0x00),
      Uint8Array.of(0x80),
      new Uint8Array(),
    ],
    // Non-minimal second item + minimal top item (catches unsound OP_SWAP OP_BIN2NUM OP_ADD -> OP_ADD)
    [
      Uint8Array.of(0x01),
      Uint8Array.of(0x02),
      Uint8Array.of(0x03),
      Uint8Array.of(0x04),
      Uint8Array.of(0x05),
      Uint8Array.of(0x06),
      Uint8Array.of(0x01, 0x00),
      Uint8Array.of(0x05),
    ],
  ];

  for (const stack of targeted) {
    cases.push({ stack, alt: [] });
  }

  // Non-empty altstack cases (including non-minimal numbers on main stack so OP_FROMALTSTACK anchors can't hide OP_BIN2NUM drops)
  cases.push({
    stack: [Uint8Array.of(1), Uint8Array.of(2), Uint8Array.of(3), Uint8Array.of(4)],
    alt: [Uint8Array.of(0xaa), Uint8Array.of(0xbb)],
  });
  cases.push({
    stack: [Uint8Array.of(0x01), Uint8Array.of(0x02), Uint8Array.of(0x05), Uint8Array.of(0x01, 0x00)],
    alt: [Uint8Array.of(0xaa)],
  });

  // Large-item stress stacks to catch BCH-2026 byte-copy opCost regressions (OP_3DUP, OP_2ROT, etc.)
  const bigA = new Uint8Array(400).fill(0x41);
  const bigB = new Uint8Array(350).fill(0x42);
  const small = Uint8Array.of(0x01);
  cases.push({
    stack: [small, small, small, small, small, bigA],
    alt: [bigB],
  });
  cases.push({
    stack: [bigA, bigB, small, small, small, small],
    alt: [small],
  });
  cases.push({
    stack: [small, bigA, small, bigB, small, small],
    alt: [],
  });

  // Deterministic pseudo-random fuzz stacks (including deeper 12-item stacks for deep picks/rolls)
  let seed = 0x5eed1234;
  const nextRand = (mod: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % mod;
  };
  for (let i = 0; i < 8; i += 1) {
    const stack = Array.from({ length: 12 }, () => {
      const idx = nextRand(edgePool.length + 2);
      if (idx < edgePool.length) return edgePool[idx];
      return Uint8Array.from({ length: 1 + nextRand(16) }, () => nextRand(256));
    });
    cases.push({ stack, alt: i % 2 === 0 ? [Uint8Array.of(i + 1)] : [] });
  }

  // Shallow depths 0..18 to catch underflow differences up to deep OP_PICK / OP_ROLL indices
  for (let depth = 0; depth <= 18; depth += 1) {
    cases.push({
      stack: Array.from({ length: depth }, (_, i) => edgePool[(i + 3) % edgePool.length]),
      alt: [],
    });
  }

  return cases;
}

const ADVERSARIAL_CORPUS: AdversarialCase[] = buildAdversarialCorpus();

interface PrebuiltCorpusCase {
  setup: Uint8Array;
  baselineCost: number;
}

let cachedPrebuiltCorpus: PrebuiltCorpusCase[] | undefined;

function getPrebuiltCorpus(): PrebuiltCorpusCase[] {
  if (!cachedPrebuiltCorpus) {
    cachedPrebuiltCorpus = ADVERSARIAL_CORPUS.map((c) => {
      const setup = buildSetupBytecode(c.stack, c.alt);
      const baseline = evaluateLockingBytecode(setup);
      return { setup, baselineCost: baseline.state.metrics.operationCost };
    });
  }
  return cachedPrebuiltCorpus;
}

function runConcretePrebuilt(fragment: Uint8Array, prebuilt: PrebuiltCorpusCase): ConcreteOutcome {
  const { state, error } = evaluateLockingBytecode(flattenBinArray([prebuilt.setup, fragment]));
  const fnEntries = Object.entries((state.functionTable ?? {}) as Record<string, Uint8Array>).map(
    ([id, body]): [string, string] => [id, binToHex(body)],
  );
  fnEntries.sort((a, b) => a[0].localeCompare(b[0]));
  return {
    failed: error !== undefined,
    error,
    stack: state.stack.map(binToHex),
    alt: state.alternateStack.map(binToHex),
    functions: fnEntries,
    cost: state.metrics.operationCost - prebuilt.baselineCost,
  };
}

export function sameConcreteOutcome(a: ConcreteOutcome, b: ConcreteOutcome): boolean {
  if (a.failed !== b.failed) return false;
  if (a.failed) return true;
  if (a.stack.length !== b.stack.length || a.alt.length !== b.alt.length || a.functions.length !== b.functions.length) {
    return false;
  }
  for (let i = 0; i < a.stack.length; i += 1) {
    if (a.stack[i] !== b.stack[i]) return false;
  }
  for (let i = 0; i < a.alt.length; i += 1) {
    if (a.alt[i] !== b.alt[i]) return false;
  }
  for (let i = 0; i < a.functions.length; i += 1) {
    if (a.functions[i][0] !== b.functions[i][0] || a.functions[i][1] !== b.functions[i][1]) return false;
  }
  return true;
}

export interface FingerprintCheckOptions {
  requireNonRegressingCost?: boolean;
  functions?: Record<string, string>;
}

/**
 * Stage 1 fast differential filter on libauth's BCH_2026_05 VM.
 * Requires exact bidirectional failure + output stack/altstack/function-table equality
 * across the entire adversarial corpus (and non-regressing concrete opCost when enabled).
 */
export function matchesOnAdversarialCorpus(
  originalAsm: string,
  candidateAsm: string,
  options: FingerprintCheckOptions = {},
): boolean {
  const requireCost = options.requireNonRegressingCost ?? true;
  const effectiveFunctions =
    options.functions &&
    Object.keys(options.functions).length > 0 &&
    (needsFunctionTable(originalAsm) || needsFunctionTable(candidateAsm))
      ? options.functions
      : undefined;
  const hasFns = effectiveFunctions !== undefined;
  if (!hasFns) {
    const corpus = getPrebuiltCorpus();
    const origFrag = originalAsm.trim() === '' ? new Uint8Array() : asmToBytecode(originalAsm);
    const candFrag = candidateAsm.trim() === '' ? new Uint8Array() : asmToBytecode(candidateAsm);
    for (const prebuilt of corpus) {
      const orig = runConcretePrebuilt(origFrag, prebuilt);
      const cand = runConcretePrebuilt(candFrag, prebuilt);
      if (!sameConcreteOutcome(orig, cand)) return false;
      if (requireCost && !orig.failed && cand.cost > orig.cost) return false;
    }
    return true;
  }
  for (const testCase of ADVERSARIAL_CORPUS) {
    const orig = runConcreteFragment(originalAsm, testCase.stack, testCase.alt, options.functions);
    const cand = runConcreteFragment(candidateAsm, testCase.stack, testCase.alt, options.functions);
    if (!sameConcreteOutcome(orig, cand)) return false;
    if (requireCost && !orig.failed && cand.cost > orig.cost) return false;
  }
  return true;
}

export function fingerprintFragment(asm: string, functions?: Record<string, string>): ConcreteOutcome[] {
  const hasFns = functions !== undefined && Object.keys(functions).length > 0 && needsFunctionTable(asm);
  if (!hasFns) {
    const frag = asm.trim() === '' ? new Uint8Array() : asmToBytecode(asm);
    return getPrebuiltCorpus().map((prebuilt) => runConcretePrebuilt(frag, prebuilt));
  }
  return ADVERSARIAL_CORPUS.map((testCase) => runConcreteFragment(asm, testCase.stack, testCase.alt, functions));
}

export function matchesFingerprint(
  expected: ConcreteOutcome[],
  candidateAsm: string,
  options: FingerprintCheckOptions = {},
): boolean {
  const requireCost = options.requireNonRegressingCost ?? true;
  const expectedHasFns = expected.some((o) => !o.failed && o.functions.length > 0);
  const hasFns =
    options.functions !== undefined &&
    Object.keys(options.functions).length > 0 &&
    (expectedHasFns || needsFunctionTable(candidateAsm));
  if (!hasFns) {
    const corpus = getPrebuiltCorpus();
    const candFrag = candidateAsm.trim() === '' ? new Uint8Array() : asmToBytecode(candidateAsm);
    for (let i = 0; i < corpus.length; i += 1) {
      const orig = expected[i];
      const cand = runConcretePrebuilt(candFrag, corpus[i]);
      if (!sameConcreteOutcome(orig, cand)) return false;
      if (requireCost && !orig.failed && cand.cost > orig.cost) return false;
    }
    return true;
  }
  for (let i = 0; i < ADVERSARIAL_CORPUS.length; i += 1) {
    const testCase = ADVERSARIAL_CORPUS[i];
    const orig = expected[i];
    const cand = runConcreteFragment(candidateAsm, testCase.stack, testCase.alt, options.functions);
    if (!sameConcreteOutcome(orig, cand)) return false;
    if (requireCost && !orig.failed && cand.cost > orig.cost) return false;
  }
  return true;
}

export interface CashproofOracleConfig {
  cashproofPath?: string;
  z3Bin?: string;
  timeoutMs?: number;
}

/**
 * Builds an optional ProofOracle backed by an external `cashproof-ts` checkout.
 * Keeps `cashc` completely buildable without `cashproof-ts` installed:
 * attempts dynamic import first, falling back to `tsx src/cli.ts prove --format json`.
 */
export function createCashproofOracle(config: CashproofOracleConfig = {}): ProofOracle | undefined {
  const cpPath = config.cashproofPath ?? process.env.CASHPROOF_PATH;
  if (!cpPath || !fs.existsSync(cpPath)) return undefined;

  const z3Bin = config.z3Bin ?? process.env.Z3_BIN;
  const defaultTimeout = config.timeoutMs ?? 15_000;

  let loadedProveFn:
    | ((orig: string, repl: string, opts?: Record<string, unknown>) => Promise<ProofOracleResult>)
    | null
    | undefined;

  const tryLoadDirect = async (): Promise<typeof loadedProveFn> => {
    if (loadedProveFn !== undefined) return loadedProveFn;
    // Do not mutate global `process.env.Z3_BIN`. If the caller requested a custom `z3Bin`
    // that differs from `process.env.Z3_BIN`, fall through to the subprocess fallback where
    // `Z3_BIN` is passed cleanly in the child process's isolated `env`.
    if (config.z3Bin && config.z3Bin !== process.env.Z3_BIN) {
      loadedProveFn = null;
      return loadedProveFn;
    }
    const candidates = [path.join(cpPath, 'dist', 'prove.js'), path.join(cpPath, 'src', 'prove.ts')];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const mod = (await import(pathToFileURL(candidate).href)) as {
          prove?: (orig: string, repl: string, opts?: Record<string, unknown>) => Promise<ProofOracleResult>;
        };
        if (typeof mod.prove === 'function') {
          loadedProveFn = mod.prove;
          return loadedProveFn;
        }
      } catch {
        // Direct import unavailable (e.g. plain Node loading TS with .js specifiers) — fall back to CLI subprocess
      }
    }
    loadedProveFn = null;
    return loadedProveFn;
  };

  return async (
    originalAsm: string,
    replacementAsm: string,
    options: ProofOracleOptions = {},
  ): Promise<ProofOracleResult> => {
    const timeoutMs = options.timeoutMs ?? defaultTimeout;
    const direct = await tryLoadDirect();
    if (direct) {
      return direct(originalAsm, replacementAsm, {
        timeoutMs,
        withCost: options.withCost ?? true,
        ...(options.functions ? { functions: options.functions } : {}),
      });
    }

    // Subprocess fallback: `tsx src/cli.ts prove "<orig>" "<repl>" --format json`
    // Note: cashproof-ts `prove` computes cost bounds by default (no `--with-cost` flag).
    const tsxBin = path.join(cpPath, 'node_modules', '.bin', 'tsx');
    const cliEntry = path.join(cpPath, 'src', 'cli.ts');
    const cmd = fs.existsSync(tsxBin) ? tsxBin : 'tsx';
    const args = [cliEntry, 'prove', originalAsm, replacementAsm, '--format', 'json', '--timeout', String(timeoutMs)];
    if (options.functions && Object.keys(options.functions).length > 0) {
      args.push('--functions', JSON.stringify(options.functions));
    }

    const killTimeoutMs = timeoutMs + 5_000;
    return new Promise<ProofOracleResult>((resolve) => {
      let settled = false;
      const child = spawn(cmd, args, {
        cwd: cpPath,
        env: { ...process.env, ...(z3Bin ? { Z3_BIN: z3Bin } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (result: ProofOracleResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({
          verdict: 'unknown',
          assumptions: [],
          reason: `cashproof subprocess timed out after ${killTimeoutMs}ms`,
        });
      }, killTimeoutMs);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        finish({ verdict: 'unknown', assumptions: [], reason: `cashproof spawn failed: ${err.message}` });
      });
      child.on('close', (code) => {
        if (code !== 0) {
          finish({
            verdict: 'unknown',
            assumptions: [],
            reason: `cashproof exited with code ${code}: ${stderr.trim().slice(0, 300)}`,
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as ProofOracleResult;
          finish(parsed);
        } catch (err) {
          finish({
            verdict: 'unknown',
            assumptions: [],
            reason: `invalid cashproof JSON: ${(err as Error).message}`,
          });
        }
      });
    });
  };
}

function needsFunctionTable(asm: string): boolean {
  return asm.includes('OP_INVOKE') || asm.includes('OP_DEFINE');
}

export function cacheKey(
  beforeAsm: string,
  afterAsm: string,
  functions?: Record<string, string>,
  requireNonRegressingCost: boolean = true,
): string {
  const useFns =
    functions && Object.keys(functions).length > 0 && (needsFunctionTable(beforeAsm) || needsFunctionTable(afterAsm));
  const fnPart = useFns
    ? `|fn:${Object.entries(functions)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, v]) => `${k}=${v}`)
        .join(',')}`
    : '';
  const costPart = requireNonRegressingCost ? '' : '|cost:any';
  return `${beforeAsm} => ${afterAsm}${fnPart}${costPart}`;
}

export class VerificationGate {
  public readonly cache: Map<string, CachedProofEntry>;
  private readonly seedMap: Map<string, VerifiedRewrite>;
  private readonly oracle?: ProofOracle;
  private readonly timeoutMs: number;
  public verifiedByOracle = 0;
  public cacheHits = 0;

  constructor(options: {
    oracle?: ProofOracle;
    seedRewrites?: VerifiedRewrite[];
    cache?: Map<string, CachedProofEntry>;
    timeoutMs?: number;
  }) {
    this.oracle = options.oracle;
    this.cache = options.cache ?? new Map<string, CachedProofEntry>();
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.seedMap = new Map<string, VerifiedRewrite>();
    for (const rule of options.seedRewrites ?? []) {
      this.seedMap.set(cacheKey(rule.beforeAsm, rule.afterAsm), rule);
    }
  }

  public hasOracle(): boolean {
    return this.oracle !== undefined;
  }

  /**
   * Verifies a candidate rewrite `(beforeAsm -> afterAsm)` through:
   *  1. Cache lookup (`< 1 ms`)
   *  2. Pre-verified Z3 seed library lookup (`< 1 ms`)
   *  3. Stage 1 adversarial BCH-2026 libauth filter
   *  4. Stage 2 formal Z3 proof via `cashproof-ts` (`verdict === 'exact'`, 0 assumptions, `cost.higher === 'no'`)
   */
  public async verify(
    beforeAsm: string,
    afterAsm: string,
    options: {
      requireNonRegressingCost?: boolean;
      functions?: Record<string, string>;
      skipStage1?: boolean;
    } = {},
  ): Promise<CachedProofEntry> {
    const requireCost = options.requireNonRegressingCost ?? true;
    const effectiveFunctions =
      options.functions &&
      Object.keys(options.functions).length > 0 &&
      (needsFunctionTable(beforeAsm) || needsFunctionTable(afterAsm))
        ? options.functions
        : undefined;
    const key = cacheKey(beforeAsm, afterAsm, effectiveFunctions, requireCost);

    const cached = this.cache.get(key);
    if (cached) {
      this.cacheHits += 1;
      return cached;
    }

    // Check pre-proved Z3 seed library (only when no custom functions override; seeds satisfy cost.higher === 'no')
    if (!effectiveFunctions) {
      const seed = this.seedMap.get(cacheKey(beforeAsm, afterAsm));
      if (seed) {
        const entry: CachedProofEntry = {
          accepted: true,
          verdict: 'exact',
          assumptions: [],
          costMinDelta: seed.costMinDelta,
          costMaxDelta: seed.costMaxDelta,
          costHigher: 'no',
        };
        this.cache.set(key, entry);
        this.cacheHits += 1;
        return entry;
      }
    }

    // Stage 1: fast BCH-2026 adversarial differential test
    if (!options.skipStage1) {
      const passedStage1 = matchesOnAdversarialCorpus(beforeAsm, afterAsm, {
        requireNonRegressingCost: requireCost,
        functions: effectiveFunctions,
      });
      if (!passedStage1) {
        const rejected: CachedProofEntry = {
          accepted: false,
          verdict: 'not-equivalent',
          assumptions: [],
          reason: 'rejected by Stage 1 BCH-2026 adversarial differential corpus',
        };
        this.cache.set(key, rejected);
        return rejected;
      }
    }

    // Stage 2: formal Z3 proof via cashproof-ts
    if (!this.oracle) {
      const unproved: CachedProofEntry = {
        accepted: false,
        verdict: 'unknown',
        assumptions: [],
        reason: 'no formal proof oracle configured (only pre-verified seed rules accepted)',
      };
      this.cache.set(key, unproved);
      return unproved;
    }

    const proof = await this.oracle(beforeAsm, afterAsm, {
      timeoutMs: this.timeoutMs,
      withCost: requireCost,
      functions: effectiveFunctions,
    });
    this.verifiedByOracle += 1;

    const costOk =
      !requireCost || (proof.cost !== undefined && proof.cost.higher === 'no' && (proof.cost.maxDelta ?? 0) <= 0);
    const accepted = proof.verdict === 'exact' && proof.assumptions.length === 0 && costOk;

    const entry: CachedProofEntry = {
      accepted,
      verdict: proof.verdict,
      assumptions: proof.assumptions,
      costMinDelta: proof.cost?.minDelta ?? proof.cost?.constantDelta,
      costMaxDelta: proof.cost?.maxDelta ?? proof.cost?.constantDelta,
      costHigher: proof.cost?.higher,
      reason: accepted
        ? undefined
        : (proof.reason ??
          (proof.verdict !== 'exact'
            ? `verdict=${proof.verdict} assumptions=[${proof.assumptions.join(',')}]`
            : `cost.higher=${proof.cost?.higher ?? 'missing'} maxDelta=${proof.cost?.maxDelta ?? '?'}`)),
    };
    this.cache.set(key, entry);
    return entry;
  }
}

export function asmByteSize(asm: string): number {
  const trimmed = asm.trim();
  if (trimmed === '') return 0;
  return scriptToBytecode(asmToScript(trimmed)).length;
}
