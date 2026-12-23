import { BytesType, PrimitiveType } from '@cashscript/utils';
import { GlobalFunction } from '../../ast/Globals.js';
import { BinaryOperator, UnaryOperator } from '../../ast/Operator.js';
import {
  IRBlock,
  IRFunction,
  IRNode,
  IRStatement,
  ValueId,
  computeUseCounts,
  getNodeOperands,
  isLocallyTotal,
  producesValidVmNumber,
} from '../CashIR.js';
import {
  MAX_STACK_ITEM_SIZE,
  collectCheckedParamBounds,
  computeDirectPhiUses,
  getConst,
  isDeeplyTotalWithBounds,
  knownExactByteLength,
  knownMaxByteLength,
} from './helpers.js';
import { removeUnused } from './unusedCode.js';

/**
 * Remove the checks that another statement already does. This is the only place where a check that can fail is removed,
 * and it runs after all transformations, so nothing can remove that other statement afterwards.
 */
export function removeCoveredChecks(fn: IRFunction): void {
  // Shortening one check can make it possible to shorten another one, and every round makes the checks smaller
  let previous = '';
  for (let checks = describeChecks(fn.body); checks !== previous; checks = describeChecks(fn.body)) {
    previous = checks;
    removeChecks(fn, 'shorten');
    removeUnused(fn);
  }

  removeChecks(fn, 'cover');
}

