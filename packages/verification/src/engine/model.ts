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
export const MAX_CATEGORY = 63;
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

/** A tracked fixed-offset byte slice of a UTXO's NFT commitment, read as a signed or unsigned LE BCH VM script number. */
export interface CommitmentSliceVar {
  side: 'in' | 'out';
  index: number;
  offset: number;
  len: number;
  /** True when read as an unsigned little-endian integer (`OP_BIN2NUM(slice || 0x00)`), false/omitted for signed. */
  unsigned?: boolean;
  /** Z3 integer constant representing the numeric reading of `utxo.commitment[offset .. offset + len)`. */
  expr: Num;
  /** Z3 symbol name of `expr`. */
  symbol: string;
}

/** A tracked tail slice `commitment[offset .. end)` of a UTXO's NFT commitment, read as a BCH VM script number (`OP_BIN2NUM`). */
export interface CommitmentTailVar {
  side: 'in' | 'out';
  index: number;
  offset: number;
  expr: Num;
  symbol: string;
}

/** A symbolic transaction with fixed-capacity input and output vectors. */
export interface SymbolicTx {
  inputs: Utxo[];
  outputs: Utxo[];
  /** The symbol namespace of this transaction. */
  prefix: string;
  /** Symbolic transaction locktime (`OP_TXLOCKTIME`, non-negative integer). */
  locktime: Num;
  /** Lazily declared fixed-offset commitment slice variables, keyed by `${side}${index}.commit_${offset}_${len}`. */
  slices: Map<string, CommitmentSliceVar>;
  /** Lazily declared tail commitment slice variables, keyed by `${side}${index}.tail_${offset}`. */
  tailSlices: Map<string, CommitmentTailVar>;
  /** Monotonic per-transaction id allocator for fresh division quotient/remainder symbols. */
  nextDivId: () => number;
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
  let divCounter = 0;
  return {
    inputs: Array.from({ length: inputs }, (_unused, index) => declareUtxo(z3, prefix, 'in', index)),
    outputs: Array.from({ length: outputs }, (_unused, index) => declareUtxo(z3, prefix, 'out', index)),
    prefix,
    locktime: z3.Int.const(`${prefix}locktime`),
    slices: new Map(),
    tailSlices: new Map(),
    nextDivId: () => divCounter++,
  };
}

/**
 * Get (or lazily declare) the symbolic BCH script-number reading (`OP_BIN2NUM`) of the tail `commitment[offset .. end)`
 * on `tx.inputs[index]` or `tx.outputs[index]`.
 */
export function getCommitmentTail(z3: Z3, tx: SymbolicTx, side: 'in' | 'out', index: number, offset: number): Num {
  const key = `${side}${index}.tail_${offset}`;
  const existing = tx.tailSlices.get(key);
  if (existing) return existing.expr;
  const symbol = `${tx.prefix}${key}`;
  const expr = z3.Int.const(symbol);
  tx.tailSlices.set(key, { side, index, offset, expr, symbol });
  return expr;
}

/**
 * Get (or lazily declare) the symbolic BCH script-number reading (`OP_BIN2NUM`) of `commitment[offset .. offset + len)`
 * on `tx.inputs[index]` or `tx.outputs[index]`.
 */
export function getCommitmentSlice(
  z3: Z3,
  tx: SymbolicTx,
  side: 'in' | 'out',
  index: number,
  offset: number,
  len: number,
): Num {
  const key = `${side}${index}.commit_${offset}_${len}`;
  const existing = tx.slices.get(key);
  if (existing) return existing.expr;
  const symbol = `${tx.prefix}${key}`;
  const expr = z3.Int.const(symbol);
  tx.slices.set(key, { side, index, offset, len, expr, symbol });
  return expr;
}

/**
 * Get (or lazily declare) the symbolic unsigned little-endian reading (`OP_BIN2NUM(slice || 0x00)`) of
 * `commitment[offset .. offset + len)` on `tx.inputs[index]` or `tx.outputs[index]`.
 */
export function getUnsignedCommitmentSlice(
  z3: Z3,
  tx: SymbolicTx,
  side: 'in' | 'out',
  index: number,
  offset: number,
  len: number,
): Num {
  const key = `${side}${index}.ucommit_${offset}_${len}`;
  const existing = tx.slices.get(key);
  if (existing) return existing.expr;
  const symbol = `${tx.prefix}${key}`;
  const expr = z3.Int.const(symbol);
  tx.slices.set(key, { side, index, offset, len, unsigned: true, expr, symbol });
  return expr;
}

/** Maximum signed magnitude of a `len`-byte BCH script number (`2^(8*len - 1) - 1`). */
export function maxScriptNumMagnitude(len: number): bigint {
  if (len <= 0) return 0n;
  return (1n << BigInt(8 * len - 1)) - 1n;
}

