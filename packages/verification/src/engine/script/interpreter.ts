// A symbolic Bitcoin Cash Script interpreter over the value language of value.ts. This is the stack machine: opcode
// dispatch, stack routing, byte structure (CAT/SPLIT), concrete index arithmetic, and branch forking. Its obligation is
// faithfulness: every stack effect must match the VM, because a mis-routed value or a mis-matched ELSE emits a
// constraint about the wrong UTXO, or prunes a path the chain can take, and no superset argument protects against
// that. Turning comparisons into constraints is delegated to capability.ts, which may be lossy.
//
// OP_IF / OP_NOTIF on a non-constant condition fork; the interpreter returns one Path per reachable branch. Every limit
// (paths, branches, loop iterations) throws rather than assumes; so does every opcode it does not handle.

import type { SymbolicTx } from '../model.js';
import type { Bool, Z3 } from '../z3.js';
import { makeCapabilityModel } from './capability.js';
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

export { ARG, argOfLength, seedCategory, seedOpaque, seedScript, seedSelector } from './value.js';
export type { SVal, Seed } from './value.js';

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
  /** Filled in with what the script touched. */
  stats?: InterpretStats;
}

/** What a script referenced. */
export interface InterpretStats {
  /** Highest output index any introspection read on any path, or -1. */
  maxOutputIndex: number;
  /** Every output index any introspection read. */
  outputReads?: Set<number>;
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
  const cap = makeCapabilityModel(z3, tx, opts.activeIndex);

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
  function outIndex(v: SVal): number {
    const i = toIndex(v);
    if (opts.stats) {
      if (i > opts.stats.maxOutputIndex) opts.stats.maxOutputIndex = i;
      (opts.stats.outputReads ??= new Set()).add(i);
    }
    return i;
  }

  // The VM truth value of a stack item: a predicate as is, a concrete byte string via CastToBool, anything else unknown
  const truth = (v: SVal): Truth => {
    if (v.k === 'bool') return { e: v.e, lossy: v.lossy === true };
    if (v.k === 'bytes') return { e: z3.Bool.val(isTruthyBytes(v.v)), lossy: false };
    return { e: null, lossy: false };
  };
  const boolVal = (t: Truth): SVal => ({ k: 'bool', e: t.e, ...(t.lossy ? { lossy: true } : {}) });
  const negate = (t: Truth): SVal => boolVal({ e: t.e && !t.lossy ? z3.Not(t.e) : null, lossy: false });
  const concreteFlag = (value: boolean): SVal => constBytes(numToBytes(value ? 1 : 0));

  // `a + sign*b`: concrete on two constants (index arithmetic must stay concrete), a linear expression on a constant
  // and a resolved number, opaque otherwise
  const addSub = (a: SVal, b: SVal, sign: 1 | -1): SVal => {
    if (a.k === 'bytes' && b.k === 'bytes') {
      return constBytes(bigNumToBytes(bytesToBigNum(a.v) + BigInt(sign) * bytesToBigNum(b.v)));
    }
    if (a.k !== 'bytes' && b.k !== 'bytes') return num(null);
    const ea = cap.numValue(a);
    const eb = cap.numValue(b);
    if (ea === null || eb === null) return num(null);
    return num(sign === 1 ? ea.add(eb) : ea.sub(eb));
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
      const i = toIndex(v);
      if (i >= 0 && i < tx.inputs.length) return i;
      if (i >= tx.inputs.length) beyond('in', i);
      feasible = false;
      return 0;
    };
    const outSlot = (v: SVal): number => {
      const i = outIndex(v);
      if (i >= 0 && i < tx.outputs.length) return i;
      if (i >= tx.outputs.length) beyond('out', i);
      feasible = false;
      return 0;
    };
    const tokenRead = (v: SVal): number => {
      const i = inSlot(v);
      if (feasible) reads.add(i);
      return i;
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

    for (let i = ip; i < script.length && feasible; i += 1) {
      if (probe !== undefined && i === probe.stopAt) {
        probe.capture(stack, altstack, cons, reads);
        return;
      }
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
          push({ k: 'field', f: 'utxoCat', i: tokenRead(pop()) });
          break;
        case Op.OP_OUTPUTTOKENCATEGORY:
          push({ k: 'field', f: 'outCat', i: outSlot(pop()) });
          break;
        case Op.OP_UTXOTOKENCOMMITMENT:
          push({ k: 'field', f: 'utxoCommit', i: tokenRead(pop()) });
          break;
        case Op.OP_OUTPUTTOKENCOMMITMENT:
          push({ k: 'field', f: 'outCommit', i: outSlot(pop()) });
          break;
        case Op.OP_UTXOBYTECODE:
          push({ k: 'field', f: 'utxoBytecode', i: inSlot(pop()) });
          break;
        case Op.OP_OUTPUTBYTECODE:
          push({ k: 'field', f: 'outBytecode', i: outSlot(pop()) });
          break;
        case Op.OP_UTXOVALUE:
          push({ k: 'field', f: 'utxoValue', i: inSlot(pop()) });
          break;
        case Op.OP_OUTPUTVALUE:
          push({ k: 'field', f: 'outValue', i: outSlot(pop()) });
          break;
        case Op.OP_UTXOTOKENAMOUNT:
          push({ k: 'field', f: 'utxoAmount', i: inSlot(pop()) });
          break;
        case Op.OP_OUTPUTTOKENAMOUNT:
          push({ k: 'field', f: 'outAmount', i: outSlot(pop()) });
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
          push(opts.outputCount === undefined ? { k: 'count', of: 'out' } : constBytes(numToBytes(opts.outputCount)));
          break;
        case Op.OP_OUTPOINTTXHASH:
          push({ k: 'outpoint', i: inSlot(pop()) });
          break;
        case Op.OP_OUTPOINTINDEX:
          push(num(tx.inputs[inSlot(pop())].outpointIndex));
          break;
        case Op.OP_INPUTSEQUENCENUMBER:
          pop();
          push(OPAQUE);
          break;
        // an input's unlocking bytecode: opaque content; an index outside the transaction fails in the VM
        case Op.OP_INPUTBYTECODE:
          inSlot(pop());
          push(OPAQUE);
          break;
        case Op.OP_TXLOCKTIME:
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
          push({ k: 'split', v, at, side: 'L' });
          push({ k: 'split', v, at, side: 'R' });
          break;
        }
        case Op.OP_SIZE:
          push(num(cap.lengthOf(peek(0))));
          break;
        case Op.OP_BIN2NUM:
          pop();
          push(num(null));
          break;
        case Op.OP_NUM2BIN: {
          // content opaque; the length is the (concrete) size argument
          const size = pop();
          pop();
          const len = size.k === 'bytes' ? bytesToBigNum(size.v) : null;
          push(
            len !== null && len >= 0n && len <= BigInt(Number.MAX_SAFE_INTEGER) ? { k: 'sized', len: Number(len) } : OPAQUE,
          );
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
          push(boolVal(cap.equalConstraint(a, b)));
          break;
        }
        case Op.OP_EQUALVERIFY: {
          const b = pop();
          const a = pop();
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
        case Op.OP_WITHIN:
          pop();
          pop();
          pop();
          push({ k: 'bool', e: null });
          break;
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
          push(addSub(a, b, 1));
          break;
        }
        case Op.OP_SUB: {
          const b = pop();
          const a = pop();
          push(addSub(a, b, -1));
          break;
        }
        case Op.OP_1ADD:
          push(addSub(pop(), constBytes(numToBytes(1)), 1));
          break;
        case Op.OP_1SUB:
          push(addSub(pop(), constBytes(numToBytes(1)), -1));
          break;
        case Op.OP_MUL:
        case Op.OP_DIV:
        case Op.OP_MOD:
        case Op.OP_MIN:
        case Op.OP_MAX:
        case Op.OP_AND:
        case Op.OP_OR:
        case Op.OP_XOR:
        case Op.OP_LSHIFTNUM:
        case Op.OP_RSHIFTNUM:
          pop();
          pop();
          push(num(null));
          break;
        case Op.OP_ABS:
        case Op.OP_NEGATE:
          pop();
          push(num(null));
          break;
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
          branch(i, op === Op.OP_IF, pop(), stack, altstack, cons, reads, decided, fuel, probe);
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
          run(i + 1, stack.slice(), altstack.slice(), exitCons, new Set(reads), new Map(decided), fuel);
          run(beginIp + 1, stack.slice(), altstack.slice(), loopCons, new Set(reads), new Map(decided), fuel - 1);
          return;
        }

