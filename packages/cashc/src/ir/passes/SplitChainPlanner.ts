import { IRNode, IRStatement, ValueId } from '../CashIR.js';

export interface SplitChainDecisionInput {
  part0Id: ValueId | undefined;
  part1Id: ValueId;
  chainSplitId: ValueId;
  c0: ValueId | undefined;
  c1: ValueId | undefined;
  avail: Set<ValueId>;
  stmtExprCounts: Map<ValueId, number>;
  futureUncondRefs: Set<ValueId>;
  valueUseCounts: Map<ValueId, number>;
  values: Map<ValueId, IRNode>;
  stmts: IRStatement[];
  stmtIdx: number;
  collectStmtAllRefs: (stmt: IRStatement, out: Set<ValueId>) => void;
}

/**
 * Decides whether a downstream `OP_SPLIT` consuming `part1Id` (currently at depth 0 right
 * after the parent `OP_SPLIT`) should be chained eagerly into `preMat[stmtIdx]`, or deferred
 * until a later statement actually demands its outputs.
 *
 * Deferring a downstream split wins when:
 * - `part0Id` is consumed directly by `stmts[stmtIdx]` (so deferring keeps `part0Id` at depth 1
 *   for 1-byte `OP_SWAP`/`OP_OVER` instead of burying it at depth `1 + chainLen`), AND
 * - either the downstream split isn't needed until >= 2 statements later (keeping stack depth
 *   smaller across intervening statements), or `stmts[stmtIdx]` is a pure `Require` that leaves
 *   `part1Id` right at depth 0 for the next statement.
 */
export function selectEagerSplitChainTarget(input: SplitChainDecisionInput): ValueId | undefined {
  const {
    part0Id,
    part1Id,
    chainSplitId,
    c0,
    c1,
    avail,
    stmtExprCounts,
    futureUncondRefs,
    valueUseCounts,
    values,
    stmts,
    stmtIdx,
    collectStmtAllRefs,
  } = input;

  const chainSplitNode = values.get(chainSplitId);
  if (chainSplitNode?.kind !== 'Split' || values.get(chainSplitNode.index)?.kind !== 'Const') {
    return undefined;
  }
  if ((stmtExprCounts.get(part1Id) ?? 0) > 1) {
    return undefined;
  }

  const c0InStmt = c0 !== undefined && !avail.has(c0) && (stmtExprCounts.get(c0) ?? 0) > 0;
  const c1InStmt = c1 !== undefined && !avail.has(c1) && (stmtExprCounts.get(c1) ?? 0) > 0;
  const c0Needed = c0 !== undefined && !avail.has(c0) && (c0InStmt || futureUncondRefs.has(c0));
  const c1Needed = c1 !== undefined && !avail.has(c1) && (c1InStmt || futureUncondRefs.has(c1));
  const exclusiveChainUse = (valueUseCounts.get(part1Id) ?? 0) <= 1;

  if (!((c0Needed && c1Needed) || (exclusiveChainUse && (c0Needed || c1Needed)))) {
    return undefined;
  }

  const chainTarget = c0Needed ? c0! : c1!;

  // 1. If either child is directly needed in the current statement, always chain immediately.
  if (c0InStmt || c1InStmt) {
    return chainTarget;
  }

  // 2. Find how far away the downstream split's outputs are first used.
  let nextChainDist = 10_000;
  for (let j = stmtIdx + 1; j < stmts.length; j += 1) {
    const refs = new Set<ValueId>();
    collectStmtAllRefs(stmts[j], refs);
    if ((c0 !== undefined && refs.has(c0)) || (c1 !== undefined && refs.has(c1))) {
      nextChainDist = j - stmtIdx;
      break;
    }
  }

  const part0InStmt = part0Id !== undefined && (stmtExprCounts.get(part0Id) ?? 0) > 0;
  const isDepthNeutral = !(c0Needed && c1Needed);

  // 3. Depth-neutral splits (one side is dead and immediately dropped via OP_DROP/OP_NIP)
  //    do not increase stack depth, so chaining them now while part1 is at depth 0 is free
  //    unless `part0Id` is used right here and the surviving half isn't needed soon.
  if (isDepthNeutral) {
    if (!part0InStmt || nextChainDist <= 2) {
      return chainTarget;
    }
    return undefined;
  }

  const rootSplitBase = (splitId: ValueId): ValueId => {
    let cur = splitId;
    const seen = new Set<ValueId>();
    while (!seen.has(cur)) {
      seen.add(cur);
      const sn = values.get(cur);
      if (sn?.kind !== 'Split') break;
      const inp = values.get(sn.input);
      if (inp?.kind === 'SplitPart') {
        cur = inp.split;
      } else {
        return sn.input;
      }
    }
    return cur;
  };

  // 4. Both `c0` and `c1` are live (+1 stack slot):
  //    If `part0Id` is used in the current pure `Require` statement (and isn't itself split),
  //    and no other independent split chain is also materialized in this same statement (which
  //    would bury `part1Id` anyway), deferring keeps `part0Id` at depth 1 (`OP_SWAP`/`OP_OVER`)
  //    AND leaves `part1Id` right at depth 0 when the next statement executes!
  const curStmt = stmts[stmtIdx];
  if (part0InStmt && curStmt.kind === 'Require') {
    const parentSplitId =
      part0Id !== undefined && values.get(part0Id)?.kind === 'SplitPart'
        ? (values.get(part0Id) as { kind: 'SplitPart'; split: ValueId }).split
        : undefined;
    const myRootBase = parentSplitId !== undefined ? rootSplitBase(parentSplitId) : undefined;
    let hasOtherLiveSplitChainInStmt = false;
    if (myRootBase !== undefined) {
      for (const [vid, cnt] of stmtExprCounts) {
        if (cnt <= 0) continue;
        const vn = values.get(vid);
        if (vn?.kind === 'SplitPart' && rootSplitBase(vn.split) !== myRootBase) {
          // Only buries `part1Id` after `curStmt` if this other split chain also has values live beyond `curStmt`
          for (const otherRef of futureUncondRefs) {
            const on = values.get(otherRef);
            if (on?.kind === 'SplitPart' && rootSplitBase(on.split) === rootSplitBase(vn.split)) {
              hasOtherLiveSplitChainInStmt = true;
              break;
            }
          }
          if (hasOtherLiveSplitChainInStmt) break;
        }
      }
    }
    let part0SubSplit = false;
    for (const n of values.values()) {
      if (n.kind === 'Split' && n.input === part0Id) {
        part0SubSplit = true;
        break;
      }
    }
    if (!part0SubSplit && !hasOtherLiveSplitChainInStmt) {
      return undefined;
    }
  }

  // 5. If `part0Id` is NOT directly consumed by a pure `Require` here, chain eagerly
  //    when the downstream split is needed soon; defer when far away (>= 5 statements)
  //    to avoid bloating stack depth across a long gap.
  if (nextChainDist <= 4) {
    return chainTarget;
  }

  return undefined;
}
