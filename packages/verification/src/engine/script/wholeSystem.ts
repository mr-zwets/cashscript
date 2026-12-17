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

import { consensusRules } from '../consensus.js';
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
  type SVal,
} from './interpreter.js';
import { Op, asmToScript, inlineFunctions, type Script as ScriptOps } from './script.js';

/** The part of a CashScript artifact the build consumes. */
export interface Artifact {
  contractName: string;
  bytecode: string;
  constructorInputs: readonly { name: string; type: string }[];
  abi: readonly { name: string; inputs: readonly { name: string; type: string }[] }[];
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
  contracts: SystemContract[];
  /** Track which inputs' tokens each function reads (needed by single-use properties). */
  trackReads?: boolean;
  maxPathsPerFunction?: number;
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

/** A site where the capacity, not the contract, pruned a path: it read an index the bound does not carry. */
export interface CutSite {
  name: string;
  index: number;
  /** The reads that pruned it, as `in9` / `out11`. */
  reads: string[];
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
  /** Consensus and structural facts: what every query starts from. */
  base: Bool[];
  /** Definitions of the named indicators (selectors, path and read literals). They constrain no transaction field. */
  definitions: Bool[];
  /** The per-input implications that make contract code run. */
  implications: Bool[];
  sites: FunctionSite[];
  cutSites: CutSite[];
  stats: BuildStats;
  /** Remarks about the bound that do not stop the build. */
  warnings: string[];
  /** "Some function that runs in the transaction reads input j's token." */
  readsInput(j: number): Bool;
}

export function buildSystem(z3: Z3, config: BuildConfig): BuiltSystem {
  validateBuildConfig(config);
  const tx = declareTx(z3, config.nInputs, config.nOutputs);
  const started = Date.now();
  const sites: FunctionSite[] = [];
  const cutSites: CutSite[] = [];
  const definitions: Bool[] = [];
  const implications: Bool[] = [];
  const readers = new Map<number, Bool[]>();
  let maxOutputIndex = -1;
  let totalPaths = 0;

  for (const contract of config.contracts) {
    let code: ScriptOps | undefined;
    let inlineError: string | undefined;
    try {
      code = inlineFunctions(asmToScript(contract.artifact.bytecode));
    } catch (error) {
      inlineError = (error as Error).message;
    }
    for (let index = 0; index < config.nInputs; index += 1) {
      const selectors: Bool[] = [];
      for (const abiIndex of contract.abiIndices) {
        const site = buildSite(z3, tx, config, contract, code, inlineError, abiIndex, index);
        maxOutputIndex = Math.max(maxOutputIndex, site.maxOutputIndex);
        if (site.cut) cutSites.push(site.cut);
        definitions.push(...site.definitions);
        sites.push(site.site);
        totalPaths += site.site.paths;
        selectors.push(z3.Bool.const(site.site.selector));
        for (const [input, lit] of site.site.readLits) {
          const list = readers.get(input) ?? [];
          list.push(z3.And(tx.inputs[index].script.eq(contract.scriptId), lit));
          readers.set(input, list);
        }
      }
      // no modelled function of S can run at index i, so S is not there
      implications.push(z3.Implies(tx.inputs[index].script.eq(contract.scriptId), any(z3, selectors)));
    }
  }

  const warnings: string[] = [];
  // A violation needs an output slot no contract pins. With every slot up to the capacity read by some function, a
  // violation that needs one more output is outside the bound, which the result states rather than hides.
  if (config.nOutputs < maxOutputIndex + 2) {
    warnings.push(
      `a function reads output ${maxOutputIndex}: with ${config.nOutputs} outputs no output beyond the ones contracts ` +
        `read is free; transactions that need more outputs are outside the bound (try --outputs ${maxOutputIndex + 2})`,
    );
  }

  // an OP_RETURN output is provably unspendable, so it is never an input
  const noBurnInputs = tx.inputs.map((utxo) => z3.Not(utxo.script.eq(Script.BURN)));
  return {
    tx,
    base: [...consensusRules(z3, tx, config.categories), ...noBurnInputs],
    definitions,
    implications,
    sites,
    cutSites,
    warnings,
    stats: {
      interpretations: sites.length,
      totalPaths,
      deadSites: sites.filter((site) => site.paths === 0 && site.havoc === undefined).length,
      maxOutputIndex,
      interpretMs: Date.now() - started,
    },
    readsInput: (j) => any(z3, readers.get(j) ?? []),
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
  for (const category of config.categories) {
    if (!Number.isInteger(category) || category < 1 || category >= GENESIS_BASE) {
      throw new RangeError(`declared category id ${category} must be in 1..${GENESIS_BASE - 1}`);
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
  cut?: CutSite;
  maxOutputIndex: number;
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
  if (code === undefined) {
    havoc = inlineError ?? 'failed to inline contract functions';
    paths = [{ constraints: [], reads: config.trackReads ? tx.inputs.map((_utxo, k) => k) : [] }];
  } else {
    try {
      paths = interpretSite(z3, tx, config, contract, code, abiIndex, index, args, stats);
    } catch (error) {
      havoc = (error as Error).message;
      paths = [{ constraints: [], reads: config.trackReads ? tx.inputs.map((_utxo, k) => k) : [] }];
    }
  }
  const cut =
    stats.beyondCapacity === undefined
      ? undefined
      : { name, index, reads: stats.beyondCapacity.map((read) => `${read.side}${read.index}`).sort() };

  const pathLits = paths.map((path, k) => {
    if (!config.trackReads) return all(z3, path.constraints);
    const lit = z3.Bool.const(`${tx.prefix}path.s${contract.scriptId}.f${abiIndex}.in${index}.p${k}`);
    definitions.push(z3.Eq(lit, all(z3, path.constraints)));
    return lit;
  });
  const readLits = new Map<number, Bool>();
  if (config.trackReads) {
    for (let input = 0; input < tx.inputs.length; input += 1) {
      const reading = pathLits.filter((_lit, k) => paths[k].reads.includes(input));
      if (reading.length > 0) readLits.set(input, any(z3, reading));
    }
  }
  // the selector is defined as "this script is here and one of its paths holds", so it adds no freedom
  definitions.push(z3.Eq(z3.Bool.const(selector), z3.And(tx.inputs[index].script.eq(contract.scriptId), any(z3, pathLits))));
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
    cut,
    maxOutputIndex: stats.maxOutputIndex,
  };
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
): Path[] {
  const makeOptions = (attemptStats: InterpretStats): InterpretOptions => ({
    activeIndex: index,
    initialStack: initialStackFor(contract, abiIndex, args),
    stats: attemptStats,
    trackReads: config.trackReads === true,
    ...(contract.literals ? { literals: contract.literals } : {}),
    maxPaths: contract.maxPaths ?? config.maxPathsPerFunction ?? 4096,
  });
  // Run once per count the capacity allows (inputs: the active index needs at least index + 1): exact, as the counts
  // are exclusive and exhaustive. Tried in order, each only when the plainer run cannot resolve an index or loop bound.
  const inputCounts = Array.from({ length: config.nInputs - index }, (_unused, k) => index + k + 1);
  const outputCounts = Array.from({ length: config.nOutputs + 1 }, (_unused, k) => k);
  const strategies: ((attemptStats: InterpretStats) => Path[])[] = [
    (attemptStats) => interpret(z3, tx, code, makeOptions(attemptStats)),
  ];
  if (code.includes(Op.OP_TXINPUTCOUNT)) {
    strategies.push((attemptStats) =>
      inputCounts.flatMap((inputCount) => interpret(z3, tx, code, { ...makeOptions(attemptStats), inputCount })),
    );
  }
  if (code.includes(Op.OP_TXOUTPUTCOUNT)) {
    strategies.push((attemptStats) =>
      outputCounts.flatMap((outputCount) => interpret(z3, tx, code, { ...makeOptions(attemptStats), outputCount })),
    );
  }
  if (code.includes(Op.OP_TXINPUTCOUNT) && code.includes(Op.OP_TXOUTPUTCOUNT)) {
    strategies.push((attemptStats) =>
      inputCounts.flatMap((inputCount) =>
        outputCounts.flatMap((outputCount) =>
          interpret(z3, tx, code, { ...makeOptions(attemptStats), inputCount, outputCount }),
        ),
      ),
    );
  }
  let failure: unknown;
  for (const strategy of strategies) {
    const attemptStats: InterpretStats = { maxOutputIndex: -1 };
    try {
      const result = strategy(attemptStats);
      stats.maxOutputIndex = attemptStats.maxOutputIndex;
      if (attemptStats.outputReads !== undefined) stats.outputReads = attemptStats.outputReads;
      if (attemptStats.beyondCapacity !== undefined) stats.beyondCapacity = attemptStats.beyondCapacity;
      return result;
    } catch (error) {
      failure ??= error;
      if (!/cannot resolve index from (count|num)|symbolic index|loop fuel exhausted/.test((error as Error).message)) {
        throw error;
      }
    }
  }
  throw failure;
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
