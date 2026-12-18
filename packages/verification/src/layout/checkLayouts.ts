// Layout Feasibility & Conformance checker for `.system.cash` (#275 + #528).
// Uses the same bytecode-derived symbolic transaction (`buildSystem`) and inductive invariants as `verifyKinds()`:
//   - Feasibility (`SAT` expected): can an accepted transaction matching the layout succeed?
//   - Conformance (`UNSAT` expected): does EVERY accepted transaction running the layout's anchor(s) satisfy the layout?

import os from 'node:os';
import { Capability, NO_CATEGORY, Script, type Utxo } from '../engine/model.js';
import { GENESIS_BASE } from '../engine/script/capability.js';
import { buildSystem, type BuiltSystem } from '../engine/script/wholeSystem.js';
import {
  all,
  any,
  combineSmtChunks,
  decideNative,
  getContext,
  toSmtChunk,
  type Bool,
  type SmtChunk,
  type Z3,
} from '../engine/z3.js';
import { generateSpecification, toPattern } from '../kinds/generate.js';
import { KindsError } from '../kinds/kinds.js';
import { assumptionHypothesis, encodePredicate, invariantHypothesis } from '../spec/encode.js';
import { and, category, not, token } from '../spec/spec.js';
import { compose, type FunctionInfo } from '../verify/compose.js';
import { makeZ3Decider } from '../verify/decider.js';
import type { Bound } from '../verify/result.js';
import { loadContracts, makeUniverse, type SystemUniverse } from '../verify/system.js';
import { assertExpectedCutSites, checkBound, DEFAULT_TIMEOUT_SECONDS, type VerifyOptions } from '../verify/verify.js';
import {
  readSystemCashFile,
  type ParsedSystemCash,
  type SlotRule,
  type SlotSpec,
  type TransactionLayout,
} from './systemCash.js';

export type FeasibilityStatus = 'FEASIBLE' | 'INFEASIBLE' | 'UNKNOWN';
export type ConformanceStatus = 'CONFORMS' | 'DRIFT' | 'VACUOUS' | 'UNVERIFIED_ASSUMPTIONS' | 'UNKNOWN' | 'SKIPPED';

export interface LayoutCheckOptions extends VerifyOptions {
  /**
   * Skip inductive verification of the system's declared state invariants before assuming them on inputs.
   * Defaults to `false` (sound: unverified state invariants prevent reporting `CONFORMS`).
   */
  skipInvariantVerification?: boolean;
}

export interface LayoutTxWitness {
  inputs: Array<{ index: number; lockedBy: string; runs: string[]; category?: string; capability?: string }>;
  outputs: Array<{ index: number; lockedBy: string; category?: string; capability?: string }>;
}

export interface LayoutCheckResult {
  name: string;
  feasibility: {
    status: FeasibilityStatus;
    ms: number;
    witness?: LayoutTxWitness;
    reason?: string;
  };
  conformance: {
    status: ConformanceStatus;
    ms: number;
    counterexample?: LayoutTxWitness;
    reason?: string;
  };
}

export interface SystemLayoutReport {
  system: string;
  file: string;
  bound: Bound;
  /** Declared state invariants that failed inductive verification (empty when all verified or verification skipped). */
  unverifiedInvariants: string[];
  layouts: LayoutCheckResult[];
  ms: number;
}

export async function checkSystemCashFile(filePath: string, options: LayoutCheckOptions = {}): Promise<SystemLayoutReport> {
  const parsed = readSystemCashFile(filePath);
  return checkSystemCashLayouts(parsed, options);
}

