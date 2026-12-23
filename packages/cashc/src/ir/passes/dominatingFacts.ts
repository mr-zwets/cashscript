import { PrimitiveType } from '@cashscript/utils';
import { GlobalFunction } from '../../ast/Globals.js';
import { BinaryOperator, NullaryOperator, UnaryOperator } from '../../ast/Operator.js';
import {
  constByteSize,
  ConstValue,
  estimateReemitCost,
  getNodeOperands,
  IRBlock,
  IRFunction,
  IRNode,
  IRStatement,
  isLocallyTotal,
  producesBool01,
  producesValidVmNumber,
  replaceNodeOperands,
  ValueId,
} from '../CashIR.js';

interface FactState {
  /** Maps a value to a provably byte-identical small constant ValueId. */
  constEq: Map<ValueId, ValueId>;
  /** Maps a value to a provably byte-identical cheaper/already-live ValueId. */
  varEq: Map<ValueId, ValueId>;
  /** Predicates guaranteed to evaluate to truthy (1) at the current program point. */
  knownTrue: Set<ValueId>;
  /** Predicates guaranteed to evaluate to falsy (0) at the current program point. */
  knownFalse: Set<ValueId>;
  /** Values proven >= 0 (and valid VM numbers). */
  nonNeg: Set<ValueId>;
  /** Values proven <= 0 (and valid VM numbers). */
  nonPos: Set<ValueId>;
  /** Directed pairs `${a}:${b}` proven to satisfy `a >= b` (both valid VM numbers). */
  gePairs: Set<string>;
  /** Values proven already unconditionally evaluated in a dominating statement. */
  evaluated: Set<ValueId>;
}

function cloneFactState(state: FactState): FactState {
  return {
    constEq: new Map(state.constEq),
    varEq: new Map(state.varEq),
    knownTrue: new Set(state.knownTrue),
    knownFalse: new Set(state.knownFalse),
    nonNeg: new Set(state.nonNeg),
    nonPos: new Set(state.nonPos),
    gePairs: new Set(state.gePairs),
    evaluated: new Set(state.evaluated),
  };
}

function factStateSize(state: FactState): number {
  return (
    state.constEq.size +
    state.varEq.size +
    state.knownTrue.size +
    state.knownFalse.size +
    state.nonNeg.size +
    state.nonPos.size +
    state.gePairs.size +
    state.evaluated.size
  );
}

function recordEvaluatedExpr(fn: IRFunction, id: ValueId, out: Set<ValueId>): void {
  if (out.has(id)) return;
  out.add(id);
  const node = fn.values.get(id);
  if (!node) return;
  for (const op of getNodeOperands(node)) {
    recordEvaluatedExpr(fn, op, out);
  }
}

/**
 * Returns true if dropping `id` cannot eliminate a runtime trap: either `id` is deeply total,
 * or every non-total subexpression inside `id` was already unconditionally evaluated in a
 * dominating statement.
 */
function isSafeToDrop(fn: IRFunction, id: ValueId, state: FactState, visited = new Set<ValueId>()): boolean {
  if (state.evaluated.has(id)) return true;
  if (visited.has(id)) return true;
  visited.add(id);
  const node = fn.values.get(id);
  if (!node) return false;
  if (!isLocallyTotal(fn.values, node)) return false;
  for (const op of getNodeOperands(node)) {
    if (!isSafeToDrop(fn, op, state, visited)) return false;
  }
  return true;
}

function getConst(fn: IRFunction, id: ValueId): ConstValue | undefined {
  const node = fn.values.get(id);
  return node?.kind === 'Const' ? node.value : undefined;
}

function isValidNum(fn: IRFunction, id: ValueId): boolean {
  const node = fn.values.get(id);
  return node !== undefined && producesValidVmNumber(node);
}

function isNonNegative(fn: IRFunction, id: ValueId, state: FactState): boolean {
  if (state.nonNeg.has(id)) return true;
  const node = fn.values.get(id);
  if (!node) return false;
  if (node.kind === 'Const' && node.value.kind === 'int') return node.value.value >= 0n;
  if (node.kind === 'Unary' && node.op === UnaryOperator.SIZE) return true;
  if (node.kind === 'BuiltinCall' && node.fn === GlobalFunction.ABS) return true;
  return false;
}

