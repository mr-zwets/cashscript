import { binToHex } from '@bitauth/libauth';
import { GlobalFunction } from '../../ast/Globals.js';
import { IRFunction, IRNode, ValueId, isCommutativeBinaryOp, replaceNodeOperands } from '../CashIR.js';
import { rewriteFunctionValues } from './helpers.js';

/**
 * Pure Common Subexpression Elimination (Global Value Numbering).
 * LCSSA-safe: Phi nodes are never merged, and expressions depending on distinct
 * loop/branch Phis naturally get distinct value numbers.
 */
export function eliminateCommonSubexpressions(fn: IRFunction): void {
  const table = new Map<string, ValueId>();
  const remap = new Map<ValueId, ValueId>();

  const resolve = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (remap.has(cur) && remap.get(cur) !== cur && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };

  const ids = [...fn.values.keys()].sort((a, b) => a - b);
  for (const id of ids) {
    const raw = fn.values.get(id);
    if (!raw) continue;
    const node = replaceNodeOperands(raw, resolve);
    fn.values.set(id, node);

    const key = canonicalNodeKey(node);
    if (!key) continue;

    const existing = table.get(key);
    if (existing !== undefined && existing !== id) {
      remap.set(id, existing);
    } else {
      table.set(key, id);
    }
  }

  if (remap.size > 0) {
    rewriteFunctionValues(fn, remap);
  }
}

function canonicalNodeKey(node: IRNode): string | undefined {
  switch (node.kind) {
    case 'Param':
    case 'Phi':
      return undefined;
    case 'Const':
      if (node.value.kind === 'int') return `C:int:${node.value.value}`;
      if (node.value.kind === 'bool') return `C:bool:${node.value.value}`;
      return `C:bytes:${binToHex(node.value.value)}`;
    case 'Introspect':
      return `I:${node.op}:${node.index ?? ''}`;
    case 'Unary':
      return `U:${node.op}:${node.operand}`;
    case 'Cast':
      return `K:${node.from.toString()}:${node.to.toString()}:${node.isUnsafe}:${node.operand}`;
    case 'Binary': {
      let a = node.left;
      let b = node.right;
      if (isCommutativeBinaryOp(node) && a > b) {
        [a, b] = [b, a];
      }
      return `B:${node.op}:${node.numeric}:${a}:${b}`;
    }
    case 'Split':
      return `S:${node.input}:${node.index}`;
    case 'SplitPart':
      return `P:${node.split}:${node.part}`;
    case 'BuiltinCall': {
      const args =
        node.fn === GlobalFunction.MIN || node.fn === GlobalFunction.MAX ? [...node.args].sort((x, y) => x - y) : node.args;
      return `F:${node.fn}:${args.join(',')}`;
    }
    case 'MultiSig':
      return undefined;
    case 'UserCall':
      // Only CSE pure single-return/multi-return user calls (0-arg constants or pure functions)
      if (!node.isPure) return undefined;
      return `UC:${node.fnName}:${node.args.join(',')}`;
    case 'CallPart':
      return `CP:${node.call}:${node.part}`;
    case 'LockingBytecode':
      return `L:${node.className}:${node.arg ?? (node.chunks ?? []).join(',')}`;
  }
}
