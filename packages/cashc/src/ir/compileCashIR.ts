import { binToHex } from '@bitauth/libauth';
import {
  Artifact,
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
import { CompileOptions, CompileStringOptions, prepareAstForCodegen } from '../compiler.js';
import { createDiskResolver, createMemoryResolver, ImportResolver } from '../dependency-resolution.js';
import { IRContract } from './CashIR.js';
import { lowerAstToIR } from './LowerAst.js';
import { optimizeIRContract } from './OptimizeIR.js';
import { scheduleIRContract, ScheduleResult } from './ScheduleStack.js';

export interface CompileCashIROptions extends CompileOptions {
  /**
   * Allow automatic cross-arm `OP_DEFINE` outlining that trades extra runtime opCost
   * (`OP_DEFINE` + `OP_INVOKE`) for smaller contract byte size. Defaults to `false`.
   */
  allowOutlineCostOverhead?: boolean;
}

export interface CompileStringWithIROptions extends CompileStringOptions {
  /**
   * Allow automatic cross-arm `OP_DEFINE` outlining that trades extra runtime opCost
   * (`OP_DEFINE` + `OP_INVOKE`) for smaller contract byte size. Defaults to `false`.
   */
  allowOutlineCostOverhead?: boolean;
}

export interface CashIRCompileResult {
  artifact: Artifact;
  ir: IRContract;
  scheduled: ScheduleResult;
}

export function compileStringWithIR(code: string, compilerOptions: CompileStringWithIROptions = {}): CashIRCompileResult {
  const { files, ...remainingOptions } = compilerOptions;
  return compileWithIR(code, createMemoryResolver(files ?? {}), remainingOptions);
}

export function compileFileWithIR(codeFile: PathLike, compilerOptions: CompileCashIROptions = {}): CashIRCompileResult {
  const filePath = codeFile instanceof URL ? fileURLToPath(codeFile) : codeFile.toString();
  const code = fs.readFileSync(filePath, { encoding: 'utf-8' });
  return compileWithIR(code, createDiskResolver(path.dirname(filePath)), compilerOptions);
}

function compileWithIR(
  code: string,
  resolver: ImportResolver,
  compilerOptions: CompileCashIROptions = {},
): CashIRCompileResult {
  const { ast, sources, mergedCompilerOptions, constructorParamLength, pureFunctions, extraStructFunctions } =
    prepareAstForCodegen(code, resolver, compilerOptions);

  // CashIR pipeline: AST -> SSA IR -> IR Optimisations -> Stack+Altstack Scheduler -> Peephole
  const loweredIR = lowerAstToIR(ast, mergedCompilerOptions);
  const optimisedIR = optimizeIRContract(loweredIR, {
    allowOutlineCostOverhead: compilerOptions.allowOutlineCostOverhead ?? false,
  });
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
    ...(scheduled.proofObligations.length > 0 ? { proofObligations: scheduled.proofObligations } : {}),
  };

  const fingerprint = computeBytecodeFingerprintWithConstructorArgs(scheduled.optimisedScript, constructorParamLength);
  const artifact = generateArtifact(
    ast,
    scheduled.optimisedScript,
    code,
    debug,
    mergedCompilerOptions,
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
