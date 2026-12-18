// The abstraction layer: it reads the interpreter's symbolic stack values as constraints on the transaction model, and
// decides which comparisons are worth a constraint at all. Its obligation is conservativeness, not faithfulness: it
// emits a constraint only for comparisons it models (token-category identity, locking-script identity, counts, values
// and amounts, commitment length / first byte / reading, outpoints); everything else yields no constraint, which only
// widens the set of admitted transactions. The dual obligation, that the stack routing feeding it is faithful, belongs
// to the interpreter.

import {
  Capability,
  NO_CATEGORY,
  Script,
  getCommitmentSlice,
  getUnsignedCommitmentSlice,
  maxUnsignedScriptNum,
  type SymbolicTx,
} from '../model.js';
import type { Bool, Num, Z3 } from '../z3.js';
import { Op, bytesToBigNum } from './script.js';
import { bytesToNum, leadingByte, numToBytes, type SVal } from './value.js';

/**
 * Category id base for categories created in the transaction (genesis), offset by the identity of the spent outpoint
 * transaction: a genesis category is the hash of the transaction its first input spends, so two inputs spending the
 * same transaction derive the same category. The range (GENESIS_BASE .. GENESIS_BASE + inputs - 1) stays above every
 * declared id and within MAX_CATEGORY.
 */
export const GENESIS_BASE = 20;

// Suffix classes of a category-like byte string, i.e. what `tokenCategory` (with an appended capability byte) can
// serialise to. 0..3 are introspection results; 4..9 arise only from appending a byte to a non-bare base and equal no
// introspection result, though two of them can equal each other.
//   0: empty   1: bare 32 bytes   2: cat+01   3: cat+02   4: "01" alone   5: "02" alone
//   6: cat+01+01   7: cat+01+02   8: cat+02+01   9: cat+02+02
const APPEND_CLASS: Record<number, Record<number, number>> = {
  0: { [Capability.MUTABLE]: 4, [Capability.MINTING]: 5 },
  1: { [Capability.MUTABLE]: 2, [Capability.MINTING]: 3 },
  2: { [Capability.MUTABLE]: 6, [Capability.MINTING]: 7 },
  3: { [Capability.MUTABLE]: 8, [Capability.MINTING]: 9 },
};

// Commitment constants longer than this are not read as a number (outside the exact range of a JS number)
const MAX_COMMITMENT_CONST_BYTES = 6;

/** The constant is the capability suffix of no token category at all. */
const NO_SUFFIX = -1;

function isMinimalNumber(v: Uint8Array): boolean {
  if (v.length > MAX_COMMITMENT_CONST_BYTES) return false;
  const minimal = numToBytes(bytesToNum(v));
  return minimal.length === v.length && minimal.every((byte, i) => byte === v[i]);
}

/**
 * A modelled equality. `e` is null when the comparison is not modelled. `lossy` marks `e` as a necessary condition
 * only: a script id stands for a class of scripts (every P2PKH is ATTACKER, every nulldata is BURN) and a commitment
 * reading identifies several byte strings, so `e` is implied by the real equality but does not imply it. A lossy `e`
 * is asserted only where the script requires the comparison true, never negated. Category equality is exact.
 */
export interface EqualityResult {
  e: Bool | null;
  lossy: boolean;
}

/** Reads stack values as constraints on a transaction. */
export interface CapabilityModel {
  /** OP_EQUAL / OP_EQUALVERIFY. */
  equalConstraint(a: SVal, b: SVal): EqualityResult;
  /** OP_NUMEQUAL(VERIFY): a count / value / amount / selector comparison. */
  numEqResult(a: SVal, b: SVal): SVal;
  /** A numeric ordering comparison. */
  compare(op: number, top: SVal, second: SVal): SVal;
  /** OP_SIZE: the byte length as a model integer, or null when unknown. */
  lengthOf(v: SVal): Num | null;
  /** The number a stack item stands for, or null when it is not a resolvable number. */
  numValue(v: SVal): Num | null;
  /** How many inputs the transaction has. */
  inCount: Num;
  /** How many outputs the transaction has. */
  outCount: Num;
}

/** Fixed-offset commitment slice descriptor (signed or unsigned LE integer). */
export interface DeclaredSlice {
  offset: number;
  len: number;
  unsigned?: boolean;
}

/** Options controlling economic-mode slice and arithmetic tracking in the capability model. */
export interface CapabilityModelOptions {
  /** Enable fixed-offset commitment slice equality and `OP_NUM2BIN` / `OP_CAT` field extraction. */
  economicMode?: boolean;
  /** Fixed-offset commitment slices (e.g. from struct declarations) to propagate across whole/sub-commitment copies. */
  declaredSlices?: ReadonlyArray<DeclaredSlice>;
}

/** A canonical byte-slice view of an input or output UTXO's NFT commitment. */
export interface CommitSlice {
  side: 'in' | 'out';
  index: number;
  offset: number;
  /** Concrete byte length, or null when the slice runs to the end of the commitment. */
  len: number | null;
}

