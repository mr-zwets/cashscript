import { IRBlock, IRFunction, ValueId, computeUseCounts } from '../CashIR.js';
import { collectCheckedParamBounds, computeDirectPhiUses, getConst, isDeeplyTotalWithBounds } from './helpers.js';

// Removes values, phis and checks that can't fail. Every check that can fail is a statement of its own, so nothing has
// to be preserved here.
export function removeUnused(fn: IRFunction): void {
  const checkedParamBounds = collectCheckedParamBounds(fn);
  const identity = (id: ValueId): ValueId => id;
  const isTotalInFn = (id: ValueId): boolean => isDeeplyTotalWithBounds(fn, identity, id, checkedParamBounds);

  // 0. Strip Check statements whose value folded to a deeply total expression,
  //    drop trivially-true Require(Const(true)) (e.g. folded uintN passthrough hi == 0x00 checks),
  //    and drop empty Branches with deeply total conditions BEFORE phi liveness.
  const removeTotalChecks = (block: IRBlock): void => {
    block.statements = block.statements.filter((stmt) => {
      if (stmt.kind === 'Check') {
        return !isTotalInFn(stmt.value);
      }
      if (stmt.kind === 'Require') {
        const cond = getConst(fn, stmt.condition);
        if (cond?.kind === 'bool' && cond.value === true) {
          return false;
        }
      }
      if (stmt.kind === 'Branch') {
        removeTotalChecks(stmt.thenBlock);
        if (stmt.elseBlock) removeTotalChecks(stmt.elseBlock);
        if (
          stmt.phis.length === 0 &&
          onlyLogs(stmt.thenBlock) &&
          (!stmt.elseBlock || onlyLogs(stmt.elseBlock)) &&
          isTotalInFn(stmt.condition)
        ) {
          return false;
        }
      } else if (stmt.kind === 'Loop') {
        removeTotalChecks(stmt.body);
      }
      return true;
    });
  };
  removeTotalChecks(fn.body);

  const pruneDeadPhis = (block: IRBlock, directUses: Set<ValueId>): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        pruneDeadPhis(stmt.thenBlock, directUses);
        if (stmt.elseBlock) pruneDeadPhis(stmt.elseBlock, directUses);
        stmt.phis = stmt.phis.filter((phi) => directUses.has(phi.id));
      } else if (stmt.kind === 'Loop') {
        pruneDeadPhis(stmt.body, directUses);
        stmt.phis = stmt.phis.filter((phi) => directUses.has(phi.id) || directUses.has(phi.exitId));
      }
    }
  };

  pruneDeadPhis(fn.body, computeDirectPhiUses(fn));

  // 3. Prune unreachable IR nodes (keep entryStack Params and live Phis)
  const counts = computeUseCounts(fn);
  const keepSet = new Set<ValueId>(fn.entryStack);
  const collectLivePhiDefs = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        for (const phi of stmt.phis) keepSet.add(phi.id);
        collectLivePhiDefs(stmt.thenBlock);
        if (stmt.elseBlock) collectLivePhiDefs(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        for (const phi of stmt.phis) {
          keepSet.add(phi.id);
          keepSet.add(phi.exitId);
        }
        collectLivePhiDefs(stmt.body);
      }
    }
  };
  collectLivePhiDefs(fn.body);

  // Constants stay available for logs, which are not counted as a use
  for (const id of [...fn.values.keys()]) {
    if (fn.values.get(id)!.kind === 'Const') continue;
    if (!counts.has(id) && !keepSet.has(id)) {
      fn.values.delete(id);
    }
  }
}

function onlyLogs(block: IRBlock): boolean {
  return block.statements.every((stmt) => stmt.kind === 'Log');
}
