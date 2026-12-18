export * from './Errors.js';
export { AsmStackError } from './asm/verifyAsmStack.js';
export * from './Warnings.js';
export * as utils from '@cashscript/utils';
export { compileFile, compileString, type CompileOptions, type CompileStringOptions } from './compiler.js';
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
  extractContractArms,
  sliceArmIntoCutBlockSources,
  validateCashIRContract,
  type ArmValidationResult,
  type CashIRCompileResult,
  type CashProofOptions,
  type CashProofProver,
  type CashProofResult,
  type ContractValidationResult,
  type CutBlockValidationResult,
  type ExtractedArm,
} from './ir/index.js';
export * from './ast/Location.js';

export const version = '0.14.1';
