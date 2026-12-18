// Seam B: Bounded Z3 Local-Summary Discharge -> Unbounded Lean 4 (`∀ n, ∀ m`) Composition Pipeline.
//
// Scope & trust boundary:
// 1. Symbolically interprets each compiled CashScript contract's real BCH bytecode (`MintGuard`, `Minter`,
//    `Vault`, `Proof`) across all input slots and transaction sizes up to a *bounded* transaction window
//    (default `4×6` inputs/outputs).
// 2. Uses native Z3 to discharge each contract's compact local effect summary within that bound (with a
//    mandatory positive control preventing vacuous proofs). If ANY contract violates its local summary,
//    Z3 returns a counterexample and this pipeline REFUSES to emit a Lean certificate.
// 3. When all 4 bounded local summaries are Z3-proved, emits `GeneratedSpec.lean` carrying those local
//    effect specs, compiles & checks `CashTokensModel.lean`, `Proofs.lean`, and `GeneratedSpec.lean` in
//    Lean 4 to compose the unbounded (`∀ n inputs, ∀ m outputs`) cross-contract safety & inductive-closure
//    theorems, and strictly audits `#print axioms` against `ALLOWED_LEAN_AXIOMS` (`propext`,
//    `Classical.choice`, `Quot.sound` only — zero `sorryAx`, zero `Lean.trustCompiler`, zero custom axioms).
//
// Note: This pipeline works for general contracts (both stock `cashc` and `CashIR` v2) with Z3 discharging
// local bytecode effects up to `bound`. For zero-Z3-trust direct Lean 4 CashVM kernel verification of the
// exact reference vault-protocol opcodes (exact-bytecode regression certification), see `bytecodeCert.ts`.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { consensusRules } from '../engine/consensus.js';
import { Capability, Script, declareTx, type SymbolicTx, type Utxo } from '../engine/model.js';
import {
  ARG,
  argOfLength,
  interpret,
  seedCategory,
  seedOpaque,
  seedScript,
  seedSelector,
  type InterpretOptions,
  type InterpretStats,
  type Path,
  type SVal,
} from '../engine/script/interpreter.js';
import { Op, asmToScript, inlineFunctions, type Script as ScriptOps } from '../engine/script/script.js';
import type { Artifact } from '../engine/script/wholeSystem.js';
import { all, any, decideNative, getContext, newSolver, type Bool, type Z3 } from '../engine/z3.js';
import { DEFAULT_TIMEOUT_SECONDS } from '../verify/verify.js';
import {
  auditLeanAxioms,
  compileLeanModules,
  resolveLeanBin,
  resolveLeanSourceDir,
  type TheoremAxiomAudit,
} from './leanRunner.js';

const SYS_CAT = 1;
const PROOF_CAT = 2;

const SCRIPT_IDS = {
  MintGuard: Script.FIRST_CONTRACT,
  Minter: Script.FIRST_CONTRACT + 1,
  Vault: Script.FIRST_CONTRACT + 2,
  Proof: Script.FIRST_CONTRACT + 3,
} as const;

export type ProtocolRole = 'MintGuard' | 'Minter' | 'Vault' | 'Proof';

export interface LeanProtocolContracts {
  mintGuard: Artifact;
  minter: Artifact;
  vault: Artifact;
  proof: Artifact;
}

export interface DischargeAndExportLeanOptions {
  /** Lean module / namespace suffix (valid Lean identifier; default: `'VaultProtocol'`). */
  systemName?: string;
  /** The 4 compiled CashScript contract artifacts. */
  contracts: LeanProtocolContracts;
  /** Bounded transaction dimensions for Z3 local bytecode discharge (default: `{ inputs: 4, outputs: 6 }`). */
  bound?: { inputs: number; outputs: number };
  /** Path to native Z3 executable (defaults to `Z3_BIN` or `z3` on PATH). */
  z3?: string;
  /** Path to Lean 4 executable (defaults to `LEAN_BIN`, `~/.elan/bin/lean`, or `'lean'` on `PATH`). */
  leanBin?: string;
  /** Per-query Z3 timeout in seconds (default: `DEFAULT_TIMEOUT_SECONDS`). */
  timeoutSeconds?: number;
  /** Output directory for `GeneratedSpec.lean` and compiled `.olean` artifacts (defaults to a fresh temp dir). */
  outDir?: string;
}

