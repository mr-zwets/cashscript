import { BinaryOperator, UnaryOperator } from '../../ast/Operator.js';
import {
  IRFunction,
  IRNode,
  IRStatement,
  ValueId,
  computeUseCounts,
  estimateRecomputeCost,
  getNodeOperands,
  isCheapRecompute,
} from '../CashIR.js';

/**
 * Decides which multi-use SSA values are profitable to materialize on the stack
 * vs re-emitting at each use site.
 */
export function computeMaterializedHints(fn: IRFunction): void {
  fn.materializedHints.clear();
  const useCounts = computeUseCounts(fn);

  const stmtUseSpans = new Map<ValueId, { first: number; last: number; sameStmtMax: number; count: number }>();
  const inLoopValues = new Set<ValueId>();
  let flatStmtIndex = 0;

  const scanExprInStmt = (
    id: ValueId,
    stmtLocalCounts: Map<ValueId, number>,
    inLoop: boolean,
    visited = new Set<ValueId>(),
  ): void => {
    stmtLocalCounts.set(id, (stmtLocalCounts.get(id) ?? 0) + 1);
    if (inLoop) inLoopValues.add(id);
    if (visited.has(id)) return;
    visited.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) {
      scanExprInStmt(opId, stmtLocalCounts, inLoop, visited);
    }
  };

  const scanStmt = (stmt: IRStatement, inLoop: boolean): void => {
    const idx = flatStmtIndex;
    flatStmtIndex += 1;
    const localCounts = new Map<ValueId, number>();

    switch (stmt.kind) {
      case 'Require':
        scanExprInStmt(stmt.condition, localCounts, inLoop);
        break;
      case 'TimeCheck':
        scanExprInStmt(stmt.value, localCounts, inLoop);
        break;
      case 'ParamSizeCheck':
        scanExprInStmt(stmt.param, localCounts, inLoop);
        break;
      case 'Check':
        scanExprInStmt(stmt.value, localCounts, inLoop);
        break;
      case 'UserCallStmt':
        for (const a of stmt.args) scanExprInStmt(a, localCounts, inLoop);
        break;
      case 'Return':
        for (const v of stmt.values) scanExprInStmt(v, localCounts, inLoop);
        break;
      case 'Branch':
        scanExprInStmt(stmt.condition, localCounts, inLoop);
        for (const phi of stmt.phis) {
          scanExprInStmt(phi.thenVal, localCounts, inLoop);
          scanExprInStmt(phi.elseVal, localCounts, inLoop);
        }
        break;
      case 'Loop':
        for (const phi of stmt.phis) {
          scanExprInStmt(phi.initVal, localCounts, inLoop);
          scanExprInStmt(phi.nextVal, localCounts, true);
        }
        scanExprInStmt(stmt.condition, localCounts, true);
        break;
    }

    for (const [id, c] of localCounts) {
      const prev = stmtUseSpans.get(id);
      if (!prev) {
        stmtUseSpans.set(id, { first: idx, last: idx, sameStmtMax: c, count: c });
      } else {
        prev.last = idx;
        prev.sameStmtMax = Math.max(prev.sameStmtMax, c);
        prev.count += c;
      }
    }

    if (stmt.kind === 'Branch') {
      for (const s of stmt.thenBlock.statements) scanStmt(s, inLoop);
      if (stmt.elseBlock) {
        for (const s of stmt.elseBlock.statements) scanStmt(s, inLoop);
      }
    } else if (stmt.kind === 'Loop') {
      for (const s of stmt.body.statements) scanStmt(s, true);
    }
  };

  for (const stmt of fn.body.statements) {
    scanStmt(stmt, false);
  }

  const usedBySize = new Set<ValueId>();
  for (const node of fn.values.values()) {
    if (node.kind === 'Unary' && node.op === UnaryOperator.SIZE) {
      usedBySize.add(node.operand);
    }
  }

  for (const [id, node] of fn.values) {
    if (node.kind === 'Param' || node.kind === 'Phi') continue;
    if (node.kind === 'Split') continue;
    // Multi-return UserCall is handled via CallPart demand
    if (node.kind === 'UserCall' && node.returnTypes.length > 1) continue;

    const totalUses = useCounts.get(id) ?? 0;
    if (totalUses < 2) continue;

    // Never re-emit impure / asm single-return UserCalls when referenced more than once
    if (node.kind === 'UserCall' && !node.isPure) {
      fn.materializedHints.add(id);
      continue;
    }

    if (isCheapRecompute(id, fn.values)) continue;

    // Values queried by `.length` (`OP_SIZE`) and also used elsewhere keep themselves on stack
    // for FREE via `OP_DUP OP_SIZE OP_NIP => OP_SIZE`, saving both bytes and re-emission opCost!
    if (usedBySize.has(id)) {
      fn.materializedHints.add(id);
      continue;
    }

    const cost = estimateRecomputeCost(id, fn.values);
    const span = stmtUseSpans.get(id);
    const expensive = containsExpensiveOp(id, fn.values);
    const inLoop = inLoopValues.has(id);

    if (cost >= 3) {
      if (node.kind === 'Const' && cost === 3 && totalUses === 2 && span && span.last - span.first > 4 && !inLoop) {
        continue;
      }
      fn.materializedHints.add(id);
    } else if (cost === 2) {
      if (
        expensive ||
        (inLoop && !isCheapConstIntrospect(id, fn.values)) ||
        (span && (span.sameStmtMax >= 2 || span.last - span.first <= 2 || totalUses >= 3))
      ) {
        fn.materializedHints.add(id);
      }
    } else if (cost === 1 && expensive) {
      // Single-op expensive expressions over Param/Phi operands (e.g. OP_MUL/OP_DIV/sha256 or
      // indexed introspection tx.outputs[i].*) actually cost >= 2 bytes + high opCost to re-emit.
      if (inLoop || (span && (span.sameStmtMax >= 2 || span.last - span.first <= 2 || totalUses >= 3))) {
        fn.materializedHints.add(id);
      }
    }
  }
}

function isCheapConstIntrospect(id: ValueId, values: Map<ValueId, IRNode>): boolean {
  const node = values.get(id);
  if (!node || node.kind !== 'Introspect' || node.index === undefined) return false;
  if (estimateRecomputeCost(id, values) > 2) return false;
  const idxNode = values.get(node.index);
  return idxNode?.kind === 'Const' || (idxNode?.kind === 'Introspect' && idxNode.index === undefined);
}

function containsExpensiveOp(id: ValueId, values: Map<ValueId, IRNode>, visited = new Set<ValueId>()): boolean {
  if (visited.has(id)) return false;
  visited.add(id);
  const node = values.get(id);
  if (!node || node.kind === 'Param' || node.kind === 'Phi' || node.kind === 'Const') return false;
  if (
    (node.kind === 'Binary' &&
      (node.op === BinaryOperator.MUL || node.op === BinaryOperator.DIV || node.op === BinaryOperator.MOD)) ||
    node.kind === 'BuiltinCall' ||
    node.kind === 'UserCall' ||
    node.kind === 'LockingBytecode' ||
    (node.kind === 'Introspect' && node.index !== undefined && !isCheapConstIntrospect(id, values))
  ) {
    return true;
  }
  for (const opId of getNodeOperands(node)) {
    if (containsExpensiveOp(opId, values, visited)) return true;
  }
  return false;
}