/** Maximum unsigned value of a `len`-byte little-endian integer (`2^(8*len) - 1`). */
export function maxUnsignedScriptNum(len: number): bigint {
  if (len <= 0) return 0n;
  return (1n << BigInt(8 * len)) - 1n;
}

/** Options controlling which commitment slices receive axioms in `commitmentSliceAxioms`. */
export interface CommitmentSliceAxiomOptions {
  /**
   * Optional predicate selecting which slices receive axioms. When omitted, every slice on `tx` is included.
   */
  filter?: (slice: CommitmentSliceVar) => boolean;
  /**
   * Fast-path byte-width cap for emitting signed magnitude bounds (`±(2^(8*len-1) - 1)`).
   * This is a solver performance heuristic for standard <=8-byte numeric commitment fields, NOT a BCH_2025/2026 VM
   * limit (the BigInt VM supports much wider script numbers); omitting bounds on wider slices (typically opaque
   * byte blobs like hashes or pubkeys copied verbatim) is a sound over-approximation that avoids arbitrary-precision
   * blowup in QF_NIA. Defaults to `8`.
   */
  maxNumericSliceBytes?: number;
}

/**
 * Sound BCH VM axioms for commitment slices declared on `tx`:
 *  - signed magnitude bounds for `len`-byte script numbers (`len <= maxNumericSliceBytes`, default 8):
 *    `[-(2^(8*len-1)-1), +(2^(8*len-1)-1)]`
 *  - unsigned bounds for `len`-byte unsigned slices (`OP_BIN2NUM(slice || 0x00)`): `[0, 2^(8*len) - 1]`
 *  - bit-exact signed/unsigned coupling when both slices are declared at the same `(side, index, offset, len)`:
 *    `signed == ite(unsigned < 2^(8*len-1), unsigned, 2^(8*len-1) - unsigned)`
 *  - `[0..1)` linked exactly to `utxo.commitmentHead`
 *  - `[0..len)` signed slice linked to `utxo.commitment` when `utxo.commitmentLength == len`
 */
export function commitmentSliceAxioms(z3: Z3, tx: SymbolicTx, options: CommitmentSliceAxiomOptions = {}): Bool[] {
  const maxNumericBytes = options.maxNumericSliceBytes ?? 8;
  const filter = options.filter;
  const axioms: Bool[] = [];
  for (const slice of tx.slices.values()) {
    if (filter && !filter(slice)) continue;
    const utxo = slice.side === 'in' ? tx.inputs[slice.index] : tx.outputs[slice.index];
    if (slice.unsigned === true) {
      if (slice.len === 0) {
        axioms.push(slice.expr.eq(0));
      } else if (slice.len <= maxNumericBytes) {
        const maxUnsigned = maxUnsignedScriptNum(slice.len);
        axioms.push(slice.expr.ge(0), slice.expr.le(z3.Int.val(maxUnsigned)));
      }
      if (slice.offset === 0 && slice.len === 1) {
        axioms.push(z3.Implies(utxo.commitmentLength.ge(1), slice.expr.eq(utxo.commitmentHead)));
      }
      if (slice.len >= 1 && slice.len <= maxNumericBytes) {
        const signed = tx.slices.get(`${slice.side}${slice.index}.commit_${slice.offset}_${slice.len}`);
        if (signed && (!filter || filter(signed))) {
          const signBit = z3.Int.val(1n << BigInt(8 * slice.len - 1));
          axioms.push(signed.expr.eq(z3.If(slice.expr.lt(signBit), slice.expr, signBit.sub(slice.expr))));
        }
      }
      continue;
    }
    if (slice.len === 0) {
      axioms.push(slice.expr.eq(0));
    } else if (slice.len <= maxNumericBytes) {
      const maxMag = maxScriptNumMagnitude(slice.len);
      axioms.push(slice.expr.ge(z3.Int.val(-maxMag)), slice.expr.le(z3.Int.val(maxMag)));
    }
    if (slice.offset === 0 && slice.len === 1) {
      axioms.push(
        z3.Implies(
          utxo.commitmentLength.ge(1),
          slice.expr.eq(z3.If(utxo.commitmentHead.ge(0x80), utxo.commitmentHead.neg().add(0x80), utxo.commitmentHead)),
        ),
      );
    }
    if (slice.offset === 0 && slice.len <= maxNumericBytes) {
      axioms.push(z3.Implies(utxo.commitmentLength.eq(slice.len), slice.expr.eq(utxo.commitment)));
    }
  }
  for (const tail of tx.tailSlices.values()) {
    const utxo = tail.side === 'in' ? tx.inputs[tail.index] : tx.outputs[tail.index];
    for (const slice of tx.slices.values()) {
      if (slice.unsigned === true) continue;
      if (filter && !filter(slice)) continue;
      if (slice.side === tail.side && slice.index === tail.index && slice.offset === tail.offset) {
        axioms.push(z3.Implies(utxo.commitmentLength.eq(slice.offset + slice.len), tail.expr.eq(slice.expr)));
      }
    }
  }
  return axioms;
}
