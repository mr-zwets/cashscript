import { BytesType, encodeNullDataScript, encodeString, PrimitiveType, TupleType, Type } from '@cashscript/utils';
import {
  ArrayNode,
  AssignNode,
  Ast,
  BinaryOpNode,
  BlockNode,
  BoolLiteralNode,
  BranchNode,
  CastNode,
  ConsoleStatementNode,
  ContractNode,
  DoWhileNode,
  ExpressionNode,
  ForNode,
  FunctionCallNode,
  FunctionCallStatementNode,
  FunctionDefinitionNode,
  HexLiteralNode,
  IdentifierNode,
  InstantiationNode,
  IntLiteralNode,
  LiteralNode,
  NullaryOpNode,
  ParameterNode,
  RequireNode,
  ReturnNode,
  SliceNode,
  StatementNode,
  StringLiteralNode,
  TimeOpNode,
  TupleAssignmentNode,
  TupleIndexOpNode,
  UnaryOpNode,
  VariableDefinitionNode,
  WhileNode,
} from '../ast/AST.js';
import { Class, GlobalFunction } from '../ast/Globals.js';
import { BinaryOperator, UnaryOperator } from '../ast/Operator.js';
import type { InternalCompilerOptions } from '../compiler.js';
import { collectFunctionCalls, isRecursive } from '../generation/inlining.js';
import { end, start } from '../generation/utils.js';
import { getCompileTimeBytes, isNumericType } from '../utils.js';
import {
  constByteSize,
  ConstValue,
  getNodeOperands,
  IRBlock,
  IRBranchPhi,
  IRContract,
  IRFunction,
  IRLogArg,
  IRLoopPhi,
  IRNode,
  IRStatement,
  isDeeplyTotal,
  ValueId,
} from './CashIR.js';

export class CashIRUnsupportedError extends Error {
  constructor(message: string) {
    super(`CashIR unsupported construct: ${message}`);
    this.name = 'CashIRUnsupportedError';
  }
}

const UNARY_INTROSPECTION_OPS = new Set<UnaryOperator>([
  UnaryOperator.INPUT_VALUE,
  UnaryOperator.INPUT_LOCKING_BYTECODE,
  UnaryOperator.INPUT_OUTPOINT_HASH,
  UnaryOperator.INPUT_OUTPOINT_INDEX,
  UnaryOperator.INPUT_UNLOCKING_BYTECODE,
  UnaryOperator.INPUT_SEQUENCE_NUMBER,
  UnaryOperator.OUTPUT_VALUE,
  UnaryOperator.OUTPUT_LOCKING_BYTECODE,
  UnaryOperator.INPUT_TOKEN_CATEGORY,
  UnaryOperator.INPUT_NFT_COMMITMENT,
  UnaryOperator.INPUT_TOKEN_AMOUNT,
  UnaryOperator.OUTPUT_TOKEN_CATEGORY,
  UnaryOperator.OUTPUT_NFT_COMMITMENT,
  UnaryOperator.OUTPUT_TOKEN_AMOUNT,
]);

interface GlobalFnMeta {
  node: FunctionDefinitionNode;
  returnTypes: Type[];
  isRecursive: boolean;
  isConstant: boolean;
  isPure: boolean;
  inlineConst?: { value: ConstValue; type: Type };
}

export function lowerAstToIR(ast: Ast, options: InternalCompilerOptions): IRContract {
  if (!ast.contract) {
    throw new CashIRUnsupportedError('missing contract declaration');
  }

  const contract = ast.contract;
  const globalMeta = analyzeGlobalFunctions(ast, options);

  const globalFunctions: IRFunction[] = [];
  for (const fn of ast.functions) {
    const meta = globalMeta.get(fn.name)!;
    if (meta.inlineConst) continue; // small/single-use global constants are inlined directly as IRConstNode
    globalFunctions.push(lowerGlobalFunction(fn, meta, globalMeta, options));
  }

  const isMultiFunction = contract.functions.length > 1;
  const irFunctions = contract.functions.map((fn, index) =>
    lowerContractFunction(contract, fn, isMultiFunction ? index : undefined, globalMeta, options),
  );

  return {
    name: contract.name,
    contractParams: contract.parameters.map((p) => ({ name: p.name, type: p.type, location: start(p) })),
    location: start(contract),
    endLocation: end(contract),
    globalFunctions,
    functions: irFunctions,
  };
}

