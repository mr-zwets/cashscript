// End-to-end Proof-Obligation Discharge (#548):
// Verifies every compiler-emitted `StructName.unsafe(...)` length obligation (`artifact.debug.proofObligations` and
// `DebugFrame.proofObligations` for `OP_DEFINE` helpers) directly against the compiled contract bytecode and the
// system's inductively proved invariants (`state-lengths`, `placement`, `closure`, `prefix + length`, `paired`).
//
// Soundness rules:
//  - Only invariants inductively discharged by `compose` (plus declared trusted assumptions) are assumed on inputs.
//  - Every obligation requires a reachable accepting path (`base ∧ provedHypotheses ∧ hitCond` must be SAT);
//    dead/unreachable obligations report `UNKNOWN`, never vacuous `PROVED`.
//  - Unknown operand lengths (`lengthExpr === null`), contract havoc, or counterexamples running unmodelled sites fail
//    closed as `UNKNOWN`.
//  - `PROVED` is reported iff every reaching accepting path satisfies `len == bytes` (`exactLength`) or `len >= bytes`
//    (`minLength`), with reachability confirmed on at least one site.

import os from 'node:os';
import type { MatchMode } from '../engine/consensus.js';
import {
  buildSystem,
  type Artifact,
  type BuiltSystem,
  type ContractProofObligation,
  type CutSite,
  type SiteObligationHit,
} from '../engine/script/wholeSystem.js';
import {
  all,
  combineSmtChunks,
  decideNative,
  FrameEmitter,
  getContext,
  supportsInteractiveZ3,
  toSmtChunk,
  Z3WorkerPool,
  type Bool,
  type Decision,
  type Z3,
} from '../engine/z3.js';
import { generateSpecification } from '../kinds/generate.js';
import { readKindsFile, type SystemKinds } from '../kinds/kinds.js';
import { assumptionHypothesis, invariantHypothesis } from '../spec/encode.js';
import { compose, type FunctionInfo } from './compose.js';
import { makeZ3Decider, modelReader, readCounterexample, unmodelledRuns } from './decider.js';
import type { Bound, Counterexample } from './result.js';
import { loadContracts, makeUniverse, type SystemUniverse } from './system.js';
import { assertExpectedCutSites, checkBound, DEFAULT_TIMEOUT_SECONDS, type VerifyOptions } from './verify.js';

export type ProofObligationStatus = 'PROVED' | 'COUNTEREXAMPLE' | 'UNKNOWN';

export interface VerifyProofObligationsOptions extends VerifyOptions {
  /** Optional in-memory compiled artifacts keyed by contract name (overrides compiling/loading from disk). */
  artifacts?: Readonly<Record<string, Artifact>>;
}

export interface ProofObligationResult {
  id: string;
  contract: string;
  struct: string;
  kind: 'exactLength' | 'minLength';
  bytes: number;
  ip: number;
  stackIndex: number;
  sourceFile?: string;
  line: number;
  column: number;
  helperName?: string;
  callSite?: number;
  status: ProofObligationStatus;
  /** Number of feasible accepting execution hits checked across all ABI functions and input slots. */
  checkedHits: number;
  /** Concrete counterexample witness when `status === 'COUNTEREXAMPLE'`. */
  counterexample?: Counterexample;
  /** Observed byte length of the cast operand in the counterexample (when available). */
  observedLength?: number;
  reason?: string;
  ms: number;
}

export interface ProofObligationsReport {
  kindsFile: string;
  bound: Bound;
  /** Inductively proved invariants assumed while discharging proof obligations. */
  inductiveInvariants: string[];
  /** Vacuity blockers from `compose` (when non-empty, no invariants are assumed). */
  vacuityBlockers: string[];
  /** Trusted assumptions of the verification result. */
  assumptions: { id: string; statement: string; sources: string[] }[];
  /** Cut sites encountered during symbolic execution. */
  cutSites: CutSite[];
  /** Unmodelled / havoc'd functions in the system. */
  unmodelled: string[];
  /** Per-obligation discharge verdicts across all loaded contracts. */
  obligations: ProofObligationResult[];
  summary: {
    total: number;
    proved: number;
    counterexamples: number;
    unknown: number;
  };
  ms: number;
}

/**
 * Discharge all compiler-emitted `StructName.unsafe(...)` proof obligations across a system's contracts under its
 * inductively proved state invariants.
 */
