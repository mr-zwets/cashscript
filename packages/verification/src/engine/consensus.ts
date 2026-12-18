// The part of CashTokens validation that governs where tokens can come from: the per-category NFT tally,
// immutable-commitment matching, fungible conservation of the tallied categories and structural well-formedness.
// Satoshi conservation, standardness, time locks and signatures are left out: dropping a rule only admits more
// transactions, so a property proved here holds on chain.

import { Capability, MAX_CATEGORY, MAX_SCRIPT, NO_CATEGORY, Script, type SymbolicTx, type Utxo } from './model.js';
import { any, countIf, type Bool, type Num, type Z3 } from './z3.js';

/** Consensus maximum NFT commitment length (BCH 2026 rules). */
export const MAX_COMMITMENT_LENGTH = 128;

/** Consensus maximum satoshi value per UTXO (21,000,000 BCH = 2.1e15 satoshis). */
export const MAX_SATOSHI_VALUE = 2_100_000_000_000_000n;

/** Consensus maximum CashTokens fungible token amount per UTXO (`INT64_MAX = 2^63 - 1`). */
export const MAX_FUNGIBLE_AMOUNT = 9_223_372_036_854_775_807n;

/**
 * How immutable-commitment matching is encoded in the consensus rules:
 * - `'full'`: full bipartite match matrix (`matches[out][inp]`) plus the copy-counting lemma.
 * - `'copy-only'`: omits the quadratic `matches[out][inp]` matrix while keeping token tallies and copy-counting.
 * - `'tally-only'`: omits both `matches[out][inp]` and copy-counting, keeping structure, outpoints, and token tallies.
 *
 * Omitting constraints strictly widens the set of admitted transactions (`tally-only ⊇ copy-only ⊇ full`), so `UNSAT`
 * in any relaxed mode is mathematically guaranteed `UNSAT` under `'full'`.
 */
export type MatchMode = 'full' | 'copy-only' | 'tally-only';

/** A concrete immutable NFT commitment identity in the symbolic model. */
export interface ConcreteImmutableToken {
  category: number;
  commitment: bigint;
  commitmentLength: number;
  commitmentHead: number;
}

/** Per-category immutable-matching violations found in a concrete Z3 model. */
export interface ImmutableCategoryViolation {
  category: number;
  /** Output commitments with zero matching immutable inputs (`immIn == 0`, `immOut > 0`). */
  forged: ConcreteImmutableToken[];
  /** Output commitments exceeding their immutable input count (`immOut > immIn >= 1`). */
  duplicated: ConcreteImmutableToken[];
}

export interface ConsensusOptions {
  matchMode?: MatchMode;
}

/** The consensus rules of a transaction, as a list of constraints. `categories` are the tallied category ids. */
export function consensusRules(z3: Z3, tx: SymbolicTx, categories: number[], options: ConsensusOptions = {}): Bool[] {
  const mode = options.matchMode ?? 'full';
  const rules: Bool[] = [];
  addStructure(z3, rules, tx.inputs);
  addStructure(z3, rules, tx.outputs);
  addOutpointRules(z3, rules, tx);
  addTokenTally(z3, rules, tx, categories);
  if (mode !== 'tally-only') {
    rules.push(...immutableMatchingRules(z3, tx, categories, mode));
  }
  return rules;
}

/**
 * Only the immutable-commitment matching rules (`'full'`, `'copy-only'`, `'matrix-only'`, or `'exists-only'`),
 * for demand-driven CEGAR refinement.
 */
