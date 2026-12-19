import {
  BytesType,
  Op,
  optimiseBytecode,
  PositionHint,
  PrimitiveType,
  Script,
  scriptToBytecode,
  SingleLocationData,
} from '@cashscript/utils';
import { BinaryOperator, NullaryOperator, UnaryOperator } from '../../ast/Operator.js';
import {
  getNodeOperands,
  IRBlock,
  IRLoopPhi,
  IRLoopStmt,
  IRNode,
  isDeeplyTotal,
  isLocallyTotal,
  producesValidVmNumber,
  ValueId,
} from '../CashIR.js';

export interface LoopLayoutCandidate {
  mainPhis: IRLoopPhi[];
  altPhi?: IRLoopPhi;
  eagerAltUpdate?: boolean;
  outerLive: ValueId[];
}

export interface LoopLayoutScore {
  bodyOpCount: number;
  bodyBytes: number;
  totalBytes: number;
  totalOpCount: number;
}

function collectExprUses(
  exprId: ValueId,
  values: Map<ValueId, IRNode>,
  available: Set<ValueId>,
  counts: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): void {
  if (available.has(exprId)) {
    counts.set(exprId, (counts.get(exprId) ?? 0) + 1);
    return;
  }
  if (visited.has(exprId)) return;
  visited.add(exprId);
  const node = values.get(exprId);
  if (!node) return;
  for (const opId of getNodeOperands(node)) {
    collectExprUses(opId, values, available, counts, visited);
  }
}

function collectBlockUses(
  block: IRBlock,
  values: Map<ValueId, IRNode>,
  available: Set<ValueId>,
  counts: Map<ValueId, number>,
): void {
  for (const s of block.statements) {
    if (s.kind === 'Require') {
      collectExprUses(s.condition, values, available, counts);
    } else if (s.kind === 'TimeCheck' || s.kind === 'KeepAlive') {
      collectExprUses(s.value, values, available, counts);
    } else if (s.kind === 'ParamSizeCheck') {
      collectExprUses(s.param, values, available, counts);
    } else if (s.kind === 'Log') {
      for (const a of s.args) {
        if (a.kind === 'value') collectExprUses(a.value, values, available, counts);
      }
    } else if (s.kind === 'UserCallStmt') {
      for (const a of s.args) collectExprUses(a, values, available, counts);
    } else if (s.kind === 'Branch') {
      collectExprUses(s.condition, values, available, counts);
      collectBlockUses(s.thenBlock, values, available, counts);
      if (s.elseBlock) collectBlockUses(s.elseBlock, values, available, counts);
      for (const p of s.phis) {
        collectExprUses(p.thenVal, values, available, counts);
        collectExprUses(p.elseVal, values, available, counts);
      }
    } else if (s.kind === 'Loop') {
      for (const h of s.hoisted) collectExprUses(h, values, available, counts);
      for (const p of s.phis) {
        collectExprUses(p.initVal, values, available, counts);
        collectExprUses(p.nextVal, values, available, counts);
      }
      collectExprUses(s.condition, values, available, counts);
      collectBlockUses(s.body, values, available, counts);
    }
  }
}

function exprContainsId(
  exprId: ValueId,
  targetId: ValueId,
  values: Map<ValueId, IRNode>,
  visited = new Set<ValueId>(),
): boolean {
  if (exprId === targetId) return true;
  if (visited.has(exprId)) return false;
  visited.add(exprId);
  const node = values.get(exprId);
  if (!node) return false;
  for (const opId of getNodeOperands(node)) {
    if (exprContainsId(opId, targetId, values, visited)) return true;
  }
  return false;
}

