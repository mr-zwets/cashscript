// Turning solver verdicts into results, soundly. This module decides nothing itself: it asks a Decider (the native z3,
// or a stub in the tests) and applies the rules of SOUNDNESS.md:
//  - an invariant is assumed of the inputs only while it is discharged on the outputs: the candidates are pruned until
//    every one that is left is discharged assuming the others (a greatest fixpoint, so the set is inductive);
//  - a COUNTEREXAMPLE is reported only from a query whose hypotheses include every declared invariant, so its inputs
//    satisfy the declarations; otherwise the result is UNKNOWN;
//  - a PROVED result needs: its witness unsat under inductive hypotheses only, its positive control, every hypothesis
//    set satisfiable, and every modelled function alive under them (the vacuity guard);
//  - `unknown` (timeouts included) is never a verdict; a counterexample that runs a function the build could not
//    interpret is UNKNOWN; an unsupported property is UNKNOWN.

import type { Specification } from '../spec/spec.js';
import type { Bound, Counterexample, FunctionResult, PropertyResult } from './result.js';

export type QueryRequest =
  /** Some output violates the invariant; the contracts run. Expected unsat. */
  | { kind: 'discharge'; target: string; hypotheses: string[] }
  /**
   * The witness of an invariant or property without the contracts (for a property, with its trigger left free).
   * Expected sat (positive control).
   */
  | { kind: 'control'; target: string; hypotheses: string[] }
  /** The witness with neither contracts nor hypotheses: is it satisfiable at all? */
  | { kind: 'witness'; target: string }
  /** A transition property is violated; the contracts run. Expected unsat. */
  | { kind: 'property'; target: string; hypotheses: string[] }
  /**
   * A definite violation of an invariant whose discharge is stronger than the invariant (uniqueness: two outputs of the
   * kind, not merely more outputs than inputs). Asked after a failed discharge, to decide between a counterexample and
   * UNKNOWN.
   */
  | { kind: 'refute'; target: string; hypotheses: string[] }
  /** The hypotheses admit a transaction. Expected sat. */
  | { kind: 'base'; hypotheses: string[] }
  /** Some transaction uses the property's token (its trigger holds). Expected sat, else the property is vacuous. */
  | { kind: 'trigger'; target: string; hypotheses: string[] }
  /**
   * The function runs (`declared`: on a UTXO holding a token its contract declares; `any`: on any UTXO);
   * `hypotheses: null` drops every hypothesis.
   */
  | { kind: 'liveness'; target: string; hypotheses: string[] | null; shape: 'declared' | 'any' };

export type Outcome =
  | { verdict: 'sat'; counterexample?: Counterexample; unmodelledRuns: string[] }
  | { verdict: 'unsat' }
  | { verdict: 'unknown'; reason: string };

export interface Decider {
  decide(request: QueryRequest): Promise<Outcome>;
}

export interface FunctionInfo {
  name: string;
  /** Trusted never to run (an assumption); not checked for liveness. */
  excluded?: string;
  /** Its contract declares a token it holds. */
  declaresToken?: boolean;
}

export interface ComposeConfig {
  spec: Specification;
  bound: Bound;
  functions: FunctionInfo[];
  decider: Decider;
  concurrency?: number;
  /** Queries are only written, not decided: skip the fixpoint and assume every candidate. */
  emitOnly?: boolean;
}

export interface Composed {
  properties: PropertyResult[];
  inductive: string[];
  functions: FunctionResult[];
  blockers: string[];
}

interface Failure {
  round: number;
  outcome: Outcome;
}