function analyzeGlobalFunctions(ast: Ast, options: InternalCompilerOptions): Map<string, GlobalFnMeta> {
  const metaMap = new Map<string, GlobalFnMeta>();
  const allCalls = [ast.contract!, ...ast.functions].flatMap((n) => collectFunctionCalls(n));
  const callCounts = new Map<string, number>();
  for (const call of allCalls) {
    callCounts.set(call.identifier.name, (callCounts.get(call.identifier.name) ?? 0) + 1);
  }

  const globalNames = new Set<string>(ast.functions.map((fn) => fn.name));

  for (const fn of ast.functions) {
    const rec = isRecursive(fn);
    const isConstant = fn.constant !== undefined;
    let inlineConst: { value: ConstValue; type: Type } | undefined;

    if (isConstant && !options.disableInlining && fn.constant?.value instanceof LiteralNode) {
      const cv = literalToConstValue(fn.constant.value);
      if (cv) {
        const size = constByteSize(cv);
        const uses = callCounts.get(fn.name) ?? 0;
        // Inline constants whose push size <= 4B (always <= OP_DEFINE + OP_INVOKE) or used <= 1 time
        if (size <= 4 || uses <= 1) {
          inlineConst = { value: cv, type: fn.constant.type };
        }
      }
    }

    metaMap.set(fn.name, {
      node: fn,
      returnTypes: fn.returnTypes ?? [],
      isRecursive: rec,
      isConstant,
      isPure: !rec && fn.asmBody === undefined && hasNoDirectSideEffects(fn.body, globalNames),
      inlineConst,
    });
  }

  // Propagate impurity through call graph
  let changed = true;
  while (changed) {
    changed = false;
    for (const meta of metaMap.values()) {
      if (!meta.isPure) continue;
      const calls = collectFunctionCalls(meta.node.body);
      for (const c of calls) {
        const callee = metaMap.get(c.identifier.name);
        if (callee && !callee.isPure) {
          meta.isPure = false;
          changed = true;
          break;
        }
      }
    }
  }

  return metaMap;
}

function hasNoDirectSideEffects(node: StatementNode, globalNames: Set<string>): boolean {
  if (
    node instanceof RequireNode ||
    node instanceof TimeOpNode ||
    node instanceof FunctionCallStatementNode ||
    node instanceof ConsoleStatementNode ||
    node instanceof WhileNode ||
    node instanceof DoWhileNode ||
    node instanceof ForNode
  ) {
    return false;
  }
  if (node instanceof BlockNode) {
    return (node.statements ?? []).every((s) => hasNoDirectSideEffects(s, globalNames));
  }
  if (node instanceof BranchNode) {
    return (
      isTotalAstExpr(node.condition, globalNames) &&
      hasNoDirectSideEffects(node.ifBlock, globalNames) &&
      (!node.elseBlock || hasNoDirectSideEffects(node.elseBlock, globalNames))
    );
  }
  if (node instanceof VariableDefinitionNode) {
    return isTotalAstExpr(node.expression, globalNames);
  }
  if (node instanceof AssignNode) {
    return isTotalAstExpr(node.expression, globalNames);
  }
  if (node instanceof TupleAssignmentNode) {
    return isTotalAstExpr(node.tuple, globalNames);
  }
  if (node instanceof ReturnNode) {
    return node.expressions.every((e) => isTotalAstExpr(e, globalNames));
  }
  return false;
}

function isTotalAstExpr(expr: ExpressionNode, globalNames: Set<string>): boolean {
  if (
    expr instanceof IntLiteralNode ||
    expr instanceof BoolLiteralNode ||
    expr instanceof HexLiteralNode ||
    expr instanceof StringLiteralNode ||
    expr instanceof IdentifierNode ||
    expr instanceof NullaryOpNode
  ) {
    return true;
  }
  if (expr instanceof UnaryOpNode) {
    if (UNARY_INTROSPECTION_OPS.has(expr.operator)) return false;
    if (
      expr.operator === UnaryOperator.SIZE ||
      expr.operator === UnaryOperator.REVERSE ||
      expr.operator === UnaryOperator.INVERT
    ) {
      return isTotalAstExpr(expr.expression, globalNames);
    }
    return false;
  }
  if (expr instanceof BinaryOpNode) {
    if (expr.operator === BinaryOperator.SPLIT) return false;
    const numeric = isNumericType(expr.left.type) && isNumericType(expr.right.type);
    if (!numeric && (expr.operator === BinaryOperator.EQ || expr.operator === BinaryOperator.NE)) {
      return isTotalAstExpr(expr.left, globalNames) && isTotalAstExpr(expr.right, globalNames);
    }
    return false;
  }
  if (expr instanceof CastNode) {
    if (!expr.isUnsafe) {
      const from = expr.expression.type;
      const to = expr.type;
      if (from === PrimitiveType.INT && to === PrimitiveType.BOOL) return false;
      if (from === PrimitiveType.INT && to instanceof BytesType && to.bound !== undefined) return false;
      if (from instanceof BytesType && to === PrimitiveType.INT) return false;
    }
    return isTotalAstExpr(expr.expression, globalNames);
  }
  if (expr instanceof TupleIndexOpNode) {
    return isTotalAstExpr(expr.tuple, globalNames);
  }
  if (expr instanceof ArrayNode) {
    return expr.elements.every((e) => isTotalAstExpr(e, globalNames));
  }
  if (expr instanceof FunctionCallNode) {
    const fnName = expr.identifier.name;
    const isTotalHash =
      fnName === GlobalFunction.RIPEMD160 ||
      fnName === GlobalFunction.SHA1 ||
      fnName === GlobalFunction.SHA256 ||
      fnName === GlobalFunction.HASH160 ||
      fnName === GlobalFunction.HASH256;
    if (isTotalHash || globalNames.has(fnName)) {
      return expr.parameters.every((p) => isTotalAstExpr(p, globalNames));
    }
    return false;
  }
  return false;
}

