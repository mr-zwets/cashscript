import { BytesType, PrimitiveType } from '@cashscript/utils';
import { Class, GlobalFunction } from '../../ast/Globals.js';
import { BinaryOperator, UnaryOperator } from '../../ast/Operator.js';
import {
  ConstValue,
  getNodeOperands,
  IRBlock,
  IRFunction,
  IRLoopStmt,
  IRStatement,
  isLocallyTotal,
  ValueId,
} from '../CashIR.js';

const MAX_STACK_ITEM_SIZE = 10000;

function getConst(fn: IRFunction, id: ValueId): ConstValue | undefined {
  const n = fn.values.get(id);
  return n?.kind === 'Const' ? n.value : undefined;
}

function collectExprIds(fn: IRFunction, id: ValueId, out: Set<ValueId>): void {
  if (out.has(id)) return;
  out.add(id);
  const n = fn.values.get(id);
  if (!n) return;
  for (const op of getNodeOperands(n)) collectExprIds(fn, op, out);
}

function collectBlockAllIds(fn: IRFunction, block: IRBlock, out: Set<ValueId>): void {
  for (const s of block.statements) {
    switch (s.kind) {
      case 'Require':
        collectExprIds(fn, s.condition, out);
        break;
      case 'TimeCheck':
        collectExprIds(fn, s.value, out);
        break;
      case 'ParamSizeCheck':
        collectExprIds(fn, s.param, out);
        break;
      case 'KeepAlive':
        collectExprIds(fn, s.value, out);
        break;
      case 'Log':
        for (const a of s.args) if (a.kind === 'value') collectExprIds(fn, a.value, out);
        break;
      case 'UserCallStmt':
        for (const a of s.args) collectExprIds(fn, a, out);
        break;
      case 'Return':
        for (const v of s.values) collectExprIds(fn, v, out);
        break;
      case 'Branch':
        collectExprIds(fn, s.condition, out);
        collectBlockAllIds(fn, s.thenBlock, out);
        if (s.elseBlock) collectBlockAllIds(fn, s.elseBlock, out);
        for (const p of s.phis) {
          collectExprIds(fn, p.thenVal, out);
          collectExprIds(fn, p.elseVal, out);
        }
        break;
      case 'Loop':
        for (const h of s.hoisted) collectExprIds(fn, h, out);
        for (const p of s.phis) {
          collectExprIds(fn, p.initVal, out);
          collectExprIds(fn, p.nextVal, out);
        }
        collectExprIds(fn, s.condition, out);
        collectBlockAllIds(fn, s.body, out);
        break;
    }
  }
}

/**
 * Computes the reverse fixed-point set of ValueIds live via non-`KeepAlive` statements.
 * Branch/loop phi inputs are marked live ONLY when their phi output (`p.id` / `p.exitId`)
 * is demanded by a real (non-`KeepAlive`) statement or another live phi, preventing a dead
 * `KeepAlive` on a phi from falsely justifying deletion of an earlier `KeepAlive` on the phi's
 * trapping input expression!
 */
function computeLiveNonKeepAliveIds(fn: IRFunction): Set<ValueId> {
  const phiDeps = new Map<ValueId, ValueId[]>();
  const seeds: ValueId[] = [];

  const indexBlock = (block: IRBlock): void => {
    for (const s of block.statements) {
      switch (s.kind) {
        case 'Require':
          seeds.push(s.condition);
          break;
        case 'TimeCheck':
          seeds.push(s.value);
          break;
        case 'ParamSizeCheck':
          seeds.push(s.param);
          break;
        case 'KeepAlive':
          // Intentionally excluded: KeepAlives do not make downstream phis live
          break;
        case 'Log':
          for (const a of s.args) if (a.kind === 'value') seeds.push(a.value);
          break;
        case 'UserCallStmt':
          for (const a of s.args) seeds.push(a);
          break;
        case 'Return':
          for (const v of s.values) seeds.push(v);
          break;
        case 'Branch':
          seeds.push(s.condition);
          for (const p of s.phis) {
            phiDeps.set(p.id, [p.thenVal, p.elseVal]);
          }
          indexBlock(s.thenBlock);
          if (s.elseBlock) indexBlock(s.elseBlock);
          break;
        case 'Loop':
          seeds.push(s.condition);
          for (const p of s.phis) {
            phiDeps.set(p.id, [p.initVal, p.nextVal]);
            phiDeps.set(p.exitId, [p.id, p.initVal, p.nextVal]);
          }
          indexBlock(s.body);
          break;
      }
    }
  };
  indexBlock(fn.body);

  const live = new Set<ValueId>();
  const queue: ValueId[] = [];
  const enqueue = (id: ValueId): void => {
    if (live.has(id)) return;
    live.add(id);
    queue.push(id);
  };

  for (const s of seeds) enqueue(s);

  while (queue.length > 0) {
    const id = queue.pop()!;
    const n = fn.values.get(id);
    if (n) {
      for (const op of getNodeOperands(n)) enqueue(op);
    }
    const pDeps = phiDeps.get(id);
    if (pDeps) {
      for (const dep of pDeps) enqueue(dep);
    }
  }

  return live;
}

