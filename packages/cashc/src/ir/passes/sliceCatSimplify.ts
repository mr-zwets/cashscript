import { BytesType } from '@cashscript/utils';
import { BinaryOperator, UnaryOperator } from '../../ast/Operator.js';
import { IRBlock, IRFunction, IRNode, replaceNodeOperands, ValueId } from '../CashIR.js';

function getConstInt(fn: IRFunction, id: ValueId): number | undefined {
  const n = fn.values.get(id);
  if (n?.kind === 'Const' && n.value.kind === 'int' && n.value.value >= 0n && n.value.value <= 10000n) {
    return Number(n.value.value);
  }
  return undefined;
}

function exactLen(
  fn: IRFunction,
  id: ValueId,
  paramBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const pb = paramBounds.get(id);
  if (pb !== undefined) return pb;
  if (visited.has(id)) return undefined;
  visited.add(id);
  const n = fn.values.get(id);
  if (!n) return undefined;
  if (n.kind === 'Const' && n.value.kind === 'bytes') return n.value.value.byteLength;
  if (n.kind === 'SplitPart') {
    const sp = fn.values.get(n.split);
    if (sp?.kind !== 'Split') return undefined;
    const k = getConstInt(fn, sp.index);
    if (k === undefined) return undefined;
    if (n.part === 0) return k;
    const bl = exactLen(fn, sp.input, paramBounds, visited);
    return bl !== undefined && k <= bl ? bl - k : undefined;
  }
  if (n.kind === 'Binary' && !n.numeric && n.op === BinaryOperator.PLUS) {
    const l = exactLen(fn, n.left, paramBounds, visited);
    const r = exactLen(fn, n.right, paramBounds, visited);
    return l !== undefined && r !== undefined && l + r <= 10000 ? l + r : undefined;
  }
  if (n.kind === 'Unary' && (n.op === UnaryOperator.REVERSE || n.op === UnaryOperator.INVERT)) {
    return exactLen(fn, n.operand, paramBounds, visited);
  }
  if (n.kind === 'Cast' && n.isUnsafe) {
    return exactLen(fn, n.operand, paramBounds, visited);
  }
  return undefined;
}

function flattenByteCat(fn: IRFunction, id: ValueId): ValueId[] {
  const n = fn.values.get(id);
  if (n?.kind === 'Binary' && !n.numeric && n.op === BinaryOperator.PLUS) {
    return [...flattenByteCat(fn, n.left), ...flattenByteCat(fn, n.right)];
  }
  return [id];
}

function buildByteCat(fn: IRFunction, chunks: ValueId[], location?: IRNode['location']): ValueId {
  let acc = chunks[0];
  for (let i = 1; i < chunks.length; i += 1) {
    const nextId = fn.nextValueId++;
    fn.values.set(nextId, {
      id: nextId,
      kind: 'Binary',
      op: BinaryOperator.PLUS,
      left: acc,
      right: chunks[i],
      numeric: false,
      type: new BytesType(),
      location,
    });
    acc = nextId;
  }
  return acc;
}

function rewriteValues(fn: IRFunction, remap: Map<ValueId, ValueId>): void {
  if (remap.size === 0) return;
  const resolve = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (remap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };
  for (const [id, node] of fn.values) {
    if (remap.has(id)) continue;
    const updated = replaceNodeOperands(node, resolve);
    if (updated !== node) fn.values.set(id, updated);
  }
  const rwBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          stmt.condition = resolve(stmt.condition);
          break;
        case 'TimeCheck':
          stmt.value = resolve(stmt.value);
          break;
        case 'ParamSizeCheck':
          stmt.param = resolve(stmt.param);
          break;
        case 'KeepAlive':
          stmt.value = resolve(stmt.value);
          break;
        case 'Log':
          for (const a of stmt.args) if (a.kind === 'value') a.value = resolve(a.value);
          break;
        case 'UserCallStmt':
          stmt.args = stmt.args.map(resolve);
          break;
        case 'Return':
          stmt.values = stmt.values.map(resolve);
          break;
        case 'Branch':
          stmt.condition = resolve(stmt.condition);
          rwBlock(stmt.thenBlock);
          if (stmt.elseBlock) rwBlock(stmt.elseBlock);
          for (const p of stmt.phis) {
            p.thenVal = resolve(p.thenVal);
            p.elseVal = resolve(p.elseVal);
          }
          break;
        case 'Loop':
          stmt.hoisted = stmt.hoisted.map(resolve);
          for (const p of stmt.phis) {
            p.initVal = resolve(p.initVal);
            p.nextVal = resolve(p.nextVal);
          }
          stmt.condition = resolve(stmt.condition);
          rwBlock(stmt.body);
          break;
      }
    }
  };
  rwBlock(fn.body);
}

