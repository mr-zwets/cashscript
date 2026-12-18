// The whole-system build: one symbolic transaction in which the solver picks the shape. There is no transaction
// template; the only rule linking contract code to the transaction is
//
//   for every input index i and every contract script S:
//     input_i.script == S  =>  OR over S's modelled functions f, OR over the paths of f at index i, of its constraints
//
// With the consensus rules this is the whole model of what a transaction may do: the solver chooses how many inputs
// and outputs there are, which contract sits where, which function runs, and whether several operations share the
// transaction. Absent slots are modelled by `present`, so one build at the capacity covers every smaller shape.
//
// A function the interpreter cannot execute (an unhandled opcode, a symbolic index, a limit) is not dropped: its sites
// are left unconstrained ("havoc"), which admits every behaviour, and the results report every counterexample that
// runs one as relying on it.

import { consensusRules, type MatchMode } from '../consensus.js';
import { MAX_CATEGORY, MAX_SCRIPT, Script, declareTx, type SymbolicTx } from '../model.js';
import { all, any, type Bool, type Num, type Z3 } from '../z3.js';
import { GENESIS_BASE } from './capability.js';
import {
  ARG,
  argOfLength,
  interpret,
  seedSelector,
  type InterpretOptions,
  type InterpretStats,
  type Path,
  type RecordedObligationHit,
  type SVal,
} from './interpreter.js';
import {
  Op,
  asmToScript,
  inlineFunctions,
  inlineFunctionsWithObligations,
  type InlinedObligation,
  type ProofObligation,
  type ProofObligationFrame,
  type Script as ScriptOps,
} from './script.js';

/** Packed commitment struct schema optionally emitted by `cashc` (#27). */
export interface ArtifactStructField {
  name: string;
  type: string;
  size?: number;
  offset: number;
}

export interface ArtifactStruct {
  name: string;
  fields: readonly ArtifactStructField[];
  fixedSize: number;
  hasDynamicTail: boolean;
}

/** The part of a CashScript artifact the build consumes. */
export interface Artifact {
  contractName: string;
  bytecode: string;
  constructorInputs: readonly { name: string; type: string }[];
  abi: readonly { name: string; inputs: readonly { name: string; type: string }[] }[];
  structs?: readonly ArtifactStruct[];
  debug?: {
    proofObligations?: readonly ProofObligation[];
    functions?: readonly ProofObligationFrame[];
  };
}

/** A contract of the system: the artifact its script runs, with its constructor arguments. */
export interface SystemContract {
  /** The contract's name in the system description. */
  name: string;
  scriptId: number;
  artifact: Artifact;
  /** One value per constructor input, in declaration order. */
  seeds: SVal[];
  /** Constant pushes that stand for a seeded value (see `InterpretOptions.literals`). */
  literals?: Map<string, SVal>;
  /** The ABI functions that may run; a function left out is assumed never to run (an assumption of every result). */
  abiIndices: number[];
  /** Raises the per-interpretation path limit. */
  maxPaths?: number;
}

export interface BuildConfig {
  nInputs: number;
  nOutputs: number;
  /** Category ids the consensus tally is enforced over. */
  categories: number[];
  /** Category ids marked adversarial (untrusted): omitted from consensus tallies while keeping distinct category ids. */
  adversarialCategories?: number[];
  contracts: SystemContract[];
  /** Track which inputs' tokens each function reads (needed by single-use properties). */
  trackReads?: boolean;
  maxPathsPerFunction?: number;
  /** Per-loop iteration limit passed to the symbolic interpreter. */
  maxLoopIterations?: number;
  /** Free-slot guard: throws `RangeError` if `nOutputs <= walksOutputs.from`. */
  walksOutputs?: { from: number };
  /** Contracts whose bytecode constraints are replaced with unconstrained acceptance (for load-bearing ablation). */
  unconstrainedContracts?: string[];
  /** How immutable-commitment matching is encoded in `base` consensus rules (default: `'full'`). */
  matchMode?: MatchMode;
  /**
   * Collect remapped `debug.proofObligations` and record every reachable cast check point during symbolic execution
   * (disables flat-branch merging on contracts that have obligations).
   */
  collectProofObligations?: boolean;
}

/** One compiler-emitted proof obligation remapped onto a contract's inlined bytecode. */
export interface ContractProofObligation extends InlinedObligation {
  contract: string;
  scriptId: number;
  /** Present when inlining failed and this placeholder preserves the raw obligation to fail closed as `UNKNOWN`. */
  inlineError?: string;
}