export interface ContractDischargeResult {
  contract: ProtocolRole;
  status: 'PROVED' | 'COUNTEREXAMPLE' | 'VACUOUS' | 'UNKNOWN';
  positiveControl: 'REACHABLE' | 'VACUOUS' | 'UNKNOWN';
  paths: number;
  z3Ms: number;
  counterexample?: Record<string, string>;
  reason?: string;
}

export interface LeanCertificateResult {
  generatedSpecPath: string;
  outDir: string;
  theorems: string[];
  axiomAudits: TheoremAxiomAudit[];
  axiomsOutput: string;
  sorryFree: boolean;
  standardAxiomsOnly: boolean;
  leanMs: number;
}

export interface DischargeAndExportLeanReport {
  systemName: string;
  status: 'CERTIFIED' | 'REJECTED';
  /**
   * Explicit trust-boundary marker: Seam B discharges local contract effect summaries via bounded Z3 up to `z3Bound`
   * before composing them unboundedly (`∀ n, ∀ m`) in Lean 4 (unlike `certifyBytecodeWithLean`'s `zeroZ3Trust: true`).
   */
  boundedZ3Bridge: true;
  /** Bounded transaction dimensions `(nInputs × nOutputs)` used for Z3 local bytecode discharge. */
  z3Bound: { nInputs: number; nOutputs: number };
  bound: { inputs: number; outputs: number };
  discharges: ContractDischargeResult[];
  rejectedContracts: ProtocolRole[];
  lean: LeanCertificateResult | null;
  ms: number;
}

/**
 * Discharge all 4 protocol contracts' local effect summaries directly from compiled BCH bytecode using Z3,
 * and — ONLY if every summary is proved with a reachable positive control — emit and machine-check the unbounded
 * (`∀ n inputs, ∀ m outputs`) Lean 4 safety theorems.
 */
export async function dischargeAndExportLean(options: DischargeAndExportLeanOptions): Promise<DischargeAndExportLeanReport> {
  const started = Date.now();
  const systemName = options.systemName ?? 'VaultProtocol';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(systemName)) {
    throw new Error(`Invalid Lean systemName "${systemName}"`);
  }
  const bound = {
    inputs: Math.max(2, options.bound?.inputs ?? 4),
    outputs: Math.max(5, options.bound?.outputs ?? 6),
  };

  const z3 = await getContext();
  const solverOpts = {
    timeoutMs: (options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
    ...(options.z3 === undefined ? {} : { bin: options.z3 }),
  };

  const roles: Array<{ role: ProtocolRole; artifact: Artifact }> = [
    { role: 'MintGuard', artifact: options.contracts.mintGuard },
    { role: 'Minter', artifact: options.contracts.minter },
    { role: 'Vault', artifact: options.contracts.vault },
    { role: 'Proof', artifact: options.contracts.proof },
  ];

  const discharges: ContractDischargeResult[] = [];
  for (const { role, artifact } of roles) {
    discharges.push(await dischargeContractSummary(z3, role, artifact, bound, solverOpts));
  }

  const z3Bound = { nInputs: bound.inputs, nOutputs: bound.outputs };
  const rejectedContracts = discharges.filter((d) => d.status !== 'PROVED').map((d) => d.contract);
  if (rejectedContracts.length > 0) {
    return {
      systemName,
      status: 'REJECTED',
      boundedZ3Bridge: true,
      z3Bound,
      bound,
      discharges,
      rejectedContracts,
      lean: null,
      ms: Date.now() - started,
    };
  }

  const lean = emitAndCheckLean(
    systemName,
    options.contracts,
    bound,
    options.outDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cashscript-lean-')),
    resolveLeanBin(options.leanBin),
  );

  return {
    systemName,
    status: 'CERTIFIED',
    boundedZ3Bridge: true,
    z3Bound,
    bound,
    discharges,
    rejectedContracts: [],
    lean,
    ms: Date.now() - started,
  };
}

