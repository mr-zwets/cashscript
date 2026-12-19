import { ValueId } from '../CashIR.js';

export type PermOp =
  | { kind: 'swap' }
  | { kind: 'rot' }
  | { kind: '2swap' }
  | { kind: '2rot' }
  | { kind: 'roll'; index: number };

export interface PermPlan {
  ops: PermOp[];
  bytes: number;
  opCost: number;
}

function opByteCost(op: PermOp): number {
  if (op.kind === 'roll') return op.index <= 16 ? 2 : 3;
  return 1;
}

function opVmCost(op: PermOp): number {
  if (op.kind === 'swap' || op.kind === 'rot' || op.kind === '2swap') return 100;
  if (op.kind === '2rot') return 116; // 100 + a.len + b.len (small int estimate)
  return 201 + 8 + op.index;
}

function applyPermOp(arr: number[], op: PermOp): number[] {
  const next = arr.slice();
  if (op.kind === 'swap') {
    [next[0], next[1]] = [next[1], next[0]];
  } else if (op.kind === 'rot') {
    const v = next[2];
    next[2] = next[1];
    next[1] = next[0];
    next[0] = v;
  } else if (op.kind === '2swap') {
    const [a, b, c, d] = next;
    next[0] = c;
    next[1] = d;
    next[2] = a;
    next[3] = b;
  } else if (op.kind === '2rot') {
    const [a, b, c, d, e, f] = next;
    next[0] = e;
    next[1] = f;
    next[2] = a;
    next[3] = b;
    next[4] = c;
    next[5] = d;
  } else {
    const [v] = next.splice(op.index, 1);
    next.unshift(v);
  }
  return next;
}

/**
 * Exact byte-optimal (and opCost-tie-broken) stack permutation planner for small prefixes
 * (`2 <= prefixLen <= 6`) using `OP_SWAP`, `OP_ROT`, `OP_2SWAP`, `OP_2ROT`, and `OP_N OP_ROLL`.
 *
 * Returns `undefined` if `prefixLen > 6` (caller falls back to suffix-pinned roll planner).
 */
export function planSmallPrefixPermutation(currentPrefix: ValueId[], targetPrefix: ValueId[]): PermPlan | undefined {
  const n = currentPrefix.length;
  if (n !== targetPrefix.length || n > 6) return undefined;
  if (n <= 1) return { ops: [], bytes: 0, opCost: 0 };

  // Canonicalize ValueIds to dense integers 0..k-1 (handles duplicates cleanly)
  const idToDense = new Map<ValueId, number>();
  const dense = (id: ValueId): number => {
    let d = idToDense.get(id);
    if (d === undefined) {
      d = idToDense.size;
      idToDense.set(id, d);
    }
    return d;
  };
  const startArr = currentPrefix.map(dense);
  const goalArr = targetPrefix.map(dense);

  const encode = (a: number[]): number => {
    let key = 0;
    for (let i = 0; i < n; i += 1) key = key * 8 + a[i];
    return key;
  };

  const startKey = encode(startArr);
  const goalKey = encode(goalArr);
  if (startKey === goalKey) return { ops: [], bytes: 0, opCost: 0 };

  const moves: PermOp[] = [{ kind: 'swap' }];
  if (n >= 3) moves.push({ kind: 'rot' });
  if (n >= 4) moves.push({ kind: '2swap' });
  if (n >= 6) moves.push({ kind: '2rot' });
  for (let idx = 3; idx < n; idx += 1) {
    moves.push({ kind: 'roll', index: idx });
  }

  // Dijkstra over at most 6! = 720 states; score = bytes * 10_000 + opCost
  const dist = new Map<number, number>();
  const prev = new Map<number, { parent: number; op: PermOp }>();
  const stateByKey = new Map<number, number[]>();

  dist.set(startKey, 0);
  stateByKey.set(startKey, startArr);

  // Simple bucketed/linear PQ (<= 720 states -> sub-0.1ms)
  const open: Array<{ key: number; cost: number }> = [{ key: startKey, cost: 0 }];
  const closed = new Set<number>();

  while (open.length > 0) {
    let bestPos = 0;
    for (let i = 1; i < open.length; i += 1) {
      if (open[i].cost < open[bestPos].cost) bestPos = i;
    }
    const cur = open.splice(bestPos, 1)[0];
    if (closed.has(cur.key)) continue;
    closed.add(cur.key);

    if (cur.key === goalKey) break;

    const curArr = stateByKey.get(cur.key)!;
    for (const op of moves) {
      const nextArr = applyPermOp(curArr, op);
      const nextKey = encode(nextArr);
      if (closed.has(nextKey)) continue;
      const stepCost = opByteCost(op) * 10_000 + opVmCost(op);
      const nextCost = cur.cost + stepCost;
      const oldCost = dist.get(nextKey);
      if (oldCost === undefined || nextCost < oldCost) {
        dist.set(nextKey, nextCost);
        prev.set(nextKey, { parent: cur.key, op });
        stateByKey.set(nextKey, nextArr);
        open.push({ key: nextKey, cost: nextCost });
      }
    }
  }

  const finalCost = dist.get(goalKey);
  if (finalCost === undefined) return undefined;

  const ops: PermOp[] = [];
  let cursor = goalKey;
  while (cursor !== startKey) {
    const step = prev.get(cursor)!;
    ops.push(step.op);
    cursor = step.parent;
  }
  ops.reverse();

  return {
    ops,
    bytes: Math.floor(finalCost / 10_000),
    opCost: finalCost % 10_000,
  };
}

