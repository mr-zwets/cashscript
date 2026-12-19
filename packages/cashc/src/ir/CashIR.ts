import {
  AbiInput,
  BytesType,
  encodeBool,
  encodeInt,
  Op,
  PrimitiveType,
  Script,
  scriptToBytecode,
  SingleLocationData,
  Type,
} from '@cashscript/utils';
import type { AstProofObligation } from '../ast/AST.js';
import { Class, GlobalFunction, TimeOp } from '../ast/Globals.js';
import { BinaryOperator, NullaryOperator, UnaryOperator } from '../ast/Operator.js';

export type ValueId = number;

export type ConstValue =
  | { kind: 'int'; value: bigint }
  | { kind: 'bool'; value: boolean }
  | { kind: 'bytes'; value: Uint8Array };

interface IRNodeBase {
  id: ValueId;
  type: Type;
  location?: SingleLocationData;
  name?: string;
}

export interface IRParamNode extends IRNodeBase {
  kind: 'Param';
  paramName: string;
  paramRole: 'contract' | 'selector' | 'function' | 'global';
  entryIndex: number;
}

export interface IRPhiNode extends IRNodeBase {
  kind: 'Phi';
  varName: string;
  phiKind: 'branch' | 'loop' | 'loopExit';
}

export interface IRConstNode extends IRNodeBase {
  kind: 'Const';
  value: ConstValue;
}

export interface IRIntrospectNode extends IRNodeBase {
  kind: 'Introspect';
  op: NullaryOperator | UnaryOperator;
  index?: ValueId;
}

export interface IRUnaryNode extends IRNodeBase {
  kind: 'Unary';
  op: UnaryOperator;
  operand: ValueId;
}

export interface IRBinaryNode extends IRNodeBase {
  kind: 'Binary';
  op: BinaryOperator;
  left: ValueId;
  right: ValueId;
  numeric: boolean;
}

export interface IRCastNode extends IRNodeBase {
  kind: 'Cast';
  from: Type;
  to: Type;
  isUnsafe: boolean;
  operand: ValueId;
  proofObligation?: AstProofObligation;
}

export interface IRSplitNode extends IRNodeBase {
  kind: 'Split';
  input: ValueId;
  index: ValueId;
}

export interface IRSplitPartNode extends IRNodeBase {
  kind: 'SplitPart';
  split: ValueId;
  part: 0 | 1;
}

export interface IRBuiltinCallNode extends IRNodeBase {
  kind: 'BuiltinCall';
  fn: GlobalFunction;
  args: ValueId[];
}

export interface IRMultiSigNode extends IRNodeBase {
  kind: 'MultiSig';
  sigs: ValueId[];
  pubkeys: ValueId[];
}

export interface IRUserCallNode extends IRNodeBase {
  kind: 'UserCall';
  fnName: string;
  args: ValueId[];
  returnTypes: Type[];
  isPure: boolean;
}

export interface IRCallPartNode extends IRNodeBase {
  kind: 'CallPart';
  call: ValueId;
  part: number;
}

export interface IRLockingBytecodeNode extends IRNodeBase {
  kind: 'LockingBytecode';
  className: Class;
  arg?: ValueId;
  chunks?: ValueId[];
}

export type IRNode =
  | IRParamNode
  | IRPhiNode
  | IRConstNode
  | IRIntrospectNode
  | IRUnaryNode
  | IRBinaryNode
  | IRCastNode
  | IRSplitNode
  | IRSplitPartNode
  | IRBuiltinCallNode
  | IRMultiSigNode
  | IRUserCallNode
  | IRCallPartNode
  | IRLockingBytecodeNode;

export interface IRBranchPhi {
  id: ValueId;
  varName: string;
  thenVal: ValueId;
  elseVal: ValueId;
}

export interface IRLoopPhi {
  id: ValueId;
  exitId: ValueId;
  varName: string;
  initVal: ValueId;
  nextVal: ValueId;
}

export interface IRRequireStmt {
  kind: 'Require';
  condition: ValueId;
  message?: string;
  location?: SingleLocationData;
}

export interface IRTimeCheckStmt {
  kind: 'TimeCheck';
  timeOp: TimeOp;
  value: ValueId;
  isGuard: boolean;
  message?: string;
  location?: SingleLocationData;
}

export interface IRParamSizeCheckStmt {
  kind: 'ParamSizeCheck';
  param: ValueId;
  bound: number;
  location?: SingleLocationData;
}