function isNonPositive(fn: IRFunction, id: ValueId, state: FactState): boolean {
  if (state.nonPos.has(id)) return true;
  const node = fn.values.get(id);
  if (!node) return false;
  if (node.kind === 'Const' && node.value.kind === 'int') return node.value.value <= 0n;
  return false;
}

function isPairGe(fn: IRFunction, a: ValueId, b: ValueId, state: FactState): boolean {
  if (a === b) return true;
  if (state.gePairs.has(`${a}:${b}`)) return true;
  if (isNonNegative(fn, a, state) && isNonPositive(fn, b, state)) return true;
  const ac = getConst(fn, a);
  const bc = getConst(fn, b);
  if (ac?.kind === 'int' && bc?.kind === 'int') return ac.value >= bc.value;
  return false;
}

function createConstBool(fn: IRFunction, value: boolean, location?: IRNode['location']): ValueId {
  const id = fn.nextValueId;
  fn.nextValueId += 1;
  fn.values.set(id, {
    id,
    kind: 'Const',
    type: PrimitiveType.BOOL,
    value: { kind: 'bool', value },
    location,
  });
  return id;
}

function isSmallConst(fn: IRFunction, id: ValueId): boolean {
  const c = getConst(fn, id);
  return c !== undefined && constByteSize(c) <= 2;
}

function isActiveInputIndex(fn: IRFunction, id: ValueId): boolean {
  const node = fn.values.get(id);
  return node?.kind === 'Introspect' && node.op === NullaryOperator.INPUT_INDEX;
}

function isCheapConstIndexIntrospect(fn: IRFunction, id: ValueId): boolean {
  const n = fn.values.get(id);
  if (!n || n.kind !== 'Introspect' || n.index === undefined) return false;
  if (estimateReemitCost(id, fn.values) !== 2) return false;
  const idx = fn.values.get(n.index);
  return idx?.kind === 'Const';
}

function countPostUsesInStmts(fn: IRFunction, stmts: IRStatement[], target: ValueId): { count: number; inLoop: boolean } {
  let count = 0;
  let inLoop = false;
  const walkExpr = (id: ValueId, insideLoop: boolean, seen: Set<ValueId>): void => {
    if (id === target) {
      count += 1;
      if (insideLoop) inLoop = true;
      return;
    }
    if (seen.has(id)) return;
    seen.add(id);
    const n = fn.values.get(id);
    if (!n) return;
    for (const op of getNodeOperands(n)) walkExpr(op, insideLoop, seen);
  };
  const walkStmts = (list: IRStatement[], insideLoop: boolean): void => {
    for (const s of list) {
      const seen = new Set<ValueId>();
      switch (s.kind) {
        case 'Require':
          walkExpr(s.condition, insideLoop, seen);
          break;
        case 'TimeCheck':
          walkExpr(s.value, insideLoop, seen);
          break;
        case 'ParamSizeCheck':
          walkExpr(s.param, insideLoop, seen);
          break;
        case 'KeepAlive':
          break;
        case 'Log':
          for (const a of s.args) if (a.kind === 'value') walkExpr(a.value, insideLoop, seen);
          break;
        case 'UserCallStmt':
          for (const a of s.args) walkExpr(a, insideLoop, seen);
          break;
        case 'Return':
          for (const v of s.values) walkExpr(v, insideLoop, seen);
          break;
        case 'Branch':
          walkExpr(s.condition, insideLoop, seen);
          walkStmts(s.thenBlock.statements, insideLoop);
          if (s.elseBlock) walkStmts(s.elseBlock.statements, insideLoop);
          for (const p of s.phis) {
            walkExpr(p.thenVal, insideLoop, new Set());
            walkExpr(p.elseVal, insideLoop, new Set());
          }
          break;
        case 'Loop':
          for (const h of s.hoisted) walkExpr(h, insideLoop, seen);
          for (const p of s.phis) walkExpr(p.initVal, insideLoop, seen);
          walkExpr(s.condition, true, new Set());
          walkStmts(s.body.statements, true);
          for (const p of s.phis) walkExpr(p.nextVal, true, new Set());
          break;
      }
    }
  };
  walkStmts(stmts, false);
  return { count, inLoop };
}

