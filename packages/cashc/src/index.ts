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
  compileMastAsync,
  compileMastString,
  compileMastStringAsync,
  buildMastRedeemScript,
  buildMastLockingBytecodeP2SH32,
  buildMastUnlock,
  buildMastUnlockingBytecodeP2SH32,
  buildMerkleTree,
  type CompileMastAsyncOptions,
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
  type CompileCashIROptions,
  type CompileStringWithIROptions,
  type ContractValidationResult,
  type CutBlockValidationResult,
  type ExtractedArm,
} from './ir/index.js';
export {
  createCashproofOracle,
  deduplicateDefinedFunctions,
  matchesOnAdversarialCorpus,
  runOutlinerPass,
  runPeepholeSearchPass,
  runStackSynthPass,
  SEED_VERIFIED_REWRITES,
  simulateStackInstrs,
  superoptimizeArtifact,
  superoptimizeAsm,
  superoptimizeScript,
  synthesizeOptimalStack,
  VerificationGate,
  type AppliedRewrite,
  type CachedProofEntry,
  type OutlinedSubroutineInfo,
  type ProofCostSummary,
  type ProofOracle,
  type ProofOracleOptions,
  type ProofOracleResult,
  type ProofVerdict,
  type SuperoptOptions,
  type SuperoptResult,
  type VerifiedRewrite,
} from './opt/index.js';
export * from './ast/Location.js';

export const version = '0.14.1';