function exprDependsOn(
  values: Map<ValueId, IRNode>,
  rootId: ValueId,
  targetId: ValueId,
  visited = new Set<ValueId>(),
): boolean {
  if (rootId === targetId) return true;
  if (visited.has(rootId)) return false;
  visited.add(rootId);
  const node = values.get(rootId);
  if (!node) return false;
  for (const opId of getNodeOperands(node)) {
    if (exprDependsOn(values, opId, targetId, visited)) return true;
  }
  return false;
}

function literalToConstValue(lit: LiteralNode): ConstValue | undefined {
  if (lit instanceof IntLiteralNode) return { kind: 'int', value: lit.value };
  if (lit instanceof BoolLiteralNode) return { kind: 'bool', value: lit.value };
  if (lit instanceof HexLiteralNode) return { kind: 'bytes', value: lit.value };
  if (lit instanceof StringLiteralNode) return { kind: 'bytes', value: encodeString(lit.value) };
  return undefined;
}

function collectAssignedNames(node: StatementNode, out = new Set<string>()): Set<string> {
  if (node instanceof BlockNode) {
    for (const s of node.statements ?? []) collectAssignedNames(s, out);
  } else if (node instanceof AssignNode) {
    out.add(node.identifier.name);
  } else if (node instanceof TupleAssignmentNode) {
    for (const t of node.targets) {
      if (t.isReassignment) out.add(t.identifier.name);
    }
  } else if (node instanceof BranchNode) {
    collectAssignedNames(node.ifBlock, out);
    if (node.elseBlock) collectAssignedNames(node.elseBlock, out);
  } else if (node instanceof WhileNode || node instanceof DoWhileNode) {
    collectAssignedNames(node.block, out);
  } else if (node instanceof ForNode) {
    if (node.init instanceof AssignNode) out.add(node.init.identifier.name);
    collectAssignedNames(node.block, out);
    collectAssignedNames(node.update, out);
  }
  return out;
}

type NewIRNode = IRNode extends infer N ? (N extends IRNode ? Omit<N, 'id'> : never) : never;

class FunctionLowerer {
  readonly values = new Map<ValueId, IRNode>();
  nextValueId: ValueId = 0;
  private readonly env = new Map<string, ValueId>();

  constructor(
    private readonly options: InternalCompilerOptions,
    private readonly globalMeta: Map<string, GlobalFnMeta>,
  ) {}

  addNode(node: NewIRNode): ValueId {
    const id = this.nextValueId;
    this.nextValueId += 1;
    this.values.set(id, { ...node, id } as IRNode);
    return id;
  }

  lowerContract(contract: ContractNode, fn: FunctionDefinitionNode, selectorIndex: number | undefined): IRFunction {
    const entryStack: ValueId[] = [];
    const contractParams: ValueId[] = [];
    const functionParams: ValueId[] = [];
    let selectorParam: ValueId | undefined;

    // Initial VM stack top-to-bottom: [contractParams..., (selector?), functionParams...]
    for (const param of contract.parameters) {
      const id = this.addNode({
        kind: 'Param',
        type: param.type,
        paramName: param.name,
        paramRole: 'contract',
        entryIndex: entryStack.length,
        name: param.name,
        location: start(param),
      });
      entryStack.push(id);
      contractParams.push(id);
      this.env.set(param.name, id);
    }

    if (selectorIndex !== undefined) {
      selectorParam = this.addNode({
        kind: 'Param',
        type: PrimitiveType.INT,
        paramName: '(selector)',
        paramRole: 'selector',
        entryIndex: entryStack.length,
        name: '(selector)',
        location: start(fn),
      });
      entryStack.push(selectorParam);
    }

    for (const param of fn.parameters) {
      const id = this.addNode({
        kind: 'Param',
        type: param.type,
        paramName: param.name,
        paramRole: 'function',
        entryIndex: entryStack.length,
        name: param.name,
        location: start(param),
      });
      entryStack.push(id);
      functionParams.push(id);
      this.env.set(param.name, id);
    }

    const prologueStatements: IRStatement[] = [];
    if (this.options.enforceFunctionParameterTypes) {
      for (let i = 0; i < fn.parameters.length; i += 1) {
        this.lowerParamTypeEnforcement(fn.parameters[i], functionParams[i], prologueStatements);
      }
    }

    const bodyBlock = this.lowerBlock(fn.body);
    return {
      name: fn.name,
      selectorIndex,
      isGlobal: false,
      sourceFile: fn.sourceFile,
      location: start(fn),
      endLocation: end(fn),
      parameters: fn.parameters.map((p) => ({
        name: p.name,
        type: p.type.toString(),
        ...(p.structName ? { struct: p.structName } : {}),
      })),
      entryStack,
      contractParams,
      selectorParam,
      functionParams,
      body: { statements: [...prologueStatements, ...bodyBlock.statements] },
      values: this.values,
      nextValueId: this.nextValueId,
      materializedHints: new Set(),
    };
  }