/**
 * Collects ValueIds that are guaranteed to be evaluated unconditionally if `block` runs to completion
 * (not inside a conditional arm unless evaluated in both arms, and not inside a maybe-zero-trip loop).
 * Only includes branch/loop phi inputs for phis demanded by non-`KeepAlive` statements (`liveNonKeepAlive`).
 */
function collectBlockUncondEvaluated(
  fn: IRFunction,
  block: IRBlock,
  out: Set<ValueId>,
  liveNonKeepAlive: Set<ValueId>,
): void {
  for (const s of block.statements) {
    switch (s.kind) {
      case 'Require':
        collectExprIds(fn, s.condition, out);
        break;
      case 'TimeCheck':
        collectExprIds(fn, s.value, out);
        break;
      case 'ParamSizeCheck':
        collectExprIds(fn, s.param, out);
        break;
      case 'Log':
        for (const a of s.args) if (a.kind === 'value') collectExprIds(fn, a.value, out);
        break;
      case 'UserCallStmt':
        for (const a of s.args) collectExprIds(fn, a, out);
        break;
      case 'Return':
        for (const v of s.values) collectExprIds(fn, v, out);
        break;
      case 'Branch':
        collectExprIds(fn, s.condition, out);
        if (s.elseBlock) {
          const tSet = new Set<ValueId>();
          const eSet = new Set<ValueId>();
          collectBlockUncondEvaluated(fn, s.thenBlock, tSet, liveNonKeepAlive);
          collectBlockUncondEvaluated(fn, s.elseBlock, eSet, liveNonKeepAlive);
          for (const p of s.phis) {
            if (!liveNonKeepAlive.has(p.id)) continue;
            collectExprIds(fn, p.thenVal, tSet);
            collectExprIds(fn, p.elseVal, eSet);
          }
          for (const id of tSet) {
            if (eSet.has(id)) out.add(id);
          }
        }
        break;
      case 'Loop':
        for (const h of s.hoisted) {
          if (liveNonKeepAlive.has(h)) collectExprIds(fn, h, out);
        }
        for (const p of s.phis) {
          if (liveNonKeepAlive.has(p.id) || liveNonKeepAlive.has(p.exitId)) {
            collectExprIds(fn, p.initVal, out);
          }
        }
        collectExprIds(fn, s.condition, out);
        if (isLoopGuaranteedToEnter(fn, s)) {
          collectBlockUncondEvaluated(fn, s.body, out, liveNonKeepAlive);
          for (const p of s.phis) {
            if (liveNonKeepAlive.has(p.id) || liveNonKeepAlive.has(p.exitId)) {
              collectExprIds(fn, p.nextVal, out);
            }
          }
        }
        break;
    }
  }
}

function isLoopGuaranteedToEnter(fn: IRFunction, loop: IRLoopStmt): boolean {
  if (loop.loopKind === 'doWhile') return true;
  const initByPhi = new Map<ValueId, bigint>();
  for (const phi of loop.phis) {
    const c = getConst(fn, phi.initVal);
    if (c?.kind === 'int') initByPhi.set(phi.id, c.value);
  }
  const condNode = fn.values.get(loop.condition);
  if (!condNode || condNode.kind !== 'Binary' || !condNode.numeric) return false;
  const evalSide = (id: ValueId): bigint | undefined => {
    if (initByPhi.has(id)) return initByPhi.get(id);
    const c = getConst(fn, id);
    return c?.kind === 'int' ? c.value : undefined;
  };
  const l = evalSide(condNode.left);
  const r = evalSide(condNode.right);
  if (l === undefined || r === undefined) return false;
  switch (condNode.op) {
    case BinaryOperator.LT:
      return l < r;
    case BinaryOperator.LE:
      return l <= r;
    case BinaryOperator.GT:
      return l > r;
    case BinaryOperator.GE:
      return l >= r;
    case BinaryOperator.EQ:
      return l === r;
    case BinaryOperator.NE:
      return l !== r;
    default:
      return false;
  }
}

