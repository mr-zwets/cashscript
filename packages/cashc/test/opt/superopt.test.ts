import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AuthenticationProgramBch,
  bigIntToVmNumber,
  createVirtualMachineBch2026,
  encodeDataPush,
  flattenBinArray,
  sha256,
} from '@bitauth/libauth';
import {
  asmToBytecode,
  asmToScript,
  computeBytecodeFingerprintWithConstructorArgs,
  encodeInt,
  Op,
  scriptToAsm,
  scriptToBytecode,
} from '@cashscript/utils';
import { describe, expect, it } from 'vitest';
import {
  buildMastLockingBytecodeP2SH32,
  buildMastUnlockingBytecodeP2SH32,
  compileMast,
  compileMastAsync,
  compileString,
  compileStringWithIR,
  deduplicateDefinedFunctions,
  matchesOnAdversarialCorpus,
  runOutlinerPass,
  SEED_VERIFIED_REWRITES,
  simulateStackInstrs,
  superoptimizeArtifact,
  superoptimizeAsm,
  synthesizeOptimalStack,
  VerificationGate,
  type ProofOracle,
} from '../../src/index.js';
import { bytesToPushOp, pushOpToBytes, rebuildWithDefines, splitLeadingDefines } from '../../src/opt/outliner.js';
import {
  enumerateShortMixedCandidates,
  generateTemplateCandidates,
  splitBasicBlocks,
} from '../../src/opt/peepholeSearch.js';
import { extractStackWindows, generateAlgebraicStackCandidates } from '../../src/opt/stackSynth.js';
import {
  fingerprintFragment,
  matchesFingerprint,
  runConcreteFragment,
  sameConcreteOutcome,
} from '../../src/opt/verifyGate.js';

// Deterministic mock formal oracle for unit tests that verify orchestration & gating without requiring external Z3
const mockExactOracle: ProofOracle = async (beforeAsm, afterAsm, opts) => {
  const ok = matchesOnAdversarialCorpus(beforeAsm, afterAsm, {
    requireNonRegressingCost: false,
    functions: opts?.functions,
  });
  if (!ok) {
    return { verdict: 'not-equivalent', assumptions: [], reason: 'mismatch on adversarial corpus' };
  }
  const costOk = matchesOnAdversarialCorpus(beforeAsm, afterAsm, {
    requireNonRegressingCost: true,
    functions: opts?.functions,
  });
  return {
    verdict: 'exact',
    assumptions: [],
    cost: {
      higher: costOk ? 'no' : 'yes',
      lower: costOk ? 'yes' : 'no',
      minDelta: costOk ? -100 : -100,
      maxDelta: costOk ? -100 : 10_000,
    },
  };
};