export interface IRBranchStmt {
  kind: 'Branch';
  condition: ValueId;
  thenBlock: IRBlock;
  elseBlock?: IRBlock;
  phis: IRBranchPhi[];
  location?: SingleLocationData;
  ifLocation?: SingleLocationData;
  elseLocation?: SingleLocationData;
  endLocation?: SingleLocationData;
}

export interface IRLoopStmt {
  kind: 'Loop';
  loopKind: 'while' | 'doWhile';
  phis: IRLoopPhi[];
  condition: ValueId;
  body: IRBlock;
  hoisted: ValueId[];
  location?: SingleLocationData;
  condEndLocation?: SingleLocationData;
  bodyLocation?: SingleLocationData;
  bodyEndLocation?: SingleLocationData;
  endLocation?: SingleLocationData;
}

export interface IRUserCallStmt {
  kind: 'UserCallStmt';
  fnName: string;
  args: ValueId[];
  location?: SingleLocationData;
}

export interface IRReturnStmt {
  kind: 'Return';
  values: ValueId[];
  location?: SingleLocationData;
}

export interface IRKeepAliveStmt {
  kind: 'KeepAlive';
  value: ValueId;
  location?: SingleLocationData;
}

export type IRLogArg = { kind: 'literal'; text: string } | { kind: 'value'; value: ValueId; type: string };

export interface IRLogStmt {
  kind: 'Log';
  args: IRLogArg[];
  location?: SingleLocationData;
}

export type IRStatement =
  | IRRequireStmt
  | IRTimeCheckStmt
  | IRParamSizeCheckStmt
  | IRBranchStmt
  | IRLoopStmt
  | IRUserCallStmt
  | IRReturnStmt
  | IRKeepAliveStmt
  | IRLogStmt;

export interface IRBlock {
  statements: IRStatement[];
}

export interface IRFunction {
  name: string;
  selectorIndex?: number;
  isGlobal?: boolean;
  returnCount?: number;
  isRecursive?: boolean;
  isConstant?: boolean;
  isPure?: boolean;
  asmBody?: Script;
  sourceFile?: string;
  location?: SingleLocationData;
  endLocation?: SingleLocationData;
  parameters?: AbiInput[];
  // Entry stack top-to-bottom (index 0 is top of VM stack on function entry)
  entryStack: ValueId[];
  contractParams: ValueId[];
  selectorParam?: ValueId;
  functionParams: ValueId[];
  body: IRBlock;
  values: Map<ValueId, IRNode>;
  nextValueId: ValueId;
  // Values explicitly marked as CSE candidates or materialized hints by OptimizeIR
  materializedHints: Set<ValueId>;
}

export interface IRDispatchLeaf {
  kind: 'leaf';
  armIndex: number;
}

export interface IRDispatchGroup {
  kind: 'group';
  /** Optional common prefix statements hoisted once before testing selector for this group */
  prefixFn?: IRFunction;
  /** Contract parameter indices (into contract.contractParams) referenced by prefixFn, in order */
  prefixContractIndices?: number[];
  /** Selector arm index checked by OP_IF */
  testArmIndex: number;
  /** Remaining arms executed in OP_ELSE */
  elseNode: IRDispatchNode;
}

export type IRDispatchNode = IRDispatchLeaf | IRDispatchGroup;

export interface IRContract {
  name: string;
  contractParams: Array<{ name: string; type: Type; location?: SingleLocationData }>;
  location?: SingleLocationData;
  endLocation?: SingleLocationData;
  globalFunctions: IRFunction[];
  functions: IRFunction[];
  dispatchPlan?: IRDispatchNode;
}

export function getNodeOperands(node: IRNode): ValueId[] {
  switch (node.kind) {
    case 'Param':
    case 'Phi':
    case 'Const':
      return [];
    case 'Introspect':
      return node.index !== undefined ? [node.index] : [];
    case 'Unary':
    case 'Cast':
      return [node.operand];
    case 'Binary':
      return [node.left, node.right];
    case 'Split':
      return [node.input, node.index];
    case 'SplitPart':
      return [node.split];
    case 'BuiltinCall':
      return node.args;
    case 'MultiSig':
      return [...node.sigs, ...node.pubkeys];
    case 'UserCall':
      return node.args;
    case 'CallPart':
      return [node.call];
    case 'LockingBytecode':
      if (node.arg !== undefined) return [node.arg];
      if (node.chunks !== undefined) return node.chunks;
      return [];
  }
}

