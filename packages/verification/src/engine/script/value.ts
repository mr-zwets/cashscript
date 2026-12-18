// The symbolic value language of the interpreter: what a stack item is known to be (an introspected field, a
// concatenation, a constant, ...). It carries no policy; turning values into constraints is capability.ts's job.

import type { Bool, Num } from '../z3.js';
import { bytesToNum } from './script.js';

/** A transaction field an introspection opcode reads, by side and meaning. */
export type Field =
  | 'utxoCat'
  | 'outCat'
  | 'utxoCommit'
  | 'outCommit'
  | 'utxoBytecode'
  | 'outBytecode'
  | 'utxoValue'
  | 'outValue'
  | 'utxoAmount'
  | 'outAmount';

type SeedKind = 'script' | 'category' | 'int' | 'opaque';

/** A constructor-argument seed: a locking-bytecode parameter, a category parameter, a symbolic integer, or an opaque value. */
export interface Seed {
  kind: SeedKind;
  /** Script id (kind 'script') or category id (kind 'category'). */
  id?: number;
  /** Symbolic integer expression (kind 'int'). */
  expr?: Num;
}

export type SVal =
  | { k: 'bytes'; v: Uint8Array }
  | { k: 'field'; f: Field; i: number }
  | { k: 'activeBytecode' }
  | { k: 'count'; of: 'in' | 'out' }
  | { k: 'cat'; parts: SVal[] }
  | { k: 'split'; v: SVal; at: number; side: 'L' | 'R' }
  // an input's outpoint transaction hash: opaque alone, a genesis category when a capability byte is appended
  | { k: 'outpoint'; i: number }
  | { k: 'seed'; seed: Seed; val?: Num }
  | { k: 'num'; e: Num | null }
  /**
   * A truth value with its predicate (null: unknown). `lossy` marks a predicate that is only a necessary condition for
   * the real comparison: it may be asserted where the script requires the value true, never negated.
   */
  | { k: 'bool'; e: Bool | null; lossy?: boolean }
  /** Opaque content of a known byte length (an OP_NUM2BIN result, a hash). */
  | { k: 'sized'; len: number }
  /** An `OP_NUM2BIN(val, len)` result carrying both its exact byte length and its symbolic integer value. */
  | { k: 'num2bin'; val: Num; len: number }
  /** A function argument: opaque content of a symbolic byte length. */
  | { k: 'arg'; len: Num; val?: Num }
  | { k: 'opaque' };

export const OPAQUE: SVal = { k: 'opaque' };

/** A (possibly unresolved) integer expression as a stack value. */
export const num = (e: Num | null): SVal => ({ k: 'num', e });
/** A concrete byte string as a stack value. */
export const constBytes = (v: Uint8Array): SVal => ({ k: 'bytes', v });

/** A function-argument placeholder of unknown content and length. */
export const ARG: SVal = OPAQUE;
/**
 * A function argument of the given symbolic length and, when given, the symbolic number it reads as where the script
 * does arithmetic or comparisons on it (any value: the model only relates it to what the script computes).
 */
export const argOfLength = (len: Num, val?: Num): SVal => ({ k: 'arg', len, ...(val ? { val } : {}) });
/** A constructor argument that is the locking bytecode of the contract with this script id. */
export function seedScript(id: number): SVal {
  return { k: 'seed', seed: { kind: 'script', id } };
}
/** A constructor argument (or literal) that is the 32-byte id of the category with this id. */
export function seedCategory(id: number): SVal {
  return { k: 'seed', seed: { kind: 'category', id } };
}
/** A symbolic integer constructor argument (used in economic verification mode). */
export function seedInt(expr: Num): SVal {
  return { k: 'seed', seed: { kind: 'int', expr } };
}
/** A constructor argument whose value is not modelled. */
export const seedOpaque: SVal = { k: 'seed', seed: { kind: 'opaque' } };
/** The function selector a multi-function contract branches on. */
export function seedSelector(index: number): SVal {
  return { k: 'bytes', v: numToBytes(index) };
}

/** A number as a minimal script number (little-endian sign-magnitude). */
export function numToBytes(n: number): Uint8Array {
  if (!Number.isSafeInteger(n)) throw new RangeError(`numToBytes requires a safe integer, got ${n}`);
  if (n === 0) return new Uint8Array();
  const out: number[] = [];
  let magnitude = Math.abs(n);
  while (magnitude > 0) {
    out.push(magnitude & 0xff);
    magnitude = Math.floor(magnitude / 256);
  }
  // the top bit of the last byte is the sign, so a magnitude with its own top bit set needs one more byte
  if ((out[out.length - 1] & 0x80) !== 0) out.push(0);
  if (n < 0) out[out.length - 1] |= 0x80;
  return new Uint8Array(out);
}

/** A bigint as a minimal script number. */
export function bigNumToBytes(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array();
  const out: number[] = [];
  let magnitude = n < 0n ? -n : n;
  while (magnitude > 0n) {
    out.push(Number(magnitude & 0xffn));
    magnitude >>= 8n;
  }
  if ((out[out.length - 1] & 0x80) !== 0) out.push(0);
  if (n < 0n) out[out.length - 1] |= 0x80;
  return new Uint8Array(out);
}

/** First concrete byte of a (possibly concatenated) constant, if known. */
export function leadingByte(v: SVal): number | null {
  if (v.k === 'bytes') return v.v.length > 0 ? v.v[0] : null;
  if (v.k === 'cat' && v.parts.length > 0) return leadingByte(v.parts[0]);
  return null;
}

export { bytesToNum };
