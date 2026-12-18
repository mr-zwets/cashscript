// Encoding the specification into solver terms over the symbolic transaction.
//
// The model abstracts a UTXO (a commitment is its reading, length and first byte; a locking script is an id), so a
// predicate is encoded with a polarity:
//  - 'over': implied by the real predicate (every real UTXO satisfying it satisfies the encoding);
//  - 'under': implies the real predicate (every real UTXO satisfying the encoding satisfies it).
// Hypotheses on the inputs and violation witnesses must be implied by reality, so both are built 'over': a hypothesis
// is the invariant 'over', a violation is "not (the invariant 'under')". Negation flips the polarity. Then every real
// transaction that violates a property, from inputs that satisfy the hypotheses, satisfies the witness query: UNSAT
// means no such real transaction exists (within the bound and the modelled semantics).

import { Capability, NO_CATEGORY, Script, type SymbolicTx, type Utxo } from '../engine/model.js';
import { bytesToBigNum } from '../engine/script/script.js';
import { all, any, countIf, type Bool, type Num, type Z3 } from '../engine/z3.js';
import type {
  AssumptionHypothesis,
  CommitmentPattern,
  ConsumedProperty,
  Invariant,
  NftCapability,
  PairedInvariant,
  TokenPattern,
  UtxoPredicate,
} from './spec.js';

export type Polarity = 'over' | 'under';

/** The ids the model gives to the names of the specification. */
export interface Universe {
  categoryId(name: string): number;
  scriptId(contract: string): number;
}

const CAPABILITY: Record<NftCapability, number> = {
  none: Capability.IMMUTABLE,
  mutable: Capability.MUTABLE,
  minting: Capability.MINTING,
};

const flip = (polarity: Polarity): Polarity => (polarity === 'over' ? 'under' : 'over');

/** A predicate over one present UTXO, encoded with the given polarity. */
export function encodePredicate(z3: Z3, utxo: Utxo, predicate: UtxoPredicate, polarity: Polarity, universe: Universe): Bool {
  switch (predicate.op) {
    case 'true':
      return z3.Bool.val(true);
    case 'false':
      return z3.Bool.val(false);
    case 'nft':
      return utxo.capability.ge(Capability.IMMUTABLE);
    case 'authority':
      return utxo.capability.ge(Capability.MUTABLE);
    case 'fungible':
      return utxo.fts.gt(0);
    case 'category':
      return utxo.category.eq(universe.categoryId(predicate.category));
    case 'token':
      return encodeToken(z3, utxo, predicate.pattern, polarity, universe);
    case 'on':
      return utxo.script.eq(universe.scriptId(predicate.contract));
    case 'burned':
      return utxo.script.eq(Script.BURN);
    case 'holdsTokenId':
      return z3.And(utxo.category.neq(NO_CATEGORY), utxo.capability.le(Capability.IMMUTABLE));
    case 'commitmentLength':
      return any(
        z3,
        predicate.lengths.map((len) => utxo.commitmentLength.eq(len)),
      );
    case 'commitmentMinLength':
      return utxo.commitmentLength.ge(predicate.minLength);
    case 'not':
      return z3.Not(encodePredicate(z3, utxo, predicate.arg, flip(polarity), universe));
    case 'and':
      return all(
        z3,
        predicate.args.map((arg) => encodePredicate(z3, utxo, arg, polarity, universe)),
      );
    case 'or':
      return any(
        z3,
        predicate.args.map((arg) => encodePredicate(z3, utxo, arg, polarity, universe)),
      );
  }
}

function encodeToken(z3: Z3, utxo: Utxo, pattern: TokenPattern, polarity: Polarity, universe: Universe): Bool {
  return all(z3, [
    utxo.category.eq(universe.categoryId(pattern.category)),
    utxo.capability.eq(CAPABILITY[pattern.capability]),
    encodeCommitment(z3, utxo, pattern.commitment, polarity),
  ]);
}