export function immutableMatchingRules(
  z3: Z3,
  tx: SymbolicTx,
  categories: number[],
  mode: 'full' | 'copy-only' | 'matrix-only' | 'exists-only' = 'full',
): Bool[] {
  if (categories.length === 0) return [];
  const rules: Bool[] = [];
  if (mode === 'exists-only') {
    for (const category of categories) addCategoryExistsMatching(z3, rules, tx, category);
    return rules;
  }
  const mintingIn = (category: Num): Bool =>
    any(
      z3,
      tx.inputs.map((utxo) => z3.And(utxo.present, utxo.category.eq(category), utxo.capability.eq(Capability.MINTING))),
    );
  const isImmutable = (utxo: Utxo): Bool => z3.And(utxo.present, utxo.capability.eq(Capability.IMMUTABLE));
  if (mode === 'full' || mode === 'matrix-only') {
    addImmutableMatchMatrix(z3, rules, tx, categories, mintingIn, isImmutable);
  }
  if (mode === 'full' || mode === 'copy-only') {
    addCopyCounting(z3, rules, tx, categories, mintingIn, isImmutable);
  }
  return rules;
}

/**
 * Sound per-token copy-counting lemma for one concrete immutable commitment: without a minting input of its category,
 * `outputs(tok) + mutableOut <= inputs(tok) + mutableIn`. Mathematically implied by `addImmutableMatching`.
 */
export function concreteTokenCountRule(z3: Z3, tx: SymbolicTx, token: ConcreteImmutableToken): Bool {
  const mintingIn = mintingInVar(z3, tx, token.category);
  const netMut = netMutableVar(z3, tx, token.category);
  const matchesToken = (utxo: Utxo): Bool =>
    z3.And(
      utxo.present,
      utxo.category.eq(token.category),
      utxo.capability.eq(Capability.IMMUTABLE),
      utxo.commitment.eq(z3.Int.val(token.commitment)),
      utxo.commitmentLength.eq(token.commitmentLength),
      utxo.commitmentHead.eq(token.commitmentHead),
    );
  const tokDelta = netDelta(z3, tx.outputs.map(matchesToken), tx.inputs.map(matchesToken));
  return z3.Implies(z3.Not(mintingIn), tokDelta.add(netMut).le(0));
}

/**
 * Exact concrete check returning per-category immutable-matching violations in a Z3 model, separated into forged
 * commitments (`immIn == 0`) and duplicated commitments (`immOut > immIn >= 1`). Empty iff the model satisfies 100%
 * of `addImmutableMatching` (and hence `addCopyCounting`).
 *
 * Because matching edges connect inputs and outputs only within the same `(category, commitment, length, head)`
 * equivalence class, the maximum bipartite matching decomposes per class: a valid `matches[out][inp]` assignment
 * exists for category `c` iff (either a minting input of `c` exists, or)
 * `mutableOut + sum_k max(0, immOut[k] - immIn[k]) <= mutableIn`.
 */
export function analyzeImmutableMatchingViolations(
  tx: SymbolicTx,
  categories: number[],
  model: Map<string, string>,
): ImmutableCategoryViolation[] {
  const isPresent = (u: Utxo): boolean => model.get(u.present.toString()) === 'true';
  const intOf = (n: Num): bigint => BigInt(model.get(n.toString()) ?? '0');
  const commitKey = (u: Utxo): string => `${intOf(u.commitment)}|${intOf(u.commitmentLength)}|${intOf(u.commitmentHead)}`;

  const violations: ImmutableCategoryViolation[] = [];
  for (const category of categories) {
    const catBig = BigInt(category);
    let hasMintingIn = false;
    let mutIn = 0;
    const immIn = new Map<string, number>();
    for (const input of tx.inputs) {
      if (!isPresent(input) || intOf(input.category) !== catBig) continue;
      const cap = Number(intOf(input.capability));
      if (cap === Capability.MINTING) {
        hasMintingIn = true;
        break;
      }
      if (cap === Capability.MUTABLE) mutIn += 1;
      else if (cap === Capability.IMMUTABLE) {
        const key = commitKey(input);
        immIn.set(key, (immIn.get(key) ?? 0) + 1);
      }
    }
    if (hasMintingIn) continue;

    let mutOut = 0;
    const immOut = new Map<string, number>();
    for (const output of tx.outputs) {
      if (!isPresent(output) || intOf(output.category) !== catBig) continue;
      const cap = Number(intOf(output.capability));
      if (cap === Capability.MUTABLE) mutOut += 1;
      else if (cap === Capability.IMMUTABLE) {
        const key = commitKey(output);
        immOut.set(key, (immOut.get(key) ?? 0) + 1);
      }
    }
    let unmatched = 0;
    const forged: ConcreteImmutableToken[] = [];
    const duplicated: ConcreteImmutableToken[] = [];
    for (const [key, count] of immOut) {
      const orig = immIn.get(key) ?? 0;
      if (count > orig) {
        unmatched += count - orig;
        const [commitStr, lenStr, headStr] = key.split('|');
        const tok: ConcreteImmutableToken = {
          category,
          commitment: BigInt(commitStr),
          commitmentLength: Number(lenStr),
          commitmentHead: Number(headStr),
        };
        if (orig === 0) forged.push(tok);
        else duplicated.push(tok);
      }
    }
    if (mutOut + unmatched > mutIn) {
      violations.push({ category, forged, duplicated });
    }
  }
  return violations;
}