/**
 * Estimates the byte + opCost of permuting `from` to `to` (both equal-length arrays of ValueIds).
 */
export function estimatePermutationCost(from: ValueId[], to: ValueId[]): { bytes: number; opCost: number } {
  const m = to.length;
  let bottomMatch = 0;
  while (bottomMatch < m && from[m - 1 - bottomMatch] === to[m - 1 - bottomMatch]) {
    bottomMatch += 1;
  }
  const prefixLen = m - bottomMatch;
  if (prefixLen <= 1) return { bytes: 0, opCost: 0 };

  if (prefixLen <= 6) {
    const plan = planSmallPrefixPermutation(from.slice(0, prefixLen), to.slice(0, prefixLen));
    if (plan) return { bytes: plan.bytes, opCost: plan.opCost };
  }

  // Fallback estimate matching ScheduleStack's suffix-pinned roll planner
  const cur = from.slice(0, prefixLen);
  const pinned = new Array<boolean>(prefixLen).fill(false);
  let stackCursor = prefixLen - 1;
  let suffixStart = prefixLen;
  for (let ti = prefixLen - 1; ti >= 0; ti -= 1) {
    const want = to[ti];
    let matchIdx = -1;
    for (let si = stackCursor; si >= 0; si -= 1) {
      if (cur[si] === want) {
        matchIdx = si;
        break;
      }
    }
    if (matchIdx === -1) break;
    pinned[matchIdx] = true;
    stackCursor = matchIdx - 1;
    suffixStart = ti;
  }

  let bytes = 0;
  let opCost = 0;
  for (let ti = suffixStart - 1; ti >= 0; ti -= 1) {
    const want = to[ti];
    let foundIdx = -1;
    for (let k = 0; k < prefixLen; k += 1) {
      if (!pinned[k] && cur[k] === want) {
        foundIdx = k;
        break;
      }
    }
    if (foundIdx === -1) return { bytes: 100, opCost: 10_000 };
    if (foundIdx > 0) {
      const op: PermOp =
        foundIdx === 1 ? { kind: 'swap' } : foundIdx === 2 ? { kind: 'rot' } : { kind: 'roll', index: foundIdx };
      bytes += opByteCost(op);
      opCost += opVmCost(op);
      const [item] = cur.splice(foundIdx, 1);
      cur.unshift(item);
      pinned.splice(foundIdx, 1);
      pinned.unshift(true);
    } else {
      pinned[0] = true;
    }
  }
  return { bytes, opCost };
}

/**
 * Given the post-body stacks of `thenBlock` and `elseBlock` and the default exit slot list
 * (`livePhis` + `survivingOuter`), searches permutations of the top active slots (all `livePhis`
 * plus up to 2 top `survivingOuter` items when total <= 5) to find the join order that
 * minimizes combined `then` + `else` normalization cost AND aligns with immediate post-branch
 * consumers (`immediateTopPrefs`, e.g., next statement or loop header)!
 */
