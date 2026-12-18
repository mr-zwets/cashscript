// The Decider over the native z3: it turns each query request into SMT-LIB text (the shared build, the hypotheses,
// the goal), runs one z3 process per query, and reads a satisfying assignment back as a transaction.

import {
  analyzeImmutableMatchingViolations,
  concreteTokenCountRule,
  immutableMatchingRules,
  type ConcreteImmutableToken,
  type MatchMode,
} from '../engine/consensus.js';
import { Capability, NO_CATEGORY, Script, type SymbolicTx, type Utxo } from '../engine/model.js';
import { GENESIS_BASE } from '../engine/script/capability.js';
import { bytesToBigNum } from '../engine/script/script.js';
import type { BuiltSystem } from '../engine/script/wholeSystem.js';
import {
  all,
  any,
  combineSmtChunks,
  decideNative,
  FrameEmitter,
  supportsInteractiveZ3,
  toSmtChunk,
  writeQuery,
  Z3WorkerPool,
  type Bool,
  type Decision,
  type NativeSolverOptions,
  type SmtChunk,
  type Z3,
  type Z3Session,
} from '../engine/z3.js';
import {
  assumptionHypothesis,
  consumedTrigger,
  consumedViolation,
  consumedViolationAt,
  encodePredicate,
  evalAssumptionHypothesisOnModel,
  evalInvariantHypothesisOnModel,
  hexToBytes,
  invariantHypothesis,
  invariantViolation,
  pairedHypothesisForIndices,
  uniqueRefutation,
  violatingOutputs,
} from '../spec/encode.js';
import {
  and,
  on,
  or,
  token,
  type Assumption,
  type ConsumedProperty,
  type Invariant,
  type Specification,
  type UtxoPredicate,
} from '../spec/spec.js';
import { toPattern } from '../kinds/generate.js';
import type { SystemKinds } from '../kinds/kinds.js';
import type { Decider, Outcome, QueryRequest } from './compose.js';
import type { Counterexample, CounterexampleInput, CounterexampleOutput, ModelToken } from './result.js';
import type { SystemUniverse } from './system.js';

export interface DeciderOptions extends NativeSolverOptions {
  /** Write the queries without deciding them. */
  emitOnly?: boolean;
  /** Native z3 processes at a time. */
  concurrency: number;
  /**
   * Demand-driven CEGAR refinement when `built.matchMode` is relaxed (`'copy-only'` or `'tally-only'`).
   * Whenever a relaxed query returns `sat` with a model violating `addImmutableMatching`, the decider automatically
   * re-verifies that single query with immutable matching enforced for the violated category/categories (up to `'full'`)
   * so no spurious counterexample or false-positive control is ever emitted. Defaults to `true` when `built.matchMode !== 'full'`.
   */
  refineOnSpuriousSat?: boolean;
  /**
   * When starting from `'tally-only'`, add immutable matching only for the specific category/categories violated by a
   * spurious `sat` model (per-category CEGAR) before ever falling back to all categories (default: true).
   */
  perCategoryRefinement?: boolean;
}

export interface QueryLog {
  label: string;
  verdict: string;
  ms: number;
  file?: string;
  smtBytes?: number;
  matchMode?: string;
}

interface Goal {
  target: string;
  term: Bool;
  /** The witness the positive control asserts, when it differs (a property's trigger left free). */
  control?: Bool;
  /** A definite violation, for invariants whose discharge is stronger than the invariant. */
  refute?: Bool;
  /** Named indicators defined in the query, read back from a model: name -> (what it marks, its definition). */
  markers: { name: string; marks: string; definition: Bool }[];
  describe: string;
}

