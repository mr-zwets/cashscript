export * from './Errors.js';
export { AsmStackError } from './asm/verifyAsmStack.js';
export * from './Warnings.js';
export * as utils from '@cashscript/utils';
export {
  compileFile,
  compilePureLibraryFile,
  compilePureLibraryString,
  compileStructLibraryFile,
  compileStructLibraryString,
  compileString,
  type CompileOptions,
  type CompileStringOptions,
} from './compiler.js';
export { compilePureFunctions, isContextFreePureFunction, type PureLibraryArtifact } from './pure/compilePureFunctions.js';
export {
  compileMast,
  compileMastString,
  buildMastRedeemScript,
  buildMastLockingBytecodeP2SH32,
  buildMastUnlock,
  buildMastUnlockingBytecodeP2SH32,
  buildMerkleTree,
  type CompileMastOptions,
  type MastArtifact,
  type MastLeaf,
} from './mast/mast.js';
export {
  compileFileWithIR,
  compileStringWithIR,
  type CashIRCompileResult,
  type CompileCashIROptions,
  type CompileStringWithIROptions,
} from './ir/compileCashIR.js';
export * from './ast/Location.js';

export const version = '0.14.1';