/**
 * Simplifies reassociated adjacent SplitPart concatenations and whole-value rebuild comparisons:
 * 1. `[..., Split(x, k)[0], Split(x, k)[1], ...]` -> `[..., x, ...]` when `k <= |x|` is proven
 *    (so eliminating the split cannot skip a split-bounds trap).
 * 2. `(prefix + Split(base, k)[1]) == base` when `|prefix| == k` and `k <= |base|` ->
 *    `prefix == Split(base, k)[0]` (and symmetric suffix form), avoiding needless `OP_CAT` rebuilds.
 */
export function simplifySliceCats(fn: IRFunction): boolean {
  const paramBounds = new Map<ValueId, number>();
  for (const s of fn.body.statements) {
    if (s.kind === 'ParamSizeCheck') paramBounds.set(s.param, s.bound);
  }

  const isSplitSafe = (splitId: ValueId): boolean => {
    const sp = fn.values.get(splitId);
    if (sp?.kind !== 'Split') return false;
    const k = getConstInt(fn, sp.index);
    if (k === undefined) return false;
    const bl = exactLen(fn, sp.input, paramBounds);
    return bl !== undefined && k <= bl;
  };

  // Mark CAT nodes that are operands of another CAT node so we only rewrite at maximal CAT roots
  const catChildren = new Set<ValueId>();
  for (const node of fn.values.values()) {
    if (node.kind === 'Binary' && !node.numeric && node.op === BinaryOperator.PLUS) {
      catChildren.add(node.left);
      catChildren.add(node.right);
    }
  }

  const remap = new Map<ValueId, ValueId>();

  // Pass 1: Fuse adjacent `SplitPart(S, 0) + SplitPart(S, 1)` inside flattened byte-CAT chains
  const catIds = [...fn.values.keys()].filter((id) => {
    const n = fn.values.get(id);
    return n?.kind === 'Binary' && !n.numeric && n.op === BinaryOperator.PLUS && !catChildren.has(id);
  });

  for (const id of catIds) {
    const node = fn.values.get(id);
    if (!node) continue;
    let chunks = flattenByteCat(fn, id);
    if (chunks.length < 2) continue;

    let changed = false;
    let progress = true;
    while (progress) {
      progress = false;
      const next: ValueId[] = [];
      let i = 0;
      while (i < chunks.length) {
        if (i + 1 < chunks.length) {
          const a = fn.values.get(chunks[i]);
          const b = fn.values.get(chunks[i + 1]);
          if (
            a?.kind === 'SplitPart' &&
            b?.kind === 'SplitPart' &&
            a.split === b.split &&
            a.part === 0 &&
            b.part === 1 &&
            isSplitSafe(a.split)
          ) {
            const sp = fn.values.get(a.split);
            if (sp?.kind === 'Split') {
              next.push(sp.input);
              i += 2;
              changed = true;
              progress = true;
              continue;
            }
          }
        }
        next.push(chunks[i]);
        i += 1;
      }
      chunks = next;
    }

    if (changed) {
      const replacement = chunks.length === 1 ? chunks[0] : buildByteCat(fn, chunks, node.location);
      remap.set(id, replacement);
    }
  }

  if (remap.size > 0) {
    rewriteValues(fn, remap);
  }

  // Pass 2: Simplify `(A + Split(base, k)[1]) == base` (when |A| == k and Split is safe) -> `A == Split(base, k)[0]`
  const eqRemap = new Map<ValueId, ValueId>();
  const existingSplitPart0 = new Map<ValueId, ValueId>();
  const existingSplitPart1 = new Map<ValueId, ValueId>();
  for (const [id, n] of fn.values) {
    if (n.kind === 'SplitPart') {
      if (n.part === 0) existingSplitPart0.set(n.split, id);
      else existingSplitPart1.set(n.split, id);
    }
  }

  const unwrapUnsafeCast = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (!seen.has(cur)) {
      seen.add(cur);
      const n = fn.values.get(cur);
      if (n?.kind === 'Cast' && n.isUnsafe) cur = n.operand;
      else break;
    }
    return cur;
  };

  for (const [id, node] of [...fn.values]) {
    if (node.kind !== 'Binary' || node.numeric || (node.op !== BinaryOperator.EQ && node.op !== BinaryOperator.NE)) {
      continue;
    }

    const trySide = (catId: ValueId, baseId: ValueId): boolean => {
      const catNode = fn.values.get(catId);
      if (!catNode || catNode.kind !== 'Binary' || catNode.numeric || catNode.op !== BinaryOperator.PLUS) return false;
      const baseUnwrapped = unwrapUnsafeCast(baseId);

      // Form A: `(prefix + Split(base, k)[1]) == base` where `|prefix| == k`
      const rightPart = fn.values.get(catNode.right);
      if (rightPart?.kind === 'SplitPart' && rightPart.part === 1 && isSplitSafe(rightPart.split)) {
        const sp = fn.values.get(rightPart.split);
        if (sp?.kind === 'Split' && unwrapUnsafeCast(sp.input) === baseUnwrapped) {
          const k = getConstInt(fn, sp.index);
          const prefLen = exactLen(fn, catNode.left, paramBounds);
          if (k !== undefined && prefLen === k) {
            let part0Id = existingSplitPart0.get(rightPart.split);
            if (part0Id === undefined) {
              part0Id = fn.nextValueId++;
              fn.values.set(part0Id, {
                id: part0Id,
                kind: 'SplitPart',
                split: rightPart.split,
                part: 0,
                type: new BytesType(k),
                location: node.location,
              });
              existingSplitPart0.set(rightPart.split, part0Id);
            }
            const newEqId = fn.nextValueId++;
            fn.values.set(newEqId, {
              ...node,
              id: newEqId,
              left: catNode.left,
              right: part0Id,
            });
            eqRemap.set(id, newEqId);
            return true;
          }
        }
      }

      // Form B: `(Split(base, k)[0] + suffix) == base` when `k + |suffix| <= 10000` (no OP_CAT overflow)
      const leftPart = fn.values.get(catNode.left);
      if (leftPart?.kind === 'SplitPart' && leftPart.part === 0 && isSplitSafe(leftPart.split)) {
        const sp = fn.values.get(leftPart.split);
        if (sp?.kind === 'Split' && unwrapUnsafeCast(sp.input) === baseUnwrapped) {
          const k = getConstInt(fn, sp.index);
          const suffLen = exactLen(fn, catNode.right, paramBounds);
          if (k !== undefined && suffLen !== undefined && k + suffLen <= 10000) {
            let part1Id = existingSplitPart1.get(leftPart.split);
            if (part1Id === undefined) {
              part1Id = fn.nextValueId++;
              fn.values.set(part1Id, {
                id: part1Id,
                kind: 'SplitPart',
                split: leftPart.split,
                part: 1,
                type: new BytesType(),
                location: node.location,
              });
              existingSplitPart1.set(leftPart.split, part1Id);
            }
            const newEqId = fn.nextValueId++;
            fn.values.set(newEqId, {
              ...node,
              id: newEqId,
              left: catNode.right,
              right: part1Id,
            });
            eqRemap.set(id, newEqId);
            return true;
          }
        }
      }
      return false;
    };

    if (!trySide(node.left, node.right)) {
      trySide(node.right, node.left);
    }
  }

  if (eqRemap.size > 0) {
    rewriteValues(fn, eqRemap);
  }

  return remap.size > 0 || eqRemap.size > 0;
}