  lowerGlobal(fn: FunctionDefinitionNode, meta: GlobalFnMeta): IRFunction {
    const entryStack: ValueId[] = [];
    const functionParams: ValueId[] = [];

    // Global function calling convention: caller pushes arg0, arg1, ..., arg_{n-1},
    // so on function entry, top-of-stack (index 0) is param[n-1] and bottom is param[0].
    for (let i = fn.parameters.length - 1; i >= 0; i -= 1) {
      const param = fn.parameters[i];
      const id = this.addNode({
        kind: 'Param',
        type: param.type,
        paramName: param.name,
        paramRole: 'global',
        entryIndex: entryStack.length,
        name: param.name,
        location: start(param),
      });
      entryStack.push(id);
      functionParams.push(id);
      this.env.set(param.name, id);
    }

    const bodyBlock = fn.asmBody !== undefined ? { statements: [] } : this.lowerBlock(fn.body);
    return {
      name: fn.name,
      isGlobal: true,
      returnCount: meta.returnTypes.length,
      isRecursive: meta.isRecursive,
      isConstant: meta.isConstant,
      isPure: meta.isPure,
      sourceFile: fn.sourceFile,
      location: start(fn),
      endLocation: end(fn),
      parameters: fn.parameters.map((p) => ({
        name: p.name,
        type: p.type.toString(),
        ...(p.structName ? { struct: p.structName } : {}),
      })),
      ...(fn.asmBody !== undefined ? { asmBody: [...fn.asmBody] } : {}),
      entryStack,
      contractParams: [],
      functionParams,
      body: bodyBlock,
      values: this.values,
      nextValueId: this.nextValueId,
      materializedHints: new Set(),
    };
  }

  private lowerParamTypeEnforcement(param: ParameterNode, paramId: ValueId, statements: IRStatement[]): void {
    if (param.symbol?.isUnused()) return;

    if (param.type === PrimitiveType.BOOL) {
      const coerced = this.addNode({
        kind: 'Cast',
        type: PrimitiveType.BOOL,
        from: PrimitiveType.INT,
        to: PrimitiveType.BOOL,
        isUnsafe: false,
        operand: paramId,
        name: param.name,
        location: start(param),
      });
      this.env.set(param.name, coerced);
      statements.push({ kind: 'KeepAlive', value: coerced, location: start(param) });
      return;
    }

    if (param.type instanceof BytesType && param.type.bound !== undefined) {
      statements.push({
        kind: 'ParamSizeCheck',
        param: paramId,
        bound: param.type.bound,
        location: start(param),
      });
    }
  }

  private lowerBlock(block: StatementNode): IRBlock {
    const statements: IRStatement[] = [];
    const list = block instanceof BlockNode ? (block.statements ?? []) : [block];
    for (const stmt of list) {
      this.lowerStatement(stmt, statements);
    }
    return { statements };
  }

  private pushKeepAliveIfNeeded(out: IRStatement[], valId: ValueId, location?: IRStatement['location']): void {
    if (isDeeplyTotal(this.values, valId)) return;
    const last = out.at(-1);
    if (last?.kind === 'KeepAlive' && last.value === valId) return;
    out.push({ kind: 'KeepAlive', value: valId, location });
  }

