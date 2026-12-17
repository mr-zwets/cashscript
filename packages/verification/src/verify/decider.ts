// The Decider over the native z3: it turns each query request into SMT-LIB text (the shared build, the hypotheses,
// the goal), runs one z3 process per query, and reads a satisfying assignment back as a transaction.

import { Capability, NO_CATEGORY, Script, type SymbolicTx, type Utxo } from '../engine/model.js';
import { GENESIS_BASE } from '../engine/script/capability.js';
import type { BuiltSystem } from '../engine/script/wholeSystem.js';
import {
  all,
  any,
  decideNative,
  newSolver,
  writeQuery,
  type Bool,
  type NativeSolverOptions,
  type Z3,
} from '../engine/z3.js';
import {
  assumptionHypothesis,
  consumedTrigger,
  consumedViolation,
  consumedViolationAt,
  encodePredicate,
  invariantHypothesis,
  invariantViolation,
  uniqueRefutation,
  violatingOutputs,
} from '../spec/encode.js';
import { and, on, or, token, type Specification, type UtxoPredicate } from '../spec/spec.js';
import { toPattern } from '../kinds/generate.js';
import type { SystemKinds } from '../kinds/kinds.js';
import type { Decider, Outcome, QueryRequest } from './compose.js';
import type { Counterexample, CounterexampleInput, CounterexampleOutput, ModelToken } from './result.js';
import type { SystemUniverse } from './system.js';

export interface DeciderOptions extends NativeSolverOptions {
  /** Write the queries without deciding them. */
  emitOnly?: boolean;
  /** Native z3 processes at a time. */
  concurrency: number;
}

export interface QueryLog {
  label: string;
  verdict: string;
  ms: number;
  file?: string;
}

interface Goal {
  target: string;
  term: Bool;
  /** The witness the positive control asserts, when it differs (a property's trigger left free). */
  control?: Bool;
  /** A definite violation, for invariants whose discharge is stronger than the invariant. */
  refute?: Bool;
  /** Named indicators defined in the query, read back from a model: name -> (what it marks, its definition). */
  markers: { name: string; marks: string; definition: Bool }[];
  describe: string;
}

