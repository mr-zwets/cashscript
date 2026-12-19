import { IRStatement, ValueId } from '../CashIR.js';

const ANON = -1;

export interface EarlyEvictContext {
  mainStack: ValueId[];
  stmts: IRStatement[];
  curIdx: number;
  preMatLen: number;
  liveBefore: Set<ValueId>;
  liveAfter: Set<ValueId>;
  planDeadMaskBytes: (mask: boolean[]) => number;
}

/**
 * Decides whether dead items trapped below live top items should be evicted BEFORE `preMat[curIdx]`
 * (and before `stmts[curIdx]`) to avoid burying dead slots under new materializations or across
 * upcoming control flow (`Branch` / `Loop`).
 *
 * Returns a boolean eviction mask for `mainStack` (or `undefined` if no early eviction is needed).
 */
export function selectPreStmtDeadMask(ctx: EarlyEvictContext): boolean[] | undefined {
  const { mainStack, stmts, curIdx, preMatLen, liveBefore, liveAfter, planDeadMaskBytes } = ctx;
  if (mainStack.length < 2) return undefined;

  const stmt = stmts[curIdx];
  const deadMask = mainStack.map((id) => !liveBefore.has(id));
  if (!deadMask.some(Boolean)) return undefined;

  // 1. Before a non-tail two-sided `Branch` or `Loop` that has `preMat[curIdx].length > 0`,
  //    evicting dead slots BEFORE pushing `preMat[curIdx]` avoids burying them deeper under
  //    the newly materialized items (e.g. k=2 `OP_2SWAP OP_2DROP` instead of k=4 `OP_4 OP_ROLL OP_DROP`!).
  const isNonTailTwoSidedBranch = stmt.kind === 'Branch' && stmt.elseBlock !== undefined && curIdx < stmts.length - 1;
  const isLoop = stmt.kind === 'Loop';

  if (preMatLen > 0 && (isNonTailTwoSidedBranch || isLoop)) {
    const preBytes = planDeadMaskBytes(deadMask);
    // Estimate cost if deferred until AFTER `preMatLen` live items are pushed on top
    const shiftedMask = [...new Array<boolean>(preMatLen).fill(false), ...deadMask];
    const postBytes = planDeadMaskBytes(shiftedMask);
    if (preBytes < postBytes) {
      return deadMask;
    }
  }

  // 2. Shallow dead slot at index 1 (`OP_NIP` = 1B, 100 opCost):
  //    When `mainStack[0]` is LIVE and `mainStack[1]` is DEAD, and either:
  //    - `preMatLen > 0` (about to push new items on top, burying `mainStack[1]` to depth >= 2
  //      where eviction would cost >= 2B!), OR
  //    - `mainStack[0]` survives past `stmts[curIdx]` AND there are live items below `mainStack[1]`
  //      AND a Branch/Loop lies ahead (so it cannot be swept by a free tail `OP_2DROP`).
  if (mainStack.length >= 2 && liveBefore.has(mainStack[0]) && !liveBefore.has(mainStack[1])) {
    const hasLiveBelow = mainStack.slice(2).some((id) => id !== ANON && liveBefore.has(id));
    if (hasLiveBelow) {
      const topSurvives = liveAfter.has(mainStack[0]);
      // Only two-sided branches and loops force early dead-slot eviction; one-sided `if`s
      // let dead items fall through to cheap tail `OP_2DROP` (0.5B/item)!
      const hasEvictingControlFlowAhead = stmts
        .slice(curIdx)
        .some((s) => s.kind === 'Loop' || (s.kind === 'Branch' && s.elseBlock !== undefined));
      if (preMatLen > 0 || (topSurvives && hasEvictingControlFlowAhead)) {
        const nipMask = new Array<boolean>(mainStack.length).fill(false);
        nipMask[1] = true;
        return nipMask;
      }
    }
  }

  return undefined;
}