  private lowerStatement(stmt: StatementNode, out: IRStatement[]): void {
    if (stmt instanceof VariableDefinitionNode) {
      const valId = this.lowerExpr(stmt.expression, out);
      const node = this.values.get(valId);
      if (node && !node.name) node.name = stmt.name;
      if (!stmt.symbol?.isUnused()) {
        this.env.set(stmt.name, valId);
      }
      // Pin non-total evaluations at their definition site so they are never skipped
      // when only used conditionally (or never used); OptimizeIR strips redundant KeepAlives
      // whenever the value is unconditionally evaluated in the same block.
      this.pushKeepAliveIfNeeded(out, valId, end(stmt));
      return;
    }

    if (stmt instanceof TupleAssignmentNode) {
      const tupleId = this.lowerExpr(stmt.tuple, out);
      const tupleNode = this.values.get(tupleId);
      if (!tupleNode) {
        throw new CashIRUnsupportedError('missing tuple expression node');
      }

      const tupleType = stmt.tuple.type;
      const partIds: ValueId[] = [];

      if (tupleNode.kind === 'Split') {
        const part0Type =
          tupleType instanceof TupleType ? tupleType.elementTypes[0] : (stmt.targets[0].type ?? new BytesType());
        const part1Type =
          tupleType instanceof TupleType ? tupleType.elementTypes[1] : (stmt.targets[1].type ?? new BytesType());
        partIds.push(
          this.addNode({
            kind: 'SplitPart',
            type: part0Type,
            split: tupleId,
            part: 0,
            name: stmt.targets[0].identifier.name,
            location: end(stmt),
          }),
          this.addNode({
            kind: 'SplitPart',
            type: part1Type,
            split: tupleId,
            part: 1,
            name: stmt.targets[1].identifier.name,
            location: end(stmt),
          }),
        );
      } else if (tupleNode.kind === 'UserCall') {
        for (let i = 0; i < stmt.targets.length; i += 1) {
          const partType =
            tupleType instanceof TupleType
              ? tupleType.elementTypes[i]
              : (tupleNode.returnTypes[i] ?? stmt.targets[i].type ?? PrimitiveType.INT);
          partIds.push(
            this.addNode({
              kind: 'CallPart',
              type: partType,
              call: tupleId,
              part: i,
              name: stmt.targets[i].identifier.name,
              location: end(stmt),
            }),
          );
        }
      } else {
        throw new CashIRUnsupportedError(`tuple assignment from ${tupleNode.kind}`);
      }

      let anyUsed = false;
      let firstUsedPartId: ValueId | undefined;
      for (let i = 0; i < stmt.targets.length; i += 1) {
        const target = stmt.targets[i];
        if (!target.identifier.symbol?.isUnused()) {
          if (target.isReassignment) {
            const prevId = this.env.get(target.identifier.name);
            if (prevId !== undefined && !exprDependsOn(this.values, tupleId, prevId)) {
              this.pushKeepAliveIfNeeded(out, prevId, end(stmt));
            }
          }
          this.env.set(target.identifier.name, partIds[i]);
          if (firstUsedPartId === undefined) firstUsedPartId = partIds[i];
          anyUsed = true;
        }
      }
      const keepPartId = firstUsedPartId ?? partIds[0];
      if (!anyUsed || (tupleNode.kind === 'UserCall' && !tupleNode.isPure)) {
        out.push({ kind: 'KeepAlive', value: keepPartId, location: end(stmt) });
      } else {
        this.pushKeepAliveIfNeeded(out, keepPartId, end(stmt));
      }
      return;
    }

    if (stmt instanceof AssignNode) {
      const valId = this.lowerExpr(stmt.expression, out);
      if (!stmt.identifier.symbol?.isUnused()) {
        const prevId = this.env.get(stmt.identifier.name);
        if (prevId !== undefined && !exprDependsOn(this.values, valId, prevId)) {
          this.pushKeepAliveIfNeeded(out, prevId, end(stmt));
        }
        this.env.set(stmt.identifier.name, valId);
      }
      this.pushKeepAliveIfNeeded(out, valId, end(stmt));
      return;
    }

    if (stmt instanceof RequireNode) {
      const condId = this.lowerExpr(stmt.expression, out);
      out.push({
        kind: 'Require',
        condition: condId,
        message: stmt.message,
        location: end(stmt),
      });
      return;
    }

    if (stmt instanceof TimeOpNode) {
      const valId = this.lowerExpr(stmt.expression, out);
      out.push({
        kind: 'TimeCheck',
        timeOp: stmt.timeOp,
        value: valId,
        isGuard: stmt.isGuard,
        message: stmt.message,
        location: end(stmt),
      });
      return;
    }

    if (stmt instanceof FunctionCallStatementNode) {
      const call = stmt.functionCall;
      const fnName = call.identifier.name;
      if (!this.globalMeta.has(fnName)) {
        throw new CashIRUnsupportedError(`non-global function call statement '${fnName}'`);
      }
      const args = call.parameters.map((p) => this.lowerExpr(p, out));
      out.push({
        kind: 'UserCallStmt',
        fnName,
        args,
        location: end(stmt),
      });
      return;
    }

    if (stmt instanceof ReturnNode) {
      const values = stmt.expressions.map((e) => this.lowerExpr(e, out));
      out.push({
        kind: 'Return',
        values,
        location: end(stmt),
      });
      return;
    }

    if (stmt instanceof BranchNode) {
      const condId = this.lowerExpr(stmt.condition, out);
      const envBefore = new Map(this.env);

      const thenBlock = this.lowerBlock(stmt.ifBlock);
      const envThen = new Map(this.env);

      this.restoreEnv(envBefore);
      let elseBlock: IRBlock | undefined;
      let envElse: Map<string, ValueId>;
      if (stmt.elseBlock) {
        elseBlock = this.lowerBlock(stmt.elseBlock);
        envElse = new Map(this.env);
        this.restoreEnv(envBefore);
      } else {
        envElse = envBefore;
      }

      const phis: IRBranchPhi[] = [];
      for (const [varName, beforeId] of envBefore) {
        const thenVal = envThen.get(varName) ?? beforeId;
        const elseVal = envElse.get(varName) ?? beforeId;
        if (thenVal !== elseVal) {
          const beforeNode = this.values.get(beforeId);
          const phiId = this.addNode({
            kind: 'Phi',
            type: beforeNode?.type ?? PrimitiveType.INT,
            varName,
            phiKind: 'branch',
            name: varName,
            location: start(stmt),
          });
          phis.push({ id: phiId, varName, thenVal, elseVal });
          this.env.set(varName, phiId);
        } else {
          // Both branches leave the same value in the variable, which can differ from its value before the branch
          this.env.set(varName, thenVal);
        }
      }

      out.push({
        kind: 'Branch',
        condition: condId,
        thenBlock,
        elseBlock,
        phis,
        location: start(stmt),
        ifLocation: start(stmt.ifBlock),
        elseLocation: stmt.elseBlock ? start(stmt.elseBlock) : undefined,
        endLocation: end(stmt.elseBlock ?? stmt.ifBlock),
      });
      return;
    }

    if (stmt instanceof WhileNode) {
      this.lowerWhileOrForLoop(stmt, undefined, stmt.condition, stmt.block, undefined, out);
      return;
    }

    if (stmt instanceof ForNode) {
      this.lowerWhileOrForLoop(stmt, stmt.init, stmt.condition, stmt.block, stmt.update, out);
      return;
    }

    if (stmt instanceof DoWhileNode) {
      const envBefore = new Map(this.env);
      const assigned = collectAssignedNames(stmt.block);
      const phis: IRLoopPhi[] = [];

      for (const [varName, initVal] of envBefore) {
        if (!assigned.has(varName)) continue;
        const initNode = this.values.get(initVal);
        const phiId = this.addNode({
          kind: 'Phi',
          type: initNode?.type ?? PrimitiveType.INT,
          varName,
          phiKind: 'loop',
          name: varName,
          location: start(stmt),
        });
        const exitId = this.addNode({
          kind: 'Phi',
          type: initNode?.type ?? PrimitiveType.INT,
          varName,
          phiKind: 'loopExit',
          name: varName,
          location: end(stmt),
        });
        phis.push({ id: phiId, exitId, varName, initVal, nextVal: phiId });
        this.env.set(varName, phiId);
      }

      const bodyBlock = this.lowerBlock(stmt.block);
      const envAfterBody = new Map(this.env);

      // Update phi.nextVal from post-body env
      for (const phi of phis) {
        phi.nextVal = envAfterBody.get(phi.varName) ?? phi.id;
      }

      // Evaluate do..while condition in post-body env (with outer variables only, block-locals removed)
      this.restoreEnv(envBefore);
      for (const phi of phis) {
        this.env.set(phi.varName, phi.nextVal);
      }
      const condSideEffects: IRStatement[] = [];
      const condId = this.lowerExpr(stmt.condition, condSideEffects);
      // CashScript has no short-circuiting, so `condition` unconditionally evaluates every subexpression;
      // discard KeepAlive entries here to avoid executing impure/asm calls twice per iteration.
      for (const s of condSideEffects) {
        if (s.kind !== 'KeepAlive') bodyBlock.statements.push(s);
      }

      // After loop exit, bind outer variables to LCSSA exitId
      this.restoreEnv(envBefore);
      for (const phi of phis) {
        this.env.set(phi.varName, phi.exitId);
      }

      out.push({
        kind: 'Loop',
        loopKind: 'doWhile',
        phis,
        condition: condId,
        body: bodyBlock,
        hoisted: [],
        location: start(stmt),
        bodyLocation: start(stmt.block),
        bodyEndLocation: end(stmt.block),
        endLocation: end(stmt),
      });
      return;
    }

    if (stmt instanceof BlockNode) {
      const envBefore = new Map(this.env);
      const nested = this.lowerBlock(stmt);
      out.push(...nested.statements);
      // Propagate reassignments to outer variables, drop block-local declarations
      for (const varName of [...this.env.keys()]) {
        if (!envBefore.has(varName)) {
          this.env.delete(varName);
        }
      }
      return;
    }

    if (stmt instanceof ConsoleStatementNode) {
      const args: IRLogArg[] = stmt.parameters.map((param) => {
        if (param instanceof IdentifierNode) {
          const valId = this.lowerExpr(param, out);
          return {
            kind: 'value' as const,
            value: valId,
            type: param.symbol!.type.toString(),
          };
        }
        return {
          kind: 'literal' as const,
          text: param.toString(),
        };
      });
      out.push({
        kind: 'Log',
        args,
        location: start(stmt),
      });
      return;
    }

    throw new CashIRUnsupportedError(`statement ${stmt.constructor.name}`);
  }