async function dischargeContractSummary(
  z3: Z3,
  role: ProtocolRole,
  artifact: Artifact,
  bound: { inputs: number; outputs: number },
  solverOpts: { timeoutMs: number; bin?: string },
): Promise<ContractDischargeResult> {
  const tx = declareTx(z3, bound.inputs, bound.outputs);
  const code = inlineFunctions(asmToScript(artifact.bytecode));
  const scriptId = SCRIPT_IDS[role];
  const seeds = resolveSeeds(artifact);

  const violationClauses: Bool[] = [];
  const reachableClauses: Bool[] = [];
  let totalPaths = 0;

  for (let activeIndex = 0; activeIndex < bound.inputs; activeIndex += 1) {
    for (let abiIndex = 0; abiIndex < artifact.abi.length; abiIndex += 1) {
      const fnAbi = artifact.abi[abiIndex];
      const argSlots = fnAbi.inputs.map((_input, k) => {
        const paramName = fnAbi.inputs[fnAbi.inputs.length - 1 - k].name;
        const len = z3.Int.const(`${tx.prefix}arglen.${role}.${fnAbi.name}.${activeIndex}.${paramName}`);
        const val = z3.Int.const(`${tx.prefix}argval.${role}.${fnAbi.name}.${activeIndex}.${paramName}`);
        return { len, val };
      });
      const initialStack: SVal[] = [
        ...fnAbi.inputs.map((_input, k) => (argSlots[k] ? argOfLength(argSlots[k].len, argSlots[k].val) : ARG)),
        ...(artifact.abi.length > 1 ? [seedSelector(abiIndex)] : []),
        ...seeds.slice().reverse(),
      ];

      const paths = interpretContractSite(z3, tx, code, activeIndex, initialStack, bound);
      totalPaths += paths.length;
      if (paths.length === 0) continue;

      const fnDisjuncts = paths.map((p) => {
        const argNonNeg = argSlots.map((a) => a.len.ge(0));
        return all(z3, [...argNonNeg, ...p.constraints]);
      });

      const runsAtIdx = z3.And(
        tx.inputs[activeIndex].present,
        tx.inputs[activeIndex].script.eq(scriptId),
        any(z3, fnDisjuncts),
      );
      reachableClauses.push(runsAtIdx);
      const summaryAtIdx = encodeLocalSummary(z3, tx, role, fnAbi.name, activeIndex);
      violationClauses.push(z3.And(runsAtIdx, z3.Not(summaryAtIdx)));
    }
  }

  const baseRules: Bool[] = [
    ...consensusRules(z3, tx, [SYS_CAT, PROOF_CAT]),
    ...tx.inputs.map((u) => z3.Not(u.script.eq(Script.BURN))),
  ];

  // Positive control: confirm the contract can actually accept at least one transaction.
  const posQuery = renderSmt(z3, [...baseRules, any(z3, reachableClauses)]);
  const posRes = await decideNative(posQuery, `lean-pos-${role}`, solverOpts);
  let totalZ3Ms = posRes.ms;

  if (posRes.verdict === 'unsat') {
    return {
      contract: role,
      status: 'VACUOUS',
      positiveControl: 'VACUOUS',
      paths: totalPaths,
      z3Ms: totalZ3Ms,
      reason: `${role} bytecode has no reachable accepting execution within bound`,
    };
  }
  if (posRes.verdict !== 'sat') {
    return {
      contract: role,
      status: 'UNKNOWN',
      positiveControl: 'UNKNOWN',
      paths: totalPaths,
      z3Ms: totalZ3Ms,
      reason: posRes.reason,
    };
  }

  // Discharge check: `baseRules ∧ ∃ idx, (runsAt(idx) ∧ ¬localSummary(idx))` must be UNSAT.
  const invQuery = renderSmt(z3, [...baseRules, any(z3, violationClauses)]);
  const invRes = await decideNative(invQuery, `lean-discharge-${role}`, solverOpts);
  totalZ3Ms += invRes.ms;

  if (invRes.verdict === 'unsat') {
    return {
      contract: role,
      status: 'PROVED',
      positiveControl: 'REACHABLE',
      paths: totalPaths,
      z3Ms: totalZ3Ms,
    };
  }

  if (invRes.verdict === 'sat') {
    return {
      contract: role,
      status: 'COUNTEREXAMPLE',
      positiveControl: 'REACHABLE',
      paths: totalPaths,
      z3Ms: totalZ3Ms,
      counterexample: Object.fromEntries(invRes.model.entries()),
      reason: `${role} bytecode violates its required Lean local effect summary`,
    };
  }

  return {
    contract: role,
    status: 'UNKNOWN',
    positiveControl: 'REACHABLE',
    paths: totalPaths,
    z3Ms: totalZ3Ms,
    reason: invRes.reason,
  };
}