/** One symbolic proof-obligation hit tied to its contract, ABI function, and whole-system site selector. */
export interface SiteObligationHit extends RecordedObligationHit {
  contract: string;
  scriptId: number;
  abiIndex: number;
  fn: string;
  siteSelector: string;
}

/** One (contract, function, input index) interpretation. */
export interface FunctionSite {
  contract: string;
  script: number;
  abiIndex: number;
  /** `Contract.function`. */
  name: string;
  index: number;
  /** Reachable paths; 0: the function cannot run at this index. */
  paths: number;
  /** The model boolean that is true exactly when this contract sits at this input and this function of it runs. */
  selector: string;
  /** Why the site is unconstrained, when the interpreter could not execute it. */
  havoc?: string;
  /** Input index -> "the path that runs reads that input's token". */
  readLits: Map<number, Bool>;
}

export type CutReason = 'capacity' | 'loop-budget' | 'path-budget';

/** A site where a verification bound (capacity, loop iterations, or path budget) cut symbolic exploration. */
export interface CutSite {
  /** Canonical identifier `${contract}.${fn}@${index}`. */
  id: string;
  contract: string;
  fn: string;
  /** `${contract}.${fn}`. */
  name: string;
  index: number;
  /** Why exploration was cut at this site. */
  reason: CutReason;
  /** The reads that pruned it when `reason === 'capacity'`, as `in9` / `out11`. */
  reads: string[];
  /** Human-readable detail when `reason` is `'loop-budget'` or `'path-budget'`. */
  detail?: string;
}

export interface BuildStats {
  interpretations: number;
  totalPaths: number;
  deadSites: number;
  maxOutputIndex: number;
  interpretMs: number;
}

export interface BuiltSystem {
  tx: SymbolicTx;
  /** Tallied category ids encoded in `base`. */
  categories: number[];
  /** Match mode used to build `base`. */
  matchMode: MatchMode;
  /** Consensus and structural facts: what every query starts from. */
  base: Bool[];
  /** Definitions of the named indicators (selectors, path and read literals). They constrain no transaction field. */
  definitions: Bool[];
  /** The per-input implications that make contract code run. */
  implications: Bool[];
  /** Dead-site script exclusions (`input_i.script != S` where S has 0 reachable paths at index i). */
  deadExclusions: Bool[];
  /** Live definitions grouped by contract scriptId (for demand-driven contract CEGAR). */
  contractDefinitions: Map<number, Bool[]>;
  /** Live implications grouped by contract scriptId (for demand-driven contract CEGAR). */
  contractImplications: Map<number, Bool[]>;
  /** Contract scriptId -> input indices where at least one modelled function has >0 paths (or havoc). */
  liveInputsByScript: Map<number, Set<number>>;
  sites: FunctionSite[];
  cutSites: CutSite[];
  /** Remapped proof obligations collected across contracts when `BuildConfig.collectProofObligations` is true. */
  proofObligations: ContractProofObligation[];
  /** Feasible accepting hits recorded at proof-obligation IPs when `BuildConfig.collectProofObligations` is true. */
  obligationHits: SiteObligationHit[];
  stats: BuildStats;
  /** Remarks about the bound that do not stop the build. */
  warnings: string[];
  /** "Some function that runs in the transaction reads input j's token." */
  readsInput(j: number): Bool;
  /**
   * Sound over-approximation of `readsInput(j)` when only `activeScripts` have their bytecode constraints instantiated:
   * active contracts use their exact `readLits`, while any inactive contract that could read `j` is over-approximated
   * as reading `j` whenever it sits on an input.
   */
  readsInputFor(j: number, activeScripts?: ReadonlySet<number>): Bool;
}