export function makeZ3Decider(
  z3: Z3,
  built: BuiltSystem,
  spec: Specification,
  kinds: SystemKinds,
  universe: SystemUniverse,
  options: DeciderOptions,
): { decider: Decider & { close: () => Promise<void> }; log: QueryLog[]; close: () => Promise<void> } {
  const tx = built.tx;
  const declaredTokensByCat = declaredImmutableTokensByCategory(kinds, universe);
  const allScriptIds = [...built.contractDefinitions.keys()].sort((a, b) => a - b);
  const allScriptSet = new Set<number>(allScriptIds);

  // Per-chunk SMT-LIB caches: each logical unit is serialized via WASM at most ONCE across the entire run.
  let baseChunkCache: SmtChunk | undefined;
  const getBaseChunk = (): SmtChunk => {
    baseChunkCache ??= toSmtChunk(z3, built.base);
    return baseChunkCache;
  };
  let deadExclChunkCache: SmtChunk | undefined;
  const getDeadExclusionsChunk = (): SmtChunk => {
    deadExclChunkCache ??= toSmtChunk(z3, built.deadExclusions);
    return deadExclChunkCache;
  };
  const contractChunkCache = new Map<number, SmtChunk>();
  const getContractChunk = (sid: number): SmtChunk => {
    let cached = contractChunkCache.get(sid);
    if (!cached) {
      const assertions = [...(built.contractDefinitions.get(sid) ?? []), ...(built.contractImplications.get(sid) ?? [])];
      cached = toSmtChunk(z3, assertions);
      contractChunkCache.set(sid, cached);
    }
    return cached;
  };
  const existsCatChunkCache = new Map<number, SmtChunk>();
  const getExistsCatChunk = (cat: number): SmtChunk => {
    let cached = existsCatChunkCache.get(cat);
    if (!cached) {
      cached = toSmtChunk(z3, immutableMatchingRules(z3, tx, [cat], 'exists-only'));
      existsCatChunkCache.set(cat, cached);
    }
    return cached;
  };
  const fullMatchChunkCache = new Map<string, SmtChunk>();
  const getFullMatchChunk = (fullCats: number[]): SmtChunk | null => {
    if (built.matchMode === 'full' || fullCats.length === 0) return null;
    const sortedFull = [...fullCats].sort((a, b) => a - b);
    const allFull = sortedFull.length >= built.categories.length;
    const key =
      built.matchMode === 'copy-only' ? 'copy-only->matrix' : allFull ? 'all-full' : `full:${sortedFull.join(',')}`;
    let cached = fullMatchChunkCache.get(key);
    if (!cached) {
      const rules =
        built.matchMode === 'copy-only'
          ? immutableMatchingRules(z3, tx, built.categories, 'matrix-only')
          : immutableMatchingRules(z3, tx, allFull ? built.categories : sortedFull, 'full');
      cached = toSmtChunk(z3, rules);
      fullMatchChunkCache.set(key, cached);
    }
    return cached;
  };
  const tokenChunkCache = new Map<string, SmtChunk>();
  const getTokenRuleChunk = (tok: ConcreteImmutableToken): SmtChunk => {
    const key = tokenKey(tok);
    let cached = tokenChunkCache.get(key);
    if (!cached) {
      cached = toSmtChunk(z3, [concreteTokenCountRule(z3, tx, tok)]);
      tokenChunkCache.set(key, cached);
    }
    return cached;
  };

  const invariantById = new Map<string, Invariant>(spec.invariants.map((inv) => [inv.id, inv]));
  const assumptionById = new Map<string, Assumption>(spec.assumptions.map((a) => [a.id, a]));
  const propertyById = new Map<string, ConsumedProperty>(spec.properties.map((p) => [p.id, p]));
  const hypChunkBare = new Map<string, SmtChunk>();
  const hypChunkPruned = new Map<string, SmtChunk>();
  const getHypothesisChunk = (id: string, withContracts: boolean): SmtChunk => {
    const cache = withContracts ? hypChunkPruned : hypChunkBare;
    let cached = cache.get(id);
    if (cached !== undefined) return cached;
    let term: Bool;
    const inv = invariantById.get(id);
    if (inv) {
      if (withContracts && inv.kind === 'paired') {
        const holderContract = requiredContractOfPredicate(inv.holder);
        const holderScript = holderContract !== undefined ? universe.scripts.get(holderContract) : undefined;
        const liveIndices = holderScript !== undefined ? built.liveInputsByScript.get(holderScript) : undefined;
        term = pairedHypothesisForIndices(z3, tx, inv, universe, liveIndices);
      } else {
        term = invariantHypothesis(z3, tx, inv, universe);
      }
    } else {
      const assumption = assumptionById.get(id);
      if (!assumption?.hypothesis) throw new Error(`internal: no hypothesis ${id}`);
      term = assumptionHypothesis(z3, tx, assumption.hypothesis, universe);
    }
    cached = toSmtChunk(z3, [term]);
    cache.set(id, cached);
    return cached;
  };

  const goals = new Map<string, Goal>();
  for (const invariant of spec.invariants) {
    const perOutput = violatingOutputs(z3, tx, invariant, universe);
    goals.set(invariant.id, {
      target: invariant.id,
      term: invariantViolation(z3, tx, invariant, universe),
      ...(invariant.kind === 'unique' ? { refute: uniqueRefutation(z3, tx, invariant.matches, universe) } : {}),
      markers: perOutput.map((definition, j) => ({ name: `${tx.prefix}cex.out${j}`, marks: `out${j}`, definition })),
      describe: `an output violates ${invariant.id}`,
    });
  }
  for (const property of spec.properties) {
    goals.set(property.id, {
      target: property.id,
      term: consumedViolation(z3, tx, property, universe, built.readsInput),
      control: consumedViolation(z3, tx, { ...property, trigger: { kind: 'read' } }, universe, () => z3.Bool.val(true)),
      markers: tx.inputs.map((input, j) => ({
        name: `${tx.prefix}cex.in${j}`,
        marks: `in${j}`,
        definition: consumedViolationAt(z3, tx, property, universe, built.readsInput, input, j),
      })),
      describe: `a used ${property.id.replace(/^consumed:/, '')} token survives`,
    });
  }
  const liveness = {
    declared: livenessTerms(z3, built, kinds, universe, 'declared'),
    any: livenessTerms(z3, built, kinds, universe, 'any'),
  };
  const triggers = new Map(
    spec.properties.map((property) => [property.id, consumedTrigger(z3, tx, property, universe, built.readsInput)]),
  );

  const staticGoalChunkCache = new Map<string, SmtChunk>();
  const getStaticGoalInfo = (request: QueryRequest): { chunk: SmtChunk | null; goal?: Goal } => {
    if (request.kind === 'base') return { chunk: null };
    if (request.kind === 'liveness') {
      const key = `liveness:${request.shape}:${request.target}`;
      let chunk = staticGoalChunkCache.get(key);
      if (!chunk) {
        chunk = toSmtChunk(z3, [required(liveness[request.shape], request.target, 'function')]);
        staticGoalChunkCache.set(key, chunk);
      }
      return { chunk };
    }
    if (request.kind === 'trigger') {
      const key = `trigger:${request.target}`;
      let chunk = staticGoalChunkCache.get(key);
      if (!chunk) {
        chunk = toSmtChunk(z3, [required(triggers, request.target, 'trigger')]);
        staticGoalChunkCache.set(key, chunk);
      }
      return { chunk };
    }
    const goal = required(goals, request.target, 'goal');
    const key = `${request.kind}:${request.target}`;
    let chunk = staticGoalChunkCache.get(key);
    if (!chunk) {
      const control = request.kind === 'control' || request.kind === 'witness';
      if (request.kind === 'refute') {
        chunk = buildGoalChunk(z3, goal.refute ?? goal.term, goal.markers);
      } else if (control) {
        chunk = buildGoalChunk(z3, goal.control ?? goal.term, []);
      } else if (goal.markers.length > 0) {
        chunk = buildGoalChunk(z3, undefined, goal.markers);
      } else {
        chunk = buildGoalChunk(z3, goal.term, []);
      }
      staticGoalChunkCache.set(key, chunk);
    }
    return { chunk, goal };
  };

  const getDynamicGoalInfo = (
    request: QueryRequest,
    activeScripts: ReadonlySet<number>,
  ): { chunk: SmtChunk | null; goal?: Goal } => {
    const withContracts = request.kind !== 'control' && request.kind !== 'witness';
    const partialContracts = withContracts && activeScripts.size < allScriptIds.length;
    if (partialContracts && request.kind === 'trigger') {
      const prop = propertyById.get(request.target);
      if (prop) {
        return {
          chunk: toSmtChunk(z3, [consumedTrigger(z3, tx, prop, universe, (j) => built.readsInputFor(j, activeScripts))]),
        };
      }
    }
    if (partialContracts && request.kind === 'property' && propertyById.has(request.target)) {
      const goal = required(goals, request.target, 'goal');
      const prop = propertyById.get(request.target)!;
      const reads = (j: number): Bool => built.readsInputFor(j, activeScripts);
      const markers = tx.inputs.map((input, j) => ({
        name: `${tx.prefix}cex.in${j}`,
        marks: `in${j}`,
        definition: consumedViolationAt(z3, tx, prop, universe, reads, input, j),
      }));
      return { chunk: buildGoalChunk(z3, undefined, markers), goal };
    }
    return getStaticGoalInfo(request);
  };

  const buildScriptRestrictionChunk = (activeScripts: ReadonlySet<number>): SmtChunk => {
    const allowed = [Script.ATTACKER, ...activeScripts];
    const assertions = tx.inputs.map((input) =>
      any(
        z3,
        allowed.map((id) => input.script.eq(id)),
      ),
    );
    return toSmtChunk(z3, assertions);
  };

  const log: QueryLog[] = [];
  const limit = semaphore(options.concurrency);
  const refine = options.refineOnSpuriousSat ?? built.matchMode !== 'full';
  const perCategory = options.perCategoryRefinement ?? true;
  const cegarSlicing = refine && perCategory && built.matchMode === 'tally-only';
  const MAX_TOKEN_LEMMAS_PER_CAT = 16;

  let poolPromise: Promise<Z3WorkerPool | null> | undefined;
  const getPool = (): Promise<Z3WorkerPool | null> => {
    if (poolPromise === undefined) {
      poolPromise = supportsInteractiveZ3(options).then((ok) => {
        if (!ok) return null;
        return new Z3WorkerPool({
          ...(options.bin === undefined ? {} : { bin: options.bin }),
          concurrency: options.concurrency,
          logic: 'QF_LIA',
          baseScript: combineSmtChunks([getBaseChunk()]),
          initTimeoutMs: Math.max(60_000, options.timeoutMs),
          idleTimeoutMs: 2_000,
        });
      });
    }
    return poolPromise;
  };
  const close = async (): Promise<void> => {
    if (poolPromise === undefined) return;
    const pool = await poolPromise;
    if (pool !== null) await pool.close();
  };

  // Category -> scriptIds of contracts that hold or reference that category
  const scriptsForCategory = new Map<string, number[]>();
  for (const cat of kinds.categories.keys()) scriptsForCategory.set(cat, []);
  for (const contract of kinds.contracts.values()) {
    const sid = universe.scripts.get(contract.name);
    if (sid === undefined) continue;
    const touched = new Set<string>();
    for (const h of contract.holds) touched.add(h.category);
    for (const role of Object.values(contract.parameters)) {
      if (role.kind === 'category') touched.add(role.category);
    }
    for (const cat of touched) {
      scriptsForCategory.get(cat)?.push(sid);
    }
  }

  const targetCategoryName = (request: QueryRequest): string | undefined => {
    if (!('target' in request)) return undefined;
    const parts = request.target.split(':');
    const name = parts[1];
    if (name !== undefined && universe.categories.has(name)) return name;
    if (name !== undefined && kinds.contracts.has(name)) {
      return kinds.contracts.get(name)!.holds[0]?.category;
    }
    return undefined;
  };

  const targetCategoryId = (request: QueryRequest): number | undefined => {
    const name = targetCategoryName(request);
    return name !== undefined ? universe.categories.get(name) : undefined;
  };

  // Choose a compact initial active-contract set for sound demand-driven contract CEGAR.
  const initialActiveScripts = (request: QueryRequest): Set<number> => {
    if (!cegarSlicing) return new Set(allScriptIds);
    if (request.kind === 'base') return new Set();
    if (request.kind === 'liveness') {
      const cName = request.target.split('.')[0];
      const set = new Set<number>();
      const sid = universe.scripts.get(cName);
      if (sid !== undefined) set.add(sid);
      const comp = kinds.contracts.get(cName)?.companion?.contract;
      const compSid = comp !== undefined ? universe.scripts.get(comp) : undefined;
      if (compSid !== undefined) set.add(compSid);
      return set;
    }
    if (
      request.kind === 'discharge' ||
      request.kind === 'refute' ||
      request.kind === 'property' ||
      request.kind === 'trigger'
    ) {
      const set = new Set<number>();
      const parts = request.target.split(':');
      const targetName = parts[1];
      if (targetName !== undefined && kinds.contracts.has(targetName)) {
        const sid = universe.scripts.get(targetName);
        if (sid !== undefined) set.add(sid);
        const comp = kinds.contracts.get(targetName)?.companion?.contract;
        const compSid = comp !== undefined ? universe.scripts.get(comp) : undefined;
        if (compSid !== undefined) set.add(compSid);
        for (const h of kinds.contracts.get(targetName)!.holds) {
          for (const s of scriptsForCategory.get(h.category) ?? []) set.add(s);
        }
      } else if (targetName !== undefined && scriptsForCategory.has(targetName)) {
        // Include contracts that HOLD the target category (not merely reference it) as the tight initial cone
        for (const contract of kinds.contracts.values()) {
          if (contract.holds.some((h) => h.category === targetName)) {
            const sid = universe.scripts.get(contract.name);
            if (sid !== undefined) set.add(sid);
          }
        }
      }
      return set.size > 0 ? set : new Set(allScriptIds);
    }
    return new Set(allScriptIds);
  };

  // Choose an initial subset of requested hypotheses: omit quadratic `paired` hypotheses (and unrelated category
  // hypotheses on discharge/property) initially, adding any violated hypothesis lazily via CEGAR.
  const initialActiveHypotheses = (request: QueryRequest, requestedIds: string[]): Set<string> => {
    if (!cegarSlicing) return new Set(requestedIds);
    const active = new Set<string>();
    const targetCat = targetCategoryName(request);
    for (const id of requestedIds) {
      const inv = invariantById.get(id);
      if (inv?.kind === 'paired') {
        // Omit quadratic `paired` hypotheses unless it is the exact target being discharged
        if ('target' in request && request.target === id) active.add(id);
        continue;
      }
      if ((request.kind === 'discharge' || request.kind === 'property') && targetCat !== undefined) {
        const parts = id.split(':');
        if (parts[1] === targetCat) active.add(id);
        continue;
      }
      active.add(id);
    }
    return active;
  };

  const queryLabel = (request: QueryRequest): string => {
    const shape = request.kind === 'liveness' ? `-${request.shape}${request.hypotheses === null ? '-bare' : ''}` : '';
    return `${request.kind}-${'target' in request ? request.target : 'all'}${shape}`;
  };

  const assembleFullChunks = (
    request: QueryRequest,
    withContracts: boolean,
    eCats: number[],
    fCats: number[],
    activeTokens: ConcreteImmutableToken[],
    activeScripts: ReadonlySet<number>,
    activeHyps: ReadonlySet<string>,
    restrictToActiveScripts: boolean,
  ): { chunks: SmtChunk[]; goal?: Goal } => {
    const chunks: SmtChunk[] = [getBaseChunk()];
    if (withContracts) {
      chunks.push(getDeadExclusionsChunk());
      const sortedScripts =
        activeScripts.size >= allScriptIds.length
          ? allScriptIds
          : [...activeScripts].filter((s) => allScriptSet.has(s)).sort((a, b) => a - b);
      for (const sid of sortedScripts) chunks.push(getContractChunk(sid));
    }
    for (const cat of eCats) chunks.push(getExistsCatChunk(cat));
    const fullChunk = getFullMatchChunk(fCats);
    if (fullChunk) chunks.push(fullChunk);
    for (const tok of activeTokens) chunks.push(getTokenRuleChunk(tok));
    if (restrictToActiveScripts) chunks.push(buildScriptRestrictionChunk(activeScripts));
    const ids = ('hypotheses' in request ? (request.hypotheses ?? []) : []).filter((id) => activeHyps.has(id));
    for (const id of ids) chunks.push(getHypothesisChunk(id, withContracts));
    const goalInfo = getDynamicGoalInfo(request, activeScripts);
    if (goalInfo.chunk) chunks.push(goalInfo.chunk);
    return { chunks, goal: goalInfo.goal };
  };

  const decide = async (request: QueryRequest): Promise<Outcome> => {
    const label = queryLabel(request);
    const withContracts = request.kind !== 'control' && request.kind !== 'witness';
    const requestedIds = 'hypotheses' in request ? (request.hypotheses ?? []) : [];

    if (options.emitOnly) {
      const { chunks } = assembleFullChunks(request, withContracts, [], [], [], allScriptSet, new Set(requestedIds), false);
      const smtText = `(set-logic QF_LIA)\n${combineSmtChunks(chunks)}\n(check-sat)\n(get-model)\n`;
      const file = writeQuery(smtText, label, options.smtDir);
      log.push({
        label,
        verdict: 'written',
        ms: 0,
        file,
        smtBytes: Buffer.byteLength(smtText, 'utf8'),
        matchMode: built.matchMode,
      });
      return { verdict: 'unknown', reason: 'not decided (queries only written: --emit-smt)' };
    }

    const satExpected = request.kind === 'base' || request.kind === 'liveness' || request.kind === 'trigger';
    const existsCats = new Set<number>();
    const fullCats = new Set<number>();
    const tokenLemmas = new Map<string, ConcreteImmutableToken>();
    const tokensPerCat = new Map<number, number>();
    let activeScripts = withContracts ? initialActiveScripts(request) : new Set<number>();
    // For SAT-expected queries (`base`, `liveness`, `trigger`), try a fast 1-shot under-approximation first
    // restricting input scripts to `ATTACKER ∪ activeScripts`: `SAT` is 100% valid for the full system (unused
    // contracts never run), while `UNSAT` simply drops the restriction and re-solves on the full contract set.
    let restrictToActiveScripts = cegarSlicing && withContracts && satExpected && activeScripts.size < allScriptIds.length;
    const activeHyps = initialActiveHypotheses(request, requestedIds);
    const preferredCat = targetCategoryId(request);
    const maxRounds =
      refine && built.matchMode !== 'full'
        ? built.categories.length * (MAX_TOKEN_LEMMAS_PER_CAT + 4) + allScriptIds.length + requestedIds.length + 6
        : 1;

    const evaluateRoundDecision = (
      decision: Decision,
      runLabel: string,
      smtBytes: number,
      modeLabel: string,
      fCats: number[],
      goal: Goal | undefined,
      savedFile: string | undefined,
    ): { done: true; outcome: Outcome } | { done: false } => {
      const fileProp = savedFile === undefined ? {} : { file: savedFile };
      if (decision.verdict === 'unsat') {
        if (restrictToActiveScripts) {
          log.push({
            label: runLabel,
            verdict: 'unsat (restricted-slice, widening)',
            ms: decision.ms,
            smtBytes,
            matchMode: modeLabel,
            ...fileProp,
          });
          restrictToActiveScripts = false;
          activeScripts = new Set(allScriptIds);
          return { done: false };
        }
        log.push({ label: runLabel, verdict: 'unsat', ms: decision.ms, smtBytes, matchMode: modeLabel, ...fileProp });
        return { done: true, outcome: { verdict: 'unsat' } };
      }
      if (decision.verdict === 'unknown') {
        if (restrictToActiveScripts) {
          restrictToActiveScripts = false;
          activeScripts = new Set(allScriptIds);
          return { done: false };
        }
        log.push({
          label: runLabel,
          verdict: `unknown (${decision.reason})`,
          ms: decision.ms,
          smtBytes,
          matchMode: modeLabel,
          ...fileProp,
        });
        return { done: true, outcome: { verdict: 'unknown', reason: decision.reason } };
      }

      // SAT: in a relaxed mode, verify all three axes in <0.1ms against the concrete model before accepting SAT:
      //   1. Every present input running a system contract must have that contract instantiated (`activeScripts`).
      //   2. Every requested hypothesis omitted from `activeHyps` must hold on this model.
      //   3. Full immutable-commitment matching must hold for every tallied category.
      const missingScripts: number[] = [];
      if (cegarSlicing && withContracts && activeScripts.size < allScriptIds.length) {
        const seenMissing = new Set<number>();
        for (const input of tx.inputs) {
          if (decision.model.get(input.present.toString()) !== 'true') continue;
          const sid = Number(decision.model.get(input.script.toString()) ?? '0');
          if (sid >= Script.FIRST_CONTRACT && allScriptSet.has(sid) && !activeScripts.has(sid) && !seenMissing.has(sid)) {
            seenMissing.add(sid);
            missingScripts.push(sid);
          }
        }
      }

      const violatedHyps: string[] = [];
      if (cegarSlicing && activeHyps.size < requestedIds.length) {
        for (const id of requestedIds) {
          if (activeHyps.has(id)) continue;
          const inv = invariantById.get(id);
          if (inv) {
            if (!evalInvariantHypothesisOnModel(tx, inv, universe, decision.model)) violatedHyps.push(id);
          } else {
            const assumption = assumptionById.get(id);
            if (
              assumption?.hypothesis &&
              !evalAssumptionHypothesisOnModel(tx, assumption.hypothesis, universe, decision.model)
            ) {
              violatedHyps.push(id);
            }
          }
        }
      }

      const atFull = built.matchMode === 'full' || fCats.length >= built.categories.length;
      const matchViolations =
        refine && !atFull ? analyzeImmutableMatchingViolations(tx, built.categories, decision.model) : [];

      if (missingScripts.length > 0 || violatedHyps.length > 0 || matchViolations.length > 0) {
        const reasons: string[] = [];
        if (missingScripts.length > 0) {
          for (const sid of missingScripts) activeScripts.add(sid);
          reasons.push(`contracts:${missingScripts.map((s) => universe.contractName(s) ?? s).join(',')}`);
        }
        if (violatedHyps.length > 0) {
          for (const id of violatedHyps) activeHyps.add(id);
          reasons.push(`hyps:${violatedHyps.join(',')}`);
        }
        if (matchViolations.length > 0) {
          reasons.push(`match:${matchViolations.map((v) => universe.categoryName(v.category) ?? v.category).join(',')}`);
          if (built.matchMode === 'copy-only' || !perCategory) {
            for (const c of built.categories) fullCats.add(c);
          } else {
            const chosen =
              (preferredCat !== undefined ? matchViolations.find((v) => v.category === preferredCat) : undefined) ??
              matchViolations[0];
            let progressed = false;
            if (chosen.forged.length > 0 && !existsCats.has(chosen.category) && !fullCats.has(chosen.category)) {
              existsCats.add(chosen.category);
              progressed = true;
            }
            if (chosen.duplicated.length > 0 && !fullCats.has(chosen.category)) {
              const prevTokens = tokensPerCat.get(chosen.category) ?? 0;
              if (satExpected && prevTokens > 0) {
                // On SAT-expected queries, repeated duplication after declared token lemmas means the solver is
                // picking arbitrary fresh attacker commitments; escalate directly to full matching for this category.
                fullCats.add(chosen.category);
                progressed = true;
              } else {
                const candidates = [...chosen.duplicated, ...(declaredTokensByCat.get(chosen.category) ?? [])];
                for (const tok of candidates) {
                  const k = tokenKey(tok);
                  if (!tokenLemmas.has(k)) {
                    tokenLemmas.set(k, tok);
                    tokensPerCat.set(tok.category, (tokensPerCat.get(tok.category) ?? 0) + 1);
                    progressed = true;
                  }
                }
                if ((tokensPerCat.get(chosen.category) ?? 0) > MAX_TOKEN_LEMMAS_PER_CAT) {
                  fullCats.add(chosen.category);
                  progressed = true;
                }
              }
            }
            if (!progressed && missingScripts.length === 0 && violatedHyps.length === 0) {
              if (!fullCats.has(chosen.category)) fullCats.add(chosen.category);
              else for (const v of matchViolations) fullCats.add(v.category);
            }
          }
        }
        log.push({
          label: runLabel,
          verdict: `sat (spurious-${reasons.join(';')}, escalating)`,
          ms: decision.ms,
          smtBytes,
          matchMode: modeLabel,
          ...fileProp,
        });
        return { done: false };
      }

      log.push({ label: runLabel, verdict: 'sat', ms: decision.ms, smtBytes, matchMode: modeLabel, ...fileProp });
      const reader = modelReader(decision.model);
      return {
        done: true,
        outcome: {
          verdict: 'sat',
          unmodelledRuns: unmodelledRuns(built, reader),
          ...(goal ? { counterexample: readCounterexample(tx, built, universe, reader, goal) } : {}),
        },
      };
    };

    const pool = await getPool();
    if (pool === null) {
      // Fallback for non-interactive stub binaries or `prefixArgs` test hooks: one process per round via `decideNative`.
      for (let round = 0; round < maxRounds; round += 1) {
        const eCats = [...existsCats].filter((c) => !fullCats.has(c)).sort((a, b) => a - b);
        const fCats = [...fullCats].sort((a, b) => a - b);
        const activeTokens = [...tokenLemmas.values()].filter((t) => !fullCats.has(t.category));
        const modeLabel = formatStageLabel(
          built.matchMode,
          built.categories.length,
          eCats,
          fCats,
          activeTokens.length,
          withContracts ? activeScripts.size : allScriptIds.length,
          allScriptIds.length,
          universe,
        );
        const { chunks, goal } = assembleFullChunks(
          request,
          withContracts,
          eCats,
          fCats,
          activeTokens,
          activeScripts,
          activeHyps,
          restrictToActiveScripts,
        );
        const text = combineSmtChunks(chunks);
        const runLabel = round === 0 ? label : `${label}[${modeLabel}]`;
        const smtBytes = Buffer.byteLength(text, 'utf8');
        const decision = await limit(() => decideNative(text, runLabel, options));
        const step = evaluateRoundDecision(decision, runLabel, smtBytes, modeLabel, fCats, goal, decision.file);
        if (step.done) return step.outcome;
      }
      return { verdict: 'unknown', reason: 'internal: exhausted consensus refinement rounds' };
    }

    // Persistent incremental `z3 -in` path: base frame is already warm at depth 0 on each worker,
    // monotonic query + CEGAR clauses accumulate at depth 1, and retractable clauses live in depth 2.
    let round = 0;
    const baseDeclared = getBaseChunk().decls;
    const baseDeclaredSet = new Set<string>(baseDeclared.keys());
    const runIncrementalSession = async (session: Z3Session): Promise<Outcome | null> => {
      const emitter = new FrameEmitter(session, baseDeclaredSet);
      let emittedDeadExcl = false;
      const emittedScripts = new Set<number>();
      const emittedHyps = new Set<string>();
      const emittedExistsCats = new Set<number>();
      const emittedTokens = new Set<string>();
      let staticGoalEmitted = false;
      let hasDepth2 = false;

      while (round < maxRounds) {
        const eCats = [...existsCats].filter((c) => !fullCats.has(c)).sort((a, b) => a - b);
        const fCats = [...fullCats].sort((a, b) => a - b);
        const activeTokens = [...tokenLemmas.values()].filter((t) => !fullCats.has(t.category));
        const modeLabel = formatStageLabel(
          built.matchMode,
          built.categories.length,
          eCats,
          fCats,
          activeTokens.length,
          withContracts ? activeScripts.size : allScriptIds.length,
          allScriptIds.length,
          universe,
        );
        const runLabel = round === 0 ? label : `${label}[${modeLabel}]`;

        // Pop any prior retractable depth-2 frame before appending newly discovered monotonic clauses to depth 1.
        if (hasDepth2) {
          emitter.pop();
          hasDepth2 = false;
        }

        if (withContracts && !emittedDeadExcl) {
          emitter.emitChunk(getDeadExclusionsChunk());
          emittedDeadExcl = true;
        }
        if (withContracts) {
          const sortedScripts =
            activeScripts.size >= allScriptIds.length
              ? allScriptIds
              : [...activeScripts].filter((s) => allScriptSet.has(s)).sort((a, b) => a - b);
          for (const sid of sortedScripts) {
            if (!emittedScripts.has(sid)) {
              emitter.emitChunk(getContractChunk(sid));
              emittedScripts.add(sid);
            }
          }
        }
        for (const cat of eCats) {
          if (!emittedExistsCats.has(cat)) {
            emitter.emitChunk(getExistsCatChunk(cat));
            emittedExistsCats.add(cat);
          }
        }
        for (const tok of activeTokens) {
          const k = tokenKey(tok);
          if (!emittedTokens.has(k)) {
            emitter.emitChunk(getTokenRuleChunk(tok));
            emittedTokens.add(k);
          }
        }
        const ids = requestedIds.filter((id) => activeHyps.has(id));
        for (const id of ids) {
          if (!emittedHyps.has(id)) {
            emitter.emitChunk(getHypothesisChunk(id, withContracts));
            emittedHyps.add(id);
          }
        }

        const partialContracts = withContracts && activeScripts.size < allScriptIds.length;
        const goalDependsOnScripts =
          partialContracts &&
          ((request.kind === 'trigger' && propertyById.has(request.target)) ||
            (request.kind === 'property' && propertyById.has(request.target)));
        const fullChunk = getFullMatchChunk(fCats);
        const needsDepth2 = restrictToActiveScripts || goalDependsOnScripts || fullChunk !== null;

        let goal: Goal | undefined;
        if (!goalDependsOnScripts) {
          const info = getStaticGoalInfo(request);
          goal = info.goal;
          if (!staticGoalEmitted && info.chunk) {
            emitter.emitChunk(info.chunk);
            staticGoalEmitted = true;
          }
        }

        if (needsDepth2) {
          emitter.push();
          hasDepth2 = true;
          if (fullChunk) emitter.emitChunk(fullChunk);
          if (restrictToActiveScripts) emitter.emitChunk(buildScriptRestrictionChunk(activeScripts));
          if (goalDependsOnScripts) {
            const info = getDynamicGoalInfo(request, activeScripts);
            goal = info.goal;
            if (info.chunk) emitter.emitChunk(info.chunk);
          }
        }

        let savedFile: string | undefined;
        if (options.smtDir !== undefined) {
          const { chunks } = assembleFullChunks(
            request,
            withContracts,
            eCats,
            fCats,
            activeTokens,
            activeScripts,
            activeHyps,
            restrictToActiveScripts,
          );
          savedFile = writeQuery(
            `(set-logic QF_LIA)\n${combineSmtChunks(chunks)}\n(check-sat)\n(get-model)\n`,
            runLabel,
            options.smtDir,
          );
        }

        const smtBytes = emitter.takeSentBytes();
        const decision = await session.checkSat(options.timeoutMs);
        round += 1;
        const step = evaluateRoundDecision(decision, runLabel, smtBytes, modeLabel, fCats, goal, savedFile);
        if (step.done) return step.outcome;
        // If the worker died/timed out while widening a restricted slice, acquire a fresh worker on the outer loop.
        if (session.broken) return null;
      }
      return { verdict: 'unknown', reason: 'internal: exhausted consensus refinement rounds' };
    };
    while (round < maxRounds) {
      const outcome = await pool.withSession(runIncrementalSession);
      if (outcome !== null) return outcome;
    }
    return { verdict: 'unknown', reason: 'internal: exhausted consensus refinement rounds' };
  };

  return { decider: { decide, close }, log, close };
}