// 'shorten' also reduces a check to the parts that can fail, which can leave phis unused, so phi values don't count as
// evaluated there. 'cover' runs when all phis are known to be used, and can't make a phi unused.
function removeChecks(fn: IRFunction, mode: 'shorten' | 'cover'): void {
  const checkedParamBounds = collectCheckedParamBounds(fn);
  const identity = (id: ValueId): ValueId => id;
  const isTotalInFn = (id: ValueId): boolean => isDeeplyTotalWithBounds(fn, identity, id, checkedParamBounds);

  // Only phis that are used by something other than a check count as evaluated. Otherwise a check could be removed
  // because of a phi that is only used by that same check.
  const usedPhis = mode === 'cover' ? computeDirectPhiUses(fn, false) : new Set<ValueId>();
  const isUsedPhi = (phi: { id: ValueId; exitId?: ValueId }): boolean =>
    usedPhis.has(phi.id) || (phi.exitId !== undefined && usedPhis.has(phi.exitId));

  // 2. Drop redundant Check statements recursively across blocks & nested branches/loops
  const collectExprInto = (id: ValueId, target: Set<ValueId>, validatedNums?: Set<ValueId>): void => {
    if (target.has(id)) return;
    target.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    if (validatedNums) {
      if (producesValidVmNumber(node)) {
        validatedNums.add(id);
      }
      if (node.kind === 'Binary' && node.numeric) {
        validatedNums.add(node.left);
        validatedNums.add(node.right);
      } else if (node.kind === 'Unary' && (node.op === UnaryOperator.NEGATE || node.op === UnaryOperator.NOT)) {
        validatedNums.add(node.operand);
      } else if (
        node.kind === 'BuiltinCall' &&
        (node.fn === GlobalFunction.ABS ||
          node.fn === GlobalFunction.MIN ||
          node.fn === GlobalFunction.MAX ||
          node.fn === GlobalFunction.WITHIN)
      ) {
        for (const a of node.args) validatedNums.add(a);
      } else if (node.kind === 'Split') {
        validatedNums.add(node.index);
      } else if (node.kind === 'Introspect' && node.index !== undefined) {
        validatedNums.add(node.index);
      } else if (
        node.kind === 'Cast' &&
        !node.isUnsafe &&
        node.from === PrimitiveType.INT &&
        node.to === PrimitiveType.BOOL
      ) {
        validatedNums.add(node.operand);
      }
    }
    for (const opId of getNodeOperands(node)) {
      collectExprInto(opId, target, validatedNums);
    }
  };

  const collectStmtUnconditionalUsed = (stmt: IRStatement, target: Set<ValueId>, validatedNums?: Set<ValueId>): void => {
    if (stmt.kind === 'Require') collectExprInto(stmt.condition, target, validatedNums);
    else if (stmt.kind === 'TimeCheck') {
      collectExprInto(stmt.value, target, validatedNums);
      if (validatedNums) validatedNums.add(stmt.value);
    } else if (stmt.kind === 'ParamSizeCheck') collectExprInto(stmt.param, target, validatedNums);
    else if (stmt.kind === 'UserCallStmt') {
      for (const a of stmt.args) collectExprInto(a, target, validatedNums);
    } else if (stmt.kind === 'Return') {
      for (const v of stmt.values) collectExprInto(v, target, validatedNums);
    } else if (stmt.kind === 'Branch') {
      collectExprInto(stmt.condition, target, validatedNums);
    } else if (stmt.kind === 'Loop') {
      for (const phi of stmt.phis.filter(isUsedPhi)) collectExprInto(phi.initVal, target, validatedNums);
    }
  };

  const collectBlockAnyUsed = (block: IRBlock, target: Set<ValueId>): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Check') collectExprInto(stmt.value, target);
      else if (stmt.kind === 'Require') collectExprInto(stmt.condition, target);
      else if (stmt.kind === 'TimeCheck') collectExprInto(stmt.value, target);
      else if (stmt.kind === 'ParamSizeCheck') collectExprInto(stmt.param, target);
      else if (stmt.kind === 'UserCallStmt') {
        for (const a of stmt.args) collectExprInto(a, target);
      } else if (stmt.kind === 'Return') {
        for (const v of stmt.values) collectExprInto(v, target);
      } else if (stmt.kind === 'Branch') {
        collectExprInto(stmt.condition, target);
        collectBlockAnyUsed(stmt.thenBlock, target);
        if (stmt.elseBlock) collectBlockAnyUsed(stmt.elseBlock, target);
        for (const phi of stmt.phis) {
          collectExprInto(phi.thenVal, target);
          collectExprInto(phi.elseVal, target);
        }
      } else if (stmt.kind === 'Loop') {
        for (const phi of stmt.phis) {
          collectExprInto(phi.initVal, target);
          collectExprInto(phi.nextVal, target);
        }
        collectExprInto(stmt.condition, target);
        collectBlockAnyUsed(stmt.body, target);
      }
    }
  };

  const useCounts = computeUseCounts(fn);
  const emptyValidated = new Set<ValueId>();

  const isShallowlyTotalWithContext = (node: IRNode, validatedNums: Set<ValueId>): boolean => {
    if (isLocallyTotal(fn.values, node)) return true;
    const isKnownNum = (valId: ValueId): boolean => {
      if (validatedNums.has(valId)) return true;
      const n = fn.values.get(valId);
      return n !== undefined && producesValidVmNumber(n);
    };
    if (node.kind === 'Cast' && !node.isUnsafe && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
      const opMax = knownMaxByteLength(fn, identity, node.operand, checkedParamBounds);
      return opMax !== undefined && opMax <= MAX_STACK_ITEM_SIZE;
    }
    if (node.kind === 'Cast' && !node.isUnsafe && node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL) {
      return isKnownNum(node.operand);
    }
    if (node.kind === 'Binary' && !node.numeric && node.op === BinaryOperator.PLUS) {
      const lMax = knownMaxByteLength(fn, identity, node.left, checkedParamBounds);
      const rMax = knownMaxByteLength(fn, identity, node.right, checkedParamBounds);
      return lMax !== undefined && rMax !== undefined && lMax + rMax <= MAX_STACK_ITEM_SIZE;
    }
    if (
      node.kind === 'Binary' &&
      node.numeric &&
      (node.op === BinaryOperator.EQ ||
        node.op === BinaryOperator.NE ||
        node.op === BinaryOperator.LT ||
        node.op === BinaryOperator.LE ||
        node.op === BinaryOperator.GT ||
        node.op === BinaryOperator.GE ||
        node.op === BinaryOperator.AND ||
        node.op === BinaryOperator.OR)
    ) {
      return isKnownNum(node.left) && isKnownNum(node.right);
    }
    if (node.kind === 'Unary' && (node.op === UnaryOperator.NEGATE || node.op === UnaryOperator.NOT)) {
      return isKnownNum(node.operand);
    }
    if (
      node.kind === 'BuiltinCall' &&
      (node.fn === GlobalFunction.ABS ||
        node.fn === GlobalFunction.MIN ||
        node.fn === GlobalFunction.MAX ||
        node.fn === GlobalFunction.WITHIN)
    ) {
      return node.args.every(isKnownNum);
    }
    if (node.kind === 'Split') {
      const idxC = getConst(fn, node.index);
      if (idxC?.kind !== 'int' || idxC.value < 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) return false;
      const baseLen = knownExactByteLength(fn, identity, node.input, checkedParamBounds);
      return baseLen !== undefined && Number(idxC.value) <= baseLen;
    }
    return false;
  };

  const isCoveredByUsed = (
    valId: ValueId,
    used: Set<ValueId>,
    validatedNums: Set<ValueId>,
    visited = new Set<ValueId>(),
  ): boolean => {
    if (used.has(valId)) return true;
    if (visited.has(valId)) return true;
    visited.add(valId);
    const node = fn.values.get(valId);
    if (!node) return false;
    if (node.kind === 'Phi' && mode === 'cover') return false;
    if (node.kind === 'CallPart' && used.has(node.call)) return true;
    if (node.kind === 'SplitPart' && used.has(node.split)) return true;
    if (isShallowlyTotalWithContext(node, validatedNums)) {
      return getNodeOperands(node).every((op) => isCoveredByUsed(op, used, validatedNums, visited));
    }
    return false;
  };

  const collectNonTotalTrapRoots = (
    id: ValueId,
    validatedNums: Set<ValueId>,
    out: ValueId[],
    seen = new Set<ValueId>(),
  ): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = fn.values.get(id);
    if (!node) {
      out.push(id);
      return;
    }
    if (node.kind === 'SplitPart' || node.kind === 'CallPart') {
      // Never unwrap SplitPart/CallPart into their multi-value Split/UserCall producer,
      // since ScheduleStack only materializes multi-output producers via Part nodes.
      if (!isTotalInFn(id)) {
        out.push(id);
      }
      return;
    }
    if (!isShallowlyTotalWithContext(node, validatedNums)) {
      out.push(id);
      return;
    }
    for (const opId of getNodeOperands(node)) {
      collectNonTotalTrapRoots(opId, validatedNums, out, seen);
    }
  };

  const removeFromBlock = (
    block: IRBlock,
    dominatingUsed: Set<ValueId>,
    dominatingValidatedNums: Set<ValueId>,
    blockExitRoots: ValueId[] = [],
  ): void => {
    const stmts = block.statements;
    const stmtPreUnconditional: Set<ValueId>[] = [];
    const stmtPreValidated: Set<ValueId>[] = [];
    for (const stmt of stmts) {
      const s = new Set<ValueId>();
      const v = new Set<ValueId>();
      collectStmtUnconditionalUsed(stmt, s, v);
      stmtPreUnconditional.push(s);
      stmtPreValidated.push(v);
    }
    const stmtCheckCovered: ({ used: Set<ValueId>; val: Set<ValueId> } | undefined)[] = stmts.map((stmt) => {
      if (stmt.kind !== 'Check') return undefined;
      const used = new Set<ValueId>();
      const val = new Set<ValueId>();
      collectExprInto(stmt.value, used, val);
      return { used, val };
    });
    const stmtInnerRefs: (Set<ValueId> | undefined)[] = stmts.map((stmt) => {
      if (stmt.kind === 'Branch') {
        const s = new Set<ValueId>();
        collectBlockAnyUsed(stmt.thenBlock, s);
        if (stmt.elseBlock) collectBlockAnyUsed(stmt.elseBlock, s);
        for (const phi of stmt.phis) {
          collectExprInto(phi.thenVal, s);
          collectExprInto(phi.elseVal, s);
        }
        return s;
      }
      if (stmt.kind === 'Loop') {
        const s = new Set<ValueId>();
        collectExprInto(stmt.condition, s);
        collectBlockAnyUsed(stmt.body, s);
        for (const phi of stmt.phis) collectExprInto(phi.nextVal, s);
        return s;
      }
      return undefined;
    });

    const exitRootSet = new Set<ValueId>();
    const exitRootValidated = new Set<ValueId>();
    for (const root of blockExitRoots) collectExprInto(root, exitRootSet, exitRootValidated);

    const isRedundantForward = (valId: ValueId, startIdx: number): boolean => {
      for (let m = startIdx; m < stmts.length; m += 1) {
        if (isCoveredByUsed(valId, stmtPreUnconditional[m], stmtPreValidated[m])) return true;
        const ka = stmtCheckCovered[m];
        if (ka && stmts[m].kind === 'Check' && (stmts[m] as { value: ValueId }).value !== valId) {
          if (isCoveredByUsed(valId, ka.used, ka.val)) return true;
        }
        const inner = stmtInnerRefs[m];
        if (inner && isCoveredByUsed(valId, inner, emptyValidated)) return false;
      }
      return isCoveredByUsed(valId, exitRootSet, exitRootValidated);
    };

    const evaluatedBefore = new Set<ValueId>(dominatingUsed);
    const validatedBefore = new Set<ValueId>(dominatingValidatedNums);
    const filtered: IRStatement[] = [];
    const childDominators: { stmt: IRStatement; dom: Set<ValueId>; valDom: Set<ValueId> }[] = [];

    for (let i = 0; i < stmts.length; i += 1) {
      const stmt = stmts[i];
      if (stmt.kind === 'Check') {
        if (isCoveredByUsed(stmt.value, evaluatedBefore, validatedBefore) || isRedundantForward(stmt.value, i + 1)) {
          continue;
        }
        // For genuinely dead Checks (referenced nowhere else), peel off provably-total outer
        // wrappers (e.g. bounded OP_BIN2NUM, bounded OP_CAT, already-validated numeric comparisons)
        // and keep only minimal non-total child roots not already evaluated unconditionally.
        if (mode === 'shorten' && (useCounts.get(stmt.value) ?? 0) <= 1) {
          const roots: ValueId[] = [];
          collectNonTotalTrapRoots(stmt.value, validatedBefore, roots);
          const remaining = roots.filter(
            (r) => !isCoveredByUsed(r, evaluatedBefore, validatedBefore) && !isRedundantForward(r, i + 1),
          );
          if (remaining.length === 0) {
            continue;
          }
          if (remaining.length !== 1 || remaining[0] !== stmt.value) {
            for (const r of remaining) {
              collectExprInto(r, evaluatedBefore, validatedBefore);
              filtered.push({ kind: 'Check', value: r, location: stmt.location });
            }
            continue;
          }
        }
        collectExprInto(stmt.value, evaluatedBefore, validatedBefore);
        filtered.push(stmt);
        continue;
      }

      for (const id of stmtPreUnconditional[i]) evaluatedBefore.add(id);
      for (const id of stmtPreValidated[i]) validatedBefore.add(id);
      if (stmt.kind === 'Branch' || stmt.kind === 'Loop') {
        childDominators.push({
          stmt,
          dom: new Set<ValueId>(evaluatedBefore),
          valDom: new Set<ValueId>(validatedBefore),
        });
      }
      filtered.push(stmt);
    }
    block.statements = filtered;

    for (const { stmt, dom, valDom } of childDominators) {
      if (stmt.kind === 'Branch') {
        removeFromBlock(
          stmt.thenBlock,
          dom,
          valDom,
          stmt.phis.filter(isUsedPhi).map((p) => p.thenVal),
        );
        if (stmt.elseBlock) {
          removeFromBlock(
            stmt.elseBlock,
            dom,
            valDom,
            stmt.phis.filter(isUsedPhi).map((p) => p.elseVal),
          );
        }
      } else if (stmt.kind === 'Loop') {
        const loopExitRoots = stmt.phis.filter(isUsedPhi).map((p) => p.nextVal);
        if (stmt.loopKind === 'doWhile') {
          loopExitRoots.push(stmt.condition);
        }
        removeFromBlock(stmt.body, dom, valDom, loopExitRoots);
      }
    }
  };

  removeFromBlock(fn.body, new Set(), new Set());
}

function describeChecks(block: IRBlock): string {
  return block.statements
    .map((stmt) => {
      if (stmt.kind === 'Check') return stmt.value;
      if (stmt.kind === 'Branch')
        return `(${describeChecks(stmt.thenBlock)}|${stmt.elseBlock ? describeChecks(stmt.elseBlock) : ''})`;
      return stmt.kind === 'Loop' ? `(${describeChecks(stmt.body)})` : '';
    })
    .join(',');
}