function blockContainsId(block: IRBlock, targetId: ValueId, values: Map<ValueId, IRNode>): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Require' && exprContainsId(s.condition, targetId, values)) return true;
    if ((s.kind === 'TimeCheck' || s.kind === 'KeepAlive') && exprContainsId(s.value, targetId, values)) return true;
    if (s.kind === 'ParamSizeCheck' && s.param === targetId) return true;
    if (s.kind === 'Log' && s.args.some((a) => a.kind === 'value' && exprContainsId(a.value, targetId, values))) {
      return true;
    }
    if (s.kind === 'UserCallStmt' && s.args.some((a) => exprContainsId(a, targetId, values))) return true;
    if (s.kind === 'Branch') {
      if (exprContainsId(s.condition, targetId, values)) return true;
      if (blockContainsId(s.thenBlock, targetId, values)) return true;
      if (s.elseBlock && blockContainsId(s.elseBlock, targetId, values)) return true;
      for (const p of s.phis) {
        if (exprContainsId(p.thenVal, targetId, values) || exprContainsId(p.elseVal, targetId, values)) return true;
      }
    }
    if (s.kind === 'Loop') {
      if (s.hoisted.some((h) => exprContainsId(h, targetId, values))) return true;
      if (exprContainsId(s.condition, targetId, values)) return true;
      for (const p of s.phis) {
        if (exprContainsId(p.initVal, targetId, values) || exprContainsId(p.nextVal, targetId, values)) return true;
      }
      if (blockContainsId(s.body, targetId, values)) return true;
    }
  }
  return false;
}

/**
 * Checks whether a loop phi `phi` can safely reside on the altstack across the loop body:
 * - `phi.id` is NOT read inside `stmt.condition`, `stmt.body`, or any other phi's `nextVal`
 * - `phi.nextVal` is NOT read inside `stmt.condition` (so condition doesn't need to pop altstack)
 * - `phi.nextVal` is a pure single-update expression referencing `phi.id`
 */
export function isAltPhiAccumulatorCandidate(stmt: IRLoopStmt, phi: IRLoopPhi, values: Map<ValueId, IRNode>): boolean {
  if (exprContainsId(stmt.condition, phi.id, values)) return false;
  if (exprContainsId(stmt.condition, phi.nextVal, values)) return false;
  if (blockContainsId(stmt.body, phi.id, values)) return false;
  for (const other of stmt.phis) {
    if (other === phi) continue;
    if (exprContainsId(other.nextVal, phi.id, values)) return false;
    if (exprContainsId(other.nextVal, phi.nextVal, values)) return false;
  }
  // Ensure `phi.nextVal` actually depends on `phi.id` (true accumulator update)
  if (!exprContainsId(phi.nextVal, phi.id, values)) return false;
  return true;
}

function permutePhis(phis: IRLoopPhi[], maxPerms: number): IRLoopPhi[][] {
  const n = phis.length;
  if (n <= 1) return [phis];

  const results: IRLoopPhi[][] = [];
  const used = new Array<boolean>(n).fill(false);
  const cur: IRLoopPhi[] = [];

  const dfs = (): void => {
    if (results.length >= maxPerms) return;
    if (cur.length === n) {
      results.push([...cur]);
      return;
    }
    for (let i = 0; i < n; i += 1) {
      if (used[i]) continue;
      used[i] = true;
      cur.push(phis[i]);
      dfs();
      cur.pop();
      used[i] = false;
      if (results.length >= maxPerms) return;
    }
  };

  dfs();
  return results;
}

function promoteIdsToFront(outerLive: ValueId[], front: ValueId[]): ValueId[] {
  const frontSet = new Set<ValueId>(front);
  return [...front, ...outerLive.filter((id) => !frontSet.has(id))];
}

function candidateKey(c: LoopLayoutCandidate): string {
  const mp = c.mainPhis.map((p) => p.id).join(',');
  const ap = c.altPhi ? `${c.altPhi.id}${c.eagerAltUpdate ? '!' : ''}` : '-';
  const ol = c.outerLive.join(',');
  return `${mp}|${ap}|${ol}`;
}