function buildGoalChunk(
  z3: Z3,
  goalTerm: Bool | undefined,
  markers: { name: string; marks: string; definition: Bool }[],
): SmtChunk {
  if (markers.length === 0) {
    return goalTerm ? toSmtChunk(z3, [goalTerm]) : { decls: new Map(), asserts: '', bytes: 0 };
  }
  const assertions: Bool[] = markers.map((m) => z3.Eq(z3.Bool.const(m.name), m.definition));
  assertions.push(
    goalTerm ??
      any(
        z3,
        markers.map((m) => z3.Bool.const(m.name)),
      ),
  );
  return toSmtChunk(z3, assertions);
}

function requiredContractOfPredicate(predicate: UtxoPredicate): string | undefined {
  if (predicate.op === 'on') return predicate.contract;
  if (predicate.op === 'and') {
    for (const arg of predicate.args) {
      const found = requiredContractOfPredicate(arg);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function tokenKey(tok: ConcreteImmutableToken): string {
  return `${tok.category}|${tok.commitment}|${tok.commitmentLength}|${tok.commitmentHead}`;
}

function declaredImmutableTokensByCategory(
  kinds: SystemKinds,
  universe: SystemUniverse,
): Map<number, ConcreteImmutableToken[]> {
  const byCat = new Map<number, ConcreteImmutableToken[]>();
  const seen = new Set<string>();
  for (const contract of kinds.contracts.values()) {
    for (const held of contract.holds) {
      if (held.capability !== 'none' || held.commitment?.exact === undefined) continue;
      const category = universe.categoryId(held.category);
      const bytes = hexToBytes(held.commitment.exact);
      const tok: ConcreteImmutableToken = {
        category,
        commitment: bytesToBigNum(bytes),
        commitmentLength: bytes.length,
        commitmentHead: bytes.length > 0 ? bytes[0] : 0,
      };
      const key = tokenKey(tok);
      if (seen.has(key)) continue;
      seen.add(key);
      const list = byCat.get(category) ?? [];
      list.push(tok);
      byCat.set(category, list);
    }
  }
  return byCat;
}

function formatStageLabel(
  baseMode: MatchMode,
  totalCategories: number,
  existsCats: number[],
  fullCats: number[],
  tokenCount: number,
  activeContracts: number,
  totalContracts: number,
  universe: SystemUniverse,
): string {
  if (baseMode === 'full') return 'full';
  const parts: string[] = [];
  if (activeContracts < totalContracts) parts.push(`c:${activeContracts}/${totalContracts}`);
  if (fullCats.length >= totalCategories) parts.push('full');
  else {
    if (existsCats.length > 0) parts.push(`ex:${existsCats.map((c) => universe.categoryName(c) ?? c).join('+')}`);
    if (tokenCount > 0) parts.push(`tok:${tokenCount}`);
    if (fullCats.length > 0) parts.push(`full:${fullCats.map((c) => universe.categoryName(c) ?? c).join('+')}`);
  }
  return parts.length > 0 ? parts.join(',') : baseMode;
}

function required<T>(map: Map<string, T>, id: string, what: string): T {
  const value = map.get(id);
  if (value === undefined) throw new Error(`internal: no ${what} ${id}`);
  return value;
}

// "The function runs, on a UTXO holding a token its contract declares": without the token, the solver could satisfy
// liveness with a look-alike UTXO the deployment never creates
function livenessTerms(
  z3: Z3,
  built: BuiltSystem,
  kinds: SystemKinds,
  universe: SystemUniverse,
  shape: 'declared' | 'any',
): Map<string, Bool> {
  const terms = new Map<string, Bool>();
  const names = [...new Set(built.sites.map((site) => site.name))];
  for (const name of names) {
    const sites = built.sites.filter((site) => site.name === name && site.paths > 0);
    const contract = kinds.contracts.get(sites[0]?.contract ?? name.split('.')[0]);
    const shapes = (contract?.holds ?? []).filter((held) => held.capability !== 'fungible').map(toPattern);
    const real: UtxoPredicate =
      shapes.length === 0 || shape === 'any' ? { op: 'true' } : and(on(contract?.name ?? ''), or(...shapes.map(token)));
    terms.set(
      name,
      any(
        z3,
        sites.map((site) =>
          all(z3, [z3.Bool.const(site.selector), encodePredicate(z3, built.tx.inputs[site.index], real, 'under', universe)]),
        ),
      ),
    );
  }
  return terms;
}

// ---- reading a model back ----

interface ModelReader {
  int(name: string): bigint;
  bool(name: string): boolean;
  /** Every integer whose name starts with the prefix, by the rest of its name. */
  withPrefix(prefix: string): Record<string, number>;
}

export function modelReader(model: Map<string, string>): ModelReader {
  return {
    int: (name) => BigInt(model.get(name) ?? '0'),
    bool: (name) => model.get(name) === 'true',
    withPrefix: (prefix) =>
      Object.fromEntries(
        [...model]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, value]) => [name.slice(prefix.length), Number(value)]),
      ),
  };
}