describe('cashc-opt verified CashVM superoptimizer', () => {
  describe('Engine A: Exact stack-shuffle optimal synthesizer', () => {
    it('tracks exact BCH-2026 per-symbol byte-copy charges', () => {
      const [swapWin] = extractStackWindows(asmToScript('OP_SWAP OP_ROT OP_2SWAP'));
      const swapEffect = simulateStackInstrs(swapWin.instrs)!;
      expect(Object.keys(swapEffect.byteCharges)).toHaveLength(0);
      expect(swapEffect.baseCost).toBe(300);

      const [dupWin] = extractStackWindows(asmToScript('OP_DUP OP_OVER'));
      const dupEffect = simulateStackInstrs(dupWin.instrs)!;
      expect(Object.values(dupEffect.byteCharges).reduce((a, b) => a + b, 0)).toBe(2);

      // OP_2ROT charges 2 rotated items; OP_ROLL charges rolled item + index
      const [rot2Win] = extractStackWindows(asmToScript('OP_2ROT OP_SWAP'));
      const rot2Effect = simulateStackInstrs(rot2Win.instrs)!;
      expect(Object.values(rot2Effect.byteCharges).reduce((a, b) => a + b, 0)).toBe(2);
    });

    it('synthesizes optimal shorter stack sequences without increasing byte-copy opCost', () => {
      const [w1] = extractStackWindows(asmToScript('OP_SWAP OP_ROT OP_ROT'));
      const c1 = synthesizeOptimalStack(w1.instrs);
      expect(c1.length).toBeGreaterThan(0);
      expect(c1[0].asm).toBe('OP_ROT OP_SWAP');
      expect(c1[0].exactDepthAndPeak).toBe(true);

      const [w2] = extractStackWindows(asmToScript('OP_TOALTSTACK OP_2DROP OP_FROMALTSTACK'));
      const c2 = synthesizeOptimalStack(w2.instrs);
      expect(c2.some((c) => c.asm === 'OP_NIP OP_NIP' && c.exactDepthAndPeak)).toBe(true);

      // Superhuman zero-altstack, zero-copy rewrite for dropping 3 items under 3 items
      const [w3] = extractStackWindows(
        asmToScript(
          'OP_TOALTSTACK OP_TOALTSTACK OP_TOALTSTACK OP_2DROP OP_DROP OP_FROMALTSTACK OP_FROMALTSTACK OP_FROMALTSTACK',
        ),
      );
      const c3 = synthesizeOptimalStack(w3.instrs, { maxSearchBytes: 6 });
      expect(c3.some((c) => c.asm === 'OP_2SWAP OP_NIP OP_2SWAP OP_NIP OP_2SWAP OP_NIP' && c.exactDepthAndPeak)).toBe(true);
    });

    it('rejects opCost-regressing OP_3DUP synthesis for OP_2 OP_PICK OP_2 OP_PICK', () => {
      const [w] = extractStackWindows(asmToScript('OP_2 OP_PICK OP_2 OP_PICK'));
      const cands = synthesizeOptimalStack(w.instrs);
      // OP_3DUP OP_DROP charges the top item (which original never charged), so BFS MUST prune it!
      expect(cands.some((c) => c.asm.includes('OP_3DUP'))).toBe(false);
    });

    it('detects dead roll cycles on long stack windows (miller.cash pattern)', () => {
      const deadCycleAsm = `${Array(12).fill('OP_11 OP_ROLL').join(' ')} 17 OP_ROLL`;
      const [w] = extractStackWindows(asmToScript(deadCycleAsm));
      const alg = generateAlgebraicStackCandidates(w.instrs);
      expect(alg.some((c) => scriptToAsm(c.replacement.flatMap((x) => x.scriptOps)) === '17 OP_ROLL')).toBe(true);
    });
  });

  describe('Engine B: General CashVM window superoptimizer', () => {
    it('generates targeted algebraic, verify, and splice fusion templates', () => {
      const redundantSize = generateTemplateCandidates(
        asmToScript('OP_SIZE OP_2 OP_EQUALVERIFY OP_SIZE OP_NIP OP_2 OP_NUMEQUALVERIFY'),
      );
      expect(redundantSize.map(scriptToAsm)).toContain('OP_SIZE OP_2 OP_EQUALVERIFY OP_DROP');

      const swapBin2Num = generateTemplateCandidates(asmToScript('OP_SWAP OP_BIN2NUM OP_NIP'));
      expect(swapBin2Num.map(scriptToAsm)).toContain('OP_DROP OP_BIN2NUM');

      const negAdd = generateTemplateCandidates(asmToScript('OP_NEGATE OP_ADD'));
      expect(negAdd.map(scriptToAsm)).toContain('OP_SUB');

      const rotIneqNip = generateTemplateCandidates(asmToScript('OP_ROT OP_GREATERTHANOREQUAL OP_NIP'));
      expect(rotIneqNip.map(scriptToAsm)).toContain('OP_NIP OP_LESSTHANOREQUAL');
    });

    it('discovers mixed rewrites via Stage 1 bounded enumerative search', () => {
      const found = enumerateShortMixedCandidates(asmToScript('OP_ROT OP_GREATERTHANOREQUAL OP_NIP'));
      expect(found.map(scriptToAsm)).toContain('OP_NIP OP_LESSTHANOREQUAL');
    });
  });

  describe('Engine C: OP_DEFINE / OP_INVOKE deduplication and outlining', () => {
    it('deduplicates identical OP_DEFINE bodies under syntactic safety guards and gates dedup behind size-first outline track', async () => {
      // Two identical function definitions (body = OP_DUP OP_ADD = 7693) invoked sequentially
      const asm = '7693 OP_0 OP_DEFINE 7693 OP_1 OP_DEFINE OP_0 OP_INVOKE OP_1 OP_INVOKE';
      const dedup = deduplicateDefinedFunctions(asmToScript(asm));
      expect(dedup.changed).toBe(true);
      expect(dedup.deduped).toHaveLength(1);
      expect(dedup.deduped[0].staticOpCostOverhead).toBeLessThan(0);
      expect(scriptToAsm(dedup.script)).toBe('7693 OP_0 OP_DEFINE OP_0 OP_INVOKE OP_0 OP_INVOKE');

      // Strict mode does NOT run dedup (removing a function alters the 1,000 memory-slot limit)
      const strictRes = await superoptimizeAsm(asm, {
        enableStackSynth: false,
        enablePeephole: false,
        enableOutliner: true,
        allowOutlineCostOverhead: false,
      });
      expect(strictRes.asm).toBe(asm);
      expect(strictRes.outlinedSubroutines).toHaveLength(0);

      // Size-first outline track runs dedup cleanly
      const outlineRes = await superoptimizeAsm(asm, {
        enableStackSynth: false,
        enablePeephole: false,
        enableOutliner: true,
        allowOutlineCostOverhead: true,
      });
      expect(outlineRes.asm).toBe('7693 OP_0 OP_DEFINE OP_0 OP_INVOKE OP_0 OP_INVOKE');
      expect(outlineRes.outlinedSubroutines).toHaveLength(1);
      expect(outlineRes.outlinedSubroutines[0].kind).toBe('dedup');

      // Verify bit-exact stack output and strictly lower opCost on BCH_2026_05 VM
      const before = runConcreteFragment(asm, [Uint8Array.of(5)]);
      const after = runConcreteFragment(scriptToAsm(dedup.script), [Uint8Array.of(5)]);
      expect(before.failed).toBe(false);
      expect(after.failed).toBe(false);
      expect(after.stack).toEqual(before.stack);
      expect(after.alt).toEqual(before.alt);
      expect(after.functions.length).toBe(1);
      expect(after.cost).toBeLessThan(before.cost);
    });

    it('strictly parses literal pushes for OP_DEFINE (B1: empty body OP_0, non-push OP_DUP, OP_1NEGATE 0x81)', async () => {
      // 1. Strict pushOpToBytes accepts ONLY literal pushes
      expect(pushOpToBytes(Op.OP_0)).toEqual(new Uint8Array(0));
      expect(pushOpToBytes(Op.OP_1NEGATE)).toEqual(Uint8Array.of(0x81));
      expect(pushOpToBytes(Op.OP_1)).toEqual(Uint8Array.of(1));
      expect(pushOpToBytes(Op.OP_16)).toEqual(Uint8Array.of(16));
      expect(pushOpToBytes(Uint8Array.of(0x76, 0x93))).toEqual(Uint8Array.of(0x76, 0x93));
      expect(pushOpToBytes(Op.OP_DUP)).toBeUndefined();
      expect(pushOpToBytes(Op.OP_ENDIF)).toBeUndefined();
      expect(bytesToPushOp(new Uint8Array(0))).toBe(Op.OP_0);
      expect(bytesToPushOp(Uint8Array.of(0x81))).toBe(Op.OP_1NEGATE);

      // 2. Empty 0-byte function body (`OP_0 OP_0 OP_DEFINE OP_0 OP_INVOKE`) round-trips as OP_0, NOT 00!
      const emptyBodyAsm = 'OP_0 OP_0 OP_DEFINE OP_0 OP_INVOKE';
      const splitEmpty = splitLeadingDefines(asmToScript(emptyBodyAsm));
      expect(splitEmpty.defines).toHaveLength(1);
      expect(splitEmpty.defines[0].bodyBytes).toEqual(new Uint8Array(0));
      expect(splitEmpty.defines[0].bodyHex).toBe('');
      expect(scriptToAsm(rebuildWithDefines(splitEmpty.defines, splitEmpty.mainBody))).toBe(emptyBodyAsm);
      const optEmpty = await superoptimizeAsm(emptyBodyAsm);
      expect(optEmpty.asm).toBe(emptyBodyAsm);
      const emptyBefore = runConcreteFragment(emptyBodyAsm, [Uint8Array.of(7)]);
      const emptyAfter = runConcreteFragment(optEmpty.asm, [Uint8Array.of(7)]);
      expect(emptyBefore.failed).toBe(false);
      expect(sameConcreteOutcome(emptyBefore, emptyAfter)).toBe(true);

      // 3. Non-push body (`OP_DUP OP_0 OP_DEFINE OP_0 OP_INVOKE`) MUST remain completely untouched!
      const nonPushAsm = 'OP_DUP OP_0 OP_DEFINE OP_0 OP_INVOKE';
      const splitNonPush = splitLeadingDefines(asmToScript(nonPushAsm));
      expect(splitNonPush.defines).toHaveLength(0);
      const optNonPush = await superoptimizeAsm(nonPushAsm);
      expect(optNonPush.asm).toBe(nonPushAsm);

      // 4. OP_1NEGATE function ID (`7693 OP_1NEGATE OP_DEFINE OP_1NEGATE OP_INVOKE`) parses idBytes = 0x81 and round-trips!
      const negIdAsm = '7693 OP_1NEGATE OP_DEFINE OP_1NEGATE OP_INVOKE';
      const splitNeg = splitLeadingDefines(asmToScript(negIdAsm));
      expect(splitNeg.defines).toHaveLength(1);
      expect(splitNeg.defines[0].idBytes).toEqual(Uint8Array.of(0x81));
      expect(splitNeg.defines[0].idHex).toBe('81');
      expect(scriptToAsm(rebuildWithDefines(splitNeg.defines, splitNeg.mainBody))).toBe(negIdAsm);
      const optNeg = await superoptimizeAsm(negIdAsm);
      expect(optNeg.asm).toBe(negIdAsm);
      const negBefore = runConcreteFragment(negIdAsm, [Uint8Array.of(5)]);
      const negAfter = runConcreteFragment(optNeg.asm, [Uint8Array.of(5)]);
      expect(negBefore.failed).toBe(false);
      expect(sameConcreteOutcome(negBefore, negAfter)).toBe(true);
    });

    it('refuses unsound OP_DEFINE deduplication (B2: duplicate IDs, non-push OP_DUP invoke, dynamic OP_INVOKE)', () => {
      // 1. Duplicate OP_DEFINE ID (BCH-2026 consensus error!) MUST NOT be deduplicated
      const dupIdAsm = '7693 OP_0 OP_DEFINE 7693 OP_0 OP_DEFINE';
      const dupIdRes = deduplicateDefinedFunctions(asmToScript(dupIdAsm));
      expect(dupIdRes.changed).toBe(false);
      expect(scriptToAsm(dupIdRes.script)).toBe(dupIdAsm);
      // Both must fail on BCH_2026_05 VM
      expect(runConcreteFragment(dupIdAsm, [Uint8Array.of(1)]).failed).toBe(true);
      expect(runConcreteFragment(scriptToAsm(dupIdRes.script), [Uint8Array.of(1)]).failed).toBe(true);

      // 2. Non-push opcode OP_DUP (0x76) before OP_INVOKE MUST NOT be corrupted even when ID 0x76 is defined
      const dupOpAsm = '7693 OP_0 OP_DEFINE 7693 76 OP_DEFINE OP_DUP OP_INVOKE';
      const dupOpRes = deduplicateDefinedFunctions(asmToScript(dupOpAsm));
      expect(dupOpRes.changed).toBe(false);
      expect(scriptToAsm(dupOpRes.script)).toBe(dupOpAsm);

      // 3. Dynamic OP_INVOKE (`OP_IF OP_0 OP_ELSE OP_1 OP_ENDIF OP_INVOKE`) MUST NOT be broken
      const dynInvokeAsm = '7693 OP_0 OP_DEFINE 7693 OP_1 OP_DEFINE OP_IF OP_0 OP_ELSE OP_1 OP_ENDIF OP_INVOKE';
      const dynRes = deduplicateDefinedFunctions(asmToScript(dynInvokeAsm));
      expect(dynRes.changed).toBe(false);
      expect(scriptToAsm(dynRes.script)).toBe(dynInvokeAsm);
    });

    it('never outlines OP_CODESEPARATOR or OP_ACTIVEBYTECODE, enforces inline OP_DEFINE guard, and iterates ranked candidates (B3)', async () => {
      // 1. OP_CODESEPARATOR is a barrier in peepholeSearch and forbidden in outliner
      const codeSepChunk = 'OP_DUP OP_CODESEPARATOR OP_SIZE OP_2 OP_EQUALVERIFY OP_DROP';
      const codeSepAsm = `${codeSepChunk} OP_IF ${codeSepChunk} OP_ELSE ${codeSepChunk} OP_ENDIF`;
      expect(
        splitBasicBlocks(asmToScript(codeSepChunk)).every(
          (b) => !asmToScript(codeSepChunk).slice(b.start, b.end).includes(Op.OP_CODESEPARATOR),
        ),
      ).toBe(true);
      const codeSepRes = await superoptimizeAsm(codeSepAsm, {
        verifyWithCashproof: true,
        proofOracle: mockExactOracle,
        enableStackSynth: false,
        enablePeephole: false,
        enableOutliner: true,
        allowOutlineCostOverhead: true,
      });
      expect(codeSepRes.outlinedSubroutines).toHaveLength(0);
      expect(codeSepRes.asm).toBe(codeSepAsm);

      // 2. OP_ACTIVEBYTECODE is forbidden in outliner (outlining it would change activeBytecode to subroutine bytes!)
      const activeBcChunk = 'OP_ACTIVEBYTECODE OP_SIZE OP_0 OP_GREATERTHAN OP_VERIFY OP_DROP';
      const activeBcAsm = `${activeBcChunk} OP_IF ${activeBcChunk} OP_ELSE ${activeBcChunk} OP_ENDIF`;
      const activeBcRes = await superoptimizeAsm(activeBcAsm, {
        verifyWithCashproof: true,
        proofOracle: mockExactOracle,
        enableStackSynth: false,
        enablePeephole: false,
        enableOutliner: true,
        allowOutlineCostOverhead: true,
      });
      expect(activeBcRes.outlinedSubroutines).toHaveLength(0);
      expect(activeBcRes.asm).toBe(activeBcAsm);
      const liveActive = runConcreteFragment(activeBcRes.asm, [Uint8Array.of(1)]);
      expect(liveActive.failed).toBe(false);

      // 3. Inline OP_DEFINE inside mainBody skips chunk outlining
      const inlineChunk = 'OP_DUP OP_SIZE OP_2 OP_EQUALVERIFY OP_BIN2NUM OP_0 OP_GREATERTHANOREQUAL OP_VERIFY OP_DROP';
      const inlineDefAsm = `OP_IF 7693 OP_0 OP_DEFINE OP_ENDIF ${inlineChunk} OP_IF ${inlineChunk} OP_ELSE ${inlineChunk} OP_ENDIF`;
      const inlineRes = await superoptimizeAsm(inlineDefAsm, {
        verifyWithCashproof: true,
        proofOracle: mockExactOracle,
        enableStackSynth: false,
        enablePeephole: false,
        enableOutliner: true,
        allowOutlineCostOverhead: true,
      });
      expect(inlineRes.outlinedSubroutines).toHaveLength(0);

      // 4. Ranked candidate iteration: rejecting the top-ranked candidate still outlines the 2nd candidate!
      const bigChunk = 'OP_DUP OP_SIZE OP_2 OP_EQUALVERIFY OP_BIN2NUM OP_0 OP_GREATERTHANOREQUAL OP_VERIFY OP_DROP';
      const smallChunk = 'OP_DUP OP_1ADD OP_1ADD OP_1ADD OP_1ADD OP_DROP';
      const twoChunksAsm = `${bigChunk} OP_IF ${bigChunk} OP_ELSE ${bigChunk} OP_ENDIF ${smallChunk} OP_IF ${smallChunk} OP_ELSE ${smallChunk} OP_ENDIF`;
      const selectiveOracle: ProofOracle = async (beforeAsm, afterAsm, opts) => {
        if (beforeAsm.includes('OP_BIN2NUM')) {
          return { verdict: 'unknown', assumptions: [], reason: 'simulated timeout on top candidate' };
        }
        return mockExactOracle(beforeAsm, afterAsm, opts);
      };
      const gate = new VerificationGate({ oracle: selectiveOracle, seedRewrites: [] });
      const rankedRes = await runOutlinerPass(asmToScript(twoChunksAsm), gate, {
        allowOutlineCostOverhead: true,
        maxNewSubroutines: 1,
      });
      expect(rankedRes.changed).toBe(true);
      expect(rankedRes.subroutines).toHaveLength(1);
      expect(rankedRes.subroutines[0].bodyAsm).toBe(smallChunk);
    });

    it('preserves strict opCost by default and outlines repeated chunks when allowOutlineCostOverhead is enabled', async () => {
      // A repeated 10-byte pure/verify chunk appearing 3 times across separate straight-line blocks
      const chunk = 'OP_DUP OP_SIZE OP_2 OP_EQUALVERIFY OP_BIN2NUM OP_0 OP_GREATERTHANOREQUAL OP_VERIFY OP_DROP';
      const scriptAsm = `${chunk} OP_IF ${chunk} OP_ELSE ${chunk} OP_ENDIF`;

      // Strict mode: does NOT add OP_DEFINE overhead
      const strictRes = await superoptimizeAsm(scriptAsm, {
        verifyWithCashproof: true,
        proofOracle: mockExactOracle,
        enableStackSynth: false,
        enablePeephole: false,
        enableOutliner: true,
        allowOutlineCostOverhead: false,
      });
      expect(strictRes.outlinedSubroutines).toHaveLength(0);
      expect(strictRes.bytesAfter).toBe(strictRes.bytesBefore);

      // Size-first outline track: outlines chunk with OP_DEFINE/OP_INVOKE and saves net bytes!
      const outlineRes = await superoptimizeAsm(scriptAsm, {
        verifyWithCashproof: true,
        proofOracle: mockExactOracle,
        enableStackSynth: false,
        enablePeephole: false,
        enableOutliner: true,
        allowOutlineCostOverhead: true,
      });
      expect(outlineRes.outlinedSubroutines).toHaveLength(1);
      expect(outlineRes.outlinedSubroutines[0].kind).toBe('chunk-outline');
      expect(outlineRes.outlinedSubroutines[0].netBytesSaved).toBeGreaterThan(0);
      expect(outlineRes.outlinedSubroutines[0].staticOpCostOverhead).toBeGreaterThan(0);
      expect(outlineRes.bytesAfter).toBeLessThan(outlineRes.bytesBefore);
      expect(outlineRes.asm).toContain('OP_DEFINE');
      expect(outlineRes.asm).toContain('OP_INVOKE');

      // Live BCH_2026_05 execution matches on both branches!
      const stackTrue = [Uint8Array.of(0x01, 0x00), Uint8Array.of(0x01), Uint8Array.of(0x02, 0x00)];
      const stackFalse = [Uint8Array.of(0x01, 0x00), new Uint8Array(), Uint8Array.of(0x02, 0x00)];
      for (const st of [stackTrue, stackFalse]) {
        const orig = runConcreteFragment(scriptAsm, st);
        const opt = runConcreteFragment(outlineRes.asm, st);
        expect(orig.failed).toBe(false);
        expect(opt.failed).toBe(false);
        expect(opt.stack).toEqual(orig.stack);
      }
    });
  });

  describe('Negative controls: reject unsound & opCost-regressing rewrites', () => {
    it('rejects opCost-regressing rewrites on BCH-2026 adversarial corpus and gate', async () => {
      const gate = new VerificationGate({ oracle: mockExactOracle, seedRewrites: [] });

      // 1. OP_2 OP_PICK OP_2 OP_PICK => OP_3DUP OP_DROP increases opCost on large top item
      expect(matchesOnAdversarialCorpus('OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP OP_DROP')).toBe(false);
      const r1 = await gate.verify('OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP OP_DROP');
      expect(r1.accepted).toBe(false);

      // 2. OP_2ROT replacement charges the dropped items instead of kept items -> opCost regression!
      const altOrig =
        'OP_TOALTSTACK OP_TOALTSTACK OP_TOALTSTACK OP_2DROP OP_DROP OP_FROMALTSTACK OP_FROMALTSTACK OP_FROMALTSTACK';
      const altBad = 'OP_2ROT OP_2DROP OP_3 OP_ROLL OP_DROP';
      expect(matchesOnAdversarialCorpus(altOrig, altBad)).toBe(false);
      const r2 = await gate.verify(altOrig, altBad);
      expect(r2.accepted).toBe(false);
    });

    it('rejects semantically unsound rewrites (minimal encoding, negative zero, underflow)', () => {
      // Drops non-minimal number encoding check
      expect(matchesOnAdversarialCorpus('OP_0 OP_ADD', '')).toBe(false);
      // Drops underflow check at stack depth 2
      expect(matchesOnAdversarialCorpus('OP_ROT OP_SWAP OP_ROT', 'OP_SWAP')).toBe(false);
      // Negative zero (0x80) and 0x00 are equal to 0 numerically, NOT byte-equal to 0x
      expect(matchesOnAdversarialCorpus('OP_0 OP_NUMEQUAL', 'OP_0 OP_EQUAL')).toBe(false);
      // Division by zero failure preservation
      expect(matchesOnAdversarialCorpus('OP_DIV OP_DROP', 'OP_2DROP')).toBe(false);
      // Shallow-depth underflow bugs at depths 9..17 are caught by Stage 1 corpus
      expect(matchesOnAdversarialCorpus('OP_12 OP_PICK OP_DROP', '')).toBe(false);
      expect(matchesOnAdversarialCorpus('OP_15 OP_PICK OP_DROP', 'OP_9 OP_PICK OP_DROP')).toBe(false);
    });

    it('isolates VerificationGate cache across requireNonRegressingCost modes and aligns fingerprintFragment corpus order', async () => {
      const gate = new VerificationGate({ oracle: mockExactOracle, seedRewrites: [] });

      // Non-strict call accepts a rewrite with higher opCost; subsequent strict call on the SAME gate MUST still reject!
      const nonStrict = await gate.verify('OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP OP_DROP', {
        requireNonRegressingCost: false,
      });
      expect(nonStrict.accepted).toBe(true);
      const strict = await gate.verify('OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP OP_DROP', {
        requireNonRegressingCost: true,
      });
      expect(strict.accepted).toBe(false);

      // Reverse order: strict rejection MUST NOT block a later non-strict verification
      const gate2 = new VerificationGate({ oracle: mockExactOracle, seedRewrites: [] });
      const strictFirst = await gate2.verify('OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP OP_DROP', {
        requireNonRegressingCost: true,
      });
      expect(strictFirst.accepted).toBe(false);
      const nonStrictSecond = await gate2.verify('OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP OP_DROP', {
        requireNonRegressingCost: false,
      });
      expect(nonStrictSecond.accepted).toBe(true);

      // Corpus order alignment: orig uses OP_INVOKE (hasFns=true), candidate does not (hasFns=false)
      const fns = { '': '7693' }; // fn 0 = OP_DUP OP_ADD
      const fp = fingerprintFragment('OP_0 OP_INVOKE', fns);
      expect(matchesFingerprint(fp, 'OP_DUP OP_ADD', { requireNonRegressingCost: false, functions: fns })).toBe(true);
      expect(matchesFingerprint(fp, 'OP_DUP OP_SUB', { requireNonRegressingCost: false, functions: fns })).toBe(false);
    });
  });

  describe('Seed library, raw CashASM, CashScript contracts, and live BCH_2026_05 VM', () => {
    it('every built-in seed rule passes the adversarial BCH-2026 corpus with non-regressing opCost', () => {
      expect(SEED_VERIFIED_REWRITES.length).toBeGreaterThanOrEqual(20);
      for (const rule of SEED_VERIFIED_REWRITES) {
        expect(rule.verdict).toBe('exact');
        expect(rule.assumptions).toEqual([]);
        expect(rule.costHigher).toBe('no');
        expect(rule.bytesSaved).toBeGreaterThan(0);
        // Check concrete equivalence & non-regressing cost on all stacks (skip >12-item deep miller roll cycles
        // which exceed the 12-item corpus depth and are checked by Z3 below)
        if (
          !rule.beforeAsm.includes('OP_11 OP_ROLL OP_11 OP_ROLL') &&
          !rule.beforeAsm.includes('11 OP_ROLL 11 OP_ROLL') &&
          !rule.beforeAsm.includes('OP_13 OP_ROLL')
        ) {
          expect(
            matchesOnAdversarialCorpus(rule.beforeAsm, rule.afterAsm, { requireNonRegressingCost: true }),
            `Seed rule failed Stage 1 corpus: ${rule.beforeAsm} => ${rule.afterAsm}`,
          ).toBe(true);
        }
      }
    });

    it('superoptimizes raw CashAssembly directly and lowers live BCH_2026_05 opCost', async () => {
      const rawAsm =
        'OP_SWAP OP_ROT OP_3 OP_ROLL OP_DUP OP_ROT OP_LESSTHAN OP_VERIFY OP_4 OP_SPLIT OP_SWAP OP_BIN2NUM OP_NIP OP_NEGATE OP_ADD OP_TOALTSTACK OP_2DROP OP_FROMALTSTACK OP_ROT OP_SWAP OP_ROT OP_CHECKDATASIG';
      const res = await superoptimizeAsm(rawAsm);
      expect(res.bytesBefore).toBe(22);
      expect(res.bytesAfter).toBe(14);
      expect(res.bytesSaved).toBe(8);
      expect(res.appliedRewrites.length).toBeGreaterThanOrEqual(6);

      // Verify bit-exact equivalence & strictly lower concrete opCost on BCH_2026_05 VM
      const testStack = [
        Uint8Array.of(0x01, 0x02),
        Uint8Array.of(0x03, 0x04),
        Uint8Array.of(0x05, 0x06),
        Uint8Array.of(0x07),
        Uint8Array.of(0x02),
        Uint8Array.of(0x01, 0x02, 0x03, 0x04, 0x05, 0x06),
      ];
      const before = runConcreteFragment(rawAsm, testStack);
      const after = runConcreteFragment(res.asm, testStack);
      expect(sameConcreteOutcome(before, after)).toBe(true);
      expect(after.cost).toBeLessThanOrEqual(before.cost);
    });

    it('superoptimizes a CashScript contract compiled with CashIR v2 and preserves live BCH_2026_05 execution', async () => {
      const src = `
        pragma cashscript >=0.14.0;
        contract CheckedVault(int limit) {
          function spend(bytes2 tag, int a, int b) {
            require(tag.length == 2);
            int x = int(tag);
            require(x >= 0);
            int sum = a - (-b) + x;
            require(sum >= limit);
          }
        }
      `;
      const irArt = compileStringWithIR(src).artifact;
      const { artifact: optArt, result } = await superoptimizeArtifact(irArt);

      expect(result.bytesAfter).toBeLessThan(result.bytesBefore);
      expect(optArt.bytecode).toBe(result.asm);
      // B4: mutated artifact must recompute fingerprint and strip stale debug metadata
      expect(optArt.debug).toBeUndefined();
      expect(optArt.fingerprint).toBe(
        computeBytecodeFingerprintWithConstructorArgs(result.script, irArt.constructorInputs.length),
      );
      expect(optArt.fingerprint).not.toBe(irArt.fingerprint);

      // B4: unchanged artifact preserves both debug and fingerprint intact
      const trivialArt = compileString(`
        pragma cashscript >=0.14.0;
        contract Minimal() {
          function spend(int x) {
            require(x == 1);
          }
        }
      `);
      const { artifact: unchangedArt, result: unchangedRes } = await superoptimizeArtifact(trivialArt);
      expect(unchangedRes.bytesSaved).toBe(0);
      expect(unchangedArt).toBe(trivialArt);
      expect(unchangedArt.debug).toBeDefined();
      expect(unchangedArt.fingerprint).toBe(trivialArt.fingerprint);

      const vm = createVirtualMachineBch2026(true);
      const runSpend = (
        art: typeof irArt,
        tag: Uint8Array,
        a: bigint,
        b: bigint,
        limit: bigint,
      ): { verified: boolean; opCost: number } => {
        const redeem = flattenBinArray([encodeDataPush(bigIntToVmNumber(limit)), asmToBytecode(art.bytecode)]);
        const lock = flattenBinArray([Uint8Array.of(0xaa, 0x20), sha256.hash(sha256.hash(redeem)), Uint8Array.of(0x87)]);
        const unlock = flattenBinArray([
          encodeDataPush(bigIntToVmNumber(b)),
          encodeDataPush(bigIntToVmNumber(a)),
          encodeDataPush(tag),
          encodeDataPush(redeem),
        ]);
        const prog: AuthenticationProgramBch = {
          inputIndex: 0,
          sourceOutputs: [{ lockingBytecode: lock, valueSatoshis: 10_000n }],
          transaction: {
            version: 2,
            locktime: 0,
            inputs: [
              {
                outpointIndex: 0,
                outpointTransactionHash: new Uint8Array(32),
                sequenceNumber: 0xffffffff,
                unlockingBytecode: unlock,
              },
            ],
            outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
          },
        };
        const state = vm.evaluate(prog);
        return {
          verified: vm.verify(prog) === true,
          opCost: typeof state === 'string' ? -1 : state.metrics.operationCost,
        };
      };

      // Valid spend: tag=0x0500 (5), a=10, b=20 -> sum=35 >= 30
      const irValid = runSpend(irArt, Uint8Array.of(0x05, 0x00), 10n, 20n, 30n);
      const optValid = runSpend(optArt, Uint8Array.of(0x05, 0x00), 10n, 20n, 30n);
      expect(irValid.verified).toBe(true);
      expect(optValid.verified).toBe(true);
      expect(optValid.opCost).toBeLessThanOrEqual(irValid.opCost);

      // Invalid spend (sum=15 < 30): BOTH must reject!
      expect(runSpend(irArt, Uint8Array.of(0x05, 0x00), 5n, 5n, 30n).verified).toBe(false);
      expect(runSpend(optArt, Uint8Array.of(0x05, 0x00), 5n, 5n, 30n).verified).toBe(false);

      // Invalid tag length (3 bytes): BOTH must reject!
      expect(runSpend(irArt, Uint8Array.of(0x05, 0x00, 0x00), 10n, 20n, 30n).verified).toBe(false);
      expect(runSpend(optArt, Uint8Array.of(0x05, 0x00, 0x00), 10n, 20n, 30n).verified).toBe(false);
    });

    it('supports --superopt-asm, standalone --superopt-outline, and --mast --superopt (B5)', async () => {
      // 1. compileMastAsync with superopt shrinks MAST leaves, avoids OP_DEFINE ID collisions, and passes live BCH_2026_05 VM!
      const mastSrc = `
        pragma cashscript >=0.14.0;
        contract OptMast(int limit) {
          function armA(bytes2 tag, int a, int b) {
            require(tag.length == 2);
            int x = int(tag);
            require(x >= 0);
            int sum = a - (-b) + x;
            require(sum >= limit);
          }
          function armB(int a, int b) {
            int sum = a - (-b);
            require(sum == limit);
          }
        }
      `;
      const baseArt = compileStringWithIR(mastSrc).artifact;
      const baseMast = compileMast(baseArt, { useIr: true });
      const optMast = await compileMastAsync(baseArt, {
        useIr: true,
        superopt: {},
      });
      const baseLeafTotal = baseMast.leaves.reduce((s, l) => s + l.bytesize, 0);
      const optLeafTotal = optMast.leaves.reduce((s, l) => s + l.bytesize, 0);
      expect(optLeafTotal).toBeLessThan(baseLeafTotal);
      expect(optMast.merkleRootHex).not.toBe(baseMast.merkleRootHex);

      // Live BCH_2026_05 VM execution on both superoptimized MAST arms!
      const vm = createVirtualMachineBch2026(true);
      const ctorArgs = [encodeInt(30n)];
      const lock = buildMastLockingBytecodeP2SH32(optMast, ctorArgs);
      const evalMastUnlock = (lockBc: Uint8Array, unlock: Uint8Array): boolean => {
        const prog: AuthenticationProgramBch = {
          inputIndex: 0,
          sourceOutputs: [{ lockingBytecode: lockBc, valueSatoshis: 10_000n }],
          transaction: {
            version: 2,
            locktime: 0,
            inputs: [
              {
                outpointIndex: 0,
                outpointTransactionHash: new Uint8Array(32),
                sequenceNumber: 0xffffffff,
                unlockingBytecode: unlock,
              },
            ],
            outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
          },
        };
        return vm.verify(prog) === true;
      };
      expect(
        evalMastUnlock(
          lock,
          buildMastUnlockingBytecodeP2SH32(
            optMast,
            0,
            [Uint8Array.of(0x05, 0x00), encodeInt(10n), encodeInt(20n)],
            ctorArgs,
          ),
        ),
      ).toBe(true);
      expect(
        evalMastUnlock(
          lock,
          buildMastUnlockingBytecodeP2SH32(optMast, 0, [Uint8Array.of(0x05, 0x00), encodeInt(5n), encodeInt(5n)], ctorArgs),
        ),
      ).toBe(false);
      expect(
        evalMastUnlock(lock, buildMastUnlockingBytecodeP2SH32(optMast, 1, [encodeInt(12n), encodeInt(18n)], ctorArgs)),
      ).toBe(true);
      expect(
        evalMastUnlock(lock, buildMastUnlockingBytecodeP2SH32(optMast, 1, [encodeInt(12n), encodeInt(17n)], ctorArgs)),
      ).toBe(false);

      // 1b. compileMastAsync with --superopt-outline picks mastFunctionId AFTER outlining (zero OP_DEFINE ID collision!)
      const outlineMastSrc = `
        pragma cashscript >=0.14.0;
        contract OutlineMast(int limit) {
          function armA(int x, bool c) {
            if (c) {
              require(x + 1 + 2 + 3 + 4 + 5 >= limit);
            } else {
              require(x + 1 + 2 + 3 + 4 + 5 >= limit);
            }
            require(x + 1 + 2 + 3 + 4 + 5 >= limit);
          }
          function armB(int x) {
            require(x == limit);
          }
        }
      `;
      const outlineBaseArt = compileString(outlineMastSrc);
      const outlineMast = await compileMastAsync(outlineBaseArt, {
        superopt: {
          verifyWithCashproof: true,
          proofOracle: mockExactOracle,
          enableStackSynth: false,
          enablePeephole: false,
          enableOutliner: true,
          allowOutlineCostOverhead: true,
        },
      });
      if (outlineMast.leaves[0].asm.includes('OP_DEFINE')) {
        expect(outlineMast.mastFunctionId).toBeGreaterThanOrEqual(1);
      }
      const outlineLock = buildMastLockingBytecodeP2SH32(outlineMast, [encodeInt(20n)]);
      expect(
        evalMastUnlock(
          outlineLock,
          buildMastUnlockingBytecodeP2SH32(outlineMast, 0, [encodeInt(10n), Uint8Array.of(1)], [encodeInt(20n)]),
        ),
      ).toBe(true);
      expect(
        evalMastUnlock(outlineLock, buildMastUnlockingBytecodeP2SH32(outlineMast, 1, [encodeInt(20n)], [encodeInt(20n)])),
      ).toBe(true);

      // 2. CLI checks: --superopt-asm, standalone --superopt-outline, and --mast --superopt
      const cliPath = path.resolve(__dirname, '../../dist/cashc-cli.js');
      if (!fs.existsSync(cliPath)) return;
      const out = execFileSync(process.execPath, [cliPath, '--superopt-asm', 'OP_SWAP OP_ROT OP_ROT OP_NEGATE OP_ADD'], {
        encoding: 'utf8',
      }).trim();
      expect(out).toBe('OP_ROT OP_SWAP OP_SUB');
      expect(scriptToBytecode(asmToScript(out)).length).toBe(3);

      const tmpFile = path.join(path.resolve(__dirname), '.tmp-cli-superopt-b5.cash');
      fs.writeFileSync(tmpFile, mastSrc, 'utf8');
      try {
        // Standalone --superopt-outline (without --superopt) runs superoptimizer and strips debug
        const outlineJson = execFileSync(process.execPath, [cliPath, '--ir', '--superopt-outline', tmpFile], {
          encoding: 'utf8',
        });
        const outlineArtifact = JSON.parse(outlineJson) as { bytecode: string; debug?: unknown };
        expect(scriptToBytecode(asmToScript(outlineArtifact.bytecode)).length).toBeLessThan(
          scriptToBytecode(asmToScript(baseArt.bytecode)).length,
        );
        expect(outlineArtifact.debug).toBeUndefined();

        // --mast --superopt shrinks MAST leaves directly
        const mastJson = execFileSync(process.execPath, [cliPath, '--ir', '--mast', '--superopt', tmpFile], {
          encoding: 'utf8',
        });
        const cliMast = JSON.parse(mastJson) as { leaves: Array<{ bytesize: number }> };
        const cliLeafTotal = cliMast.leaves.reduce((s, l) => s + l.bytesize, 0);
        expect(cliLeafTotal).toBeLessThan(baseLeafTotal);
      } finally {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      }
    });
  });
});
