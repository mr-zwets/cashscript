import { BytesType, PrimitiveType, TupleType } from '@cashscript/utils';
import { IRBlock, IRFunction, IRNode, IRStatement, ValueId, getNodeOperands, replaceNodeOperands } from '../CashIR.js';
import { MAX_STACK_ITEM_SIZE, getConst } from './helpers.js';

/**
 * Split-Chain Fusion (SSA rewrite pass):
 * Fuses multiple constant-offset `Split` / `Slice` operations on the same base value
 * (such as struct field reads `s.a`, `s.b`, `s.c` and `.with(...)` prefix/suffix slices)
 * into a single minimal sequential `OP_SPLIT` chain (or hierarchical tree when a spanning
 * prefix like `s[0..9]` is also directly observed).
 *
 * Strictly preserves exact failure equivalence:
 * - Only rewrites slices whose runtime length trap equals their span boundary
 *   (`minReq === (end ?? start)`), never weakening a stronger length check.
 * - Only fuses splits unconditionally evaluated within the same basic block or
 *   strictly dominated by an enclosing unconditional split.
 */
/** Merge splits at constant offsets of the same value, and then do the same inside slices with a fixed length. */
export function fuseSplitChains(fn: IRFunction): void {
  fuseSplits(fn, false);
  fuseSplits(fn, true);
}

