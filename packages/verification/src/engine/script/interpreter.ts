// A symbolic Bitcoin Cash Script interpreter over the value language of value.ts. This is the stack machine: opcode
// dispatch, stack routing, byte structure (CAT/SPLIT), concrete index arithmetic, and branch forking. Its obligation is
// faithfulness: every stack effect must match the VM, because a mis-routed value or a mis-matched ELSE emits a
// constraint about the wrong UTXO, or prunes a path the chain can take, and no superset argument protects against
// that. Turning comparisons into constraints is delegated to capability.ts, which may be lossy.
//
// OP_IF / OP_NOTIF on a non-constant condition fork; the interpreter returns one Path per reachable branch. Every limit
// (paths, branches, loop iterations) throws rather than assumes; so does every opcode it does not handle.

import {
  getCommitmentSlice,
  getCommitmentTail,
  getUnsignedCommitmentSlice,
  maxScriptNumMagnitude,
  type SymbolicTx,
} from '../model.js';
import type { Bool, Num, Z3 } from '../z3.js';
import { commitSliceView, makeCapabilityModel, type DeclaredSlice } from './capability.js';
import {
  Op,
  opName,
  bytesToBigNum,
  inlineFunctions,
  isTruthyBytes,
  smallIntPush,
  type Script as ScriptOps,
} from './script.js';
import { OPAQUE, bigNumToBytes, constBytes, num, numToBytes, type SVal } from './value.js';

export { ARG, argOfLength, seedCategory, seedInt, seedOpaque, seedScript, seedSelector } from './value.js';
export type { SVal, Seed } from './value.js';

/** BCH VM maximum script stack element size in bytes (`MAX_SCRIPT_ELEMENT_SIZE`). */
export const MAX_SCRIPT_ELEMENT_SIZE = 10_000;

/** One reachable path of a script. */
export interface Path {
  constraints: Bool[];
  /**
   * The inputs whose token (category or commitment) the path introspects, in order. A path that reads an input's
   * token is one whose acceptance can depend on that token: this is what ties a consumed single-use token to the
   * function that used it.
   */
  reads: number[];
}

export interface InterpretOptions {
  activeIndex: number;
  /** Initial stack, bottom first: function arguments, the selector, then constructor arguments. */
  initialStack: SVal[];
  /** Limit on distinct paths (after deduplication). */
  maxPaths?: number;
  /** Limit on the iterations of one loop. */
  maxLoopIterations?: number;
  /** Limit on explored branches. */
  maxBranches?: number;
  /**
   * Run against transactions of exactly this many inputs: OP_TXINPUTCOUNT is then concrete and every path carries
   * `inputs == n`, which lets a loop starting at `tx.inputs.length` resolve its indices. A caller covers the bounded
   * model by running once per count: the counts are exclusive and exhaustive, so the union is the whole behaviour.
   */
  inputCount?: number;
  /** Likewise for outputs: OP_TXOUTPUTCOUNT is this constant and every path carries `outputs == n`. */
  outputCount?: number;
  /** Record which inputs' tokens each path reads (see {@link Path.reads}); off, every path reports none. */
  trackReads?: boolean;
  /** Constant pushes (lowercase hex) that stand for a seeded value, e.g. a category id the source hard-codes. */
  literals?: Map<string, SVal>;
  /**
   * Enable full symbolic integer arithmetic (`OP_ADD`/`OP_SUB`/`OP_MUL`/`OP_DIV`/`OP_MOD`/`OP_MIN`/`OP_MAX`),
   * `OP_BIN2NUM`/`OP_NUM2BIN`, and fixed-offset commitment slice tracking. Off by default so capability proofs stay pure QF_LIA.
   */
  economicMode?: boolean;
  /** Fixed-offset commitment slices (e.g. from struct declarations) to propagate across whole/sub-commitment copies. */
  declaredSlices?: ReadonlyArray<DeclaredSlice>;
  /** Filled in with what the script touched. */
  stats?: InterpretStats;
  /**
   * Fork over valid slots `0 .. capacity - 1` when an introspection opcode receives a symbolic index (default: true).
   * Whole-system builders set this false while trying exact concrete count strategies first, then enable it as fallback.
   */
  allowSymbolicIndices?: boolean;
  /**
   * Record every `OP_NUM2BIN(val, width)` site with its exact pre-site path condition in `stats.num2binSites`
   * (disables flat-branch merging so every reaching branch preserves its exact path condition).
   */
  recordNum2Bin?: boolean;
  /**
   * Optional map from inlined instruction pointer `ip` (`0 .. script.length` inclusive) to proof-obligation checks
   * sampled BEFORE executing `script[ip]` (disables flat-branch merging so every branch preserves its path condition).
   */
  obligationIps?: ReadonlyMap<number, ReadonlyArray<{ id: string; stackIndex: number }>>;
}

/** One symbolic `OP_NUM2BIN(val, width)` site recorded with its path condition BEFORE width bounds are added. */
export interface RecordedNum2BinSite {
  ip: number;
  activeIndex: number;
  /** Concrete byte width `n`, or `null` when the width operand is non-constant/unmodelled. */
  width: number | null;
  /** Symbolic integer value operand, or `null` when opaque/unmodelled. */
  val: Num | null;
  /** Path constraints accumulated BEFORE this `OP_NUM2BIN` executes. */
  pathConstraints: Bool[];
}

/** One proof-obligation check point reached on a feasible accepting execution path. */
export interface RecordedObligationHit {
  obligationId: string;
  ip: number;
  activeIndex: number;
  /** Exact symbolic byte length of `peek(stackIndex)` at `ip`, or `null` when unknown/out-of-bounds. */
  lengthExpr: Num | null;
  /** Path constraints of the completed accepting execution that passed through this obligation. */
  pathConstraints: Bool[];
}

/** What a script referenced. */
export interface InterpretStats {
  /** Highest output index any introspection read on any path, or -1. */
  maxOutputIndex: number;
  /** Every output index any introspection read. */
  outputReads?: Set<number>;
  /** Output indices read via non-walking fixed-index introspection (outside output-walking loops / `outputCount`). */
  fixedOutputReads?: Set<number>;
  /** Output indices read via output-walking loops, `OP_TXOUTPUTCOUNT`-derived indices, or symbolic-index splitting. */
  walkedOutputReads?: Set<number>;
  /** True when economic mode emitted a nonlinear integer multiplication or symbolic division (requires QF_NIA). */
  nonlinear?: boolean;
  /** Commitment slice keys (`${side}${index}.commit_${offset}_${len}`) directly extracted or compared by contract bytecode. */
  extractedSlices?: Set<string>;
  /** Recorded `OP_NUM2BIN` sites when `InterpretOptions.recordNum2Bin` is enabled. */
  num2binSites?: RecordedNum2BinSite[];
  /** Proof-obligation hits recorded on feasible accepting paths when `InterpretOptions.obligationIps` is set. */
  obligationHits?: RecordedObligationHit[];
  /**
   * Every read of an index at or beyond the model's capacity, which dropped the path that made it. Within the bound
   * this is faithful (no such UTXO exists), but it marks where the capacity, rather than the contract, decided that a
   * function cannot run at an index, so builders report every one.
   */
  beyondCapacity?: { side: 'in' | 'out'; index: number }[];
}

