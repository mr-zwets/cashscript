// Struct-aware economic & arithmetic invariant verifier (#27).
// Verifies quantitative DeFi invariants directly from compiled CashScript bytecode (zero trust in `cashc`) using
// symbolic integer arithmetic (exact BCH VM truncation-toward-zero division) and fixed-offset NFT commitment slices.
//
// Each invariant runs two native Z3 queries:
//   1. Positive control (`SAT` expected): confirms the target function + `require(...)` preconditions are reachable
//      (prevents silent vacuous proofs).
//   2. Invariant check (`UNSAT` expected): checks `functionRuns ∧ preconditions ∧ ¬assertion`.
//      - `UNSAT` (with REACHABLE positive control) => `PROVED`
//      - `SAT` => `COUNTEREXAMPLE` with concrete numeric values for inputs, outputs, struct fields, params, and args.

import { consensusRules } from '../engine/consensus.js';
import {
  Script,
  commitmentSliceAxioms,
  declareTx,
  getCommitmentSlice,
  getUnsignedCommitmentSlice,
  maxScriptNumMagnitude,
  type SymbolicTx,
} from '../engine/model.js';
import type { DeclaredSlice } from '../engine/script/capability.js';
import {
  ARG,
  argOfLength,
  interpret,
  MAX_SCRIPT_ELEMENT_SIZE,
  seedInt,
  seedOpaque,
  seedSelector,
  type InterpretOptions,
  type InterpretStats,
  type Path,
  type RecordedNum2BinSite,
  type SVal,
} from '../engine/script/interpreter.js';
import {
  Op,
  asmToScript,
  bytesToBigNum,
  inlineFunctions,
  smallIntPush,
  type Script as ScriptOps,
} from '../engine/script/script.js';
import { bigNumToBytes, constBytes } from '../engine/script/value.js';
import type { Artifact, SystemContract } from '../engine/script/wholeSystem.js';
import {
  all,
  any,
  combineSmtChunks,
  decideNative,
  FrameEmitter,
  getContext,
  supportsInteractiveZ3,
  toSmtChunk,
  writeQuery,
  Z3WorkerPool,
  type Bool,
  type Decision,
  type Num,
  type SmtChunk,
  type Z3,
} from '../engine/z3.js';
import {
  isUnsignedStructFieldType,
  readSystemCashFile,
  type EconBool,
  type EconExpr,
  type EconomicInvariant,
  type ParsedSystemCash,
  type ScriptTarget,
  type StructDecl,
} from '../layout/systemCash.js';
import { loadContracts, makeUniverse } from '../verify/system.js';
import { DEFAULT_TIMEOUT_SECONDS } from '../verify/verify.js';

export type EconomicLogic = 'QF_LIA' | 'QF_NIA';
export type PositiveControlStatus = 'REACHABLE' | 'VACUOUS' | 'UNKNOWN';
export type EconomicInvariantStatus = 'PROVED' | 'COUNTEREXAMPLE' | 'VACUOUS' | 'UNKNOWN';

export interface EconomicSlotAssignment {
  index: number;
  value: bigint;
  tokenAmount: bigint;
  script: string;
  commitmentLength: number;
  /** Decoded struct field values (`StructName.fieldName` -> integer value) and raw slices (`commit_off_len`). */
  fields: Record<string, bigint>;
}

export interface EconomicModelAssignment {
  activeInputIndex?: number;
  inputs: EconomicSlotAssignment[];
  outputs: EconomicSlotAssignment[];
  constructorParams: Record<string, bigint>;
  functionArgs: Record<string, bigint>;
}

export interface EconomicInvariantResult {
  name: string;
  contract: string;
  fn: string;
  status: EconomicInvariantStatus;
  positiveControl: {
    status: PositiveControlStatus;
    ms: number;
    witness?: EconomicModelAssignment;
    reason?: string;
  };
  logic: EconomicLogic;
  ms: number;
  paths: number;
  activeIndices: number[];
  counterexample?: EconomicModelAssignment;
  warnings: string[];
  reason?: string;
}

export interface EconomicVerificationReport {
  system: string;
  bound: { inputs: number; outputs: number };
  invariants: EconomicInvariantResult[];
  /** Optional `Fits v n` (`OP_NUM2BIN` / `toPaddedBytes`) width-safety report when `checkWidthBounds: true`. */
  widthChecks?: WidthCheckReport;
  ms: number;
}

export type WidthSiteStatus = 'PROVED' | 'REFUTED' | 'UNKNOWN';

export interface WidthCheckSiteResult {
  contract: string;
  fn: string;
  /** Opcode index (`ip`) of `OP_NUM2BIN` in the inlined contract script. */
  ip: number;
  /** Target byte width `n` (null if the width operand was non-constant/unmodelled). */
  width: number | null;
  /** All distinct concrete byte widths reaching this `ip`, when more than one width reaches the same opcode. */
  widths?: number[];
  /** Maximum signed magnitude `2^(8*n - 1) - 1` when `0 <= width <= MAX_SCRIPT_ELEMENT_SIZE`. */
  maxMagnitude?: bigint;
  status: WidthSiteStatus;
  logic: EconomicLogic;
  /** Number of symbolic execution occurrences reaching this `OP_NUM2BIN` site across all active input indices. */
  paths: number;
  /** Active input index where the overflow counterexample occurs, when `status === 'REFUTED'`. */
  activeInputIndex?: number;
  /** Concrete overflowing integer value of `val`, when `status === 'REFUTED'`. */
  overflowValue?: bigint;
  /** Full transaction/parameter/argument counterexample, when `status === 'REFUTED'`. */
  counterexample?: EconomicModelAssignment;
  reason?: string;
  ms: number;
}

export interface WidthCheckFunctionResult {
  contract: string;
  fn: string;
  status: WidthSiteStatus;
  sites: WidthCheckSiteResult[];
  warnings: string[];
  reason?: string;
  ms: number;
}

export interface WidthCheckReport {
  system: string;
  bound: { inputs: number; outputs: number };
  status: WidthSiteStatus;
  functions: WidthCheckFunctionResult[];
  ms: number;
}

export interface WidthBoundsTarget {
  contract: string;
  fn: string;
  /** Optional preconditions assumed to hold on every spend reaching `contract.fn`. */
  requires?: EconBool[];
}

export interface WidthBoundsInput {
  system?: string;
  contracts: EconomicContractInput[];
  structs?: Map<string, StructDecl> | StructDecl[];
  /** Optional list of `(contract, fn)` targets to check (defaults to all ABI functions of all contracts). */
  targets?: WidthBoundsTarget[];
}

export interface EconomicVerifyOptions {
  /** Maximum inputs in the bounded transaction model (auto-sized from invariant slots if omitted). */
  inputs?: number;
  /** Maximum outputs in the bounded transaction model (auto-sized from invariant slots if omitted). */
  outputs?: number;
  /** Per-query Z3 timeout in seconds (default: DEFAULT_TIMEOUT_SECONDS). */
  timeoutSeconds?: number;
  /** Path to native Z3 executable (defaults to `Z3_BIN` or `z3` on PATH). */
  z3?: string;
  /** Allow importing `.js` artifact modules when verifying `.system.cash` files. */
  allowJsArtifacts?: boolean;
  /** Directory to persist emitted `.smt2` queries for inspection. */
  smtDir?: string;
  /** Per-function path limit during symbolic interpretation. */
  maxPaths?: number;
  /** Also run `Fits v n` (`OP_NUM2BIN` / `toPaddedBytes`) width-overflow checks across system contracts. */
  checkWidthBounds?: boolean;
}

/** Programmatic contract entry for `verifyEconomicInvariants`. */
export interface EconomicContractInput {
  name: string;
  artifact: Artifact;
  /** Optional explicit seeds; unprovided `int` constructor parameters automatically receive symbolic integers. */
  seeds?: SVal[];
  /** Optional concrete integer constructor arguments (e.g. `{ pledge: 10000n }`). */
  intArguments?: Record<string, bigint | number>;
  /** Optional hard-coded literal substitutions. */
  literals?: Map<string, SVal>;
}

export interface EconomicVerifyInput {
  system?: string;
  contracts: EconomicContractInput[];
  structs?: Map<string, StructDecl> | StructDecl[];
  invariants: EconomicInvariant[];
}

/** Verify all `invariant` declarations in a `.system.cash` file against compiled contract bytecode. */
export async function verifyEconomicSystemCashFile(
  filePath: string,
  options: EconomicVerifyOptions = {},
): Promise<EconomicVerificationReport> {
  const parsed = readSystemCashFile(filePath);
  return verifyEconomicSystemCash(parsed, options);
}