export async function compose(config: ComposeConfig): Promise<Composed> {
  const { spec } = config;
  const run = <T>(tasks: (() => Promise<T>)[]): Promise<T[]> => limitConcurrency(tasks, config.concurrency ?? 64);
  const assumptionIds = spec.assumptions.filter((assumption) => assumption.hypothesis).map((assumption) => assumption.id);
  const candidates = spec.invariants.map((invariant) => invariant.id);
  const allHypotheses = [...candidates, ...assumptionIds];

  const { inductive, failures } = config.emitOnly
    ? { inductive: candidates, failures: new Map<string, Failure>() }
    : await fixpoint(candidates, assumptionIds, config.decider, run);
  const hypotheses = [...inductive, ...assumptionIds];

  const refutations = await refuteStrongDischarges(spec, failures, allHypotheses, config.decider);
  const [base, functions, invariantChecks, propertyChecks] = await Promise.all([
    config.decider.decide({ kind: 'base', hypotheses }),
    checkFunctions(config, hypotheses, run),
    run(
      spec.invariants
        .filter((invariant) => invariant.role === 'declared' && inductive.includes(invariant.id))
        .map((invariant) => () => checkControls(config.decider, invariant.id, hypotheses)),
    ),
    run(spec.properties.map((property) => () => checkProperty(config.decider, property.id, hypotheses, allHypotheses))),
  ]);

  const blockers = vacuityBlockers(base, functions);
  const results: PropertyResult[] = [];
  const common = (id: string): Omit<PropertyResult, 'status' | 'notes' | 'kind' | 'statement' | 'sources'> => ({
    id,
    bounded: true,
    bound: config.bound,
    assumptions: spec.assumptions.map((assumption) => assumption.id),
    invariantsAssumed: inductive.filter((other) => other !== id),
  });

  for (const invariant of spec.invariants.filter((item) => item.role === 'declared')) {
    const control = invariantChecks.find((check) => check.target === invariant.id);
    const failure = failures.get(invariant.id);
    const verdict = failure
      ? (refutations.get(invariant.id) ?? fromFailure(failure, failures, invariant.id))
      : judgeProved(control ?? { target: invariant.id, failed: 'positive control was not run', notes: [] }, blockers);
    results.push({
      ...common(invariant.id),
      kind: invariant.kind,
      statement: invariant.statement,
      sources: invariant.sources,
      ...verdict,
    });
  }
  for (const property of spec.properties) {
    const check = propertyChecks.find((item) => item.target === property.id) as PropertyCheck;
    const verdict = check.proved ? judgeProved(check, blockers) : check.verdict;
    results.push({
      ...common(property.id),
      kind: property.kind,
      statement: property.statement,
      sources: property.sources,
      ...verdict,
    });
  }
  for (const entry of spec.unsupported.filter((item) => item.kind === 'property')) {
    results.push({
      ...common(`unsupported:${entry.declaration}`),
      kind: 'unsupported',
      statement: entry.declaration,
      sources: [entry.declaration],
      status: 'UNKNOWN',
      reason: `not verified: ${entry.declaration}: ${entry.reason}`,
      notes: [],
    });
  }
  return { properties: results, inductive, functions, blockers };
}

// The greatest inductive subset of the candidates: drop every candidate not discharged under the current set, repeat
async function fixpoint(
  candidates: string[],
  assumptionIds: string[],
  decider: Decider,
  run: <T>(tasks: (() => Promise<T>)[]) => Promise<T[]>,
): Promise<{ inductive: string[]; failures: Map<string, Failure> }> {
  const failures = new Map<string, Failure>();
  let current = candidates;
  for (let round = 1; current.length > 0; round += 1) {
    const hypotheses = [...current, ...assumptionIds];
    const outcomes = await run(current.map((target) => () => decider.decide({ kind: 'discharge', target, hypotheses })));
    const dropped = current.filter((_target, index) => outcomes[index].verdict !== 'unsat');
    current.forEach((target, index) => {
      if (outcomes[index].verdict !== 'unsat') failures.set(target, { round, outcome: outcomes[index] });
    });
    if (dropped.length === 0) break;
    current = current.filter((target) => !dropped.includes(target));
  }
  return { inductive: current, failures };
}

type Verdict = Pick<PropertyResult, 'status' | 'reason' | 'counterexample' | 'notes'>;

// A uniqueness invariant is discharged as "no transaction creates more than it spends", which is stronger than "at most
// one exists": a transaction creating the first one fails it. Its failure is a counterexample only when a transaction
// can create two of the kind (a definite violation); otherwise uniqueness is merely not shown.
async function refuteStrongDischarges(
  spec: Specification,
  failures: Map<string, Failure>,
  allHypotheses: string[],
  decider: Decider,
): Promise<Map<string, Verdict>> {
  const verdicts = new Map<string, Verdict>();
  for (const invariant of spec.invariants.filter((item) => item.kind === 'unique')) {
    const failure = failures.get(invariant.id);
    if (!failure || failure.round !== 1 || failure.outcome.verdict !== 'sat') continue;
    const refuted = await decider.decide({ kind: 'refute', target: invariant.id, hypotheses: allHypotheses });
    if (refuted.verdict === 'sat') verdicts.set(invariant.id, fromCounterexample(refuted));
    else {
      const reason =
        refuted.verdict === 'unknown'
          ? refuted.reason
          : 'not shown: a transaction can create one of the kind without spending one, and whether a second can ever ' +
            'exist depends on state a transaction does not see';
      verdicts.set(invariant.id, { status: 'UNKNOWN', reason, notes: [] });
    }
  }
  return verdicts;
}