export function buildSystem(z3: Z3, config: BuildConfig): BuiltSystem {
  validateBuildConfig(config);
  const tx = declareTx(z3, config.nInputs, config.nOutputs);
  const started = Date.now();
  const sites: FunctionSite[] = [];
  const cutSites: CutSite[] = [];
  const proofObligations: ContractProofObligation[] = [];
  const obligationHits: SiteObligationHit[] = [];
  const definitions: Bool[] = [];
  const implications: Bool[] = [];
  const deadExclusions: Bool[] = [];
  const contractDefinitions = new Map<number, Bool[]>();
  const contractImplications = new Map<number, Bool[]>();
  const liveInputsByScript = new Map<number, Set<number>>();
  const readers = new Map<number, { scriptId: number; index: number; exact: Bool; over: Bool }[]>();
  const unconstrainedSet = new Set(config.unconstrainedContracts ?? []);
  const adversarialSet = new Set(config.adversarialCategories ?? []);
  const talliedCategories = config.categories.filter((c) => !adversarialSet.has(c));
  let maxOutputIndex = -1;
  let maxWarningOutputIndex = -1;
  let totalPaths = 0;

  for (const contract of config.contracts) {
    const isUnconstrained = unconstrainedSet.has(contract.name);
    let code: ScriptOps | undefined;
    let inlineError: string | undefined;
    let contractObligationIps: Map<number, Array<{ id: string; stackIndex: number }>> | undefined;
    if (!isUnconstrained || config.trackReads === true) {
      try {
        const rawScript = asmToScript(contract.artifact.bytecode);
        if (!isUnconstrained && config.collectProofObligations === true) {
          const inlined = inlineFunctionsWithObligations(rawScript, {
            contractName: contract.name,
            ipOffset: contract.artifact.constructorInputs.length,
            proofObligations: contract.artifact.debug?.proofObligations,
            frames: contract.artifact.debug?.functions,
          });
          code = inlined.script;
          if (inlined.obligations.length > 0) {
            contractObligationIps = new Map();
            for (const ob of inlined.obligations) {
              proofObligations.push({ ...ob, contract: contract.name, scriptId: contract.scriptId });
              if (ob.ip >= 0) {
                const list = contractObligationIps.get(ob.ip) ?? [];
                list.push({ id: ob.id, stackIndex: ob.obligation.stackIndex });
                contractObligationIps.set(ob.ip, list);
              }
            }
          }
        } else {
          code = inlineFunctions(rawScript);
        }
      } catch (error) {
        inlineError = (error as Error).message;
        if (!isUnconstrained && config.collectProofObligations === true) {
          // Never drop raw proof obligations on inline failure: emit fail-closed placeholders reported as UNKNOWN.
          const rawList: Array<{ obligation: ProofObligation; helperName?: string }> = [
            ...(contract.artifact.debug?.proofObligations ?? []).map((obligation) => ({ obligation })),
            ...(contract.artifact.debug?.functions ?? []).flatMap((frame) =>
              frame.id !== undefined
                ? (frame.proofObligations ?? []).map((obligation) => ({ obligation, helperName: frame.name }))
                : [],
            ),
          ];
          rawList.forEach((entry, idx) => {
            const ob = entry.obligation;
            const helperTag = entry.helperName !== undefined ? `[${entry.helperName}]` : '';
            proofObligations.push({
              id: `${contract.name}:${ob.struct}@L${ob.line}:${ob.column}${helperTag}#inline-err-${idx}`,
              ip: -1,
              obligation: ob,
              ...(entry.helperName !== undefined ? { helperName: entry.helperName } : {}),
              contract: contract.name,
              scriptId: contract.scriptId,
              inlineError,
            });
          });
        }
      }
    }
    const seededContract = attachOpaqueIntSeedVals(z3, tx, contract);
    const cDefs: Bool[] = [];
    const cImpls: Bool[] = [];
    const liveIndices = new Set<number>();
    contractDefinitions.set(contract.scriptId, cDefs);
    contractImplications.set(contract.scriptId, cImpls);
    liveInputsByScript.set(contract.scriptId, liveIndices);

    for (let index = 0; index < config.nInputs; index += 1) {
      const builtSites: SiteBuild[] = [];
      for (const abiIndex of seededContract.abiIndices) {
        const site = buildSite(
          z3,
          tx,
          config,
          seededContract,
          code,
          inlineError,
          abiIndex,
          index,
          isUnconstrained,
          contractObligationIps,
        );
        maxOutputIndex = Math.max(maxOutputIndex, site.maxOutputIndex);
        maxWarningOutputIndex = Math.max(maxWarningOutputIndex, site.maxFixedOutputIndex);
        cutSites.push(...site.cuts);
        sites.push(site.site);
        if (site.obligationHits.length > 0) obligationHits.push(...site.obligationHits);
        totalPaths += site.site.paths;
        builtSites.push(site);
      }

      const liveSites = builtSites.filter((s) => s.site.paths > 0 || s.site.havoc !== undefined);
      if (liveSites.length === 0) {
        // No modelled function of S can run at index i, so S is never at index i; skip dead definitions/arg vars
        const excl = z3.Not(tx.inputs[index].script.eq(contract.scriptId));
        deadExclusions.push(excl);
        implications.push(excl);
        continue;
      }

      liveIndices.add(index);
      const selectors: Bool[] = [];
      for (const site of liveSites) {
        definitions.push(...site.definitions);
        cDefs.push(...site.definitions);
        selectors.push(z3.Bool.const(site.site.selector));
        for (const [input, lit] of site.site.readLits) {
          const list = readers.get(input) ?? [];
          const sitsHere = tx.inputs[index].script.eq(contract.scriptId);
          list.push({ scriptId: contract.scriptId, index, exact: z3.And(sitsHere, lit), over: sitsHere });
          readers.set(input, list);
        }
      }
      // Hoist constraints common to EVERY live function of S at index i directly onto `in[i].script == S`
      const commonAcrossFns = intersectCommonConstraints(liveSites.map((s) => s.commonConstraints));
      const impl = z3.Implies(
        tx.inputs[index].script.eq(contract.scriptId),
        all(z3, [...commonAcrossFns, any(z3, selectors)]),
      );
      cImpls.push(impl);
      implications.push(impl);
    }
  }

  const warnings: string[] = [];
  // A violation needs an output slot no contract pins. With every slot up to the capacity read by some function, a
  // violation that needs one more output is outside the bound, which the result states rather than hides.
  // When `walksOutputs: { from }` is configured, output-walking contracts intentionally read up to `nOutputs - 1` and
  // the free-slot guard (`nOutputs > from`) already ensures an unpinned slot; only non-walking reads (or reads below
  // `from`) can still saturate the bound.
  if (config.nOutputs < maxWarningOutputIndex + 2) {
    warnings.push(
      `a function reads output ${maxWarningOutputIndex}: with ${config.nOutputs} outputs no output beyond the ones contracts ` +
        `read is free; transactions that need more outputs are outside the bound (try --outputs ${maxWarningOutputIndex + 2})`,
    );
  }

  // an OP_RETURN output is provably unspendable, so it is never an input
  const noBurnInputs = tx.inputs.map((utxo) => z3.Not(utxo.script.eq(Script.BURN)));
  const matchMode = config.matchMode ?? 'full';
  const readsInputFor = (j: number, activeScripts?: ReadonlySet<number>): Bool => {
    const entries = readers.get(j) ?? [];
    if (activeScripts === undefined)
      return any(
        z3,
        entries.map((e) => e.exact),
      );
    return any(
      z3,
      entries.map((e) => (activeScripts.has(e.scriptId) ? e.exact : e.over)),
    );
  };
  return {
    tx,
    categories: talliedCategories,
    matchMode,
    base: [...consensusRules(z3, tx, talliedCategories, { matchMode }), ...noBurnInputs],
    definitions,
    implications,
    deadExclusions,
    contractDefinitions,
    contractImplications,
    liveInputsByScript,
    sites,
    cutSites,
    proofObligations,
    obligationHits,
    warnings,
    stats: {
      interpretations: sites.length,
      totalPaths,
      deadSites: sites.filter((site) => site.paths === 0 && site.havoc === undefined).length,
      maxOutputIndex,
      interpretMs: Date.now() - started,
    },
    readsInput: (j) => readsInputFor(j),
    readsInputFor,
  };
}

