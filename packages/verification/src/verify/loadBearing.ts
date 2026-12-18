// Load-bearing covenant analysis: removes each non-exempt contract's bytecode enforcement one at a time (replacing it
// with unconstrained acceptance while preserving all script IDs and cross-contract wiring) and checks whether removing
// it admits a concrete witness/counterexample violating any declared invariant or transition property.

import os from 'node:os';
import type { MatchMode } from '../engine/consensus.js';
import { buildSystem } from '../engine/script/wholeSystem.js';
import { getContext } from '../engine/z3.js';
import { generateSpecification } from '../kinds/generate.js';
import { readKindsFile, type SystemKinds } from '../kinds/kinds.js';
import { makeZ3Decider } from './decider.js';
import type { Bound, Counterexample } from './result.js';
import { loadContracts, makeUniverse } from './system.js';
import {
  assertExpectedCutSites,
  checkBound,
  DEFAULT_TIMEOUT_SECONDS,
  VerifyOptionError,
  type VerifyOptions,
} from './verify.js';

export type LoadBearingStatus = 'load-bearing' | 'redundant' | 'exempt' | 'unknown';

export interface LoadBearingContractResult {
  contract: string;
  status: LoadBearingStatus;
  /** Declared invariant or property IDs that admitted a counterexample when this covenant was removed. */
  brokenProperties: string[];
  /** First concrete counterexample witnessed when this covenant was removed, if any. */
  counterexample?: Counterexample;
  reason?: string;
  ms: number;
}

export interface LoadBearingOptions extends VerifyOptions {
  /** Contract names exempt from load-bearing ablation (reported with status `'exempt'`). */
  exempt?: string[];
  /** Optional subset of declared invariant or property IDs to check (defaults to all declared invariants and properties). */
  targets?: string[];
  /** Stop checking further targets for a contract as soon as one witness is found (default: false). */
  stopOnFirstWitness?: boolean;
}

export interface LoadBearingReport {
  kindsFile: string;
  bound: Bound;
  contracts: LoadBearingContractResult[];
  loadBearing: string[];
  redundant: string[];
  exempt: string[];
  unknown: string[];
  ms: number;
}

/**
 * Check which covenants in a system are load-bearing vs redundant by removing each non-exempt covenant one at a time
 * and testing whether any declared invariant or transition property admits a counterexample without it.
 */