function encodeCommitment(z3: Z3, utxo: Utxo, pattern: CommitmentPattern | undefined, polarity: Polarity): Bool {
  if (pattern === undefined) return z3.Bool.val(true);
  const parts: Bool[] = [];
  if (pattern.exact !== undefined) {
    parts.push(exactCommitment(z3, utxo, hexToBytes(pattern.exact), polarity));
  }
  if (pattern.prefix !== undefined) {
    const prefix = hexToBytes(pattern.prefix);
    if (prefix.length > 0) {
      // a one-byte prefix is exact ("non-empty with that first byte"); a longer one is known only by its first byte,
      // and under-approximated by the commitment being exactly the prefix
      if (prefix.length === 1 || polarity === 'over') {
        parts.push(z3.And(utxo.commitmentLength.ge(prefix.length), utxo.commitmentHead.eq(prefix[0])));
      } else {
        parts.push(exactCommitment(z3, utxo, prefix, 'under'));
      }
    }
  }
  if (pattern.length !== undefined) {
    parts.push(utxo.commitmentLength.eq(pattern.length));
  }
  if (pattern.minLength !== undefined) {
    parts.push(utxo.commitmentLength.ge(pattern.minLength));
  }
  if (pattern.lengths !== undefined) {
    parts.push(
      any(
        z3,
        pattern.lengths.map((len) => utxo.commitmentLength.eq(len)),
      ),
    );
  }
  return all(z3, parts);
}

// Equal bytes have equal reading, length and first byte (over). The converse holds except for the two encodings of
// zero of the same length (all zero bytes, the last possibly 0x80), which the model cannot tell apart from length 2 on
// (one byte is its own first byte): their 'under' encoding is false.
function exactCommitment(z3: Z3, utxo: Utxo, bytes: Uint8Array, polarity: Polarity): Bool {
  if (polarity === 'under' && bytes.length >= 2 && isZeroMagnitude(bytes)) return z3.Bool.val(false);
  return z3.And(
    utxo.commitmentLength.eq(bytes.length),
    utxo.commitmentHead.eq(bytes.length > 0 ? bytes[0] : 0),
    utxo.commitment.eq(z3.Int.val(bytesToBigNum(bytes))),
  );
}

export function isZeroMagnitude(bytes: Uint8Array): boolean {
  return bytes.every((byte, i) => (i === bytes.length - 1 ? (byte & 0x7f) === 0 : byte === 0));
}

export function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

/** The invariant assumed of every input. */
export function invariantHypothesis(z3: Z3, tx: SymbolicTx, invariant: Invariant, universe: Universe): Bool {
  if (invariant.kind === 'paired') return pairedHypothesis(z3, tx, invariant, universe);
  // the count must not exceed the real one, so its members are encoded 'under'
  if (invariant.kind === 'unique') return countMatching(z3, tx.inputs, invariant.matches, 'under', universe).le(1);
  return all(
    z3,
    tx.inputs.map((utxo) => z3.Implies(utxo.present, encodePredicate(z3, utxo, invariant.holds, 'over', universe))),
  );
}

/** Some output violates the invariant. */
export function invariantViolation(z3: Z3, tx: SymbolicTx, invariant: Invariant, universe: Universe): Bool {
  if (invariant.kind === 'paired') return pairedViolation(z3, tx, invariant, universe);
  if (invariant.kind === 'unique') return uniqueViolation(z3, tx, invariant.matches, universe);
  return any(
    z3,
    tx.outputs.map((utxo) => z3.And(utxo.present, z3.Not(encodePredicate(z3, utxo, invariant.holds, 'under', universe)))),
  );
}

/** The outputs that violate the invariant, one term per output (for reporting). */
export function violatingOutputs(z3: Z3, tx: SymbolicTx, invariant: Invariant, universe: Universe): Bool[] {
  if (invariant.kind === 'paired') {
    return tx.outputs.map((_utxo, j) => pairedViolationAt(z3, tx, j, invariant, universe));
  }
  if (invariant.kind === 'unique') {
    const grows = uniqueViolation(z3, tx, invariant.matches, universe);
    return tx.outputs.map((utxo) =>
      z3.And(grows, utxo.present, encodePredicate(z3, utxo, invariant.matches, 'over', universe)),
    );
  }
  return tx.outputs.map((utxo) =>
    z3.And(utxo.present, z3.Not(encodePredicate(z3, utxo, invariant.holds, 'under', universe))),
  );
}

/** A definite violation of uniqueness: two outputs of the kind. */
export function uniqueRefutation(z3: Z3, tx: SymbolicTx, matches: UtxoPredicate, universe: Universe): Bool {
  return countMatching(z3, tx.outputs, matches, 'over', universe).ge(2);
}

// More outputs than inputs satisfy it: real outputs are counted at most (over), real inputs at least (under)
function uniqueViolation(z3: Z3, tx: SymbolicTx, matches: UtxoPredicate, universe: Universe): Bool {
  return countMatching(z3, tx.outputs, matches, 'over', universe).gt(
    countMatching(z3, tx.inputs, matches, 'under', universe),
  );
}

function countMatching(z3: Z3, slots: Utxo[], matches: UtxoPredicate, polarity: Polarity, universe: Universe): Num {
  return countIf(
    z3,
    slots.map((utxo) => z3.And(utxo.present, encodePredicate(z3, utxo, matches, polarity, universe))),
  );
}