function isProvablyBoundedSmallInt(values: Map<ValueId, IRNode>, id: ValueId, depth = 0): boolean {
  if (depth > 4) return false;
  const n = values.get(id);
  if (!n || !producesValidVmNumber(n)) return false;
  switch (n.kind) {
    case 'Const':
      return n.value.kind === 'int' && n.value.value >= -(1n << 63n) + 1n && n.value.value <= (1n << 63n) - 1n;
    case 'Introspect':
      return (
        n.op === NullaryOperator.INPUT_INDEX ||
        n.op === NullaryOperator.INPUT_COUNT ||
        n.op === NullaryOperator.OUTPUT_COUNT ||
        n.op === NullaryOperator.VERSION ||
        n.op === NullaryOperator.LOCKTIME ||
        n.op === UnaryOperator.INPUT_VALUE ||
        n.op === UnaryOperator.INPUT_OUTPOINT_INDEX ||
        n.op === UnaryOperator.INPUT_SEQUENCE_NUMBER ||
        n.op === UnaryOperator.OUTPUT_VALUE ||
        n.op === UnaryOperator.INPUT_TOKEN_AMOUNT ||
        n.op === UnaryOperator.OUTPUT_TOKEN_AMOUNT
      );
    case 'Unary':
      return (
        n.op === UnaryOperator.SIZE ||
        (n.op === UnaryOperator.NEGATE && isProvablyBoundedSmallInt(values, n.operand, depth + 1))
      );
    case 'Cast':
      if (!n.isUnsafe && n.from instanceof BytesType && n.to === PrimitiveType.INT) {
        const src = values.get(n.operand);
        if (src?.kind === 'SplitPart') {
          const sp = values.get(src.split);
          if (sp?.kind === 'Split' && src.part === 0) {
            const idx = values.get(sp.index);
            return idx?.kind === 'Const' && idx.value.kind === 'int' && idx.value.value >= 0n && idx.value.value <= 1000n;
          }
        }
      }
      return false;
    case 'Binary':
      if (n.numeric && (n.op === BinaryOperator.PLUS || n.op === BinaryOperator.MINUS)) {
        return isProvablyBoundedSmallInt(values, n.left, depth + 1) && isProvablyBoundedSmallInt(values, n.right, depth + 1);
      }
      return false;
    default:
      return false;
  }
}

function canEagerUpdateAltPhiBeforeLastRequire(
  stmt: IRLoopStmt,
  altPhi: IRLoopPhi,
  values: Map<ValueId, IRNode>,
  insideAvail: Set<ValueId>,
): boolean {
  const stmts = stmt.body.statements;
  if (stmts.length === 0) return false;
  const lastStmt = stmts[stmts.length - 1];
  if (lastStmt.kind !== 'Require') return false;

  // Check `altPhi.nextVal` is a Binary op combining `altPhi.id` with a single body-computed delta
  const nextNode = values.get(altPhi.nextVal);
  if (!nextNode || nextNode.kind !== 'Binary') return false;
  let deltaId: ValueId | undefined;
  if (nextNode.left === altPhi.id && !exprContainsId(nextNode.right, altPhi.id, values)) {
    deltaId = nextNode.right;
  } else if (nextNode.right === altPhi.id && !exprContainsId(nextNode.left, altPhi.id, values)) {
    deltaId = nextNode.left;
  }
  if (deltaId === undefined || insideAvail.has(deltaId)) return false;

  // Ensure `altPhi.nextVal` itself cannot trap before `lastStmt` (e.g., `acc / delta`, unbounded `OP_ADD` overflow, `OP_CAT`)
  const nextIsSafe =
    isLocallyTotal(values, nextNode) ||
    (nextNode.numeric &&
      (nextNode.op === BinaryOperator.PLUS || nextNode.op === BinaryOperator.MINUS) &&
      isProvablyBoundedSmallInt(values, altPhi.initVal) &&
      isProvablyBoundedSmallInt(values, deltaId));
  if (!nextIsSafe) return false;

  // If `lastStmt` carries a custom error message, also ensure evaluating `deltaId` eagerly cannot trap before `lastStmt`
  if (lastStmt.message !== undefined && lastStmt.message.length > 0 && !isDeeplyTotal(values, deltaId)) {
    return false;
  }

  // Profitable iff the last Require ALSO reads `deltaId` (so eager update frees `deltaId` to be consumed!)
  if (!exprContainsId(lastStmt.condition, deltaId, values)) return false;

  // Ensure `deltaId` is not needed by other phis' nextVal or condition
  if (exprContainsId(stmt.condition, deltaId, values)) return false;
  for (const other of stmt.phis) {
    if (other === altPhi) continue;
    if (exprContainsId(other.nextVal, deltaId, values)) return false;
  }
  return true;
}

/**
 * Generates bounded candidate loop header stack layouts:
 *  - Baseline default layout (phi order + existing single-phi outerLive promotion)
 *  - Exact phi permutations (all k! for k <= 4; bounded up to 48 for k == 5; rotations for k > 5)
 *  - Promotions of hottest loop-invariant `outerLive` items to front slots (unlocks OP_OVER / OP_2DUP)
 *  - Altstack-resident accumulator phi layouts (frees slot 1 for the hottest invariant!)
 */
