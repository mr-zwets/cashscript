// The symbolic transaction: fixed-capacity input and output vectors of symbolic UTXOs. Token categories and locking
// scripts are small integer identities, which is all the properties need: which category or script equals which.

import type { Bool, Num, Z3 } from './z3.js';

/**
 * NFT capability as an integer, so the consensus tally can count over it. `NONE` (-1) means "no NFT on this UTXO".
 * Introspection concatenates a one-byte capability onto the 32-byte category; the model keeps the (category,
 * capability) pair instead of the 32/33-byte string.
 */
export const Capability = {
  NONE: -1,
  IMMUTABLE: 0,
  MUTABLE: 1,
  MINTING: 2,
} as const;

/** Category id 0 is "no token category" (a UTXO without tokens). */
export const NO_CATEGORY = 0;

/**
 * Category and script ids are bounded to a finite range, which turns the solver's search over free outputs into a
 * finite problem. The bounds only need to cover the ids the caller assigns; the attacker can still pick any value in
 * range, so bounding hides nothing.
 */
export const MAX_CATEGORY = 31;
export const MAX_SCRIPT = 63;

/**
 * Reserved locking-script ids; the caller assigns ids from `FIRST_CONTRACT` on, one per contract of the system.
 *  - ATTACKER: any script that is neither a contract of the system nor a burn.
 *  - BURN: a provably unspendable OP_RETURN output. It still takes an NFT slot in the consensus tally.
 */
export const Script = {
  ATTACKER: 0,
  BURN: 1,
  FIRST_CONTRACT: 2,
} as const;

/** A symbolic UTXO (a transaction input or output). */
export interface Utxo {
  /** Satoshi value. */
  value: Num;
  /** Token category id (NO_CATEGORY without tokens). */
  category: Num;
  /** Fungible token amount. */
  fts: Num;
  /** NFT capability (see {@link Capability}). */
  capability: Num;
  /** Locking-script id (see {@link Script}). */
  script: Num;
  /**
   * The NFT commitment as an integer: its little-endian sign-magnitude reading (the VM's number reading of the bytes).
   * With the length and the first byte it identifies the bytes up to negative-zero encodings.
   */
  commitment: Num;
  /** NFT commitment byte length (0 without an NFT). */
  commitmentLength: Num;
  /** First byte of the NFT commitment (0..255; 0 when it is empty). */
  commitmentHead: Num;
  /**
   * Identity of the transaction this UTXO was created by (its outpoint's transaction hash) as a small integer. Inputs
   * only. Contracts only compare two inputs' outpoint hashes, and any equality pattern over n inputs is realised with
   * n distinct values, so the bounded domain loses nothing.
   */
  outpointTx: Num;
  /** The outpoint's output index (>= 0). Inputs only. */
  outpointIndex: Num;
  /** Whether the transaction has this slot at all. */
  present: Bool;
}

/** A symbolic transaction with fixed-capacity input and output vectors. */
export interface SymbolicTx {
  inputs: Utxo[];
  outputs: Utxo[];
  /** The symbol namespace of this transaction. */
  prefix: string;
}

// Every declared transaction gets its own namespace: Z3 identifies constants by name, so two builds in one context
// sharing `in0.category` would share the constant.
let txCounter = 0;

function declareUtxo(z3: Z3, prefix: string, side: 'in' | 'out', index: number): Utxo {
  const name = (field: string): string => `${prefix}${side}${index}.${field}`;
  return {
    value: z3.Int.const(name('value')),
    category: z3.Int.const(name('category')),
    fts: z3.Int.const(name('fts')),
    capability: z3.Int.const(name('capability')),
    script: z3.Int.const(name('script')),
    commitment: z3.Int.const(name('commitment')),
    commitmentLength: z3.Int.const(name('commitmentLength')),
    commitmentHead: z3.Int.const(name('commitmentHead')),
    outpointTx: z3.Int.const(name('outpointTx')),
    outpointIndex: z3.Int.const(name('outpointIndex')),
    present: z3.Bool.const(name('present')),
  };
}

/** Declare a fresh symbolic transaction; no constraints are added here (see `consensusRules`). */
export function declareTx(z3: Z3, inputs: number, outputs: number): SymbolicTx {
  const prefix = `t${txCounter++}.`;
  return {
    inputs: Array.from({ length: inputs }, (_unused, index) => declareUtxo(z3, prefix, 'in', index)),
    outputs: Array.from({ length: outputs }, (_unused, index) => declareUtxo(z3, prefix, 'out', index)),
    prefix,
  };
}