function validateBuildConfig(config: BuildConfig): void {
  const maxInputs = MAX_CATEGORY - GENESIS_BASE + 1;
  if (!Number.isInteger(config.nInputs) || config.nInputs < 1 || config.nInputs > maxInputs) {
    throw new RangeError(`nInputs must be an integer from 1 to ${maxInputs}, got ${config.nInputs}`);
  }
  if (!Number.isInteger(config.nOutputs) || config.nOutputs < 1) {
    throw new RangeError(`nOutputs must be a positive integer, got ${config.nOutputs}`);
  }
  if (config.walksOutputs !== undefined) {
    const { from } = config.walksOutputs;
    if (!Number.isInteger(from) || from < 0) {
      throw new RangeError(`walksOutputs.from must be a non-negative integer, got ${from}`);
    }
    if (config.nOutputs <= from) {
      throw new RangeError(
        `nOutputs (${config.nOutputs}) must be greater than walksOutputs.from (${from}) to leave at least one free output slot`,
      );
    }
  }
  for (const category of config.categories) {
    if (!Number.isInteger(category) || category < 1 || category >= GENESIS_BASE) {
      throw new RangeError(`declared category id ${category} must be in 1..${GENESIS_BASE - 1}`);
    }
  }
  for (const category of config.adversarialCategories ?? []) {
    if (!Number.isInteger(category) || category < 1 || category >= GENESIS_BASE) {
      throw new RangeError(`adversarial category id ${category} must be in 1..${GENESIS_BASE - 1}`);
    }
  }
  const seenScripts = new Set<number>();
  for (const contract of config.contracts) {
    if (
      !Number.isInteger(contract.scriptId) ||
      contract.scriptId < Script.FIRST_CONTRACT ||
      contract.scriptId > MAX_SCRIPT
    ) {
      throw new RangeError(
        `scriptId ${contract.scriptId} for ${contract.name} must be in ${Script.FIRST_CONTRACT}..${MAX_SCRIPT}`,
      );
    }
    if (seenScripts.has(contract.scriptId)) {
      throw new RangeError(`duplicate scriptId ${contract.scriptId} for ${contract.name}`);
    }
    seenScripts.add(contract.scriptId);
  }
}