function fuseSplits(fn: IRFunction, finitePrefixRoots: boolean): void {
  const sliceMap = computeSliceInfos(fn, finitePrefixRoots);
  const observed = collectObservedSliceIds(fn, sliceMap, finitePrefixRoots);

  // Cache existing constant ints, splits, and split-parts so we reuse existing nodes when possible
  const constIntCache = new Map<number, ValueId>();
  const splitCache = new Map<string, ValueId>();
  const partCache = new Map<string, ValueId>();

  for (const [id, node] of fn.values) {
    if (
      node.kind === 'Const' &&
      node.value.kind === 'int' &&
      node.value.value >= 0n &&
      node.value.value <= BigInt(MAX_STACK_ITEM_SIZE)
    ) {
      constIntCache.set(Number(node.value.value), id);
    } else if (node.kind === 'Split') {
      const c = getConst(fn, node.index);
      if (c?.kind === 'int' && c.value > 0n && c.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
        splitCache.set(`${node.input}:${Number(c.value)}`, id);
      }
    } else if (node.kind === 'SplitPart') {
      partCache.set(`${node.split}:${node.part}`, id);
    }
  }

  const getOrCreateConstInt = (val: number, loc?: IRNode['location']): ValueId => {
    const cached = constIntCache.get(val);
    if (cached !== undefined) return cached;
    const id = fn.nextValueId;
    fn.nextValueId += 1;
    fn.values.set(id, {
      id,
      kind: 'Const',
      type: PrimitiveType.INT,
      value: { kind: 'int', value: BigInt(val) },
      location: loc,
    });
    constIntCache.set(val, id);
    return id;
  };

  const splitAt = (
    inputId: ValueId,
    delta: number,
    loc: IRNode['location'] | undefined,
    localRemap: Map<ValueId, ValueId>,
  ): { part0Id: ValueId; part1Id: ValueId } => {
    const sKey = `${inputId}:${delta}`;
    let splitId = splitCache.get(sKey);
    if (splitId === undefined) {
      const idxId = getOrCreateConstInt(delta, loc);
      splitId = fn.nextValueId;
      fn.nextValueId += 1;
      fn.values.set(splitId, {
        id: splitId,
        kind: 'Split',
        type: new TupleType([new BytesType(delta), new BytesType()]),
        input: inputId,
        index: idxId,
        location: loc,
      });
      splitCache.set(sKey, splitId);
    }

    const p0Key = `${splitId}:0`;
    let part0Id = partCache.get(p0Key);
    if (part0Id === undefined || localRemap.has(part0Id)) {
      part0Id = fn.nextValueId;
      fn.nextValueId += 1;
      fn.values.set(part0Id, {
        id: part0Id,
        kind: 'SplitPart',
        type: new BytesType(delta),
        split: splitId,
        part: 0,
        location: loc,
      });
      partCache.set(p0Key, part0Id);
    }

    const p1Key = `${splitId}:1`;
    let part1Id = partCache.get(p1Key);
    if (part1Id === undefined || localRemap.has(part1Id)) {
      part1Id = fn.nextValueId;
      fn.nextValueId += 1;
      fn.values.set(part1Id, {
        id: part1Id,
        kind: 'SplitPart',
        type: new BytesType(),
        split: splitId,
        part: 1,
        location: loc,
      });
      partCache.set(p1Key, part1Id);
    }

    return { part0Id, part1Id };
  };

  const recordRemap = (oldId: ValueId, newId: ValueId, localRemap: Map<ValueId, ValueId>): void => {
    if (oldId === newId || localRemap.has(oldId)) return;
    if (exprReferencesAny(fn.values, newId, new Set([oldId]))) return;
    // Preserve debug name metadata if the newly created SplitPart is anonymous
    const oldNode = fn.values.get(oldId);
    const newNode = fn.values.get(newId);
    if (oldNode && newNode && !newNode.name && oldNode.name) {
      newNode.name = oldNode.name;
    }
    localRemap.set(oldId, newId);
  };

  const recordSpan = (avail: Map<string, SpanSlot>, start: number, end: number | null, id: ValueId): void => {
    const key = spanKey(start, end);
    if (!avail.has(key)) {
      avail.set(key, { id, start, end });
    }
  };

  const findTightestEnclosing = (avail: Map<string, SpanSlot>, start: number, end: number | null): SpanSlot | undefined => {
    let best: SpanSlot | undefined;
    for (const slot of avail.values()) {
      if (!spanContains(slot, start, end)) continue;
      if (!best || isTighterSpan(slot, best)) {
        best = slot;
      }
    }
    return best;
  };

  const fuseTargetsInAvail = (
    targets: SpanTarget[],
    avail: Map<string, SpanSlot>,
    loc: IRNode['location'] | undefined,
    localRemap: Map<ValueId, ValueId>,
  ): void => {
    const unsatisfied: SpanTarget[] = [];
    for (const t of targets) {
      const existing = avail.get(t.key);
      if (existing) {
        for (const tid of t.ids) recordRemap(tid, existing.id, localRemap);
      } else {
        unsatisfied.push(t);
      }
    }
    if (unsatisfied.length === 0) return;

    // Group remaining targets by their tightest enclosing available span
    const byEnclosing = new Map<string, { enc: SpanSlot; items: SpanTarget[] }>();
    for (const t of unsatisfied) {
      const enc = findTightestEnclosing(avail, t.start, t.end);
      if (!enc) continue;
      const eKey = spanKey(enc.start, enc.end);
      let group = byEnclosing.get(eKey);
      if (!group) {
        group = { enc, items: [] };
        byEnclosing.set(eKey, group);
      }
      group.items.push(t);
    }

    for (const { enc, items } of byEnclosing.values()) {
      // Never rewrite a standalone single slice from the root span of `base`
      const rootEnd = sliceMap.get(enc.id)?.end ?? null;
      if (items.length === 1 && enc.start === 0 && enc.end === rootEnd) {
        // Still CSE duplicate identical slice nodes if multiple ValueIds share the same span
        const only = items[0];
        if (only.ids.length >= 2) {
          const canonical = only.ids[0];
          for (let k = 1; k < only.ids.length; k += 1) {
            recordRemap(only.ids[k], canonical, localRemap);
          }
        }
        continue;
      }

      // Single slice inside a strictly tighter dominating span (reuses the shorter tail/prefix!)
      if (items.length === 1) {
        const t = items[0];
        if (t.end === null) {
          const delta = t.start - enc.start;
          if (delta <= 0) continue;
          const { part0Id, part1Id } = splitAt(enc.id, delta, loc, localRemap);
          recordSpan(avail, enc.start, t.start, part0Id);
          recordSpan(avail, t.start, null, part1Id);
          for (const tid of t.ids) recordRemap(tid, part1Id, localRemap);
        } else if (t.start === enc.start) {
          const delta = t.end - enc.start;
          if (delta <= 0) continue;
          const { part0Id, part1Id } = splitAt(enc.id, delta, loc, localRemap);
          recordSpan(avail, enc.start, t.end, part0Id);
          recordSpan(avail, t.end, enc.end, part1Id);
          for (const tid of t.ids) recordRemap(tid, part0Id, localRemap);
        } else if (enc.end !== null && t.end === enc.end) {
          const delta = t.start - enc.start;
          if (delta <= 0) continue;
          const { part0Id, part1Id } = splitAt(enc.id, delta, loc, localRemap);
          recordSpan(avail, enc.start, t.start, part0Id);
          recordSpan(avail, t.start, enc.end, part1Id);
          for (const tid of t.ids) recordRemap(tid, part1Id, localRemap);
        } else {
          const dEnd = t.end - enc.start;
          const dStart = t.start - enc.start;
          if (dEnd <= 0 || dStart <= 0 || dStart >= dEnd) continue;
          const { part0Id: prefId, part1Id: restId } = splitAt(enc.id, dEnd, loc, localRemap);
          recordSpan(avail, enc.start, t.end, prefId);
          recordSpan(avail, t.end, enc.end, restId);
          const { part0Id: skipId, part1Id: midId } = splitAt(prefId, dStart, loc, localRemap);
          recordSpan(avail, enc.start, t.start, skipId);
          recordSpan(avail, t.start, t.end, midId);
          for (const tid of t.ids) recordRemap(tid, midId, localRemap);
        }
        continue;
      }

      // Collect boundary offsets strictly inside (enc.start, enc.end)
      const cutSet = new Set<number>();
      const encLimit = enc.end ?? Number.POSITIVE_INFINITY;
      for (const t of items) {
        if (t.start > enc.start && t.start < encLimit) cutSet.add(t.start);
        if (t.end !== null && t.end > enc.start && t.end < encLimit) cutSet.add(t.end);
      }

      // Keep only clean cuts not strictly crossed by any target in `items`
      const cleanCuts = [...cutSet]
        .filter((c) => !items.some((t) => t.start < c && c < (t.end ?? Number.POSITIVE_INFINITY)))
        .sort((a, b) => a - b);

      if (cleanCuts.length === 0) continue;

      let curId = enc.id;
      let curStart = enc.start;
      for (const c of cleanCuts) {
        const delta = c - curStart;
        if (delta <= 0) continue;
        const { part0Id, part1Id } = splitAt(curId, delta, loc, localRemap);
        recordSpan(avail, curStart, c, part0Id);
        recordSpan(avail, c, enc.end, part1Id);
        curId = part1Id;
        curStart = c;
      }

      // Recurse to satisfy both the newly created intervals and any nested sub-intervals
      fuseTargetsInAvail(items, avail, loc, localRemap);
    }
  };

  // Copy-on-write scoped expression rewriter: clones modified DAG ancestors so non-dominated
  // blocks sharing CSE'd ValueIds are NEVER mutated (prevents leaking longer minReq traps!).
  const rewriteExprScoped = (
    rootId: ValueId,
    localRemap: Map<ValueId, ValueId>,
    cloneMemo: Map<ValueId, ValueId>,
  ): ValueId => {
    const direct = localRemap.get(rootId);
    if (direct !== undefined) return direct;
    const cached = cloneMemo.get(rootId);
    if (cached !== undefined) return cached;
    const node = fn.values.get(rootId);
    if (!node) return rootId;
    const ops = getNodeOperands(node);
    if (ops.length === 0) return rootId;

    let changed = false;
    const mappedOps = ops.map((op) => {
      const m = rewriteExprScoped(op, localRemap, cloneMemo);
      if (m !== op) changed = true;
      return m;
    });
    if (!changed) {
      cloneMemo.set(rootId, rootId);
      return rootId;
    }

    const newId = fn.nextValueId;
    fn.nextValueId += 1;
    let idx = 0;
    const clonedNode = replaceNodeOperands(node, () => mappedOps[idx++]);
    fn.values.set(newId, { ...clonedNode, id: newId });
    const oldInfo = sliceMap.get(rootId);
    if (oldInfo) sliceMap.set(newId, oldInfo);
    if (observed.has(rootId)) observed.add(newId);
    cloneMemo.set(rootId, newId);
    return newId;
  };

  const rewriteStmtListScoped = (
    stmts: IRStatement[],
    startIdx: number,
    localRemap: Map<ValueId, ValueId>,
    cloneMemo: Map<ValueId, ValueId>,
  ): void => {
    const rw = (id: ValueId): ValueId => rewriteExprScoped(id, localRemap, cloneMemo);
    for (let i = startIdx; i < stmts.length; i += 1) {
      const stmt = stmts[i];
      switch (stmt.kind) {
        case 'Require':
          stmt.condition = rw(stmt.condition);
          break;
        case 'TimeCheck':
          stmt.value = rw(stmt.value);
          break;
        case 'ParamSizeCheck':
          stmt.param = rw(stmt.param);
          break;
        case 'Check':
          stmt.value = rw(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') arg.value = rw(arg.value);
          }
          break;
        case 'UserCallStmt':
          stmt.args = stmt.args.map(rw);
          break;
        case 'Return':
          stmt.values = stmt.values.map(rw);
          break;
        case 'Branch':
          stmt.condition = rw(stmt.condition);
          rewriteStmtListScoped(stmt.thenBlock.statements, 0, localRemap, cloneMemo);
          if (stmt.elseBlock) rewriteStmtListScoped(stmt.elseBlock.statements, 0, localRemap, cloneMemo);
          for (const phi of stmt.phis) {
            phi.thenVal = rw(phi.thenVal);
            phi.elseVal = rw(phi.elseVal);
          }
          break;
        case 'Loop':
          stmt.condition = rw(stmt.condition);
          rewriteStmtListScoped(stmt.body.statements, 0, localRemap, cloneMemo);
          for (const phi of stmt.phis) {
            phi.initVal = rw(phi.initVal);
            phi.nextVal = rw(phi.nextVal);
          }
          break;
      }
    }
  };

  const collectExprInto = (id: ValueId, target: Set<ValueId>): void => {
    if (target.has(id)) return;
    target.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) collectExprInto(opId, target);
  };

  const collectStmtUnconditionalPreControl = (stmt: IRStatement, out: Set<ValueId>): void => {
    switch (stmt.kind) {
      case 'Require':
        collectExprInto(stmt.condition, out);
        break;
      case 'TimeCheck':
        collectExprInto(stmt.value, out);
        break;
      case 'Check':
        collectExprInto(stmt.value, out);
        break;
      case 'UserCallStmt':
        for (const a of stmt.args) collectExprInto(a, out);
        break;
      case 'Return':
        for (const v of stmt.values) collectExprInto(v, out);
        break;
      case 'Branch':
        collectExprInto(stmt.condition, out);
        break;
      case 'Loop':
        for (const p of stmt.phis) collectExprInto(p.initVal, out);
        if (stmt.loopKind === 'while') collectExprInto(stmt.condition, out);
        break;
      case 'ParamSizeCheck':
        break;
    }
  };

  const cloneDomSpans = (src: Map<ValueId, Map<string, SpanSlot>>): Map<ValueId, Map<string, SpanSlot>> => {
    const copy = new Map<ValueId, Map<string, SpanSlot>>();
    for (const [base, map] of src) {
      copy.set(base, new Map(map));
    }
    return copy;
  };

  const processBlock = (
    block: IRBlock,
    parentDom: Map<ValueId, Map<string, SpanSlot>>,
    parentEvaluated: Set<ValueId>,
    rewriteExitVals?: (localRemap: Map<ValueId, ValueId>, cloneMemo: Map<ValueId, ValueId>) => void,
  ): void => {
    const dom = cloneDomSpans(parentDom);
    const evaluated = new Set(parentEvaluated);
    const stmts = block.statements;

    // Process straight-line segments separated by Branch/Loop barriers so child blocks only
    // see spans from statements that strictly precede them in execution order!
    let segStart = 0;
    while (segStart <= stmts.length) {
      let barrierIdx = segStart;
      while (barrierIdx < stmts.length && stmts[barrierIdx].kind !== 'Branch' && stmts[barrierIdx].kind !== 'Loop') {
        barrierIdx += 1;
      }

      // Collect unconditional slice refs from `stmts[segStart .. barrierIdx]` (including Branch.condition / Loop.init)
      const segUnconditional = new Set<ValueId>();
      for (let i = segStart; i < barrierIdx; i += 1) {
        collectStmtUnconditionalPreControl(stmts[i], segUnconditional);
      }
      if (barrierIdx < stmts.length) {
        collectStmtUnconditionalPreControl(stmts[barrierIdx], segUnconditional);
      }

      // Values that an earlier statement evaluated are reused as they are. A rewritten copy would be evaluated again,
      // and if it can fail, no `Check` statement would exist for the copy.
      for (const id of evaluated) segUnconditional.delete(id);

      if (segUnconditional.size > 0) {
        const localRemap = new Map<ValueId, ValueId>();
        const byBase = new Map<ValueId, Map<string, SpanTarget>>();
        for (const id of segUnconditional) {
          if (!observed.has(id)) continue;
          const info = sliceMap.get(id);
          if (!info || !info.isSlice) continue;
          if (!finitePrefixRoots) {
            const expectedReq = info.end ?? info.start;
            if (info.minReq !== expectedReq) continue;
          }

          let spanMap = byBase.get(info.base);
          if (!spanMap) {
            spanMap = new Map<string, SpanTarget>();
            byBase.set(info.base, spanMap);
          }
          const key = spanKey(info.start, info.end);
          let entry = spanMap.get(key);
          if (!entry) {
            entry = { key, start: info.start, end: info.end, ids: [] };
            spanMap.set(key, entry);
          }
          entry.ids.push(id);
        }

        // Collect unconditional future spans on each base from later straight-line segments of the
        // same block (and spans used in BOTH arms of a Branch barrier). Including any compatible
        // future span whose end <= maxSegReq shapes the split tree to expose that span directly
        // without adding any new length trap or wasted split on any path.
        const futureUnconditional = new Set<ValueId>();
        for (let i = barrierIdx + 1; i < stmts.length; i += 1) {
          collectStmtUnconditionalPreControl(stmts[i], futureUnconditional);
        }
        if (barrierIdx < stmts.length && stmts[barrierIdx].kind === 'Branch') {
          const br = stmts[barrierIdx] as Extract<IRStatement, { kind: 'Branch' }>;
          if (br.elseBlock) {
            const thenUnconditional = new Set<ValueId>();
            const elseUnconditional = new Set<ValueId>();
            for (const s of br.thenBlock.statements) collectStmtUnconditionalPreControl(s, thenUnconditional);
            for (const s of br.elseBlock.statements) collectStmtUnconditionalPreControl(s, elseUnconditional);
            for (const p of br.phis) {
              collectExprInto(p.thenVal, thenUnconditional);
              collectExprInto(p.elseVal, elseUnconditional);
            }
            const thenKeys = new Set<string>();
            for (const id of thenUnconditional) {
              if (!observed.has(id)) continue;
              const info = sliceMap.get(id);
              if (!info || !info.isSlice) continue;
              if (!finitePrefixRoots && info.minReq !== (info.end ?? info.start)) continue;
              thenKeys.add(`${info.base}:${spanKey(info.start, info.end)}`);
            }
            for (const id of elseUnconditional) {
              if (!observed.has(id)) continue;
              const info = sliceMap.get(id);
              if (!info || !info.isSlice) continue;
              if (!finitePrefixRoots && info.minReq !== (info.end ?? info.start)) continue;
              if (thenKeys.has(`${info.base}:${spanKey(info.start, info.end)}`)) {
                futureUnconditional.add(id);
              }
            }
          }
        }

        const futureByBase = new Map<ValueId, Map<string, { start: number; end: number }>>();
        for (const id of futureUnconditional) {
          if (!observed.has(id)) continue;
          const info = sliceMap.get(id);
          if (!info || !info.isSlice || info.end === null) continue;
          if (!finitePrefixRoots && info.minReq !== info.end) continue;
          let m = futureByBase.get(info.base);
          if (!m) {
            m = new Map();
            futureByBase.set(info.base, m);
          }
          const k = spanKey(info.start, info.end);
          if (!m.has(k)) m.set(k, { start: info.start, end: info.end });
        }

        for (const [base, spanMap] of byBase) {
          let avail = dom.get(base);
          if (!avail) {
            const baseEnd = sliceMap.get(base)?.end ?? null;
            avail = new Map<string, SpanSlot>();
            avail.set(spanKey(0, baseEnd), { id: base, start: 0, end: baseEnd });
            dom.set(base, avail);
          }

          const targets = [...spanMap.values()];
          const futSpans = futureByBase.get(base);
          if (futSpans && futSpans.size > 0) {
            let maxSegReq = 0;
            for (const t of targets) {
              const req = t.end ?? t.start;
              if (req > maxSegReq) maxSegReq = req;
            }
            for (const [fKey, f] of futSpans) {
              if (spanMap.has(fKey) || avail.has(fKey)) continue;
              if (f.end > maxSegReq) continue;
              const spansExistingCut = targets.some(
                (t) => (t.start > f.start && t.start < f.end) || (t.end !== null && t.end > f.start && t.end < f.end),
              );
              if (!spansExistingCut) continue;
              const crossed = targets.some(
                (t) =>
                  (t.start < f.start && f.start < (t.end ?? Number.POSITIVE_INFINITY)) ||
                  (t.start < f.end && f.end < (t.end ?? Number.POSITIVE_INFINITY)),
              );
              if (crossed) continue;
              targets.push({ key: fKey, start: f.start, end: f.end, ids: [] });
            }
          }

          const baseLoc = fn.values.get(base)?.location;
          fuseTargetsInAvail(targets, avail, baseLoc, localRemap);

          // Record any single standalone exact-trap split on `base` into `dom` so dominated blocks/segments can chain off it!
          if (targets.length === 1 && avail.size === 1) {
            const only = targets[0];
            const origNode = fn.values.get(only.ids[0]);
            if (origNode?.kind === 'SplitPart') {
              const splitNode = fn.values.get(origNode.split);
              if (splitNode?.kind === 'Split' && splitNode.input === base) {
                const idxC = getConst(fn, splitNode.index);
                if (idxC?.kind === 'int' && idxC.value > 0n && idxC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
                  const k = Number(idxC.value);
                  const baseEnd = sliceMap.get(base)?.end ?? null;
                  if (baseEnd === null || k < baseEnd) {
                    const { part0Id, part1Id } = splitAt(base, k, baseLoc, localRemap);
                    recordSpan(avail, 0, k, part0Id);
                    recordSpan(avail, k, baseEnd, part1Id);
                  }
                }
              }
            }
          }
        }

        if (localRemap.size > 0) {
          const cloneMemo = new Map<ValueId, ValueId>([...evaluated].map((id) => [id, id]));
          rewriteStmtListScoped(stmts, segStart, localRemap, cloneMemo);
          if (rewriteExitVals) rewriteExitVals(localRemap, cloneMemo);
        }
      }

      if (barrierIdx >= stmts.length) break;

      for (const stmt of stmts.slice(segStart, barrierIdx + 1)) collectStmtUnconditionalPreControl(stmt, evaluated);

      // Recurse into Branch / Loop children using `dom` containing ONLY strictly preceding spans!
      const barrier = stmts[barrierIdx];
      if (barrier.kind === 'Branch') {
        processBlock(barrier.thenBlock, dom, evaluated, (localRemap, cloneMemo) => {
          for (const phi of barrier.phis) {
            phi.thenVal = rewriteExprScoped(phi.thenVal, localRemap, cloneMemo);
          }
        });
        if (barrier.elseBlock) {
          processBlock(barrier.elseBlock, dom, evaluated, (localRemap, cloneMemo) => {
            for (const phi of barrier.phis) {
              phi.elseVal = rewriteExprScoped(phi.elseVal, localRemap, cloneMemo);
            }
          });
        }
      } else if (barrier.kind === 'Loop') {
        processBlock(barrier.body, dom, evaluated, (localRemap, cloneMemo) => {
          for (const phi of barrier.phis) {
            phi.nextVal = rewriteExprScoped(phi.nextVal, localRemap, cloneMemo);
          }
          if (barrier.loopKind === 'doWhile') {
            barrier.condition = rewriteExprScoped(barrier.condition, localRemap, cloneMemo);
          }
        });
      }

      segStart = barrierIdx + 1;
    }
  };

  processBlock(fn.body, new Map(), new Set());
}