  private lowerWhileOrForLoop(
    stmt: WhileNode | ForNode,
    init: VariableDefinitionNode | AssignNode | undefined,
    condition: ExpressionNode,
    block: BlockNode,
    update: AssignNode | undefined,
    out: IRStatement[],
  ): void {
    const envBeforeInit = new Map(this.env);
    const forLocalName = init instanceof VariableDefinitionNode ? init.name : undefined;

    if (init) {
      this.lowerStatement(init, out);
    }

    const envBeforeLoop = new Map(this.env);
    const assigned = collectAssignedNames(block);
    if (update) collectAssignedNames(update, assigned);

    const phis: IRLoopPhi[] = [];
    for (const [varName, initVal] of envBeforeLoop) {
      if (!assigned.has(varName)) continue;
      const initNode = this.values.get(initVal);
      const phiId = this.addNode({
        kind: 'Phi',
        type: initNode?.type ?? PrimitiveType.INT,
        varName,
        phiKind: 'loop',
        name: varName,
        location: start(stmt),
      });
      const exitId = this.addNode({
        kind: 'Phi',
        type: initNode?.type ?? PrimitiveType.INT,
        varName,
        phiKind: 'loopExit',
        name: varName,
        location: end(stmt),
      });
      phis.push({ id: phiId, exitId, varName, initVal, nextVal: phiId });
      this.env.set(varName, phiId);
    }

    const condStatements: IRStatement[] = [];
    const condId = this.lowerExpr(condition, condStatements);
    // CashScript has no short-circuiting, so `condition` unconditionally evaluates every subexpression;
    // KeepAlive markers from impure/asm calls are redundant because condId itself evaluates them.
    if (condStatements.some((s) => s.kind !== 'KeepAlive')) {
      throw new CashIRUnsupportedError('side-effecting call in loop condition');
    }

    const bodyBlock = this.lowerBlock(block);
    if (update) {
      this.lowerStatement(update, bodyBlock.statements);
    }

    for (const phi of phis) {
      phi.nextVal = this.env.get(phi.varName) ?? phi.id;
    }

    // Restore outer scope: keep LCSSA exitIds for outer variables, drop for-loop local init variable
    this.restoreEnv(envBeforeLoop);
    for (const phi of phis) {
      if (phi.varName === forLocalName && !envBeforeInit.has(forLocalName)) {
        continue;
      }
      this.env.set(phi.varName, phi.exitId);
    }
    if (forLocalName !== undefined && !envBeforeInit.has(forLocalName)) {
      this.env.delete(forLocalName);
    }

    out.push({
      kind: 'Loop',
      loopKind: 'while',
      phis,
      condition: condId,
      body: bodyBlock,
      hoisted: [],
      location: start(stmt),
      condEndLocation: end(condition),
      bodyLocation: start(block),
      bodyEndLocation: end(block),
      endLocation: end(stmt),
    });
  }