function extractExactLengthBoundsFromCond(fn: IRFunction, condId: ValueId, out: Map<ValueId, number>): void {
  const n = fn.values.get(condId);
  if (!n) return;
  if (n.kind === 'Binary' && n.numeric) {
    if (n.op === BinaryOperator.AND) {
      extractExactLengthBoundsFromCond(fn, n.left, out);
      extractExactLengthBoundsFromCond(fn, n.right, out);
      return;
    }
    if (n.op === BinaryOperator.EQ) {
      const ln = fn.values.get(n.left);
      const rn = fn.values.get(n.right);
      const lc = getConst(fn, n.left);
      const rc = getConst(fn, n.right);
      if (
        ln?.kind === 'Unary' &&
        ln.op === UnaryOperator.SIZE &&
        rc?.kind === 'int' &&
        rc.value >= 0n &&
        rc.value <= BigInt(MAX_STACK_ITEM_SIZE)
      ) {
        out.set(ln.operand, Number(rc.value));
      } else if (
        rn?.kind === 'Unary' &&
        rn.op === UnaryOperator.SIZE &&
        lc?.kind === 'int' &&
        lc.value >= 0n &&
        lc.value <= BigInt(MAX_STACK_ITEM_SIZE)
      ) {
        out.set(rn.operand, Number(lc.value));
      }
    }
  }
}

function maxByteLen(
  fn: IRFunction,
  id: ValueId,
  exactBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const eb = exactBounds.get(id);
  if (eb !== undefined) return eb;
  if (visited.has(id)) return undefined;
  visited.add(id);
  const n = fn.values.get(id);
  if (!n) return undefined;
  switch (n.kind) {
    case 'Const':
      return n.value.kind === 'bytes' ? n.value.value.byteLength : undefined;
    case 'Binary':
      if (!n.numeric && n.op === BinaryOperator.PLUS) {
        const l = maxByteLen(fn, n.left, exactBounds, visited);
        const r = maxByteLen(fn, n.right, exactBounds, visited);
        return l !== undefined && r !== undefined ? l + r : undefined;
      }
      return undefined;
    case 'Unary':
      if (n.op === UnaryOperator.REVERSE || n.op === UnaryOperator.INVERT) {
        return maxByteLen(fn, n.operand, exactBounds, visited);
      }
      return undefined;
    case 'BuiltinCall':
      if (n.fn === GlobalFunction.SHA256 || n.fn === GlobalFunction.HASH256) return 32;
      if (n.fn === GlobalFunction.RIPEMD160 || n.fn === GlobalFunction.SHA1 || n.fn === GlobalFunction.HASH160) return 20;
      if (n.fn === GlobalFunction.TO_PADDED_BYTES && n.args.length === 2) {
        const lc = getConst(fn, n.args[1]);
        if (lc?.kind === 'int' && lc.value >= 0n && lc.value <= BigInt(MAX_STACK_ITEM_SIZE)) return Number(lc.value);
      }
      return undefined;
    case 'Introspect':
      return n.op === UnaryOperator.INPUT_OUTPOINT_HASH ? 32 : undefined;
    case 'SplitPart': {
      const sn = fn.values.get(n.split);
      if (sn?.kind !== 'Split') return undefined;
      if (n.part === 0) {
        const ic = getConst(fn, sn.index);
        if (ic?.kind === 'int' && ic.value >= 0n && ic.value <= BigInt(MAX_STACK_ITEM_SIZE)) return Number(ic.value);
      }
      return maxByteLen(fn, sn.input, exactBounds, visited);
    }
    default:
      return undefined;
  }
}

/**
 * Returns true if evaluating `id` cannot trap, assuming every ValueId in `alreadyEvaluated`
 * has already been evaluated without trapping and `exactBounds` holds.
 */