function resolveSeeds(artifact: Artifact): SVal[] {
  return artifact.constructorInputs.map((param) => {
    const name = param.name.toLowerCase();
    if (name.includes('syscat')) return seedCategory(SYS_CAT);
    if (name.includes('proofcat')) return seedCategory(PROOF_CAT);
    if (name.includes('mintguard')) return seedScript(SCRIPT_IDS.MintGuard);
    if (name.includes('minter')) return seedScript(SCRIPT_IDS.Minter);
    if (name.includes('vault')) return seedScript(SCRIPT_IDS.Vault);
    if (name.includes('proof')) return seedScript(SCRIPT_IDS.Proof);
    return seedOpaque;
  });
}

function interpretContractSite(
  z3: Z3,
  tx: SymbolicTx,
  code: ScriptOps,
  activeIndex: number,
  initialStack: SVal[],
  bound: { inputs: number; outputs: number },
): Path[] {
  const makeOpts = (stats: InterpretStats): InterpretOptions => ({
    activeIndex,
    initialStack,
    stats,
    maxPaths: 1024,
  });

  const inputCounts = Array.from({ length: bound.inputs - activeIndex }, (_u, k) => activeIndex + k + 1);
  const outputCounts = Array.from({ length: bound.outputs + 1 }, (_u, k) => k);
  const strategies: Array<(s: InterpretStats) => Path[]> = [];

  // When a script inspects `tx.outputs.length`, iterate over every concrete outputCount so `do { ... } while` loops
  // unroll faithfully across every transaction size in `0 .. bound.outputs`.
  if (code.includes(Op.OP_TXOUTPUTCOUNT) && code.includes(Op.OP_TXINPUTCOUNT)) {
    strategies.push((s) =>
      inputCounts.flatMap((inputCount) =>
        outputCounts.flatMap((outputCount) => interpret(z3, tx, code, { ...makeOpts(s), inputCount, outputCount })),
      ),
    );
  } else if (code.includes(Op.OP_TXOUTPUTCOUNT)) {
    strategies.push((s) => outputCounts.flatMap((outputCount) => interpret(z3, tx, code, { ...makeOpts(s), outputCount })));
  } else if (code.includes(Op.OP_TXINPUTCOUNT)) {
    strategies.push((s) => inputCounts.flatMap((inputCount) => interpret(z3, tx, code, { ...makeOpts(s), inputCount })));
  } else {
    strategies.push((s) => interpret(z3, tx, code, makeOpts(s)));
  }

  const stats: InterpretStats = { maxOutputIndex: -1 };
  return strategies[0](stats);
}

function isAuthorityZ3(z3: Z3, u: Utxo, category: number): Bool {
  return z3.And(u.category.eq(category), z3.Or(u.capability.eq(Capability.MUTABLE), u.capability.eq(Capability.MINTING)));
}

function isMintingZ3(z3: Z3, u: Utxo, category: number): Bool {
  return z3.And(u.category.eq(category), u.capability.eq(Capability.MINTING));
}

function hasCategoryZ3(u: Utxo, category: number): Bool {
  return u.category.eq(category);
}

/**
 * Exact Z3 encoding of each contract's Lean local effect summary from `CashTokensModel.lean`:
 *  - `MintGuardEffect(sys, proof, tx, idx)`
 *  - `MinterEffect(sys, proof, tx, idx)`
 *  - `VaultEffect(sys, tx, idx)`
 *  - `ProofEffect(proof, tx, idx)`
 */
