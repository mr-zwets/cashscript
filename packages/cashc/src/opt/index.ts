export * from './types.js';
export {
  asmByteSize,
  cacheKey,
  createCashproofOracle,
  fingerprintFragment,
  matchesFingerprint,
  matchesOnAdversarialCorpus,
  runConcreteFragment,
  sameConcreteOutcome,
  VerificationGate,
  type CashproofOracleConfig,
  type ConcreteOutcome,
  type FingerprintCheckOptions,
} from './verifyGate.js';
export {
  decodeSmallNonNegInt,
  encodeSmallNonNegIntOp,
  extractStackWindows,
  generateAlgebraicStackCandidates,
  makeIndexedStackInstr,
  makeSingleStackInstr,
  runStackSynthPass,
  simulateStackInstrs,
  synthesizeOptimalStack,
  type StackInstr,
  type StackOpName,
  type StackSynthPassResult,
  type StackWindow,
  type SymbolicStackEffect,
  type SynthCandidate,
} from './stackSynth.js';
export {
  enumerateShortMixedCandidates,
  generateTemplateCandidates,
  runPeepholeSearchPass,
  splitBasicBlocks,
  type BasicBlockSpan,
  type PeepholePassResult,
} from './peepholeSearch.js';
export {
  bytesToPushOp,
  collectAllDefinedIdHexes,
  deduplicateDefinedFunctions,
  pushOpToBytes,
  rebuildWithDefines,
  runOutlinerPass,
  splitLeadingDefines,
  type OutlinerPassResult,
  type ParsedDefinedFunction,
  type SplitDefinedHeader,
} from './outliner.js';
export { compileSeedRules, SEED_VERIFIED_REWRITES, type CompiledSeedRule } from './seedRules.js';
export { superoptimizeArtifact, superoptimizeAsm, superoptimizeScript } from './superopt.js';