export function replaceNodeOperands(node: IRNode, mapId: (id: ValueId) => ValueId): IRNode {
  switch (node.kind) {
    case 'Param':
    case 'Phi':
    case 'Const':
      return node;
    case 'Introspect':
      return node.index !== undefined ? { ...node, index: mapId(node.index) } : node;
    case 'Unary':
      return { ...node, operand: mapId(node.operand) };
    case 'Cast':
      return { ...node, operand: mapId(node.operand) };
    case 'Binary':
      return { ...node, left: mapId(node.left), right: mapId(node.right) };
    case 'Split':
      return { ...node, input: mapId(node.input), index: mapId(node.index) };
    case 'SplitPart':
      return { ...node, split: mapId(node.split) };
    case 'BuiltinCall':
      return { ...node, args: node.args.map(mapId) };
    case 'MultiSig':
      return { ...node, sigs: node.sigs.map(mapId), pubkeys: node.pubkeys.map(mapId) };
    case 'UserCall':
      return { ...node, args: node.args.map(mapId) };
    case 'CallPart':
      return { ...node, call: mapId(node.call) };
    case 'LockingBytecode':
      return {
        ...node,
        arg: node.arg !== undefined ? mapId(node.arg) : undefined,
        chunks: node.chunks?.map(mapId),
      };
  }
}

export function isNullaryIntrospection(op: NullaryOperator | UnaryOperator): op is NullaryOperator {
  return Object.values(NullaryOperator).includes(op as NullaryOperator);
}

/**
 * Returns true if evaluating `node` is guaranteed not to abort/trap on any inputs
 * (assuming its operands are already evaluated).
 */
export function isTotalNode(node: IRNode): boolean {
  switch (node.kind) {
    case 'Param':
    case 'Phi':
    case 'Const':
      return true;
    case 'Introspect':
      return isNullaryIntrospection(node.op);
    case 'Unary':
      return node.op === UnaryOperator.SIZE || node.op === UnaryOperator.REVERSE || node.op === UnaryOperator.INVERT;
    case 'Binary':
      return !node.numeric && (node.op === BinaryOperator.EQ || node.op === BinaryOperator.NE);
    case 'Cast':
      if (node.proofObligation) return false;
      if (node.isUnsafe) return true;
      if (node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL) return false;
      if (node.from === PrimitiveType.INT && node.to instanceof BytesType && node.to.bound !== undefined) return false;
      if (node.from instanceof BytesType && node.to === PrimitiveType.INT) return false;
      return true;
    case 'Split':
      return false;
    case 'SplitPart':
    case 'CallPart':
      return true;
    case 'BuiltinCall':
      return (
        node.fn === GlobalFunction.RIPEMD160 ||
        node.fn === GlobalFunction.SHA1 ||
        node.fn === GlobalFunction.SHA256 ||
        node.fn === GlobalFunction.HASH160 ||
        node.fn === GlobalFunction.HASH256
      );
    case 'MultiSig':
    case 'UserCall':
    case 'LockingBytecode':
      return false;
  }
}

/**
 * Returns true if `node` itself cannot abort/trap given that its operands have already
 * been evaluated (including non-overflowing numeric/boolean ops whose operands are
 * guaranteed to produce valid minimally-encoded VM numbers).
 */