        default:
          throw new Error(`unhandled opcode ${opName(op)} at ip ${i}`);
      }
    }
    // a probe that ran off its body (infeasible) records nothing; the caller forks instead
    if (probe !== undefined) return;
    // the implicit final verify: a script must end truthy
    if (feasible && stack.length > 0) verify(stack[stack.length - 1]);
    if (feasible) record(cons, reads);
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
  ): void {
    const { elseStart, endIp }: Branch = scanBranch(script, i);
    const condT: Truth = cond.k === 'bool' ? truth(cond) : { e: null, lossy: false };
    // Only predicates have an identity: ARG / OPAQUE are shared singletons, and correlating two branches on them would
    // prune reachable paths
    const correlatable = cond.k === 'bool';
    const go = (condValue: boolean): void => {
      const branchDecided = new Map(decided);
      if (correlatable) branchDecided.set(cond, condValue);
      const c2 = cons.slice();
      // assert the condition on the taken side; a lossy predicate only where the script requires it true
      if (condT.e && condValue) c2.push(condT.e);
      else if (condT.e && !condT.lossy) c2.push(z3.Not(condT.e));
      const execThen = isIf ? condValue : !condValue;
      run(execThen ? i + 1 : (elseStart ?? endIp), stack.slice(), altstack.slice(), c2, new Set(reads), branchDecided, fuel);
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
      elseStart === null &&
      condT.e !== null &&
      !condT.lossy &&
      !stack.includes(cond) &&
      !altstack.includes(cond) &&
      flatBody(script, i + 1, endIp);
    if (mergeable && mergeFlatBranch(i, isIf, condT.e as Bool, endIp, stack, altstack, cons, reads, decided, fuel)) return;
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
  ): boolean {
    let end: { stack: SVal[]; altstack: SVal[]; cons: Bool[]; reads: Set<number> } | null = null;
    run(i + 1, stack.slice(), altstack.slice(), [], new Set(reads), new Map(decided), fuel, {
      stopAt: endIp,
      capture: (st, alt, c, r) => {
        end = { stack: st, altstack: alt, cons: c, reads: r };
      },
    });
    const result = end as { stack: SVal[]; altstack: SVal[]; cons: Bool[]; reads: Set<number> } | null;
    const same = (a: SVal[], b: SVal[]): boolean => a.length === b.length && a.every((v, k) => v === b[k]);
    if (result === null || !same(result.stack, stack) || !same(result.altstack, altstack)) return false;
    const taken = isIf ? condition : z3.Not(condition);
    const c2 = cons.slice();
    if (result.cons.length > 0) c2.push(z3.Implies(taken, z3.And(...result.cons)));
    run(endIp, stack.slice(), altstack.slice(), c2, new Set([...reads, ...result.reads]), new Map(decided), fuel);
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
