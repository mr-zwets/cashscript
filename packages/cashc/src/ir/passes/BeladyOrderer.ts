import { getNodeOperands, IRNode, IRStatement, ValueId } from '../CashIR.js';

export interface BeladyPreMatInput {
  ids: ValueId[];
  stmts: IRStatement[];
  stmtIdx: number;
  values: Map<ValueId, IRNode>;
  splitParts: Map<ValueId, { part0?: ValueId; part1?: ValueId }>;
  callParts: Map<ValueId, Map<number, ValueId>>;
  collectStmtAllRefs: (stmt: IRStatement, out: Set<ValueId>) => void;
}

/**
 * Topological sort of `preMat[stmtIdx]` preferring:
 * 1. Direct split-chain continuation of `prevEmitted` (keeps chained `OP_SPLIT` fused at depth 0),
 * 2. Farthest first-use distance emitted earlier (so nearest-used values land on top of stack),
 * 3. Among ties (especially items all first used at `stmtIdx` itself):
 *    - Values consumed ONLY in `stmtIdx` (not referenced in `stmts[stmtIdx+1..]`) go LAST (depth 0!)
 *      so `stmtIdx` rolls them off for 0B immediately, uncovering surviving items underneath!
 *    - Among values surviving past `stmtIdx`: farthest NEXT-use distance (`j > stmtIdx`) emitted
 *      earlier (deeper), and among ties, fewer future-statement uses emitted earlier (so hotter
 *      values land closer to the top-of-stack 1-byte register window `{0, 1}`!),
 * 4. Original index (deterministic tie-breaker).
 */
