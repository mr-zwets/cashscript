import { BytesType, PrimitiveType } from '@cashscript/utils';
import { Class, GlobalFunction } from '../../ast/Globals.js';
import { BinaryOperator, UnaryOperator } from '../../ast/Operator.js';
import { compileCast } from '../../generation/utils.js';
import {
  ConstValue,
  IRBlock,
  IRFunction,
  ValueId,
  encodeConstValue,
  getNodeOperands,
  isLocallyTotal,
  replaceNodeOperands,
} from '../CashIR.js';

export const MAX_STACK_ITEM_SIZE = 10000;

export function getConst(fn: IRFunction, id: ValueId): ConstValue | undefined {
  const node = fn.values.get(id);
  return node?.kind === 'Const' ? node.value : undefined;
}

export function rewriteFunctionValues(fn: IRFunction, remap: Map<ValueId, ValueId>): void {
  const resolve = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (remap.has(cur) && remap.get(cur) !== cur && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };

  for (const [id, node] of fn.values) {
    if (remap.has(id)) continue;
    fn.values.set(id, replaceNodeOperands(node, resolve));
  }

  const rewriteBlock = (block: IRBlock): void => {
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
        case 'Check':
          stmt.value = resolve(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') arg.value = resolve(arg.value);
          }
          break;
        case 'UserCallStmt':
          stmt.args = stmt.args.map(resolve);
          break;
        case 'Return':
          stmt.values = stmt.values.map(resolve);
          break;
        case 'Branch':
          stmt.condition = resolve(stmt.condition);
          rewriteBlock(stmt.thenBlock);
          if (stmt.elseBlock) rewriteBlock(stmt.elseBlock);
          for (const phi of stmt.phis) {
            phi.thenVal = resolve(phi.thenVal);
            phi.elseVal = resolve(phi.elseVal);
          }
          break;
        case 'Loop':
          stmt.condition = resolve(stmt.condition);
          rewriteBlock(stmt.body);
          for (const phi of stmt.phis) {
            phi.initVal = resolve(phi.initVal);
            phi.nextVal = resolve(phi.nextVal);
          }
          break;
      }
    }
  };

  rewriteBlock(fn.body);
}

export function collectCheckedParamBounds(fn: IRFunction): Map<ValueId, number> {
  const bounds = new Map<ValueId, number>();
  for (const stmt of fn.body.statements) {
    if (stmt.kind === 'ParamSizeCheck') {
      bounds.set(stmt.param, stmt.bound);
    }
  }
  return bounds;
}

export function isDeeplyTotalWithBounds(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): boolean {
  const rid = resolve(id);
  if (visited.has(rid)) return true;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return false;

  if (node.kind === 'Split') {
    const idxC = getConst(fn, resolve(node.index));
    if (idxC?.kind !== 'int' || idxC.value < 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) return false;
    const baseLen = knownExactByteLength(fn, resolve, node.input, checkedParamBounds);
    if (baseLen === undefined || Number(idxC.value) > baseLen) return false;
    return isDeeplyTotalWithBounds(fn, resolve, node.input, checkedParamBounds, visited);
  }

  if (node.kind === 'SplitPart') {
    return isDeeplyTotalWithBounds(fn, resolve, node.split, checkedParamBounds, visited);
  }

  if (node.kind === 'Binary' && !node.numeric && node.op === BinaryOperator.PLUS) {
    const lMax = knownMaxByteLength(fn, resolve, node.left, checkedParamBounds);
    const rMax = knownMaxByteLength(fn, resolve, node.right, checkedParamBounds);
    if (lMax === undefined || rMax === undefined || lMax + rMax > MAX_STACK_ITEM_SIZE) return false;
    return (
      isDeeplyTotalWithBounds(fn, resolve, node.left, checkedParamBounds, visited) &&
      isDeeplyTotalWithBounds(fn, resolve, node.right, checkedParamBounds, visited)
    );
  }

  if (node.kind === 'Cast' && !node.isUnsafe && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
    const opMax = knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds);
    if (opMax === undefined || opMax > MAX_STACK_ITEM_SIZE) return false;
    return isDeeplyTotalWithBounds(fn, resolve, node.operand, checkedParamBounds, visited);
  }

  if (
    node.kind === 'LockingBytecode' &&
    node.arg !== undefined &&
    (node.className === Class.LOCKING_BYTECODE_P2PKH ||
      node.className === Class.LOCKING_BYTECODE_P2SH20 ||
      node.className === Class.LOCKING_BYTECODE_P2SH32)
  ) {
    const argMax = knownMaxByteLength(fn, resolve, node.arg, checkedParamBounds);
    const overhead = node.className === Class.LOCKING_BYTECODE_P2PKH ? 5 : 3;
    if (argMax === undefined || argMax + overhead > MAX_STACK_ITEM_SIZE) return false;
    return isDeeplyTotalWithBounds(fn, resolve, node.arg, checkedParamBounds, visited);
  }

  if (!isLocallyTotal(fn.values, node)) return false;
  for (const opId of getNodeOperands(node)) {
    if (!isDeeplyTotalWithBounds(fn, resolve, opId, checkedParamBounds, visited)) return false;
  }
  return true;
}