/** Verify all `invariant` declarations in a parsed `.system.cash` system against compiled contract bytecode. */
export async function verifyEconomicSystemCash(
  parsed: ParsedSystemCash,
  options: EconomicVerifyOptions = {},
): Promise<EconomicVerificationReport> {
  const universe = makeUniverse(parsed.kinds);
  const loaded = await loadContracts(parsed.kinds, universe, { allowJsArtifacts: options.allowJsArtifacts });
  const contracts: EconomicContractInput[] = loaded.map((contract: SystemContract) => {
    const kind = parsed.kinds.contracts.get(contract.name);
    const intArguments: Record<string, bigint | number> = Object.create(null);
    if (kind) {
      for (const input of contract.artifact.constructorInputs) {
        if (input.type === 'int' && Object.hasOwn(kind.arguments, input.name)) {
          const val = kind.arguments[input.name];
          if (typeof val === 'number' || typeof val === 'string') intArguments[input.name] = BigInt(val);
        }
      }
    }
    return {
      name: contract.name,
      artifact: contract.artifact,
      seeds: contract.seeds,
      intArguments,
      ...(contract.literals ? { literals: contract.literals } : {}),
    };
  });

  const report = await verifyEconomicInvariants(
    {
      system: parsed.name,
      contracts,
      structs: parsed.structs,
      invariants: parsed.invariants,
    },
    options,
  );
  if (options.checkWidthBounds === true) {
    const targets: WidthBoundsTarget[] = contracts.flatMap((contract) => {
      const excluded = parsed.kinds.contracts.get(contract.name)?.excludeFunctions ?? {};
      return contract.artifact.abi
        .filter((fn) => !Object.hasOwn(excluded, fn.name))
        .map((fn) => ({ contract: contract.name, fn: fn.name }));
    });
    const widthChecks = await verifyWidthBounds(
      {
        system: parsed.name,
        contracts,
        structs: parsed.structs,
        targets,
      },
      options,
    );
    return { ...report, widthChecks };
  }
  return report;
}

