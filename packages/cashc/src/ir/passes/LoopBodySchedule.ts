import { getNodeOperands, IRBlock, IRFunction, IRNode, IRRequireStmt, IRStatement, ValueId } from '../CashIR.js';

function exprContainsImpureCall(values: Map<ValueId, IRNode>, id: ValueId, visited = new Set<ValueId>()): boolean {
  if (visited.has(id)) return false;
  visited.add(id);
  const node = values.get(id);
  if (!node) return false;
  if (node.kind === 'UserCall' && !node.isPure) return true;
  for (const opId of getNodeOperands(node)) {
    if (exprContainsImpureCall(values, opId, visited)) return true;
  }
  return false;
}

function isReorderableRequire(fn: IRFunction, stmt: IRStatement): stmt is IRRequireStmt {
  if (stmt.kind !== 'Require') return false;
  if (stmt.message !== undefined && stmt.message.length > 0) return false;
  return !exprContainsImpureCall(fn.values, stmt.condition);
}

/**
 * Checks whether an expression transitively reads any node in `localHeavyIds`
 * (such as loop-body-local `Split` / `SplitPart` / `CallPart` / shared materialized temps).
 */
function exprUsesAny(exprId: ValueId, fn: IRFunction, targets: Set<ValueId>, visited = new Set<ValueId>()): boolean {
  if (targets.has(exprId)) return true;
  if (visited.has(exprId)) return false;
  visited.add(exprId);
  const node = fn.values.get(exprId);
  if (!node) return false;
  for (const opId of getNodeOperands(node)) {
    if (exprUsesAny(opId, fn, targets, visited)) return true;
  }
  return false;
}

/**
 * Collects IR value IDs defined inside the loop (loop-variant nodes) that introduce
 * multi-output or cross-statement live ranges (`Split`, `SplitPart`, `CallPart`, or
 * multi-statement materialized values).
 */
function collectLoopBodyLocalHeavyValues(fn: IRFunction, stmts: IRStatement[], loopVariant: Set<ValueId>): Set<ValueId> {
  const heavy = new Set<ValueId>();
  const stmtCountById = new Map<ValueId, number>();

  const scanExpr = (id: ValueId, seenInStmt: Set<ValueId>): void => {
    if (seenInStmt.has(id)) return;
    seenInStmt.add(id);
    if (loopVariant.has(id)) {
      const node = fn.values.get(id);
      if (node) {
        if (node.kind === 'Split' || node.kind === 'SplitPart' || node.kind === 'CallPart') {
          heavy.add(id);
        }
        if (node.kind !== 'Phi' && node.kind !== 'Const' && node.kind !== 'Param') {
          stmtCountById.set(id, (stmtCountById.get(id) ?? 0) + 1);
        }
        for (const opId of getNodeOperands(node)) {
          scanExpr(opId, seenInStmt);
        }
      }
    }
  };

  for (const s of stmts) {
    const seenInStmt = new Set<ValueId>();
    if (s.kind === 'Require') {
      scanExpr(s.condition, seenInStmt);
    } else if (s.kind === 'TimeCheck' || s.kind === 'KeepAlive') {
      scanExpr(s.value, seenInStmt);
    } else if (s.kind === 'UserCallStmt') {
      for (const a of s.args) scanExpr(a, seenInStmt);
    }
  }

  for (const [id, count] of stmtCountById) {
    if (count >= 2 && fn.materializedHints.has(id)) {
      heavy.add(id);
    }
  }

  return heavy;
}

function collectLoopVariantSet(fn: IRFunction, phiIds: ValueId[], outerVariant: Set<ValueId>): Set<ValueId> {
  const variant = new Set<ValueId>(outerVariant);
  for (const id of phiIds) variant.add(id);

  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, node] of fn.values) {
      if (variant.has(id)) continue;
      if (getNodeOperands(node).some((op) => variant.has(op))) {
        variant.add(id);
        changed = true;
      }
    }
  }
  return variant;
}

/**
 * Reorders contiguous runs of pure `Require` statements inside loop bodies so that
 * header-only requires (which do not depend on loop-body `SplitPart` / `CallPart` /
 * cross-statement materialized temps) run BEFORE split/temp-heavy requires.
 *
 * This minimizes stack depth during header-only checks (unlocking 1-byte `OP_DUP`/`OP_OVER`/`OP_2DUP`
 * instead of 2-byte `OP_N OP_PICK`) and keeps multi-output split live ranges contiguous.
 */
export function scheduleLoopBodyRequires(fn: IRFunction): boolean {
  let changed = false;

  const reorderRuns = (block: IRBlock, loopVariant: Set<ValueId>): void => {
    const stmts = block.statements;
    if (stmts.length < 2) return;

    const heavy = collectLoopBodyLocalHeavyValues(fn, stmts, loopVariant);
    if (heavy.size === 0) return;

    let i = 0;
    while (i < stmts.length) {
      if (!isReorderableRequire(fn, stmts[i])) {
        i += 1;
        continue;
      }
      let j = i;
      while (j < stmts.length && isReorderableRequire(fn, stmts[j])) {
        j += 1;
      }
      if (j - i >= 2) {
        const tier0: IRRequireStmt[] = [];
        const tier1: IRRequireStmt[] = [];
        for (let k = i; k < j; k += 1) {
          const req = stmts[k] as IRRequireStmt;
          if (exprUsesAny(req.condition, fn, heavy)) {
            tier1.push(req);
          } else {
            tier0.push(req);
          }
        }
        if (tier0.length > 0 && tier1.length > 0) {
          const reordered: IRRequireStmt[] = [...tier0, ...tier1];
          for (let k = 0; k < reordered.length; k += 1) {
            if (stmts[i + k] !== reordered[k]) {
              stmts[i + k] = reordered[k];
              changed = true;
            }
          }
        }
      }
      i = j;
    }
  };

  const visitBlock = (block: IRBlock, outerVariant: Set<ValueId>): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        visitBlock(stmt.thenBlock, outerVariant);
        if (stmt.elseBlock) visitBlock(stmt.elseBlock, outerVariant);
      } else if (stmt.kind === 'Loop') {
        const phiIds = stmt.phis.flatMap((p) => [p.id, p.exitId]);
        const loopVariant = collectLoopVariantSet(fn, phiIds, outerVariant);
        reorderRuns(stmt.body, loopVariant);
        visitBlock(stmt.body, loopVariant);
      }
    }
  };

  visitBlock(fn.body, new Set());
  return changed;
}