export function knownExactByteLength(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const rid = resolve(id);
  const bound = checkedParamBounds.get(rid);
  if (bound !== undefined) return bound;
  if (visited.has(rid)) return undefined;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return undefined;

  switch (node.kind) {
    case 'Const':
      return node.value.kind === 'bytes' ? node.value.value.byteLength : undefined;
    case 'Param':
      return undefined;
    case 'SplitPart': {
      const splitNode = fn.values.get(resolve(node.split));
      if (splitNode?.kind !== 'Split') return undefined;
      const idxC = getConst(fn, resolve(splitNode.index));
      if (idxC?.kind !== 'int' || idxC.value < 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) return undefined;
      const k = Number(idxC.value);
      if (node.part === 0) return k;
      const baseLen = knownExactByteLength(fn, resolve, splitNode.input, checkedParamBounds, visited);
      return baseLen !== undefined && k <= baseLen ? baseLen - k : undefined;
    }
    case 'Binary':
      if (!node.numeric && node.op === BinaryOperator.PLUS) {
        const l = knownExactByteLength(fn, resolve, node.left, checkedParamBounds, visited);
        const r = knownExactByteLength(fn, resolve, node.right, checkedParamBounds, visited);
        return l !== undefined && r !== undefined ? l + r : undefined;
      }
      return undefined;
    case 'Unary':
      if (node.op === UnaryOperator.REVERSE || node.op === UnaryOperator.INVERT) {
        return knownExactByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'Cast':
      if (!node.isUnsafe && node.from === PrimitiveType.INT && node.to instanceof BytesType && node.to.bound !== undefined) {
        return node.to.bound;
      }
      if (node.isUnsafe || compileCast(node.from, node.to, node.isUnsafe).length === 0) {
        return knownExactByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'BuiltinCall':
      if (node.fn === GlobalFunction.TO_PADDED_BYTES && node.args.length === 2) {
        const lenC = getConst(fn, resolve(node.args[1]));
        if (lenC?.kind === 'int' && lenC.value >= 0n && lenC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
          return Number(lenC.value);
        }
      }
      if (node.fn === GlobalFunction.SHA256 || node.fn === GlobalFunction.HASH256) return 32;
      if (node.fn === GlobalFunction.RIPEMD160 || node.fn === GlobalFunction.SHA1 || node.fn === GlobalFunction.HASH160) {
        return 20;
      }
      return undefined;
    case 'Introspect':
      return node.op === UnaryOperator.INPUT_OUTPOINT_HASH ? 32 : undefined;
    case 'LockingBytecode':
      if (node.arg !== undefined) {
        const argLen = knownExactByteLength(fn, resolve, node.arg, checkedParamBounds, visited);
        if (argLen !== undefined) {
          if (node.className === Class.LOCKING_BYTECODE_P2PKH) return argLen + 5;
          if (node.className === Class.LOCKING_BYTECODE_P2SH20 || node.className === Class.LOCKING_BYTECODE_P2SH32) {
            return argLen + 3;
          }
        }
      }
      return undefined;
    default:
      return undefined;
  }
}

export function knownMaxByteLength(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const exact = knownExactByteLength(fn, resolve, id, checkedParamBounds);
  if (exact !== undefined) return exact;
  const rid = resolve(id);
  if (visited.has(rid)) return undefined;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return undefined;

  switch (node.kind) {
    case 'Const':
      return encodeConstValue(node.value).byteLength;
    case 'Binary':
      if (!node.numeric && node.op === BinaryOperator.PLUS) {
        const l = knownMaxByteLength(fn, resolve, node.left, checkedParamBounds, visited);
        const r = knownMaxByteLength(fn, resolve, node.right, checkedParamBounds, visited);
        return l !== undefined && r !== undefined ? l + r : undefined;
      }
      return undefined;
    case 'Unary':
      if (node.op === UnaryOperator.REVERSE || node.op === UnaryOperator.INVERT) {
        return knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'Cast':
      if (!node.isUnsafe && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
        return knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      if (node.isUnsafe || compileCast(node.from, node.to, node.isUnsafe).length === 0) {
        return knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'SplitPart': {
      const splitNode = fn.values.get(resolve(node.split));
      if (splitNode?.kind !== 'Split') return undefined;
      return knownMaxByteLength(fn, resolve, splitNode.input, checkedParamBounds, visited);
    }
    default:
      return undefined;
  }
}

/**
 * Computes the set of ValueIds transitively needed by real statements (Requires, TimeChecks,
 * ParamSizeChecks, Checks, UserCallStmts, Returns, Branch/Loop conditions) plus Phi edges
 * feeding already-live Phis.
 */
export function computeDirectPhiUses(fn: IRFunction, countChecks = true): Set<ValueId> {
  const live = new Set<ValueId>();
  const markExpr = (id: ValueId): void => {
    if (live.has(id)) return;
    live.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) markExpr(opId);
  };

  // Collect all phis for fixpoint propagation
  const branchPhis: Array<{ id: ValueId; thenVal: ValueId; elseVal: ValueId }> = [];
  const loopPhis: Array<{ id: ValueId; exitId: ValueId; initVal: ValueId; nextVal: ValueId }> = [];

  const scanRoots = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          markExpr(stmt.condition);
          break;
        case 'TimeCheck':
          markExpr(stmt.value);
          break;
        case 'ParamSizeCheck':
          markExpr(stmt.param);
          break;
        case 'Check':
          if (countChecks) markExpr(stmt.value);
          break;
        case 'UserCallStmt':
          for (const a of stmt.args) markExpr(a);
          break;
        case 'Return':
          for (const v of stmt.values) markExpr(v);
          break;
        case 'Branch':
          markExpr(stmt.condition);
          scanRoots(stmt.thenBlock);
          if (stmt.elseBlock) scanRoots(stmt.elseBlock);
          for (const phi of stmt.phis) branchPhis.push(phi);
          break;
        case 'Loop':
          markExpr(stmt.condition);
          scanRoots(stmt.body);
          for (const phi of stmt.phis) loopPhis.push(phi);
          break;
      }
    }
  };

  scanRoots(fn.body);

  let changed = true;
  while (changed) {
    changed = false;
    const prevSize = live.size;
    for (const phi of branchPhis) {
      if (live.has(phi.id)) {
        markExpr(phi.thenVal);
        markExpr(phi.elseVal);
      }
    }
    for (const phi of loopPhis) {
      if (live.has(phi.id) || live.has(phi.exitId)) {
        markExpr(phi.initVal);
        markExpr(phi.nextVal);
      }
    }
    if (live.size !== prevSize) changed = true;
  }

  return live;
}

export function hasDeadPhi(fn: IRFunction): boolean {
  const directUses = computeDirectPhiUses(fn);
  const blockHasDeadPhi = (block: IRBlock): boolean =>
    block.statements.some((stmt) => {
      if (stmt.kind === 'Branch') {
        if (stmt.phis.some((phi) => !directUses.has(phi.id))) return true;
        return blockHasDeadPhi(stmt.thenBlock) || (stmt.elseBlock !== undefined && blockHasDeadPhi(stmt.elseBlock));
      }
      if (stmt.kind === 'Loop') {
        if (stmt.phis.some((phi) => !directUses.has(phi.id) && !directUses.has(phi.exitId))) return true;
        return blockHasDeadPhi(stmt.body);
      }
      return false;
    });
  return blockHasDeadPhi(fn.body);
}