function recordExactVarEquality(
  fn: IRFunction,
  left: ValueId,
  right: ValueId,
  numeric: boolean,
  remainingStmts: IRStatement[],
  state: FactState,
): void {
  const ln = fn.values.get(left);
  const rn = fn.values.get(right);
  if (!ln || !rn || ln.kind === 'Const' || rn.kind === 'Const') return;
  const byteExact = !numeric || (producesValidVmNumber(ln) && producesValidVmNumber(rn));
  if (!byteExact) return;

  const tryPair = (expensiveId: ValueId, cheapId: ValueId): boolean => {
    const expN = fn.values.get(expensiveId);
    const chN = fn.values.get(cheapId);
    if (!expN || !chN) return false;
    if (expN.kind === 'Param' || expN.kind === 'Phi') return false;

    const expPost = countPostUsesInStmts(fn, remainingStmts, expensiveId);
    if (expPost.count === 0) return false;

    // Rule 5a: Replace non-nullary Introspect/expr with an already-live Param
    if (chN.kind === 'Param' && estimateReemitCost(expensiveId, fn.values) >= 2) {
      const chPost = countPostUsesInStmts(fn, remainingStmts, cheapId);
      if (chPost.count > 0) {
        state.varEq.set(expensiveId, cheapId);
        return true;
      }
    }

    // Rule 5c: Replace a cheap 2-byte constant-indexed Introspect with an equivalent
    // already-materialized expression (cost >= 3) that is ALREADY used later after this Require,
    // avoiding re-emitting the Introspect opcode (saves both bytes and runtime op-cost).
    if (
      isCheapConstIndexIntrospect(fn, expensiveId) &&
      estimateReemitCost(cheapId, fn.values) >= 3 &&
      chN.kind !== 'Const'
    ) {
      const chPost = countPostUsesInStmts(fn, remainingStmts, cheapId);
      if (chPost.count > 0) {
        state.varEq.set(expensiveId, cheapId);
        return true;
      }
    }
    return false;
  };

  if (!tryPair(left, right)) {
    tryPair(right, left);
  }
}

function isSingleByteConst(fn: IRFunction, id: ValueId): boolean {
  const c = getConst(fn, id);
  return c !== undefined && constByteSize(c) <= 1;
}

function recordExactEquality(fn: IRFunction, left: ValueId, right: ValueId, numeric: boolean, state: FactState): void {
  const ln = fn.values.get(left);
  const rn = fn.values.get(right);
  if (!ln || !rn) return;

  // Byte equality (`OP_EQUAL`) is always exact; numeric equality (`OP_NUMEQUAL`) is byte-exact
  // when both operands are guaranteed minimally-encoded VM numbers (unique representation; no -0).
  const byteExact = !numeric || (producesValidVmNumber(ln) && producesValidVmNumber(rn));
  if (byteExact) {
    if (isSmallConst(fn, right) && ln.kind !== 'Const' && (!isActiveInputIndex(fn, left) || isSingleByteConst(fn, right))) {
      state.constEq.set(left, right);
    } else if (
      isSmallConst(fn, left) &&
      rn.kind !== 'Const' &&
      (!isActiveInputIndex(fn, right) || isSingleByteConst(fn, left))
    ) {
      state.constEq.set(right, left);
    }
  }

  if (numeric && producesValidVmNumber(ln) && producesValidVmNumber(rn)) {
    state.gePairs.add(`${left}:${right}`);
    state.gePairs.add(`${right}:${left}`);
    const lc = getConst(fn, left);
    const rc = getConst(fn, right);
    if (rc?.kind === 'int') {
      if (rc.value >= 0n) state.nonNeg.add(left);
      if (rc.value <= 0n) state.nonPos.add(left);
    }
    if (lc?.kind === 'int') {
      if (lc.value >= 0n) state.nonNeg.add(right);
      if (lc.value <= 0n) state.nonPos.add(right);
    }
  }
}