function encodeLocalSummary(z3: Z3, tx: SymbolicTx, role: ProtocolRole, fnName: string, idx: number): Bool {
  const modeAOutputs = (): Bool => {
    const clauses: Bool[] = [];
    if (tx.outputs[0]) {
      clauses.push(
        z3.Implies(
          tx.outputs[0].present,
          z3.And(
            tx.outputs[0].script.eq(SCRIPT_IDS.MintGuard),
            z3.Not(isMintingZ3(z3, tx.outputs[0], SYS_CAT)),
            z3.Not(hasCategoryZ3(tx.outputs[0], PROOF_CAT)),
          ),
        ),
      );
    }
    if (tx.outputs[1]) {
      clauses.push(
        z3.Implies(
          tx.outputs[1].present,
          z3.And(tx.outputs[1].script.eq(SCRIPT_IDS.Minter), z3.Not(hasCategoryZ3(tx.outputs[1], PROOF_CAT))),
        ),
      );
    }
    if (tx.outputs[2]) {
      clauses.push(
        z3.Implies(
          tx.outputs[2].present,
          z3.And(
            tx.outputs[2].script.eq(SCRIPT_IDS.Vault),
            z3.Not(isMintingZ3(z3, tx.outputs[2], SYS_CAT)),
            z3.Not(hasCategoryZ3(tx.outputs[2], PROOF_CAT)),
          ),
        ),
      );
    }
    for (let k = 3; k < tx.outputs.length; k += 1) {
      clauses.push(
        z3.Implies(
          tx.outputs[k].present,
          z3.And(z3.Not(hasCategoryZ3(tx.outputs[k], SYS_CAT)), z3.Not(hasCategoryZ3(tx.outputs[k], PROOF_CAT))),
        ),
      );
    }
    return all(z3, clauses);
  };

  switch (role) {
    case 'MintGuard': {
      const modeA = idx === 0 ? modeAOutputs() : z3.Bool.val(false);
      const modeB =
        idx < tx.outputs.length
          ? z3.And(
              tx.outputs[idx].present,
              isAuthorityZ3(z3, tx.outputs[idx], SYS_CAT),
              tx.outputs[idx].script.eq(SCRIPT_IDS.MintGuard),
            )
          : z3.Bool.val(false);
      // Discharge each MintGuard branch against its exact Lean disjunct so Mode B cannot mask a broken Mode A loop.
      if (fnName === 'authorizeMint') return modeA;
      if (fnName === 'preserve') return modeB;
      return z3.Or(modeA, modeB);
    }
    case 'Minter': {
      const guardInput = z3.And(
        tx.inputs[0].present,
        tx.inputs[0].script.eq(SCRIPT_IDS.MintGuard),
        isAuthorityZ3(z3, tx.inputs[0], SYS_CAT),
      );
      return z3.And(guardInput, modeAOutputs());
    }
    case 'Vault': {
      if (idx >= tx.outputs.length) return z3.Bool.val(false);
      return z3.And(
        tx.outputs[idx].present,
        isAuthorityZ3(z3, tx.outputs[idx], SYS_CAT),
        tx.outputs[idx].script.eq(SCRIPT_IDS.Vault),
      );
    }
    case 'Proof': {
      return all(
        z3,
        tx.outputs.map((o) => z3.Implies(o.present, z3.Not(hasCategoryZ3(o, PROOF_CAT)))),
      );
    }
  }
}

function renderSmt(z3: Z3, terms: Bool[]): string {
  const solver = newSolver(z3, 'QF_LIA');
  for (const term of terms) solver.add(term);
  return solver.toString();
}