/** Resolve a stack value composed of nested `OP_SPLIT`s on a commitment field to a canonical slice. */
export function commitSliceView(v: SVal): CommitSlice | null {
  if (v.k === 'field' && v.f === 'utxoCommit') return { side: 'in', index: v.i, offset: 0, len: null };
  if (v.k === 'field' && v.f === 'outCommit') return { side: 'out', index: v.i, offset: 0, len: null };
  if (v.k === 'split') {
    const inner = commitSliceView(v.v);
    if (!inner || v.at < 0 || (inner.len !== null && v.at > inner.len)) return null;
    if (v.side === 'L') return { side: inner.side, index: inner.index, offset: inner.offset, len: v.at };
    return {
      side: inner.side,
      index: inner.index,
      offset: inner.offset + v.at,
      len: inner.len === null ? null : inner.len - v.at,
    };
  }
  return null;
}

type CatView = {
  catId: Num | number;
  cls: Num | number;
  utxo?: { category: Num; capability: Num };
  outpointGuard?: number;
};
type ScriptView = { kind: 'in' | 'out'; i: number } | { kind: 'const'; id: number };
type HeadView = { head: Num | number; guard: Bool | null; fromSlot: boolean };

export function makeCapabilityModel(
  z3: Z3,
  tx: SymbolicTx,
  _activeIndex: number,
  options: CapabilityModelOptions = {},
): CapabilityModel {
  const economic = options.economicMode === true;
  const declaredSlices = options.declaredSlices ?? [];
  const outCount = countPresent(z3, tx, 'out');
  const inCount = countPresent(z3, tx, 'in');
  const exact = (e: Bool): EqualityResult => ({ e, lossy: false });
  const lossy = (e: Bool): EqualityResult => ({ e, lossy: true });
  const NONE: EqualityResult = { e: null, lossy: false };

  const eqInt = (a: Num | number, b: Num | number): Bool => {
    if (typeof a === 'number' && typeof b === 'number') return z3.Bool.val(a === b);
    return typeof a === 'number' ? (b as Num).eq(a) : a.eq(b);
  };

  // ---- token categories: the byte serialisation of tokenCategory, captured as (category id, suffix class) ----
  const catClass = (i: number, side: 'in' | 'out'): Num => {
    const utxo = side === 'in' ? tx.inputs[i] : tx.outputs[i];
    return z3.If(
      utxo.category.eq(NO_CATEGORY),
      z3.Int.val(0),
      z3.If(
        utxo.capability.le(Capability.IMMUTABLE),
        z3.Int.val(1),
        z3.If(utxo.capability.eq(Capability.MUTABLE), z3.Int.val(2), z3.Int.val(3)),
      ),
    );
  };

  function catView(v: SVal): CatView | null {
    if (v.k === 'field' && v.f === 'utxoCat') {
      const utxo = tx.inputs[v.i];
      return { catId: utxo.category, cls: catClass(v.i, 'in'), utxo };
    }
    if (v.k === 'field' && v.f === 'outCat') {
      const utxo = tx.outputs[v.i];
      return { catId: utxo.category, cls: catClass(v.i, 'out'), utxo };
    }
    if (v.k === 'split' && v.at === 32 && v.side === 'L') {
      const inner = catView(v.v);
      // split(32)[0] is always the bare 32 bytes; preserve outpointGuard so non-genesis outpoints are not over-constrained
      if (inner) {
        return {
          catId: inner.catId,
          cls: 1,
          ...(inner.outpointGuard === undefined ? {} : { outpointGuard: inner.outpointGuard }),
        };
      }
    }
    if (v.k === 'cat' && v.parts.length === 2) return appendedCategory(v.parts[0], v.parts[1]);
    if (v.k === 'bytes' && v.v.length === 0) return { catId: NO_CATEGORY, cls: 0 };
    if (v.k === 'seed' && v.seed.kind === 'category') return { catId: v.seed.id as number, cls: 1 };
    return null;
  }

  // A base category (another category view, or a bare outpoint hash, which creates a genesis category when
  // outpointIndex == 0) with a capability byte appended. When derived from an outpoint, the category id equality holds
  // only when `outpointIndex == 0` (sibling non-genesis outputs can carry the txid of an existing declared category),
  // whereas the suffix class (33-byte mutable/minting) holds unconditionally.
  function appendedCategory(a: SVal, b: SVal): CatView | null {
    const base = catView(a);
    const outpointGuard = base ? base.outpointGuard : a.k === 'outpoint' ? a.i : undefined;
    const baseId: Num | number | null =
      base?.catId ?? (a.k === 'outpoint' ? tx.inputs[a.i].outpointTx.add(GENESIS_BASE) : null);
    const suffix =
      b.k === 'bytes' && b.v.length === 1 && (b.v[0] === Capability.MUTABLE || b.v[0] === Capability.MINTING)
        ? b.v[0]
        : null;
    if (baseId === null || suffix === null) return null;
    const baseClass: Num | number = base ? base.cls : 1;
    if (typeof baseClass === 'number') {
      const cls = APPEND_CLASS[baseClass]?.[suffix];
      return cls === undefined ? null : { catId: baseId, cls, ...(outpointGuard === undefined ? {} : { outpointGuard }) };
    }
    // Only a bare field view has symbolic class guaranteed to lie in 0..3; chained appends on a field can yield 4..9
    if (a.k !== 'field') return null;
    // a field's class is always 0..3, so the chain is total
    const cls = [3, 2, 1].reduce<Num>(
      (acc, c) => z3.If(baseClass.eq(c), z3.Int.val(APPEND_CLASS[c][suffix]), acc),
      z3.Int.val(APPEND_CLASS[0][suffix]),
    );
    return { catId: baseId, cls, ...(outpointGuard === undefined ? {} : { outpointGuard }) };
  }

  const eqCategory = (x: CatView, y: CatView): EqualityResult => {
    const sameId = eqInt(x.catId, y.catId);
    // When comparing two UTXO fields directly, express sameClass without nested `ite`s so the solver immediately
    // propagates `capability == MUTABLE` and `capability == MINTING` across slot-preserving covenants.
    let sameClass: Bool;
    if (x.utxo !== undefined && y.utxo !== undefined) {
      sameClass = z3.Implies(
        x.utxo.category.neq(NO_CATEGORY),
        z3.And(
          z3.Eq(x.utxo.capability.le(Capability.IMMUTABLE), y.utxo.capability.le(Capability.IMMUTABLE)),
          z3.Eq(x.utxo.capability.eq(Capability.MUTABLE), y.utxo.capability.eq(Capability.MUTABLE)),
        ),
      );
    } else if (x.utxo !== undefined && typeof y.cls === 'number') {
      sameClass = constClassMatch(x.utxo, y.cls);
    } else if (y.utxo !== undefined && typeof x.cls === 'number') {
      sameClass = constClassMatch(y.utxo, x.cls);
    } else {
      sameClass = eqInt(x.cls, y.cls);
    }
    if (x.outpointGuard === undefined && y.outpointGuard === undefined) return exact(z3.And(sameId, sameClass));
    if (x.outpointGuard !== undefined && y.outpointGuard !== undefined) return exact(z3.And(sameId, sameClass));
    const index = (x.outpointGuard ?? y.outpointGuard) as number;
    return lossy(z3.And(sameClass, z3.Implies(tx.inputs[index].outpointIndex.eq(0), sameId)));
  };

  const constClassMatch = (utxo: { category: Num; capability: Num }, cls: number): Bool => {
    if (cls === 0) return utxo.category.eq(NO_CATEGORY);
    if (cls === 1) return z3.And(utxo.category.neq(NO_CATEGORY), utxo.capability.le(Capability.IMMUTABLE));
    if (cls === 2) return z3.And(utxo.category.neq(NO_CATEGORY), utxo.capability.eq(Capability.MUTABLE));
    if (cls === 3) return z3.And(utxo.category.neq(NO_CATEGORY), utxo.capability.ge(Capability.MINTING));
    return z3.Bool.val(false);
  };

  // `tokenCategory.split(32)[1]`: empty for a bare category, 0x01 for mutable, 0x02 for minting, i.e. the suffix
  // classes 1..3. Exact: a field without a category makes the split fail in the VM, which this equality reports false
  const capSuffixClass = (v: SVal): Num | null => {
    if (v.k !== 'split' || v.at !== 32 || v.side !== 'R' || v.v.k !== 'field') return null;
    if (v.v.f === 'utxoCat') return catClass(v.v.i, 'in');
    if (v.v.f === 'outCat') return catClass(v.v.i, 'out');
    return null;
  };
  const constSuffixClass = (v: SVal): number | null => {
    if (v.k !== 'bytes') return null;
    if (v.v.length === 0) return 1;
    if (v.v.length === 1 && v.v[0] === Capability.MUTABLE) return 2;
    if (v.v.length === 1 && v.v[0] === Capability.MINTING) return 3;
    return NO_SUFFIX;
  };

  // ---- locking bytecode ----
  // Note: `activeBytecode` is intentionally NOT mapped to the input's locking script: for P2SH/P2SH32 contracts it is
  // the redeem script (which routinely starts with 0x76 = OP_DUP, colliding with the P2PKH ATTACKER prefix).
  function scriptView(v: SVal): ScriptView | null {
    if (v.k === 'field' && v.f === 'utxoBytecode') return { kind: 'in', i: v.i };
    if (v.k === 'field' && v.f === 'outBytecode') return { kind: 'out', i: v.i };
    if (v.k === 'seed' && v.seed.kind === 'script') return { kind: 'const', id: v.seed.id as number };
    // a constant or built locking script, classified by its first byte
    const lead = leadingByte(v);
    if (lead === 0x6a) return { kind: 'const', id: Script.BURN };
    if (lead === 0x76) return { kind: 'const', id: Script.ATTACKER };
    return null;
  }
  const scriptExpr = (view: ScriptView): Num | number =>
    view.kind === 'const' ? view.id : view.kind === 'in' ? tx.inputs[view.i].script : tx.outputs[view.i].script;
  function eqScript(a: SVal, b: SVal): Bool | null {
    const viewA = scriptView(a);
    const viewB = scriptView(b);
    if (!viewA || !viewB) return null;
    return eqInt(scriptExpr(viewA), scriptExpr(viewB));
  }

  // ---- counts, values, amounts: model integers, exact in comparisons ----
  const intField = (v: SVal): Num | null => {
    if (v.k === 'count') return v.of === 'out' ? outCount : inCount;
    if (v.k === 'num') return v.e;
    if (v.k === 'arg') return v.val ?? null;
    if (v.k === 'seed') return v.seed.kind === 'int' ? (v.seed.expr ?? v.val ?? null) : (v.val ?? null);
    if (v.k !== 'field') return null;
    switch (v.f) {
      case 'utxoValue':
        return tx.inputs[v.i].value;
      case 'outValue':
        return tx.outputs[v.i].value;
      case 'utxoAmount':
        return tx.inputs[v.i].fts;
      case 'outAmount':
        return tx.outputs[v.i].fts;
      default:
        return null;
    }
  };

  const commitSlot = (v: SVal): SymbolicTx['inputs'][number] | null =>
    v.k === 'field' && v.f === 'utxoCommit'
      ? tx.inputs[v.i]
      : v.k === 'field' && v.f === 'outCommit'
        ? tx.outputs[v.i]
        : null;

  // ---- the first commitment byte ----
  // `guard` is what the VM requires for the split that took the byte to succeed (splitting an empty commitment at 1 is
  // an error); `fromSlot` marks a value from a commitment field, which is what makes the comparison worth a constraint
  const bothGuards = (x: Bool | null, y: Bool | null): Bool | null => (x === null ? y : y === null ? x : z3.And(x, y));
  function headView(v: SVal): HeadView | null {
    const slot = commitSlot(v);
    if (slot) return { head: slot.commitmentHead, guard: null, fromSlot: true };
    if (v.k === 'bytes') return v.v.length > 0 ? { head: v.v[0], guard: null, fromSlot: false } : null;
    if (v.k === 'split' && v.side === 'L' && v.at >= 1) {
      const inner = headView(v.v);
      if (!inner) return null;
      const len = lengthOf(v.v);
      const guard = len !== null && typeof len !== 'number' ? len.ge(v.at) : null;
      return { head: inner.head, guard: bothGuards(inner.guard, guard), fromSlot: inner.fromSlot };
    }
    if (v.k === 'cat') {
      for (const part of v.parts) {
        if (lengthOf(part) === 0) continue;
        // the first byte of a concatenation is the first part's only if that part is certainly non-empty: a commitment
        // field may be empty at run time, and then the byte comes from what follows it
        return certainlyNonEmpty(part) ? headView(part) : null;
      }
    }
    return null;
  }

  // A statically known lower bound on a value's length, counting anything run-time dependent as possibly empty
  function concreteMinLength(v: SVal): number {
    switch (v.k) {
      case 'bytes':
        return v.v.length;
      case 'sized':
      case 'num2bin':
        return v.len;
      case 'outpoint':
        return 32;
      case 'seed':
        return v.seed.kind === 'category' ? 32 : 0;
      case 'split':
        return v.side === 'L' ? v.at : 0;
      case 'cat':
        return v.parts.reduce((total, part) => total + concreteMinLength(part), 0);
      default:
        return 0;
    }
  }
  const certainlyNonEmpty = (v: SVal): boolean => concreteMinLength(v) >= 1;

  const headEquality = (x: HeadView, y: HeadView): Bool => {
    const guard = bothGuards(x.guard, y.guard);
    const eq = eqInt(x.head, y.head);
    return guard === null ? eq : z3.And(guard, eq);
  };

  // ---- byte lengths: exact where the structure is known ----
  // (a split past the end fails on chain; the model admits it, which only widens)
  function lengthOf(v: SVal): Num | number | null {
    switch (v.k) {
      case 'bytes':
        return v.v.length;
      case 'sized':
      case 'num2bin':
        return v.len;
      case 'arg':
        return v.len;
      case 'outpoint':
        return 32;
      case 'seed':
        return v.seed.kind === 'category' ? 32 : null;
      case 'field': {
        const slot = commitSlot(v);
        if (slot) return slot.commitmentLength;
        if (v.f === 'utxoCat' || v.f === 'outCat') {
          const cls = catClass(v.i, v.f === 'utxoCat' ? 'in' : 'out');
          return z3.If(cls.eq(0), z3.Int.val(0), z3.If(cls.eq(1), z3.Int.val(32), z3.Int.val(33)));
        }
        return null;
      }
      case 'split': {
        if (v.side === 'L') return v.at;
        const inner = lengthOf(v.v);
        return inner === null ? null : typeof inner === 'number' ? inner - v.at : inner.sub(v.at);
      }
      case 'cat': {
        let total: Num | number = 0;
        for (const part of v.parts) {
          const len = lengthOf(part);
          if (len === null) return null;
          total = addLengths(total, len);
        }
        return total;
      }
      default:
        return null;
    }
  }
  const addLengths = (a: Num | number, b: Num | number): Num | number => {
    if (typeof a === 'number' && typeof b === 'number') return a + b;
    if (typeof a === 'number') return (b as Num).add(a);
    return a.add(b);
  };
  const lengthNum = (v: SVal): Num | null => {
    const len = lengthOf(v);
    return len === null ? null : typeof len === 'number' ? z3.Int.val(len) : len;
  };
  // A lower bound on the length when the exact length is unknown
  function minLengthOf(v: SVal): Num | number {
    const known = lengthOf(v);
    if (known !== null) return known;
    if (v.k === 'cat') return v.parts.reduce<Num | number>((acc, part) => addLengths(acc, minLengthOf(part)), 0);
    if (v.k === 'split' && v.side === 'L') return v.at;
    return 0;
  }

  // The reading of a commitment-like value: a commitment field, or a constant (of any length: the model reads commitments
  // as unbounded integers, so a long constant is compared exactly too)
  const commitIntOf = (v: SVal): Num | number | null => {
    const slot = commitSlot(v);
    if (slot) return slot.commitment;
    if (v.k !== 'bytes') return null;
    return v.v.length <= MAX_COMMITMENT_CONST_BYTES ? bytesToNum(v.v) : z3.Int.val(bytesToBigNum(v.v));
  };

  function equalConstraint(a: SVal, b: SVal): EqualityResult {
    const suffixA = capSuffixClass(a);
    const suffixB = capSuffixClass(b);
    if (suffixA !== null || suffixB !== null) {
      if (suffixA !== null && suffixB !== null) return exact(suffixA.eq(suffixB));
      const known = (suffixA ?? suffixB) as Num;
      const constant = constSuffixClass(suffixA !== null ? b : a);
      if (constant === null) return NONE;
      return exact(constant === NO_SUFFIX ? z3.Bool.val(false) : known.eq(constant));
    }
    // outpoint transaction hashes: per-input identities, exact
    if (a.k === 'outpoint' && b.k === 'outpoint') return exact(tx.inputs[a.i].outpointTx.eq(tx.inputs[b.i].outpointTx));
    // a number the VM computed is minimally encoded, so its byte equality with a minimal constant is numeric equality
    const numSide = a.k === 'num' ? a : b.k === 'num' ? b : null;
    const constSide = a.k === 'bytes' ? a : b.k === 'bytes' ? b : null;
    if (numSide?.e && constSide && isMinimalNumber(constSide.v)) {
      return exact(numSide.e.eq(bytesToNum(constSide.v)));
    }
    if (economic && a.k === 'num' && b.k === 'num' && a.e && b.e) {
      return exact(a.e.eq(b.e));
    }
    const ca = catView(a);
    const cb = catView(b);
    if (ca && cb) return eqCategory(ca, cb);
    const sameScript = eqScript(a, b);
    if (sameScript) return lossy(sameScript);
    if (commitSlot(a) || commitSlot(b)) return commitmentEquality(a, b);
    if (economic) {
      const sliceEq = sliceEquality(a, b);
      if (sliceEq.e !== null) return sliceEq;
    }
    // `commitment.split(1)[0] == 0x01`: both sides have a known first byte
    const headA = headView(a);
    const headB = headView(b);
    if (headA && headB && (headA.fromSlot || headB.fromSlot)) return lossy(headEquality(headA, headB));
    return NONE;
  }

  function knownSlices(): DeclaredSlice[] {
    const unique = new Map<string, DeclaredSlice>();
    for (const s of declaredSlices) {
      unique.set(`${s.offset}_${s.len}_${s.unsigned ? 'u' : 's'}`, s);
    }
    for (const s of tx.slices.values()) {
      const u = s.unsigned === true;
      unique.set(`${s.offset}_${s.len}_${u ? 'u' : 's'}`, {
        offset: s.offset,
        len: s.len,
        ...(u ? { unsigned: true } : {}),
      });
    }
    return [...unique.values()];
  }

  function sliceExprFor(side: 'in' | 'out', index: number, offset: number, len: number, unsigned?: boolean): Num {
    return unsigned === true
      ? getUnsignedCommitmentSlice(z3, tx, side, index, offset, len)
      : getCommitmentSlice(z3, tx, side, index, offset, len);
  }

  /** Recognize `#27` unsigned LE encoding: `OP_NUM2BIN(val, len + 1) OP_SPLIT(len)[0]`. */
  function unsignedNum2BinView(v: SVal): { val: Num; len: number } | null {
    if (v.k === 'split' && v.side === 'L' && v.v.k === 'num2bin' && v.at >= 1 && v.at === v.v.len - 1) {
      return { val: v.v.val, len: v.at };
    }
    return null;
  }

  function bytesToUnsignedBigNum(bytes: Uint8Array): bigint {
    let acc = 0n;
    for (let k = bytes.length - 1; k >= 0; k -= 1) {
      acc = (acc << 8n) | BigInt(bytes[k]);
    }
    return acc;
  }

  function flattenCat(v: SVal): SVal[] {
    if (v.k !== 'cat') return [v];
    return v.parts.flatMap((part) => flattenCat(part));
  }

  function sliceSlotUtxo(side: 'in' | 'out', index: number): SymbolicTx['inputs'][number] {
    return side === 'in' ? tx.inputs[index] : tx.outputs[index];
  }

  // Equality involving a fixed-length commitment slice (e.g. `identifier == 0x01`, `sliceA == num2bin(x, 6)`).
  function sliceEquality(a: SVal, b: SVal): EqualityResult {
    const sa = commitSliceView(a);
    const sb = commitSliceView(b);
    if (sa && sa.len !== null && sb && sb.len !== null) {
      if (sa.len !== sb.len) return exact(z3.Bool.val(false));
      const ua = sliceSlotUtxo(sa.side, sa.index);
      const ub = sliceSlotUtxo(sb.side, sb.index);
      const ea = getCommitmentSlice(z3, tx, sa.side, sa.index, sa.offset, sa.len);
      const eb = getCommitmentSlice(z3, tx, sb.side, sb.index, sb.offset, sb.len);
      const eqs: Bool[] = [
        ua.commitmentLength.ge(sa.offset + sa.len),
        ub.commitmentLength.ge(sb.offset + sb.len),
        ea.eq(eb),
      ];
      if (
        knownSlices().some(
          (s) =>
            s.unsigned === true &&
            ((s.offset === sa.offset && s.len === sa.len) || (s.offset === sb.offset && s.len === sb.len)),
        )
      ) {
        const uea = getUnsignedCommitmentSlice(z3, tx, sa.side, sa.index, sa.offset, sa.len);
        const ueb = getUnsignedCommitmentSlice(z3, tx, sb.side, sb.index, sb.offset, sb.len);
        eqs.push(uea.eq(ueb));
      }
      return lossy(z3.And(...eqs));
    }
    const slice = sa && sa.len !== null ? sa : sb && sb.len !== null ? sb : null;
    const other = sa && sa.len !== null ? b : a;
    if (!slice || slice.len === null) return NONE;
    const utxo = sliceSlotUtxo(slice.side, slice.index);
    const guard = utxo.commitmentLength.ge(slice.offset + slice.len);
    const expr = getCommitmentSlice(z3, tx, slice.side, slice.index, slice.offset, slice.len);
    if (other.k === 'bytes') {
      if (other.v.length !== slice.len) return exact(z3.Bool.val(false));
      const eqs: Bool[] = [guard, expr.eq(z3.Int.val(bytesToBigNum(other.v)))];
      if (slice.offset === 0 && slice.len === 1) eqs.push(utxo.commitmentHead.eq(other.v[0]));
      if (knownSlices().some((s) => s.unsigned === true && s.offset === slice.offset && s.len === slice.len)) {
        const uExpr = getUnsignedCommitmentSlice(z3, tx, slice.side, slice.index, slice.offset, slice.len);
        eqs.push(uExpr.eq(z3.Int.val(bytesToUnsignedBigNum(other.v))));
      }
      return lossy(z3.And(...eqs));
    }
    if (other.k === 'num2bin') {
      if (other.len !== slice.len) return exact(z3.Bool.val(false));
      return lossy(z3.And(guard, expr.eq(other.val)));
    }
    const uNum = unsignedNum2BinView(other);
    if (uNum !== null) {
      if (uNum.len !== slice.len) return exact(z3.Bool.val(false));
      const uExpr = getUnsignedCommitmentSlice(z3, tx, slice.side, slice.index, slice.offset, slice.len);
      const maxU = z3.Int.val(maxUnsignedScriptNum(uNum.len));
      return lossy(z3.And(guard, z3.Implies(z3.And(uNum.val.ge(0), uNum.val.le(maxU)), uExpr.eq(uNum.val))));
    }
    return NONE;
  }

  function hasUnsignedSlice(slices: ReadonlyArray<DeclaredSlice>, off: number, len: number): boolean {
    for (const s of slices) {
      if (s.unsigned === true && s.offset === off && s.len === len) return true;
    }
    return false;
  }

  // Extract fixed-offset slice equalities from `utxo.commitment == rhs` (OP_CAT / OP_NUM2BIN / whole-commitment copy).
  // Every emitted constraint is a necessary condition of byte-for-byte equality, hence sound inside lossy `commitmentEquality`.
  function commitmentSliceConstraints(dstSide: 'in' | 'out', dstIndex: number, rhs: SVal): Bool[] {
    const constraints: Bool[] = [];
    const dstUtxo = sliceSlotUtxo(dstSide, dstIndex);
    const rhsSlice = commitSliceView(rhs);
    if (rhsSlice && rhsSlice.offset === 0 && rhsSlice.len === null) {
      for (const { offset, len, unsigned } of knownSlices()) {
        const dstExpr = sliceExprFor(dstSide, dstIndex, offset, len, unsigned);
        const srcExpr = sliceExprFor(rhsSlice.side, rhsSlice.index, offset, len, unsigned);
        constraints.push(z3.Implies(dstUtxo.commitmentLength.ge(offset + len), dstExpr.eq(srcExpr)));
      }
      return constraints;
    }
    const parts = flattenCat(rhs);
    const slices = knownSlices();
    let offset = 0;
    for (let partIdx = 0; partIdx < parts.length; partIdx += 1) {
      const part = parts[partIdx];
      if (part.k === 'bytes') {
        const len = part.v.length;
        if (len > 0) {
          const dstExpr = getCommitmentSlice(z3, tx, dstSide, dstIndex, offset, len);
          constraints.push(dstExpr.eq(z3.Int.val(bytesToBigNum(part.v))));
          if (offset === 0) constraints.push(dstUtxo.commitmentHead.eq(part.v[0]));
          if (hasUnsignedSlice(slices, offset, len)) {
            const dstU = getUnsignedCommitmentSlice(z3, tx, dstSide, dstIndex, offset, len);
            constraints.push(dstU.eq(z3.Int.val(bytesToUnsignedBigNum(part.v))));
          }
          for (const sub of slices) {
            if (sub.offset >= offset && sub.offset + sub.len <= offset + len && (sub.offset !== offset || sub.len !== len)) {
              const subBytes = part.v.subarray(sub.offset - offset, sub.offset - offset + sub.len);
              const subExpr = sliceExprFor(dstSide, dstIndex, sub.offset, sub.len, sub.unsigned);
              const subVal = sub.unsigned ? bytesToUnsignedBigNum(subBytes) : bytesToBigNum(subBytes);
              constraints.push(subExpr.eq(z3.Int.val(subVal)));
            }
          }
        }
        offset += len;
      } else if (part.k === 'num2bin') {
        if (part.len > 0) {
          const dstExpr = getCommitmentSlice(z3, tx, dstSide, dstIndex, offset, part.len);
          constraints.push(dstExpr.eq(part.val));
          if (hasUnsignedSlice(slices, offset, part.len)) {
            const dstU = getUnsignedCommitmentSlice(z3, tx, dstSide, dstIndex, offset, part.len);
            constraints.push(z3.Implies(part.val.ge(0), dstU.eq(part.val)));
          }
        }
        offset += part.len;
      } else if (unsignedNum2BinView(part) !== null) {
        const uNum = unsignedNum2BinView(part)!;
        const dstU = getUnsignedCommitmentSlice(z3, tx, dstSide, dstIndex, offset, uNum.len);
        const maxU = z3.Int.val(maxUnsignedScriptNum(uNum.len));
        constraints.push(z3.Implies(z3.And(uNum.val.ge(0), uNum.val.le(maxU)), dstU.eq(uNum.val)));
        offset += uNum.len;
      } else if (part.k === 'sized') {
        offset += part.len;
      } else {
        const src = commitSliceView(part);
        if (src && src.len !== null) {
          const dstExpr = getCommitmentSlice(z3, tx, dstSide, dstIndex, offset, src.len);
          const srcExpr = getCommitmentSlice(z3, tx, src.side, src.index, src.offset, src.len);
          constraints.push(dstExpr.eq(srcExpr));
          if (hasUnsignedSlice(slices, offset, src.len)) {
            const dstU = getUnsignedCommitmentSlice(z3, tx, dstSide, dstIndex, offset, src.len);
            const srcU = getUnsignedCommitmentSlice(z3, tx, src.side, src.index, src.offset, src.len);
            constraints.push(dstU.eq(srcU));
          }
          for (const sub of slices) {
            if (
              sub.offset >= offset &&
              sub.offset + sub.len <= offset + src.len &&
              (sub.offset !== offset || sub.len !== src.len)
            ) {
              const mappedSrcOff = src.offset + (sub.offset - offset);
              const dstSub = sliceExprFor(dstSide, dstIndex, sub.offset, sub.len, sub.unsigned);
              const srcSub = sliceExprFor(src.side, src.index, mappedSrcOff, sub.len, sub.unsigned);
              constraints.push(dstSub.eq(srcSub));
            }
          }
          offset += src.len;
        } else if (src && src.len === null && partIdx === parts.length - 1) {
          // Final tail slice (`commitment.split(k)[1]`): preserves every declared slice at `sub.offset >= offset`.
          for (const sub of slices) {
            if (sub.offset >= offset) {
              const mappedSrcOff = src.offset + (sub.offset - offset);
              const dstSub = sliceExprFor(dstSide, dstIndex, sub.offset, sub.len, sub.unsigned);
              const srcSub = sliceExprFor(src.side, src.index, mappedSrcOff, sub.len, sub.unsigned);
              constraints.push(z3.Implies(dstUtxo.commitmentLength.ge(sub.offset + sub.len), dstSub.eq(srcSub)));
            }
          }
          break;
        } else {
          // Variable-length part (e.g. an unsliced commitment or function argument): stop concrete offset tracking.
          break;
        }
      }
    }
    return constraints;
  }

  // What is known about both sides of a commitment equality: reading, first byte, length, and (in economic mode)
  // fixed-offset slices. Each is necessary for byte equality, none sufficient (the reading identifies 0x00 and 0x80),
  // hence lossy.
  function commitmentEquality(a: SVal, b: SVal): EqualityResult {
    const parts: Bool[] = [];
    const ia = commitIntOf(a);
    const ib = commitIntOf(b);
    if (ia !== null && ib !== null) parts.push(eqInt(ia, ib));
    const heads = [headView(a), headView(b)];
    if (heads[0] && heads[1]) parts.push(headEquality(heads[0], heads[1]));
    const la = lengthOf(a);
    const lb = lengthOf(b);
    if (la !== null && lb !== null) parts.push(eqInt(la, lb));
    else if (la !== null || lb !== null) {
      // one side is only bounded below: equality still implies the known side is at least that long
      const known = (la ?? lb) as Num | number;
      const bound = la !== null ? minLengthOf(b) : minLengthOf(a);
      const knownE = typeof known === 'number' ? z3.Int.val(known) : known;
      parts.push(knownE.ge(bound));
    }
    if (economic) {
      const sa = commitSliceView(a);
      const sb = commitSliceView(b);
      if (sa && sa.offset === 0 && sa.len === null) {
        parts.push(...commitmentSliceConstraints(sa.side, sa.index, b));
      } else if (sb && sb.offset === 0 && sb.len === null) {
        parts.push(...commitmentSliceConstraints(sb.side, sb.index, a));
      }
    }
    return parts.length > 0 ? lossy(z3.And(...parts)) : NONE;
  }

  function numEqResult(a: SVal, b: SVal): SVal {
    const ea = intField(a);
    const eb = intField(b);
    if (ea !== null || eb !== null) {
      let e: Bool | null = null;
      if (ea !== null && eb !== null) e = ea.eq(eb);
      else if (ea !== null && b.k === 'bytes') e = ea.eq(z3.Int.val(bytesToBigNum(b.v)));
      else if (eb !== null && a.k === 'bytes') e = eb.eq(z3.Int.val(bytesToBigNum(a.v)));
      return { k: 'bool', e };
    }
    if (a.k === 'bytes' && b.k === 'bytes') {
      return { k: 'bytes', v: bytesToBigNum(a.v) === bytesToBigNum(b.v) ? Uint8Array.of(1) : new Uint8Array() };
    }
    return { k: 'bool', e: null };
  }

  function numVal(v: SVal): Num | null {
    if (v.k === 'bytes') return z3.Int.val(bytesToBigNum(v.v));
    return intField(v);
  }

  function compare(op: number, top: SVal, second: SVal): SVal {
    // `second OP top` in stack order. Two concrete numbers compare concretely, as the VM does: a symbolic result would
    // make the interpreter fork on a comparison the VM never branches on, which a loop counter turns into non-termination
    if (second.k === 'bytes' && top.k === 'bytes') {
      const result = concreteCompare(op, bytesToBigNum(second.v), bytesToBigNum(top.v));
      if (result !== null) return { k: 'bytes', v: result ? Uint8Array.of(1) : new Uint8Array() };
    }
    const av = numVal(second);
    const bv = numVal(top);
    if (av === null || bv === null) return { k: 'bool', e: null };
    switch (op) {
      case Op.OP_LESSTHANOREQUAL:
        return { k: 'bool', e: av.le(bv) };
      case Op.OP_GREATERTHANOREQUAL:
        return { k: 'bool', e: av.ge(bv) };
      case Op.OP_LESSTHAN:
        return { k: 'bool', e: av.lt(bv) };
      case Op.OP_GREATERTHAN:
        return { k: 'bool', e: av.gt(bv) };
      default:
        return { k: 'bool', e: null };
    }
  }

  return { equalConstraint, numEqResult, compare, lengthOf: lengthNum, numValue: numVal, inCount, outCount };
}

function concreteCompare(op: number, a: bigint, b: bigint): boolean | null {
  if (op === Op.OP_LESSTHANOREQUAL) return a <= b;
  if (op === Op.OP_GREATERTHANOREQUAL) return a >= b;
  if (op === Op.OP_LESSTHAN) return a < b;
  if (op === Op.OP_GREATERTHAN) return a > b;
  return null;
}

function countPresent(z3: Z3, tx: SymbolicTx, side: 'in' | 'out'): Num {
  const slots = side === 'out' ? tx.outputs : tx.inputs;
  return slots.reduce<Num>((acc, utxo) => acc.add(z3.If(utxo.present, z3.Int.val(1), z3.Int.val(0))), z3.Int.val(0));
}
