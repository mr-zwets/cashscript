// verify(): a kinds file in, a result out. Reads the kinds, generates the specification, builds the whole system at the
// bound, and composes the solver's verdicts into results.

import os from 'node:os';
import type { MatchMode } from '../engine/consensus.js';
import { buildSystem, type CutSite } from '../engine/script/wholeSystem.js';
import { getContext } from '../engine/z3.js';
import { generateSpecification, type GeneratorOptions } from '../kinds/generate.js';
import { readKindsFile, type SystemKinds } from '../kinds/kinds.js';
import type { Specification } from '../spec/spec.js';
import { compose, type FunctionInfo } from './compose.js';
import { makeZ3Decider } from './decider.js';
import { RESULT_SCHEMA_VERSION, boundText, type Bound, type PropertyResult, type VerificationResult } from './result.js';
import { loadContracts, makeUniverse } from './system.js';

export const DEFAULT_BOUND: Bound = { inputs: 10, outputs: 13 };
export const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_INPUTS = 32;

/** Consensus immutable-matching strategy for `verify` / `verifyKinds`. */
export type VerifyMatchMode = MatchMode | 'demand-driven';

export interface VerifyOptions {
  inputs?: number;
  outputs?: number;
  /** Path to the z3 executable (else `Z3_BIN`, else `z3` on the PATH). */
  z3?: string;
  /** Per-query limit in seconds. */
  timeoutSeconds?: number;
  /** Write the SMT-LIB queries to this directory without running a solver. */
  emitSmt?: string;
  /** Keep the decided queries in this directory (default: a temporary directory). */
  smtDir?: string;
  /** Native z3 processes at a time. */
  concurrency?: number;
  /** Allow importing `.js`/`.mjs`/`.cjs` artifact modules (executes code). Disabled by default. */
  allowJsArtifacts?: boolean;
  generator?: GeneratorOptions;
  /**
   * Free-slot guard for contracts that walk outputs from index `from` onward.
   * Throws `VerifyOptionError` if `outputs <= walksOutputs.from`, ensuring at least one unpinned output slot remains.
   */
  walksOutputs?: { from: number };
  /**
   * Assert that every site cut by capacity, `maxLoopIterations`, or path-budget appears in this allowlist
   * (matching either `Contract.fn@index` or `Contract.fn`). Throws `UnexpectedCutSiteError` if a new cut site appears.
   */
  expectedCutSites?: string[];
  /** Per-loop iteration limit passed to the symbolic interpreter. */
  maxLoopIterations?: number;
  /** Per-function path limit passed to the symbolic interpreter. */
  maxPathsPerFunction?: number;
  /**
   * Consensus immutable-matching encoding:
   * - `'full'`: full quadratic `matches[out][inp]` matrix + copy-counting on every query.
   * - `'copy-only'`: starts with copy-counting only; escalates a query to `'full'` if a `sat` model violates matching.
   * - `'tally-only'`: starts with token tallies only; escalates to `'full'` if a `sat` model violates matching.
   * - `'demand-driven'`: starts with `'tally-only'`, escalating `'tally-only' -> 'copy-only' -> 'full'` per query only
   *   when a `sat` model violates immutable matching (100% sound: `unsat` in any relaxed mode implies `unsat` in `'full'`).
   */
  matchMode?: VerifyMatchMode;
}

export class VerifyOptionError extends Error {}

export class UnexpectedCutSiteError extends Error {
  readonly unexpectedCutSites: CutSite[];
  readonly cutSites: CutSite[];
  constructor(unexpectedCutSites: CutSite[], allCutSites: CutSite[]) {
    const summary = unexpectedCutSites
      .map(
        (c) =>
          `${c.id} (${c.reason}${c.detail ? `: ${c.detail}` : c.reads.length > 0 ? `: reads ${c.reads.join(', ')}` : ''})`,
      )
      .join('; ');
    super(`unexpected cut site(s): ${summary}`);
    this.name = 'UnexpectedCutSiteError';
    this.unexpectedCutSites = unexpectedCutSites;
    this.cutSites = allCutSites;
  }
}

