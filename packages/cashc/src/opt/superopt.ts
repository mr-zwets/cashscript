import { binToHex } from '@bitauth/libauth';
import {
  type Artifact,
  asmToScript,
  computeBytecodeFingerprintWithConstructorArgs,
  countOpcodes,
  type OpOrData,
  type Script,
  scriptToAsm,
  scriptToBytecode,
} from '@cashscript/utils';
import { rebuildWithDefines, runOutlinerPass, splitLeadingDefines } from './outliner.js';
import { runPeepholeSearchPass } from './peepholeSearch.js';
import { compileSeedRules, SEED_VERIFIED_REWRITES } from './seedRules.js';
import { runStackSynthPass } from './stackSynth.js';
import type { AppliedRewrite, OutlinedSubroutineInfo, RewriteEngine, SuperoptOptions, SuperoptResult } from './types.js';
import { createCashproofOracle, VerificationGate } from './verifyGate.js';

function sameOp(a: OpOrData, b: OpOrData): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

function applySeedRulesPass(
  script: Script,
  compiledSeeds: ReturnType<typeof compileSeedRules>,
): {
  script: Script;
  changed: boolean;
  rewrites: Array<{
    beforeAsm: string;
    afterAsm: string;
    bytesBefore: number;
    bytesAfter: number;
    engine: RewriteEngine;
    costMinDelta?: number;
    costMaxDelta?: number;
  }>;
} {
  const out: Script = [...script];
  const applied: Array<{
    beforeAsm: string;
    afterAsm: string;
    bytesBefore: number;
    bytesAfter: number;
    engine: RewriteEngine;
    costMinDelta?: number;
    costMaxDelta?: number;
  }> = [];
  let changed = false;

  for (const seed of compiledSeeds) {
    const patLen = seed.pattern.length;
    if (patLen === 0) continue;
    let i = 0;
    while (i + patLen <= out.length) {
      let match = true;
      for (let j = 0; j < patLen; j += 1) {
        if (!sameOp(out[i + j], seed.pattern[j])) {
          match = false;
          break;
        }
      }
      if (match) {
        out.splice(i, patLen, ...seed.replacement);
        applied.push({
          beforeAsm: seed.rule.beforeAsm,
          afterAsm: seed.rule.afterAsm,
          bytesBefore: seed.rule.bytesBefore,
          bytesAfter: seed.rule.bytesAfter,
          engine: 'seed',
          costMinDelta: seed.rule.costMinDelta,
          costMaxDelta: seed.rule.costMaxDelta,
        });
        changed = true;
        i += seed.replacement.length;
      } else {
        i += 1;
      }
    }
  }

  return { script: out, changed, rewrites: applied };
}

function recordRewrite(
  map: Map<string, AppliedRewrite>,
  r: {
    beforeAsm: string;
    afterAsm: string;
    bytesBefore: number;
    bytesAfter: number;
    engine: RewriteEngine;
    costMinDelta?: number;
    costMaxDelta?: number;
  },
): void {
  const key = `${r.beforeAsm} => ${r.afterAsm}`;
  const existing = map.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    map.set(key, {
      beforeAsm: r.beforeAsm,
      afterAsm: r.afterAsm,
      bytesBefore: r.bytesBefore,
      bytesAfter: r.bytesAfter,
      bytesSaved: r.bytesBefore - r.bytesAfter,
      engine: r.engine,
      count: 1,
      costMinDelta: r.costMinDelta,
      costMaxDelta: r.costMaxDelta,
    });
  }
}