/** Verify a list of struct-aware economic invariants directly against compiled contract artifacts. */
export async function verifyEconomicInvariants(
  input: EconomicVerifyInput,
  options: EconomicVerifyOptions = {},
): Promise<EconomicVerificationReport> {
  const started = Date.now();
  const structs = mergeArtifactAndDeclaredStructs(input.contracts, input.structs);
  const contractMap = new Map<string, EconomicContractInput>();
  const scriptIds = new Map<string, number>();
  const scriptNames = new Map<number, string>();
  input.contracts.forEach((contract, idx) => {
    const id = Script.FIRST_CONTRACT + idx;
    contractMap.set(contract.name, contract);
    scriptIds.set(contract.name, id);
    scriptNames.set(id, contract.name);
  });

  const maxSlots = maxReferencedSlots(input.invariants);
  const bound = {
    inputs: options.inputs ?? Math.max(6, maxSlots.in + 1),
    outputs: options.outputs ?? Math.max(10, maxSlots.out + 1),
  };

  const z3 = await getContext();
  const solverBaseOpts = {
    timeoutMs: (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
    ...(options.z3 === undefined ? {} : { bin: options.z3 }),
    ...(options.smtDir === undefined ? {} : { smtDir: options.smtDir }),
  };
  const maxPaths = options.maxPaths ?? 4096;
  const interactive = await supportsInteractiveZ3(solverBaseOpts);

  // Group invariants by `(contract, fn)` so bytecode interpretation, scoped slice axioms, persistent Z3 base frames,
  // and positive-control reachability are shared across all invariants targeting the same function.
  const invariantsByFn = new Map<string, EconomicInvariant[]>();
  for (const inv of input.invariants) {
    if (!contractMap.has(inv.contract)) {
      throw new Error(`invariant ${inv.name}: unknown contract "${inv.contract}"`);
    }
    if (inv.assertions.length === 0) {
      throw new Error(`invariant ${inv.name}: must contain at least one assertion`);
    }
    const key = `${inv.contract}.${inv.fn}`;
    const list = invariantsByFn.get(key) ?? [];
    list.push(inv);
    invariantsByFn.set(key, list);
  }

  const preparedByFn = new Map<string, PreparedEconomicFn>();
  try {
    for (const [fnKey, fnInvariants] of invariantsByFn) {
      const first = fnInvariants[0];
      const contract = contractMap.get(first.contract) as EconomicContractInput;
      const scriptId = scriptIds.get(first.contract) as number;
      preparedByFn.set(
        fnKey,
        prepareEconomicFn(
          z3,
          contract,
          first.fn,
          scriptId,
          scriptIds,
          structs,
          fnInvariants,
          bound,
          solverBaseOpts,
          maxPaths,
          interactive,
        ),
      );
    }

    const results: EconomicInvariantResult[] = [];
    for (const inv of input.invariants) {
      const prepared = preparedByFn.get(`${inv.contract}.${inv.fn}`) as PreparedEconomicFn;
      const result = await checkPreparedInvariant(z3, prepared, scriptNames, structs, inv, solverBaseOpts);
      results.push(result);
    }

    return {
      system: input.system ?? 'economic',
      bound,
      invariants: results,
      ms: Date.now() - started,
    };
  } finally {
    await Promise.all([...preparedByFn.values()].map((p) => p.close()));
  }
}

/**
 * Verify `Fits v n` width-safety for every `OP_NUM2BIN(val, n)` (`toPaddedBytes(val, n)`) site in the target contract
 * functions. For each site with concrete byte width `n` and pre-site path condition `pc`, queries Z3 (in `QF_LIA` or
 * `QF_NIA`) whether `pc ∧ (val < -(2^(8*n - 1) - 1) ∨ val > 2^(8*n - 1) - 1)` is satisfiable:
 *  - `UNSAT` => `PROVED` (cannot overflow `n` bytes on any reaching execution)
 *  - `SAT`   => `REFUTED` with concrete `overflowValue` and transaction/argument counterexample.
 */
export async function verifyWidthBounds(
  input: WidthBoundsInput,
  options: EconomicVerifyOptions = {},
): Promise<WidthCheckReport> {
  const started = Date.now();
  const structs = mergeArtifactAndDeclaredStructs(input.contracts, input.structs);
  const contractMap = new Map<string, EconomicContractInput>();
  const scriptIds = new Map<string, number>();
  const scriptNames = new Map<number, string>();
  input.contracts.forEach((contract, idx) => {
    const id = Script.FIRST_CONTRACT + idx;
    contractMap.set(contract.name, contract);
    scriptIds.set(contract.name, id);
    scriptNames.set(id, contract.name);
  });

  const targets: WidthBoundsTarget[] =
    input.targets !== undefined
      ? input.targets
      : input.contracts.flatMap((contract) => contract.artifact.abi.map((fn) => ({ contract: contract.name, fn: fn.name })));

  for (const target of targets) {
    const contract = contractMap.get(target.contract);
    if (!contract) throw new Error(`width check: unknown contract "${target.contract}"`);
    if (!contract.artifact.abi.some((f) => f.name === target.fn)) {
      throw new Error(`width check: contract ${target.contract} has no function "${target.fn}"`);
    }
  }

  const pseudoInvariants: EconomicInvariant[] = targets.map((t, idx) => ({
    name: `width_${idx}`,
    contract: t.contract,
    fn: t.fn,
    requires: t.requires ?? [],
    assertions: [],
  }));
  const maxSlots = maxReferencedSlots(pseudoInvariants);
  const bound = {
    inputs: options.inputs ?? Math.max(4, maxSlots.in + 1),
    outputs: options.outputs ?? Math.max(6, maxSlots.out + 1),
  };

  const z3 = await getContext();
  const solverBaseOpts = {
    timeoutMs: (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
    ...(options.z3 === undefined ? {} : { bin: options.z3 }),
    ...(options.smtDir === undefined ? {} : { smtDir: options.smtDir }),
  };
  const maxPaths = options.maxPaths ?? 4096;
  const interactive = await supportsInteractiveZ3(solverBaseOpts);

  const functions: WidthCheckFunctionResult[] = [];
  for (const target of targets) {
    const contract = contractMap.get(target.contract) as EconomicContractInput;
    const scriptId = scriptIds.get(target.contract) as number;
    const fnRes = await checkWidthBoundsForFunction(
      z3,
      contract,
      target,
      scriptId,
      scriptIds,
      scriptNames,
      structs,
      bound,
      solverBaseOpts,
      maxPaths,
      interactive,
    );
    functions.push(fnRes);
  }

  const status: WidthSiteStatus = functions.some((f) => f.status === 'REFUTED')
    ? 'REFUTED'
    : functions.some((f) => f.status === 'UNKNOWN')
      ? 'UNKNOWN'
      : 'PROVED';

  return {
    system: input.system ?? 'width-bounds',
    bound,
    status,
    functions,
    ms: Date.now() - started,
  };
}

export const checkWidthBounds = verifyWidthBounds;
export const verifyWidthSafety = verifyWidthBounds;

async function checkWidthBoundsForFunction(
  z3: Z3,
  contract: EconomicContractInput,
  target: WidthBoundsTarget,
  scriptId: number,
  scriptIds: Map<string, number>,
  scriptNames: Map<number, string>,
  structs: Map<string, StructDecl>,
  bound: { inputs: number; outputs: number },
  solverBaseOpts: { timeoutMs: number; bin?: string; smtDir?: string },
  maxPaths: number,
  interactive: boolean,
): Promise<WidthCheckFunctionResult> {
  const started = Date.now();
  const abiIndex = contract.artifact.abi.findIndex((f) => f.name === target.fn);
  const fnAbi = contract.artifact.abi[abiIndex];
  const tx = declareTx(z3, bound.inputs, bound.outputs);

  const requires = target.requires ?? [];
  const { slices: referencedSlices, slots: referencedSlots } = collectReferencedSlicesAndSlots(
    [{ name: 'width', contract: target.contract, fn: target.fn, requires, assertions: [] }],
    structs,
  );

  const constructorParams = new Map<string, { expr: Num; symbol: string }>();
  const seeds: SVal[] = contract.artifact.constructorInputs.map((param, idx) => {
    const providedSeed = contract.seeds?.[idx];
    if (param.type === 'int') {
      const concrete = contract.intArguments?.[param.name];
      const symbol = `${tx.prefix}param.${contract.name}.${param.name}`;
      const expr = z3.Int.const(symbol);
      constructorParams.set(param.name, { expr, symbol });
      if (concrete !== undefined) return constBytes(bigNumToBytes(BigInt(concrete)));
      if (providedSeed && providedSeed.k === 'bytes') return providedSeed;
      return seedInt(expr);
    }
    return providedSeed ?? seedOpaque;
  });

  const paramPinConstraints: Bool[] = [];
  contract.artifact.constructorInputs.forEach((param, idx) => {
    if (param.type !== 'int') return;
    const entry = constructorParams.get(param.name);
    if (!entry) return;
    const concrete = contract.intArguments?.[param.name];
    if (concrete !== undefined) {
      paramPinConstraints.push(entry.expr.eq(z3.Int.val(BigInt(concrete))));
      return;
    }
    const providedSeed = contract.seeds?.[idx];
    if (providedSeed && providedSeed.k === 'bytes') {
      paramPinConstraints.push(entry.expr.eq(z3.Int.val(bytesToBigNum(providedSeed.v))));
    }
  });

  const functionArgs = new Map<string, { expr: Num; symbol: string }>();
  const argSlots = fnAbi.inputs.map((_input, k) => {
    const paramName = fnAbi.inputs[fnAbi.inputs.length - 1 - k].name;
    const len = z3.Int.const(`${tx.prefix}arglen.${contract.name}.${target.fn}.${paramName}`);
    const symbol = `${tx.prefix}argval.${contract.name}.${target.fn}.${paramName}`;
    const val = z3.Int.const(symbol);
    functionArgs.set(paramName, { expr: val, symbol });
    return { len, val };
  });

  const reqEnv: EncodeEnv = {
    z3,
    tx,
    structs,
    scriptIds,
    constructorParams,
    functionArgs,
    sideConstraints: [],
    nonlinear: false,
    divPrefix: `${tx.prefix}width_req`,
    divCounter: 0,
  };
  const requireFormulas = requires.map((r) => encodeEconBool(reqEnv, r));

  let code: ScriptOps;
  try {
    code = inlineFunctions(asmToScript(contract.artifact.bytecode));
  } catch (error) {
    return {
      contract: contract.name,
      fn: target.fn,
      status: 'UNKNOWN',
      sites: [],
      warnings: [],
      reason: `failed to inline contract bytecode: ${(error as Error).message}`,
      ms: Date.now() - started,
    };
  }
  if (!functionMayContainNum2Bin(code, abiIndex, contract.artifact.abi.length, contract.artifact.constructorInputs.length)) {
    return {
      contract: contract.name,
      fn: target.fn,
      status: 'PROVED',
      sites: [],
      warnings: [],
      ms: Date.now() - started,
    };
  }
  const initialStack: SVal[] = [
    ...fnAbi.inputs.map((_input, k) => (argSlots[k] ? argOfLength(argSlots[k].len, argSlots[k].val) : ARG)),
    ...(contract.artifact.abi.length > 1 ? [seedSelector(abiIndex)] : []),
    ...seeds.slice().reverse(),
  ];

  const warnings: string[] = [];
  const interpretErrors: string[] = [];
  const bytecodeExtractedSlices = new Set<string>();
  const allRecordedSites: RecordedNum2BinSite[] = [];
  const siteFormulas: Bool[] = [];
  let totalPaths = 0;
  let bytecodeNonlinear = false;

  for (let activeIndex = 0; activeIndex < bound.inputs; activeIndex += 1) {
    const stats: InterpretStats = { maxOutputIndex: -1 };
    let paths: Path[];
    try {
      paths = interpretEconomicSite(
        z3,
        tx,
        code,
        activeIndex,
        initialStack,
        referencedSlices,
        contract.literals,
        bound,
        maxPaths,
        stats,
        true,
      );
    } catch (error) {
      interpretErrors.push(`site in${activeIndex}: ${(error as Error).message}`);
      continue;
    }
    if (stats.nonlinear) bytecodeNonlinear = true;
    if (stats.extractedSlices) {
      for (const sliceKey of stats.extractedSlices) bytecodeExtractedSlices.add(sliceKey);
    }
    if (stats.beyondCapacity && stats.beyondCapacity.length > 0) {
      const cuts = stats.beyondCapacity.map((c) => `${c.side}${c.index}`).join(', ');
      warnings.push(`site in${activeIndex} cut paths reading beyond bound: ${cuts}`);
    }
    if (stats.num2binSites) {
      allRecordedSites.push(...stats.num2binSites);
    }
    if (paths.length > 0) {
      totalPaths += paths.length;
      const pathDisj = any(
        z3,
        paths.map((p) => all(z3, p.constraints)),
      );
      siteFormulas.push(z3.And(tx.inputs[activeIndex].present, tx.inputs[activeIndex].script.eq(scriptId), pathDisj));
    }
  }

  if (interpretErrors.length > 0) {
    return {
      contract: contract.name,
      fn: target.fn,
      status: 'UNKNOWN',
      sites: [],
      warnings,
      reason: `symbolic interpretation failed: ${interpretErrors.join('; ')}`,
      ms: Date.now() - started,
    };
  }

  const sitesByIp = new Map<number, RecordedNum2BinSite[]>();
  for (const site of allRecordedSites) {
    const list = sitesByIp.get(site.ip) ?? [];
    list.push(site);
    sitesByIp.set(site.ip, list);
  }
  const sortedIps = [...sitesByIp.keys()].sort((a, b) => a - b);

  const logic: EconomicLogic = bytecodeNonlinear || reqEnv.nonlinear ? 'QF_NIA' : 'QF_LIA';

  const scopedSliceAxioms = commitmentSliceAxioms(z3, tx, {
    maxNumericSliceBytes: 8,
    filter: (slice) =>
      referencedSlots.has(`${slice.side}${slice.index}`) ||
      bytecodeExtractedSlices.has(
        `${slice.side}${slice.index}.${slice.unsigned ? 'ucommit' : 'commit'}_${slice.offset}_${slice.len}`,
      ),
  });
  const noBurnInputs = tx.inputs.map((u) => z3.Not(u.script.eq(Script.BURN)));
  const argLenNonNeg = argSlots.map((a) => a.len.ge(0));
  const baseTerms: Bool[] = [
    ...consensusRules(z3, tx, []),
    ...noBurnInputs,
    tx.locktime.ge(0),
    ...argLenNonNeg,
    ...paramPinConstraints,
    ...scopedSliceAxioms,
    ...reqEnv.sideConstraints,
    ...requireFormulas,
  ];
  const baseChunk = toSmtChunk(z3, baseTerms, logic);
  const baseDeclared = new Set<string>(baseChunk.decls.keys());
  const baseScript = combineSmtChunks([baseChunk]);

  const pool = interactive
    ? new Z3WorkerPool({
        ...(solverBaseOpts.bin === undefined ? {} : { bin: solverBaseOpts.bin }),
        concurrency: 1,
        logic,
        baseScript,
        initTimeoutMs: Math.max(60_000, solverBaseOpts.timeoutMs),
        idleTimeoutMs: 2_000,
      })
    : null;

  const decideWidthDelta = async (deltaTerms: Bool[], label: string, wantModel: boolean): Promise<Decision> => {
    const deltaChunk = toSmtChunk(z3, deltaTerms, logic);
    if (pool === null) {
      const text = combineSmtChunks([baseChunk, deltaChunk]);
      return decideNative(text, label, { ...solverBaseOpts, logic });
    }
    const decision = await pool.withSession(async (session) => {
      const emitter = new FrameEmitter(session, baseDeclared);
      emitter.emitChunk(deltaChunk);
      return session.checkSat(solverBaseOpts.timeoutMs, wantModel);
    });
    if (solverBaseOpts.smtDir !== undefined) {
      const fullText = `(set-logic ${logic})\n${combineSmtChunks([baseChunk, deltaChunk])}\n(check-sat)\n(get-model)\n`;
      writeQuery(fullText, label, solverBaseOpts.smtDir);
    }
    return decision;
  };

  const siteResults: WidthCheckSiteResult[] = [];
  let fnReason: string | undefined;
  try {
    for (const ip of sortedIps) {
      const siteStarted = Date.now();
      const occurrences = sitesByIp.get(ip) as RecordedNum2BinSite[];
      const unknownWidth = occurrences.find((o) => o.width === null);
      if (unknownWidth !== undefined) {
        siteResults.push({
          contract: contract.name,
          fn: target.fn,
          ip,
          width: null,
          status: 'UNKNOWN',
          logic,
          paths: occurrences.length,
          reason: 'non-constant byte width at OP_NUM2BIN',
          ms: Date.now() - siteStarted,
        });
        continue;
      }
      const distinctWidths = [...new Set(occurrences.map((o) => o.width as number))].sort((a, b) => a - b);
      const widthsProp = distinctWidths.length > 1 ? { widths: distinctWidths } : {};
      const validMag = (w: number): { maxMagnitude: bigint } | Record<string, never> =>
        w >= 0 && w <= MAX_SCRIPT_ELEMENT_SIZE ? { maxMagnitude: maxScriptNumMagnitude(w) } : {};

      const unknownVal = occurrences.find((o) => o.val === null);
      if (unknownVal !== undefined) {
        const w = unknownVal.width as number;
        siteResults.push({
          contract: contract.name,
          fn: target.fn,
          ip,
          width: w,
          ...widthsProp,
          ...validMag(w),
          status: 'UNKNOWN',
          logic,
          paths: occurrences.length,
          reason: 'symbolic value at OP_NUM2BIN is opaque/unmodelled',
          ms: Date.now() - siteStarted,
        });
        continue;
      }

      const overflowValSymbol = `${tx.prefix}n2b_ip${ip}_val`;
      const overflowValExpr = z3.Int.const(overflowValSymbol);
      const hitActiveSymbol = `${tx.prefix}n2b_ip${ip}_active`;
      const hitActiveExpr = z3.Int.const(hitActiveSymbol);
      const hitWidthSymbol = `${tx.prefix}n2b_ip${ip}_width`;
      const hitWidthExpr = z3.Int.const(hitWidthSymbol);

      const occDisjuncts = occurrences.map((occ) => {
        const w = occ.width as number;
        const val = occ.val as Num;
        const slot = tx.inputs[occ.activeIndex];
        let overflowCond: Bool;
        if (w < 0 || w > MAX_SCRIPT_ELEMENT_SIZE) {
          overflowCond = z3.Bool.val(true);
        } else if (w === 0) {
          overflowCond = val.neq(0);
        } else {
          const maxMag = maxScriptNumMagnitude(w);
          overflowCond = z3.Or(val.lt(z3.Int.val(-maxMag)), val.gt(z3.Int.val(maxMag)));
        }
        return all(z3, [
          slot.present,
          slot.script.eq(scriptId),
          ...occ.pathConstraints,
          overflowValExpr.eq(val),
          hitActiveExpr.eq(occ.activeIndex),
          hitWidthExpr.eq(w),
          overflowCond,
        ]);
      });

      const decision = await decideWidthDelta([any(z3, occDisjuncts)], `width-${contract.name}-${target.fn}-ip${ip}`, true);

      const defaultWidth = distinctWidths[0];
      if (decision.verdict === 'unsat') {
        siteResults.push({
          contract: contract.name,
          fn: target.fn,
          ip,
          width: defaultWidth,
          ...widthsProp,
          ...validMag(defaultWidth),
          status: 'PROVED',
          logic,
          paths: occurrences.length,
          ms: Date.now() - siteStarted,
        });
      } else if (decision.verdict === 'sat') {
        const hitWidth = Number(parseBigInt(decision.model, hitWidthSymbol));
        const hitActive = Number(parseBigInt(decision.model, hitActiveSymbol));
        const overflowValue = parseBigInt(decision.model, overflowValSymbol);
        const assignment = decodeAssignment(tx, structs, scriptNames, constructorParams, functionArgs, [], decision.model);
        assignment.activeInputIndex = hitActive;
        const reason =
          hitWidth < 0
            ? `negative byte width ${hitWidth} at OP_NUM2BIN`
            : hitWidth > MAX_SCRIPT_ELEMENT_SIZE
              ? `byte width ${hitWidth} exceeds MAX_SCRIPT_ELEMENT_SIZE (${MAX_SCRIPT_ELEMENT_SIZE}) at OP_NUM2BIN`
              : hitWidth === 0
                ? `value ${overflowValue} overflows 0-byte script number (only 0 fits in 0 bytes)`
                : `value ${overflowValue} overflows ${hitWidth}-byte signed script number (max magnitude ±${maxScriptNumMagnitude(hitWidth)})`;
        siteResults.push({
          contract: contract.name,
          fn: target.fn,
          ip,
          width: hitWidth,
          ...widthsProp,
          ...validMag(hitWidth),
          status: 'REFUTED',
          logic,
          paths: occurrences.length,
          activeInputIndex: hitActive,
          overflowValue,
          counterexample: assignment,
          reason,
          ms: Date.now() - siteStarted,
        });
      } else {
        siteResults.push({
          contract: contract.name,
          fn: target.fn,
          ip,
          width: defaultWidth,
          ...widthsProp,
          ...validMag(defaultWidth),
          status: 'UNKNOWN',
          logic,
          paths: occurrences.length,
          reason: decision.reason,
          ms: Date.now() - siteStarted,
        });
      }
    }

    // Positive-control reachability guard: never report PROVED if the function has no reachable accepting spend
    // under the bound and preconditions (prevents silent vacuous proofs on undersized bounds or contradictory requires).
    const anyRefuted = siteResults.some((s) => s.status === 'REFUTED');
    const anyUnknown = siteResults.some((s) => s.status === 'UNKNOWN');
    if (!anyRefuted && !anyUnknown) {
      if (totalPaths === 0 || siteFormulas.length === 0) {
        fnReason = 'function has no reachable accepting paths within the transaction bound (vacuous)';
      } else {
        const posDecision = await decideWidthDelta(
          [any(z3, siteFormulas)],
          `width-pos-${contract.name}-${target.fn}`,
          false,
        );
        if (posDecision.verdict === 'unsat') {
          fnReason = 'function + requires preconditions are unsatisfiable within the bound (vacuous)';
        } else if (posDecision.verdict === 'unknown') {
          fnReason = `positive control reachability check returned unknown: ${posDecision.reason}`;
        }
      }
      if (fnReason !== undefined) {
        for (let i = 0; i < siteResults.length; i += 1) {
          if (siteResults[i].status === 'PROVED') {
            siteResults[i] = { ...siteResults[i], status: 'UNKNOWN', reason: fnReason };
          }
        }
      }
    }
  } finally {
    if (pool !== null) await pool.close();
  }

  const status: WidthSiteStatus = siteResults.some((s) => s.status === 'REFUTED')
    ? 'REFUTED'
    : fnReason !== undefined || siteResults.some((s) => s.status === 'UNKNOWN')
      ? 'UNKNOWN'
      : 'PROVED';

  return {
    contract: contract.name,
    fn: target.fn,
    status,
    sites: siteResults,
    warnings,
    ...(fnReason === undefined ? {} : { reason: fnReason }),
    ms: Date.now() - started,
  };
}

function readSmallInt(op: ScriptOps[number] | undefined): number | null {
  if (op === undefined) return null;
  if (op instanceof Uint8Array) {
    const n = bytesToBigNum(op);
    return n >= 0n && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
  }
  if (op === Op.OP_0) return 0;
  return smallIntPush(op) ?? null;
}

function findMatchingBranch(
  code: ScriptOps,
  ifIp: number,
  endLimit: number,
): { elseIp: number | null; endIp: number } | null {
  let depth = 0;
  let elseIp: number | null = null;
  for (let i = ifIp + 1; i < endLimit; i += 1) {
    const op = code[i];
    if (op === Op.OP_IF || op === Op.OP_NOTIF) {
      depth += 1;
    } else if (op === Op.OP_ELSE && depth === 0) {
      if (elseIp !== null) return null;
      elseIp = i;
    } else if (op === Op.OP_ENDIF) {
      if (depth === 0) return { elseIp, endIp: i };
      depth -= 1;
    }
  }
  return null;
}

/**
 * Sound conservative check whether the inlined bytecode reachable by ABI function `abiIndex` may execute `OP_NUM2BIN`.
 * Returns `false` only when `Op.OP_NUM2BIN` is syntactically absent from the entire script or absent from both the
 * matched top-level selector branch of `abiIndex` and any trailing epilogue.
 */
function functionMayContainNum2Bin(code: ScriptOps, abiIndex: number, abiCount: number, ctorCount: number): boolean {
  if (!code.includes(Op.OP_NUM2BIN)) return false;
  if (abiCount <= 1) return true;

  let pos = 0;
  let limit = code.length;

  for (let k = 0; k < abiCount - 1; k += 1) {
    let p = pos;
    if (ctorCount === 0) {
      if (code[p] !== Op.OP_DUP) return true;
      p += 1;
    } else if (ctorCount === 1 && code[p] === Op.OP_OVER) {
      p += 1;
    } else if (readSmallInt(code[p]) === ctorCount && code[p + 1] === Op.OP_PICK) {
      p += 2;
    } else {
      return true;
    }
    if (readSmallInt(code[p]) !== k || code[p + 1] !== Op.OP_NUMEQUAL || code[p + 2] !== Op.OP_IF) return true;
    const ifIp = p + 2;
    const branch = findMatchingBranch(code, ifIp, limit);
    if (!branch || branch.elseIp === null) return true;
    // Any OP_NUM2BIN in the epilogue after this OP_ENDIF (within `limit`) is reachable by every arm nested inside.
    if (code.slice(branch.endIp + 1, limit).includes(Op.OP_NUM2BIN)) return true;

    if (k === abiIndex) {
      return code.slice(ifIp + 1, branch.elseIp).includes(Op.OP_NUM2BIN);
    }
    pos = branch.elseIp + 1;
    limit = branch.endIp;
  }

  return code.slice(pos, limit).includes(Op.OP_NUM2BIN);
}

function mergeArtifactAndDeclaredStructs(
  contracts: EconomicContractInput[],
  declared?: Map<string, StructDecl> | StructDecl[],
): Map<string, StructDecl> {
  const merged = new Map<string, StructDecl>();
  for (const contract of contracts) {
    for (const artStruct of contract.artifact.structs ?? []) {
      const fields = artStruct.fields
        .filter((f): f is typeof f & { size: number } => f.size !== undefined)
        .map((f) => ({
          name: f.name,
          type: f.type,
          offset: f.offset,
          len: f.size,
          ...(isUnsignedStructFieldType(f.type) ? { unsigned: true } : {}),
        }));
      merged.set(artStruct.name, {
        name: artStruct.name,
        fields,
        totalLength: artStruct.fixedSize,
      });
    }
  }
  // Explicit `.system.cash` / programmatic struct declarations override or supplement artifact metadata.
  for (const [name, decl] of normalizeStructs(declared)) {
    merged.set(name, decl);
  }
  return merged;
}

function normalizeStructs(structs?: Map<string, StructDecl> | StructDecl[]): Map<string, StructDecl> {
  if (!structs) return new Map();
  if (structs instanceof Map) return structs;
  return new Map(structs.map((s) => [s.name, s]));
}

function collectReferencedSlicesAndSlots(
  invariants: EconomicInvariant[],
  structs: Map<string, StructDecl>,
): { slices: DeclaredSlice[]; slots: Set<string> } {
  const seenSlices = new Map<string, DeclaredSlice>();
  const slots = new Set<string>();
  const visitExpr = (e: EconExpr): void => {
    if (e.kind === 'slotField') {
      slots.add(`${e.side}${e.index}`);
    } else if (e.kind === 'slotStructField') {
      slots.add(`${e.side}${e.index}`);
      const decl = structs.get(e.struct);
      const field = decl?.fields.find((f) => f.name === e.field);
      if (field) {
        const u = field.unsigned === true;
        seenSlices.set(`${field.offset}_${field.len}_${u ? 'u' : 's'}`, {
          offset: field.offset,
          len: field.len,
          ...(u ? { unsigned: true } : {}),
        });
      }
    } else if (e.kind === 'unary') {
      visitExpr(e.operand);
    } else if (e.kind === 'binary') {
      visitExpr(e.left);
      visitExpr(e.right);
    } else if (e.kind === 'call') {
      visitExpr(e.args[0]);
      visitExpr(e.args[1]);
    }
  };
  const visitBool = (b: EconBool): void => {
    if (b.kind === 'slotPresent') {
      slots.add(`${b.side}${b.index}`);
    } else if (b.kind === 'scriptCmp') {
      slots.add(`${b.side}${b.index}`);
      if (b.target.kind === 'slot') slots.add(`${b.target.side}${b.target.index}`);
    } else if (b.kind === 'cmp') {
      visitExpr(b.left);
      visitExpr(b.right);
    } else if (b.kind === 'not') {
      visitBool(b.operand);
    } else if (b.kind === 'logic') {
      visitBool(b.left);
      visitBool(b.right);
    }
  };
  for (const inv of invariants) {
    for (const r of inv.requires) visitBool(r);
    for (const a of inv.assertions) visitBool(a);
  }
  return { slices: [...seenSlices.values()], slots };
}

interface EncodedInvariant {
  canonicalRequires: string;
  requireFormulas: Bool[];
  reqSideConstraints: Bool[];
  assertFormulas: Bool[];
  assertSideConstraints: Bool[];
  posLogic: EconomicLogic;
  invLogic: EconomicLogic;
}

interface PreparedEconomicFn {
  tx: SymbolicTx;
  constructorParams: Map<string, { expr: Num; symbol: string }>;
  functionArgs: Map<string, { expr: Num; symbol: string }>;
  siteSelectors: Array<{ index: number; symbol: string; expr: Bool }>;
  activeIndices: number[];
  totalPaths: number;
  warnings: string[];
  encoded: Map<EconomicInvariant, EncodedInvariant>;
  baseChunk: SmtChunk;
  baseDeclared: Set<string>;
  posCache: Map<string, EconomicInvariantResult['positiveControl']>;
  decideDelta: (logic: EconomicLogic, deltaTerms: Bool[], label: string, wantModel: boolean) => Promise<Decision>;
  close: () => Promise<void>;
  prepareError?: string;
}

function prepareEconomicFn(
  z3: Z3,
  contract: EconomicContractInput,
  fnName: string,
  scriptId: number,
  scriptIds: Map<string, number>,
  structs: Map<string, StructDecl>,
  fnInvariants: EconomicInvariant[],
  bound: { inputs: number; outputs: number },
  solverBaseOpts: { timeoutMs: number; bin?: string; smtDir?: string },
  maxPaths: number,
  interactive: boolean,
): PreparedEconomicFn {
  const abiIndex = contract.artifact.abi.findIndex((f) => f.name === fnName);
  if (abiIndex === -1) {
    throw new Error(`invariant ${fnInvariants[0].name}: contract ${contract.name} has no function "${fnName}"`);
  }
  const fnAbi = contract.artifact.abi[abiIndex];
  const tx = declareTx(z3, bound.inputs, bound.outputs);
  const { slices: referencedSlices, slots: referencedSlots } = collectReferencedSlicesAndSlots(fnInvariants, structs);

  // Build constructor seeds: every unpinned `int` constructor input gets a named symbolic Z3 integer constant.
  const constructorParams = new Map<string, { expr: Num; symbol: string }>();
  const seeds: SVal[] = contract.artifact.constructorInputs.map((param, idx) => {
    const providedSeed = contract.seeds?.[idx];
    if (param.type === 'int') {
      const concrete = contract.intArguments?.[param.name];
      const symbol = `${tx.prefix}param.${contract.name}.${param.name}`;
      const expr = z3.Int.const(symbol);
      constructorParams.set(param.name, { expr, symbol });
      if (concrete !== undefined) {
        return constBytes(bigNumToBytes(BigInt(concrete)));
      }
      if (providedSeed && providedSeed.k === 'bytes') {
        return providedSeed;
      }
      return seedInt(expr);
    }
    return providedSeed ?? seedOpaque;
  });

  // Pin concrete int constructor params to their symbolic mirror so invariants & model output both see them cleanly.
  const paramPinConstraints: Bool[] = [];
  contract.artifact.constructorInputs.forEach((param, idx) => {
    if (param.type !== 'int') return;
    const entry = constructorParams.get(param.name);
    if (!entry) return;
    const concrete = contract.intArguments?.[param.name];
    if (concrete !== undefined) {
      paramPinConstraints.push(entry.expr.eq(z3.Int.val(BigInt(concrete))));
      return;
    }
    const providedSeed = contract.seeds?.[idx];
    if (providedSeed && providedSeed.k === 'bytes') {
      paramPinConstraints.push(entry.expr.eq(z3.Int.val(bytesToBigNum(providedSeed.v))));
    }
  });

  // Function arguments: bottom-first stack order matching `wholeSystem.ts`, shared across the site disjunction.
  const functionArgs = new Map<string, { expr: Num; symbol: string }>();
  const argSlots = fnAbi.inputs.map((_input, k) => {
    const paramName = fnAbi.inputs[fnAbi.inputs.length - 1 - k].name;
    const len = z3.Int.const(`${tx.prefix}arglen.${contract.name}.${fnName}.${paramName}`);
    const symbol = `${tx.prefix}argval.${contract.name}.${fnName}.${paramName}`;
    const val = z3.Int.const(symbol);
    functionArgs.set(paramName, { expr: val, symbol });
    return { len, val };
  });

  let code: ScriptOps;
  let prepareError: string | undefined;
  try {
    code = inlineFunctions(asmToScript(contract.artifact.bytecode));
  } catch (error) {
    code = [];
    prepareError = `failed to inline contract bytecode: ${(error as Error).message}`;
  }
  const initialStack: SVal[] = [
    ...fnAbi.inputs.map((_input, k) => (argSlots[k] ? argOfLength(argSlots[k].len, argSlots[k].val) : ARG)),
    ...(contract.artifact.abi.length > 1 ? [seedSelector(abiIndex)] : []),
    ...seeds.slice().reverse(),
  ];

  // Interpret Contract.fn ONCE across all active input indices 0..bound.inputs-1 with scoped `declaredSlices`.
  const warnings: string[] = [];
  const siteFormulas: Bool[] = [];
  const siteSelectors: Array<{ index: number; symbol: string; expr: Bool }> = [];
  const activeIndices: number[] = [];
  const bytecodeExtractedSlices = new Set<string>();
  let totalPaths = 0;
  let bytecodeNonlinear = false;

  if (prepareError === undefined) {
    for (let activeIndex = 0; activeIndex < bound.inputs; activeIndex += 1) {
      const stats: InterpretStats = { maxOutputIndex: -1 };
      let paths: Path[];
      try {
        paths = interpretEconomicSite(
          z3,
          tx,
          code,
          activeIndex,
          initialStack,
          referencedSlices,
          contract.literals,
          bound,
          maxPaths,
          stats,
        );
      } catch (error) {
        prepareError = `failed to interpret ${contract.name}.${fnName} at site in${activeIndex}: ${(error as Error).message}`;
        break;
      }
      if (stats.nonlinear) bytecodeNonlinear = true;
      if (stats.extractedSlices) {
        for (const sliceKey of stats.extractedSlices) bytecodeExtractedSlices.add(sliceKey);
      }
      if (stats.beyondCapacity && stats.beyondCapacity.length > 0) {
        const cuts = stats.beyondCapacity.map((c) => `${c.side}${c.index}`).join(', ');
        warnings.push(`site in${activeIndex} cut paths reading beyond bound: ${cuts}`);
      }
      if (paths.length === 0) continue;
      activeIndices.push(activeIndex);
      totalPaths += paths.length;
      const selSymbol = `${tx.prefix}active.in${activeIndex}`;
      const selExpr = z3.Bool.const(selSymbol);
      siteSelectors.push({ index: activeIndex, symbol: selSymbol, expr: selExpr });
      const pathDisj = any(
        z3,
        paths.map((p) => all(z3, p.constraints)),
      );
      siteFormulas.push(
        z3.Eq(selExpr, z3.And(tx.inputs[activeIndex].present, tx.inputs[activeIndex].script.eq(scriptId), pathDisj)),
      );
    }
  }

  // Pre-encode every invariant's `require(...)` and `assert(...)` separately so linear positive controls stay QF_LIA
  // when bytecode and preconditions are linear, and every referenced slice is registered on `tx.slices` before axioms.
  const encoded = new Map<EconomicInvariant, EncodedInvariant>();
  fnInvariants.forEach((inv, invIdx) => {
    const reqEnv: EncodeEnv = {
      z3,
      tx,
      structs,
      scriptIds,
      constructorParams,
      functionArgs,
      sideConstraints: [],
      nonlinear: false,
      divPrefix: `${tx.prefix}inv${invIdx}_req`,
      divCounter: 0,
    };
    const requireFormulas = inv.requires.map((r) => encodeEconBool(reqEnv, r));
    const assertEnv: EncodeEnv = {
      z3,
      tx,
      structs,
      scriptIds,
      constructorParams,
      functionArgs,
      sideConstraints: [],
      nonlinear: false,
      divPrefix: `${tx.prefix}inv${invIdx}_assert`,
      divCounter: 0,
    };
    const assertFormulas = inv.assertions.map((a) => encodeEconBool(assertEnv, a));
    const posLogic: EconomicLogic = bytecodeNonlinear || reqEnv.nonlinear ? 'QF_NIA' : 'QF_LIA';
    const invLogic: EconomicLogic = bytecodeNonlinear || reqEnv.nonlinear || assertEnv.nonlinear ? 'QF_NIA' : 'QF_LIA';
    encoded.set(inv, {
      canonicalRequires: JSON.stringify(inv.requires, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v)),
      requireFormulas,
      reqSideConstraints: reqEnv.sideConstraints,
      assertFormulas,
      assertSideConstraints: assertEnv.sideConstraints,
      posLogic,
      invLogic,
    });
  });

  if (prepareError !== undefined) {
    return {
      tx,
      constructorParams,
      functionArgs,
      siteSelectors,
      activeIndices,
      totalPaths,
      warnings,
      encoded,
      baseChunk: { decls: new Map(), asserts: '', bytes: 0 },
      baseDeclared: new Set(),
      posCache: new Map(),
      decideDelta: async (): Promise<Decision> => ({ verdict: 'unknown', reason: prepareError, ms: 0 }),
      close: async (): Promise<void> => {},
      prepareError,
    };
  }

  // Scope commitment slice axioms strictly to slots referenced by the invariants OR slices directly extracted by
  // contract bytecode (omitting unconstrained copy-propagated slices on irrelevant slots and >8-byte raw blobs).
  const scopedSliceAxioms = commitmentSliceAxioms(z3, tx, {
    maxNumericSliceBytes: 8,
    filter: (slice) =>
      referencedSlots.has(`${slice.side}${slice.index}`) ||
      bytecodeExtractedSlices.has(
        `${slice.side}${slice.index}.${slice.unsigned ? 'ucommit' : 'commit'}_${slice.offset}_${slice.len}`,
      ),
  });

  const noBurnInputs = tx.inputs.map((u) => z3.Not(u.script.eq(Script.BURN)));
  const argLenNonNeg = argSlots.map((a) => a.len.ge(0));
  const fnRuns =
    siteSelectors.length === 0
      ? z3.Bool.val(false)
      : any(
          z3,
          siteSelectors.map((s) => s.expr),
        );

  const fnBaseTerms: Bool[] = [
    ...consensusRules(z3, tx, []),
    ...noBurnInputs,
    tx.locktime.ge(0),
    ...argLenNonNeg,
    ...paramPinConstraints,
    ...siteFormulas,
    ...scopedSliceAxioms,
    fnRuns,
  ];
  const baseChunk = toSmtChunk(z3, fnBaseTerms, bytecodeNonlinear ? 'QF_NIA' : 'QF_LIA');
  const baseDeclared = new Set<string>(baseChunk.decls.keys());
  const baseScript = combineSmtChunks([baseChunk]);

  const pools = new Map<EconomicLogic, Z3WorkerPool>();
  const getPool = (logic: EconomicLogic): Z3WorkerPool => {
    let pool = pools.get(logic);
    if (!pool) {
      pool = new Z3WorkerPool({
        ...(solverBaseOpts.bin === undefined ? {} : { bin: solverBaseOpts.bin }),
        concurrency: 1,
        logic,
        baseScript,
        initTimeoutMs: Math.max(60_000, solverBaseOpts.timeoutMs),
        idleTimeoutMs: 2_000,
      });
      pools.set(logic, pool);
    }
    return pool;
  };

  const decideDelta = async (
    logic: EconomicLogic,
    deltaTerms: Bool[],
    label: string,
    wantModel: boolean,
  ): Promise<Decision> => {
    const deltaChunk = toSmtChunk(z3, deltaTerms, logic);
    if (!interactive) {
      const text = combineSmtChunks([baseChunk, deltaChunk]);
      return decideNative(text, label, { ...solverBaseOpts, logic });
    }
    const pool = getPool(logic);
    const decision = await pool.withSession(async (session) => {
      const emitter = new FrameEmitter(session, baseDeclared);
      emitter.emitChunk(deltaChunk);
      return session.checkSat(solverBaseOpts.timeoutMs, wantModel);
    });
    if (solverBaseOpts.smtDir !== undefined) {
      const fullText = `(set-logic ${logic})\n${combineSmtChunks([baseChunk, deltaChunk])}\n(check-sat)\n(get-model)\n`;
      const file = writeQuery(fullText, label, solverBaseOpts.smtDir);
      return { ...decision, file };
    }
    return decision;
  };

  return {
    tx,
    constructorParams,
    functionArgs,
    siteSelectors,
    activeIndices,
    totalPaths,
    warnings,
    encoded,
    baseChunk,
    baseDeclared,
    posCache: new Map(),
    decideDelta,
    close: async (): Promise<void> => {
      await Promise.all([...pools.values()].map((p) => p.close()));
      pools.clear();
    },
  };
}

async function checkPreparedInvariant(
  z3: Z3,
  prepared: PreparedEconomicFn,
  scriptNames: Map<number, string>,
  structs: Map<string, StructDecl>,
  inv: EconomicInvariant,
  _solverBaseOpts: { timeoutMs: number; bin?: string; smtDir?: string },
): Promise<EconomicInvariantResult> {
  const started = Date.now();
  const enc = prepared.encoded.get(inv) as EncodedInvariant;
  const { tx, constructorParams, functionArgs, siteSelectors, activeIndices, totalPaths, warnings } = prepared;

  if (prepared.prepareError !== undefined) {
    return {
      name: inv.name,
      contract: inv.contract,
      fn: inv.fn,
      status: 'UNKNOWN',
      positiveControl: { status: 'UNKNOWN', ms: 0, reason: prepared.prepareError },
      logic: enc.invLogic,
      ms: Date.now() - started,
      paths: totalPaths,
      activeIndices,
      warnings,
      reason: prepared.prepareError,
    };
  }

  // Positive Control (`SAT` expected): cached per `(contract, fn, canonicalRequires)` so multiple invariants
  // sharing the same function & preconditions solve the reachability witness ONCE instead of redundantly.
  const posKey = `${enc.posLogic}:${enc.canonicalRequires}`;
  let positiveControl = prepared.posCache.get(posKey);
  if (positiveControl !== undefined) {
    positiveControl = { ...positiveControl, ms: 0 };
  } else {
    const posDecision = await prepared.decideDelta(
      enc.posLogic,
      [...enc.reqSideConstraints, ...enc.requireFormulas],
      `econ-pos-${inv.name}`,
      true,
    );
    positiveControl =
      posDecision.verdict === 'sat'
        ? {
            status: 'REACHABLE',
            ms: posDecision.ms,
            witness: decodeAssignment(
              tx,
              structs,
              scriptNames,
              constructorParams,
              functionArgs,
              siteSelectors,
              posDecision.model,
            ),
          }
        : posDecision.verdict === 'unsat'
          ? {
              status: 'VACUOUS',
              ms: posDecision.ms,
              reason: 'function + require(...) preconditions are unsatisfiable within the bound',
            }
          : { status: 'UNKNOWN', ms: posDecision.ms, reason: posDecision.reason };
    prepared.posCache.set(posKey, positiveControl);
  }

  if (positiveControl.status === 'VACUOUS') {
    return {
      name: inv.name,
      contract: inv.contract,
      fn: inv.fn,
      status: 'VACUOUS',
      positiveControl,
      logic: enc.invLogic,
      ms: Date.now() - started,
      paths: totalPaths,
      activeIndices,
      warnings,
      reason: positiveControl.reason,
    };
  }

  // Invariant check (`UNSAT` expected): function runs AND preconditions hold AND NOT(all assertions).
  const negatedAssertion = z3.Not(all(z3, enc.assertFormulas));
  const invDecision = await prepared.decideDelta(
    enc.invLogic,
    [...enc.reqSideConstraints, ...enc.requireFormulas, ...enc.assertSideConstraints, negatedAssertion],
    `econ-inv-${inv.name}`,
    true,
  );

  if (invDecision.verdict === 'unsat') {
    return {
      name: inv.name,
      contract: inv.contract,
      fn: inv.fn,
      status: positiveControl.status === 'REACHABLE' ? 'PROVED' : 'UNKNOWN',
      positiveControl,
      logic: enc.invLogic,
      ms: Date.now() - started,
      paths: totalPaths,
      activeIndices,
      warnings,
      ...(positiveControl.status !== 'REACHABLE'
        ? { reason: `invariant check was unsat, but positive control returned ${positiveControl.status}` }
        : {}),
    };
  }

  if (invDecision.verdict === 'sat') {
    return {
      name: inv.name,
      contract: inv.contract,
      fn: inv.fn,
      status: 'COUNTEREXAMPLE',
      positiveControl,
      logic: enc.invLogic,
      ms: Date.now() - started,
      paths: totalPaths,
      activeIndices,
      counterexample: decodeAssignment(
        tx,
        structs,
        scriptNames,
        constructorParams,
        functionArgs,
        siteSelectors,
        invDecision.model,
      ),
      warnings,
    };
  }

  return {
    name: inv.name,
    contract: inv.contract,
    fn: inv.fn,
    status: 'UNKNOWN',
    positiveControl,
    logic: enc.invLogic,
    ms: Date.now() - started,
    paths: totalPaths,
    activeIndices,
    warnings,
    reason: invDecision.reason,
  };
}

function interpretEconomicSite(
  z3: Z3,
  tx: SymbolicTx,
  code: ScriptOps,
  activeIndex: number,
  initialStack: SVal[],
  declaredSlices: ReadonlyArray<DeclaredSlice>,
  literals: Map<string, SVal> | undefined,
  bound: { inputs: number; outputs: number },
  maxPaths: number,
  stats: InterpretStats,
  recordNum2Bin = false,
): Path[] {
  const makeOpts = (attemptStats: InterpretStats): InterpretOptions => ({
    activeIndex,
    initialStack,
    economicMode: true,
    declaredSlices,
    stats: attemptStats,
    maxPaths,
    ...(recordNum2Bin ? { recordNum2Bin: true } : {}),
    ...(literals ? { literals } : {}),
  });

  const inputCounts = Array.from({ length: bound.inputs - activeIndex }, (_u, k) => activeIndex + k + 1);
  const outputCounts = Array.from({ length: bound.outputs + 1 }, (_u, k) => k);
  const hasInCount = code.includes(Op.OP_TXINPUTCOUNT);
  const hasOutCount = code.includes(Op.OP_TXOUTPUTCOUNT);
  const buildStrategies = (allowSymbolicIndices: boolean): Array<(s: InterpretStats) => Path[]> => {
    const extra = { allowSymbolicIndices };
    const list: Array<(s: InterpretStats) => Path[]> = [(s) => interpret(z3, tx, code, { ...makeOpts(s), ...extra })];
    if (hasInCount) {
      list.push((s) =>
        inputCounts.flatMap((inputCount) => interpret(z3, tx, code, { ...makeOpts(s), ...extra, inputCount })),
      );
    }
    if (hasOutCount) {
      list.push((s) =>
        outputCounts.flatMap((outputCount) => interpret(z3, tx, code, { ...makeOpts(s), ...extra, outputCount })),
      );
    }
    if (hasInCount && hasOutCount) {
      list.push((s) =>
        inputCounts.flatMap((inputCount) =>
          outputCounts.flatMap((outputCount) =>
            interpret(z3, tx, code, { ...makeOpts(s), ...extra, inputCount, outputCount }),
          ),
        ),
      );
    }
    return list;
  };
  const strategies = [...buildStrategies(false), ...buildStrategies(true)];

  const isBudgetError = (err: unknown): boolean =>
    /loop fuel exhausted|path explosion|branch explosion/.test((err as Error).message);
  let firstError: unknown;
  let budgetError: unknown;
  for (const strategy of strategies) {
    const attemptStats: InterpretStats = { maxOutputIndex: -1 };
    try {
      const paths = strategy(attemptStats);
      stats.maxOutputIndex = attemptStats.maxOutputIndex;
      if (attemptStats.outputReads) stats.outputReads = attemptStats.outputReads;
      if (attemptStats.beyondCapacity) stats.beyondCapacity = attemptStats.beyondCapacity;
      if (attemptStats.nonlinear) stats.nonlinear = true;
      if (attemptStats.extractedSlices) stats.extractedSlices = attemptStats.extractedSlices;
      if (attemptStats.num2binSites) stats.num2binSites = attemptStats.num2binSites;
      return paths;
    } catch (error) {
      if (isBudgetError(error)) budgetError ??= error;
      firstError ??= error;
      if (
        !/cannot resolve index from |symbolic index|loop fuel exhausted|path explosion|branch explosion/.test(
          (error as Error).message,
        )
      ) {
        throw error;
      }
    }
  }
  throw budgetError ?? firstError;
}

interface EncodeEnv {
  z3: Z3;
  tx: SymbolicTx;
  structs: Map<string, StructDecl>;
  scriptIds: Map<string, number>;
  constructorParams: Map<string, { expr: Num; symbol: string }>;
  functionArgs: Map<string, { expr: Num; symbol: string }>;
  sideConstraints: Bool[];
  nonlinear: boolean;
  divPrefix: string;
  divCounter: number;
}

function encodeEconBool(env: EncodeEnv, expr: EconBool): Bool {
  const { z3, tx } = env;
  switch (expr.kind) {
    case 'bool':
      return z3.Bool.val(expr.value);
    case 'slotPresent': {
      const slots = expr.side === 'in' ? tx.inputs : tx.outputs;
      return expr.index < slots.length ? slots[expr.index].present : z3.Bool.val(false);
    }
    case 'scriptCmp': {
      const slots = expr.side === 'in' ? tx.inputs : tx.outputs;
      if (expr.index >= slots.length) return z3.Bool.val(false);
      const lhs = slots[expr.index].script;
      const rhs = encodeScriptTarget(env, expr.target);
      const eq = typeof rhs === 'number' ? lhs.eq(rhs) : lhs.eq(rhs);
      return expr.op === '==' ? eq : z3.Not(eq);
    }
    case 'cmp': {
      const left = encodeEconExpr(env, expr.left);
      const right = encodeEconExpr(env, expr.right);
      switch (expr.op) {
        case '==':
          return left.eq(right);
        case '!=':
          return left.neq(right);
        case '<':
          return left.lt(right);
        case '<=':
          return left.le(right);
        case '>':
          return left.gt(right);
        case '>=':
          return left.ge(right);
      }
    }
    case 'not':
      return z3.Not(encodeEconBool(env, expr.operand));
    case 'logic': {
      const left = encodeEconBool(env, expr.left);
      const right = encodeEconBool(env, expr.right);
      if (expr.op === '&&') return z3.And(left, right);
      if (expr.op === '||') return z3.Or(left, right);
      return z3.Implies(left, right);
    }
  }
}

function encodeScriptTarget(env: EncodeEnv, target: ScriptTarget): Num | number {
  switch (target.kind) {
    case 'burn':
      return Script.BURN;
    case 'attacker':
      return Script.ATTACKER;
    case 'contract': {
      const id = env.scriptIds.get(target.contract);
      if (id === undefined) throw new Error(`unknown contract "${target.contract}" in script comparison`);
      return id;
    }
    case 'slot': {
      const slots = target.side === 'in' ? env.tx.inputs : env.tx.outputs;
      if (target.index >= slots.length) throw new Error(`slot ${target.side}[${target.index}] exceeds bound`);
      return slots[target.index].script;
    }
  }
}

function evalConstEconExpr(expr: EconExpr): bigint | null {
  switch (expr.kind) {
    case 'int':
      return expr.value;
    case 'unary': {
      const val = evalConstEconExpr(expr.operand);
      return val === null ? null : -val;
    }
    case 'binary': {
      const left = evalConstEconExpr(expr.left);
      const right = evalConstEconExpr(expr.right);
      if (left === null || right === null) return null;
      if (expr.op === '+') return left + right;
      if (expr.op === '-') return left - right;
      if (expr.op === '*') return left * right;
      if (right === 0n) throw new Error('division by zero in constant economic invariant expression');
      return left / right;
    }
    case 'call': {
      const a = evalConstEconExpr(expr.args[0]);
      const b = evalConstEconExpr(expr.args[1]);
      if (a === null || b === null) return null;
      return expr.fn === 'min' ? (a <= b ? a : b) : a >= b ? a : b;
    }
    default:
      return null;
  }
}

function isConstEconExpr(expr: EconExpr): boolean {
  if (expr.kind === 'int') return true;
  if (expr.kind === 'unary') return isConstEconExpr(expr.operand);
  if (expr.kind === 'binary') return isConstEconExpr(expr.left) && isConstEconExpr(expr.right);
  if (expr.kind === 'call') return isConstEconExpr(expr.args[0]) && isConstEconExpr(expr.args[1]);
  return false;
}

function encodeEconExpr(env: EncodeEnv, expr: EconExpr): Num {
  const { z3, tx } = env;
  const constVal = evalConstEconExpr(expr);
  if (constVal !== null) return z3.Int.val(constVal);
  switch (expr.kind) {
    case 'int':
      return z3.Int.val(expr.value);
    case 'var': {
      const param = env.constructorParams.get(expr.name);
      if (param) return param.expr;
      const arg = env.functionArgs.get(expr.name);
      if (arg) return arg.expr;
      throw new Error(`unknown variable "${expr.name}" in economic invariant`);
    }
    case 'txCount': {
      const slots = expr.of === 'in' ? tx.inputs : tx.outputs;
      return slots.reduce<Num>((acc, u) => acc.add(z3.If(u.present, z3.Int.val(1), z3.Int.val(0))), z3.Int.val(0));
    }
    case 'slotField': {
      const slots = expr.side === 'in' ? tx.inputs : tx.outputs;
      if (expr.index >= slots.length) throw new Error(`slot ${expr.side}[${expr.index}] exceeds bound ${slots.length}`);
      const utxo = slots[expr.index];
      switch (expr.field) {
        case 'value':
          return utxo.value;
        case 'tokenAmount':
          return utxo.fts;
        case 'commitmentLength':
          return utxo.commitmentLength;
        case 'commitment':
          return utxo.commitment;
      }
    }
    case 'slotStructField': {
      const slots = expr.side === 'in' ? tx.inputs : tx.outputs;
      if (expr.index >= slots.length) throw new Error(`slot ${expr.side}[${expr.index}] exceeds bound ${slots.length}`);
      const decl = env.structs.get(expr.struct);
      if (!decl) throw new Error(`unknown struct "${expr.struct}"`);
      const field = decl.fields.find((f) => f.name === expr.field);
      if (!field) throw new Error(`unknown field "${expr.struct}.${expr.field}"`);
      return field.unsigned
        ? getUnsignedCommitmentSlice(z3, tx, expr.side, expr.index, field.offset, field.len)
        : getCommitmentSlice(z3, tx, expr.side, expr.index, field.offset, field.len);
    }
    case 'unary':
      return encodeEconExpr(env, expr.operand).neg();
    case 'binary': {
      const left = encodeEconExpr(env, expr.left);
      const right = encodeEconExpr(env, expr.right);
      if (expr.op === '+') return left.add(right);
      if (expr.op === '-') return left.sub(right);
      if (expr.op === '*') {
        if (!isConstEconExpr(expr.left) && !isConstEconExpr(expr.right)) env.nonlinear = true;
        return left.mul(right);
      }
      // Exact truncation-toward-zero division in invariant expressions
      if (!isConstEconExpr(expr.right)) env.nonlinear = true;
      const q = z3.Int.const(`${env.divPrefix}_divq_${env.divCounter}`);
      const r = z3.Int.const(`${env.divPrefix}_divr_${env.divCounter}`);
      env.divCounter += 1;
      const absR: Num = z3.If(right.ge(0), right, right.neg());
      env.sideConstraints.push(
        z3.Implies(
          right.neq(0),
          z3.And(
            left.eq(right.mul(q).add(r)),
            z3.Implies(left.ge(0), z3.And(r.ge(0), r.lt(absR))),
            z3.Implies(left.lt(0), z3.And(r.le(0), r.gt(absR.neg()))),
          ),
        ),
      );
      return q;
    }
    case 'call': {
      const a = encodeEconExpr(env, expr.args[0]);
      const b = encodeEconExpr(env, expr.args[1]);
      return expr.fn === 'min' ? z3.If(a.le(b), a, b) : z3.If(a.ge(b), a, b);
    }
  }
}

function parseBigInt(model: Map<string, string>, symbol: string): bigint {
  const raw = model.get(symbol);
  if (raw === undefined) return 0n;
  return BigInt(raw);
}

function decodeAssignment(
  tx: SymbolicTx,
  structs: Map<string, StructDecl>,
  scriptNames: Map<number, string>,
  constructorParams: Map<string, { expr: Num; symbol: string }>,
  functionArgs: Map<string, { expr: Num; symbol: string }>,
  siteSelectors: Array<{ index: number; symbol: string; expr: Bool }>,
  model: Map<string, string>,
): EconomicModelAssignment {
  const labelScript = (id: number): string =>
    id === Script.BURN ? 'BURN' : id === Script.ATTACKER ? 'ATTACKER' : (scriptNames.get(id) ?? `script#${id}`);

  // Map `(offset, len, signedness)` -> struct field names for readable counterexamples
  const sliceLabels = new Map<string, string[]>();
  for (const decl of structs.values()) {
    for (const f of decl.fields) {
      const k = `${f.offset}_${f.len}_${f.unsigned ? 'u' : 's'}`;
      const list = sliceLabels.get(k) ?? [];
      list.push(`${decl.name}.${f.name}`);
      sliceLabels.set(k, list);
    }
  }

  const decodeSlots = (side: 'in' | 'out'): EconomicSlotAssignment[] => {
    const slots = side === 'in' ? tx.inputs : tx.outputs;
    const out: EconomicSlotAssignment[] = [];
    slots.forEach((utxo, index) => {
      if (model.get(utxo.present.toString()) !== 'true') return;
      const fields: Record<string, bigint> = Object.create(null);
      for (const slice of tx.slices.values()) {
        if (slice.side !== side || slice.index !== index) continue;
        const val = parseBigInt(model, slice.symbol);
        const labels = sliceLabels.get(`${slice.offset}_${slice.len}_${slice.unsigned ? 'u' : 's'}`);
        if (labels && labels.length > 0) {
          for (const label of labels) fields[label] = val;
        } else {
          fields[`${slice.unsigned ? 'ucommit' : 'commit'}_${slice.offset}_${slice.len}`] = val;
        }
      }
      out.push({
        index,
        value: parseBigInt(model, utxo.value.toString()),
        tokenAmount: parseBigInt(model, utxo.fts.toString()),
        script: labelScript(Number(parseBigInt(model, utxo.script.toString()))),
        commitmentLength: Number(parseBigInt(model, utxo.commitmentLength.toString())),
        fields,
      });
    });
    return out;
  };

  const paramsOut: Record<string, bigint> = Object.create(null);
  for (const [name, { symbol }] of constructorParams) {
    if (model.has(symbol)) paramsOut[name] = parseBigInt(model, symbol);
  }
  const argsOut: Record<string, bigint> = Object.create(null);
  for (const [name, { symbol }] of functionArgs) {
    if (model.has(symbol)) argsOut[name] = parseBigInt(model, symbol);
  }
  const active = siteSelectors.find((s) => model.get(s.symbol) === 'true')?.index;

  return {
    ...(active === undefined ? {} : { activeInputIndex: active }),
    inputs: decodeSlots('in'),
    outputs: decodeSlots('out'),
    constructorParams: paramsOut,
    functionArgs: argsOut,
  };
}

function maxReferencedSlots(invariants: EconomicInvariant[]): { in: number; out: number } {
  const max = { in: 0, out: 0 };
  const visitExpr = (e: EconExpr): void => {
    if (e.kind === 'slotField' || e.kind === 'slotStructField') {
      if (e.index > max[e.side]) max[e.side] = e.index;
    } else if (e.kind === 'unary') {
      visitExpr(e.operand);
    } else if (e.kind === 'binary') {
      visitExpr(e.left);
      visitExpr(e.right);
    } else if (e.kind === 'call') {
      visitExpr(e.args[0]);
      visitExpr(e.args[1]);
    }
  };
  const visitBool = (b: EconBool): void => {
    if (b.kind === 'slotPresent') {
      if (b.index > max[b.side]) max[b.side] = b.index;
    } else if (b.kind === 'scriptCmp') {
      if (b.index > max[b.side]) max[b.side] = b.index;
      if (b.target.kind === 'slot' && b.target.index > max[b.target.side]) max[b.target.side] = b.target.index;
    } else if (b.kind === 'cmp') {
      visitExpr(b.left);
      visitExpr(b.right);
    } else if (b.kind === 'not') {
      visitBool(b.operand);
    } else if (b.kind === 'logic') {
      visitBool(b.left);
      visitBool(b.right);
    }
  };
  for (const inv of invariants) {
    for (const r of inv.requires) visitBool(r);
    for (const a of inv.assertions) visitBool(a);
  }
  return max;
}