// The input spending the outpoint at the companion's offset (same transaction) from a holder's is its companion
function pairedHypothesis(z3: Z3, tx: SymbolicTx, invariant: PairedInvariant, universe: Universe): Bool {
  return pairedHypothesisForIndices(z3, tx, invariant, universe);
}

/**
 * Paired hypothesis restricted to holder input indices in `holderIndices` (defaults to all inputs).
 * Soundly equivalent to `pairedHypothesis` whenever dead-site exclusions rule out the holder contract at omitted indices.
 */
export function pairedHypothesisForIndices(
  z3: Z3,
  tx: SymbolicTx,
  invariant: PairedInvariant,
  universe: Universe,
  holderIndices?: ReadonlySet<number>,
): Bool {
  const clauses: Bool[] = [];
  tx.inputs.forEach((_first, i) => {
    if (holderIndices !== undefined && !holderIndices.has(i)) return;
    tx.inputs.forEach((_other, k) => {
      if (i === k) return;
      clauses.push(pairedClauseAt(z3, tx, i, k, invariant, universe));
    });
  });
  return all(z3, clauses);
}

function effectiveCompanion(invariant: PairedInvariant): UtxoPredicate {
  const extras: UtxoPredicate[] = [];
  if (invariant.companionHoldsTokenId === true) {
    extras.push({ op: 'holdsTokenId' });
  }
  if (invariant.companionCommitmentLengths !== undefined && invariant.companionCommitmentLengths.length > 0) {
    extras.push({ op: 'commitmentLength', lengths: invariant.companionCommitmentLengths });
  }
  if (extras.length === 0) return invariant.companion;
  return { op: 'and', args: [invariant.companion, ...extras] };
}

/** One `(first = i, other = k)` clause of a paired invariant hypothesis. */
export function pairedClauseAt(
  z3: Z3,
  tx: SymbolicTx,
  i: number,
  k: number,
  invariant: PairedInvariant,
  universe: Universe,
): Bool {
  const first = tx.inputs[i];
  const other = tx.inputs[k];
  const adjacent = z3.And(
    first.present,
    other.present,
    other.outpointTx.eq(first.outpointTx),
    other.outpointIndex.eq(first.outpointIndex.add(invariant.offset)),
  );
  return z3.Implies(
    z3.And(adjacent, encodePredicate(z3, first, invariant.holder, 'under', universe)),
    encodePredicate(z3, other, effectiveCompanion(invariant), 'over', universe),
  );
}

function pairedViolation(z3: Z3, tx: SymbolicTx, invariant: PairedInvariant, universe: Universe): Bool {
  return any(
    z3,
    tx.outputs.map((_utxo, j) => pairedViolationAt(z3, tx, j, invariant, universe)),
  );
}

// A holder at output j whose output at the offset is not its companion; past either end of the outputs the companion
// has nowhere to go, which within the bound is a real violation
function pairedViolationAt(z3: Z3, tx: SymbolicTx, j: number, invariant: PairedInvariant, universe: Universe): Bool {
  const output = tx.outputs[j];
  const other = tx.outputs[j + invariant.offset];
  const accompanied =
    other === undefined
      ? z3.Bool.val(false)
      : z3.And(other.present, encodePredicate(z3, other, effectiveCompanion(invariant), 'under', universe));
  return z3.And(output.present, encodePredicate(z3, output, invariant.holder, 'over', universe), z3.Not(accompanied));
}

/** The same token (category, capability, commitment) on two UTXOs, as far as the model can tell (over). */
export function sameToken(z3: Z3, a: Utxo, b: Utxo): Bool {
  return z3.And(
    a.category.eq(b.category),
    a.capability.eq(b.capability),
    a.commitment.eq(b.commitment),
    a.commitmentLength.eq(b.commitmentLength),
    a.commitmentHead.eq(b.commitmentHead),
  );
}

/**
 * A used single-use token survives: an input carrying it is used (read by a function that runs, or spent from its
 * holder) and an output that is not burned carries the same token. `readsInput` comes from the build.
 */
export function consumedViolation(
  z3: Z3,
  tx: SymbolicTx,
  property: ConsumedProperty,
  universe: Universe,
  readsInput: (j: number) => Bool,
): Bool {
  return any(
    z3,
    tx.inputs.map((input, j) => consumedViolationAt(z3, tx, property, universe, readsInput, input, j)),
  );
}