interface SliceInfo {
  base: ValueId;
  start: number;
  end: number | null;
  minReq: number;
  isSlice: boolean;
}

interface SpanSlot {
  id: ValueId;
  start: number;
  end: number | null;
}

interface SpanTarget {
  key: string;
  start: number;
  end: number | null;
  ids: ValueId[];
}

function spanKey(start: number, end: number | null): string {
  return `${start}:${end ?? 'end'}`;
}

function spanContains(outer: SpanSlot, start: number, end: number | null): boolean {
  if (outer.start > start) return false;
  if (outer.end === null) return true;
  return end !== null && end <= outer.end;
}

function isTighterSpan(candidate: SpanSlot, current: SpanSlot): boolean {
  if (candidate.start !== current.start) return candidate.start > current.start;
  if (candidate.end === null) return false;
  if (current.end === null) return true;
  return candidate.end < current.end;
}

function computeSliceInfos(fn: IRFunction, finitePrefixRoots = false): Map<ValueId, SliceInfo> {
  const sliceMap = new Map<ValueId, SliceInfo>();
  const ids = [...fn.values.keys()].sort((a, b) => a - b);

  for (const id of ids) {
    sliceMap.set(id, { base: id, start: 0, end: null, minReq: 0, isSlice: false });
    const node = fn.values.get(id);
    if (!node || node.kind !== 'SplitPart') continue;
    const splitNode = fn.values.get(node.split);
    if (!splitNode || splitNode.kind !== 'Split') continue;
    const idxC = getConst(fn, splitNode.index);
    if (!idxC || idxC.kind !== 'int' || idxC.value <= 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) continue;
    const k = Number(idxC.value);
    const parent = sliceMap.get(splitNode.input);
    if (!parent) continue;
    if (parent.end !== null && parent.start + k > parent.end) continue;

    if (finitePrefixRoots) {
      // Treat the outermost finite prefix `SplitPart(Split(unbounded, k), 0)` as a root of exact length `k`.
      // Any sub-split within `[0, k]` is guaranteed total once this prefix is evaluated.
      if (parent.end === null) {
        if (node.part === 0) {
          sliceMap.set(id, { base: id, start: 0, end: k, minReq: 0, isSlice: false });
        }
        continue;
      }
      if (node.part === 0) {
        sliceMap.set(id, { base: parent.base, start: parent.start, end: parent.start + k, minReq: 0, isSlice: true });
      } else {
        if (parent.start + k >= parent.end) continue;
        sliceMap.set(id, { base: parent.base, start: parent.start + k, end: parent.end, minReq: 0, isSlice: true });
      }
      continue;
    }

    const minReq = Math.max(parent.minReq, parent.start + k);
    if (node.part === 0) {
      sliceMap.set(id, { base: parent.base, start: parent.start, end: parent.start + k, minReq, isSlice: true });
    } else {
      // Ignore empty slices (e.g. `s.slice(4, 4)` where start === end) so split-chain never emits `OP_0 OP_SPLIT`
      if (parent.end !== null && parent.start + k >= parent.end) continue;
      sliceMap.set(id, { base: parent.base, start: parent.start + k, end: parent.end, minReq, isSlice: true });
    }
  }

  return sliceMap;
}