/** Tallied category ids for which a Z3 model violates `addImmutableMatching`. */
export function violatedImmutableCategories(tx: SymbolicTx, categories: number[], model: Map<string, string>): number[] {
  return analyzeImmutableMatchingViolations(tx, categories, model).map((v) => v.category);
}

/** Whether a Z3 model satisfies `addImmutableMatching` for every tallied category. */
export function modelSatisfiesImmutableMatching(tx: SymbolicTx, categories: number[], model: Map<string, string>): boolean {
  return analyzeImmutableMatchingViolations(tx, categories, model).length === 0;
}

/**
 * Structural well-formedness and presence. Absent slots are pinned to "no token", so they cannot carry a capability;
 * present slots respect category <-> token consistency; the present slots form a prefix.
 */
function addStructure(z3: Z3, rules: Bool[], slots: Utxo[]): void {
  slots.forEach((utxo, index) => {
    rules.push(utxo.capability.ge(Capability.NONE), utxo.capability.le(Capability.MINTING));
    rules.push(utxo.category.ge(0), utxo.category.le(MAX_CATEGORY));
    rules.push(utxo.script.ge(0), utxo.script.le(MAX_SCRIPT));
    rules.push(utxo.commitmentLength.ge(0), utxo.commitmentLength.le(MAX_COMMITMENT_LENGTH));
    rules.push(utxo.commitmentHead.ge(0), utxo.commitmentHead.le(0xff));
    rules.push(utxo.value.ge(0), utxo.value.le(z3.Int.val(MAX_SATOSHI_VALUE)));
    // An empty commitment reads as 0 and has no first byte; a one-byte commitment's reading is its byte,
    // sign-magnitude (0x81 reads as -1, 0x80 as 0)
    rules.push(z3.Implies(utxo.commitmentLength.eq(0), z3.And(utxo.commitment.eq(0), utxo.commitmentHead.eq(0))));
    rules.push(
      z3.Implies(
        utxo.commitmentLength.eq(1),
        utxo.commitment.eq(z3.If(utxo.commitmentHead.ge(0x80), utxo.commitmentHead.neg().add(0x80), utxo.commitmentHead)),
      ),
    );
    const hasNft = utxo.capability.ge(Capability.IMMUTABLE);
    const hasToken = z3.Or(hasNft, utxo.fts.gt(0));
    rules.push(
      z3.If(
        utxo.present,
        z3.And(
          utxo.fts.ge(0),
          utxo.fts.le(z3.Int.val(MAX_FUNGIBLE_AMOUNT)),
          z3.Eq(utxo.category.neq(NO_CATEGORY), hasToken),
          // introspection of a UTXO without an NFT pushes the empty commitment
          z3.Implies(z3.Not(hasNft), z3.And(utxo.commitment.eq(0), utxo.commitmentLength.eq(0))),
        ),
        z3.And(
          utxo.category.eq(NO_CATEGORY),
          utxo.fts.eq(0),
          utxo.capability.eq(Capability.NONE),
          utxo.script.eq(Script.ATTACKER),
          utxo.commitment.eq(0),
        ),
      ),
    );
    const previous = slots[index - 1];
    if (previous) rules.push(z3.Implies(utxo.present, previous.present));
  });
}