export function consumedViolationAt(
  z3: Z3,
  tx: SymbolicTx,
  property: ConsumedProperty,
  universe: Universe,
  readsInput: (j: number) => Bool,
  input: Utxo,
  j: number,
): Bool {
  const used = consumedTriggerAt(property, universe, readsInput, input, j);
  const survives = any(
    z3,
    tx.outputs.map((output) => z3.And(output.present, z3.Not(output.script.eq(Script.BURN)), sameToken(z3, input, output))),
  );
  return z3.And(input.present, encodeToken(z3, input, property.token, 'over', universe), used, survives);
}

/** The input carrying the token is used: read by a function that runs, or spent from its holder. */
function consumedTriggerAt(
  property: ConsumedProperty,
  universe: Universe,
  readsInput: (j: number) => Bool,
  input: Utxo,
  j: number,
): Bool {
  return property.trigger.kind === 'read' ? readsInput(j) : input.script.eq(universe.scriptId(property.trigger.contract));
}

/** Some input carrying the token is used (the property is not vacuous). */
export function consumedTrigger(
  z3: Z3,
  tx: SymbolicTx,
  property: ConsumedProperty,
  universe: Universe,
  readsInput: (j: number) => Bool,
): Bool {
  return any(
    z3,
    tx.inputs.map((input, j) =>
      z3.And(
        input.present,
        encodeToken(z3, input, property.token, 'over', universe),
        consumedTriggerAt(property, universe, readsInput, input, j),
      ),
    ),
  );
}

/** The hypothesis an assumption adds on the inputs. */
export function assumptionHypothesis(z3: Z3, tx: SymbolicTx, hypothesis: AssumptionHypothesis, universe: Universe): Bool {
  return all(
    z3,
    tx.inputs.map((utxo) => z3.Implies(utxo.present, encodePredicate(z3, utxo, hypothesis.holds, 'over', universe))),
  );
}

// ---- exact concrete model evaluation (for sound demand-driven hypothesis CEGAR) ----

function modelBool(model: Map<string, string>, name: string): boolean {
  return model.get(name) === 'true';
}

function modelInt(model: Map<string, string>, name: string): bigint {
  return BigInt(model.get(name) ?? '0');
}

/** Exact concrete evaluation of `encodePredicate` on a Z3 model (matches `encodePredicate` 1-to-1). */
export function evalPredicateOnModel(
  utxo: Utxo,
  predicate: UtxoPredicate,
  polarity: Polarity,
  universe: Universe,
  model: Map<string, string>,
): boolean {
  switch (predicate.op) {
    case 'true':
      return true;
    case 'false':
      return false;
    case 'nft':
      return modelInt(model, utxo.capability.toString()) >= BigInt(Capability.IMMUTABLE);
    case 'authority':
      return modelInt(model, utxo.capability.toString()) >= BigInt(Capability.MUTABLE);
    case 'fungible':
      return modelInt(model, utxo.fts.toString()) > 0n;
    case 'category':
      return modelInt(model, utxo.category.toString()) === BigInt(universe.categoryId(predicate.category));
    case 'token':
      return evalTokenOnModel(utxo, predicate.pattern, polarity, universe, model);
    case 'on':
      return modelInt(model, utxo.script.toString()) === BigInt(universe.scriptId(predicate.contract));
    case 'burned':
      return modelInt(model, utxo.script.toString()) === BigInt(Script.BURN);
    case 'holdsTokenId':
      return (
        modelInt(model, utxo.category.toString()) !== BigInt(NO_CATEGORY) &&
        modelInt(model, utxo.capability.toString()) <= BigInt(Capability.IMMUTABLE)
      );
    case 'commitmentLength': {
      const len = modelInt(model, utxo.commitmentLength.toString());
      return predicate.lengths.some((expected) => len === BigInt(expected));
    }
    case 'commitmentMinLength':
      return modelInt(model, utxo.commitmentLength.toString()) >= BigInt(predicate.minLength);
    case 'not':
      return !evalPredicateOnModel(utxo, predicate.arg, flip(polarity), universe, model);
    case 'and':
      return predicate.args.every((arg) => evalPredicateOnModel(utxo, arg, polarity, universe, model));
    case 'or':
      return predicate.args.some((arg) => evalPredicateOnModel(utxo, arg, polarity, universe, model));
  }
}

function evalTokenOnModel(
  utxo: Utxo,
  pattern: TokenPattern,
  polarity: Polarity,
  universe: Universe,
  model: Map<string, string>,
): boolean {
  if (modelInt(model, utxo.category.toString()) !== BigInt(universe.categoryId(pattern.category))) return false;
  if (modelInt(model, utxo.capability.toString()) !== BigInt(CAPABILITY[pattern.capability])) return false;
  return evalCommitmentOnModel(utxo, pattern.commitment, polarity, model);
}