export function makeZ3Decider(
  z3: Z3,
  built: BuiltSystem,
  spec: Specification,
  kinds: SystemKinds,
  universe: SystemUniverse,
  options: DeciderOptions,
): { decider: Decider; log: QueryLog[] } {
  const tx = built.tx;
  const prefixes = {
    full: solverText(z3, [...built.base, ...built.definitions, ...built.implications]),
    withoutContracts: solverText(z3, [...built.base, ...built.definitions]),
  };
  const hypotheses = new Map<string, Bool>();
  for (const invariant of spec.invariants) hypotheses.set(invariant.id, invariantHypothesis(z3, tx, invariant, universe));
  for (const assumption of spec.assumptions) {
    if (assumption.hypothesis) hypotheses.set(assumption.id, assumptionHypothesis(z3, tx, assumption.hypothesis, universe));
  }
  const goals = new Map<string, Goal>();
  for (const invariant of spec.invariants) {
    const perOutput = violatingOutputs(z3, tx, invariant, universe);
    goals.set(invariant.id, {
      target: invariant.id,
      term: invariantViolation(z3, tx, invariant, universe),
      ...(invariant.kind === 'unique' ? { refute: uniqueRefutation(z3, tx, invariant.matches, universe) } : {}),
      markers: perOutput.map((definition, j) => ({ name: `${tx.prefix}cex.out${j}`, marks: `out${j}`, definition })),
      describe: `an output violates ${invariant.id}`,
    });
  }
  for (const property of spec.properties) {
    goals.set(property.id, {
      target: property.id,
      term: consumedViolation(z3, tx, property, universe, built.readsInput),
      control: consumedViolation(z3, tx, { ...property, trigger: { kind: 'read' } }, universe, () => z3.Bool.val(true)),
      markers: tx.inputs.map((input, j) => ({
        name: `${tx.prefix}cex.in${j}`,
        marks: `in${j}`,
        definition: consumedViolationAt(z3, tx, property, universe, built.readsInput, input, j),
      })),
      describe: `a used ${property.id.replace(/^consumed:/, '')} token survives`,
    });
  }
  const liveness = {
    declared: livenessTerms(z3, built, kinds, universe, 'declared'),
    any: livenessTerms(z3, built, kinds, universe, 'any'),
  };
  const triggers = new Map(
    spec.properties.map((property) => [property.id, consumedTrigger(z3, tx, property, universe, built.readsInput)]),
  );

  const log: QueryLog[] = [];
  const limit = semaphore(options.concurrency);
  const decide = async (request: QueryRequest): Promise<Outcome> => {
    const { label, text, goal } = buildQuery(request);
    if (options.emitOnly) {
      const file = writeQuery(`(set-logic QF_LIA)\n${text}\n(check-sat)\n(get-model)\n`, label, options.smtDir);
      log.push({ label, verdict: 'written', ms: 0, file });
      return { verdict: 'unknown', reason: 'not decided (queries only written: --emit-smt)' };
    }
    const decision = await limit(() => decideNative(text, label, options));
    log.push({
      label,
      verdict: decision.verdict === 'unknown' ? `unknown (${decision.reason})` : decision.verdict,
      ms: decision.ms,
      ...(decision.file === undefined ? {} : { file: decision.file }),
    });
    if (decision.verdict === 'unsat') return { verdict: 'unsat' };
    if (decision.verdict === 'unknown') return { verdict: 'unknown', reason: decision.reason };
    const reader = modelReader(decision.model);
    return {
      verdict: 'sat',
      unmodelledRuns: unmodelledRuns(built, reader),
      ...(goal ? { counterexample: readCounterexample(tx, built, universe, reader, goal) } : {}),
    };
  };

  function buildQuery(request: QueryRequest): { label: string; text: string; goal?: Goal } {
    const shape = request.kind === 'liveness' ? `-${request.shape}${request.hypotheses === null ? '-bare' : ''}` : '';
    const label = `${request.kind}-${'target' in request ? request.target : 'all'}${shape}`;
    const prefix = request.kind === 'control' || request.kind === 'witness' ? prefixes.withoutContracts : prefixes.full;
    const ids = 'hypotheses' in request ? (request.hypotheses ?? []) : [];
    const assertions = ids.map((id) => required(hypotheses, id, 'hypothesis'));
    let goal: Goal | undefined;
    if (request.kind === 'liveness') assertions.push(required(liveness[request.shape], request.target, 'function'));
    else if (request.kind === 'trigger') assertions.push(required(triggers, request.target, 'trigger'));
    else if (request.kind !== 'base') {
      goal = required(goals, request.target, 'goal');
      const control = request.kind === 'control' || request.kind === 'witness';
      if (request.kind === 'refute') assertions.push(goal.refute ?? goal.term);
      else assertions.push(control && goal.control !== undefined ? goal.control : goal.term);
    }
    const markers = goal?.markers ?? [];
    const lines = [
      prefix,
      ...markers.map((marker) => `(declare-fun ${marker.name} () Bool)`),
      ...markers.map((marker) => `(assert (= ${marker.name} ${marker.definition.sexpr()}))`),
      ...assertions.map((assertion) => `(assert ${assertion.sexpr()})`),
    ];
    return { label, text: lines.join('\n'), goal };
  }

  return { decider: { decide }, log };
}

function solverText(z3: Z3, assertions: Bool[]): string {
  const solver = newSolver(z3);
  solver.add(...assertions);
  return solver.toString();
}

function required<T>(map: Map<string, T>, id: string, what: string): T {
  const value = map.get(id);
  if (value === undefined) throw new Error(`internal: no ${what} ${id}`);
  return value;
}

// "The function runs, on a UTXO holding a token its contract declares": without the token, the solver could satisfy
// liveness with a look-alike UTXO the deployment never creates
function livenessTerms(
  z3: Z3,
  built: BuiltSystem,
  kinds: SystemKinds,
  universe: SystemUniverse,
  shape: 'declared' | 'any',
): Map<string, Bool> {
  const terms = new Map<string, Bool>();
  const names = [...new Set(built.sites.map((site) => site.name))];
  for (const name of names) {
    const sites = built.sites.filter((site) => site.name === name && site.paths > 0);
    const contract = kinds.contracts.get(sites[0]?.contract ?? name.split('.')[0]);
    const shapes = (contract?.holds ?? []).filter((held) => held.capability !== 'fungible').map(toPattern);
    const real: UtxoPredicate =
      shapes.length === 0 || shape === 'any' ? { op: 'true' } : and(on(contract?.name ?? ''), or(...shapes.map(token)));
    terms.set(
      name,
      any(
        z3,
        sites.map((site) =>
          all(z3, [z3.Bool.const(site.selector), encodePredicate(z3, built.tx.inputs[site.index], real, 'under', universe)]),
        ),
      ),
    );
  }
  return terms;
}