function isTotalGivenContext(
  fn: IRFunction,
  id: ValueId,
  alreadyEvaluated: Set<ValueId>,
  exactBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): boolean {
  if (alreadyEvaluated.has(id)) return true;
  if (visited.has(id)) return true;
  visited.add(id);

  const n = fn.values.get(id);
  if (!n) return false;
  if (n.kind === 'Cast' && n.proofObligation) return false;

  // Every Bitcoin Cash transaction has at least one input and one output (index 0 never traps).
  if (n.kind === 'Introspect' && n.index !== undefined) {
    const idxC = getConst(fn, n.index);
    if (idxC?.kind === 'int' && idxC.value === 0n) {
      return true;
    }
    return false;
  }

  if (
    n.kind === 'LockingBytecode' &&
    n.arg !== undefined &&
    (n.className === Class.LOCKING_BYTECODE_P2PKH ||
      n.className === Class.LOCKING_BYTECODE_P2SH20 ||
      n.className === Class.LOCKING_BYTECODE_P2SH32)
  ) {
    const argMax = maxByteLen(fn, n.arg, exactBounds);
    const overhead = n.className === Class.LOCKING_BYTECODE_P2PKH ? 5 : 3;
    if (argMax === undefined || argMax + overhead > MAX_STACK_ITEM_SIZE) return false;
    return isTotalGivenContext(fn, n.arg, alreadyEvaluated, exactBounds, visited);
  }

  if (n.kind === 'Binary' && !n.numeric && n.op === BinaryOperator.PLUS) {
    const lMax = maxByteLen(fn, n.left, exactBounds);
    const rMax = maxByteLen(fn, n.right, exactBounds);
    if (lMax === undefined || rMax === undefined || lMax + rMax > MAX_STACK_ITEM_SIZE) return false;
    return (
      isTotalGivenContext(fn, n.left, alreadyEvaluated, exactBounds, visited) &&
      isTotalGivenContext(fn, n.right, alreadyEvaluated, exactBounds, visited)
    );
  }

  if (n.kind === 'Cast' && !n.isUnsafe && n.from instanceof BytesType && n.to === PrimitiveType.INT) {
    const opMax = maxByteLen(fn, n.operand, exactBounds);
    if (opMax === undefined || opMax > MAX_STACK_ITEM_SIZE) return false;
    return isTotalGivenContext(fn, n.operand, alreadyEvaluated, exactBounds, visited);
  }

  if (!isLocallyTotal(fn.values, n)) return false;
  for (const op of getNodeOperands(n)) {
    if (!isTotalGivenContext(fn, op, alreadyEvaluated, exactBounds, visited)) return false;
  }
  return true;
}

function shallowElseCost(fn: IRFunction, id: ValueId, nonElseUses: Set<ValueId>, visited = new Set<ValueId>()): number {
  if (visited.has(id) || nonElseUses.has(id)) return 0;
  visited.add(id);
  const n = fn.values.get(id);
  if (!n || n.kind === 'Param' || n.kind === 'Phi') return 0;
  if (n.kind === 'LockingBytecode') return 7;
  if (n.kind === 'UserCall' || n.kind === 'MultiSig') return 5;
  let selfCost = 1;
  if (n.kind === 'Const') selfCost = 1;
  else if (n.kind === 'SplitPart' || n.kind === 'CallPart') selfCost = 0;
  let sum = selfCost;
  for (const op of getNodeOperands(n)) {
    sum += shallowElseCost(fn, op, nonElseUses, visited);
  }
  return sum;
}

function stmtUsesInLoopOrBranchHoist(
  fn: IRFunction,
  stmts: IRStatement[],
  startIdx: number,
  valId: ValueId,
  suffixAll: Set<ValueId>[],
): boolean {
  for (let j = startIdx; j < stmts.length; j += 1) {
    const s = stmts[j];
    if (s.kind === 'Loop' && !s.hoisted.includes(valId)) {
      const loopIds = new Set<ValueId>();
      collectBlockAllIds(fn, s.body, loopIds);
      collectExprIds(fn, s.condition, loopIds);
      for (const p of s.phis) collectExprIds(fn, p.nextVal, loopIds);
      if (loopIds.has(valId)) return true;
    } else if (s.kind === 'Branch') {
      const tIds = new Set<ValueId>();
      collectBlockAllIds(fn, s.thenBlock, tIds);
      for (const p of s.phis) collectExprIds(fn, p.thenVal, tIds);
      if (s.elseBlock) {
        const eIds = new Set<ValueId>();
        collectBlockAllIds(fn, s.elseBlock, eIds);
        for (const p of s.phis) collectExprIds(fn, p.elseVal, eIds);
        if (tIds.has(valId) && eIds.has(valId)) return true;
      }
      // If `valId` is used inside a branch arm AND again after the branch, KeepAlive hoists it once before OP_IF.
      if (tIds.has(valId) && suffixAll[j + 1].has(valId)) return true;
    }
  }
  return false;
}