// A failed discharge: a counterexample only from the first round, whose hypotheses are every declared invariant
function fromFailure(failure: Failure, failures: Map<string, Failure>, id: string): Verdict {
  const { outcome } = failure;
  if (outcome.verdict === 'unknown') return { status: 'UNKNOWN', reason: outcome.reason, notes: [] };
  if (outcome.verdict !== 'sat')
    return { status: 'UNKNOWN', reason: 'internal: an unsat discharge recorded as failed', notes: [] };
  if (failure.round > 1) {
    const earlier = [...failures]
      .filter(([other, item]) => other !== id && item.round < failure.round)
      .map(([other]) => other);
    return {
      status: 'UNKNOWN',
      reason: `preserved only together with ${earlier.join(', ')}, which ${earlier.length === 1 ? 'is' : 'are'} not preserved`,
      notes: [],
    };
  }
  return fromCounterexample(outcome);
}

function fromCounterexample(outcome: Extract<Outcome, { verdict: 'sat' }>): Verdict {
  if (outcome.unmodelledRuns.length > 0) {
    return {
      status: 'UNKNOWN',
      reason: `the only counterexample found runs a function the build could not interpret: ${outcome.unmodelledRuns.join('; ')}`,
      ...(outcome.counterexample ? { counterexample: outcome.counterexample } : {}),
      notes: [],
    };
  }
  return {
    status: 'COUNTEREXAMPLE',
    ...(outcome.counterexample ? { counterexample: outcome.counterexample } : {}),
    notes: [],
  };
}

interface ControlCheck {
  target: string;
  failed?: string;
  notes: string[];
}

// The positive control: the witness without the contracts must be satisfiable, or the unsat is not the contracts'
// doing. When it is not, the witness alone (no hypotheses) must be satisfiable, which shows the witness is not vacuous
// and the hypotheses with consensus already exclude the violation.
async function checkControls(decider: Decider, target: string, hypotheses: string[]): Promise<ControlCheck> {
  const control = await decider.decide({ kind: 'control', target, hypotheses });
  if (control.verdict === 'sat') return { target, notes: [] };
  if (control.verdict === 'unknown') return { target, failed: `positive control undecided: ${control.reason}`, notes: [] };
  const witness = await decider.decide({ kind: 'witness', target });
  if (witness.verdict === 'sat') {
    return { target, notes: ['holds by consensus and the inductive hypotheses alone (the contracts are not needed)'] };
  }
  const reason =
    witness.verdict === 'unknown'
      ? `positive control undecided: ${witness.reason}`
      : 'positive control failed: the violation is unsatisfiable even without contracts and hypotheses (vacuous)';
  return { target, failed: reason, notes: [] };
}

interface PropertyCheck extends ControlCheck {
  proved: boolean;
  verdict: Verdict;
}

async function checkProperty(
  decider: Decider,
  target: string,
  hypotheses: string[],
  allHypotheses: string[],
): Promise<PropertyCheck> {
  const outcome = await decider.decide({ kind: 'property', target, hypotheses });
  if (outcome.verdict === 'unsat')
    return {
      ...(await checkPropertyControls(decider, target, hypotheses)),
      proved: true,
      verdict: { status: 'PROVED', notes: [] },
    };
  if (outcome.verdict === 'unknown') {
    return { target, notes: [], proved: false, verdict: { status: 'UNKNOWN', reason: outcome.reason, notes: [] } };
  }
  if (sameSet(hypotheses, allHypotheses)) return { target, notes: [], proved: false, verdict: fromCounterexample(outcome) };
  // the violation was found under the inductive subset only; a counterexample needs every declared invariant on its inputs
  const strict = await decider.decide({ kind: 'property', target, hypotheses: allHypotheses });
  if (strict.verdict === 'sat') return { target, notes: [], proved: false, verdict: fromCounterexample(strict) };
  const missing = allHypotheses.filter((id) => !hypotheses.includes(id));
  const reason =
    strict.verdict === 'unknown'
      ? strict.reason
      : `holds only if ${missing.join(', ')} ${missing.length === 1 ? 'holds' : 'hold'}, which ${missing.length === 1 ? 'is' : 'are'} not preserved`;
  return { target, notes: [], proved: false, verdict: { status: 'UNKNOWN', reason, notes: [] } };
}