// ---- reading a model back ----

interface ModelReader {
  int(name: string): bigint;
  bool(name: string): boolean;
  /** Every integer whose name starts with the prefix, by the rest of its name. */
  withPrefix(prefix: string): Record<string, number>;
}

function modelReader(model: Map<string, string>): ModelReader {
  return {
    int: (name) => BigInt(model.get(name) ?? '0'),
    bool: (name) => model.get(name) === 'true',
    withPrefix: (prefix) =>
      Object.fromEntries(
        [...model]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, value]) => [name.slice(prefix.length), Number(value)]),
      ),
  };
}

function unmodelledRuns(built: BuiltSystem, reader: ModelReader): string[] {
  return built.sites
    .filter((site) => site.havoc !== undefined && reader.bool(site.selector))
    .map((site) => `${site.name} at input ${site.index} (${site.havoc})`);
}

function readCounterexample(
  tx: SymbolicTx,
  built: BuiltSystem,
  universe: SystemUniverse,
  reader: ModelReader,
  goal: Goal,
): Counterexample {
  const field = (utxo: Utxo, key: keyof Utxo): bigint => reader.int(utxo[key].toString());
  const present = (utxo: Utxo): boolean => reader.bool(utxo.present.toString());
  const marked = new Set(goal.markers.filter((marker) => reader.bool(marker.name)).map((marker) => marker.marks));
  const inputs: CounterexampleInput[] = [];
  tx.inputs.forEach((utxo, index) => {
    if (!present(utxo)) return;
    const running = built.sites.filter((site) => site.index === index && reader.bool(site.selector));
    inputs.push({
      index,
      satoshis: field(utxo, 'value').toString(),
      lockedBy: scriptName(universe, Number(field(utxo, 'script'))),
      runs: running.map((site) => site.name),
      argumentLengths: Object.fromEntries(
        running.map((site) => [
          site.name,
          reader.withPrefix(`${tx.prefix}arglen.s${site.script}.f${site.abiIndex}.in${index}.`),
        ]),
      ),
      ...tokenOf(universe, utxo, field),
      outpoint: { tx: Number(field(utxo, 'outpointTx')), index: Number(field(utxo, 'outpointIndex')) },
    });
  });
  const outputs: CounterexampleOutput[] = [];
  tx.outputs.forEach((utxo, index) => {
    if (!present(utxo)) return;
    outputs.push({
      index,
      satoshis: field(utxo, 'value').toString(),
      lockedBy: scriptName(universe, Number(field(utxo, 'script'))),
      ...tokenOf(universe, utxo, field),
      ...(marked.has(`out${index}`) ? { violates: goal.target } : {}),
    });
  });
  const usedInputs = [...marked].filter((mark) => mark.startsWith('in'));
  const violation =
    usedInputs.length > 0
      ? `${goal.describe} (the token of ${usedInputs.join(', ')})`
      : `${goal.describe} (${[...marked].join(', ') || 'see outputs'})`;
  return {
    evidence: 'model',
    inputs,
    outputs,
    violation,
    note: 'a satisfying assignment of the model, not an executed transaction: values, amounts, signatures, hashes, time locks and commitment bytes beyond length and first byte are not part of it',
  };
}

function scriptName(universe: SystemUniverse, id: number): string {
  if (id === Script.BURN) return 'burn';
  return universe.contractName(id) ?? 'attacker';
}

function tokenOf(
  universe: SystemUniverse,
  utxo: Utxo,
  field: (utxo: Utxo, key: keyof Utxo) => bigint,
): { token?: ModelToken } {
  const categoryId = Number(field(utxo, 'category'));
  if (categoryId === NO_CATEGORY) return {};
  const capability = Number(field(utxo, 'capability'));
  const name =
    universe.categoryName(categoryId) ??
    (categoryId >= GENESIS_BASE
      ? `a category created in this transaction (#${categoryId})`
      : `another category (#${categoryId})`);
  const fungible = field(utxo, 'fts').toString();
  if (capability === Capability.NONE) return { token: { category: name, capability: 'fungible-only', fungible } };
  const capabilityName =
    capability === Capability.MINTING ? 'minting' : capability === Capability.MUTABLE ? 'mutable' : 'none';
  return {
    token: {
      category: name,
      capability: capabilityName,
      commitment: {
        length: Number(field(utxo, 'commitmentLength')),
        firstByte: Number(field(utxo, 'commitmentHead')),
        reading: field(utxo, 'commitment').toString(),
      },
      fungible,
    },
  };
}

function semaphore(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}