export function isLocallyTotal(values: Map<ValueId, IRNode>, node: IRNode): boolean {
  if (node.kind === 'Cast' && node.proofObligation) return false;
  if (isTotalNode(node)) return true;
  if (node.kind === 'BuiltinCall' && node.fn === GlobalFunction.TO_PADDED_BYTES && node.args.length === 2) {
    const valNode = values.get(node.args[0]);
    const lenNode = values.get(node.args[1]);
    if (
      valNode?.kind === 'Const' &&
      valNode.value.kind === 'int' &&
      lenNode?.kind === 'Const' &&
      lenNode.value.kind === 'int' &&
      lenNode.value.value >= 0n &&
      lenNode.value.value <= 10000n &&
      encodeInt(valNode.value.value).byteLength <= Number(lenNode.value.value)
    ) {
      return true;
    }
  }
  const totalOnValidNums =
    (node.kind === 'Unary' && (node.op === UnaryOperator.NOT || node.op === UnaryOperator.NEGATE)) ||
    (node.kind === 'Binary' &&
      node.numeric &&
      (node.op === BinaryOperator.EQ ||
        node.op === BinaryOperator.NE ||
        node.op === BinaryOperator.LT ||
        node.op === BinaryOperator.LE ||
        node.op === BinaryOperator.GT ||
        node.op === BinaryOperator.GE ||
        node.op === BinaryOperator.AND ||
        node.op === BinaryOperator.OR)) ||
    (node.kind === 'Cast' && !node.isUnsafe && node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL) ||
    (node.kind === 'BuiltinCall' &&
      (node.fn === GlobalFunction.ABS ||
        node.fn === GlobalFunction.MIN ||
        node.fn === GlobalFunction.MAX ||
        node.fn === GlobalFunction.WITHIN));
  if (!totalOnValidNums) return false;
  for (const opId of getNodeOperands(node)) {
    const opNode = values.get(opId);
    if (!opNode || !producesValidVmNumber(opNode)) return false;
  }
  return true;
}

/**
 * Returns true if evaluating `id` and all of its transitive operands is guaranteed
 * not to abort/trap on any inputs.
 */
export function isDeeplyTotal(values: Map<ValueId, IRNode>, id: ValueId, visited = new Set<ValueId>()): boolean {
  if (visited.has(id)) return true;
  visited.add(id);
  const node = values.get(id);
  if (!node) return false;
  if (!isLocallyTotal(values, node)) return false;
  for (const opId of getNodeOperands(node)) {
    if (!isDeeplyTotal(values, opId, visited)) return false;
  }
  return true;
}

/**
 * Returns true if `node` is guaranteed to produce a minimally encoded VM number.
 */
export function producesValidVmNumber(node: IRNode): boolean {
  switch (node.kind) {
    case 'Const':
      return node.value.kind === 'int' || node.value.kind === 'bool';
    case 'Introspect':
      return (
        node.op === NullaryOperator.INPUT_INDEX ||
        node.op === NullaryOperator.INPUT_COUNT ||
        node.op === NullaryOperator.OUTPUT_COUNT ||
        node.op === NullaryOperator.VERSION ||
        node.op === NullaryOperator.LOCKTIME ||
        node.op === UnaryOperator.INPUT_VALUE ||
        node.op === UnaryOperator.INPUT_OUTPOINT_INDEX ||
        node.op === UnaryOperator.INPUT_SEQUENCE_NUMBER ||
        node.op === UnaryOperator.OUTPUT_VALUE ||
        node.op === UnaryOperator.INPUT_TOKEN_AMOUNT ||
        node.op === UnaryOperator.OUTPUT_TOKEN_AMOUNT
      );
    case 'Unary':
      return node.op === UnaryOperator.NOT || node.op === UnaryOperator.NEGATE || node.op === UnaryOperator.SIZE;
    case 'Binary':
      return (
        node.numeric ||
        node.op === BinaryOperator.LT ||
        node.op === BinaryOperator.LE ||
        node.op === BinaryOperator.GT ||
        node.op === BinaryOperator.GE ||
        node.op === BinaryOperator.EQ ||
        node.op === BinaryOperator.NE ||
        node.op === BinaryOperator.AND ||
        node.op === BinaryOperator.OR
      );
    case 'Cast':
      return (
        !node.isUnsafe &&
        ((node.from instanceof BytesType && node.to === PrimitiveType.INT) ||
          (node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL))
      );
    case 'BuiltinCall':
      return (
        node.fn === GlobalFunction.ABS ||
        node.fn === GlobalFunction.MIN ||
        node.fn === GlobalFunction.MAX ||
        node.fn === GlobalFunction.WITHIN ||
        node.fn === GlobalFunction.CHECKSIG ||
        node.fn === GlobalFunction.CHECKDATASIG
      );
    case 'MultiSig':
      return true;
    default:
      return false;
  }
}

/**
 * Returns true if `node` is guaranteed to produce a minimal 0/1 boolean (`0x` or `0x01`),
 * making it safe to eliminate `OP_IF` without changing BCH-2026 `SCRIPT_ERR_MINIMALIF` behavior.
 */