/**
 * Lazy Branch Sinking & Enhanced KeepAlive Cleanup:
 * 1. Strips provably redundant `KeepAlive` statements:
 *    - index-0 introspections (`tx.inputs[0].*`, `tx.outputs[0].*`) which cannot trap
 *    - values unconditionally evaluated by a following guaranteed-to-enter loop (e.g. `i = 0; while (i < 8)`)
 *    - values conditionally total on the `then` path of an immediately following `Branch` and
 *      unconditionally evaluated on its `else` path (e.g. `LockingBytecodeP2PKH(h)` before `if (h.length == 32)`)
 * 2. Converts profitable one-sided `Branch` statements (`elseBlock === undefined`) whose `phi.elseVal`
 *    is an exclusively else-used total expression or constant into explicit two-sided branches so
 *    `ScheduleStack` sinks `phi.elseVal` lazily into `OP_ELSE` instead of materializing it before `OP_IF`.
 */
export function runLazyBranchSinking(fn: IRFunction): void {
  const checkedParamBounds = new Map<ValueId, number>();
  for (const s of fn.body.statements) {
    if (s.kind === 'ParamSizeCheck') {
      checkedParamBounds.set(s.param, s.bound);
    }
  }

  const liveNonKeepAlive = computeLiveNonKeepAliveIds(fn);

  const processBlock = (block: IRBlock, outerEvaluated: Set<ValueId>, outerRefsAfter: Set<ValueId>): void => {
    const stmts = block.statements;
    const n = stmts.length;

    // Precompute suffix references (all ids used in stmts[i+1..n-1] + outerRefsAfter)
    const suffixAll: Set<ValueId>[] = new Array(n + 1);
    suffixAll[n] = new Set(outerRefsAfter);
    for (let i = n - 1; i >= 0; i -= 1) {
      const s = new Set(suffixAll[i + 1]);
      collectBlockAllIds(fn, { statements: [stmts[i]] }, s);
      suffixAll[i] = s;
    }

    // Precompute suffix unconditionally evaluated ids (from stmts[i+1..n-1])
    const suffixUncond: Set<ValueId>[] = new Array(n + 1);
    suffixUncond[n] = new Set();
    for (let i = n - 1; i >= 0; i -= 1) {
      const s = new Set(suffixUncond[i + 1]);
      collectBlockUncondEvaluated(fn, { statements: [stmts[i]] }, s, liveNonKeepAlive);
      suffixUncond[i] = s;
    }

    const prefixEval = new Set<ValueId>(outerEvaluated);
    const prefixAll = new Set<ValueId>();
    const kept: IRStatement[] = [];

    for (let i = 0; i < n; i += 1) {
      const stmt = stmts[i];

      if (stmt.kind === 'KeepAlive') {
        const nextStmt = i + 1 < n ? stmts[i + 1] : undefined;

        // Avoid stripping a KeepAlive that acts as a hoist for a subsequent Loop or Branch
        const actsAsHoist = stmtUsesInLoopOrBranchHoist(fn, stmts, i + 1, stmt.value, suffixAll);

        // Case 1: Already total given index-0 / prefix-evaluated context (when not acting as a hoist)
        if (!actsAsHoist && isTotalGivenContext(fn, stmt.value, prefixEval, checkedParamBounds)) {
          continue;
        }
        // Case 2: Unconditionally evaluated later in the same block (when not acting as a hoist)
        if (!actsAsHoist && suffixUncond[i + 1].has(stmt.value)) {
          continue;
        }
        // Case 3: Immediately precedes a Branch where `stmt.value` is total on `then` and
        // unconditionally evaluated in `else` (so sinking it into `else` is 100% trap-equivalent).
        if (!actsAsHoist && nextStmt?.kind === 'Branch') {
          const condEval = new Set<ValueId>(prefixEval);
          collectExprIds(fn, nextStmt.condition, condEval);
          const thenBounds = new Map<ValueId, number>(checkedParamBounds);
          extractExactLengthBoundsFromCond(fn, nextStmt.condition, thenBounds);

          const elseUncond = new Set<ValueId>();
          if (nextStmt.elseBlock) {
            collectBlockUncondEvaluated(fn, nextStmt.elseBlock, elseUncond, liveNonKeepAlive);
          }
          for (const p of nextStmt.phis) {
            if (liveNonKeepAlive.has(p.id) && suffixAll[i + 2].has(p.id)) {
              collectExprIds(fn, p.elseVal, elseUncond);
            }
          }

          if (elseUncond.has(stmt.value) && isTotalGivenContext(fn, stmt.value, condEval, thenBounds)) {
            continue;
          }
        }

        kept.push(stmt);
        collectExprIds(fn, stmt.value, prefixEval);
        collectExprIds(fn, stmt.value, prefixAll);
        continue;
      }

      if (stmt.kind === 'Branch') {
        const afterBranch = suffixAll[i + 1];
        const condEval = new Set<ValueId>(prefixEval);
        collectExprIds(fn, stmt.condition, condEval);

        // Recurse into child blocks first
        const thenOuterAfter = new Set<ValueId>(afterBranch);
        for (const p of stmt.phis) if (afterBranch.has(p.id)) collectExprIds(fn, p.thenVal, thenOuterAfter);
        processBlock(stmt.thenBlock, condEval, thenOuterAfter);

        if (stmt.elseBlock) {
          const elseOuterAfter = new Set<ValueId>(afterBranch);
          for (const p of stmt.phis) if (afterBranch.has(p.id)) collectExprIds(fn, p.elseVal, elseOuterAfter);
          processBlock(stmt.elseBlock, condEval, elseOuterAfter);
        } else if (stmt.phis.length === 1) {
          // Lazy one-sided branch sinking: convert to explicit empty `elseBlock` when `phi.elseVal`
          // is an exclusively else-used value that is provably total on the `then` path!
          const phi = stmt.phis[0];
          const elseNode = fn.values.get(phi.elseVal);
          if (
            elseNode &&
            elseNode.kind !== 'Param' &&
            elseNode.kind !== 'Phi' &&
            elseNode.kind !== 'Const' &&
            phi.elseVal !== phi.thenVal &&
            afterBranch.has(phi.id)
          ) {
            const nonElseUses = new Set<ValueId>(prefixAll);
            collectExprIds(fn, stmt.condition, nonElseUses);
            collectBlockAllIds(fn, stmt.thenBlock, nonElseUses);
            collectExprIds(fn, phi.thenVal, nonElseUses);
            for (const id of afterBranch) nonElseUses.add(id);

            if (!nonElseUses.has(phi.elseVal) && shallowElseCost(fn, phi.elseVal, nonElseUses) >= 4) {
              const thenBounds = new Map<ValueId, number>(checkedParamBounds);
              extractExactLengthBoundsFromCond(fn, stmt.condition, thenBounds);
              if (isTotalGivenContext(fn, phi.elseVal, condEval, thenBounds)) {
                stmt.elseBlock = { statements: [] };
              }
            }
          }
        }

        kept.push(stmt);
        collectBlockUncondEvaluated(fn, { statements: [stmt] }, prefixEval, liveNonKeepAlive);
        collectBlockAllIds(fn, { statements: [stmt] }, prefixAll);
        continue;
      }

      if (stmt.kind === 'Loop') {
        const loopCondEval = new Set<ValueId>(prefixEval);
        for (const h of stmt.hoisted) collectExprIds(fn, h, loopCondEval);
        for (const p of stmt.phis) collectExprIds(fn, p.initVal, loopCondEval);
        collectExprIds(fn, stmt.condition, loopCondEval);

        const bodyAfter = new Set<ValueId>(suffixAll[i + 1]);
        collectExprIds(fn, stmt.condition, bodyAfter);
        for (const p of stmt.phis) collectExprIds(fn, p.nextVal, bodyAfter);
        processBlock(stmt.body, loopCondEval, bodyAfter);

        kept.push(stmt);
        collectBlockUncondEvaluated(fn, { statements: [stmt] }, prefixEval, liveNonKeepAlive);
        collectBlockAllIds(fn, { statements: [stmt] }, prefixAll);
        continue;
      }

      kept.push(stmt);
      collectBlockUncondEvaluated(fn, { statements: [stmt] }, prefixEval, liveNonKeepAlive);
      collectBlockAllIds(fn, { statements: [stmt] }, prefixAll);
    }

    block.statements = kept;
  };

  processBlock(fn.body, new Set(), new Set());
}