type Truth = { e: Bool | null; lossy: boolean };
type Probe = { stopAt: number; capture: (stack: SVal[], altstack: SVal[], cons: Bool[], reads: Set<number>) => void };
type Branch = { elseStart: number | null; endIp: number };

export function interpret(z3: Z3, tx: SymbolicTx, rawScript: ScriptOps, opts: InterpretOptions): Path[] {
  const script = inlineFunctions(rawScript);
  const maxPaths = opts.maxPaths ?? 256;
  const maxBranches = opts.maxBranches ?? 200_000;
  const economic = opts.economicMode === true;
  const recordNum2Bin = opts.recordNum2Bin === true;
  const obligationIps = opts.obligationIps !== undefined && opts.obligationIps.size > 0 ? opts.obligationIps : undefined;
  type PendingObligationHit = { obligationId: string; ip: number; lengthExpr: Num | null };
  const cap = makeCapabilityModel(z3, tx, opts.activeIndex, {
    economicMode: economic,
    declaredSlices: opts.declaredSlices,
  });
  const markNonlinear = (): void => {
    if (opts.stats) opts.stats.nonlinear = true;
  };
  const recordExtractedSlice = (side: 'in' | 'out', index: number, offset: number, len: number, unsigned = false): void => {
    if (opts.stats) {
      const prefix = unsigned ? 'ucommit' : 'commit';
      (opts.stats.extractedSlices ??= new Set()).add(`${side}${index}.${prefix}_${offset}_${len}`);
    }
  };

  const inLoop = new Uint8Array(script.length);
  let staticLoopDepth = 0;
  for (let k = 0; k < script.length; k += 1) {
    if (script[k] === Op.OP_BEGIN) staticLoopDepth += 1;
    inLoop[k] = staticLoopDepth > 0 ? 1 : 0;
    if (script[k] === Op.OP_UNTIL && staticLoopDepth > 0) staticLoopDepth -= 1;
  }
  const outCountDerived = new WeakSet<SVal>();
  const isDirectConstPush = (ipNow: number): boolean => {
    const prev = ipNow > 0 ? script[ipNow - 1] : undefined;
    return prev instanceof Uint8Array || prev === Op.OP_0 || (typeof prev === 'number' && smallIntPush(prev) !== undefined);
  };

  function toIndex(v: SVal): number {
    if (v.k === 'bytes') {
      const n = bytesToBigNum(v.v);
      if (n < 0n) return -1;
      if (n > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
      return Number(n);
    }
    if (v.k === 'num' && v.e === null) throw new Error('symbolic index unsupported');
    throw new Error(`cannot resolve index from ${v.k}`);
  }
  function recordOutputStat(i: number, walked: boolean): void {
    if (opts.stats) {
      if (i > opts.stats.maxOutputIndex) opts.stats.maxOutputIndex = i;
      (opts.stats.outputReads ??= new Set()).add(i);
      if (walked) (opts.stats.walkedOutputReads ??= new Set()).add(i);
      else (opts.stats.fixedOutputReads ??= new Set()).add(i);
    }
  }
  function outIndex(v: SVal, walked: boolean): number {
    const i = toIndex(v);
    recordOutputStat(i, walked);
    return i;
  }

  // The VM truth value of a stack item: a predicate as is, a concrete byte string via CastToBool, anything else unknown
  const truth = (v: SVal): Truth => {
    if (v.k === 'bool') return { e: v.e, lossy: v.lossy === true };
    if (v.k === 'bytes') return { e: z3.Bool.val(isTruthyBytes(v.v)), lossy: false };
    if (economic && v.k === 'num' && v.e !== null) return { e: v.e.neq(0), lossy: false };
    return { e: null, lossy: false };
  };
  const boolVal = (t: Truth): SVal => ({ k: 'bool', e: t.e, ...(t.lossy ? { lossy: true } : {}) });
  const negate = (t: Truth): SVal => boolVal({ e: t.e && !t.lossy ? z3.Not(t.e) : null, lossy: false });
  const concreteFlag = (value: boolean): SVal => constBytes(numToBytes(value ? 1 : 0));

  // `a + sign*b`: concrete on two constants (index arithmetic must stay concrete), a linear expression on a constant
  // and a resolved number (or any two resolved numbers in economic mode), opaque otherwise
  const addSub = (
    a: SVal,
    b: SVal,
    sign: 1 | -1,
    resolvedVals: Map<SVal, number>,
    resolvedExprs: Map<string, number>,
  ): SVal => {
    const concretise = (v: SVal): SVal => {
      if (v.k === 'bytes') return v;
      if ((v.k === 'num' || v.k === 'arg') && resolvedVals.has(v)) {
        return constBytes(numToBytes(resolvedVals.get(v) as number));
      }
      const expr = cap.numValue(v);
      const known = expr !== null ? resolvedExprs.get(expr.toString()) : undefined;
      return known !== undefined ? constBytes(numToBytes(known)) : v;
    };
    const ca = concretise(a);
    const cb = concretise(b);
    if (ca.k === 'bytes' && cb.k === 'bytes') {
      const res = constBytes(bigNumToBytes(bytesToBigNum(ca.v) + BigInt(sign) * bytesToBigNum(cb.v)));
      if (outCountDerived.has(ca) || outCountDerived.has(cb)) outCountDerived.add(res);
      return res;
    }
    if (!economic && ca.k !== 'bytes' && cb.k !== 'bytes') return num(null);
    const ea = cap.numValue(ca);
    const eb = cap.numValue(cb);
    if (ea === null || eb === null) return num(null);
    return num(sign === 1 ? ea.add(eb) : ea.sub(eb));
  };

  // Exact BCH VM truncation-toward-zero integer division / modulo:
  //   a == b * q + r,  b != 0,
  //   a >= 0 => 0 <= r < |b|,
  //   a <  0 => -|b| < r <= 0.
  // Stays linear (QF_LIA) whenever `b` is a concrete constant; marks `stats.nonlinear` when `b` is symbolic.
  const truncDivMod = (
    a: SVal,
    b: SVal,
    op: typeof Op.OP_DIV | typeof Op.OP_MOD,
    cons: Bool[],
  ): { val: SVal; feasible: boolean } => {
    if (a.k === 'bytes' && b.k === 'bytes') {
      const av = bytesToBigNum(a.v);
      const bv = bytesToBigNum(b.v);
      if (bv === 0n) return { val: num(null), feasible: false };
      return { val: constBytes(bigNumToBytes(op === Op.OP_DIV ? av / bv : av % bv)), feasible: true };
    }
    if (!economic) return { val: num(null), feasible: true };
    const ea = cap.numValue(a);
    const eb = cap.numValue(b);
    if (eb !== null) cons.push(eb.neq(0));
    if (ea === null || eb === null) return { val: num(null), feasible: true };
    if (b.k === 'bytes') {
      const bv = bytesToBigNum(b.v);
      if (bv === 0n) return { val: num(null), feasible: false };
      const absB = bv < 0n ? -bv : bv;
      const divId = tx.nextDivId();
      const q = z3.Int.const(`${tx.prefix}divq_${divId}`);
      const r = z3.Int.const(`${tx.prefix}divr_${divId}`);
      const absExpr = z3.Int.val(absB);
      cons.push(
        ea.eq(q.mul(z3.Int.val(bv)).add(r)),
        z3.Implies(ea.ge(0), z3.And(r.ge(0), r.lt(absExpr))),
        z3.Implies(ea.lt(0), z3.And(r.le(0), r.gt(z3.Int.val(-absB)))),
      );
      return { val: num(op === Op.OP_DIV ? q : r), feasible: true };
    }
    markNonlinear();
    const divId = tx.nextDivId();
    const q = z3.Int.const(`${tx.prefix}divq_${divId}`);
    const r = z3.Int.const(`${tx.prefix}divr_${divId}`);
    const absB: Num = z3.If(eb.ge(0), eb, eb.neg());
    cons.push(
      ea.eq(eb.mul(q).add(r)),
      z3.Implies(ea.ge(0), z3.And(r.ge(0), r.lt(absB))),
      z3.Implies(ea.lt(0), z3.And(r.le(0), r.gt(absB.neg()))),
    );
    return { val: num(op === Op.OP_DIV ? q : r), feasible: true };
  };

  const paths: Path[] = [];
  const seen = new Set<string>();
  let explored = 0;
  // A path whose constraints and reads another path already has adds nothing to the disjunction
  const record = (constraints: Bool[], reads: Set<number>): void => {
    const sortedReads = opts.trackReads === true ? [...reads].sort((a, b) => a - b) : [];
    const key = `${constraints
      .map((c) => c.toString())
      .sort()
      .join('\u0000')}|${sortedReads.join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (paths.length >= maxPaths) throw new Error('path explosion');
    paths.push({ constraints, reads: sortedReads });
  };

  function run(
    ip: number,
    stack: SVal[],
    altstack: SVal[],
    cons: Bool[],
    reads: Set<number>,
    decided: Map<SVal, boolean>,
    fuel: number,
    probe?: Probe,
    resolvedVals: Map<SVal, number> = new Map(),
    resolvedExprs: Map<string, number> = new Map(),
    pendingHits: PendingObligationHit[] = [],
  ): void {
    explored += 1;
    if (explored > maxBranches) throw new Error('branch explosion');
    const push = (v: SVal): void => {
      stack.push(v);
    };
    const pop = (): SVal => {
      const v = stack.pop();
      if (!v) throw new Error('stack underflow');
      return v;
    };
    const peek = (depth: number): SVal => {
      const v = stack[stack.length - 1 - depth];
      if (!v) throw new Error('stack underflow');
      return v;
    };
    const popAlt = (): SVal => {
      const v = altstack.pop();
      if (!v) throw new Error('altstack underflow');
      return v;
    };
    let feasible = true;
    // An index below zero names no UTXO, and one at or beyond the capacity names one this bounded model does not
    // carry: either way the path cannot occur here and is pruned; the second kind is recorded
    const beyond = (side: 'in' | 'out', index: number): void => {
      if (!opts.stats) return;
      const cuts = (opts.stats.beyondCapacity ??= []);
      if (!cuts.some((cut) => cut.side === side && cut.index === index)) cuts.push({ side, index });
    };
    const inSlot = (v: SVal): number => {
      const idx = toIndex(v);
      if (idx >= 0 && idx < tx.inputs.length) {
        if (economic) cons.push(tx.inputs[idx].present);
        return idx;
      }
      if (idx >= tx.inputs.length) beyond('in', idx);
      feasible = false;
      return 0;
    };
    const outSlot = (v: SVal, ipNow: number): number => {
      const walked = outCountDerived.has(v) || (inLoop[ipNow] === 1 && !isDirectConstPush(ipNow));
      const idx = outIndex(v, walked);
      if (idx >= 0 && idx < tx.outputs.length) {
        if (economic) cons.push(tx.outputs[idx].present);
        return idx;
      }
      if (idx >= tx.outputs.length) beyond('out', idx);
      feasible = false;
      return 0;
    };
    // Bounded symbolic-index case-splitting for UTXO introspection: concrete bytes resolve directly; symbolic indices
    // either reuse an index already pinned on this path or fork over every valid slot `0 .. limit - 1` with the guards
    // `slot[k].present` and (when available) `idxExpr == k`. Returns true when the current execution must return.
    const introspect = (
      ipNow: number,
      side: 'in' | 'out',
      isTokenRead: boolean,
      makeResult: (k: number) => SVal,
    ): boolean => {
      const v = pop();
      if (v.k === 'bytes') {
        const k = side === 'in' ? inSlot(v) : outSlot(v, ipNow);
        if (feasible) {
          if (isTokenRead) reads.add(k);
          push(makeResult(k));
        }
        return false;
      }
      if (opts.allowSymbolicIndices === false) {
        toIndex(v);
        return false;
      }
      const slots = side === 'in' ? tx.inputs : tx.outputs;
      const fixedCount = side === 'in' ? opts.inputCount : opts.outputCount;
      const limit = fixedCount === undefined ? slots.length : Math.min(slots.length, fixedCount);
      const idxExpr = cap.numValue(v);
      const exprKey = idxExpr !== null ? idxExpr.toString() : null;
      const correlatable = v.k === 'num' || v.k === 'arg';
      const known =
        (correlatable ? resolvedVals.get(v) : undefined) ?? (exprKey !== null ? resolvedExprs.get(exprKey) : undefined);
      if (known !== undefined) {
        if (side === 'out') recordOutputStat(known, true);
        if (known < 0 || known >= limit) {
          if (known >= slots.length) beyond(side, known);
          feasible = false;
          return false;
        }
        cons.push(slots[known].present);
        if (isTokenRead) reads.add(known);
        push(makeResult(known));
        return false;
      }
      // Inside a mergeFlatBranch probe, bail out without capturing so branch() falls back to a normal fork.
      if (probe !== undefined) return true;
      for (let k = 0; k < limit; k += 1) {
        if (side === 'out') recordOutputStat(k, true);
        const nextStack = stack.slice();
        nextStack.push(makeResult(k));
        const nextCons = cons.slice();
        nextCons.push(slots[k].present);
        if (idxExpr !== null) nextCons.push(idxExpr.eq(k));
        const nextReads = new Set(reads);
        if (isTokenRead) nextReads.add(k);
        const nextResolvedVals = new Map(resolvedVals);
        if (correlatable) nextResolvedVals.set(v, k);
        const nextResolvedExprs = new Map(resolvedExprs);
        if (exprKey !== null) nextResolvedExprs.set(exprKey, k);
        run(
          ipNow + 1,
          nextStack,
          altstack.slice(),
          nextCons,
          nextReads,
          new Map(decided),
          fuel,
          undefined,
          nextResolvedVals,
          nextResolvedExprs,
          pendingHits.slice(),
        );
      }
      return true;
    };
    // a concrete false requirement cannot occur on chain: prune
    const verify = (v: SVal): void => {
      if (v.k === 'bytes') {
        if (!isTruthyBytes(v.v)) feasible = false;
      } else if (v.k === 'bool' && v.e) cons.push(v.e);
    };
    const pushData = (data: Uint8Array): void => {
      const seeded = opts.literals?.get(toHex(data));
      push(seeded ?? constBytes(data));
    };

    const sampleObligationsAt = (ipNow: number): void => {
      if (obligationIps === undefined || probe !== undefined) return;
      const due = obligationIps.get(ipNow);
      if (due === undefined) return;
      for (const ob of due) {
        const val = ob.stackIndex >= 0 && ob.stackIndex < stack.length ? stack[stack.length - 1 - ob.stackIndex] : undefined;
        pendingHits.push({
          obligationId: ob.id,
          ip: ipNow,
          lengthExpr: val !== undefined ? cap.lengthOf(val) : null,
        });
      }
    };

    for (let i = ip; i < script.length && feasible; i += 1) {
      if (probe !== undefined && i === probe.stopAt) {
        probe.capture(stack, altstack, cons, reads);
        return;
      }
      sampleObligationsAt(i);
      const instruction = script[i];
      if (instruction instanceof Uint8Array) {
        pushData(instruction);
        continue;
      }
      const op = instruction;
      const small = smallIntPush(op);
      if (small !== undefined) {
        push(constBytes(numToBytes(small)));
        continue;
      }

      switch (op) {
        case Op.OP_0:
          push(constBytes(new Uint8Array()));
          break;

        // introspection (index on the stack)
        case Op.OP_UTXOTOKENCATEGORY:
          if (introspect(i, 'in', true, (k) => ({ k: 'field', f: 'utxoCat', i: k }))) return;
          break;
        case Op.OP_OUTPUTTOKENCATEGORY:
          if (introspect(i, 'out', false, (k) => ({ k: 'field', f: 'outCat', i: k }))) return;
          break;
        case Op.OP_UTXOTOKENCOMMITMENT:
          if (introspect(i, 'in', true, (k) => ({ k: 'field', f: 'utxoCommit', i: k }))) return;
          break;
        case Op.OP_OUTPUTTOKENCOMMITMENT:
          if (introspect(i, 'out', false, (k) => ({ k: 'field', f: 'outCommit', i: k }))) return;
          break;
        case Op.OP_UTXOBYTECODE:
          if (introspect(i, 'in', false, (k) => ({ k: 'field', f: 'utxoBytecode', i: k }))) return;
          break;
        case Op.OP_OUTPUTBYTECODE:
          if (introspect(i, 'out', false, (k) => ({ k: 'field', f: 'outBytecode', i: k }))) return;
          break;
        case Op.OP_UTXOVALUE:
          if (introspect(i, 'in', false, (k) => ({ k: 'field', f: 'utxoValue', i: k }))) return;
          break;
        case Op.OP_OUTPUTVALUE:
          if (introspect(i, 'out', false, (k) => ({ k: 'field', f: 'outValue', i: k }))) return;
          break;
        case Op.OP_UTXOTOKENAMOUNT:
          if (introspect(i, 'in', false, (k) => ({ k: 'field', f: 'utxoAmount', i: k }))) return;
          break;
        case Op.OP_OUTPUTTOKENAMOUNT:
          if (introspect(i, 'out', false, (k) => ({ k: 'field', f: 'outAmount', i: k }))) return;
          break;
        case Op.OP_ACTIVEBYTECODE:
          push({ k: 'activeBytecode' });
          break;
        case Op.OP_INPUTINDEX:
          push(constBytes(numToBytes(opts.activeIndex)));
          break;
        case Op.OP_TXINPUTCOUNT:
          push(opts.inputCount === undefined ? { k: 'count', of: 'in' } : constBytes(numToBytes(opts.inputCount)));
          break;
        case Op.OP_TXOUTPUTCOUNT:
          if (opts.outputCount === undefined) {
            push({ k: 'count', of: 'out' });
          } else {
            const countVal = constBytes(numToBytes(opts.outputCount));
            outCountDerived.add(countVal);
            push(countVal);
          }
          break;
        case Op.OP_OUTPOINTTXHASH:
          if (introspect(i, 'in', false, (k) => ({ k: 'outpoint', i: k }))) return;
          break;
        case Op.OP_OUTPOINTINDEX:
          if (introspect(i, 'in', false, (k) => num(tx.inputs[k].outpointIndex))) return;
          break;
        case Op.OP_INPUTSEQUENCENUMBER:
          pop();
          push(OPAQUE);
          break;
        // an input's unlocking bytecode: opaque content; an index outside the transaction fails in the VM
        case Op.OP_INPUTBYTECODE:
          if (introspect(i, 'in', false, () => OPAQUE)) return;
          break;
        case Op.OP_TXLOCKTIME:
          push(economic ? num(tx.locktime) : num(null));
          break;
        case Op.OP_TXVERSION:
          push(num(null));
          break;

        // bytes
        case Op.OP_CAT: {
          const b = pop();
          const a = pop();
          push({ k: 'cat', parts: [a, b] });
          break;
        }
        case Op.OP_SPLIT: {
          const at = toIndex(pop());
          const v = pop();
          if (economic) {
            if (at < 0) {
              feasible = false;
              break;
            }
            const slice = commitSliceView(v);
            if (slice) {
              if (slice.len !== null && at > slice.len) {
                feasible = false;
                break;
              }
              const utxo = slice.side === 'in' ? tx.inputs[slice.index] : tx.outputs[slice.index];
              cons.push(utxo.commitmentLength.ge(slice.offset + at));
            }
          }
          push({ k: 'split', v, at, side: 'L' });
          push({ k: 'split', v, at, side: 'R' });
          break;
        }
        case Op.OP_SIZE:
          push(num(cap.lengthOf(peek(0))));
          break;
        case Op.OP_BIN2NUM: {
          const v = pop();
          if (!economic) {
            push(num(null));
            break;
          }
          if (v.k === 'bytes') {
            push(constBytes(bigNumToBytes(bytesToBigNum(v.v))));
          } else if (v.k === 'num') {
            push(v);
          } else if (v.k === 'num2bin') {
            push(num(v.val));
          } else if (v.k === 'arg' && v.val) {
            push(num(v.val));
          } else if (v.k === 'seed' && v.seed.kind === 'int' && v.seed.expr) {
            push(num(v.seed.expr));
          } else if (
            v.k === 'cat' &&
            v.parts.length === 2 &&
            v.parts[1].k === 'bytes' &&
            v.parts[1].v.length === 1 &&
            v.parts[1].v[0] === 0x00
          ) {
            // `#27` unsigned LE read: `OP_BIN2NUM(slice || 0x00)` decodes bytes in `[0, 2^(8*len) - 1]`.
            const inner = v.parts[0];
            if (inner.k === 'bytes') {
              const padded = new Uint8Array(inner.v.length + 1);
              padded.set(inner.v, 0);
              push(constBytes(bigNumToBytes(bytesToBigNum(padded))));
            } else {
              const innerSlice = commitSliceView(inner);
              if (innerSlice && innerSlice.len !== null) {
                recordExtractedSlice(innerSlice.side, innerSlice.index, innerSlice.offset, innerSlice.len, true);
                push(
                  num(
                    getUnsignedCommitmentSlice(z3, tx, innerSlice.side, innerSlice.index, innerSlice.offset, innerSlice.len),
                  ),
                );
              } else {
                push(num(null));
              }
            }
          } else {
            const slice = commitSliceView(v);
            if (slice && slice.offset === 0 && slice.len === null) {
              const utxo = slice.side === 'in' ? tx.inputs[slice.index] : tx.outputs[slice.index];
              push(num(utxo.commitment));
            } else if (slice && slice.len !== null) {
              recordExtractedSlice(slice.side, slice.index, slice.offset, slice.len);
              push(num(getCommitmentSlice(z3, tx, slice.side, slice.index, slice.offset, slice.len)));
            } else if (slice && slice.offset > 0 && slice.len === null) {
              push(num(getCommitmentTail(z3, tx, slice.side, slice.index, slice.offset)));
            } else {
              push(num(null));
            }
          }
          break;
        }
        case Op.OP_NUM2BIN: {
          // content opaque in capability mode; in economic mode, tracks both byte length and symbolic value
          const size = pop();
          const val = pop();
          const len = size.k === 'bytes' ? bytesToBigNum(size.v) : null;
          if (recordNum2Bin && opts.stats && probe === undefined) {
            const concreteWidth =
              len !== null && len >= BigInt(Number.MIN_SAFE_INTEGER) && len <= BigInt(Number.MAX_SAFE_INTEGER)
                ? Number(len)
                : null;
            (opts.stats.num2binSites ??= []).push({
              ip: i,
              activeIndex: opts.activeIndex,
              width: concreteWidth,
              val: economic ? cap.numValue(val) : null,
              pathConstraints: cons.slice(),
            });
          }
          if (len === null || len < 0n || len > BigInt(MAX_SCRIPT_ELEMENT_SIZE)) {
            if (economic && len !== null && (len < 0n || len > BigInt(MAX_SCRIPT_ELEMENT_SIZE))) feasible = false;
            push(OPAQUE);
            break;
          }
          const nLen = Number(len);
          if (economic) {
            const ev = cap.numValue(val);
            if (ev !== null) {
              if (nLen === 0) {
                cons.push(ev.eq(0));
              } else {
                const maxMag = maxScriptNumMagnitude(nLen);
                cons.push(ev.ge(z3.Int.val(-maxMag)), ev.le(z3.Int.val(maxMag)));
              }
              push({ k: 'num2bin', val: ev, len: nLen });
              break;
            }
          }
          push({ k: 'sized', len: nLen });
          break;
        }
        // byte-string results of unmodelled content
        case Op.OP_REVERSEBYTES:
        case Op.OP_INVERT:
          pop();
          push(OPAQUE);
          break;
        case Op.OP_LSHIFTBIN:
        case Op.OP_RSHIFTBIN:
          pop();
          pop();
          push(OPAQUE);
          break;

        // comparisons: what they constrain is decided by the abstraction layer
        case Op.OP_EQUAL: {
          const b = pop();
          const a = pop();
          if (economic) {
            const sa = commitSliceView(a);
            if (sa && sa.len !== null) recordExtractedSlice(sa.side, sa.index, sa.offset, sa.len);
            const sb = commitSliceView(b);
            if (sb && sb.len !== null) recordExtractedSlice(sb.side, sb.index, sb.offset, sb.len);
          }
          push(boolVal(cap.equalConstraint(a, b)));
          break;
        }
        case Op.OP_EQUALVERIFY: {
          const b = pop();
          const a = pop();
          if (economic) {
            const sa = commitSliceView(a);
            if (sa && sa.len !== null) recordExtractedSlice(sa.side, sa.index, sa.offset, sa.len);
            const sb = commitSliceView(b);
            if (sb && sb.len !== null) recordExtractedSlice(sb.side, sb.index, sb.offset, sb.len);
          }
          const c = cap.equalConstraint(a, b).e;
          if (c) cons.push(c);
          break;
        }
        case Op.OP_NUMEQUAL: {
          const b = pop();
          const a = pop();
          push(cap.numEqResult(a, b));
          break;
        }
        case Op.OP_NUMEQUALVERIFY: {
          const b = pop();
          const a = pop();
          verify(cap.numEqResult(a, b));
          break;
        }
        case Op.OP_NUMNOTEQUAL: {
          const b = pop();
          const a = pop();
          const eq = cap.numEqResult(a, b);
          if (eq.k === 'bytes') push(concreteFlag(!isTruthyBytes(eq.v)));
          else push(negate(truth(eq)));
          break;
        }
        case Op.OP_LESSTHANOREQUAL:
        case Op.OP_GREATERTHANOREQUAL:
        case Op.OP_LESSTHAN:
        case Op.OP_GREATERTHAN: {
          const b = pop();
          const a = pop();
          push(cap.compare(op, b, a));
          break;
        }
        case Op.OP_WITHIN: {
          const max = pop();
          const min = pop();
          const x = pop();
          if (!economic) {
            push({ k: 'bool', e: null });
            break;
          }
          if (x.k === 'bytes' && min.k === 'bytes' && max.k === 'bytes') {
            const xv = bytesToBigNum(x.v);
            push(concreteFlag(xv >= bytesToBigNum(min.v) && xv < bytesToBigNum(max.v)));
            break;
          }
          const ex = cap.numValue(x);
          const emin = cap.numValue(min);
          const emax = cap.numValue(max);
          push({ k: 'bool', e: ex && emin && emax ? z3.And(ex.ge(emin), ex.lt(emax)) : null });
          break;
        }
        // the negation of a lossy predicate is unknown; conjunctions and disjunctions of necessary conditions stay
        // necessary conditions
        case Op.OP_NOT: {
          const v = pop();
          if (v.k === 'bytes') {
            push(concreteFlag(!isTruthyBytes(v.v)));
            break;
          }
          // a predicate this path already branched on is settled, so its negation is concrete (a compiled `while`
          // reaches OP_UNTIL with the negation of the condition its body's OP_IF decided)
          const known = v.k === 'bool' ? decided.get(v) : undefined;
          if (known !== undefined) {
            push(concreteFlag(!known));
            break;
          }
          push(negate(truth(v)));
          break;
        }
        case Op.OP_0NOTEQUAL:
          push(boolVal(truth(pop())));
          break;
        case Op.OP_BOOLAND: {
          const b = truth(pop());
          const a = truth(pop());
          push(boolVal({ e: a.e && b.e ? z3.And(a.e, b.e) : null, lossy: a.lossy || b.lossy }));
          break;
        }
        case Op.OP_BOOLOR: {
          const b = truth(pop());
          const a = truth(pop());
          push(boolVal({ e: a.e && b.e ? z3.Or(a.e, b.e) : null, lossy: a.lossy || b.lossy }));
          break;
        }
        case Op.OP_VERIFY:
          verify(pop());
          break;

        // stack manipulation
        case Op.OP_DUP:
          push(peek(0));
          break;
        case Op.OP_DROP:
          pop();
          break;
        case Op.OP_2DROP:
          pop();
          pop();
          break;
        case Op.OP_TOALTSTACK:
          altstack.push(pop());
          break;
        case Op.OP_FROMALTSTACK:
          push(popAlt());
          break;
        case Op.OP_NIP: {
          const b = pop();
          pop();
          push(b);
          break;
        }
        case Op.OP_OVER:
          push(peek(1));
          break;
        case Op.OP_TUCK: {
          const b = pop();
          const a = pop();
          push(b);
          push(a);
          push(b);
          break;
        }
        case Op.OP_SWAP: {
          const b = pop();
          const a = pop();
          push(b);
          push(a);
          break;
        }
        case Op.OP_ROT: {
          const c = pop();
          const b = pop();
          const a = pop();
          push(b);
          push(c);
          push(a);
          break;
        }
        case Op.OP_2DUP: {
          const b = peek(0);
          const a = peek(1);
          push(a);
          push(b);
          break;
        }
        case Op.OP_3DUP: {
          const c = peek(0);
          const b = peek(1);
          const a = peek(2);
          push(a);
          push(b);
          push(c);
          break;
        }
        case Op.OP_2SWAP: {
          const d = pop();
          const c = pop();
          const b = pop();
          const a = pop();
          push(c);
          push(d);
          push(a);
          push(b);
          break;
        }
        case Op.OP_2OVER: {
          const a = peek(3);
          const b = peek(2);
          push(a);
          push(b);
          break;
        }
        case Op.OP_2ROT: {
          const f = pop();
          const e = pop();
          const d = pop();
          const c = pop();
          const b = pop();
          const a = pop();
          push(c);
          push(d);
          push(e);
          push(f);
          push(a);
          push(b);
          break;
        }
        case Op.OP_PICK: {
          const n = toIndex(pop());
          push(peek(n));
          break;
        }
        case Op.OP_ROLL: {
          const n = toIndex(pop());
          peek(n);
          const v = stack.splice(stack.length - 1 - n, 1)[0];
          push(v);
          break;
        }
        case Op.OP_DEPTH:
          push(num(null));
          break;

        // arithmetic: concrete on constants, linear on a constant and a resolved number, opaque otherwise
        case Op.OP_ADD: {
          const b = pop();
          const a = pop();
          push(addSub(a, b, 1, resolvedVals, resolvedExprs));
          break;
        }
        case Op.OP_SUB: {
          const b = pop();
          const a = pop();
          push(addSub(a, b, -1, resolvedVals, resolvedExprs));
          break;
        }
        case Op.OP_1ADD:
          push(addSub(pop(), constBytes(numToBytes(1)), 1, resolvedVals, resolvedExprs));
          break;
        case Op.OP_1SUB:
          push(addSub(pop(), constBytes(numToBytes(1)), -1, resolvedVals, resolvedExprs));
          break;
        case Op.OP_MUL: {
          const b = pop();
          const a = pop();
          if (a.k === 'bytes' && b.k === 'bytes') {
            push(constBytes(bigNumToBytes(bytesToBigNum(a.v) * bytesToBigNum(b.v))));
            break;
          }
          if (!economic) {
            push(num(null));
            break;
          }
          const ea = cap.numValue(a);
          const eb = cap.numValue(b);
          if (ea === null || eb === null) {
            push(num(null));
            break;
          }
          if (a.k !== 'bytes' && b.k !== 'bytes') markNonlinear();
          push(num(ea.mul(eb)));
          break;
        }
        case Op.OP_DIV:
        case Op.OP_MOD: {
          const b = pop();
          const a = pop();
          const res = truncDivMod(a, b, op, cons);
          if (!res.feasible) feasible = false;
          push(res.val);
          break;
        }
        case Op.OP_MIN:
        case Op.OP_MAX: {
          const b = pop();
          const a = pop();
          if (a.k === 'bytes' && b.k === 'bytes') {
            const av = bytesToBigNum(a.v);
            const bv = bytesToBigNum(b.v);
            push(constBytes(bigNumToBytes(op === Op.OP_MIN ? (av <= bv ? av : bv) : av >= bv ? av : bv)));
            break;
          }
          if (!economic) {
            push(num(null));
            break;
          }
          const ea = cap.numValue(a);
          const eb = cap.numValue(b);
          if (ea === null || eb === null) {
            push(num(null));
            break;
          }
          push(num(op === Op.OP_MIN ? z3.If(ea.le(eb), ea, eb) : z3.If(ea.ge(eb), ea, eb)));
          break;
        }
        case Op.OP_AND:
        case Op.OP_OR:
        case Op.OP_XOR:
        case Op.OP_LSHIFTNUM:
        case Op.OP_RSHIFTNUM:
          pop();
          pop();
          push(num(null));
          break;
        case Op.OP_ABS: {
          const a = pop();
          if (a.k === 'bytes') {
            const av = bytesToBigNum(a.v);
            push(constBytes(bigNumToBytes(av < 0n ? -av : av)));
            break;
          }
          if (!economic) {
            push(num(null));
            break;
          }
          const ea = cap.numValue(a);
          push(num(ea ? z3.If(ea.ge(0), ea, ea.neg()) : null));
          break;
        }
        case Op.OP_NEGATE: {
          const a = pop();
          if (a.k === 'bytes') {
            push(constBytes(bigNumToBytes(-bytesToBigNum(a.v))));
            break;
          }
          if (!economic) {
            push(num(null));
            break;
          }
          const ea = cap.numValue(a);
          push(num(ea ? ea.neg() : null));
          break;
        }
        case Op.OP_HASH160:
        case Op.OP_RIPEMD160:
        case Op.OP_SHA1:
          pop();
          push({ k: 'sized', len: 20 });
          break;
        case Op.OP_HASH256:
        case Op.OP_SHA256:
          pop();
          push({ k: 'sized', len: 32 });
          break;
        // signatures: CHECKSIG takes (sig, pubkey), CHECKDATASIG (sig, message, pubkey)
        case Op.OP_CHECKSIG:
          pop();
          pop();
          push({ k: 'bool', e: null });
          break;
        case Op.OP_CHECKSIGVERIFY:
          pop();
          pop();
          break;
        case Op.OP_CHECKDATASIG:
          pop();
          pop();
          pop();
          push({ k: 'bool', e: null });
          break;
        case Op.OP_CHECKDATASIGVERIFY:
          pop();
          pop();
          pop();
          break;
        case Op.OP_CHECKMULTISIG:
          popMultisig(pop, toIndex);
          push({ k: 'bool', e: null });
          break;
        case Op.OP_CHECKMULTISIGVERIFY:
          popMultisig(pop, toIndex);
          break;
        // time locks read (and keep) the top item; the others have no stack effect
        case Op.OP_CHECKLOCKTIMEVERIFY:
        case Op.OP_CHECKSEQUENCEVERIFY:
          peek(0);
          break;
        case Op.OP_NOP:
        case Op.OP_CODESEPARATOR:
          break;

        // control flow
        case Op.OP_IF:
        case Op.OP_NOTIF:
          branch(
            i,
            op === Op.OP_IF,
            pop(),
            stack,
            altstack,
            cons,
            reads,
            decided,
            fuel,
            probe,
            resolvedVals,
            resolvedExprs,
            pendingHits,
          );
          return;
        case Op.OP_ELSE:
          // reached only while executing a then-branch: skip to the matching ENDIF
          i = matchEndif(script, i);
          break;
        case Op.OP_ENDIF:
          break;

        // loops: OP_UNTIL exits on true and jumps back to its OP_BEGIN on false. A compiled loop's counter is concrete,
        // so the back-edge runs the real number of iterations; `fuel` fails loudly for anything that does not
        case Op.OP_BEGIN:
          break;
        case Op.OP_UNTIL: {
          const cond = pop();
          const beginIp = matchBegin(script, i);
          const exit = cond.k === 'bytes' ? isTruthyBytes(cond.v) : null;
          if (exit === true) break;
          if (fuel <= 0) throw new Error(`loop fuel exhausted at ip ${i}`);
          if (exit === false) {
            i = beginIp;
            fuel -= 1;
            break;
          }
          // a symbolic exit condition: carry on past the loop, and take the back-edge
          const condT = truth(cond);
          const exitCons = cons.slice();
          const loopCons = cons.slice();
          if (condT.e) {
            exitCons.push(condT.e);
            if (!condT.lossy) loopCons.push(z3.Not(condT.e));
          }
          run(
            i + 1,
            stack.slice(),
            altstack.slice(),
            exitCons,
            new Set(reads),
            new Map(decided),
            fuel,
            undefined,
            new Map(resolvedVals),
            new Map(resolvedExprs),
            pendingHits.slice(),
          );
          run(
            beginIp + 1,
            stack.slice(),
            altstack.slice(),
            loopCons,
            new Set(reads),
            new Map(decided),
            fuel - 1,
            undefined,
            new Map(resolvedVals),
            new Map(resolvedExprs),
            pendingHits.slice(),
          );
          return;
        }

        default:
          throw new Error(`unhandled opcode ${opName(op)} at ip ${i}`);
      }
    }
    // a probe that ran off its body (infeasible) records nothing; the caller forks instead
    if (probe !== undefined) return;
    if (feasible) sampleObligationsAt(script.length);
    // the implicit final verify: a script must end truthy
    if (feasible && stack.length > 0) verify(stack[stack.length - 1]);
    if (feasible) {
      if (pendingHits.length > 0 && opts.stats) {
        const hitList = (opts.stats.obligationHits ??= []);
        const snapshot = cons.slice();
        for (const hit of pendingHits) {
          hitList.push({
            obligationId: hit.obligationId,
            ip: hit.ip,
            activeIndex: opts.activeIndex,
            lengthExpr: hit.lengthExpr,
            pathConstraints: snapshot,
          });
        }
      }
      record(cons, reads);
    }
  }

  function branch(
    i: number,
    isIf: boolean,
    cond: SVal,
    stack: SVal[],
    altstack: SVal[],
    cons: Bool[],
    reads: Set<number>,
    decided: Map<SVal, boolean>,
    fuel: number,
    probe: Probe | undefined,
    resolvedVals: Map<SVal, number>,
    resolvedExprs: Map<string, number>,
    pendingHits: PendingObligationHit[],
  ): void {
    const { elseStart, endIp }: Branch = scanBranch(script, i);
    const condT: Truth = cond.k === 'bool' || (economic && cond.k === 'num') ? truth(cond) : { e: null, lossy: false };
    // Only predicates have an identity: ARG / OPAQUE are shared singletons, and correlating two branches on them would
    // prune reachable paths
    const correlatable = cond.k === 'bool' || (economic && cond.k === 'num' && cond.e !== null);
    const go = (condValue: boolean): void => {
      const branchDecided = new Map(decided);
      if (correlatable) branchDecided.set(cond, condValue);
      const c2 = cons.slice();
      // assert the condition on the taken side; a lossy predicate only where the script requires it true
      if (condT.e && condValue) c2.push(condT.e);
      else if (condT.e && !condT.lossy) c2.push(z3.Not(condT.e));
      const execThen = isIf ? condValue : !condValue;
      run(
        execThen ? i + 1 : (elseStart ?? endIp),
        stack.slice(),
        altstack.slice(),
        c2,
        new Set(reads),
        branchDecided,
        fuel,
        undefined,
        new Map(resolvedVals),
        new Map(resolvedExprs),
        pendingHits.slice(),
      );
    };
    if (cond.k === 'bytes') {
      go(isTruthyBytes(cond.v));
      return;
    }
    const known = correlatable ? decided.get(cond) : undefined;
    if (known !== undefined) {
      go(known);
      return;
    }
    const mergeable =
      probe === undefined &&
      !recordNum2Bin &&
      obligationIps === undefined &&
      elseStart === null &&
      condT.e !== null &&
      !condT.lossy &&
      !stack.includes(cond) &&
      !altstack.includes(cond) &&
      flatBody(script, i + 1, endIp);
    if (
      mergeable &&
      mergeFlatBranch(
        i,
        isIf,
        condT.e as Bool,
        endIp,
        stack,
        altstack,
        cons,
        reads,
        decided,
        fuel,
        resolvedVals,
        resolvedExprs,
      )
    ) {
      return;
    }
    go(true);
    go(false);
  }

  // A branch without else whose body only adds requirements, leaving both stacks as it found them, forks into
  // {A and C, not A} for its condition A and body constraints C. That disjunction is A -> C, so the path carries on
  // once with it: an identity, not an approximation. The body's reads are kept (over-approximating: it may not run).
  function mergeFlatBranch(
    i: number,
    isIf: boolean,
    condition: Bool,
    endIp: number,
    stack: SVal[],
    altstack: SVal[],
    cons: Bool[],
    reads: Set<number>,
    decided: Map<SVal, boolean>,
    fuel: number,
    resolvedVals: Map<SVal, number>,
    resolvedExprs: Map<string, number>,
  ): boolean {
    let end: { stack: SVal[]; altstack: SVal[]; cons: Bool[]; reads: Set<number> } | null = null;
    run(
      i + 1,
      stack.slice(),
      altstack.slice(),
      [],
      new Set(reads),
      new Map(decided),
      fuel,
      {
        stopAt: endIp,
        capture: (st, alt, c, r) => {
          end = { stack: st, altstack: alt, cons: c, reads: r };
        },
      },
      new Map(resolvedVals),
      new Map(resolvedExprs),
    );
    const result = end as { stack: SVal[]; altstack: SVal[]; cons: Bool[]; reads: Set<number> } | null;
    const same = (a: SVal[], b: SVal[]): boolean => a.length === b.length && a.every((v, k) => v === b[k]);
    if (result === null || !same(result.stack, stack) || !same(result.altstack, altstack)) return false;
    const taken = isIf ? condition : z3.Not(condition);
    const c2 = cons.slice();
    if (result.cons.length > 0) c2.push(z3.Implies(taken, z3.And(...result.cons)));
    run(
      endIp,
      stack.slice(),
      altstack.slice(),
      c2,
      new Set([...reads, ...result.reads]),
      new Map(decided),
      fuel,
      undefined,
      new Map(resolvedVals),
      new Map(resolvedExprs),
    );
    return true;
  }

  // a fixed input count is an assumption about the transaction, so every path carries it
  const fixedCount = [
    ...(opts.inputCount === undefined ? [] : [cap.inCount.eq(opts.inputCount)]),
    ...(opts.outputCount === undefined ? [] : [cap.outCount.eq(opts.outputCount)]),
  ];
  run(0, opts.initialStack.slice(), [], fixedCount, new Set(), new Map(), opts.maxLoopIterations ?? 256);
  return paths;
}

