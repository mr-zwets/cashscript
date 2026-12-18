import type { Script } from '@cashscript/utils';

export type ProofCostAnswer = 'yes' | 'no' | 'unconfirmed';

export interface ProofCostSummary {
  constantDelta?: number;
  maxDelta?: number;
  minDelta?: number;
  higher: ProofCostAnswer;
  lower: ProofCostAnswer;
}

export type ProofVerdict = 'exact' | 'conditional' | 'not-equivalent' | 'unknown' | 'unsupported';

export interface ProofOracleResult {
  verdict: ProofVerdict;
  assumptions: string[];
  cost?: ProofCostSummary;
  reason?: string;
  counterexample?: unknown;
}

export interface ProofOracleOptions {
  timeoutMs?: number;
  withCost?: boolean;
  functions?: Record<string, string>;
}

export type ProofOracle = (
  originalAsm: string,
  replacementAsm: string,
  options?: ProofOracleOptions,
) => Promise<ProofOracleResult>;

export type RewriteEngine = 'seed' | 'stack-synth' | 'peephole' | 'outliner';

export interface VerifiedRewrite {
  beforeAsm: string;
  afterAsm: string;
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  engine: RewriteEngine;
  verdict: 'exact';
  assumptions: [];
  costMinDelta?: number;
  costMaxDelta?: number;
  costHigher: 'no';
}

export interface CachedProofEntry {
  accepted: boolean;
  verdict: ProofVerdict;
  assumptions: string[];
  costMinDelta?: number;
  costMaxDelta?: number;
  costHigher?: ProofCostAnswer;
  reason?: string;
}

export interface AppliedRewrite {
  beforeAsm: string;
  afterAsm: string;
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  engine: RewriteEngine;
  count: number;
  costMinDelta?: number;
  costMaxDelta?: number;
}

export interface OutlinedSubroutineInfo {
  functionIdHex: string;
  bodyAsm: string;
  bodyBytes: number;
  occurrences: number;
  netBytesSaved: number;
  staticOpCostOverhead: number;
  kind: 'dedup' | 'chunk-outline';
  verdict: ProofVerdict;
}

export type SpliceScope = { kind: 'main' } | { kind: 'define'; idHex: string };

export type OutlineSpliceMeta =
  | {
      kind: 'dedup';
      removedIdHex: string;
      keptIdHex: string;
    }
  | {
      kind: 'chunk-outline';
      functionIdHex: string;
      functionIdNum?: number;
      bodyScript: Script;
      defineInsertAt: number;
      occurrences: Array<{ start: number; end: number }>;
    };

export interface ScriptSplice {
  scope: SpliceScope;
  start: number;
  deleteCount: number;
  insertCount: number;
  beforeOps: Script;
  afterOps: Script;
  outlineMeta?: OutlineSpliceMeta;
}

export interface SuperoptOptions {
  /**
   * When true, newly discovered candidates must be formally proved with `cashproof-ts`
   * (`verdict === 'exact'`, 0 assumptions, `cost.higher === 'no'`).
   * Defaults to true when `proofOracle`, `cashproofPath`, or `process.env.CASHPROOF_PATH` is available.
   */
  verifyWithCashproof?: boolean;
  /** Optional injected formal proof oracle (e.g. direct `prove` from `cashproof-ts`). */
  proofOracle?: ProofOracle;
  /** Optional filesystem path to a `cashproof-ts` checkout for live Z3 proofs. */
  cashproofPath?: string;
  /** Optional path to native `z3` binary (defaults to `process.env.Z3_BIN`). */
  z3Bin?: string;
  /** Per-query Z3 timeout in milliseconds (default 15_000). */
  timeoutMs?: number;
  /** Enable Engine A (exact stack-shuffle optimal synthesizer). Default true. */
  enableStackSynth?: boolean;
  /** Enable Engine B (general CashVM window superoptimizer). Default true. */
  enablePeephole?: boolean;
  /** Enable Engine C (`OP_DEFINE`/`OP_INVOKE` dedup & outliner). Default true. */
  enableOutliner?: boolean;
  /**
   * Enable the size-first Pareto track (`--superopt-outline`):
   * - Allows `OP_DEFINE`/`OP_INVOKE` chunk outlining (adds 1 function slot toward the 1,000-slot limit,
   *   +2 entry peak stack depth for the `OP_DEFINE` prologue, and positive BCH-2026 `opCost` overhead
   *   including the body-push charge).
   * - Enables leading `OP_DEFINE` deduplication under strict syntactic guards (alters the 1,000-slot limit).
   * Default false (strict mode: every rewrite is bidirectional failure-equivalent with `opCost(after) <= opCost(before)`).
   */
  allowOutlineCostOverhead?: boolean;
  /** Minimum chunk byte length for `OP_DEFINE` outlining (default 6). */
  minOutlineBytes?: number;
  /** Maximum byte length for Engine A BFS target sequences (default 6). */
  maxStackSearchBytes?: number;
  /** Maximum logical stack-op window length for Engine A BFS (default 10). */
  maxStackWindowOps?: number;
  /** Maximum window length (in script elements) for Engine B peephole search (default 7). */
  maxPeepholeWindowOps?: number;
  /** Maximum fixpoint outer iterations (default 8). */
  maxIterations?: number;
  /** Recursively superoptimize inside `OP_DEFINE` function bodies (default true). */
  recurseIntoDefinedFunctions?: boolean;
  /** Optional shared proof cache across multiple superoptimize calls. */
  rewriteCache?: Map<string, CachedProofEntry>;
  /** Existing function table (hex id -> hex body) when optimizing a function body. */
  existingFunctions?: Record<string, string>;
}

export interface SuperoptResult {
  script: Script;
  asm: string;
  bytecode: Uint8Array;
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  opsBefore: number;
  opsAfter: number;
  appliedRewrites: AppliedRewrite[];
  outlinedSubroutines: OutlinedSubroutineInfo[];
  splices: ScriptSplice[];
  verifiedByOracle: number;
  cacheHits: number;
}
