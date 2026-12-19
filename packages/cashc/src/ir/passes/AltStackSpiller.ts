import { BytesType, PrimitiveType } from '@cashscript/utils';
import { getNodeOperands, IRBlock, IRNode, IRStatement, ValueId } from '../CashIR.js';

const ANON = -1;

export interface AltSpillContext {
  mainStack: ValueId[];
  altStack: ValueId[];
  altBaseDepth: number;
  stmts: IRStatement[];
  curIdx: number;
  preMat: ValueId[][];
  liveAfter: Set<ValueId>[];
  values: Map<ValueId, IRNode>;
  splitParts: Map<ValueId, { part0?: ValueId; part1?: ValueId }>;
  pendingSizeChecks: Map<ValueId, number>;
  availableNow: Set<ValueId>;
  collectStmtAllRefs: (stmt: IRStatement, out: Set<ValueId>) => void;
}

function accessBytes(depth: number, isRoll: boolean): number {
  if (depth < 0) return 0;
  if (isRoll) {
    if (depth === 0) return 0;
    if (depth === 1 || depth === 2) return 1;
    if (depth <= 16) return 2;
    return 3;
  }
  if (depth === 0 || depth === 1) return 1;
  if (depth <= 16) return 2;
  return 3;
}

function accessOpCost(depth: number, isRoll: boolean, itemLen: number): number {
  if (depth < 0) return 0;
  if (isRoll) {
    if (depth === 0) return 0;
    if (depth === 1 || depth === 2) return 100;
    return 201 + itemLen + depth;
  }
  if (depth === 0 || depth === 1) return 100 + itemLen;
  return 201 + itemLen;
}

function estimateMaxItemBytes(id: ValueId, values: Map<ValueId, IRNode>): number {
  const node = values.get(id);
  if (!node) return 32;
  if (node.type === PrimitiveType.BOOL) return 1;
  if (node.type === PrimitiveType.INT) return 8;
  if (node.type instanceof BytesType) {
    if (node.type.bound !== undefined) return node.type.bound;
    return 40;
  }
  return 32;
}

function countExprReads(
  rootId: ValueId,
  avail: Set<ValueId>,
  values: Map<ValueId, IRNode>,
  out: Map<ValueId, number>,
): void {
  const memo = new Map<ValueId, Map<ValueId, number>>();
  const walk = (id: ValueId): Map<ValueId, number> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const res = new Map<ValueId, number>();
    if (avail.has(id)) {
      res.set(id, 1);
      memo.set(id, res);
      return res;
    }
    const node = values.get(id);
    if (!node) {
      memo.set(id, res);
      return res;
    }
    if (node.kind === 'SplitPart') {
      const sn = values.get(node.split);
      if (sn?.kind === 'Split') {
        for (const [k, v] of walk(sn.input)) res.set(k, (res.get(k) ?? 0) + v);
        for (const [k, v] of walk(sn.index)) res.set(k, (res.get(k) ?? 0) + v);
      }
      memo.set(id, res);
      return res;
    }
    if (node.kind === 'CallPart') {
      const cn = values.get(node.call);
      if (cn?.kind === 'UserCall') {
        for (const a of cn.args) {
          for (const [k, v] of walk(a)) res.set(k, (res.get(k) ?? 0) + v);
        }
      }
      memo.set(id, res);
      return res;
    }
    for (const opId of getNodeOperands(node)) {
      for (const [k, v] of walk(opId)) res.set(k, (res.get(k) ?? 0) + v);
    }
    memo.set(id, res);
    return res;
  };
  for (const [k, v] of walk(rootId)) {
    out.set(k, (out.get(k) ?? 0) + v);
  }
}

function countBlockReads(
  block: IRBlock,
  avail: Set<ValueId>,
  values: Map<ValueId, IRNode>,
  out: Map<ValueId, number>,
): void {
  for (const s of block.statements) {
    if (s.kind === 'Require') countExprReads(s.condition, avail, values, out);
    else if (s.kind === 'TimeCheck') countExprReads(s.value, avail, values, out);
    else if (s.kind === 'ParamSizeCheck') {
      if (avail.has(s.param)) out.set(s.param, (out.get(s.param) ?? 0) + 1);
    } else if (s.kind === 'KeepAlive') countExprReads(s.value, avail, values, out);
    else if (s.kind === 'UserCallStmt') {
      for (const a of s.args) countExprReads(a, avail, values, out);
    } else if (s.kind === 'Return') {
      for (const v of s.values) countExprReads(v, avail, values, out);
    } else if (s.kind === 'Branch') {
      countExprReads(s.condition, avail, values, out);
      countBlockReads(s.thenBlock, avail, values, out);
      if (s.elseBlock) countBlockReads(s.elseBlock, avail, values, out);
      for (const p of s.phis) {
        countExprReads(p.thenVal, avail, values, out);
        countExprReads(p.elseVal, avail, values, out);
      }
    }
  }
}