/** Emit the Lean 4 certificate module from bounded Z3-discharged contract summaries. */
export function generateDischargedLeanSpec(
  systemName: string,
  contracts: LeanProtocolContracts,
  bound: { inputs: number; outputs: number } = { inputs: 4, outputs: 6 },
): string {
  const mintGuardFns = contracts.mintGuard.abi.map((f) => f.name).join(', ');
  const minterFns = contracts.minter.abi.map((f) => f.name).join(', ');
  const vaultFns = contracts.vault.abi.map((f) => f.name).join(', ');
  const proofFns = contracts.proof.abi.map((f) => f.name).join(', ');

  return `/-
  AUTO-GENERATED by @cashscript/verification (Seam B: Bounded Z3 Local Discharge -> Unbounded Lean 4 Composition)
  Source system: ${systemName}
  Trust boundary: boundedZ3Bridge = true (local contract effect summaries discharged by bounded Z3 up to ${bound.inputs} inputs x ${bound.outputs} outputs;
    unbounded ∀ n inputs, ∀ m outputs cross-contract composition is machine-checked in Lean 4.
    For zero-Z3-trust direct Lean 4 CashVM bytecode certification, see certifyBytecodeWithLean.)
  Discharged from compiled BCH bytecode via bounded Z3 (${bound.inputs}x${bound.outputs}):
    - ${contracts.mintGuard.contractName} (${mintGuardFns})
    - ${contracts.minter.contractName} (${minterFns})
    - ${contracts.vault.contractName} (${vaultFns})
    - ${contracts.proof.contractName} (${proofFns})
-/

import CashTokensModel
import Proofs

namespace CashTokens.${systemName}

def exported_MintGuardEffect (sys proof : Category) (tx : Tx) (idx : Nat) : Prop :=
  -- Z3-discharged from compiled ${contracts.mintGuard.contractName} bytecode
  (idx = 0 ∧
      (∀ o, tx.outputs[0]? = some o → o.script = .mintGuard ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
      (∀ o, tx.outputs[1]? = some o → o.script = .minter ∧ hasCategory proof o = false) ∧
      (∀ o, tx.outputs[2]? = some o → o.script = .vault ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
      (∀ k o, k ≥ 3 → tx.outputs[k]? = some o → hasCategory sys o = false ∧ hasCategory proof o = false))
  ∨
  (∃ o, tx.outputs[idx]? = some o ∧ isAuthority sys o = true ∧ o.script = .mintGuard)

def exported_MinterEffect (sys proof : Category) (tx : Tx) (_idx : Nat) : Prop :=
  -- Z3-discharged from compiled ${contracts.minter.contractName} bytecode
  ((∃ g, tx.inputs[0]? = some g ∧ g.script = .mintGuard ∧ isAuthority sys g = true) ∧
      (∀ o, tx.outputs[0]? = some o → o.script = .mintGuard ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
      (∀ o, tx.outputs[1]? = some o → o.script = .minter ∧ hasCategory proof o = false) ∧
      (∀ o, tx.outputs[2]? = some o → o.script = .vault ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
      (∀ k o, k ≥ 3 → tx.outputs[k]? = some o → hasCategory sys o = false ∧ hasCategory proof o = false))

def exported_VaultEffect (sys _proof : Category) (tx : Tx) (idx : Nat) : Prop :=
  -- Z3-discharged from compiled ${contracts.vault.contractName} bytecode
  (∃ o, tx.outputs[idx]? = some o ∧ isAuthority sys o = true ∧ o.script = .vault)

def exported_ProofEffect (_sys proof : Category) (tx : Tx) (_idx : Nat) : Prop :=
  -- Z3-discharged from compiled ${contracts.proof.contractName} bytecode
  ((∀ o, tx.outputs[0]? = some o → hasCategory proof o = false) ∧
      (∀ o, tx.outputs[1]? = some o → hasCategory proof o = false) ∧
      (∀ o, tx.outputs[2]? = some o → hasCategory proof o = false) ∧
      (∀ k o, k ≥ 3 → tx.outputs[k]? = some o → hasCategory proof o = false))

/-- Exported system-wide acceptance predicate for ${systemName}. -/
def ExportedAllContractsAccept (sys proof : Category) (tx : Tx) : Prop :=
  ∀ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u →
    match u.script with
    | .mintGuard => exported_MintGuardEffect sys proof tx idx
    | .minter => exported_MinterEffect sys proof tx idx
    | .vault => exported_VaultEffect sys proof tx idx
    | .proof => exported_ProofEffect sys proof tx idx
    | .external => True

/-- Bridge lemma: Z3-discharged ${systemName} local effects imply \`AllContractsAccept\`. -/
theorem exported_implies_model (sys proof : Category) (tx : Tx)
    (h : ExportedAllContractsAccept sys proof tx) :
    AllContractsAccept sys proof tx := by
  intro idx u hu
  have hEff := h idx u hu
  cases hs : u.script <;> simp [hs] at hEff ⊢
  · exact hEff
  · exact hEff
  · exact hEff
  · exact hEff

/-- Unbounded Theorem 1 for ${systemName}: ∀ n inputs, ∀ m outputs. -/
theorem ${systemName}_authority_confinement_unbounded
    (sys proof : Category) (tx : Tx)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : ExportedAllContractsAccept sys proof tx) :
    ∀ o ∈ tx.outputs, isAuthority sys o = true → isProtocolAuthorityScript o.script :=
  authority_confinement_unbounded sys proof tx hCons hHonest
    (exported_implies_model sys proof tx hAccept)

/-- Unbounded Theorem 2 for ${systemName}: ∀ n inputs, ∀ m outputs. -/
theorem ${systemName}_single_use_proof_consumed_unbounded
    (sys proof : Category) (tx : Tx)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : ExportedAllContractsAccept sys proof tx)
    (hProof  : ProofRuns tx) :
    ∀ o ∈ tx.outputs, hasCategory proof o = false :=
  single_use_proof_consumed_unbounded sys proof tx hCons hHonest
    (exported_implies_model sys proof tx hAccept) hProof

/-- Unbounded Theorem 3 for ${systemName}: full inductive closure (\`AllInputsHonest\` → \`AllOutputsHonest\`). -/
theorem ${systemName}_all_outputs_honest_unbounded
    (sys proof : Category) (tx : Tx)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : ExportedAllContractsAccept sys proof tx) :
    AllOutputsHonest sys proof tx :=
  all_outputs_honest_unbounded sys proof tx hCons hHonest
    (exported_implies_model sys proof tx hAccept)

#print axioms ${systemName}_authority_confinement_unbounded
#print axioms ${systemName}_single_use_proof_consumed_unbounded
#print axioms ${systemName}_all_outputs_honest_unbounded

end CashTokens.${systemName}
`;
}