export async function verifyProofObligations(
  kindsOrFile: SystemKinds | string,
  options: VerifyProofObligationsOptions = {},
): Promise<ProofObligationsReport> {
  const started = Date.now();
  const kinds = typeof kindsOrFile === 'string' ? readKindsFile(kindsOrFile) : kindsOrFile;
  const bound = checkBound(options);
  const spec = generateSpecification(kinds, options.generator);
  const universe = makeUniverse(kinds);
  const contracts = await loadContracts(kinds, universe, {
    allowJsArtifacts: options.allowJsArtifacts,
    artifacts: options.artifacts,
  });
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
    collectProofObligations: true,
    ...(options.walksOutputs === undefined ? {} : { walksOutputs: options.walksOutputs }),
    ...(options.maxLoopIterations === undefined ? {} : { maxLoopIterations: options.maxLoopIterations }),
    ...(options.maxPathsPerFunction === undefined ? {} : { maxPathsPerFunction: options.maxPathsPerFunction }),
  });
  assertExpectedCutSites(built.cutSites, options.expectedCutSites);

  const timeoutMs = (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const concurrency = options.concurrency ?? Math.max(1, Math.min(4, os.cpus().length - 1));

  // Step 1: Discharge the system's inductive state invariants via `compose` so we ONLY assume proved invariants.
  // If `compose` hits any vacuity blocker (e.g. a dead sibling function or unsatisfiable hypotheses), assume NO
  // invariants; otherwise filter `composed.inductive` strictly to PROVED declared invariants and their derived
  // category conventions (`holder-shape:<cat>`, `identity:<cat>:<L>`).
  let inductiveInvariants: string[] = [];
  let vacuityBlockers: string[] = [];
  if (spec.invariants.length > 0) {
    const { decider, close } = makeZ3Decider(z3, built, spec, kinds, universe, {
      timeoutMs,
      concurrency,
      refineOnSpuriousSat: requestedMode !== 'full',
      perCategoryRefinement: requestedMode === 'demand-driven',
      ...(options.z3 === undefined ? {} : { bin: options.z3 }),
      ...(options.smtDir === undefined ? {} : { smtDir: options.smtDir }),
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
      const composed = await compose({ spec, bound, functions, decider });
      vacuityBlockers = composed.blockers;
      if (composed.blockers.length === 0) {
        const propById = new Map(composed.properties.map((p) => [p.id, p]));
        const invById = new Map(spec.invariants.map((inv) => [inv.id, inv]));
        const provedDeclared = new Set(
          composed.inductive.filter((id) => {
            const inv = invById.get(id);
            return inv?.role === 'declared' && propById.get(id)?.status === 'PROVED';
          }),
        );
        inductiveInvariants = composed.inductive.filter((id) => {
          const inv = invById.get(id);
          if (!inv) return false;
          if (inv.role === 'declared') return provedDeclared.has(id);
          const derivedCat = /^(?:holder-shape|identity):([^:]+)/.exec(id)?.[1];
          if (derivedCat !== undefined) {
            return provedDeclared.has(`placement:${derivedCat}`) && provedDeclared.has(`closure:${derivedCat}`);
          }
          return true;
        });
      }
    } finally {
      await close();
    }
  }

  const unmodelled = [
    ...new Set(built.sites.filter((site) => site.havoc !== undefined).map((site) => `${site.name}: ${site.havoc}`)),
  ];
  const havocContracts = new Set(built.sites.filter((site) => site.havoc !== undefined).map((site) => site.contract));

  // Step 2: Build the full-consensus base frame assuming ONLY proved inductive invariants + declared assumptions.
  // Always use full consensus matching for obligation discharge so no spurious consensus witnesses are admitted.
  const fullBuilt: BuiltSystem =
    built.matchMode === 'full'
      ? built
      : buildSystem(z3, {
          nInputs: bound.inputs,
          nOutputs: bound.outputs,
          categories: [...universe.categories.values()],
          adversarialCategories,
          contracts,
          trackReads: spec.properties.some((property) => property.trigger.kind === 'read'),
          matchMode: 'full',
          collectProofObligations: true,
          ...(options.walksOutputs === undefined ? {} : { walksOutputs: options.walksOutputs }),
          ...(options.maxLoopIterations === undefined ? {} : { maxLoopIterations: options.maxLoopIterations }),
          ...(options.maxPathsPerFunction === undefined ? {} : { maxPathsPerFunction: options.maxPathsPerFunction }),
        });

  const inductiveSet = new Set(inductiveInvariants);
  const hypotheses: Bool[] = [
    ...spec.invariants
      .filter((inv) => inductiveSet.has(inv.id))
      .map((inv) => invariantHypothesis(z3, fullBuilt.tx, inv, universe)),
    ...spec.assumptions
      .filter((a) => a.hypothesis !== undefined)
      .map((a) => assumptionHypothesis(z3, fullBuilt.tx, a.hypothesis!, universe)),
  ];

  const baseTerms: Bool[] = [...fullBuilt.base, ...fullBuilt.definitions, ...fullBuilt.implications, ...hypotheses];
  const baseChunk = toSmtChunk(z3, baseTerms);
  const baseDeclared = new Set<string>(baseChunk.decls.keys());
  const baseScript = combineSmtChunks([baseChunk]);
  const solverBaseOpts = {
    timeoutMs,
    ...(options.z3 === undefined ? {} : { bin: options.z3 }),
    ...(options.smtDir === undefined ? {} : { smtDir: options.smtDir }),
  };

  const hitsByObligation = new Map<string, SiteObligationHit[]>();
  for (const hit of fullBuilt.obligationHits) {
    const list = hitsByObligation.get(hit.obligationId) ?? [];
    list.push(hit);
    hitsByObligation.set(hit.obligationId, list);
  }

  const interactive = fullBuilt.proofObligations.length > 0 && (await supportsInteractiveZ3(solverBaseOpts));
  const pool = interactive
    ? new Z3WorkerPool({
        ...(options.z3 === undefined ? {} : { bin: options.z3 }),
        concurrency: 1,
        logic: 'QF_LIA',
        baseScript,
        initTimeoutMs: Math.max(60_000, timeoutMs),
        idleTimeoutMs: 1_000,
      })
    : null;

  const decideDelta = async (deltaTerms: Bool[], label: string, wantModel: boolean): Promise<Decision> => {
    const deltaChunk = toSmtChunk(z3, deltaTerms);
    if (pool !== null) {
      return pool.withSession(async (session) => {
        const emitter = new FrameEmitter(session, baseDeclared);
        emitter.emitChunk(deltaChunk);
        return session.checkSat(timeoutMs, wantModel);
      });
    }
    return decideNative(combineSmtChunks([baseChunk, deltaChunk]), label, solverBaseOpts);
  };

  const results: ProofObligationResult[] = [];
  try {
    for (const ob of fullBuilt.proofObligations) {
      const res = await dischargeObligation(
        z3,
        fullBuilt,
        universe,
        ob,
        hitsByObligation.get(ob.id) ?? [],
        havocContracts.has(ob.contract),
        decideDelta,
      );
      results.push(res);
    }
  } finally {
    if (pool !== null) await pool.close();
  }

  const summary = {
    total: results.length,
    proved: results.filter((r) => r.status === 'PROVED').length,
    counterexamples: results.filter((r) => r.status === 'COUNTEREXAMPLE').length,
    unknown: results.filter((r) => r.status === 'UNKNOWN').length,
  };

  return {
    kindsFile: kinds.file,
    bound,
    inductiveInvariants,
    vacuityBlockers,
    assumptions: spec.assumptions.map(({ id, statement, sources }) => ({ id, statement, sources })),
    cutSites: built.cutSites,
    unmodelled: unmodelled.map((item) => `${item} (left unconstrained: every behaviour is admitted)`),
    obligations: results,
    summary,
    ms: Date.now() - started,
  };
}

async function dischargeObligation(
  z3: Z3,
  built: BuiltSystem,
  universe: SystemUniverse,
  ob: ContractProofObligation,
  hits: SiteObligationHit[],
  contractHadHavoc: boolean,
  decideDelta: (deltaTerms: Bool[], label: string, wantModel: boolean) => Promise<Decision>,
): Promise<ProofObligationResult> {
  const started = Date.now();
  const meta = {
    id: ob.id,
    contract: ob.contract,
    struct: ob.obligation.struct,
    kind: ob.obligation.kind,
    bytes: ob.obligation.bytes,
    ip: ob.ip,
    stackIndex: ob.obligation.stackIndex,
    ...(ob.obligation.sourceFile !== undefined ? { sourceFile: ob.obligation.sourceFile } : {}),
    line: ob.obligation.line,
    column: ob.obligation.column,
    ...(ob.helperName !== undefined ? { helperName: ob.helperName } : {}),
    ...(ob.callSite !== undefined ? { callSite: ob.callSite } : {}),
  };

  if (ob.inlineError !== undefined) {
    return {
      ...meta,
      status: 'UNKNOWN',
      checkedHits: 0,
      reason: `failed to inline contract ${ob.contract} bytecode: ${ob.inlineError}`,
      ms: Date.now() - started,
    };
  }

  if (hits.length === 0) {
    return {
      ...meta,
      status: 'UNKNOWN',
      checkedHits: 0,
      reason: contractHadHavoc
        ? `contract ${ob.contract} has unmodelled/havoc site(s); obligation not verified`
        : 'unreachable obligation (never reached on any feasible accepting path within bound)',
      ms: Date.now() - started,
    };
  }

  let anyReachable = false;
  let hasUnknownLength = false;
  const unknownReasons: string[] = [];
  const obsLenSymbol = `${built.tx.prefix}ob_len`;
  const obsLenExpr = z3.Int.const(obsLenSymbol);

  for (let hitIdx = 0; hitIdx < hits.length; hitIdx += 1) {
    const hit = hits[hitIdx];
    const slot = built.tx.inputs[hit.activeIndex];
    const hitCond = all(z3, [
      slot.present,
      slot.script.eq(hit.scriptId),
      z3.Bool.const(hit.siteSelector),
      ...hit.pathConstraints,
    ]);

    if (hit.lengthExpr === null) {
      hasUnknownLength = true;
      continue;
    }

    const lenOk =
      ob.obligation.kind === 'exactLength' ? hit.lengthExpr.eq(ob.obligation.bytes) : hit.lengthExpr.ge(ob.obligation.bytes);
    const violationDecision = await decideDelta(
      [hitCond, obsLenExpr.eq(hit.lengthExpr), z3.Not(lenOk)],
      `ob-check-${ob.id}-${hitIdx}`,
      true,
    );

    if (violationDecision.verdict === 'sat') {
      const reader = modelReader(violationDecision.model);
      const havocRuns = unmodelledRuns(built, reader);
      if (havocRuns.length > 0) {
        unknownReasons.push(`counterexample relies on unmodelled function(s): ${havocRuns.join('; ')}`);
      } else {
        const observedRaw = violationDecision.model.get(obsLenSymbol);
        const observedLength = observedRaw !== undefined ? Number(observedRaw) : undefined;
        const counterexample = readCounterexample(built.tx, built, universe, reader, {
          target: ob.id,
          term: hitCond,
          markers: [{ name: hit.siteSelector, marks: `in${hit.activeIndex}`, definition: z3.Bool.const(hit.siteSelector) }],
          describe: `${ob.obligation.struct}.unsafe(...) at ${ob.contract}:${ob.obligation.line}:${ob.obligation.column}`,
        });
        const expectedDesc =
          ob.obligation.kind === 'exactLength' ? `== ${ob.obligation.bytes}` : `>= ${ob.obligation.bytes}`;
        return {
          ...meta,
          status: 'COUNTEREXAMPLE',
          checkedHits: hitIdx + 1,
          counterexample,
          ...(observedLength !== undefined && Number.isFinite(observedLength) ? { observedLength } : {}),
          reason:
            `${ob.obligation.struct}.unsafe(...) at ${ob.contract}:${ob.obligation.line}:${ob.obligation.column} ` +
            `requires byte length ${expectedDesc}, but accepting transaction reaches it with length ${observedLength ?? 'unknown'}`,
          ms: Date.now() - started,
        };
      }
    } else if (violationDecision.verdict === 'unknown') {
      unknownReasons.push(violationDecision.reason);
    }

    if (!anyReachable) {
      const reachDecision = await decideDelta([hitCond], `ob-reach-${ob.id}-${hitIdx}`, false);
      if (reachDecision.verdict === 'sat') {
        anyReachable = true;
      } else if (reachDecision.verdict === 'unknown') {
        unknownReasons.push(`reachability check returned unknown: ${reachDecision.reason}`);
      }
    }
  }

  if (hasUnknownLength) {
    return {
      ...meta,
      status: 'UNKNOWN',
      checkedHits: hits.length,
      reason: 'cast operand byte length could not be determined symbolically',
      ms: Date.now() - started,
    };
  }
  if (contractHadHavoc) {
    return {
      ...meta,
      status: 'UNKNOWN',
      checkedHits: hits.length,
      reason: `contract ${ob.contract} has unmodelled/havoc site(s); cannot certify obligation`,
      ms: Date.now() - started,
    };
  }
  if (unknownReasons.length > 0) {
    return {
      ...meta,
      status: 'UNKNOWN',
      checkedHits: hits.length,
      reason: unknownReasons.join('; '),
      ms: Date.now() - started,
    };
  }
  if (!anyReachable) {
    return {
      ...meta,
      status: 'UNKNOWN',
      checkedHits: hits.length,
      reason: 'unreachable obligation (path condition is unsatisfiable under proved system invariants within bound)',
      ms: Date.now() - started,
    };
  }

  return {
    ...meta,
    status: 'PROVED',
    checkedHits: hits.length,
    ms: Date.now() - started,
  };
}