interface SiteBuild {
  site: FunctionSite;
  definitions: Bool[];
  commonConstraints: Bool[];
  cuts: CutSite[];
  obligationHits: SiteObligationHit[];
  maxOutputIndex: number;
  maxFixedOutputIndex: number;
}

function buildSite(
  z3: Z3,
  tx: SymbolicTx,
  config: BuildConfig,
  contract: SystemContract,
  code: ScriptOps | undefined,
  inlineError: string | undefined,
  abiIndex: number,
  index: number,
  isUnconstrained = false,
  obligationIps?: ReadonlyMap<number, ReadonlyArray<{ id: string; stackIndex: number }>>,
): SiteBuild {
  const fn = contract.artifact.abi[abiIndex];
  const name = `${contract.name}.${fn.name}`;
  const selector = `${tx.prefix}runs.s${contract.scriptId}.f${abiIndex}.in${index}`;
  const definitions: Bool[] = [];
  // One length per argument, shared by the runs of the site: the content stays opaque, the length is what a `bytesN`
  // parameter check pins. Bottom first, as the unlocking script pushes the arguments in reverse.
  // Each also reads as a symbolic number, so arithmetic and comparisons on it (a loop bound, `outputs.length == n + 1`)
  // relate to what the script computes from it.
  const args = fn.inputs.map((_input, k) => {
    const parameter = fn.inputs[fn.inputs.length - 1 - k].name;
    const len = z3.Int.const(`${tx.prefix}arglen.s${contract.scriptId}.f${abiIndex}.in${index}.${parameter}`);
    const val = z3.Int.const(`${tx.prefix}argval.s${contract.scriptId}.f${abiIndex}.in${index}.${parameter}`);
    definitions.push(len.ge(0), val.eq(val));
    return { len, val };
  });
  const stats: InterpretStats = { maxOutputIndex: -1 };
  let paths: Path[];
  let havoc: string | undefined;
  if (isUnconstrained) {
    // An ablated contract drops its enforcement (`constraints: []`) while preserving the real contract's introspected
    // input reads (`path.reads`) when `trackReads` is enabled: unrelated contracts stay `reads: []` (avoiding false
    // positives), while contracts that actually consume a `singleUse` read-triggered token still trigger it (avoiding
    // false negatives when ablating the reader itself).
    let preservedReads: number[] = [];
    if (config.trackReads === true) {
      if (code === undefined) {
        preservedReads = tx.inputs.map((_utxo, k) => k);
      } else {
        const readStats: InterpretStats = { maxOutputIndex: -1 };
        try {
          const realPaths = interpretSite(z3, tx, config, contract, code, abiIndex, index, args, readStats);
          const readSet = new Set<number>();
          for (const p of realPaths) {
            for (const r of p.reads) readSet.add(r);
          }
          preservedReads = [...readSet].sort((a, b) => a - b);
        } catch {
          preservedReads = tx.inputs.map((_utxo, k) => k);
        }
      }
    }
    paths = [{ constraints: [], reads: preservedReads }];
  } else if (code === undefined) {
    havoc = inlineError ?? 'failed to inline contract functions';
    paths = [{ constraints: [], reads: config.trackReads ? tx.inputs.map((_utxo, k) => k) : [] }];
  } else {
    try {
      paths = interpretSite(z3, tx, config, contract, code, abiIndex, index, args, stats, obligationIps);
    } catch (error) {
      havoc = (error as Error).message;
      paths = [{ constraints: [], reads: config.trackReads ? tx.inputs.map((_utxo, k) => k) : [] }];
    }
  }
  const cuts: CutSite[] = [];
  const siteId = `${name}@${index}`;
  if (stats.beyondCapacity !== undefined && stats.beyondCapacity.length > 0) {
    cuts.push({
      id: siteId,
      contract: contract.name,
      fn: fn.name,
      name,
      index,
      reason: 'capacity',
      reads: stats.beyondCapacity.map((read) => `${read.side}${read.index}`).sort(),
    });
  }
  if (havoc !== undefined) {
    if (/loop fuel exhausted/.test(havoc)) {
      cuts.push({
        id: siteId,
        contract: contract.name,
        fn: fn.name,
        name,
        index,
        reason: 'loop-budget',
        reads: [],
        detail: havoc,
      });
    } else if (/path explosion|branch explosion/.test(havoc)) {
      cuts.push({
        id: siteId,
        contract: contract.name,
        fn: fn.name,
        name,
        index,
        reason: 'path-budget',
        reads: [],
        detail: havoc,
      });
    }
  }

  // Factor constraints shared by EVERY path of this site so the solver propagates common invariants (e.g.
  // same-slot token/script preservation) without opening path disjunctions.
  const { common, residuals } = factorPathConstraints(paths);
  const needsPerPathReads =
    config.trackReads === true &&
    paths.some((p) => p.reads.length > 0) &&
    paths.some((p) => !sameReads(p.reads, paths[0].reads));

  const readLits = new Map<number, Bool>();
  let bodyFormula: Bool;
  if (paths.length === 0) {
    bodyFormula = z3.Bool.val(false);
  } else if (!needsPerPathReads) {
    bodyFormula = all(z3, [
      ...common,
      any(
        z3,
        residuals.map((r) => all(z3, r)),
      ),
    ]);
    if (config.trackReads && paths[0].reads.length > 0) {
      const sel = z3.Bool.const(selector);
      for (const input of paths[0].reads) readLits.set(input, sel);
    }
  } else {
    const commonLit =
      common.length > 0 ? z3.Bool.const(`${tx.prefix}common.s${contract.scriptId}.f${abiIndex}.in${index}`) : undefined;
    if (commonLit) definitions.push(z3.Eq(commonLit, all(z3, common)));
    const pathLits = residuals.map((res, k) => {
      const lit = z3.Bool.const(`${tx.prefix}path.s${contract.scriptId}.f${abiIndex}.in${index}.p${k}`);
      const parts = commonLit ? [commonLit, ...res] : res;
      definitions.push(z3.Eq(lit, all(z3, parts)));
      return lit;
    });
    for (let input = 0; input < tx.inputs.length; input += 1) {
      const reading = pathLits.filter((_lit, k) => paths[k].reads.includes(input));
      if (reading.length > 0) readLits.set(input, any(z3, reading));
    }
    bodyFormula = commonLit ? z3.And(commonLit, any(z3, pathLits)) : any(z3, pathLits);
  }

  let maxFixedOutputIndex = stats.maxOutputIndex;
  if (config.walksOutputs !== undefined) {
    maxFixedOutputIndex = -1;
    for (const outIdx of stats.fixedOutputReads ?? []) {
      if (outIdx > maxFixedOutputIndex) maxFixedOutputIndex = outIdx;
    }
    for (const outIdx of stats.walkedOutputReads ?? []) {
      if (outIdx < config.walksOutputs.from && outIdx > maxFixedOutputIndex) {
        maxFixedOutputIndex = outIdx;
      }
    }
  }

  const obligationHits: SiteObligationHit[] =
    havoc === undefined && stats.obligationHits !== undefined
      ? stats.obligationHits.map((hit) => ({
          ...hit,
          contract: contract.name,
          scriptId: contract.scriptId,
          abiIndex,
          fn: fn.name,
          siteSelector: selector,
        }))
      : [];
  // the selector is defined as "this script is here and one of its paths holds", so it adds no freedom
  definitions.push(z3.Eq(z3.Bool.const(selector), z3.And(tx.inputs[index].script.eq(contract.scriptId), bodyFormula)));
  return {
    site: {
      contract: contract.name,
      script: contract.scriptId,
      abiIndex,
      name,
      index,
      paths: paths.length,
      selector,
      ...(havoc === undefined ? {} : { havoc }),
      readLits,
    },
    definitions,
    commonConstraints: common,
    cuts,
    obligationHits,
    maxOutputIndex: stats.maxOutputIndex,
    maxFixedOutputIndex,
  };
}