function emitAndCheckLean(
  systemName: string,
  contracts: LeanProtocolContracts,
  bound: { inputs: number; outputs: number },
  outDir: string,
  leanBin: string,
): LeanCertificateResult {
  fs.mkdirSync(outDir, { recursive: true });
  const leanSrcDir = resolveLeanSourceDir('CashTokensModel.lean');
  const generatedSpecPath = path.join(outDir, 'GeneratedSpec.lean');

  const t0 = Date.now();
  compileLeanModules(['CashTokensModel', 'Proofs'], {
    leanBin,
    srcDir: leanSrcDir,
    outDir,
    copySources: true,
  });
  fs.writeFileSync(generatedSpecPath, generateDischargedLeanSpec(systemName, contracts, bound), 'utf8');

  const output = execFileSync(leanBin, [generatedSpecPath], {
    cwd: outDir,
    env: { ...process.env, LEAN_PATH: outDir },
    encoding: 'utf8',
  });
  const leanMs = Date.now() - t0;

  const axiomsOutput = output.trim();
  const theorems = [
    `CashTokens.${systemName}.${systemName}_authority_confinement_unbounded`,
    `CashTokens.${systemName}.${systemName}_single_use_proof_consumed_unbounded`,
    `CashTokens.${systemName}.${systemName}_all_outputs_honest_unbounded`,
  ];
  const audit = auditLeanAxioms(axiomsOutput, theorems);
  if (!audit.sorryFree || !audit.standardAxiomsOnly) {
    const disallowed = audit.disallowedAxioms.map((d) => `${d.theorem}:${d.axiom}`).join(', ');
    throw new Error(
      `Lean axiom audit failed (sorryFree=${audit.sorryFree}, standardAxiomsOnly=${audit.standardAxiomsOnly}, ` +
        `disallowed=[${disallowed}], missing=[${audit.missingTheorems.join(', ')}]):\n${axiomsOutput}`,
    );
  }

  return {
    generatedSpecPath,
    outDir,
    theorems,
    axiomAudits: audit.axiomAudits,
    axiomsOutput,
    sorryFree: audit.sorryFree,
    standardAxiomsOnly: audit.standardAxiomsOnly,
    leanMs,
  };
}