export async function checkSystemCashLayouts(
  parsed: ParsedSystemCash,
  options: LayoutCheckOptions = {},
): Promise<SystemLayoutReport> {
  const started = Date.now();
  const bound: Bound = checkBound(options);
  const { kinds, layouts } = parsed;
  const spec = generateSpecification(kinds, options.generator);
  const universe = makeUniverse(kinds);
  const contracts = await loadContracts(kinds, universe, { allowJsArtifacts: options.allowJsArtifacts });
  validateLayoutFunctions(layouts, contracts);
  const z3 = await getContext();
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
    ...(options.walksOutputs === undefined ? {} : { walksOutputs: options.walksOutputs }),
    ...(options.maxLoopIterations === undefined ? {} : { maxLoopIterations: options.maxLoopIterations }),
    ...(options.maxPathsPerFunction === undefined ? {} : { maxPathsPerFunction: options.maxPathsPerFunction }),
  });
  assertExpectedCutSites(built.cutSites, options.expectedCutSites);

  // Soundness gate: unless the caller explicitly opts out via `skipInvariantVerification: true`, inductively verify
  // every declared state invariant before assuming them on inputs. Any unverified invariant prevents `CONFORMS`.
  const unverifiedInvariants: string[] = [];
  if (options.skipInvariantVerification !== true && spec.invariants.length > 0) {
    const { decider, close } = makeZ3Decider(z3, built, spec, kinds, universe, {
      timeoutMs: (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
      concurrency: options.concurrency ?? Math.max(1, Math.min(4, os.cpus().length - 1)),
      refineOnSpuriousSat: false,
      perCategoryRefinement: false,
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
      const inductiveSet = new Set(composed.inductive);
      const propById = new Map(composed.properties.map((p) => [p.id, p]));
      for (const inv of spec.invariants) {
        const prop = propById.get(inv.id);
        if (!inductiveSet.has(inv.id) || (prop !== undefined && prop.status !== 'PROVED')) {
          unverifiedInvariants.push(inv.id);
        }
      }
    } finally {
      await close();
    }
  }

  // Assume every declared invariant & assumption on the inputs (the system's declared state invariants).
  const hypotheses: Bool[] = [
    ...spec.invariants.map((inv) => invariantHypothesis(z3, built.tx, inv, universe)),
    ...spec.assumptions
      .filter((a) => a.hypothesis !== undefined)
      .map((a) => assumptionHypothesis(z3, built.tx, a.hypothesis!, universe)),
  ];

  const baseChunk = toSmtChunk(z3, [...built.base, ...built.definitions, ...built.implications, ...hypotheses]);
  const solverOpts = {
    timeoutMs: (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
    ...(options.z3 === undefined ? {} : { bin: options.z3 }),
  };

  const results: LayoutCheckResult[] = [];
  for (const layout of layouts) {
    const layoutFormula = encodeLayout(z3, built, universe, layout);
    const anchorFormula = encodeAnchors(z3, built, layout);

    // 1. Feasibility: exists accepted tx satisfying invariants & layout
    const feasQuery = appendGoal(z3, baseChunk, [layoutFormula]);
    const feasDecision = await decideNative(feasQuery, `feasibility-${layout.name}`, solverOpts);
    const feasibility: LayoutCheckResult['feasibility'] =
      feasDecision.verdict === 'sat'
        ? { status: 'FEASIBLE', ms: feasDecision.ms, witness: decodeWitness(built, universe, feasDecision.model) }
        : feasDecision.verdict === 'unsat'
          ? {
              status: 'INFEASIBLE',
              ms: feasDecision.ms,
              reason: 'no accepted transaction matches this layout within the bound',
            }
          : { status: 'UNKNOWN', ms: feasDecision.ms, reason: feasDecision.reason };

    // 2. Conformance: every accepted tx running the anchor(s) satisfies the layout
    let conformance: LayoutCheckResult['conformance'];
    if (layout.anchors.length === 0) {
      conformance = { status: 'SKIPPED', ms: 0, reason: 'no anchor function declared' };
    } else {
      const confQuery = appendGoal(z3, baseChunk, [anchorFormula, z3.Not(layoutFormula)]);
      const confDecision = await decideNative(confQuery, `conformance-${layout.name}`, solverOpts);
      if (confDecision.verdict === 'unsat') {
        const anchorQuery = appendGoal(z3, baseChunk, [anchorFormula]);
        const anchorDecision = await decideNative(anchorQuery, `anchor-liveness-${layout.name}`, solverOpts);
        if (anchorDecision.verdict === 'unsat' || feasibility.status === 'INFEASIBLE') {
          conformance = {
            status: 'VACUOUS',
            ms: confDecision.ms + anchorDecision.ms,
            reason: 'anchor function(s) cannot run under the system invariants within the bound (vacuous conformance)',
          };
        } else if (anchorDecision.verdict === 'unknown') {
          conformance = {
            status: 'UNKNOWN',
            ms: confDecision.ms + anchorDecision.ms,
            reason: `anchor reachability check returned unknown: ${anchorDecision.reason}`,
          };
        } else if (unverifiedInvariants.length > 0) {
          conformance = {
            status: 'UNVERIFIED_ASSUMPTIONS',
            ms: confDecision.ms + anchorDecision.ms,
            reason: `cannot claim CONFORMS while assumed state invariant(s) failed verification: ${unverifiedInvariants.join(', ')}`,
          };
        } else {
          conformance = { status: 'CONFORMS', ms: confDecision.ms + anchorDecision.ms };
        }
      } else if (confDecision.verdict === 'sat') {
        const unmodelled = built.sites
          .filter((site) => site.havoc !== undefined && confDecision.model.get(site.selector) === 'true')
          .map((site) => `${site.name} at input ${site.index} (${site.havoc})`);
        conformance =
          unmodelled.length > 0
            ? {
                status: 'UNKNOWN',
                ms: confDecision.ms,
                reason: `counterexample relies on unmodelled function(s): ${unmodelled.join('; ')}`,
              }
            : {
                status: 'DRIFT',
                ms: confDecision.ms,
                counterexample: decodeWitness(built, universe, confDecision.model),
                reason: 'accepted transaction runs the anchor(s) but violates the declared layout',
              };
      } else {
        conformance = { status: 'UNKNOWN', ms: confDecision.ms, reason: confDecision.reason };
      }
    }

    results.push({ name: layout.name, feasibility, conformance });
  }

  return {
    system: parsed.name,
    file: parsed.file,
    bound,
    unverifiedInvariants,
    layouts: results,
    ms: Date.now() - started,
  };
}

function validateLayoutFunctions(
  layouts: TransactionLayout[],
  contracts: ReadonlyArray<{ name: string; artifact: { abi: readonly { name: string }[] } }>,
): void {
  const abiByContract = new Map(contracts.map((c) => [c.name, new Set(c.artifact.abi.map((f) => f.name))]));
  for (const layout of layouts) {
    for (const anchor of layout.anchors) {
      const fns = abiByContract.get(anchor.contract);
      if (!fns) throw new KindsError(`transaction ${layout.name}: unknown anchor contract "${anchor.contract}"`);
      if (!fns.has(anchor.fn)) {
        throw new KindsError(`transaction ${layout.name}: contract ${anchor.contract} has no function "${anchor.fn}"`);
      }
    }
    for (const rule of [...layout.inputs, ...layout.outputs]) {
      if (rule.spec.kind === 'contract' && rule.spec.fn !== undefined) {
        const fns = abiByContract.get(rule.spec.contract);
        if (!fns) throw new KindsError(`transaction ${layout.name}: unknown contract "${rule.spec.contract}"`);
        if (!fns.has(rule.spec.fn)) {
          throw new KindsError(
            `transaction ${layout.name}: contract ${rule.spec.contract} has no function "${rule.spec.fn}"`,
          );
        }
      }
    }
  }
}

function encodeAnchors(z3: Z3, built: BuiltSystem, layout: TransactionLayout): Bool {
  const perAnchor = layout.anchors.map((anchor) => {
    const full = `${anchor.contract}.${anchor.fn}`;
    const matching = built.sites
      .filter((s) => s.name === full && (s.paths > 0 || s.havoc !== undefined))
      .map((s) => z3.Bool.const(s.selector));
    return matching.length === 0 ? z3.Bool.val(false) : any(z3, matching);
  });
  return all(z3, perAnchor);
}

function encodeLayout(z3: Z3, built: BuiltSystem, universe: SystemUniverse, layout: TransactionLayout): Bool {
  const { tx } = built;
  const clauses: Bool[] = [];

  if (layout.minInputs !== undefined) {
    if (layout.minInputs > tx.inputs.length) clauses.push(z3.Bool.val(false));
    else if (layout.minInputs > 0) clauses.push(tx.inputs[layout.minInputs - 1].present);
  }
  if (layout.maxInputs !== undefined && layout.maxInputs < tx.inputs.length) {
    clauses.push(z3.Not(tx.inputs[layout.maxInputs].present));
  }
  if (layout.minOutputs !== undefined) {
    if (layout.minOutputs > tx.outputs.length) clauses.push(z3.Bool.val(false));
    else if (layout.minOutputs > 0) clauses.push(tx.outputs[layout.minOutputs - 1].present);
  }
  if (layout.maxOutputs !== undefined && layout.maxOutputs < tx.outputs.length) {
    clauses.push(z3.Not(tx.outputs[layout.maxOutputs].present));
  }

  for (const rule of layout.inputs) {
    clauses.push(encodeSlotRule(z3, built, universe, 'in', rule));
  }
  for (const rule of layout.outputs) {
    clauses.push(encodeSlotRule(z3, built, universe, 'out', rule));
  }
  return all(z3, clauses);
}

function encodeSlotRule(z3: Z3, built: BuiltSystem, universe: SystemUniverse, side: 'in' | 'out', rule: SlotRule): Bool {
  const slots = side === 'in' ? built.tx.inputs : built.tx.outputs;
  if (rule.tail) {
    const parts: Bool[] = [];
    for (let j = rule.index; j < slots.length; j += 1) {
      parts.push(z3.Implies(slots[j].present, encodeSlotSpec(z3, built, universe, side, j, slots[j], rule.spec)));
    }
    return all(z3, parts);
  }
  if (rule.index >= slots.length) {
    return rule.optional ? z3.Bool.val(true) : z3.Bool.val(false);
  }
  const slot = slots[rule.index];
  const pred = encodeSlotSpec(z3, built, universe, side, rule.index, slot, rule.spec);
  return rule.optional ? z3.Implies(slot.present, pred) : z3.And(slot.present, pred);
}

function encodeSlotSpec(
  z3: Z3,
  built: BuiltSystem,
  universe: SystemUniverse,
  side: 'in' | 'out',
  index: number,
  utxo: Utxo,
  spec: SlotSpec,
): Bool {
  if (spec.kind === 'any') return z3.Bool.val(true);
  if (spec.kind === 'burn') return utxo.script.eq(Script.BURN);
  if (spec.kind === 'noToken') {
    if (spec.categories.length === 0) return utxo.category.eq(NO_CATEGORY);
    return all(
      z3,
      spec.categories.map((cat) => utxo.category.neq(universe.categoryId(cat))),
    );
  }
  if (spec.kind === 'token') {
    if (spec.shape.capability === 'fungible') {
      return encodePredicate(
        z3,
        utxo,
        and(category(spec.shape.category), { op: 'fungible' }, not({ op: 'nft' })),
        'under',
        universe,
      );
    }
    return encodePredicate(z3, utxo, token(toPattern(spec.shape)), 'under', universe);
  }
  const scriptId = universe.scriptId(spec.contract);
  if (side === 'in' && spec.fn !== undefined) {
    const site = built.sites.find(
      (s) => s.contract === spec.contract && s.name === `${spec.contract}.${spec.fn}` && s.index === index,
    );
    return site && (site.paths > 0 || site.havoc !== undefined) ? z3.Bool.const(site.selector) : z3.Bool.val(false);
  }
  return utxo.script.eq(scriptId);
}

function appendGoal(z3: Z3, baseChunk: SmtChunk, extra: Bool[]): string {
  return combineSmtChunks([baseChunk, toSmtChunk(z3, extra)]);
}

function decodeWitness(built: BuiltSystem, universe: SystemUniverse, model: Map<string, string>): LayoutTxWitness {
  const bool = (name: string): boolean => model.get(name) === 'true';
  const num = (name: string): number => {
    const raw = model.get(name);
    if (!raw) return 0;
    const neg = /^\(-\s+(\d+)\)$/.exec(raw);
    return neg ? -Number(neg[1]) : Number(raw);
  };
  const scriptLabel = (id: number): string => (id === Script.BURN ? 'burn' : (universe.contractName(id) ?? 'attacker'));
  const catLabel = (id: number): string | undefined => {
    if (id === NO_CATEGORY) return undefined;
    return universe.categoryName(id) ?? (id >= GENESIS_BASE ? `genesis#${id}` : `cat#${id}`);
  };
  const capLabel = (cap: number): string | undefined =>
    cap === Capability.MINTING
      ? 'minting'
      : cap === Capability.MUTABLE
        ? 'mutable'
        : cap === Capability.IMMUTABLE
          ? 'none'
          : undefined;

  const { tx } = built;
  const inputs: LayoutTxWitness['inputs'] = [];
  tx.inputs.forEach((utxo, index) => {
    if (!bool(utxo.present.toString())) return;
    const cat = catLabel(num(utxo.category.toString()));
    const cap = cat ? capLabel(num(utxo.capability.toString())) : undefined;
    const runs = built.sites.filter((s) => s.index === index && bool(s.selector)).map((s) => s.name);
    inputs.push({
      index,
      lockedBy: scriptLabel(num(utxo.script.toString())),
      runs,
      ...(cat ? { category: cat } : {}),
      ...(cap ? { capability: cap } : {}),
    });
  });

  const outputs: LayoutTxWitness['outputs'] = [];
  tx.outputs.forEach((utxo, index) => {
    if (!bool(utxo.present.toString())) return;
    const cat = catLabel(num(utxo.category.toString()));
    const cap = cat ? capLabel(num(utxo.capability.toString())) : undefined;
    outputs.push({
      index,
      lockedBy: scriptLabel(num(utxo.script.toString())),
      ...(cat ? { category: cat } : {}),
      ...(cap ? { capability: cap } : {}),
    });
  });

  return { inputs, outputs };
}