/**
 * Outpoints of the inputs: an outpoint index is non-negative, and no transaction spends one outpoint twice. The
 * transaction hash is an equality-only identity bounded to `0 .. inputs-1`: contracts only compare two inputs' hashes,
 * so all that is observable is the partition of the inputs into "same source transaction" classes, and every partition
 * of n inputs is realised with n values.
 */
function addOutpointRules(z3: Z3, rules: Bool[], tx: SymbolicTx): void {
  tx.inputs.forEach((utxo, index) => {
    rules.push(utxo.outpointIndex.ge(0));
    rules.push(utxo.outpointTx.ge(0), utxo.outpointTx.le(Math.max(tx.inputs.length - 1, 0)));
    for (let other = 0; other < index; other += 1) {
      const earlier = tx.inputs[other];
      rules.push(
        z3.Implies(
          z3.And(utxo.present, earlier.present),
          z3.Or(utxo.outpointTx.neq(earlier.outpointTx), utxo.outpointIndex.neq(earlier.outpointIndex)),
        ),
      );
    }
  });
}

function capabilityOf(z3: Z3, utxo: Utxo, category: number, capability: number): Bool {
  return z3.And(utxo.present, utxo.category.eq(category), utxo.capability.eq(capability));
}

function nftOf(z3: Z3, utxo: Utxo, category: number): Bool {
  return z3.And(utxo.present, utxo.category.eq(category), utxo.capability.ge(Capability.IMMUTABLE));
}

function mintingInVar(z3: Z3, tx: SymbolicTx, category: number): Bool {
  return z3.Bool.const(`${tx.prefix}c${category}.mintIn`);
}

function netMutableVar(z3: Z3, tx: SymbolicTx, category: number): Num {
  return z3.Int.const(`${tx.prefix}c${category}.netMut`);
}

/**
 * Exact algebraic paired-slot difference `countIf(outConds) - countIf(inConds)`:
 *   sum_{i < min(I, O)} (ite(!in_i && out_i, 1, 0) - ite(in_i && !out_i, 1, 0))
 *   + sum_{j >= I} ite(out_j, 1, 0) - sum_{i >= O} ite(in_i, 1, 0).
 * Mathematically identical to `countIf(outConds) - countIf(inConds)`, but lets the solver cancel same-index
 * token-preserving covenants (`in_i => out_i`) by unit propagation instead of branching over `2^I` slot subsets.
 */
function netDelta(z3: Z3, outConds: Bool[], inConds: Bool[]): Num {
  const paired = Math.min(outConds.length, inConds.length);
  let acc: Num = z3.Int.val(0);
  for (let i = 0; i < paired; i += 1) {
    const added = z3.If(z3.And(z3.Not(inConds[i]), outConds[i]), z3.Int.val(1), z3.Int.val(0));
    const removed = z3.If(z3.And(inConds[i], z3.Not(outConds[i])), z3.Int.val(1), z3.Int.val(0));
    acc = acc.add(added).sub(removed);
  }
  for (let j = paired; j < outConds.length; j += 1) {
    acc = acc.add(z3.If(outConds[j], z3.Int.val(1), z3.Int.val(0)));
  }
  for (let i = paired; i < inConds.length; i += 1) {
    acc = acc.sub(z3.If(inConds[i], z3.Int.val(1), z3.Int.val(0)));
  }
  return acc;
}

/**
 * The NFT tally per category without a minting input: no minting output, no more mutable outputs than mutable inputs,
 * no more NFT outputs than NFT inputs. A minting input lifts all of them for its category. Genesis is not modelled: no
 * analysed transaction creates one of the tallied categories (an assumption every result lists).
 */
