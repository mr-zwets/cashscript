// The specification a front end hands to the verifier, independent of where it came from (the kinds file is one front
// end). It has four parts:
//  - STATE invariants: which tokens may exist where, in what shape (a predicate every present UTXO satisfies), and
//    paired invariants (a holder's companion sits one outpoint index after it). Each is assumed of the inputs and
//    discharged on the outputs of every transaction; together with the base case they hold forever.
//  - TRANSITION properties: relations between a transaction's inputs and outputs (a consumed single-use token does not
//    survive). Checked under the state invariants, never assumed.
//  - ASSUMPTIONS: trusted facts about the deployment, listed in every result; some add a hypothesis on the inputs.
//  - UNSUPPORTED declarations: never dropped silently; a property becomes UNKNOWN, an assumption is listed as unused.

/** An NFT capability; `none` is an immutable NFT. */
export type NftCapability = 'none' | 'mutable' | 'minting';

/** The commitment part of a token shape: exact bytes, a prefix, a length, a minimum length, or allowed lengths. */
export interface CommitmentPattern {
  exact?: string;
  prefix?: string;
  length?: number;
  minLength?: number;
  lengths?: number[];
}

/** A token shape: an NFT of this category and capability whose commitment fits the pattern. */
export interface TokenPattern {
  category: string;
  capability: NftCapability;
  commitment?: CommitmentPattern;
}

/** A predicate over one UTXO. */
export type UtxoPredicate =
  | { op: 'true' }
  | { op: 'false' }
  // carries an NFT
  | { op: 'nft' }
  // carries a mutable or minting NFT
  | { op: 'authority' }
  // carries fungible tokens
  | { op: 'fungible' }
  // its token category is
  | { op: 'category'; category: string }
  // carries an NFT of this shape
  | { op: 'token'; pattern: TokenPattern }
  // locked by this contract
  | { op: 'on'; contract: string }
  // a provably unspendable OP_RETURN output
  | { op: 'burned' }
  // carries a bare 32-byte tokenCategory (fungible-only or immutable NFT: category != NO_CATEGORY && capability <= IMMUTABLE)
  | { op: 'holdsTokenId' }
  // commitment byte length belongs to the allowed exact lengths set
  | { op: 'commitmentLength'; lengths: number[] }
  // commitment byte length is at least minLength
  | { op: 'commitmentMinLength'; minLength: number }
  | { op: 'not'; arg: UtxoPredicate }
  | { op: 'and'; args: UtxoPredicate[] }
  | { op: 'or'; args: UtxoPredicate[] };

interface Statement {
  id: string;
  /** Plain-language statement, as reported. */
  statement: string;
  /** The declarations it comes from (kinds file paths). */
  sources: string[];
}

/** Every present UTXO satisfies `holds`. */
export interface StateInvariant extends Statement {
  kind: 'placement' | 'closure' | 'holder-shape' | 'identity' | 'state-lengths';
  /**
   * `declared`: a property of the declarations, reported. `derived`: implied by declared invariants, so its base case
   * is theirs; a helper hypothesis, still discharged like the others.
   */
  role: 'declared' | 'derived';
  holds: UtxoPredicate;
}

/**
 * A UTXO satisfying `holder` has a UTXO satisfying `companion` at the output index `offset` away (the next, or the
 * previous) in the transaction that created it.
 */
export interface PairedInvariant extends Statement {
  kind: 'paired';
  role: 'declared';
  holder: UtxoPredicate;
  companion: UtxoPredicate;
  offset: 1 | -1;
  /** Companion UTXO carries a bare 32-byte `tokenCategory` (`category != NO_CATEGORY && capability <= IMMUTABLE`). */
  companionHoldsTokenId?: boolean;
  /** Allowed exact byte lengths for the companion UTXO commitment. */
  companionCommitmentLengths?: number[];
}

/**
 * At most one UTXO satisfies `matches`. Assumed of the inputs as "at most one input", and discharged per transaction
 * as "no more outputs than inputs satisfy it": a transaction that never increases the number keeps it at most one
 * forever, given the base case.
 */
export interface UniqueInvariant extends Statement {
  kind: 'unique';
  role: 'declared';
  matches: UtxoPredicate;
}

export type Invariant = StateInvariant | PairedInvariant | UniqueInvariant;

/**
 * A single-use token that a transaction uses does not survive it: no output that is not burned carries the same token.
 * `read`: used means a function that runs introspects the input's token (category or commitment); `spent`: used means
 * the UTXO holding it on this contract is spent.
 */
export interface ConsumedProperty extends Statement {
  kind: 'consumed';
  token: TokenPattern;
  trigger: { kind: 'read' } | { kind: 'spent'; contract: string };
}

export type TransitionProperty = ConsumedProperty;

/** A hypothesis an assumption adds on the inputs. */
export type AssumptionHypothesis = { kind: 'each-input'; holds: UtxoPredicate };

export interface Assumption extends Statement {
  hypothesis?: AssumptionHypothesis;
}

/** A declaration the verifier does not use. */
export interface Unsupported {
  declaration: string;
  reason: string;
  /** A property becomes UNKNOWN; an assumption is listed as not used. */
  kind: 'property' | 'assumption';
}

/** How one declaration of the input was classified. */
export interface LedgerEntry {
  declaration: string;
  classification: 'assumption' | 'invariant' | 'property' | 'unsupported' | 'definition';
  /** The ids of what it became. */
  becomes: string[];
}

export interface Specification {
  categories: string[];
  contracts: string[];
  invariants: Invariant[];
  properties: TransitionProperty[];
  assumptions: Assumption[];
  unsupported: Unsupported[];
  ledger: LedgerEntry[];
}

export const T: UtxoPredicate = { op: 'true' };
export const F: UtxoPredicate = { op: 'false' };
export const not = (arg: UtxoPredicate): UtxoPredicate => ({ op: 'not', arg });
export const and = (...args: UtxoPredicate[]): UtxoPredicate => ({ op: 'and', args });
export const or = (...args: UtxoPredicate[]): UtxoPredicate => ({ op: 'or', args });
export const token = (pattern: TokenPattern): UtxoPredicate => ({ op: 'token', pattern });
export const on = (contract: string): UtxoPredicate => ({ op: 'on', contract });
export const category = (name: string): UtxoPredicate => ({ op: 'category', category: name });
export const implies = (a: UtxoPredicate, b: UtxoPredicate): UtxoPredicate => or(not(a), b);
export const holdsTokenId: UtxoPredicate = { op: 'holdsTokenId' };
export const commitmentLength = (...lengths: number[]): UtxoPredicate => ({ op: 'commitmentLength', lengths });
export const commitmentMinLength = (minLength: number): UtxoPredicate => ({ op: 'commitmentMinLength', minLength });