function sameReads(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function factorPathConstraints(paths: Path[]): { common: Bool[]; residuals: Bool[][] } {
  if (paths.length === 0) return { common: [], residuals: [] };
  if (paths.length === 1) return { common: paths[0].constraints, residuals: [[]] };
  const keyed = paths.map((p) => p.constraints.map((c) => ({ term: c, key: c.sexpr() })));
  const commonKeys = new Set(keyed[0].map((e) => e.key));
  for (let i = 1; i < keyed.length && commonKeys.size > 0; i += 1) {
    const present = new Set(keyed[i].map((e) => e.key));
    for (const k of commonKeys) {
      if (!present.has(k)) commonKeys.delete(k);
    }
  }
  if (commonKeys.size === 0) return { common: [], residuals: paths.map((p) => p.constraints) };
  const seen = new Set<string>();
  const common: Bool[] = [];
  for (const e of keyed[0]) {
    if (commonKeys.has(e.key) && !seen.has(e.key)) {
      seen.add(e.key);
      common.push(e.term);
    }
  }
  const residuals = keyed.map((list) => list.filter((e) => !commonKeys.has(e.key)).map((e) => e.term));
  return { common, residuals };
}

function intersectCommonConstraints(lists: Bool[][]): Bool[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) return lists[0];
  const keyed = lists.map((list) => list.map((c) => ({ term: c, key: c.sexpr() })));
  const commonKeys = new Set(keyed[0].map((e) => e.key));
  for (let i = 1; i < keyed.length && commonKeys.size > 0; i += 1) {
    const present = new Set(keyed[i].map((e) => e.key));
    for (const k of commonKeys) {
      if (!present.has(k)) commonKeys.delete(k);
    }
  }
  if (commonKeys.size === 0) return [];
  const seen = new Set<string>();
  const common: Bool[] = [];
  for (const e of keyed[0]) {
    if (commonKeys.has(e.key) && !seen.has(e.key)) {
      seen.add(e.key);
      common.push(e.term);
    }
  }
  return common;
}