export function generateLoopLayoutCandidates(
  stmt: IRLoopStmt,
  defaultPhis: IRLoopPhi[],
  baseOuterLive: ValueId[],
  values: Map<ValueId, IRNode>,
  insideAvail: Set<ValueId>,
  valueUseCounts?: Map<ValueId, number>,
): LoopLayoutCandidate[] {
  const loopBodyCounts = new Map<ValueId, number>();
  collectExprUses(stmt.condition, values, insideAvail, loopBodyCounts);
  collectBlockUses(stmt.body, values, insideAvail, loopBodyCounts);
  for (const p of defaultPhis) {
    collectExprUses(p.nextVal, values, insideAvail, loopBodyCounts);
  }

  // Rank outerLive items actually used inside the loop by loop reference count descending,
  // breaking ties by total function use count descending (prefers invariants also hot post-loop).
  const usedOuter = baseOuterLive
    .filter((id) => (loopBodyCounts.get(id) ?? 0) > 0)
    .sort((a, b) => {
      const diff = (loopBodyCounts.get(b) ?? 0) - (loopBodyCounts.get(a) ?? 0);
      if (diff !== 0) return diff;
      return (valueUseCounts?.get(b) ?? 0) - (valueUseCounts?.get(a) ?? 0);
    });

  // Build default outerLive (preserving existing single-phi promotion as candidate #0)
  const defaultOuter = [...baseOuterLive];
  if (defaultPhis.length === 1 && defaultOuter.length >= 2) {
    const curScore = loopBodyCounts.get(defaultOuter[0]) ?? 0;
    let bestIdx = -1;
    let bestScore = curScore;
    for (let idx = 1; idx < defaultOuter.length; idx += 1) {
      const c = loopBodyCounts.get(defaultOuter[idx]) ?? 0;
      if (c > bestScore) {
        bestScore = c;
        bestIdx = idx;
      }
    }
    if (bestIdx !== -1 && (curScore === 0 || bestScore >= curScore + 2)) {
      const [promoted] = defaultOuter.splice(bestIdx, 1);
      defaultOuter.unshift(promoted);
    }
  }

  const seen = new Set<string>();
  const candidates: LoopLayoutCandidate[] = [];
  const addCandidate = (c: LoopLayoutCandidate): void => {
    const key = candidateKey(c);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  // Candidate 0: baseline default
  addCandidate({ mainPhis: defaultPhis, outerLive: defaultOuter });

  // Also test un-promoted baseOuterLive if different (sometimes avoids pre-loop roll!)
  addCandidate({ mainPhis: defaultPhis, outerLive: baseOuterLive });

  // Build top outerLive ordering variants
  const outerVariants: ValueId[][] = [baseOuterLive];
  if (defaultOuter.some((v, i) => v !== baseOuterLive[i])) {
    outerVariants.push(defaultOuter);
  }
  const topUsed = usedOuter.slice(0, 4);
  for (const u of topUsed) {
    outerVariants.push(promoteIdsToFront(baseOuterLive, [u]));
  }
  // Top-2 outerLive pair promotions when at least 2 invariants are used
  if (topUsed.length >= 2 && defaultPhis.length <= 2) {
    const topPairPool = topUsed.slice(0, 3);
    for (let i = 0; i < topPairPool.length; i += 1) {
      for (let j = 0; j < topPairPool.length; j += 1) {
        if (i === j) continue;
        outerVariants.push(promoteIdsToFront(baseOuterLive, [topPairPool[i], topPairPool[j]]));
      }
    }
  }

  // Deduplicate outerVariants
  const uniqueOuter: ValueId[][] = [];
  const seenOuter = new Set<string>();
  for (const ov of outerVariants) {
    const k = ov.join(',');
    if (!seenOuter.has(k)) {
      seenOuter.add(k);
      uniqueOuter.push(ov);
    }
  }

  // 1. Phi permutations (exact for k <= 4, bounded for k == 5)
  const k = defaultPhis.length;
  const maxPerms = k <= 4 ? 24 : k === 5 ? 36 : 8;
  const phiPerms = permutePhis(defaultPhis, maxPerms);

  for (const perm of phiPerms) {
    addCandidate({ mainPhis: perm, outerLive: baseOuterLive });
    if (defaultOuter !== baseOuterLive) {
      addCandidate({ mainPhis: perm, outerLive: defaultOuter });
    }
  }

  // Combine default phi order (and top 2 phi orders) with all outerLive variants
  const topPhiOrders = phiPerms.slice(0, Math.min(phiPerms.length, k <= 2 ? 2 : 3));
  for (const perm of topPhiOrders) {
    for (const ov of uniqueOuter) {
      addCandidate({ mainPhis: perm, outerLive: ov });
    }
  }

  // 2. Altstack-resident accumulator phi layouts
  if (k >= 2 && k <= 4 && baseOuterLive.length >= 1) {
    for (const phi of defaultPhis) {
      if (!isAltPhiAccumulatorCandidate(stmt, phi, values)) continue;
      const canEager = canEagerUpdateAltPhiBeforeLastRequire(stmt, phi, values, insideAvail);
      const remPhis = defaultPhis.filter((p) => p !== phi);
      const remPerms = permutePhis(remPhis, 6);
      for (const rPerm of remPerms) {
        for (const ov of uniqueOuter.slice(0, 6)) {
          addCandidate({ mainPhis: rPerm, altPhi: phi, outerLive: ov });
          if (canEager) {
            addCandidate({ mainPhis: rPerm, altPhi: phi, eagerAltUpdate: true, outerLive: ov });
          }
        }
      }
    }
  }

  return candidates;
}

const DUMMY_LOC: SingleLocationData = {
  location: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
  positionHint: PositionHint.START,
};

/**
 * Scores a candidate loop's emitted script slice (entry setup + OP_BEGIN..OP_UNTIL + exit pop)
 * after running the real peephole bytecode optimizer.
 */
export function scoreLoopScript(rawSlice: Script): LoopLayoutScore {
  const dummyLocs = new Array<SingleLocationData>(rawSlice.length).fill(DUMMY_LOC);
  const opt = optimiseBytecode(rawSlice, dummyLocs, [], [], [], [], 0).script;
  const totalBytes = scriptToBytecode(opt).length;
  const totalOpCount = opt.length;

  let beginIdx = -1;
  let untilIdx = -1;
  let depth = 0;
  for (let i = 0; i < opt.length; i += 1) {
    if (opt[i] === Op.OP_BEGIN) {
      if (beginIdx === -1) beginIdx = i;
      depth += 1;
    } else if (opt[i] === Op.OP_UNTIL) {
      depth -= 1;
      if (depth === 0 && beginIdx !== -1) {
        untilIdx = i;
        break;
      }
    }
  }

  if (beginIdx === -1 || untilIdx === -1) {
    return {
      bodyOpCount: totalOpCount,
      bodyBytes: totalBytes,
      totalBytes,
      totalOpCount,
    };
  }

  const body = opt.slice(beginIdx, untilIdx + 1);
  return {
    bodyOpCount: body.length,
    bodyBytes: scriptToBytecode(body).length,
    totalBytes,
    totalOpCount,
  };
}

/**
 * Returns true if `candidate` strictly beats `best` without regressing total bytes past `baseline`.
 * Primary objective: minimize per-iteration loop-body opCount (BCH-2026 hot-loop opCost).
 * Guard: never allow total bytes to exceed `baseline.totalBytes` unless `candidate` saves >= 2 ops/iter
 * inside the loop body (at most +2 bytes total).
 */
export function isBetterLoopScore(candidate: LoopLayoutScore, best: LoopLayoutScore, baseline: LoopLayoutScore): boolean {
  const maxAllowedBytes = candidate.bodyOpCount <= baseline.bodyOpCount - 2 ? baseline.totalBytes + 2 : baseline.totalBytes;
  if (candidate.totalBytes > maxAllowedBytes) return false;

  if (candidate.bodyOpCount !== best.bodyOpCount) return candidate.bodyOpCount < best.bodyOpCount;
  if (candidate.totalBytes !== best.totalBytes) return candidate.totalBytes < best.totalBytes;
  if (candidate.bodyBytes !== best.bodyBytes) return candidate.bodyBytes < best.bodyBytes;
  return candidate.totalOpCount < best.totalOpCount;
}