async function optimizeBodyFixpoint(
  script: Script,
  gate: VerificationGate,
  options: SuperoptOptions,
  compiledSeeds: ReturnType<typeof compileSeedRules>,
  appliedMap: Map<string, AppliedRewrite>,
  searchedEnumWindows: Set<string>,
  functions?: Record<string, string>,
): Promise<Script> {
  const enableStackSynth = options.enableStackSynth ?? true;
  const enablePeephole = options.enablePeephole ?? true;
  const maxIterations = options.maxIterations ?? 8;

  let cur: Script = [...script];

  for (let iter = 0; iter < maxIterations; iter += 1) {
    let iterChanged = false;

    // 1. Instant Z3-proved seed library pass
    const seedRes = applySeedRulesPass(cur, compiledSeeds);
    if (seedRes.changed) {
      cur = seedRes.script;
      iterChanged = true;
      for (const r of seedRes.rewrites) recordRewrite(appliedMap, r);
    }

    // 2. Engine A: Exact stack-shuffle optimal synthesizer
    if (enableStackSynth) {
      const stackRes = await runStackSynthPass(cur, gate, {
        maxStackSearchBytes: options.maxStackSearchBytes,
        maxStackWindowOps: options.maxStackWindowOps,
        functions,
      });
      if (stackRes.changed) {
        cur = stackRes.script;
        iterChanged = true;
        for (const r of stackRes.rewrites) {
          recordRewrite(appliedMap, { ...r, engine: 'stack-synth' });
        }
      }
    }

    // 3. Engine B: General CashVM window superoptimizer (templates + bounded enum search)
    if (enablePeephole) {
      const peepRes = await runPeepholeSearchPass(cur, gate, {
        maxWindowOps: options.maxPeepholeWindowOps,
        enableEnumSearch: true,
        functions,
        searchedEnumWindows,
      });
      if (peepRes.changed) {
        cur = peepRes.script;
        iterChanged = true;
        for (const r of peepRes.rewrites) {
          recordRewrite(appliedMap, { ...r, engine: 'peephole' });
        }
      }
    }

    if (!iterChanged) break;
  }

  return cur;
}

/**
 * Superoptimizes a CashVM `Script` using Engine A (exact stack-shuffle synthesizer),
 * Engine B (general CashVM peephole superoptimizer), and Engine C (`OP_DEFINE`/`OP_INVOKE` outliner).
 *
 * Every applied rewrite is formally proved `verdict === 'exact'` (0 assumptions) and
 * `opCost(after) <= opCost(before)` (unless `allowOutlineCostOverhead: true` is explicitly set
 * for the size-first `OP_DEFINE` chunk outliner track).
 */