export function chooseOptimalBranchJoinOrder(input: {
  thenStack: ValueId[];
  elseStack: ValueId[];
  defaultLabels: ValueId[];
  defaultThenVals: ValueId[];
  defaultElseVals: ValueId[];
  livePhiCount: number;
  exactNextTarget?: ValueId[];
}): { labels: ValueId[]; thenVals: ValueId[]; elseVals: ValueId[] } {
  const { thenStack, elseStack, defaultLabels, defaultThenVals, defaultElseVals, livePhiCount, exactNextTarget } = input;
  const m = defaultLabels.length;
  if (m < 2) {
    return { labels: defaultLabels, thenVals: defaultThenVals, elseVals: defaultElseVals };
  }

  // Only permute top `k` slots (all livePhis + up to 2 top survivingOuter, capped at 5 -> <= 120 perms)
  const k = Math.min(m, Math.max(livePhiCount, Math.min(livePhiCount + 2, 4)), 5);
  if (k < 2) {
    return { labels: defaultLabels, thenVals: defaultThenVals, elseVals: defaultElseVals };
  }

  // Simulate post-eval + post-drop stack for a given arm and targetValues list
  const simArmNormCost = (armStack: ValueId[], targetVals: ValueId[]): { bytes: number; opCost: number } => {
    const reqCounts = new Map<ValueId, number>();
    for (const v of targetVals) reqCounts.set(v, (reqCounts.get(v) ?? 0) + 1);
    const haveCounts = new Map<ValueId, number>();
    for (const v of armStack) haveCounts.set(v, (haveCounts.get(v) ?? 0) + 1);

    const sim = [...armStack];
    // Evaluate missing items in reverse target order (matching normalizeToValueList Step 3)
    const plannedHave = new Map(haveCounts);
    for (let i = targetVals.length - 1; i >= 0; i -= 1) {
      const v = targetVals[i];
      const cur = plannedHave.get(v) ?? 0;
      if (cur < (reqCounts.get(v) ?? 0)) {
        sim.unshift(v);
        plannedHave.set(v, cur + 1);
      }
    }
    // Drop surplus items preferring bottom copies (matching normalizeToValueList Step 4)
    if (sim.length > targetVals.length) {
      const remReq = new Map(reqCounts);
      const keep = new Array<boolean>(sim.length).fill(false);
      for (let idx = sim.length - 1; idx >= 0; idx -= 1) {
        const v = sim[idx];
        const rem = remReq.get(v) ?? 0;
        if (rem > 0) {
          keep[idx] = true;
          remReq.set(v, rem - 1);
        }
      }
      const filtered: ValueId[] = [];
      for (let idx = 0; idx < sim.length; idx += 1) {
        if (keep[idx]) filtered.push(sim[idx]);
      }
      sim.length = 0;
      sim.push(...filtered);
    }
    if (sim.length !== targetVals.length) return { bytes: 100, opCost: 10_000 };
    return estimatePermutationCost(sim, targetVals);
  };

  // Generate all permutations of indices 0..k-1
  const perms: number[][] = [];
  const gen = (cur: number[], used: boolean[]): void => {
    if (cur.length === k) {
      perms.push([...cur]);
      return;
    }
    for (let i = 0; i < k; i += 1) {
      if (used[i]) continue;
      used[i] = true;
      cur.push(i);
      gen(cur, used);
      cur.pop();
      used[i] = false;
    }
  };
  gen([], new Array<boolean>(k).fill(false));

  let bestScore = Number.POSITIVE_INFINITY;
  let bestLabels = defaultLabels;
  let bestThenVals = defaultThenVals;
  let bestElseVals = defaultElseVals;

  for (const perm of perms) {
    const candLabels = [...perm.map((i) => defaultLabels[i]), ...defaultLabels.slice(k)];
    const candThen = [...perm.map((i) => defaultThenVals[i]), ...defaultThenVals.slice(k)];
    const candElse = [...perm.map((i) => defaultElseVals[i]), ...defaultElseVals.slice(k)];

    const thenCost = simArmNormCost(thenStack, candThen);
    const elseCost = simArmNormCost(elseStack, candElse);
    const nextCost = exactNextTarget ? simArmNormCost(candLabels, exactNextTarget) : { bytes: 0, opCost: 0 };
    const totalBytes = thenCost.bytes + elseCost.bytes + nextCost.bytes;
    const maxArmOp = Math.max(thenCost.opCost, elseCost.opCost) + nextCost.opCost;

    // Tie-break strictly toward identity permutation (default order) when bytes & opCost are equal
    const isIdentity = perm.every((v, idx) => v === idx) ? 0 : 1;
    const score = totalBytes * 1_000_000 + maxArmOp * 10 + isIdentity;
    if (score < bestScore) {
      bestScore = score;
      bestLabels = candLabels;
      bestThenVals = candThen;
      bestElseVals = candElse;
    }
  }

  return { labels: bestLabels, thenVals: bestThenVals, elseVals: bestElseVals };
}
