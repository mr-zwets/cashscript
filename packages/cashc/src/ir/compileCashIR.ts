import { binToHex } from '@bitauth/libauth';
import {
  Artifact,
  ArtifactPureFunction,
  CompilerOptions,
  computeBytecodeFingerprintWithConstructorArgs,
  generateInlineRanges,
  generateSourceMap,
  generateSourceTags,
  scriptToBytecode,
} from '@cashscript/utils';
import fs, { PathLike } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateArtifact } from '../artifact/Artifact.js';
import { Ast, FunctionDefinitionNode } from '../ast/AST.js';
import { checkVersionConstraints } from '../ast/Pragma.js';
import { CompileOptions, CompileStringOptions, DEFAULT_COMPILER_OPTIONS } from '../compiler.js';
import { createDiskResolver, createMemoryResolver, ImportResolver, resolveDependencies } from '../dependency-resolution.js';
import { MissingContractError } from '../Errors.js';
import { parseCode, parsePragmas } from '../parser.js';
import { collectExportedPureClosure, compilePureFunctions } from '../pure/compilePureFunctions.js';
import DeadCodeEliminationTraversal from '../semantic/DeadCodeEliminationTraversal.js';
import EnsureFinalRequireTraversal from '../semantic/EnsureFinalRequireTraversal.js';
import EnsureFunctionsSafeTraversal from '../semantic/EnsureFunctionsSafeTraversal.js';
import { FoldGlobalConstantsTraversal } from '../semantic/FoldGlobalConstantsTraversal.js';
import InjectLocktimeGuardTraversal from '../semantic/InjectLocktimeGuardTraversal.js';
import { LowerGlobalConstantsTraversal } from '../semantic/LowerGlobalConstantsTraversal.js';
import { LowerStructsTraversal } from '../semantic/LowerStructsTraversal.js';
import SymbolTableTraversal from '../semantic/SymbolTableTraversal.js';
import TypeCheckTraversal from '../semantic/TypeCheckTraversal.js';
import UnusedCodeWarningsTraversal from '../semantic/UnusedCodeTraversal.js';
import { defaultWarningListener } from '../Warnings.js';
import { IRContract } from './CashIR.js';
import { lowerAstToIR } from './LowerAst.js';
import { optimizeIRContract } from './OptimizeIR.js';
import { scheduleIRContract, ScheduleResult } from './ScheduleStack.js';

export interface CashIRCompileResult {
  artifact: Artifact;
  ir: IRContract;
  scheduled: ScheduleResult;
}

export function compileStringWithIR(code: string, compilerOptions: CompileStringOptions = {}): CashIRCompileResult {
  const { files, ...remainingOptions } = compilerOptions;
  return compileWithIR(code, createMemoryResolver(files ?? {}), remainingOptions);
}

export function compileFileWithIR(codeFile: PathLike, compilerOptions: CompileOptions = {}): CashIRCompileResult {
  const filePath = codeFile instanceof URL ? fileURLToPath(codeFile) : codeFile.toString();
  const code = fs.readFileSync(filePath, { encoding: 'utf-8' });
  return compileWithIR(code, createDiskResolver(path.dirname(filePath)), compilerOptions);
}

function compileWithIR(code: string, resolver: ImportResolver, compilerOptions: CompileOptions = {}): CashIRCompileResult {
  const { errorListener, warningListener } = compilerOptions;
  const mergedOptions: CompilerOptions = {
    enforceFunctionParameterTypes:
      compilerOptions.enforceFunctionParameterTypes ?? DEFAULT_COMPILER_OPTIONS.enforceFunctionParameterTypes,
    enforceLocktimeGuard: compilerOptions.enforceLocktimeGuard ?? DEFAULT_COMPILER_OPTIONS.enforceLocktimeGuard,
    ...(compilerOptions.exportPureFunctions ? { exportPureFunctions: compilerOptions.exportPureFunctions } : {}),
  };

  checkVersionConstraints(parsePragmas(code));

  let ast = parseCode(code, errorListener);
  const sources = resolveDependencies(ast, resolver, errorListener);
  if (!ast.contract) throw new MissingContractError();

  const constructorParamLength = ast.contract.parameters.length;

  // Run the standard CashScript semantic analysis pipeline
  ast = ast.accept(new FoldGlobalConstantsTraversal()) as Ast;
  ast = ast.accept(new SymbolTableTraversal()) as Ast;
  ast = ast.accept(new UnusedCodeWarningsTraversal(warningListener ?? defaultWarningListener)) as Ast;
  ast = ast.accept(new TypeCheckTraversal()) as Ast;
  ast = ast.accept(new EnsureFunctionsSafeTraversal()) as Ast;
  ast = ast.accept(new EnsureFinalRequireTraversal()) as Ast;
  if (mergedOptions.enforceLocktimeGuard) {
    ast = ast.accept(new InjectLocktimeGuardTraversal()) as Ast;
  }
  ast = ast.accept(new LowerStructsTraversal(mergedOptions.enforceFunctionParameterTypes)) as Ast;
  ast = ast.accept(new LowerGlobalConstantsTraversal()) as Ast;

  let pureFunctions: ArtifactPureFunction[] | undefined;
  let extraStructFunctions: FunctionDefinitionNode[] = [];

  if (mergedOptions.exportPureFunctions === 'all') {
    pureFunctions = compilePureFunctions(ast, mergedOptions);
    extraStructFunctions = collectExportedPureClosure(ast);
    ast = ast.accept(new DeadCodeEliminationTraversal()) as Ast;
  } else {
    ast = ast.accept(new DeadCodeEliminationTraversal()) as Ast;
    if (mergedOptions.exportPureFunctions) {
      pureFunctions = compilePureFunctions(ast, mergedOptions);
    }
  }

  // CashIR pipeline: AST -> SSA IR -> IR Optimisations -> Stack+Altstack Scheduler -> Peephole
  const loweredIR = lowerAstToIR(ast, mergedOptions);
  const optimisedIR = optimizeIRContract(loweredIR);
  const scheduled = scheduleIRContract(optimisedIR);

  const debug = {
    bytecode: binToHex(scriptToBytecode(scheduled.optimisedScript)),
    sourceMap: generateSourceMap(scheduled.locationData),
    logs: scheduled.logs,
    requires: scheduled.requires,
    sourceTags: generateSourceTags(scheduled.sourceTags) || undefined,
    functions: scheduled.frames.length > 0 ? scheduled.frames : undefined,
    sources: Object.keys(sources).length > 0 ? sources : undefined,
    inlineRanges: generateInlineRanges(scheduled.inlineRanges) || undefined,
  };

  const fingerprint = computeBytecodeFingerprintWithConstructorArgs(scheduled.optimisedScript, constructorParamLength);
  const artifact = generateArtifact(
    ast,
    scheduled.optimisedScript,
    code,
    debug,
    mergedOptions,
    fingerprint,
    pureFunctions,
    extraStructFunctions,
  );

  return {
    artifact,
    ir: optimisedIR,
    scheduled,
  };
}
