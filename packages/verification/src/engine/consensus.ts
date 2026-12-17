// The part of CashTokens validation that governs where tokens can come from: the per-category NFT tally,
// immutable-commitment matching, fungible conservation of the tallied categories and structural well-formedness.
// Satoshi conservation, standardness, time locks and signatures are left out: dropping a rule only admits more
// transactions, so a property proved here holds on chain.

import { Capability, MAX_CATEGORY, MAX_SCRIPT, NO_CATEGORY, Script, type SymbolicTx, type Utxo } from './model.js';
import { any, countIf, type Bool, type Num, type Z3 } from './z3.js';

/** Consensus maximum NFT commitment length (BCH 2026 rules). */
export const MAX_COMMITMENT_LENGTH = 128;

/** The consensus rules of a transaction, as a list of constraints. `categories` are the tallied category ids. */
export function consensusRules(z3: Z3, tx: SymbolicTx, categories: number[]): Bool[] {
  const rules: Bool[] = [];
  addStructure(z3, rules, tx.inputs);
  addStructure(z3, rules, tx.outputs);
  addOutpointRules(z3, rules, tx);
  addTokenTally(z3, rules, tx, categories);
  addImmutableMatching(z3, rules, tx, categories);
  return rules;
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
    rules.push(utxo.value.ge(0));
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

/**
 * The NFT tally per category without a minting input: no minting output, no more mutable outputs than mutable inputs,
 * no more NFT outputs than NFT inputs. A minting input lifts all of them for its category. Genesis is not modelled: no
 * analysed transaction creates one of the tallied categories (an assumption every result lists).
 */
function addTokenTally(z3: Z3, rules: Bool[], tx: SymbolicTx, categories: number[]): void {
  for (const category of categories) {
    const mintingIn = any(
      z3,
      tx.inputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MINTING)),
    );
    const mintingOut = countIf(
      z3,
      tx.outputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MINTING)),
    );
    const mutableIn = countIf(
      z3,
      tx.inputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MUTABLE)),
    );
    const mutableOut = countIf(
      z3,
      tx.outputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MUTABLE)),
    );
    const nftIn = countIf(
      z3,
      tx.inputs.map((utxo) => nftOf(z3, utxo, category)),
    );
    const nftOut = countIf(
      z3,
      tx.outputs.map((utxo) => nftOf(z3, utxo, category)),
    );
    rules.push(z3.Implies(z3.Not(mintingIn), mintingOut.eq(0)));
    rules.push(z3.Implies(z3.Not(mintingIn), mutableOut.le(mutableIn)));
    rules.push(z3.Implies(z3.Not(mintingIn), nftOut.le(nftIn)));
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
function addImmutableMatching(z3: Z3, rules: Bool[], tx: SymbolicTx, categories: number[]): void {
  const mintingIn = (category: Num): Bool =>
    any(
      z3,
      tx.inputs.map((utxo) => z3.And(utxo.present, utxo.category.eq(category), utxo.capability.eq(Capability.MINTING))),
    );
  const isImmutable = (utxo: Utxo): Bool => z3.And(utxo.present, utxo.capability.eq(Capability.IMMUTABLE));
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
    const mutableIn = countIf(
      z3,
      tx.inputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MUTABLE)),
    );
    const mutableOut = countIf(
      z3,
      tx.outputs.map((utxo) => capabilityOf(z3, utxo, category, Capability.MUTABLE)),
    );
    rules.push(z3.Implies(z3.Not(mintingIn(z3.Int.val(category))), mutableOut.add(unmatched).le(mutableIn)));
  }
  addCopyCounting(z3, rules, tx, categories, mintingIn, isImmutable);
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
    const copies = countIf(
      z3,
      tx.outputs.map((other) => z3.And(isImmutable(other), sameToken(other, output))),
    );
    const originals = countIf(
      z3,
      tx.inputs.map((input) => z3.And(isImmutable(input), sameToken(input, output))),
    );
    const mutables = countIf(
      z3,
      tx.inputs.map((input) =>
        z3.And(input.present, input.category.eq(output.category), input.capability.eq(Capability.MUTABLE)),
      ),
    );
    // mutable outputs of the category use up mutable inputs too (each unmatched immutable output needs one left over)
    const mutableOutputs = countIf(
      z3,
      tx.outputs.map((other) =>
        z3.And(other.present, other.category.eq(output.category), other.capability.eq(Capability.MUTABLE)),
      ),
    );
    const governed = z3.And(isImmutable(output), tallied(output), z3.Not(mintingIn(output.category)));
    rules.push(z3.Implies(governed, copies.add(mutableOutputs).le(originals.add(mutables))));
  }
}