function recordTrue(fn: IRFunction, condId: ValueId, state: FactState): void {
  const node = fn.values.get(condId);
  if (!node) return;
  if (producesBool01(node)) {
    state.knownTrue.add(condId);
  }
  if (node.kind === 'Unary' && node.op === UnaryOperator.NOT) {
    recordFalse(fn, node.operand, state);
    return;
  }
  if (node.kind === 'Binary') {
    if (node.numeric && node.op === BinaryOperator.AND) {
      recordTrue(fn, node.left, state);
      recordTrue(fn, node.right, state);
      return;
    }
    if (node.op === BinaryOperator.EQ) {
      recordExactEquality(fn, node.left, node.right, node.numeric, state);
      return;
    }
    if (node.numeric && isValidNum(fn, node.left) && isValidNum(fn, node.right)) {
      switch (node.op) {
        case BinaryOperator.GE:
        case BinaryOperator.GT:
          state.gePairs.add(`${node.left}:${node.right}`);
          if (isNonNegative(fn, node.right, state)) state.nonNeg.add(node.left);
          if (isNonPositive(fn, node.left, state)) state.nonPos.add(node.right);
          break;
        case BinaryOperator.LE:
        case BinaryOperator.LT:
          state.gePairs.add(`${node.right}:${node.left}`);
          if (isNonNegative(fn, node.left, state)) state.nonNeg.add(node.right);
          if (isNonPositive(fn, node.right, state)) state.nonPos.add(node.left);
          break;
      }
    }
  }
}

function recordFalse(fn: IRFunction, condId: ValueId, state: FactState): void {
  const node = fn.values.get(condId);
  if (!node) return;
  if (producesBool01(node)) {
    state.knownFalse.add(condId);
  }
  if (node.kind === 'Unary' && node.op === UnaryOperator.NOT) {
    recordTrue(fn, node.operand, state);
    return;
  }
  if (node.kind === 'Binary') {
    if (node.numeric && node.op === BinaryOperator.OR) {
      recordFalse(fn, node.left, state);
      recordFalse(fn, node.right, state);
      return;
    }
    if (node.op === BinaryOperator.NE) {
      recordExactEquality(fn, node.left, node.right, node.numeric, state);
      return;
    }
    if (node.numeric && isValidNum(fn, node.left) && isValidNum(fn, node.right)) {
      switch (node.op) {
        case BinaryOperator.LT:
        case BinaryOperator.LE:
          // !(left < right) => left >= right; !(left <= right) => left > right => left >= right
          state.gePairs.add(`${node.left}:${node.right}`);
          if (isNonNegative(fn, node.right, state)) state.nonNeg.add(node.left);
          if (isNonPositive(fn, node.left, state)) state.nonPos.add(node.right);
          break;
        case BinaryOperator.GT:
        case BinaryOperator.GE:
          state.gePairs.add(`${node.right}:${node.left}`);
          if (isNonNegative(fn, node.left, state)) state.nonNeg.add(node.right);
          if (isNonPositive(fn, node.right, state)) state.nonPos.add(node.left);
          break;
      }
    }
  }
}

/**
 * Propagates dominating exact equalities, boolean predicates, and numeric ordering facts
 * down the structured IR CFG:
 * - Substitutes values proven byte-identical to a small constant (<= 2 bytes)
 * - Folds dominated boolean predicates (including folding branches with known conditions)
 * - Simplifies dominated `abs(x)`, `min(a, b)`, `max(a, b)` when ordering is proven
 */
