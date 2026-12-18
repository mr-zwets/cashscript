import { binToHex } from '@bitauth/libauth';
import {
  AbiInput,
  ArtifactPureFunction,
  ArtifactStruct,
  CompilerOptions,
  DebugFrame,
  encodeInt,
  Op,
  PureFunctionFrame,
  PureFunctionReturn,
  Script,
  scriptToBytecode,
} from '@cashscript/utils';
import {
  Ast,
  FunctionCallNode,
  FunctionDefinitionNode,
  FunctionKind,
  Node,
  NullaryOpNode,
  TimeOpNode,
  UnaryOpNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { GlobalFunction } from '../ast/Globals.js';
import { UnaryOperator } from '../ast/Operator.js';
import { Symbol, SymbolType } from '../ast/SymbolTable.js';
import type { InternalCompilerOptions } from '../compiler.js';
import { compileGlobalFunctionBody } from '../generation/generate.js';
import { collectFunctionCalls } from '../generation/inlining.js';

export interface PureLibraryArtifact {
  structs?: readonly ArtifactStruct[];
  pureFunctions: readonly ArtifactPureFunction[];
  source: string;
  compiler: {
    name: string;
    version: string;
    options?: CompilerOptions;
  };
  updatedAt: string;
}

const PURE_UNARY_OPERATORS = new Set<UnaryOperator>([
  UnaryOperator.NOT,
  UnaryOperator.NEGATE,
  UnaryOperator.INVERT,
  UnaryOperator.SIZE,
  UnaryOperator.REVERSE,
]);

const PURE_BUILTIN_FUNCTIONS = new Set<string>([
  GlobalFunction.ABS,
  GlobalFunction.MIN,
  GlobalFunction.MAX,
  GlobalFunction.WITHIN,
  GlobalFunction.RIPEMD160,
  GlobalFunction.SHA1,
  GlobalFunction.SHA256,
  GlobalFunction.HASH160,
  GlobalFunction.HASH256,
  GlobalFunction.CHECKDATASIG,
  GlobalFunction.TO_PADDED_BYTES,
]);

const PURE_ASM_OPCODES = new Set<Op>([
  // Small integer literal pushes
  Op.OP_0,
  Op.OP_1NEGATE,
  Op.OP_1,
  Op.OP_2,
  Op.OP_3,
  Op.OP_4,
  Op.OP_5,
  Op.OP_6,
  Op.OP_7,
  Op.OP_8,
  Op.OP_9,
  Op.OP_10,
  Op.OP_11,
  Op.OP_12,
  Op.OP_13,
  Op.OP_14,
  Op.OP_15,
  Op.OP_16,
  // No-op & verification
  Op.OP_NOP,
  Op.OP_VERIFY,
  // Pure stack & altstack ops (explicitly excludes OP_DEPTH, which leaks caller stack depth)
  Op.OP_TOALTSTACK,
  Op.OP_FROMALTSTACK,
  Op.OP_DROP,
  Op.OP_2DROP,
  Op.OP_DUP,
  Op.OP_2DUP,
  Op.OP_3DUP,
  Op.OP_NIP,
  Op.OP_OVER,
  Op.OP_2OVER,
  Op.OP_PICK,
  Op.OP_ROLL,
  Op.OP_ROT,
  Op.OP_2ROT,
  Op.OP_SWAP,
  Op.OP_2SWAP,
  Op.OP_TUCK,
  // Splice & byte operations
  Op.OP_CAT,
  Op.OP_SPLIT,
  Op.OP_NUM2BIN,
  Op.OP_BIN2NUM,
  Op.OP_SIZE,
  Op.OP_REVERSEBYTES,
  // Bitwise & shift operations
  Op.OP_INVERT,
  Op.OP_AND,
  Op.OP_OR,
  Op.OP_XOR,
  Op.OP_LSHIFTNUM,
  Op.OP_RSHIFTNUM,
  Op.OP_LSHIFTBIN,
  Op.OP_RSHIFTBIN,
  // Equality, comparison & arithmetic
  Op.OP_EQUAL,
  Op.OP_EQUALVERIFY,
  Op.OP_1ADD,
  Op.OP_1SUB,
  Op.OP_NEGATE,
  Op.OP_ABS,
  Op.OP_NOT,
  Op.OP_0NOTEQUAL,
  Op.OP_ADD,
  Op.OP_SUB,
  Op.OP_MUL,
  Op.OP_DIV,
  Op.OP_MOD,
  Op.OP_BOOLAND,
  Op.OP_BOOLOR,
  Op.OP_NUMEQUAL,
  Op.OP_NUMEQUALVERIFY,
  Op.OP_NUMNOTEQUAL,
  Op.OP_LESSTHAN,
  Op.OP_GREATERTHAN,
  Op.OP_LESSTHANOREQUAL,
  Op.OP_GREATERTHANOREQUAL,
  Op.OP_MIN,
  Op.OP_MAX,
  Op.OP_WITHIN,
  // Context-free cryptographic hashes & data signature verification
  Op.OP_RIPEMD160,
  Op.OP_SHA1,
  Op.OP_SHA256,
  Op.OP_HASH160,
  Op.OP_HASH256,
  Op.OP_CHECKDATASIG,
  Op.OP_CHECKDATASIGVERIFY,
  // Structured control flow
  Op.OP_IF,
  Op.OP_NOTIF,
  Op.OP_ELSE,
  Op.OP_ENDIF,
  Op.OP_BEGIN,
  Op.OP_UNTIL,
]);

interface SavedSymbolState {
  symbol: Symbol;
  functionId?: number;
  bytecode?: Script;
  inlinedFrame?: DebugFrame;
}

/**
 * Returns true if a global CashScript function (including its full transitive call closure
 * across user global functions, lowered global constants, and typed `asm function`s) is
 * context-free pure — i.e., does not read transaction/input/output/locktime/signature state.
 */
export function isContextFreePureFunction(fn: FunctionDefinitionNode): boolean {
  if (fn.kind !== FunctionKind.GLOBAL) return false;

  const closure = collectDependencyClosure(fn);
  return closure.every(isLocallyContextFreePure);
}

/**
 * Returns the deduplicated transitive dependency closure of all eligible context-free pure
 * global functions in `ast`. Used by artifact generation to ensure every struct referenced by
 * an exported pure function (or its helpers) is included in `artifact.structs`.
 */
export function collectExportedPureClosure(ast: Ast): FunctionDefinitionNode[] {
  const closure = new Set<FunctionDefinitionNode>();
  for (const fn of ast.functions) {
    if (fn.kind === FunctionKind.GLOBAL && fn.constant === undefined && isContextFreePureFunction(fn)) {
      for (const dep of collectDependencyClosure(fn)) {
        closure.add(dep);
      }
    }
  }
  return [...closure];
}

/**
 * Compiles every eligible context-free pure top-level global function in `ast` into a
 * self-contained executable CashVM bytecode closure (`OP_DEFINE` dependency table + target `OP_INVOKE`).
 *
 * Must be called AFTER `LowerStructsTraversal` and `LowerGlobalConstantsTraversal`. Leaves `ast`
 * and `ast.symbolTable` completely untouched after returning.
 */
export function compilePureFunctions(ast: Ast, compilerOptions: InternalCompilerOptions = {}): ArtifactPureFunction[] {
  const eligibleFunctions = ast.functions.filter(
    (fn) => fn.kind === FunctionKind.GLOBAL && fn.constant === undefined && isContextFreePureFunction(fn),
  );

  if (eligibleFunctions.length === 0) return [];

  const symbolTable = ast.symbolTable;
  if (!symbolTable) {
    throw new Error('Internal error: AST symbol table is missing during pure function compilation');
  }

  const savedStates = snapshotGlobalFunctionSymbols(ast);
  const pureCompilerOptions: InternalCompilerOptions = { ...compilerOptions, disableInlining: true };

  try {
    return eligibleFunctions.map((targetFn) => compileSinglePureFunction(targetFn, ast, pureCompilerOptions));
  } finally {
    restoreGlobalFunctionSymbols(savedStates);
  }
}

function compileSinglePureFunction(
  targetFn: FunctionDefinitionNode,
  ast: Ast,
  compilerOptions: InternalCompilerOptions,
): ArtifactPureFunction {
  const symbolTable = ast.symbolTable!;
  const closure = collectDependencyClosure(targetFn);

  // Reset all user global function symbols so no stale IDs or inlined bodies leak across closures
  for (const fn of ast.functions) {
    const symbol = symbolTable.getFromThis(fn.name);
    if (symbol) {
      symbol.functionId = undefined;
      symbol.bytecode = undefined;
      symbol.inlinedFrame = undefined;
    }
  }

  // Inline lowered global constants (synthetic 0-arg literal functions) directly into callers
  // so global constants never emit redundant OP_DEFINE / OP_INVOKE frames.
  const definedClosure: FunctionDefinitionNode[] = [];
  for (const fn of closure) {
    const symbol = symbolTable.getFromThis(fn.name);
    if (!symbol) {
      throw new Error(`Internal error: missing symbol for global function '${fn.name}'`);
    }
    if (fn.constant !== undefined) {
      const compiled = compileGlobalFunctionBody(fn, compilerOptions);
      symbol.bytecode = compiled.script;
      symbol.functionId = undefined;
      symbol.inlinedFrame = undefined;
    } else {
      definedClosure.push(fn);
    }
  }

  // Pre-assign deterministic function IDs 0..K-1 before compiling any body so direct and mutual recursion work cleanly
  definedClosure.forEach((fn, id) => {
    const symbol = symbolTable.getFromThis(fn.name)!;
    symbol.setFunctionId(id);
  });

  const script: Script = [];
  const frames: PureFunctionFrame[] = [];

  definedClosure.forEach((fn, id) => {
    const compiled = compileGlobalFunctionBody(fn, compilerOptions);
    script.push(scriptToBytecode(compiled.script), encodeInt(BigInt(id)), Op.OP_DEFINE);

    if (compiled.requires.length > 0) {
      frames.push({
        id,
        name: fn.name,
        ...(fn.sourceFile ? { sourceFile: fn.sourceFile } : {}),
        requires: compiled.requires,
      });
    }
  });

  const targetId = definedClosure.length - 1;
  script.push(encodeInt(BigInt(targetId)), Op.OP_INVOKE);

  const inputs: AbiInput[] = targetFn.parameters.map((parameter) => ({
    name: parameter.name,
    type: parameter.type.toString(),
    ...(parameter.structName ? { struct: parameter.structName } : {}),
  }));

  const returns: PureFunctionReturn[] = (targetFn.returnTypes ?? []).map((returnType, index) => {
    const structName = targetFn.returnStructNames?.[index];
    return {
      type: returnType.toString(),
      ...(structName ? { struct: structName } : {}),
    };
  });

  return {
    name: targetFn.name,
    inputs,
    returns,
    bytecode: binToHex(scriptToBytecode(script)),
    ...(frames.length > 0 ? { frames } : {}),
  };
}

function collectDependencyClosure(root: FunctionDefinitionNode): FunctionDefinitionNode[] {
  const visited = new Set<FunctionDefinitionNode>();
  const closure: FunctionDefinitionNode[] = [];

  const visit = (fn: FunctionDefinitionNode): void => {
    if (visited.has(fn)) return;
    visited.add(fn);

    for (const callee of directCalledFunctions(fn)) {
      visit(callee);
    }

    closure.push(fn);
  };

  visit(root);
  return closure;
}

function directCalledFunctions(fn: FunctionDefinitionNode): FunctionDefinitionNode[] {
  if (fn.asmBody !== undefined) return [];

  const callees: FunctionDefinitionNode[] = [];
  for (const call of collectFunctionCalls(fn.body)) {
    const definition = call.identifier.symbol?.definition;
    if (definition instanceof FunctionDefinitionNode && !callees.includes(definition)) {
      callees.push(definition);
    }
  }
  return callees;
}

function isLocallyContextFreePure(fn: FunctionDefinitionNode): boolean {
  if (fn.asmBody !== undefined) {
    return fn.asmBody.every((op) => op instanceof Uint8Array || PURE_ASM_OPCODES.has(op));
  }

  const analyser = new LocalPurityAnalyser();
  analyser.visit(fn.body);
  return !analyser.isImpure;
}

class LocalPurityAnalyser extends AstTraversal {
  isImpure = false;

  visitTimeOp(node: TimeOpNode): Node {
    this.isImpure = true;
    return node;
  }

  visitNullaryOp(node: NullaryOpNode): Node {
    this.isImpure = true;
    return node;
  }

  visitUnaryOp(node: UnaryOpNode): Node {
    if (!PURE_UNARY_OPERATORS.has(node.operator)) {
      this.isImpure = true;
    }
    return super.visitUnaryOp(node);
  }

  visitFunctionCall(node: FunctionCallNode): Node {
    node = super.visitFunctionCall(node) as FunctionCallNode;

    const symbol = node.identifier.symbol;
    if (symbol?.definition instanceof FunctionDefinitionNode) return node;
    if (symbol?.symbolType === SymbolType.STRUCT) return node;

    if (!PURE_BUILTIN_FUNCTIONS.has(node.identifier.name)) {
      this.isImpure = true;
    }

    return node;
  }
}

function snapshotGlobalFunctionSymbols(ast: Ast): SavedSymbolState[] {
  const symbolTable = ast.symbolTable!;
  const saved: SavedSymbolState[] = [];

  for (const fn of ast.functions) {
    const symbol = symbolTable.getFromThis(fn.name);
    if (symbol) {
      saved.push({
        symbol,
        functionId: symbol.functionId,
        bytecode: symbol.bytecode,
        inlinedFrame: symbol.inlinedFrame,
      });
    }
  }

  return saved;
}

function restoreGlobalFunctionSymbols(savedStates: SavedSymbolState[]): void {
  for (const saved of savedStates) {
    saved.symbol.functionId = saved.functionId;
    saved.symbol.bytecode = saved.bytecode;
    saved.symbol.inlinedFrame = saved.inlinedFrame;
  }
}