export function orderPreMatByBeladyHotness(input: BeladyPreMatInput): ValueId[] {
  const { ids, stmts, stmtIdx, values, splitParts, callParts, collectStmtAllRefs } = input;
  const idSet = new Set(ids);
  const producedBy = new Map<ValueId, ValueId>();

  for (const id of ids) {
    producedBy.set(id, id);
    const node = values.get(id);
    if (node?.kind === 'SplitPart') {
      const pair = splitParts.get(node.split);
      if (pair?.part0 !== undefined) producedBy.set(pair.part0, id);
      if (pair?.part1 !== undefined) producedBy.set(pair.part1, id);
    } else if (node?.kind === 'CallPart') {
      const map = callParts.get(node.call);
      if (map) {
        for (const pId of map.values()) producedBy.set(pId, id);
      }
    }
  }

  // Build dependency graph among items in `ids`
  const deps = new Map<ValueId, Set<ValueId>>();
  for (const id of ids) deps.set(id, new Set());

  const findDeps = (exprId: ValueId, owner: ValueId, visited = new Set<ValueId>()): void => {
    const prod = producedBy.get(exprId);
    if (prod !== undefined && prod !== owner && idSet.has(prod)) {
      deps.get(owner)!.add(prod);
      return;
    }
    if (visited.has(exprId)) return;
    visited.add(exprId);
    const node = values.get(exprId);
    if (!node) return;
    for (const opId of getNodeOperands(node)) findDeps(opId, owner, visited);
  };

  for (const id of ids) {
    const node = values.get(id);
    if (!node) continue;
    if (node.kind === 'SplitPart') {
      const sn = values.get(node.split);
      if (sn?.kind === 'Split') {
        findDeps(sn.input, id);
        findDeps(sn.index, id);
      }
    } else if (node.kind === 'CallPart') {
      const cn = values.get(node.call);
      if (cn?.kind === 'UserCall') {
        for (const a of cn.args) findDeps(a, id);
      }
    } else {
      for (const opId of getNodeOperands(node)) findDeps(opId, id);
    }
  }

  // Preserve relative evaluation order between impure CallParts / impure UserCall expressions
  const exprHasImpureCall = (exprId: ValueId, visited = new Set<ValueId>()): boolean => {
    if (visited.has(exprId)) return false;
    visited.add(exprId);
    const n = values.get(exprId);
    if (!n) return false;
    if (n.kind === 'UserCall' && !n.isPure) return true;
    for (const opId of getNodeOperands(n)) {
      if (exprHasImpureCall(opId, visited)) return true;
    }
    return false;
  };
  let prevImpureId: ValueId | undefined;
  for (const id of ids) {
    const n = values.get(id);
    const isImpure =
      n?.kind === 'CallPart'
        ? (() => {
            const cn = values.get(n.call);
            return cn?.kind === 'UserCall' && (!cn.isPure || cn.args.some((a) => exprHasImpureCall(a)));
          })()
        : exprHasImpureCall(id);
    if (isImpure) {
      if (prevImpureId !== undefined) {
        deps.get(id)!.add(prevImpureId);
      }
      prevImpureId = id;
    }
  }

  // Precompute per-statement reference sets once for `stmtIdx .. stmts.length - 1`
  const stmtRefSets: Set<ValueId>[] = [];
  for (let j = stmtIdx; j < stmts.length; j += 1) {
    const refs = new Set<ValueId>();
    collectStmtAllRefs(stmts[j], refs);
    stmtRefSets.push(refs);
  }

  const firstUseDist = new Map<ValueId, number>();
  const nextUseAfterCurDist = new Map<ValueId, number>();
  const futureStmtUseCount = new Map<ValueId, number>();

  for (const id of ids) {
    const targets = [id];
    const node = values.get(id);
    if (node?.kind === 'SplitPart') {
      const pair = splitParts.get(node.split);
      if (pair?.part0 !== undefined) targets.push(pair.part0);
      if (pair?.part1 !== undefined) targets.push(pair.part1);
    }

    let bestFirst = 10_000;
    let bestAfterCur = 10_000;
    let futureCount = 0;

    for (let offset = 0; offset < stmtRefSets.length; offset += 1) {
      const refs = stmtRefSets[offset];
      if (targets.some((t) => refs.has(t))) {
        if (bestFirst === 10_000) bestFirst = offset;
        if (offset > 0) {
          if (bestAfterCur === 10_000) bestAfterCur = offset;
          futureCount += 1;
        }
      }
    }

    firstUseDist.set(id, bestFirst);
    nextUseAfterCurDist.set(id, bestAfterCur);
    futureStmtUseCount.set(id, futureCount);
  }

  const origPos = new Map<ValueId, number>(ids.map((id, idx) => [id, idx]));
  const remaining = new Set(ids);
  const ordered: ValueId[] = [];
  let lastEmitted: ValueId | undefined;

  while (remaining.size > 0) {
    const ready: ValueId[] = [];
    for (const id of remaining) {
      let ok = true;
      for (const d of deps.get(id)!) {
        if (remaining.has(d)) {
          ok = false;
          break;
        }
      }
      if (ok) ready.push(id);
    }

    if (ready.length === 0) return ids;

    const prevEmitted = lastEmitted;
    ready.sort((a, b) => {
      // 1. Keep direct split-chain continuation fused at depth 0
      if (prevEmitted !== undefined) {
        const aChain = deps.get(a)!.has(prevEmitted) && values.get(a)?.kind === 'SplitPart' ? 1 : 0;
        const bChain = deps.get(b)!.has(prevEmitted) && values.get(b)?.kind === 'SplitPart' ? 1 : 0;
        if (aChain !== bChain) return bChain - aChain;
      }

      // 2. Farthest first-use distance emitted earlier (deeper on stack)
      const da = firstUseDist.get(a) ?? 0;
      const db = firstUseDist.get(b) ?? 0;
      if (da !== db) return db - da;

      // 3. When both are used in `stmtIdx` (da === db === 0):
      //    Items that die in `stmtIdx` (futureCount === 0) go LAST (depth 0 -> rolled for 0B!),
      //    leaving surviving items right at depth 0 once `stmtIdx` finishes!
      if (da === 0) {
        const aSurvives = (futureStmtUseCount.get(a) ?? 0) > 0 ? 1 : 0;
        const bSurvives = (futureStmtUseCount.get(b) ?? 0) > 0 ? 1 : 0;
        if (aSurvives !== bSurvives) return bSurvives - aSurvives;
      }

      return origPos.get(a)! - origPos.get(b)!;
    });

    const pick = ready[0];
    ordered.push(pick);
    remaining.delete(pick);
    lastEmitted = pick;
  }

  return ordered;
}