/**
 * Exact byte- & BCH-2026 VM opCost-gated cold-value altstack spilling for `mainStack[0]`.
 *
 * Parks `topId = mainStack[0]` onto `altStack` (`OP_TOALTSTACK` = 1B / 100 opCost;
 * `OP_FROMALTSTACK` = 1B / 100 + len opCost) when:
 * - `topId` is NOT read in `stmts[curIdx]` and is next needed at `nextUseIdx >= curIdx + 1`,
 * - LIFO order with any already-parked altstack items is strictly respected, and
 * - simulating the intervening span (`curIdx .. nextUseIdx`) shows STRICTLY positive net
 *   byte savings AND non-increasing worst-case opCost (including both depth savings on
 *   deeper items AND avoiding `topId` itself being buried by intervening pushes!).
 */
export function shouldParkTopOnAltStack(ctx: AltSpillContext): boolean {
  const { mainStack, altStack, altBaseDepth, stmts, curIdx, preMat, liveAfter, values, splitParts, pendingSizeChecks } = ctx;
  if (mainStack.length < 2) return false;
  const topId = mainStack[0];
  if (topId === ANON || pendingSizeChecks.has(topId)) return false;

  const avail = new Set<ValueId>(ctx.availableNow);

  const stmtDirectRefs = (stmtIdx: number, curAvail: Set<ValueId>): Map<ValueId, number> => {
    const s = stmts[stmtIdx];
    const m = new Map<ValueId, number>();
    if (s.kind === 'Require') countExprReads(s.condition, curAvail, values, m);
    else if (s.kind === 'TimeCheck') countExprReads(s.value, curAvail, values, m);
    else if (s.kind === 'ParamSizeCheck') {
      if (curAvail.has(s.param)) m.set(s.param, 1);
    } else if (s.kind === 'KeepAlive') countExprReads(s.value, curAvail, values, m);
    else if (s.kind === 'UserCallStmt') {
      for (const a of s.args) countExprReads(a, curAvail, values, m);
    } else if (s.kind === 'Branch') {
      countExprReads(s.condition, curAvail, values, m);
    }
    return m;
  };

  // Must not be used in current statement
  const curAllRefs = new Set<ValueId>();
  ctx.collectStmtAllRefs(stmts[curIdx], curAllRefs);
  if (curAllRefs.has(topId)) return false;

  // Find first statement `nextUseIdx > curIdx` that references `topId` (or hits Loop/Return/Log/tail-branch)
  let nextUseIdx = -1;
  let nextUseIsBranch = false;
  for (let j = curIdx + 1; j < stmts.length; j += 1) {
    const s = stmts[j];
    if (s.kind === 'Loop' || s.kind === 'Return' || s.kind === 'Log') {
      // At Loop/Return/Log altstack is restored before the statement anyway
      break;
    }
    const refsJ = new Set<ValueId>();
    ctx.collectStmtAllRefs(s, refsJ);
    if (refsJ.has(topId)) {
      nextUseIdx = j;
      nextUseIsBranch = s.kind === 'Branch';
      break;
    }
  }

  // Must have a concrete future use in this block (not just live-out into an outer return/loop
  // where restoreAltToBase would unconditionally pop it without knowing its consumer)
  if (nextUseIdx === -1) return false;
  // Don't park if the very next use is inside a Branch (scheduleBranch would have to restore it before OP_IF)
  // unless there is at least 1 intervening statement before that Branch!
  if (nextUseIsBranch && nextUseIdx === curIdx + 1) return false;

  // Enforce strict LIFO order with existing user-parked altStack items (above altBaseDepth)
  const activeAltCount = altStack.length - altBaseDepth;
  if (activeAltCount > 0) {
    const altTop = altStack[0];
    let altTopUse = -1;
    for (let j = curIdx + 1; j < stmts.length; j += 1) {
      const s = stmts[j];
      if (s.kind === 'Loop' || s.kind === 'Return' || s.kind === 'Log') break;
      const refsJ = new Set<ValueId>();
      ctx.collectStmtAllRefs(s, refsJ);
      if (refsJ.has(altTop)) {
        altTopUse = j;
        break;
      }
    }
    if (altTopUse === -1 || nextUseIdx >= altTopUse) return false;
  }

  // Simulate shadow stacks S0 (keep topId on mainStack) vs S1 (park topId on altStack)
  // across `curIdx .. nextUseIdx - 1`, then account for restoring `topId` at `nextUseIdx`!
  const s0 = [...mainStack];
  const s1 = mainStack.slice(1);
  const trackedSet = new Set<ValueId>(mainStack.filter((id) => id !== ANON));
  const lenCache = new Map<ValueId, number>();
  for (const id of trackedSet) {
    lenCache.set(id, estimateMaxItemBytes(id, values));
  }

  const topLen = lenCache.get(topId) ?? 32;
  // Cost of OP_TOALTSTACK (1B, 100 opCost) + OP_FROMALTSTACK (1B, 100 + topLen opCost)
  let byteDelta = 2;
  let worstOpDelta = 200 + topLen;

  const scoreReads = (
    map: Map<ValueId, number>,
    liveAfterSet: Set<ValueId>,
    canRollLast: boolean,
  ): { bytes: number; op: number } => {
    let db = 0;
    let dop = 0;
    for (const [vid, cnt] of map) {
      if (!trackedSet.has(vid) || vid === topId) continue;
      const d0 = s0.indexOf(vid);
      const d1 = s1.indexOf(vid);
      if (d0 === -1 || d1 === -1 || d0 === d1) continue;
      const len = lenCache.get(vid) ?? 32;
      const lastIsRoll = canRollLast && !liveAfterSet.has(vid);
      const pickCnt = lastIsRoll ? cnt - 1 : cnt;
      if (pickCnt > 0) {
        db += pickCnt * (accessBytes(d1, false) - accessBytes(d0, false));
        dop += pickCnt * (accessOpCost(d1, false, len) - accessOpCost(d0, false, len));
      }
      if (lastIsRoll) {
        db += accessBytes(d1, true) - accessBytes(d0, true);
        dop += accessOpCost(d1, true, len) - accessOpCost(d0, true, len);
      }
    }
    return { bytes: db, op: dop };
  };

  for (let j = curIdx; j < nextUseIdx; j += 1) {
    const s = stmts[j];
    if (j > curIdx && preMat[j].length > 0) {
      for (const mId of preMat[j]) {
        const mNode = values.get(mId);
        if (!mNode) continue;
        // Score reads performed by `mId` itself before pushing its output(s)!
        const pmReads = new Map<ValueId, number>();
        if (mNode.kind === 'SplitPart') {
          const sn = values.get(mNode.split);
          if (sn?.kind === 'Split') {
            countExprReads(sn.input, avail, values, pmReads);
            countExprReads(sn.index, avail, values, pmReads);
          }
        } else if (mNode.kind === 'CallPart') {
          const cn = values.get(mNode.call);
          if (cn?.kind === 'UserCall') {
            for (const a of cn.args) countExprReads(a, avail, values, pmReads);
          }
        } else {
          for (const opId of getNodeOperands(mNode)) {
            countExprReads(opId, avail, values, pmReads);
          }
        }
        if (pmReads.size > 0) {
          const pmScore = scoreReads(pmReads, liveAfter[j], true);
          byteDelta += pmScore.bytes;
          worstOpDelta += pmScore.op;
          for (const vid of pmReads.keys()) {
            if (!liveAfter[j].has(vid)) {
              const p0 = s0.indexOf(vid);
              if (p0 !== -1) s0.splice(p0, 1);
              const p1 = s1.indexOf(vid);
              if (p1 !== -1) s1.splice(p1, 1);
            }
          }
        }

        if (mNode.kind === 'SplitPart') {
          const pair = splitParts.get(mNode.split);
          if (pair?.part0 !== undefined && !avail.has(pair.part0)) {
            avail.add(pair.part0);
            s0.unshift(pair.part0);
            s1.unshift(pair.part0);
          }
          if (pair?.part1 !== undefined && !avail.has(pair.part1)) {
            avail.add(pair.part1);
            s0.unshift(pair.part1);
            s1.unshift(pair.part1);
          }
        } else if (!avail.has(mId)) {
          avail.add(mId);
          s0.unshift(mId);
          s1.unshift(mId);
        }
      }
    }

    const reads = stmtDirectRefs(j, avail);
    const isBranch = s.kind === 'Branch';
    const mainScore = scoreReads(reads, liveAfter[j], !isBranch);
    byteDelta += mainScore.bytes;
    worstOpDelta += mainScore.op;

    if (isBranch) {
      const thenReads = new Map<ValueId, number>();
      countBlockReads(s.thenBlock, avail, values, thenReads);
      for (const p of s.phis) {
        if (liveAfter[j].has(p.id)) countExprReads(p.thenVal, avail, values, thenReads);
      }
      const thenScore = scoreReads(thenReads, liveAfter[j], false);
      let elseScore = { bytes: 0, op: 0 };
      if (s.elseBlock) {
        const elseReads = new Map<ValueId, number>();
        countBlockReads(s.elseBlock, avail, values, elseReads);
        for (const p of s.phis) {
          if (liveAfter[j].has(p.id)) countExprReads(p.elseVal, avail, values, elseReads);
        }
        elseScore = scoreReads(elseReads, liveAfter[j], false);
      }
      byteDelta += thenScore.bytes + elseScore.bytes;
      worstOpDelta += Math.max(thenScore.op, elseScore.op);

      if (s.elseBlock) {
        for (let k = s0.length - 1; k >= 0; k -= 1) {
          if (!liveAfter[j].has(s0[k])) s0.splice(k, 1);
        }
        for (let k = s1.length - 1; k >= 0; k -= 1) {
          if (!liveAfter[j].has(s1[k])) s1.splice(k, 1);
        }
      }
      for (const p of s.phis) {
        if (liveAfter[j].has(p.id)) {
          avail.add(p.id);
          s0.unshift(p.id);
          s1.unshift(p.id);
        }
      }
    } else {
      for (const vid of reads.keys()) {
        if (!liveAfter[j].has(vid)) {
          const p0 = s0.indexOf(vid);
          if (p0 !== -1) s0.splice(p0, 1);
          const p1 = s1.indexOf(vid);
          if (p1 !== -1) s1.splice(p1, 1);
        }
      }
    }

    while (s0.length > 0 && !liveAfter[j].has(s0[0])) s0.shift();
    while (s1.length > 0 && !liveAfter[j].has(s1[0])) s1.shift();
  }

  // Push any preMat[nextUseIdx] onto s0 before measuring `topId`'s buried depth at `nextUseIdx`!
  if (preMat[nextUseIdx].length > 0) {
    for (const mId of preMat[nextUseIdx]) {
      const mNode = values.get(mId);
      if (!mNode) continue;
      if (mNode.kind === 'SplitPart') {
        const pair = splitParts.get(mNode.split);
        if (pair?.part0 !== undefined && !avail.has(pair.part0)) {
          avail.add(pair.part0);
          s0.unshift(pair.part0);
        }
        if (pair?.part1 !== undefined && !avail.has(pair.part1)) {
          avail.add(pair.part1);
          s0.unshift(pair.part1);
        }
      } else if (!avail.has(mId)) {
        avail.add(mId);
        s0.unshift(mId);
      }
    }
  }

  // Account for `topId`'s own access at `nextUseIdx`:
  // With altstack parking, `OP_FROMALTSTACK` places `topId` right at depth 0!
  // Without parking, `topId` sits at `buriedDepth = s0.indexOf(topId)`.
  const buriedDepth = s0.indexOf(topId);
  if (buriedDepth > 0 && !nextUseIsBranch) {
    const nextReads = stmtDirectRefs(nextUseIdx, avail);
    const cnt = nextReads.get(topId) ?? 0;
    const isFinalUse = cnt === 1 && !liveAfter[nextUseIdx].has(topId);
    if (isFinalUse) {
      byteDelta += 0 - accessBytes(buriedDepth, true);
      worstOpDelta += 0 - accessOpCost(buriedDepth, true, topLen);
    } else if (cnt >= 1) {
      const lastIsRoll = !liveAfter[nextUseIdx].has(topId);
      const pickCnt = lastIsRoll ? cnt - 1 : cnt;
      if (pickCnt > 0) {
        byteDelta += pickCnt * (accessBytes(0, false) - accessBytes(buriedDepth, false));
        worstOpDelta += pickCnt * (accessOpCost(0, false, topLen) - accessOpCost(buriedDepth, false, topLen));
      }
      if (lastIsRoll) {
        byteDelta += 0 - accessBytes(buriedDepth, true);
        worstOpDelta += 0 - accessOpCost(buriedDepth, true, topLen);
      }
    }
  }

  // Require strictly positive byte savings AND non-increasing worst-case opCost!
  return byteDelta <= -1 && worstOpDelta <= 0;
}