function addTokenTally(z3: Z3, rules: Bool[], tx: SymbolicTx, categories: number[]): void {
  for (const category of categories) {
    const mintingIn = mintingInVar(z3, tx, category);
    rules.push(
      z3.Eq(
        mintingIn,
        any(
          z3,
          tx.inputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MINTING)),
        ),
      ),
    );
    const mintingOut = any(
      z3,
      tx.outputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MINTING)),
    );
    const netMut = netMutableVar(z3, tx, category);
    rules.push(
      netMut.eq(
        netDelta(
          z3,
          tx.outputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MUTABLE)),
          tx.inputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MUTABLE)),
        ),
      ),
    );
    const netNft = netDelta(
      z3,
      tx.outputs.map((utxo) => nftOf(z3, utxo, category)),
      tx.inputs.map((utxo) => nftOf(z3, utxo, category)),
    );
    rules.push(z3.Implies(z3.Not(mintingIn), z3.Not(mintingOut)));
    rules.push(z3.Implies(z3.Not(mintingIn), netMut.le(0)));
    rules.push(z3.Implies(z3.Not(mintingIn), netNft.le(0)));
    // fungible tokens of an existing category are never created
    rules.push(fungibleOf(z3, tx.outputs, category).le(fungibleOf(z3, tx.inputs, category)));
  }
}

function fungibleOf(z3: Z3, slots: Utxo[], category: number): Num {
  return slots.reduce<Num>(
    (acc, utxo) => acc.add(z3.If(z3.And(utxo.present, utxo.category.eq(category)), utxo.fts, z3.Int.val(0))),
    z3.Int.val(0),
  );
}

/**
 * Immutable-commitment matching: without a minting input, every immutable output NFT is matched to a distinct
 * immutable input NFT of its category with the same commitment, or consumes one mutable input. Commitment identity is
 * the model's (reading, length, first byte), which equal bytes always share, so the model matches at least everything
 * the chain matches. Encoded with a boolean match matrix and cardinality sums.
 */
/**
 * Existence-only immutable matching lemma for one category: without a minting input, the number of governed immutable
 * outputs that have NO immutable input with the same commitment, plus mutable outputs, cannot exceed mutable inputs.
 * Zero match-matrix variables and zero O(O^2) copy sums; refutes every forged commitment of the category in one step.
 */
function addCategoryExistsMatching(z3: Z3, rules: Bool[], tx: SymbolicTx, category: number): void {
  const mintingIn = mintingInVar(z3, tx, category);
  const netMut = netMutableVar(z3, tx, category);
  const governed = tx.outputs.map((output, out) => {
    const lit = z3.Bool.const(`${tx.prefix}e${category}.out${out}.governed`);
    rules.push(
      z3.Eq(
        lit,
        z3.And(output.present, output.category.eq(category), output.capability.eq(Capability.IMMUTABLE), z3.Not(mintingIn)),
      ),
    );
    return lit;
  });
  const immIn = tx.inputs.map((input, inp) => {
    const lit = z3.Bool.const(`${tx.prefix}e${category}.in${inp}.imm`);
    rules.push(z3.Eq(lit, z3.And(input.present, input.category.eq(category), input.capability.eq(Capability.IMMUTABLE))));
    return lit;
  });
  const sameCommit = (a: Utxo, b: Utxo): Bool =>
    z3.And(a.commitment.eq(b.commitment), a.commitmentLength.eq(b.commitmentLength), a.commitmentHead.eq(b.commitmentHead));
  const unmatchedExists = countIf(
    z3,
    tx.outputs.map((output, out) =>
      z3.And(
        governed[out],
        z3.Not(
          any(
            z3,
            tx.inputs.map((input, inp) => z3.And(immIn[inp], sameCommit(input, output))),
          ),
        ),
      ),
    ),
  );
  rules.push(z3.Implies(z3.Not(mintingIn), unmatchedExists.add(netMut).le(0)));
}

