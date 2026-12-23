import { IRContract, IRFunction } from './CashIR.js';
import { eliminateCommonSubexpressions } from './passes/commonSubexpressions.js';
import { removeCoveredChecks } from './passes/coveredChecks.js';
import { detachLogs } from './passes/detachLogs.js';
import { hasDeadPhi } from './passes/helpers.js';
import { ensureChecksArePinned } from './passes/pinnedChecks.js';
import { fuseSplitChains } from './passes/splitChains.js';
import { computeMaterializedHints } from './passes/stackHints.js';
import { removeUnused } from './passes/unusedCode.js';

/**
 * Optimise every function of a contract.
 *
 * An operation that can fail is a check, even if its result is not used. Lowering pins every such operation with a
 * `Check` statement at the position where the source code evaluates it. The transformations below can rewrite and remove
 * values, but they never remove a `Check` that can still fail. Only `removeCoveredChecks` does, and it runs last.
 */
export function optimiseContract(contract: IRContract): IRContract {
  [...contract.globalFunctions, ...contract.functions].forEach(optimiseFunction);
  return contract;
}

function optimiseFunction(fn: IRFunction): void {
  const transformations = [eliminateCommonSubexpressions, fuseSplitChains, eliminateCommonSubexpressions, removeUnused];

  ensureChecksArePinned(fn);
  for (const transform of transformations) {
    transform(fn);
    ensureChecksArePinned(fn);
  }

  removeCoveredChecks(fn);

  // The scheduler does not evaluate values that nothing uses, so a check in such a value would be lost
  if (hasDeadPhi(fn)) {
    throw new Error(`CashIR internal error: function ${fn.name} still has an unused variable after optimisation`);
  }

  detachLogs(fn);
  computeMaterializedHints(fn);
}