export async function verifyLoadBearing(
  kindsOrFile: SystemKinds | string,
  options: LoadBearingOptions = {},
): Promise<LoadBearingReport> {
  const started = Date.now();
  const kinds = typeof kindsOrFile === 'string' ? readKindsFile(kindsOrFile) : kindsOrFile;
  const bound = checkBound(options);
  const exemptSet = new Set(options.exempt ?? []);
  for (const name of exemptSet) {
    if (!kinds.contracts.has(name)) {
      throw new VerifyOptionError(`exempt: unknown contract "${name}"`);
    }
  }

  const spec = generateSpecification(kinds, options.generator);
  const universe = makeUniverse(kinds);
  const contracts = await loadContracts(kinds, universe, { allowJsArtifacts: options.allowJsArtifacts });
  const z3 = await getContext();
  const requestedMode = options.matchMode ?? 'full';
  const initialMatchMode: MatchMode = requestedMode === 'demand-driven' ? 'tally-only' : requestedMode;

  const declaredInvariants = spec.invariants.filter((inv) => inv.role === 'declared');
  const allTargets: Array<{ id: string; kind: 'discharge' | 'property' }> = [
    ...declaredInvariants.map((inv) => ({ id: inv.id, kind: 'discharge' as const })),
    ...spec.properties.map((prop) => ({ id: prop.id, kind: 'property' as const })),
  ];
  const targetFilter = options.targets === undefined ? null : new Set(options.targets);
  if (targetFilter !== null) {
    const known = new Set(allTargets.map((t) => t.id));
    for (const id of targetFilter) {
      if (!known.has(id)) {
        throw new VerifyOptionError(`targets: unknown declared invariant or property "${id}"`);
      }
    }
  }
  const activeTargets = targetFilter === null ? allTargets : allTargets.filter((t) => targetFilter.has(t.id));

  const assumptionIds = spec.assumptions.filter((a) => a.hypothesis !== undefined).map((a) => a.id);
  const allHypotheses = [...spec.invariants.map((inv) => inv.id), ...assumptionIds];
  const adversarialCategories = [...kinds.categories.values()]
    .filter((facts) => facts.adversarial)
    .map((facts) => universe.categoryId(facts.name));
  const trackReads = spec.properties.some((property) => property.trigger.kind === 'read');

  const results: LoadBearingContractResult[] = [];
  for (const contract of kinds.contracts.values()) {
    if (exemptSet.has(contract.name)) {
      results.push({ contract: contract.name, status: 'exempt', brokenProperties: [], ms: 0 });
      continue;
    }

    const cStarted = Date.now();
    const built = buildSystem(z3, {
      nInputs: bound.inputs,
      nOutputs: bound.outputs,
      categories: [...universe.categories.values()],
      adversarialCategories,
      contracts,
      trackReads,
      matchMode: initialMatchMode,
      unconstrainedContracts: [contract.name],
      ...(options.walksOutputs === undefined ? {} : { walksOutputs: options.walksOutputs }),
      ...(options.maxLoopIterations === undefined ? {} : { maxLoopIterations: options.maxLoopIterations }),
      ...(options.maxPathsPerFunction === undefined ? {} : { maxPathsPerFunction: options.maxPathsPerFunction }),
    });
    assertExpectedCutSites(built.cutSites, options.expectedCutSites);
    const { decider, close } = makeZ3Decider(z3, built, spec, kinds, universe, {
      timeoutMs: (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
      concurrency: options.concurrency ?? Math.max(1, Math.min(4, os.cpus().length - 1)),
      refineOnSpuriousSat: requestedMode !== 'full',
      perCategoryRefinement: requestedMode === 'demand-driven',
      ...(options.z3 === undefined ? {} : { bin: options.z3 }),
      ...(options.smtDir === undefined ? {} : { smtDir: options.smtDir }),
    });

    const brokenProperties: string[] = [];
    const unknownReasons: string[] = [];
    let firstCounterexample: Counterexample | undefined;

    try {
      for (const target of activeTargets) {
        const outcome = await decider.decide({
          kind: target.kind,
          target: target.id,
          hypotheses: allHypotheses,
        });
        if (outcome.verdict === 'sat') {
          if (outcome.unmodelledRuns.length > 0) {
            unknownReasons.push(`${target.id}: relies on unmodelled function(s): ${outcome.unmodelledRuns.join('; ')}`);
          } else {
            brokenProperties.push(target.id);
            if (firstCounterexample === undefined && outcome.counterexample !== undefined) {
              firstCounterexample = outcome.counterexample;
            }
            if (options.stopOnFirstWitness === true) break;
          }
        } else if (outcome.verdict === 'unknown') {
          unknownReasons.push(`${target.id}: ${outcome.reason}`);
        }
      }
    } finally {
      await close();
    }

    const status: LoadBearingStatus =
      brokenProperties.length > 0 ? 'load-bearing' : unknownReasons.length > 0 ? 'unknown' : 'redundant';
    results.push({
      contract: contract.name,
      status,
      brokenProperties,
      ...(firstCounterexample === undefined ? {} : { counterexample: firstCounterexample }),
      ...(status === 'unknown' ? { reason: unknownReasons.join('; ') } : {}),
      ms: Date.now() - cStarted,
    });
  }

  return {
    kindsFile: kinds.file,
    bound,
    contracts: results,
    loadBearing: results.filter((r) => r.status === 'load-bearing').map((r) => r.contract),
    redundant: results.filter((r) => r.status === 'redundant').map((r) => r.contract),
    exempt: results.filter((r) => r.status === 'exempt').map((r) => r.contract),
    unknown: results.filter((r) => r.status === 'unknown').map((r) => r.contract),
    ms: Date.now() - started,
  };
}