export function producesBool01(node: IRNode): boolean {
  switch (node.kind) {
    case 'Const':
      return node.value.kind === 'bool';
    case 'Unary':
      return node.op === UnaryOperator.NOT;
    case 'Binary':
      return (
        node.op === BinaryOperator.LT ||
        node.op === BinaryOperator.LE ||
        node.op === BinaryOperator.GT ||
        node.op === BinaryOperator.GE ||
        node.op === BinaryOperator.EQ ||
        node.op === BinaryOperator.NE ||
        node.op === BinaryOperator.AND ||
        node.op === BinaryOperator.OR
      );
    case 'Cast':
      return !node.isUnsafe && node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL;
    case 'BuiltinCall':
      return (
        node.fn === GlobalFunction.WITHIN || node.fn === GlobalFunction.CHECKSIG || node.fn === GlobalFunction.CHECKDATASIG
      );
    case 'MultiSig':
      return true;
    default:
      return false;
  }
}

export function encodeConstValue(value: ConstValue): Uint8Array {
  switch (value.kind) {
    case 'int':
      return encodeInt(value.value);
    case 'bool':
      return encodeBool(value.value);
    case 'bytes':
      return value.value;
  }
}

export function constByteSize(value: ConstValue): number {
  return scriptToBytecode([encodeConstValue(value)]).byteLength;
}

/**
 * Estimates the byte cost of emitting `id` from scratch (assuming already-materialized
 * inputs like `Param`/`Phi` cost 0 extra bytes to reference locally).
 */
export function estimateReemitCost(id: ValueId, values: Map<ValueId, IRNode>, visited = new Set<ValueId>()): number {
  if (visited.has(id)) return 1;
  const node = values.get(id);
  if (!node) return 1;

  switch (node.kind) {
    case 'Param':
    case 'Phi':
      return 0;
    case 'Const':
      return constByteSize(node.value);
    case 'Introspect': {
      if (node.index === undefined) return 1;
      const next = new Set(visited);
      next.add(id);
      return 1 + estimateReemitCost(node.index, values, next);
    }
    case 'Unary': {
      const next = new Set(visited);
      next.add(id);
      const opBytes = node.op === UnaryOperator.SIZE ? 2 : 1;
      return opBytes + estimateReemitCost(node.operand, values, next);
    }
    case 'Cast': {
      const next = new Set(visited);
      next.add(id);
      let opBytes = 0;
      if (!node.isUnsafe) {
        if (node.from === PrimitiveType.INT && node.to instanceof BytesType && node.to.bound !== undefined) {
          opBytes = 1 + constByteSize({ kind: 'int', value: BigInt(node.to.bound) });
        } else if (
          (node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL) ||
          (node.from instanceof BytesType && node.to === PrimitiveType.INT)
        ) {
          opBytes = 1;
        }
      }
      return opBytes + estimateReemitCost(node.operand, values, next);
    }
    case 'Binary': {
      const next = new Set(visited);
      next.add(id);
      const opBytes = !node.numeric && node.op === BinaryOperator.NE ? 2 : 1;
      return opBytes + estimateReemitCost(node.left, values, next) + estimateReemitCost(node.right, values, next);
    }
    case 'Split': {
      const next = new Set(visited);
      next.add(id);
      return 1 + estimateReemitCost(node.input, values, next) + estimateReemitCost(node.index, values, next);
    }
    case 'SplitPart': {
      const next = new Set(visited);
      next.add(id);
      return 1 + estimateReemitCost(node.split, values, next);
    }
    case 'BuiltinCall': {
      const next = new Set(visited);
      next.add(id);
      return 1 + node.args.reduce((sum, a) => sum + estimateReemitCost(a, values, next), 0);
    }
    case 'MultiSig': {
      const next = new Set(visited);
      next.add(id);
      return (
        4 +
        node.sigs.reduce((sum, a) => sum + estimateReemitCost(a, values, next), 0) +
        node.pubkeys.reduce((sum, a) => sum + estimateReemitCost(a, values, next), 0)
      );
    }
    case 'UserCall': {
      const next = new Set(visited);
      next.add(id);
      return 4 + node.args.reduce((sum, a) => sum + estimateReemitCost(a, values, next), 0);
    }
    case 'CallPart': {
      const next = new Set(visited);
      next.add(id);
      return 2 + estimateReemitCost(node.call, values, next);
    }
    case 'LockingBytecode': {
      const next = new Set(visited);
      next.add(id);
      if (node.className === Class.LOCKING_BYTECODE_P2PKH) {
        return 9 + (node.arg !== undefined ? estimateReemitCost(node.arg, values, next) : 0);
      }
      if (node.className === Class.LOCKING_BYTECODE_P2SH20 || node.className === Class.LOCKING_BYTECODE_P2SH32) {
        return 7 + (node.arg !== undefined ? estimateReemitCost(node.arg, values, next) : 0);
      }
      return 10 + (node.chunks ?? []).reduce((sum, c) => sum + estimateReemitCost(c, values, next), 0);
    }
  }
}