// A property that no transaction triggers holds vacuously; then the usual positive control
async function checkPropertyControls(decider: Decider, target: string, hypotheses: string[]): Promise<ControlCheck> {
  const trigger = await decider.decide({ kind: 'trigger', target, hypotheses });
  if (trigger.verdict === 'unknown')
    return { target, failed: `whether any transaction uses the token is undecided: ${trigger.reason}`, notes: [] };
  if (trigger.verdict === 'unsat') {
    return {
      target,
      failed: 'vacuous: no transaction within the bound uses the token',
      notes: [],
    };
  }
  return checkControls(decider, target, hypotheses);
}

function judgeProved(check: ControlCheck, blockers: string[]): Verdict {
  if (check.failed !== undefined) return { status: 'UNKNOWN', reason: check.failed, notes: check.notes };
  if (blockers.length > 0)
    return { status: 'UNKNOWN', reason: `liveness failed (vacuous): ${blockers.join('; ')}`, notes: check.notes };
  return { status: 'PROVED', notes: check.notes };
}

async function checkFunctions(
  config: ComposeConfig,
  hypotheses: string[],
  run: <T>(tasks: (() => Promise<T>)[]) => Promise<T[]>,
): Promise<FunctionResult[]> {
  return run(config.functions.map((fn) => () => checkFunction(config.decider, fn, hypotheses)));
}

// Liveness, in stages: the function runs on its declared token under the hypotheses (alive); if not, and it does without
// them, the hypotheses exclude it (vacuous). A function that cannot run on its declared token at all is checked on any
// UTXO the same way (a function for UTXOs without the token); one that runs nowhere within the bound is dead.
async function checkFunction(decider: Decider, fn: FunctionInfo, hypotheses: string[]): Promise<FunctionResult> {
  if (fn.excluded !== undefined) return { name: fn.name, status: 'excluded', detail: fn.excluded };
  const stages: ('declared' | 'any')[] = fn.declaresToken === true ? ['declared', 'any'] : ['any'];
  for (const shape of stages) {
    const alive = await decider.decide({ kind: 'liveness', target: fn.name, hypotheses, shape });
    if (alive.verdict === 'sat') {
      return shape === 'declared' || fn.declaresToken !== true
        ? { name: fn.name, status: 'alive' }
        : { name: fn.name, status: 'alive', detail: 'runs only on UTXOs without its declared token' };
    }
    if (alive.verdict === 'unknown') return { name: fn.name, status: 'unknown', detail: alive.reason };
    const bare = await decider.decide({ kind: 'liveness', target: fn.name, hypotheses: null, shape });
    if (bare.verdict === 'sat') {
      const on = shape === 'declared' ? ' on its declared token' : '';
      return { name: fn.name, status: 'vacuous', detail: `it runs${on} without the hypotheses but not with them` };
    }
    if (bare.verdict === 'unknown') return { name: fn.name, status: 'unknown', detail: bare.reason };
  }
  return { name: fn.name, status: 'dead', detail: 'it can run in no transaction within the bound' };
}

function vacuityBlockers(base: Outcome, functions: FunctionResult[]): string[] {
  const blockers: string[] = [];
  if (base.verdict === 'unsat') blockers.push('the hypotheses admit no transaction at all');
  if (base.verdict === 'unknown') blockers.push(`whether the hypotheses admit a transaction is undecided: ${base.reason}`);
  for (const fn of functions) {
    if (fn.status === 'alive' || fn.status === 'excluded') continue;
    blockers.push(`${fn.name} ${fn.status}${fn.detail ? ` (${fn.detail})` : ''}`);
  }
  return blockers;
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item) => b.includes(item));
}

/** Run tasks with at most `limit` in flight, keeping their order. */
export async function limitConcurrency<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      results[index] = await tasks[index]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(limit, 1), tasks.length) }, worker));
  return results;
}
