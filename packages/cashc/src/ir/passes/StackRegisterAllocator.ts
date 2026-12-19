import { BytesType, PrimitiveType } from '@cashscript/utils';
import { getNodeOperands, IRBlock, IRNode, IRStatement, ValueId } from '../CashIR.js';

const ANON = -1;

export interface HotPromotionContext {
  mainStack: ValueId[];
  stmts: IRStatement[];
  curIdx: number;
  preMat: ValueId[][];
  liveAfter: Set<ValueId>[];
  liveOut: Set<ValueId>;
  controlFlowDepth: number;
  values: Map<ValueId, IRNode>;
  splitParts: Map<ValueId, { part0?: ValueId; part1?: ValueId }>;
  pendingSizeChecks: Map<ValueId, number>;
  availableNow: Set<ValueId>;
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
    if (depth === 1 || depth === 2) return 100; // OP_SWAP / OP_ROT (pushedBytes = 0)
    return 201 + itemLen + depth; // OP_N OP_ROLL (push + op + len + depth)
  }
  if (depth === 0 || depth === 1) return 100 + itemLen; // OP_DUP / OP_OVER
  return 201 + itemLen; // OP_N OP_PICK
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

function countExprReadsWithAvail(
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
      const splitNode = values.get(node.split);
      if (splitNode?.kind === 'Split') {
        for (const [k, v] of walk(splitNode.input)) res.set(k, (res.get(k) ?? 0) + v);
        for (const [k, v] of walk(splitNode.index)) res.set(k, (res.get(k) ?? 0) + v);
      }
      memo.set(id, res);
      return res;
    }
    if (node.kind === 'CallPart') {
      const callNode = values.get(node.call);
      if (callNode?.kind === 'UserCall') {
        for (const a of callNode.args) {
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
    if (s.kind === 'Require') countExprReadsWithAvail(s.condition, avail, values, out);
    else if (s.kind === 'TimeCheck') countExprReadsWithAvail(s.value, avail, values, out);
    else if (s.kind === 'ParamSizeCheck') {
      if (avail.has(s.param)) out.set(s.param, (out.get(s.param) ?? 0) + 1);
    } else if (s.kind === 'KeepAlive') countExprReadsWithAvail(s.value, avail, values, out);
    else if (s.kind === 'UserCallStmt') {
      for (const a of s.args) countExprReadsWithAvail(a, avail, values, out);
    } else if (s.kind === 'Return') {
      for (const v of s.values) countExprReadsWithAvail(v, avail, values, out);
    } else if (s.kind === 'Branch') {
      countExprReadsWithAvail(s.condition, avail, values, out);
      countBlockReads(s.thenBlock, avail, values, out);
      if (s.elseBlock) countBlockReads(s.elseBlock, avail, values, out);
      for (const p of s.phis) {
        countExprReadsWithAvail(p.thenVal, avail, values, out);
        countExprReadsWithAvail(p.elseVal, avail, values, out);
      }
    }
  }
}

/**
 * Evaluates whether promoting a deep, hot stack item (`idx >= 2`) to depth 0 via `OP_ROT` /
 * `OP_N OP_ROLL` strictly reduces both bytecode size AND worst-case BCH-2026 VM opCost across
 * the remaining statements in the block.
 *
 * Returns the best stack index to promote, or `-1` if no promotion is strictly profitable.
 */
export function selectHotStackPromotion(ctx: HotPromotionContext): number {
  const { mainStack, stmts, curIdx, preMat, liveAfter, liveOut, controlFlowDepth, values, splitParts, pendingSizeChecks } =
    ctx;
  if (mainStack.length < 3) return -1;

  interface StmtAccessInfo {
    stmt: IRStatement;
    preMatReads: Map<ValueId, number>;
    preMatPushed: ValueId[];
    reads: Map<ValueId, number>;
    thenReads?: Map<ValueId, number>;
    elseReads?: Map<ValueId, number>;
    phiPushed: ValueId[];
    liveAfterSet: Set<ValueId>;
  }

  const avail = new Set<ValueId>(ctx.availableNow);
  const window: StmtAccessInfo[] = [];
  const maxIdx = Math.min(mainStack.length - 1, 16);

  for (let j = curIdx; j < stmts.length; j += 1) {
    const s = stmts[j];
    if (s.kind === 'Loop' || s.kind === 'Return' || s.kind === 'Log') break;

    const preMatReads = new Map<ValueId, number>();
    const preMatPushed: ValueId[] = [];
    if (j > curIdx && preMat[j].length > 0) {
      for (const mId of preMat[j]) {
        const mNode = values.get(mId);
        if (!mNode) continue;
        if (mNode.kind === 'SplitPart') {
          const sn = values.get(mNode.split);
          if (sn?.kind === 'Split') {
            countExprReadsWithAvail(sn.input, avail, values, preMatReads);
            countExprReadsWithAvail(sn.index, avail, values, preMatReads);
          }
          const pair = splitParts.get(mNode.split);
          if (pair?.part0 !== undefined && !avail.has(pair.part0)) {
            avail.add(pair.part0);
            preMatPushed.push(pair.part0);
          }
          if (pair?.part1 !== undefined && !avail.has(pair.part1)) {
            avail.add(pair.part1);
            preMatPushed.push(pair.part1);
          }
        } else {
          for (const opId of getNodeOperands(mNode)) {
            countExprReadsWithAvail(opId, avail, values, preMatReads);
          }
          if (!avail.has(mId)) {
            avail.add(mId);
            preMatPushed.push(mId);
          }
        }
      }
    }

    const reads = new Map<ValueId, number>();
    let thenReads: Map<ValueId, number> | undefined;
    let elseReads: Map<ValueId, number> | undefined;
    const phiPushed: ValueId[] = [];

    if (s.kind === 'Require') {
      countExprReadsWithAvail(s.condition, avail, values, reads);
    } else if (s.kind === 'TimeCheck') {
      countExprReadsWithAvail(s.value, avail, values, reads);
    } else if (s.kind === 'ParamSizeCheck') {
      if (avail.has(s.param)) reads.set(s.param, 1);
    } else if (s.kind === 'KeepAlive') {
      countExprReadsWithAvail(s.value, avail, values, reads);
    } else if (s.kind === 'UserCallStmt') {
      for (const a of s.args) countExprReadsWithAvail(a, avail, values, reads);
    } else if (s.kind === 'Branch') {
      countExprReadsWithAvail(s.condition, avail, values, reads);
      // Only look inside small straight-line branch arms where inner preMats won't bury promoted values
      const simpleArm = (blk: IRBlock | undefined): boolean =>
        blk !== undefined && blk.statements.length <= 4 && blk.statements.every((bs) => bs.kind === 'Require');
      if (simpleArm(s.thenBlock) && (!s.elseBlock || simpleArm(s.elseBlock))) {
        thenReads = new Map<ValueId, number>();
        countBlockReads(s.thenBlock, avail, values, thenReads);
        for (const p of s.phis) {
          if (liveAfter[j].has(p.id)) {
            countExprReadsWithAvail(p.thenVal, avail, values, thenReads);
            phiPushed.push(p.id);
            avail.add(p.id);
          }
        }
        if (s.elseBlock) {
          elseReads = new Map<ValueId, number>();
          countBlockReads(s.elseBlock, avail, values, elseReads);
          for (const p of s.phis) {
            if (liveAfter[j].has(p.id)) {
              countExprReadsWithAvail(p.elseVal, avail, values, elseReads);
            }
          }
        }
      } else {
        window.push({
          stmt: s,
          preMatReads,
          preMatPushed,
          reads,
          phiPushed,
          liveAfterSet: liveAfter[j],
        });
        break;
      }
    }

    window.push({
      stmt: s,
      preMatReads,
      preMatPushed,
      reads,
      thenReads,
      elseReads,
      phiPushed,
      liveAfterSet: liveAfter[j],
    });
  }

  if (window.length === 0) return -1;

  const trackedSet = new Set<ValueId>(mainStack.filter((id) => id !== ANON));
  const itemLenCache = new Map<ValueId, number>();
  for (const id of trackedSet) {
    itemLenCache.set(id, estimateMaxItemBytes(id, values));
  }

  let bestIdx = -1;
  let bestByteGain = 0;
  let bestOpGain = 0;

  for (let idx = 2; idx <= maxIdx; idx += 1) {
    const candId = mainStack[idx];
    if (candId === ANON || pendingSizeChecks.has(candId)) continue;

    // Only promote at the statement where `candId` is actually used (never speculatively
    // ahead of unrelated statements, which would only add +1 depth tax to their operands).
    const usedNow =
      (window[0].reads.get(candId) ?? 0) + (window[0].thenReads?.get(candId) ?? 0) + (window[0].elseReads?.get(candId) ?? 0);
    if (usedNow === 0) continue;

    let totalCandReads = 0;
    for (const w of window) {
      totalCandReads += w.preMatReads.get(candId) ?? 0;
      totalCandReads += w.reads.get(candId) ?? 0;
      totalCandReads += w.thenReads?.get(candId) ?? 0;
      totalCandReads += w.elseReads?.get(candId) ?? 0;
    }
    if (totalCandReads < (idx === 2 ? 2 : 3)) continue;

    // Never break a ready [0, 1] pair when both top slots are read in the current statement
    // (would destroy 1-byte OP_2DUP / OP_2SWAP / OP_TUCK opportunities).
    if ((window[0].reads.get(mainStack[0]) ?? 0) > 0 && (window[0].reads.get(mainStack[1]) ?? 0) > 0) {
      continue;
    }

    const candLen = itemLenCache.get(candId) ?? 32;
    const promoteBytes = idx === 2 ? 1 : 2;
    const promoteOp = idx === 2 ? 100 : 201 + candLen + idx;

    const exitAlignPenaltyBytes = controlFlowDepth > 0 && liveOut.has(candId) ? 2 : 0;
    const exitAlignPenaltyOp = controlFlowDepth > 0 && liveOut.has(candId) ? 201 + candLen + idx : 0;

    const s0 = [...mainStack];
    const s1 = [candId, ...mainStack.slice(0, idx), ...mainStack.slice(idx + 1)];

    let byteDelta = promoteBytes + exitAlignPenaltyBytes;
    let worstOpDelta = promoteOp + exitAlignPenaltyOp;

    const scoreMap = (
      map: Map<ValueId, number>,
      liveAfterSet: Set<ValueId>,
      canRollLast: boolean,
    ): { bytes: number; op: number } => {
      let db = 0;
      let dop = 0;
      for (const [vid, cnt] of map) {
        if (!trackedSet.has(vid)) continue;
        const d0 = s0.indexOf(vid);
        const d1 = s1.indexOf(vid);
        if (d0 === -1 || d1 === -1 || d0 === d1) continue;
        const len = itemLenCache.get(vid) ?? 32;
        const lastIsRoll = canRollLast && !liveAfterSet.has(vid);
        const pickCnt = lastIsRoll ? cnt - 1 : cnt;
        if (pickCnt > 0) {
          // Conservative: when an expression reads multiple values, intermediate results can
          // push depth 1 to depth 2 during evaluation; only count PICK savings reliably when d1 === 0,
          // while conservatively charging PICK penalties whenever d0 <= 1 && d1 >= 2!
          const b0 = accessBytes(d0, false);
          const b1 = vid === candId && d1 === 1 && map.size > 1 ? 2 : accessBytes(d1, false);
          const o0 = accessOpCost(d0, false, len);
          const o1 = vid === candId && d1 === 1 && map.size > 1 ? 201 + len : accessOpCost(d1, false, len);
          db += pickCnt * (b1 - b0);
          dop += pickCnt * (o1 - o0);
        }
        if (lastIsRoll) {
          db += accessBytes(d1, true) - accessBytes(d0, true);
          dop += accessOpCost(d1, true, len) - accessOpCost(d0, true, len);
        }
      }
      return { bytes: db, op: dop };
    };

    for (const w of window) {
      for (const pId of w.preMatPushed) {
        s0.unshift(pId);
        s1.unshift(pId);
      }

      const isBranch = w.stmt.kind === 'Branch';
      const mainScore = scoreMap(w.reads, w.liveAfterSet, !isBranch);
      byteDelta += mainScore.bytes;
      worstOpDelta += mainScore.op;

      if (isBranch) {
        const thenScore = w.thenReads ? scoreMap(w.thenReads, w.liveAfterSet, false) : { bytes: 0, op: 0 };
        const elseScore = w.elseReads ? scoreMap(w.elseReads, w.liveAfterSet, false) : { bytes: 0, op: 0 };
        byteDelta += thenScore.bytes + elseScore.bytes;
        worstOpDelta += Math.max(thenScore.op, elseScore.op);

        // Remove items dead after a two-sided branch (normalizeToValueList drops them)
        if (w.stmt.kind === 'Branch' && w.stmt.elseBlock) {
          for (let k = s0.length - 1; k >= 0; k -= 1) {
            if (!w.liveAfterSet.has(s0[k])) s0.splice(k, 1);
          }
          for (let k = s1.length - 1; k >= 0; k -= 1) {
            if (!w.liveAfterSet.has(s1[k])) s1.splice(k, 1);
          }
        }
        for (const pId of w.phiPushed) {
          s0.unshift(pId);
          s1.unshift(pId);
        }
      } else {
        for (const vid of w.reads.keys()) {
          if (!w.liveAfterSet.has(vid)) {
            const p0 = s0.indexOf(vid);
            if (p0 !== -1) s0.splice(p0, 1);
            const p1 = s1.indexOf(vid);
            if (p1 !== -1) s1.splice(p1, 1);
          }
        }
      }

      while (s0.length > 0 && !w.liveAfterSet.has(s0[0])) s0.shift();
      while (s1.length > 0 && !w.liveAfterSet.has(s1[0])) s1.shift();

      if (!s1.includes(candId)) break;
    }

    const byteGain = -byteDelta;
    const opGain = -worstOpDelta;
    if (byteGain >= 1 && opGain >= 0) {
      if (byteGain > bestByteGain || (byteGain === bestByteGain && opGain > bestOpGain)) {
        bestByteGain = byteGain;
        bestOpGain = opGain;
        bestIdx = idx;
      }
    }
  }

  return bestIdx;
}