function evalCommitmentOnModel(
  utxo: Utxo,
  pattern: CommitmentPattern | undefined,
  polarity: Polarity,
  model: Map<string, string>,
): boolean {
  if (pattern === undefined) return true;
  const len = modelInt(model, utxo.commitmentLength.toString());
  if (pattern.exact !== undefined && !evalExactCommitmentOnModel(utxo, hexToBytes(pattern.exact), polarity, model)) {
    return false;
  }
  if (pattern.prefix !== undefined) {
    const prefix = hexToBytes(pattern.prefix);
    if (prefix.length > 0) {
      if (prefix.length === 1 || polarity === 'over') {
        if (len < BigInt(prefix.length) || modelInt(model, utxo.commitmentHead.toString()) !== BigInt(prefix[0])) {
          return false;
        }
      } else if (!evalExactCommitmentOnModel(utxo, prefix, 'under', model)) {
        return false;
      }
    }
  }
  if (pattern.length !== undefined && len !== BigInt(pattern.length)) return false;
  if (pattern.minLength !== undefined && len < BigInt(pattern.minLength)) return false;
  if (pattern.lengths !== undefined && !pattern.lengths.some((expected) => len === BigInt(expected))) return false;
  return true;
}

function evalExactCommitmentOnModel(utxo: Utxo, bytes: Uint8Array, polarity: Polarity, model: Map<string, string>): boolean {
  if (polarity === 'under' && bytes.length >= 2 && isZeroMagnitude(bytes)) return false;
  return (
    modelInt(model, utxo.commitmentLength.toString()) === BigInt(bytes.length) &&
    modelInt(model, utxo.commitmentHead.toString()) === BigInt(bytes.length > 0 ? bytes[0] : 0) &&
    modelInt(model, utxo.commitment.toString()) === bytesToBigNum(bytes)
  );
}

/** Return every `(i, k)` input pair where `model` violates a `PairedInvariant` hypothesis. */
export function violatedPairedPairsOnModel(
  tx: SymbolicTx,
  invariant: PairedInvariant,
  universe: Universe,
  model: Map<string, string>,
): { i: number; k: number }[] {
  const violated: { i: number; k: number }[] = [];
  const offset = BigInt(invariant.offset);
  for (let i = 0; i < tx.inputs.length; i += 1) {
    const first = tx.inputs[i];
    if (!modelBool(model, first.present.toString())) continue;
    if (!evalPredicateOnModel(first, invariant.holder, 'under', universe, model)) continue;
    const firstTx = modelInt(model, first.outpointTx.toString());
    const targetIdx = modelInt(model, first.outpointIndex.toString()) + offset;
    for (let k = 0; k < tx.inputs.length; k += 1) {
      if (i === k) continue;
      const other = tx.inputs[k];
      if (!modelBool(model, other.present.toString())) continue;
      if (modelInt(model, other.outpointTx.toString()) !== firstTx) continue;
      if (modelInt(model, other.outpointIndex.toString()) !== targetIdx) continue;
      if (!evalPredicateOnModel(other, effectiveCompanion(invariant), 'over', universe, model)) {
        violated.push({ i, k });
      }
    }
  }
  return violated;
}

/** Exact concrete check whether `model` satisfies `invariantHypothesis(tx, invariant)`. */
export function evalInvariantHypothesisOnModel(
  tx: SymbolicTx,
  invariant: Invariant,
  universe: Universe,
  model: Map<string, string>,
): boolean {
  if (invariant.kind === 'paired') return violatedPairedPairsOnModel(tx, invariant, universe, model).length === 0;
  if (invariant.kind === 'unique') {
    let count = 0;
    for (const utxo of tx.inputs) {
      if (
        modelBool(model, utxo.present.toString()) &&
        evalPredicateOnModel(utxo, invariant.matches, 'under', universe, model)
      ) {
        count += 1;
        if (count > 1) return false;
      }
    }
    return true;
  }
  return tx.inputs.every(
    (utxo) =>
      !modelBool(model, utxo.present.toString()) || evalPredicateOnModel(utxo, invariant.holds, 'over', universe, model),
  );
}

/** Exact concrete check whether `model` satisfies `assumptionHypothesis(tx, hypothesis)`. */
export function evalAssumptionHypothesisOnModel(
  tx: SymbolicTx,
  hypothesis: AssumptionHypothesis,
  universe: Universe,
  model: Map<string, string>,
): boolean {
  return tx.inputs.every(
    (utxo) =>
      !modelBool(model, utxo.present.toString()) || evalPredicateOnModel(utxo, hypothesis.holds, 'over', universe, model),
  );
}