export function propagateDominatingFacts(fn: IRFunction): void {
  const phiRemap = new Map<ValueId, ValueId>();

  // Compute real (non-KeepAlive) DAG use counts and flat statement spans to guard against
  // span-inflation when merging `tx.inputs[this.activeInputIndex].*` with a distant `tx.inputs[K].*`.
  const realUses = new Map<ValueId, number>();
  const globalVisitedExprs = new Set<ValueId>();
  const stmtSpan = new Map<ValueId, { first: number; last: number }>();
  let flatIdx = 0;
  const countRealExpr = (id: ValueId): void => {
    realUses.set(id, (realUses.get(id) ?? 0) + 1);
    if (globalVisitedExprs.has(id)) return;
    globalVisitedExprs.add(id);
    const n = fn.values.get(id);
    if (!n) return;
    for (const op of getNodeOperands(n)) countRealExpr(op);
  };
  const markExprSpan = (id: ValueId, idx: number, seen: Set<ValueId>): void => {
    countRealExpr(id);
    const markSpanWalk = (cur: ValueId): void => {
      if (seen.has(cur)) return;
      seen.add(cur);
      const prev = stmtSpan.get(cur);
      if (!prev) stmtSpan.set(cur, { first: idx, last: idx });
      else prev.last = idx;
      const n = fn.values.get(cur);
      if (!n) return;
      for (const op of getNodeOperands(n)) markSpanWalk(op);
    };
    markSpanWalk(id);
  };
  const scanBlockSpans = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      const idx = flatIdx++;
      const seen = new Set<ValueId>();
      switch (stmt.kind) {
        case 'Require':
          markExprSpan(stmt.condition, idx, seen);
          break;
        case 'TimeCheck':
          markExprSpan(stmt.value, idx, seen);
          break;
        case 'ParamSizeCheck':
          markExprSpan(stmt.param, idx, seen);
          break;
        case 'KeepAlive':
          // Skip KeepAlive when counting real uses / spans (dead KeepAlives are stripped in DCE)
          break;
        case 'Log':
          for (const a of stmt.args) if (a.kind === 'value') markExprSpan(a.value, idx, seen);
          break;
        case 'UserCallStmt':
          for (const a of stmt.args) markExprSpan(a, idx, seen);
          break;
        case 'Return':
          for (const v of stmt.values) markExprSpan(v, idx, seen);
          break;
        case 'Branch':
          markExprSpan(stmt.condition, idx, seen);
          scanBlockSpans(stmt.thenBlock);
          if (stmt.elseBlock) scanBlockSpans(stmt.elseBlock);
          for (const p of stmt.phis) {
            markExprSpan(p.thenVal, flatIdx, new Set());
            markExprSpan(p.elseVal, flatIdx, new Set());
          }
          break;
        case 'Loop':
          for (const h of stmt.hoisted) markExprSpan(h, idx, seen);
          for (const p of stmt.phis) markExprSpan(p.initVal, idx, seen);
          markExprSpan(stmt.condition, idx, seen);
          scanBlockSpans(stmt.body);
          for (const p of stmt.phis) markExprSpan(p.nextVal, flatIdx, new Set());
          break;
      }
    }
  };
  scanBlockSpans(fn.body);

  // Map `${op}:${constVal}` -> span + total real uses of existing constant-indexed Introspect nodes
  const constIntrospectInfo = new Map<string, { first: number; last: number; uses: number }>();
  for (const [id, n] of fn.values) {
    if (n.kind === 'Introspect' && n.index !== undefined) {
      const c = getConst(fn, n.index);
      const sp = stmtSpan.get(id);
      if (c?.kind === 'int' && sp) {
        const key = `${n.op}:${c.value}`;
        const u = realUses.get(id) ?? 0;
        const prev = constIntrospectInfo.get(key);
        if (!prev) constIntrospectInfo.set(key, { first: sp.first, last: sp.last, uses: u });
        else {
          prev.first = Math.min(prev.first, sp.first);
          prev.last = Math.max(prev.last, sp.last);
          prev.uses += u;
        }
      }
    }
  }

  const resolvePhi = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (phiRemap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = phiRemap.get(cur)!;
    }
    return cur;
  };

  const rewriteExpr = (rootId: ValueId, state: FactState, memo: Map<ValueId, ValueId>): ValueId => {
    const resolved = resolvePhi(rootId);
    const cached = memo.get(resolved);
    if (cached !== undefined) return cached;

    // 1. Exact constant / variable equality substitution
    const constTarget = state.constEq.get(resolved);
    if (constTarget !== undefined) {
      memo.set(resolved, constTarget);
      return constTarget;
    }
    const varTarget = state.varEq.get(resolved);
    if (varTarget !== undefined) {
      memo.set(resolved, varTarget);
      return varTarget;
    }

    const node = fn.values.get(resolved);
    if (!node) return resolved;

    // 2. Dominated boolean predicate folding (strictly for 0/1 boolean producers)
    if (producesBool01(node)) {
      if (state.knownTrue.has(resolved)) {
        const cid = createConstBool(fn, true, node.location);
        memo.set(resolved, cid);
        return cid;
      }
      if (state.knownFalse.has(resolved)) {
        const cid = createConstBool(fn, false, node.location);
        memo.set(resolved, cid);
        return cid;
      }
    }

    // 3. Dominated abs / min / max simplification (only when operands are valid VM numbers)
    if (node.kind === 'BuiltinCall') {
      if (node.fn === GlobalFunction.ABS && node.args.length === 1) {
        const arg = resolvePhi(node.args[0]);
        if (isValidNum(fn, arg) && isNonNegative(fn, arg, state)) {
          const rwArg = rewriteExpr(arg, state, memo);
          memo.set(resolved, rwArg);
          return rwArg;
        }
      } else if (node.fn === GlobalFunction.MAX && node.args.length === 2) {
        const a = resolvePhi(node.args[0]);
        const b = resolvePhi(node.args[1]);
        if (isValidNum(fn, a) && isValidNum(fn, b)) {
          if (isPairGe(fn, a, b, state) && isSafeToDrop(fn, b, state)) {
            const rwA = rewriteExpr(a, state, memo);
            memo.set(resolved, rwA);
            return rwA;
          }
          if (isPairGe(fn, b, a, state) && isSafeToDrop(fn, a, state)) {
            const rwB = rewriteExpr(b, state, memo);
            memo.set(resolved, rwB);
            return rwB;
          }
        }
      } else if (node.fn === GlobalFunction.MIN && node.args.length === 2) {
        const a = resolvePhi(node.args[0]);
        const b = resolvePhi(node.args[1]);
        if (isValidNum(fn, a) && isValidNum(fn, b)) {
          if (isPairGe(fn, b, a, state) && isSafeToDrop(fn, b, state)) {
            const rwA = rewriteExpr(a, state, memo);
            memo.set(resolved, rwA);
            return rwA;
          }
          if (isPairGe(fn, a, b, state) && isSafeToDrop(fn, a, state)) {
            const rwB = rewriteExpr(b, state, memo);
            memo.set(resolved, rwB);
            return rwB;
          }
        }
      }
    }

    const ops = getNodeOperands(node);
    if (ops.length === 0) {
      memo.set(resolved, resolved);
      return resolved;
    }

    // Avoid span-inflation when CSE merges `tx.inputs[this.activeInputIndex].*` with a distant
    // `tx.inputs[K].*`: `computeMaterializedHints` materializes a 2-byte cheap Introspect once
    // `totalUses >= 3`, so merging an unmaterialized (uses <= 2) Introspect with a distant one
    // would force a long-lived stack slot. Only merge when one side is already >= 3 uses or the
    // combined span is tight (<= 6).
    if (node.kind === 'Introspect' && node.index !== undefined && isActiveInputIndex(fn, resolvePhi(node.index))) {
      const targetConstId = state.constEq.get(resolvePhi(node.index));
      const targetConst = targetConstId !== undefined ? getConst(fn, targetConstId) : undefined;
      if (targetConst?.kind === 'int') {
        const other = constIntrospectInfo.get(`${node.op}:${targetConst.value}`);
        const mySpan = stmtSpan.get(resolved);
        const myUses = realUses.get(resolved) ?? 0;
        if (other && mySpan) {
          const mergedSpan = Math.max(mySpan.last, other.last) - Math.min(mySpan.first, other.first);
          const alreadyMat = myUses >= 3 || other.uses >= 3;
          if (!alreadyMat && mergedSpan > 6) {
            memo.set(resolved, resolved);
            return resolved;
          }
        }
      }
    }

    let changed = false;
    const mappedOps = ops.map((op) => {
      const m = rewriteExpr(op, state, memo);
      if (m !== op) changed = true;
      return m;
    });
    if (!changed) {
      memo.set(resolved, resolved);
      return resolved;
    }

    const newId = fn.nextValueId;
    fn.nextValueId += 1;
    let idx = 0;
    const cloned = replaceNodeOperands(node, () => mappedOps[idx++]);
    fn.values.set(newId, { ...cloned, id: newId });
    memo.set(resolved, newId);
    return newId;
  };

  const processBlock = (block: IRBlock, parentState: FactState): void => {
    const state = cloneFactState(parentState);
    let memo = new Map<ValueId, ValueId>();

    const hasFacts = (): boolean => factStateSize(state) > 0 || phiRemap.size > 0;
    const rw = (id: ValueId): ValueId => (hasFacts() ? rewriteExpr(id, state, memo) : id);

    const newStmts: IRStatement[] = [];
    for (let si = 0; si < block.statements.length; si += 1) {
      const stmt = block.statements[si];
      switch (stmt.kind) {
        case 'Require': {
          // Do not fold a message-bearing require directly into Const(true) if it would hide a
          // distinct user-authored assertion; still rewrite its sub-operands via constEq/etc.
          const origCond = resolvePhi(stmt.condition);
          if (stmt.message && state.knownTrue.has(origCond)) {
            stmt.condition = origCond;
          } else {
            stmt.condition = rw(stmt.condition);
          }
          const prevSize = factStateSize(state);
          recordEvaluatedExpr(fn, stmt.condition, state.evaluated);
          recordTrue(fn, stmt.condition, state);
          const condNode = fn.values.get(stmt.condition);
          if (condNode?.kind === 'Binary' && condNode.op === BinaryOperator.EQ) {
            recordExactVarEquality(
              fn,
              condNode.left,
              condNode.right,
              condNode.numeric,
              block.statements.slice(si + 1),
              state,
            );
          }
          if (factStateSize(state) !== prevSize) memo = new Map();
          newStmts.push(stmt);
          break;
        }
        case 'TimeCheck': {
          stmt.value = rw(stmt.value);
          const prevSize = factStateSize(state);
          recordEvaluatedExpr(fn, stmt.value, state.evaluated);
          if (factStateSize(state) !== prevSize) memo = new Map();
          newStmts.push(stmt);
          break;
        }
        case 'ParamSizeCheck': {
          stmt.param = rw(stmt.param);
          const prevSize = factStateSize(state);
          recordEvaluatedExpr(fn, stmt.param, state.evaluated);
          if (factStateSize(state) !== prevSize) memo = new Map();
          newStmts.push(stmt);
          break;
        }
        case 'KeepAlive':
          stmt.value = rw(stmt.value);
          newStmts.push(stmt);
          break;
        case 'Log': {
          const prevSize = factStateSize(state);
          for (const arg of stmt.args) {
            if (arg.kind === 'value') {
              arg.value = rw(arg.value);
              recordEvaluatedExpr(fn, arg.value, state.evaluated);
            }
          }
          if (factStateSize(state) !== prevSize) memo = new Map();
          newStmts.push(stmt);
          break;
        }
        case 'UserCallStmt': {
          stmt.args = stmt.args.map(rw);
          const prevSize = factStateSize(state);
          for (const a of stmt.args) recordEvaluatedExpr(fn, a, state.evaluated);
          if (factStateSize(state) !== prevSize) memo = new Map();
          newStmts.push(stmt);
          break;
        }
        case 'Return': {
          stmt.values = stmt.values.map(rw);
          const prevSize = factStateSize(state);
          for (const v of stmt.values) recordEvaluatedExpr(fn, v, state.evaluated);
          if (factStateSize(state) !== prevSize) memo = new Map();
          newStmts.push(stmt);
          break;
        }
        case 'Branch': {
          stmt.condition = rw(stmt.condition);
          recordEvaluatedExpr(fn, stmt.condition, state.evaluated);
          const condConst = getConst(fn, stmt.condition);
          if (condConst?.kind === 'bool') {
            // Branch condition folded to a compile-time constant! Inline the taken arm directly.
            const takenBlock = condConst.value ? stmt.thenBlock : stmt.elseBlock;
            if (takenBlock) {
              processBlock(takenBlock, state);
              newStmts.push(...takenBlock.statements);
            }
            for (const phi of stmt.phis) {
              const takenVal = rw(condConst.value ? phi.thenVal : phi.elseVal);
              phiRemap.set(phi.id, takenVal);
              newStmts.push({ kind: 'KeepAlive', value: takenVal, location: stmt.location });
            }
            memo = new Map();
            break;
          }

          const thenState = cloneFactState(state);
          recordTrue(fn, stmt.condition, thenState);
          processBlock(stmt.thenBlock, thenState);
          const thenMemo = new Map<ValueId, ValueId>();
          for (const phi of stmt.phis) {
            if (factStateSize(thenState) > 0 || phiRemap.size > 0) {
              phi.thenVal = rewriteExpr(phi.thenVal, thenState, thenMemo);
            }
          }

          const elseState = cloneFactState(state);
          recordFalse(fn, stmt.condition, elseState);
          if (stmt.elseBlock) {
            processBlock(stmt.elseBlock, elseState);
          }
          const elseMemo = new Map<ValueId, ValueId>();
          for (const phi of stmt.phis) {
            if (!stmt.elseBlock) {
              // Without an else block, this value is evaluated before the branch, so facts of the condition don't hold
              phi.elseVal = rw(phi.elseVal);
            } else if (factStateSize(elseState) > 0 || phiRemap.size > 0) {
              phi.elseVal = rewriteExpr(phi.elseVal, elseState, elseMemo);
            }
          }
          memo = new Map();
          newStmts.push(stmt);
          break;
        }
        case 'Loop': {
          stmt.hoisted = stmt.hoisted.map(rw);
          for (const phi of stmt.phis) {
            phi.initVal = rw(phi.initVal);
          }
          if (stmt.loopKind === 'while') {
            stmt.condition = rw(stmt.condition);
          }
          const prevSize = factStateSize(state);
          for (const h of stmt.hoisted) recordEvaluatedExpr(fn, h, state.evaluated);
          for (const phi of stmt.phis) recordEvaluatedExpr(fn, phi.initVal, state.evaluated);
          if (stmt.loopKind === 'while') {
            recordEvaluatedExpr(fn, stmt.condition, state.evaluated);
          }
          const bodyState = cloneFactState(state);
          if (stmt.loopKind === 'while') {
            recordTrue(fn, stmt.condition, bodyState);
          }
          processBlock(stmt.body, bodyState);
          const bodyMemo = new Map<ValueId, ValueId>();
          for (const phi of stmt.phis) {
            if (factStateSize(bodyState) > 0 || phiRemap.size > 0) {
              phi.nextVal = rewriteExpr(phi.nextVal, bodyState, bodyMemo);
            }
          }
          // The condition of a do..while loop can use values from the loop body, so it is rewritten after the body
          if (stmt.loopKind === 'doWhile') {
            stmt.condition = rewriteExpr(stmt.condition, bodyState, bodyMemo);
          }
          if (factStateSize(state) !== prevSize) memo = new Map();
          newStmts.push(stmt);
          break;
        }
      }
    }
    block.statements = newStmts;
  };

  processBlock(fn.body, {
    constEq: new Map(),
    varEq: new Map(),
    knownTrue: new Set(),
    knownFalse: new Set(),
    nonNeg: new Set(),
    nonPos: new Set(),
    gePairs: new Set(),
    evaluated: new Set(),
  });
}