export async function superoptimizeScript(inputScript: Script, options: SuperoptOptions = {}): Promise<SuperoptResult> {
  const bytesBefore = scriptToBytecode(inputScript).length;
  const opsBefore = countOpcodes(inputScript);

  const shouldUseOracle =
    options.verifyWithCashproof ?? Boolean(options.proofOracle || options.cashproofPath || process.env.CASHPROOF_PATH);
  const oracle = shouldUseOracle
    ? (options.proofOracle ??
      createCashproofOracle({
        cashproofPath: options.cashproofPath,
        z3Bin: options.z3Bin,
        timeoutMs: options.timeoutMs,
      }))
    : undefined;

  const gate = new VerificationGate({
    oracle,
    seedRewrites: SEED_VERIFIED_REWRITES,
    cache: options.rewriteCache,
    timeoutMs: options.timeoutMs,
  });

  const compiledSeeds = compileSeedRules(SEED_VERIFIED_REWRITES);
  const appliedMap = new Map<string, AppliedRewrite>();
  const outlinedSubroutines: OutlinedSubroutineInfo[] = [];
  const searchedEnumWindows = new Set<string>();

  const recurseDefines = options.recurseIntoDefinedFunctions ?? true;
  const enableOutliner = options.enableOutliner ?? true;

  let working: Script = [...inputScript];

  // Step 1: Recursively superoptimize leading OP_DEFINE function bodies first
  if (recurseDefines) {
    const { defines, mainBody } = splitLeadingDefines(working);
    if (defines.length > 0) {
      const runningFns: Record<string, string> = { ...(options.existingFunctions ?? {}) };
      const optDefines = [];
      for (const fn of defines) {
        const optBody = await optimizeBodyFixpoint(
          fn.bodyScript,
          gate,
          options,
          compiledSeeds,
          appliedMap,
          searchedEnumWindows,
          runningFns,
        );
        const newBodyBytes = scriptToBytecode(optBody);
        const newBodyHex = binToHex(newBodyBytes);
        if (!(fn.idHex in runningFns)) {
          runningFns[fn.idHex] = newBodyHex;
        }
        optDefines.push({
          ...fn,
          bodyBytes: newBodyBytes,
          bodyHex: newBodyHex,
          bodyScript: optBody,
        });
      }

      // Optimize main body with knowledge of all defined functions
      const optMain = await optimizeBodyFixpoint(
        mainBody,
        gate,
        options,
        compiledSeeds,
        appliedMap,
        searchedEnumWindows,
        runningFns,
      );
      working = rebuildWithDefines(optDefines, optMain);
    } else {
      working = await optimizeBodyFixpoint(
        working,
        gate,
        options,
        compiledSeeds,
        appliedMap,
        searchedEnumWindows,
        options.existingFunctions,
      );
    }
  } else {
    working = await optimizeBodyFixpoint(
      working,
      gate,
      options,
      compiledSeeds,
      appliedMap,
      searchedEnumWindows,
      options.existingFunctions,
    );
  }

  // Step 2: Engine C — size-first OP_DEFINE dedup & verified chunk outlining (gated by allowOutlineCostOverhead)
  if (enableOutliner) {
    const outRes = await runOutlinerPass(working, gate, {
      allowOutlineCostOverhead: options.allowOutlineCostOverhead,
      minOutlineBytes: options.minOutlineBytes,
    });
    if (outRes.changed) {
      working = outRes.script;
      outlinedSubroutines.push(...outRes.subroutines);
    }
  }

  const bytecode = scriptToBytecode(working);
  const bytesAfter = bytecode.length;
  const opsAfter = countOpcodes(working);

  return {
    script: working,
    asm: scriptToAsm(working),
    bytecode,
    bytesBefore,
    bytesAfter,
    bytesSaved: bytesBefore - bytesAfter,
    opsBefore,
    opsAfter,
    appliedRewrites: [...appliedMap.values()],
    outlinedSubroutines,
    verifiedByOracle: gate.verifiedByOracle,
    cacheHits: gate.cacheHits,
  };
}

/**
 * Superoptimizes a raw CashAssembly string directly (works on standalone hand-written CashASM
 * as well as compiled CashScript bytecode).
 */
export async function superoptimizeAsm(asm: string, options: SuperoptOptions = {}): Promise<SuperoptResult> {
  const script = asmToScript(asm);
  return superoptimizeScript(script, options);
}

/**
 * Superoptimizes a compiled CashScript `Artifact`, returning a new artifact with updated `bytecode`
 * plus full superoptimization metrics and applied verified rewrites.
 *
 * When superoptimization mutates the bytecode (`result.asm !== artifact.bytecode`), the artifact's
 * `fingerprint` is recomputed for the new script and `debug` is stripped (`undefined`) because the
 * original `debug.bytecode`, `sourceMap`, `requires`, and `logs` instruction indices no longer align
 * with the rewritten bytecode. When the bytecode is unchanged, `artifact` (including `debug` and
 * `fingerprint`) is returned as-is.
 */
export async function superoptimizeArtifact(
  artifact: Artifact,
  options: SuperoptOptions = {},
): Promise<{ artifact: Artifact; result: SuperoptResult }> {
  const result = await superoptimizeAsm(artifact.bytecode, options);
  if (result.asm === artifact.bytecode) {
    return { artifact, result };
  }
  const updatedArtifact: Artifact = {
    ...artifact,
    bytecode: result.asm,
    fingerprint: computeBytecodeFingerprintWithConstructorArgs(result.script, artifact.constructorInputs.length),
  };
  delete updatedArtifact.debug;
  return { artifact: updatedArtifact, result };
}