// CHECKMULTISIG: n, n public keys, m, m signatures, and the dummy item; both counts must be constants
function popMultisig(pop: () => SVal, toIndex: (v: SVal) => number): void {
  const keys = toIndex(pop());
  if (keys < 0 || keys > 20) throw new Error(`OP_CHECKMULTISIG with ${keys} public keys`);
  for (let k = 0; k < keys; k += 1) pop();
  const signatures = toIndex(pop());
  if (signatures < 0 || signatures > keys) throw new Error(`OP_CHECKMULTISIG with ${signatures} signatures`);
  for (let k = 0; k < signatures; k += 1) pop();
  pop();
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Find the matching OP_ELSE / OP_ENDIF of the OP_IF / OP_NOTIF at `ifIp`
function scanBranch(script: ScriptOps, ifIp: number): Branch {
  let depth = 0;
  let elseStart: number | null = null;
  for (let i = ifIp + 1; i < script.length; i += 1) {
    const op = script[i];
    if (op === Op.OP_IF || op === Op.OP_NOTIF) depth += 1;
    else if (op === Op.OP_ENDIF) {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      return { elseStart: elseStart === null ? null : elseStart + 1, endIp: i + 1 };
    } else if (op === Op.OP_ELSE && depth === 0) {
      if (elseStart !== null) throw new Error('multiple OP_ELSE');
      elseStart = i;
    }
  }
  throw new Error('unmatched OP_IF');
}

// Find the OP_BEGIN matching the OP_UNTIL at `untilIp`
function matchBegin(script: ScriptOps, untilIp: number): number {
  let depth = 0;
  for (let i = untilIp - 1; i >= 0; i -= 1) {
    const op = script[i];
    if (op === Op.OP_UNTIL) depth += 1;
    else if (op === Op.OP_BEGIN) {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  throw new Error('unmatched OP_UNTIL');
}

// Whether script[from..to) has no control flow of its own
function flatBody(script: ScriptOps, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) {
    const op = script[i];
    if (op === Op.OP_IF || op === Op.OP_NOTIF || op === Op.OP_ELSE || op === Op.OP_BEGIN || op === Op.OP_UNTIL) {
      return false;
    }
  }
  return true;
}

function matchEndif(script: ScriptOps, fromIp: number): number {
  let depth = 0;
  for (let i = fromIp + 1; i < script.length; i += 1) {
    const op = script[i];
    if (op === Op.OP_IF || op === Op.OP_NOTIF) depth += 1;
    else if (op === Op.OP_ENDIF) {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  throw new Error('unmatched OP_ELSE');
}