export function isCheapReemit(id: ValueId, values: Map<ValueId, IRNode>): boolean {
  const node = values.get(id);
  if (!node) return false;
  if (node.kind === 'Const') {
    return constByteSize(node.value) <= 2;
  }
  if (node.kind === 'Introspect' && node.index === undefined) {
    return true;
  }
  return false;
}

export function isCommutativeBinaryOp(node: IRBinaryNode): boolean {
  if (node.op === BinaryOperator.EQ || node.op === BinaryOperator.NE) return true;
  if (node.op === BinaryOperator.AND || node.op === BinaryOperator.OR) return true;
  if (node.op === BinaryOperator.BIT_AND || node.op === BinaryOperator.BIT_OR || node.op === BinaryOperator.BIT_XOR) {
    return true;
  }
  if (node.numeric && (node.op === BinaryOperator.PLUS || node.op === BinaryOperator.MUL)) return true;
  return false;
}

export function flippedComparisonOp(op: BinaryOperator): BinaryOperator | undefined {
  switch (op) {
    case BinaryOperator.LT:
      return BinaryOperator.GT;
    case BinaryOperator.LE:
      return BinaryOperator.GE;
    case BinaryOperator.GT:
      return BinaryOperator.LT;
    case BinaryOperator.GE:
      return BinaryOperator.LE;
    default:
      return undefined;
  }
}

export function isStackOp(op: number): boolean {
  return (
    op === Op.OP_DUP ||
    op === Op.OP_2DUP ||
    op === Op.OP_3DUP ||
    op === Op.OP_OVER ||
    op === Op.OP_2OVER ||
    op === Op.OP_PICK ||
    op === Op.OP_ROLL ||
    op === Op.OP_SWAP ||
    op === Op.OP_2SWAP ||
    op === Op.OP_ROT ||
    op === Op.OP_2ROT ||
    op === Op.OP_TUCK ||
    op === Op.OP_DROP ||
    op === Op.OP_2DROP ||
    op === Op.OP_NIP ||
    op === Op.OP_TOALTSTACK ||
    op === Op.OP_FROMALTSTACK
  );
}

/**
 * Computes how many times each ValueId is directly referenced by statements
 * and reachable value nodes within `fn`.
 */
export function computeUseCounts(fn: IRFunction): Map<ValueId, number> {
  const counts = new Map<ValueId, number>();
  const visitedExprs = new Set<ValueId>();

  const bump = (id: ValueId): void => {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  };

  const visitExpr = (id: ValueId): void => {
    bump(id);
    if (visitedExprs.has(id)) return;
    visitedExprs.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) {
      visitExpr(opId);
    }
  };

  const visitBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          visitExpr(stmt.condition);
          break;
        case 'TimeCheck':
          visitExpr(stmt.value);
          break;
        case 'ParamSizeCheck':
          visitExpr(stmt.param);
          break;
        case 'KeepAlive':
          visitExpr(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') visitExpr(arg.value);
          }
          break;
        case 'UserCallStmt':
          for (const a of stmt.args) visitExpr(a);
          break;
        case 'Return':
          for (const v of stmt.values) visitExpr(v);
          break;
        case 'Branch':
          visitExpr(stmt.condition);
          visitBlock(stmt.thenBlock);
          if (stmt.elseBlock) visitBlock(stmt.elseBlock);
          for (const phi of stmt.phis) {
            visitExpr(phi.thenVal);
            visitExpr(phi.elseVal);
          }
          break;
        case 'Loop':
          for (const h of stmt.hoisted) visitExpr(h);
          for (const phi of stmt.phis) {
            visitExpr(phi.initVal);
            visitExpr(phi.nextVal);
          }
          visitExpr(stmt.condition);
          visitBlock(stmt.body);
          break;
      }
    }
  };

  visitBlock(fn.body);
  return counts;
}