function addImmutableMatchMatrix(
  z3: Z3,
  rules: Bool[],
  tx: SymbolicTx,
  categories: number[],
  mintingIn: (category: Num) => Bool,
  isImmutable: (utxo: Utxo) => Bool,
): void {
  const tallied = (utxo: Utxo): Bool =>
    any(
      z3,
      categories.map((category) => utxo.category.eq(category)),
    );

  const matches = tx.outputs.map((_output, out) =>
    tx.inputs.map((_input, inp) => z3.Bool.const(`${tx.prefix}out${out}.matches.in${inp}`)),
  );
  tx.outputs.forEach((output, out) => {
    const governed = z3.And(isImmutable(output), tallied(output), z3.Not(mintingIn(output.category)));
    tx.inputs.forEach((input, inp) => {
      rules.push(
        z3.Implies(
          matches[out][inp],
          z3.And(
            governed,
            isImmutable(input),
            input.category.eq(output.category),
            input.commitment.eq(output.commitment),
            input.commitmentLength.eq(output.commitmentLength),
            input.commitmentHead.eq(output.commitmentHead),
          ),
        ),
      );
    });
    rules.push(countIf(z3, matches[out]).le(1));
  });
  tx.inputs.forEach((_input, inp) =>
    rules.push(
      countIf(
        z3,
        matches.map((row) => row[inp]),
      ).le(1),
    ),
  );
  for (const category of categories) {
    const unmatched = countIf(
      z3,
      tx.outputs.map((output, out) =>
        z3.And(isImmutable(output), output.category.eq(category), z3.Not(any(z3, matches[out]))),
      ),
    );
    rules.push(z3.Implies(z3.Not(mintingInVar(z3, tx, category)), unmatched.add(netMutableVar(z3, tx, category)).le(0)));
  }
}

/**
 * A redundant counting lemma, implied by the matching above: without a minting input, the immutable outputs carrying
 * one token (category and commitment), plus the mutable outputs of the category, are at most the immutable inputs
 * carrying it plus the mutable inputs of the category. Stated per output, it lets the solver refute "one more copy than there are originals" by arithmetic
 * instead of a pigeonhole search over the match matrix, which otherwise times out on contracts that recreate
 * identity NFTs. It removes no model of the rules above.
 */
function addCopyCounting(
  z3: Z3,
  rules: Bool[],
  tx: SymbolicTx,
  categories: number[],
  mintingIn: (category: Num) => Bool,
  isImmutable: (utxo: Utxo) => Bool,
): void {
  const tallied = (utxo: Utxo): Bool =>
    any(
      z3,
      categories.map((category) => utxo.category.eq(category)),
    );
  const sameToken = (a: Utxo, b: Utxo): Bool =>
    z3.And(
      a.category.eq(b.category),
      a.commitment.eq(b.commitment),
      a.commitmentLength.eq(b.commitmentLength),
      a.commitmentHead.eq(b.commitmentHead),
    );
  for (const output of tx.outputs) {
    const copyDelta = netDelta(
      z3,
      tx.outputs.map((other) => z3.And(isImmutable(other), sameToken(other, output))),
      tx.inputs.map((input) => z3.And(isImmutable(input), sameToken(input, output))),
    );
    const mutDelta = netDelta(
      z3,
      tx.outputs.map((other) =>
        z3.And(other.present, other.category.eq(output.category), other.capability.eq(Capability.MUTABLE)),
      ),
      tx.inputs.map((input) =>
        z3.And(input.present, input.category.eq(output.category), input.capability.eq(Capability.MUTABLE)),
      ),
    );
    const governed = z3.And(isImmutable(output), tallied(output), z3.Not(mintingIn(output.category)));
    rules.push(z3.Implies(governed, copyDelta.add(mutDelta).le(0)));
  }
}