  private restoreEnv(saved: Map<string, ValueId>): void {
    this.env.clear();
    for (const [k, v] of saved) {
      this.env.set(k, v);
    }
  }

  private lowerExpr(expr: ExpressionNode, stmtOut: IRStatement[]): ValueId {
    if (expr instanceof IntLiteralNode) {
      return this.addNode({
        kind: 'Const',
        type: PrimitiveType.INT,
        value: { kind: 'int', value: expr.value },
        location: start(expr),
      });
    }

    if (expr instanceof BoolLiteralNode) {
      return this.addNode({
        kind: 'Const',
        type: PrimitiveType.BOOL,
        value: { kind: 'bool', value: expr.value },
        location: start(expr),
      });
    }

    if (expr instanceof HexLiteralNode) {
      return this.addNode({
        kind: 'Const',
        type: expr.type ?? new BytesType(expr.value.byteLength),
        value: { kind: 'bytes', value: expr.value },
        location: start(expr),
      });
    }

    if (expr instanceof StringLiteralNode) {
      const bytes = encodeString(expr.value);
      return this.addNode({
        kind: 'Const',
        type: expr.type ?? new BytesType(bytes.byteLength),
        value: { kind: 'bytes', value: bytes },
        location: start(expr),
      });
    }

    if (expr instanceof IdentifierNode) {
      const id = this.env.get(expr.name);
      if (id === undefined) {
        throw new CashIRUnsupportedError(`unresolved identifier '${expr.name}'`);
      }
      return id;
    }

    if (expr instanceof NullaryOpNode) {
      return this.addNode({
        kind: 'Introspect',
        type: expr.type ?? PrimitiveType.INT,
        op: expr.operator,
        location: start(expr),
      });
    }

    if (expr instanceof UnaryOpNode) {
      const operand = this.lowerExpr(expr.expression, stmtOut);
      if (UNARY_INTROSPECTION_OPS.has(expr.operator)) {
        return this.addNode({
          kind: 'Introspect',
          type: expr.type ?? new BytesType(),
          op: expr.operator,
          index: operand,
          location: end(expr),
        });
      }
      return this.addNode({
        kind: 'Unary',
        type: expr.type ?? PrimitiveType.INT,
        op: expr.operator,
        operand,
        location: end(expr),
      });
    }

    if (expr instanceof BinaryOpNode) {
      const left = this.lowerExpr(expr.left, stmtOut);
      const right = this.lowerExpr(expr.right, stmtOut);
      if (expr.operator === BinaryOperator.SPLIT) {
        return this.addNode({
          kind: 'Split',
          type: expr.type ?? new TupleType([new BytesType(), new BytesType()]),
          input: left,
          index: right,
          location: end(expr),
        });
      }
      const numeric = isNumericType(expr.left.type) && isNumericType(expr.right.type);
      return this.addNode({
        kind: 'Binary',
        type: expr.type ?? PrimitiveType.INT,
        op: expr.operator,
        left,
        right,
        numeric,
        location: end(expr),
      });
    }

    if (expr instanceof CastNode) {
      const operand = this.lowerExpr(expr.expression, stmtOut);
      return this.addNode({
        kind: 'Cast',
        type: expr.type,
        from: expr.expression.type as Type,
        to: expr.type,
        isUnsafe: expr.isUnsafe,
        operand,
        ...(expr.proofObligation ? { proofObligation: expr.proofObligation } : {}),
        location: end(expr),
      });
    }

    if (expr instanceof TupleIndexOpNode) {
      const tupleId = this.lowerExpr(expr.tuple, stmtOut);
      const tupleNode = this.values.get(tupleId);
      if (!tupleNode) {
        throw new CashIRUnsupportedError('tuple index on missing expression');
      }
      if (tupleNode.kind === 'Split') {
        if (expr.index !== 0 && expr.index !== 1) {
          throw new CashIRUnsupportedError(`tuple index ${expr.index}`);
        }
        return this.addNode({
          kind: 'SplitPart',
          type: expr.type ?? new BytesType(),
          split: tupleId,
          part: expr.index,
          location: end(expr),
        });
      }
      if (tupleNode.kind === 'UserCall') {
        return this.addNode({
          kind: 'CallPart',
          type: expr.type ?? tupleNode.returnTypes[expr.index] ?? PrimitiveType.INT,
          call: tupleId,
          part: expr.index,
          location: end(expr),
        });
      }
      throw new CashIRUnsupportedError(`tuple index on ${tupleNode.kind}`);
    }

    if (expr instanceof SliceNode) {
      // element.slice(start, end) == element.split(end)[0].split(start)[1]
      const elementId = this.lowerExpr(expr.element, stmtOut);
      const endId = this.lowerExpr(expr.end, stmtOut);
      const startId = this.lowerExpr(expr.start, stmtOut);

      const firstSplit = this.addNode({
        kind: 'Split',
        type: new TupleType([new BytesType(), new BytesType()]),
        input: elementId,
        index: endId,
        location: end(expr),
      });
      const prefix = this.addNode({
        kind: 'SplitPart',
        type: new BytesType(),
        split: firstSplit,
        part: 0,
        location: end(expr),
      });
      const secondSplit = this.addNode({
        kind: 'Split',
        type: new TupleType([new BytesType(), new BytesType()]),
        input: prefix,
        index: startId,
        location: end(expr),
      });
      return this.addNode({
        kind: 'SplitPart',
        type: expr.type ?? new BytesType(),
        split: secondSplit,
        part: 1,
        location: end(expr),
      });
    }

    if (expr instanceof FunctionCallNode) {
      const fnName = expr.identifier.name;

      if (fnName === GlobalFunction.CHECKMULTISIG) {
        const sigArray = expr.parameters[0] as ArrayNode;
        const pkArray = expr.parameters[1] as ArrayNode;
        const sigs = sigArray.elements.map((e) => this.lowerExpr(e, stmtOut));
        const pubkeys = pkArray.elements.map((e) => this.lowerExpr(e, stmtOut));
        return this.addNode({
          kind: 'MultiSig',
          type: PrimitiveType.BOOL,
          sigs,
          pubkeys,
          location: end(expr),
        });
      }

      if (Object.values(GlobalFunction).includes(fnName as GlobalFunction)) {
        const args = expr.parameters.map((p) => this.lowerExpr(p, stmtOut));
        return this.addNode({
          kind: 'BuiltinCall',
          type: expr.type ?? PrimitiveType.INT,
          fn: fnName as GlobalFunction,
          args,
          location: end(expr),
        });
      }

      const gMeta = this.globalMeta.get(fnName);
      if (gMeta) {
        if (gMeta.inlineConst) {
          return this.addNode({
            kind: 'Const',
            type: expr.type ?? gMeta.inlineConst.type,
            value: gMeta.inlineConst.value,
            location: start(expr),
          });
        }
        const args = expr.parameters.map((p) => this.lowerExpr(p, stmtOut));
        const callId = this.addNode({
          kind: 'UserCall',
          type: expr.type ?? (gMeta.returnTypes.length === 1 ? gMeta.returnTypes[0] : new TupleType(gMeta.returnTypes)),
          fnName,
          args,
          returnTypes: gMeta.returnTypes,
          isPure: gMeta.isPure,
          location: end(expr),
        });
        if (!gMeta.isPure && gMeta.returnTypes.length === 1) {
          stmtOut.push({ kind: 'KeepAlive', value: callId, location: end(expr) });
        }
        return callId;
      }

      throw new CashIRUnsupportedError(`unknown function call '${fnName}'`);
    }

    if (expr instanceof InstantiationNode) {
      const className = expr.identifier.name as Class;
      if (
        className === Class.LOCKING_BYTECODE_P2PKH ||
        className === Class.LOCKING_BYTECODE_P2SH20 ||
        className === Class.LOCKING_BYTECODE_P2SH32
      ) {
        const arg = this.lowerExpr(expr.parameters[0], stmtOut);
        return this.addNode({
          kind: 'LockingBytecode',
          type: expr.type ?? new BytesType(),
          className,
          arg,
          location: end(expr),
        });
      }

      if (className === Class.LOCKING_BYTECODE_NULLDATA) {
        const arrayNode = expr.parameters[0] as ArrayNode;
        const compileTimeChunks: Uint8Array[] = [];
        let allCompileTime = true;
        for (const el of arrayNode.elements) {
          const ct = getCompileTimeBytes(el);
          if (ct !== undefined) {
            compileTimeChunks.push(ct);
          } else {
            allCompileTime = false;
            break;
          }
        }
        if (allCompileTime) {
          const fullNullData = encodeNullDataScript([0x6a, ...compileTimeChunks]);
          return this.addNode({
            kind: 'Const',
            type: expr.type ?? new BytesType(fullNullData.byteLength),
            value: { kind: 'bytes', value: fullNullData },
            location: end(expr),
          });
        }
        const chunks = arrayNode.elements.map((el) => this.lowerExpr(el, stmtOut));
        return this.addNode({
          kind: 'LockingBytecode',
          type: expr.type ?? new BytesType(),
          className,
          chunks,
          location: end(expr),
        });
      }

      throw new CashIRUnsupportedError(`unknown class '${className}'`);
    }

    throw new CashIRUnsupportedError(`expression ${expr.constructor.name}`);
  }
}

function lowerContractFunction(
  contract: ContractNode,
  fn: FunctionDefinitionNode,
  selectorIndex: number | undefined,
  globalMeta: Map<string, GlobalFnMeta>,
  options: InternalCompilerOptions,
): IRFunction {
  return new FunctionLowerer(options, globalMeta).lowerContract(contract, fn, selectorIndex);
}

function lowerGlobalFunction(
  fn: FunctionDefinitionNode,
  meta: GlobalFnMeta,
  globalMeta: Map<string, GlobalFnMeta>,
  options: InternalCompilerOptions,
): IRFunction {
  return new FunctionLowerer(options, globalMeta).lowerGlobal(fn, meta);
}