// Interpret one site. A contract that walks its own inputs cannot resolve its indices against a symbolic input count;
// it is then run once per count the capacity allows, which is exact (the counts are exclusive and exhaustive).
function interpretSite(
  z3: Z3,
  tx: SymbolicTx,
  config: BuildConfig,
  contract: SystemContract,
  code: ScriptOps,
  abiIndex: number,
  index: number,
  args: { len: Num; val: Num }[],
  stats: InterpretStats,
  obligationIps?: ReadonlyMap<number, ReadonlyArray<{ id: string; stackIndex: number }>>,
): Path[] {
  const makeOptions = (attemptStats: InterpretStats): InterpretOptions => ({
    activeIndex: index,
    initialStack: initialStackFor(contract, abiIndex, args),
    stats: attemptStats,
    trackReads: config.trackReads === true,
    ...(contract.literals ? { literals: contract.literals } : {}),
    maxPaths: contract.maxPaths ?? config.maxPathsPerFunction ?? 4096,
    ...(config.maxLoopIterations === undefined ? {} : { maxLoopIterations: config.maxLoopIterations }),
    ...(obligationIps !== undefined && obligationIps.size > 0 ? { obligationIps } : {}),
  });
  // Run once per count the capacity allows (inputs: the active index needs at least index + 1): exact, as the counts
  // are exclusive and exhaustive. Tried in order, each only when the plainer run cannot resolve an index or loop bound.
  // Exact concrete count strategies run first without symbolic-index case-splitting (so count-derived indices stay
  // linear rather than quadratic); if an index is genuinely symbolic (e.g. a parameter or constructor arg), fall back
  // to bounded symbolic-index case-splitting.
  const inputCounts = Array.from({ length: config.nInputs - index }, (_unused, k) => index + k + 1);
  const outputCounts = Array.from({ length: config.nOutputs + 1 }, (_unused, k) => k);
  const hasInCount = code.includes(Op.OP_TXINPUTCOUNT);
  const hasOutCount = code.includes(Op.OP_TXOUTPUTCOUNT);
  const buildStrategies = (allowSymbolicIndices: boolean): ((attemptStats: InterpretStats) => Path[])[] => {
    const extra = { allowSymbolicIndices };
    const list: ((attemptStats: InterpretStats) => Path[])[] = [
      (attemptStats) => interpret(z3, tx, code, { ...makeOptions(attemptStats), ...extra }),
    ];
    if (hasInCount) {
      list.push((attemptStats) =>
        inputCounts.flatMap((inputCount) => interpret(z3, tx, code, { ...makeOptions(attemptStats), ...extra, inputCount })),
      );
    }
    if (hasOutCount) {
      list.push((attemptStats) =>
        outputCounts.flatMap((outputCount) =>
          interpret(z3, tx, code, { ...makeOptions(attemptStats), ...extra, outputCount }),
        ),
      );
    }
    if (hasInCount && hasOutCount) {
      list.push((attemptStats) =>
        inputCounts.flatMap((inputCount) =>
          outputCounts.flatMap((outputCount) =>
            interpret(z3, tx, code, { ...makeOptions(attemptStats), ...extra, inputCount, outputCount }),
          ),
        ),
      );
    }
    return list;
  };
  const strategies = [...buildStrategies(false), ...buildStrategies(true)];
  const isBudgetError = (err: unknown): boolean =>
    /loop fuel exhausted|path explosion|branch explosion/.test((err as Error).message);
  let failure: unknown;
  let budgetFailure: unknown;
  for (const strategy of strategies) {
    const attemptStats: InterpretStats = { maxOutputIndex: -1 };
    try {
      const result = strategy(attemptStats);
      stats.maxOutputIndex = attemptStats.maxOutputIndex;
      if (attemptStats.outputReads !== undefined) stats.outputReads = attemptStats.outputReads;
      if (attemptStats.fixedOutputReads !== undefined) stats.fixedOutputReads = attemptStats.fixedOutputReads;
      if (attemptStats.walkedOutputReads !== undefined) stats.walkedOutputReads = attemptStats.walkedOutputReads;
      if (attemptStats.beyondCapacity !== undefined) stats.beyondCapacity = attemptStats.beyondCapacity;
      if (attemptStats.obligationHits !== undefined) stats.obligationHits = attemptStats.obligationHits;
      return result;
    } catch (error) {
      if (isBudgetError(error)) budgetFailure ??= error;
      failure ??= error;
      if (
        !/cannot resolve index from |symbolic index|loop fuel exhausted|path explosion|branch explosion/.test(
          (error as Error).message,
        )
      ) {
        throw error;
      }
    }
  }
  throw budgetFailure ?? failure;
}