export function unmodelledRuns(built: BuiltSystem, reader: ModelReader): string[] {
  return built.sites
    .filter((site) => site.havoc !== undefined && reader.bool(site.selector))
    .map((site) => `${site.name} at input ${site.index} (${site.havoc})`);
}

export function readCounterexample(
  tx: SymbolicTx,
  built: BuiltSystem,
  universe: SystemUniverse,
  reader: ModelReader,
  goal: Goal,
): Counterexample {
  const field = (utxo: Utxo, key: keyof Utxo): bigint => reader.int(utxo[key].toString());
  const present = (utxo: Utxo): boolean => reader.bool(utxo.present.toString());
  const marked = new Set(goal.markers.filter((marker) => reader.bool(marker.name)).map((marker) => marker.marks));
  const inputs: CounterexampleInput[] = [];
  tx.inputs.forEach((utxo, index) => {
    if (!present(utxo)) return;
    const running = built.sites.filter((site) => site.index === index && reader.bool(site.selector));
    inputs.push({
      index,
      satoshis: field(utxo, 'value').toString(),
      lockedBy: scriptName(universe, Number(field(utxo, 'script'))),
      runs: running.map((site) => site.name),
      argumentLengths: Object.fromEntries(
        running.map((site) => [
          site.name,
          reader.withPrefix(`${tx.prefix}arglen.s${site.script}.f${site.abiIndex}.in${index}.`),
        ]),
      ),
      ...tokenOf(universe, utxo, field),
      outpoint: { tx: Number(field(utxo, 'outpointTx')), index: Number(field(utxo, 'outpointIndex')) },
    });
  });
  const outputs: CounterexampleOutput[] = [];
  tx.outputs.forEach((utxo, index) => {
    if (!present(utxo)) return;
    outputs.push({
      index,
      satoshis: field(utxo, 'value').toString(),
      lockedBy: scriptName(universe, Number(field(utxo, 'script'))),
      ...tokenOf(universe, utxo, field),
      ...(marked.has(`out${index}`) ? { violates: goal.target } : {}),
    });
  });
  const usedInputs = [...marked].filter((mark) => mark.startsWith('in'));
  const violation =
    usedInputs.length > 0
      ? `${goal.describe} (the token of ${usedInputs.join(', ')})`
      : `${goal.describe} (${[...marked].join(', ') || 'see outputs'})`;
  return {
    evidence: 'model',
    inputs,
    outputs,
    violation,
    note: 'a satisfying assignment of the model, not an executed transaction: values, amounts, signatures, hashes, time locks and commitment bytes beyond length and first byte are not part of it',
  };
}