function collectObservedSliceIds(
  fn: IRFunction,
  sliceMap: Map<ValueId, SliceInfo>,
  finitePrefixRoots = false,
): Set<ValueId> {
  const observed = new Set<ValueId>();

  for (const node of fn.values.values()) {
    if (node.kind === 'SplitPart') continue;
    if (node.kind === 'Split') {
      const idxC = getConst(fn, node.index);
      const isConstChain = idxC?.kind === 'int' && idxC.value > 0n && idxC.value <= BigInt(MAX_STACK_ITEM_SIZE);
      const parent = sliceMap.get(node.input);
      if (
        isConstChain &&
        parent &&
        (!finitePrefixRoots || parent.end !== null) &&
        (parent.end === null || parent.start + Number(idxC.value) <= parent.end)
      ) {
        // Pure chain link: do NOT mark `node.input` as externally observed on account of this Split
        continue;
      }
      observed.add(node.input);
      observed.add(node.index);
      continue;
    }
    for (const opId of getNodeOperands(node)) {
      observed.add(opId);
    }
  }

  const scanBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          observed.add(stmt.condition);
          break;
        case 'TimeCheck':
          observed.add(stmt.value);
          break;
        case 'ParamSizeCheck':
          observed.add(stmt.param);
          break;
        case 'Check':
          observed.add(stmt.value);
          break;
        case 'UserCallStmt':
          for (const a of stmt.args) observed.add(a);
          break;
        case 'Return':
          for (const v of stmt.values) observed.add(v);
          break;
        case 'Branch':
          observed.add(stmt.condition);
          scanBlock(stmt.thenBlock);
          if (stmt.elseBlock) scanBlock(stmt.elseBlock);
          for (const p of stmt.phis) {
            observed.add(p.thenVal);
            observed.add(p.elseVal);
          }
          break;
        case 'Loop':
          observed.add(stmt.condition);
          scanBlock(stmt.body);
          for (const p of stmt.phis) {
            observed.add(p.initVal);
            observed.add(p.nextVal);
          }
          break;
      }
    }
  };
  scanBlock(fn.body);

  return observed;
}

function exprReferencesAny(
  values: Map<ValueId, IRNode>,
  rootId: ValueId,
  targets: Set<ValueId>,
  visited = new Set<ValueId>(),
): boolean {
  if (targets.has(rootId)) return true;
  if (visited.has(rootId)) return false;
  visited.add(rootId);
  const node = values.get(rootId);
  if (!node) return false;
  for (const opId of getNodeOperands(node)) {
    if (exprReferencesAny(values, opId, targets, visited)) return true;
  }
  return false;
}