// Attach a shared symbolic integer value to each opaque `int` constructor argument of a contract so linear
// expressions and comparisons over it (e.g. `count + 1` used for both an input and output index) stay correlated.
function attachOpaqueIntSeedVals(z3: Z3, tx: SymbolicTx, contract: SystemContract): SystemContract {
  const inputs = contract.artifact.constructorInputs;
  let changed = false;
  const seeds = contract.seeds.map((seed, k) => {
    if (seed.k === 'seed' && seed.seed.kind === 'opaque' && seed.val === undefined && inputs[k]?.type === 'int') {
      changed = true;
      return {
        k: 'seed' as const,
        seed: seed.seed,
        val: z3.Int.const(`${tx.prefix}ctorval.s${contract.scriptId}.${inputs[k].name}`),
      };
    }
    return seed;
  });
  return changed ? { ...contract, seeds } : contract;
}

/**
 * The stack at contract entry, bottom first: the function arguments (the last parameter at the bottom), the selector
 * of a multi-function contract, then the constructor arguments the script prefix pushes in reverse.
 */
export function initialStackFor(contract: SystemContract, abiIndex: number, args?: { len: Num; val?: Num }[]): SVal[] {
  const fn = contract.artifact.abi[abiIndex];
  const declared = contract.artifact.constructorInputs.length;
  if (declared !== contract.seeds.length) {
    throw new Error(
      `${contract.name} declares ${declared} constructor input(s) but ${contract.seeds.length} value(s) were supplied`,
    );
  }
  return [
    ...fn.inputs.map((_input, k) => (args?.[k] === undefined ? ARG : argOfLength(args[k].len, args[k].val))),
    ...(contract.artifact.abi.length > 1 ? [seedSelector(abiIndex)] : []),
    ...contract.seeds.slice().reverse(),
  ];
}