export async function verify(kindsFile: string, options: VerifyOptions = {}): Promise<VerificationResult> {
  const kinds = readKindsFile(kindsFile);
  return verifyKinds(kinds, options);
}

export async function verifyKinds(kinds: SystemKinds, options: VerifyOptions = {}): Promise<VerificationResult> {
  const started = Date.now();
  const bound = checkBound(options);
  const spec = generateSpecification(kinds, options.generator);
  const universe = makeUniverse(kinds);
  const contracts = await loadContracts(kinds, universe, { allowJsArtifacts: options.allowJsArtifacts });
  const z3 = await getContext();
  const requestedMode = options.matchMode ?? 'full';
  const initialMatchMode: MatchMode = requestedMode === 'demand-driven' ? 'tally-only' : requestedMode;
  const adversarialCategories = [...kinds.categories.values()]
    .filter((facts) => facts.adversarial)
    .map((facts) => universe.categoryId(facts.name));
  const built = buildSystem(z3, {
    nInputs: bound.inputs,
    nOutputs: bound.outputs,
    categories: [...universe.categories.values()],
    adversarialCategories,
    contracts,
    trackReads: spec.properties.some((property) => property.trigger.kind === 'read'),
    matchMode: initialMatchMode,
    ...(options.walksOutputs === undefined ? {} : { walksOutputs: options.walksOutputs }),
    ...(options.maxLoopIterations === undefined ? {} : { maxLoopIterations: options.maxLoopIterations }),
    ...(options.maxPathsPerFunction === undefined ? {} : { maxPathsPerFunction: options.maxPathsPerFunction }),
  });
  assertExpectedCutSites(built.cutSites, options.expectedCutSites);
  const { decider, log, close } = makeZ3Decider(z3, built, spec, kinds, universe, {
    timeoutMs: (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
    concurrency: options.concurrency ?? Math.max(1, Math.min(4, os.cpus().length - 1)),
    refineOnSpuriousSat: requestedMode !== 'full',
    perCategoryRefinement: requestedMode === 'demand-driven',
    ...(options.z3 === undefined ? {} : { bin: options.z3 }),
    ...(options.emitSmt === undefined ? {} : { emitOnly: true, smtDir: options.emitSmt }),
    ...(options.emitSmt === undefined && options.smtDir !== undefined ? { smtDir: options.smtDir } : {}),
  });
  try {
    const functions: FunctionInfo[] = contracts.flatMap((contract) =>
      contract.artifact.abi.map((fn) => ({
        name: `${contract.name}.${fn.name}`,
        declaresToken: (kinds.contracts.get(contract.name)?.holds ?? []).some((shape) => shape.capability !== 'fungible'),
        ...(Object.hasOwn(kinds.contracts.get(contract.name)?.excludeFunctions ?? {}, fn.name)
          ? { excluded: `trusted never to run: ${kinds.contracts.get(contract.name)?.excludeFunctions[fn.name]}` }
          : {}),
      })),
    );
    const composed = await compose({ spec, bound, functions, decider, emitOnly: options.emitSmt !== undefined });
    const unmodelled = [
      ...new Set(built.sites.filter((site) => site.havoc !== undefined).map((site) => `${site.name}: ${site.havoc}`)),
    ];
    const notExamined = built.cutSites.map((cut) =>
      cut.reason === 'capacity'
        ? `${cut.name} at input ${cut.index} (reads ${cut.reads.join(', ')})`
        : `${cut.name} at input ${cut.index} (${cut.reason}: ${cut.detail ?? 'budget exceeded'})`,
    );
    return {
      schemaVersion: RESULT_SCHEMA_VERSION,
      kindsFile: kinds.file,
      bound,
      ...(options.emitSmt === undefined ? {} : { emittedOnly: true }),
      summary: summaryLine(composed.properties, bound, spec, options.emitSmt),
      properties: composed.properties,
      inductiveInvariants: composed.inductive,
      assumptions: spec.assumptions.map(({ id, statement, sources }) => ({ id, statement, sources })),
      notUsed: spec.unsupported.filter((entry) => entry.kind === 'assumption'),
      ledger: spec.ledger,
      functions: composed.functions,
      cutSites: built.cutSites,
      notExamined,
      unmodelled: unmodelled.map((item) => `${item} (left unconstrained: every behaviour is admitted)`),
      warnings: built.warnings,
      queries: log,
      ms: Date.now() - started,
    };
  } finally {
    await close();
  }
}

export function assertExpectedCutSites(cutSites: CutSite[], expectedCutSites?: string[]): void {
  if (expectedCutSites === undefined) return;
  const expected = new Set(expectedCutSites);
  const unexpected = cutSites.filter((cut) => !expected.has(cut.id) && !expected.has(cut.name));
  if (unexpected.length > 0) {
    throw new UnexpectedCutSiteError(unexpected, cutSites);
  }
}

export function checkBound(options: VerifyOptions): Bound {
  const bound = { inputs: options.inputs ?? DEFAULT_BOUND.inputs, outputs: options.outputs ?? DEFAULT_BOUND.outputs };
  if (!Number.isInteger(bound.inputs) || bound.inputs < 1 || bound.inputs > MAX_INPUTS) {
    throw new VerifyOptionError(`--inputs: an integer from 1 to ${MAX_INPUTS}`);
  }
  if (!Number.isInteger(bound.outputs) || bound.outputs < 1 || bound.outputs > 64) {
    throw new VerifyOptionError('--outputs: an integer from 1 to 64');
  }
  if (options.walksOutputs !== undefined) {
    const { from } = options.walksOutputs;
    if (!Number.isInteger(from) || from < 0) {
      throw new VerifyOptionError('walksOutputs.from: a non-negative integer');
    }
    if (bound.outputs <= from) {
      throw new VerifyOptionError(
        `--outputs (${bound.outputs}) must be greater than walksOutputs.from (${from}) to leave at least one free output slot (try outputs >= ${from + 1})`,
      );
    }
  }
  if (options.timeoutSeconds !== undefined && (!Number.isInteger(options.timeoutSeconds) || options.timeoutSeconds < 1)) {
    throw new VerifyOptionError('--timeout: a whole number of seconds');
  }
  if (options.concurrency !== undefined && (!Number.isInteger(options.concurrency) || options.concurrency < 1)) {
    throw new VerifyOptionError('concurrency: a positive integer');
  }
  if (
    options.maxLoopIterations !== undefined &&
    (!Number.isInteger(options.maxLoopIterations) || options.maxLoopIterations < 1)
  ) {
    throw new VerifyOptionError('maxLoopIterations: a positive integer');
  }
  if (
    options.maxPathsPerFunction !== undefined &&
    (!Number.isInteger(options.maxPathsPerFunction) || options.maxPathsPerFunction < 1)
  ) {
    throw new VerifyOptionError('maxPathsPerFunction: a positive integer');
  }
  return bound;
}

// The one line that says what was established, within which bound
function summaryLine(properties: PropertyResult[], bound: Bound, spec: Specification, emitSmt?: string): string {
  if (emitSmt !== undefined) return `nothing decided: the SMT-LIB queries were written to ${emitSmt}`;
  const count = (status: string): PropertyResult[] => properties.filter((property) => property.status === status);
  const proved = count('PROVED');
  const failed = count('COUNTEREXAMPLE');
  const unknown = count('UNKNOWN');
  const parts = [
    `${proved.length} of ${properties.length} properties proved for every transaction of at most ${boundText(bound)}`,
    `under ${spec.assumptions.length} assumptions`,
  ];
  if (failed.length > 0) parts.push(`counterexample for ${failed.map((property) => property.id).join(', ')}`);
  if (unknown.length > 0) parts.push(`unknown: ${unknown.map((property) => property.id).join(', ')}`);
  return `${parts.join('; ')}.`;
}
