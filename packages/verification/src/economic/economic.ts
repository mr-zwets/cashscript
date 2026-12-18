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
import { Script, commitmentSliceAxioms, declareTx, getCommitmentSlice, type SymbolicTx } from '../engine/model.js';
import {
  ARG,
  argOfLength,
  interpret,
  seedInt,
  seedOpaque,
  seedSelector,
  type InterpretOptions,
  type InterpretStats,
  type Path,
  type SVal,
} from '../engine/script/interpreter.js';
import { Op, asmToScript, bytesToBigNum, inlineFunctions, type Script as ScriptOps } from '../engine/script/script.js';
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
  ms: number;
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

  return verifyEconomicInvariants(
    {
      system: parsed.name,
      contracts,
      structs: parsed.structs,
      invariants: parsed.invariants,
    },
    options,
  );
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
): { slices: Array<{ offset: number; len: number }>; slots: Set<string> } {
  const seenSlices = new Map<string, { offset: number; len: number }>();
  const slots = new Set<string>();
  const visitExpr = (e: EconExpr): void => {
    if (e.kind === 'slotField') {
      slots.add(`${e.side}${e.index}`);
    } else if (e.kind === 'slotStructField') {
      slots.add(`${e.side}${e.index}`);
      const decl = structs.get(e.struct);
      const field = decl?.fields.find((f) => f.name === e.field);
      if (field) {
        seenSlices.set(`${field.offset}_${field.len}`, { offset: field.offset, len: field.len });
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

  const code = inlineFunctions(asmToScript(contract.artifact.bytecode));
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

  for (let activeIndex = 0; activeIndex < bound.inputs; activeIndex += 1) {
    const stats: InterpretStats = { maxOutputIndex: -1 };
    const paths = interpretEconomicSite(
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

  // Scope commitment slice axioms strictly to slots referenced by the invariants OR slices directly extracted by
  // contract bytecode (omitting unconstrained copy-propagated slices on irrelevant slots and >8-byte raw blobs).
  const scopedSliceAxioms = commitmentSliceAxioms(z3, tx, {
    maxNumericSliceBytes: 8,
    filter: (slice) =>
      referencedSlots.has(`${slice.side}${slice.index}`) ||
      bytecodeExtractedSlices.has(`${slice.side}${slice.index}.commit_${slice.offset}_${slice.len}`),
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
  declaredSlices: ReadonlyArray<{ offset: number; len: number }>,
  literals: Map<string, SVal> | undefined,
  bound: { inputs: number; outputs: number },
  maxPaths: number,
  stats: InterpretStats,
): Path[] {
  const makeOpts = (attemptStats: InterpretStats): InterpretOptions => ({
    activeIndex,
    initialStack,
    economicMode: true,
    declaredSlices,
    stats: attemptStats,
    maxPaths,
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

  let firstError: unknown;
  for (const strategy of strategies) {
    const attemptStats: InterpretStats = { maxOutputIndex: -1 };
    try {
      const paths = strategy(attemptStats);
      stats.maxOutputIndex = attemptStats.maxOutputIndex;
      if (attemptStats.outputReads) stats.outputReads = attemptStats.outputReads;
      if (attemptStats.beyondCapacity) stats.beyondCapacity = attemptStats.beyondCapacity;
      if (attemptStats.nonlinear) stats.nonlinear = true;
      if (attemptStats.extractedSlices) stats.extractedSlices = attemptStats.extractedSlices;
      return paths;
    } catch (error) {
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
  throw firstError;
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
      return getCommitmentSlice(z3, tx, expr.side, expr.index, field.offset, field.len);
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

  // Map `(offset, len)` -> struct field names for readable counterexamples
  const sliceLabels = new Map<string, string[]>();
  for (const decl of structs.values()) {
    for (const f of decl.fields) {
      const k = `${f.offset}_${f.len}`;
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
        const labels = sliceLabels.get(`${slice.offset}_${slice.len}`);
        if (labels && labels.length > 0) {
          for (const label of labels) fields[label] = val;
        } else {
          fields[`commit_${slice.offset}_${slice.len}`] = val;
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