function scriptName(universe: SystemUniverse, id: number): string {
  if (id === Script.BURN) return 'burn';
  return universe.contractName(id) ?? 'attacker';
}

function tokenOf(
  universe: SystemUniverse,
  utxo: Utxo,
  field: (utxo: Utxo, key: keyof Utxo) => bigint,
): { token?: ModelToken } {
  const categoryId = Number(field(utxo, 'category'));
  if (categoryId === NO_CATEGORY) return {};
  const capability = Number(field(utxo, 'capability'));
  const name =
    universe.categoryName(categoryId) ??
    (categoryId >= GENESIS_BASE
      ? `a category created in this transaction (#${categoryId})`
      : `another category (#${categoryId})`);
  const fungible = field(utxo, 'fts').toString();
  if (capability === Capability.NONE) return { token: { category: name, capability: 'fungible-only', fungible } };
  const capabilityName =
    capability === Capability.MINTING ? 'minting' : capability === Capability.MUTABLE ? 'mutable' : 'none';
  return {
    token: {
      category: name,
      capability: capabilityName,
      commitment: {
        length: Number(field(utxo, 'commitmentLength')),
        firstByte: Number(field(utxo, 'commitmentHead')),
        reading: field(utxo, 'commitment').toString(),
      },
      fungible,
    },
  };
}

function semaphore(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < limit) {
      active += 1;
    } else {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next();
      else active -= 1;
    }
  };
}
