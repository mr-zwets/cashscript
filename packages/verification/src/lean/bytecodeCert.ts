// Zero-Z3-Trust Exact-Bytecode Regression Certification Pipeline (Lean 4.20.0).
//
// Scope & trust boundary:
// Translates live `cashc`-compiled BCH bytecode directly into Lean 4 `CashTokens.VM.Op` lists
// (no Z3, no bounded unrolling, no `sorryAx`) and checks definitional equality (`rfl`) against the
// kernel-verified reference opcodes in `BytecodeCert.lean` — inheriting all machine-checked
// unbounded (`∀ n inputs, ∀ m outputs`) CashVM proofs:
//   - Per-contract unbounded bytecode soundness (`Vault`, `Proof`, `Minter`, `MintGuard`) quantified
//     over arbitrary attacker unlocking stacks (`∀ unlock : List ByteVec`),
//   - End-to-end unbounded protocol theorems directly from `CashVmKernel.EvalAccepts`:
//       1. `authority_confinement_from_bytecode_unbounded`  (∀ n inputs, ∀ m outputs)
//       2. `single_use_proof_from_bytecode_unbounded`       (∀ n inputs, ∀ m outputs)
//       3. `all_outputs_honest_from_bytecode_unbounded`     (full inductive closure `AllInputsHonest` → `AllOutputsHonest`)
//   - Strict `#print axioms` audit permitting ONLY standard Lean 4 core axioms
//     (`propext`, `Classical.choice`, `Quot.sound`) — rejecting `sorryAx`, `Lean.trustCompiler`, or custom axioms.
//
// Note: Because this pipeline proves `liveOps = certifiedOps` by `rfl`, it certifies exact bytecode
// regression parity against the kernel-verified vault-protocol opcodes (rejecting any mutation or
// different codegen layout). For general contract variants (e.g., `CashIR` v2), see `exportLean.ts`.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Op, asmToScript, opName, type Script } from '../engine/script/script.js';
import type { LeanProtocolContracts, ProtocolRole } from './exportLean.js';
import {
  auditLeanAxioms,
  compileLeanModules,
  resolveLeanBin,
  resolveLeanSourceDir,
  type TheoremAxiomAudit,
} from './leanRunner.js';

export type { TheoremAxiomAudit };

const LEAN_OPCODE_MAP = new Map<number, string>([
  [Op.OP_0, '.OP_0'],
  [Op.OP_1NEGATE, '.OP_1NEGATE'],
  [Op.OP_1, '.OP_1'],
  [Op.OP_2, '.OP_2'],
  [Op.OP_3, '.OP_3'],
  [Op.OP_4, '.OP_4'],
  [Op.OP_5, '.OP_5'],
  [Op.OP_6, '.OP_6'],
  [Op.OP_7, '.OP_7'],
  [Op.OP_8, '.OP_8'],
  [Op.OP_9, '.OP_9'],
  [Op.OP_10, '.OP_10'],
  [Op.OP_11, '.OP_11'],
  [Op.OP_12, '.OP_12'],
  [Op.OP_13, '.OP_13'],
  [Op.OP_14, '.OP_14'],
  [Op.OP_15, '.OP_15'],
  [Op.OP_16, '.OP_16'],
  [Op.OP_DUP, '.OP_DUP'],
  [Op.OP_DROP, '.OP_DROP'],
  [Op.OP_2DROP, '.OP_2DROP'],
  [Op.OP_SWAP, '.OP_SWAP'],
  [Op.OP_OVER, '.OP_OVER'],
  [Op.OP_ROT, '.OP_ROT'],
  [Op.OP_NIP, '.OP_NIP'],
  [Op.OP_TUCK, '.OP_TUCK'],
  [Op.OP_PICK, '.OP_PICK'],
  [Op.OP_ROLL, '.OP_ROLL'],
  [Op.OP_DEPTH, '.OP_DEPTH'],
  [Op.OP_TOALTSTACK, '.OP_TOALTSTACK'],
  [Op.OP_FROMALTSTACK, '.OP_FROMALTSTACK'],
  [Op.OP_CAT, '.OP_CAT'],
  [Op.OP_SPLIT, '.OP_SPLIT'],
  [Op.OP_NUM2BIN, '.OP_NUM2BIN'],
  [Op.OP_BIN2NUM, '.OP_BIN2NUM'],
  [Op.OP_SIZE, '.OP_SIZE'],
  [Op.OP_REVERSEBYTES, '.OP_REVERSEBYTES'],
  [Op.OP_INVERT, '.OP_INVERT'],
  [Op.OP_AND, '.OP_AND'],
  [Op.OP_OR, '.OP_OR'],
  [Op.OP_XOR, '.OP_XOR'],
  [Op.OP_LSHIFTNUM, '.OP_LSHIFTNUM'],
  [Op.OP_RSHIFTNUM, '.OP_RSHIFTNUM'],
  [Op.OP_LSHIFTBIN, '.OP_LSHIFTBIN'],
  [Op.OP_RSHIFTBIN, '.OP_RSHIFTBIN'],
  [Op.OP_1ADD, '.OP_1ADD'],
  [Op.OP_1SUB, '.OP_1SUB'],
  [Op.OP_NEGATE, '.OP_NEGATE'],
  [Op.OP_ABS, '.OP_ABS'],
  [Op.OP_ADD, '.OP_ADD'],
  [Op.OP_SUB, '.OP_SUB'],
  [Op.OP_MUL, '.OP_MUL'],
  [Op.OP_DIV, '.OP_DIV'],
  [Op.OP_MOD, '.OP_MOD'],
  [Op.OP_MIN, '.OP_MIN'],
  [Op.OP_MAX, '.OP_MAX'],
  [Op.OP_WITHIN, '.OP_WITHIN'],
  [Op.OP_NOT, '.OP_NOT'],
  [Op.OP_0NOTEQUAL, '.OP_0NOTEQUAL'],
  [Op.OP_BOOLAND, '.OP_BOOLAND'],
  [Op.OP_BOOLOR, '.OP_BOOLOR'],
  [Op.OP_EQUAL, '.OP_EQUAL'],
  [Op.OP_EQUALVERIFY, '.OP_EQUALVERIFY'],
  [Op.OP_NUMEQUAL, '.OP_NUMEQUAL'],
  [Op.OP_NUMEQUALVERIFY, '.OP_NUMEQUALVERIFY'],
  [Op.OP_NUMNOTEQUAL, '.OP_NUMNOTEQUAL'],
  [Op.OP_LESSTHAN, '.OP_LESSTHAN'],
  [Op.OP_GREATERTHAN, '.OP_GREATERTHAN'],
  [Op.OP_LESSTHANOREQUAL, '.OP_LESSTHANOREQUAL'],
  [Op.OP_GREATERTHANOREQUAL, '.OP_GREATERTHANOREQUAL'],
  [Op.OP_VERIFY, '.OP_VERIFY'],
  [Op.OP_INPUTINDEX, '.OP_INPUTINDEX'],
  [Op.OP_TXVERSION, '.OP_TXVERSION'],
  [Op.OP_TXINPUTCOUNT, '.OP_TXINPUTCOUNT'],
  [Op.OP_TXOUTPUTCOUNT, '.OP_TXOUTPUTCOUNT'],
  [Op.OP_TXLOCKTIME, '.OP_TXLOCKTIME'],
  [Op.OP_UTXOVALUE, '.OP_UTXOVALUE'],
  [Op.OP_UTXOBYTECODE, '.OP_UTXOBYTECODE'],
  [Op.OP_OUTPOINTTXHASH, '.OP_OUTPOINTTXHASH'],
  [Op.OP_OUTPOINTINDEX, '.OP_OUTPOINTINDEX'],
  [Op.OP_INPUTSEQUENCENUMBER, '.OP_INPUTSEQUENCENUMBER'],
  [Op.OP_OUTPUTVALUE, '.OP_OUTPUTVALUE'],
  [Op.OP_OUTPUTBYTECODE, '.OP_OUTPUTBYTECODE'],
  [Op.OP_UTXOTOKENCATEGORY, '.OP_UTXOTOKENCATEGORY'],
  [Op.OP_UTXOTOKENCOMMITMENT, '.OP_UTXOTOKENCOMMITMENT'],
  [Op.OP_UTXOTOKENAMOUNT, '.OP_UTXOTOKENAMOUNT'],
  [Op.OP_OUTPUTTOKENCATEGORY, '.OP_OUTPUTTOKENCATEGORY'],
  [Op.OP_OUTPUTTOKENCOMMITMENT, '.OP_OUTPUTTOKENCOMMITMENT'],
  [Op.OP_OUTPUTTOKENAMOUNT, '.OP_OUTPUTTOKENAMOUNT'],
  [Op.OP_DEFINE, '.OP_DEFINE'],
  [Op.OP_INVOKE, '.OP_INVOKE'],
  [Op.OP_IF, '.OP_IF'],
  [Op.OP_NOTIF, '.OP_NOTIF'],
  [Op.OP_ELSE, '.OP_ELSE'],
  [Op.OP_ENDIF, '.OP_ENDIF'],
  [Op.OP_BEGIN, '.OP_BEGIN'],
  [Op.OP_UNTIL, '.OP_UNTIL'],
]);

export interface CertifyBytecodeLeanOptions {
  /** Valid Lean module/namespace identifier (default: `'LiveVaultProtocol'`). */
  systemName?: string;
  /** Live `cashc`-compiled contract artifacts. */
  contracts: LeanProtocolContracts;
  /** Path to Lean 4 executable (defaults to `LEAN_BIN`, `~/.elan/bin/lean`, or `'lean'` on `PATH`). */
  leanBin?: string;
  /** Directory to write Lean sources and `.olean` artifacts (defaults to a fresh temp dir). */
  outDir?: string;
}

export interface CertifyBytecodeLeanReport {
  systemName: string;
  status: 'CERTIFIED' | 'REJECTED';
  zeroZ3Trust: true;
  opCounts: Record<ProtocolRole, number>;
  generatedCertPath: string;
  outDir: string;
  theorems: string[];
  axiomAudits: TheoremAxiomAudit[];
  axiomsOutput: string;
  sorryFree: boolean;
  standardAxiomsOnly: boolean;
  leanMs: number;
  error?: string;
}

/**
 * Translate a `cashc` bytecode ASM string into exact Lean 4 `CashTokens.VM.Op` literals.
 * Throws if the bytecode contains an opcode outside `CashVmKernel.Op`.
 */
export function bytecodeAsmToLeanOps(bytecode: string): string[] {
  const script: Script = asmToScript(bytecode);
  return script.map((item) => {
    if (item instanceof Uint8Array) {
      if (item.length === 0) return '.OP_0';
      const hexBytes = Array.from(item, (b) => `0x${b.toString(16).padStart(2, '0')}`).join(', ');
      return `.OP_PUSHBYTES [${hexBytes}]`;
    }
    const leanOp = LEAN_OPCODE_MAP.get(item);
    if (!leanOp) {
      throw new Error(`Unsupported CashVM opcode in Lean bytecode certification: ${opName(item)} (0x${item.toString(16)})`);
    }
    return leanOp;
  });
}

function formatLeanOpList(ops: string[]): string {
  const lines: string[] = [];
  for (let i = 0; i < ops.length; i += 8) {
    lines.push(`    ${ops.slice(i, i + 8).join(', ')}`);
  }
  return `[\n${lines.join(',\n')}\n  ]`;
}

/**
 * Generate a live Lean 4.20.0 certificate module embedding the exact `cashc`-compiled
 * opcodes for all 4 contracts and proving both end-to-end unbounded protocol safety theorems
 * directly from `CashVmKernel.EvalAccepts` with ZERO Z3 trust.
 */
export function generateLiveBytecodeCertLean(
  systemName: string,
  contracts: LeanProtocolContracts,
): {
  source: string;
  opCounts: Record<ProtocolRole, number>;
} {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(systemName)) {
    throw new Error(`Invalid Lean systemName "${systemName}"`);
  }

  const vaultOps = bytecodeAsmToLeanOps(contracts.vault.bytecode);
  const proofOps = bytecodeAsmToLeanOps(contracts.proof.bytecode);
  const minterOps = bytecodeAsmToLeanOps(contracts.minter.bytecode);
  const mintGuardOps = bytecodeAsmToLeanOps(contracts.mintGuard.bytecode);

  const source = `/-
  AUTO-GENERATED by @cashscript/verification (Zero-Z3-Trust Direct Lean 4 Bytecode Certification)
  Source system: ${systemName}
  Live \`cashc\`-compiled bytecode embedded verbatim:
    - ${contracts.vault.contractName}: ${vaultOps.length} ops
    - ${contracts.proof.contractName}: ${proofOps.length} ops
    - ${contracts.minter.contractName}: ${minterOps.length} ops
    - ${contracts.mintGuard.contractName}: ${mintGuardOps.length} ops
-/

import CashTokensModel
import CashTokensLedger
import Proofs
import CashVmKernel
import VmTactics
import BytecodeCert

namespace CashTokens.${systemName}

open CashTokens
open CashTokens.Ledger
open CashTokens.VM
open CashTokens.BytecodeCert

/-- Live \`cashc\`-compiled bytecode of \`${contracts.vault.contractName}\` (${vaultOps.length} ops). -/
def liveVaultOps : List Op :=
  ${formatLeanOpList(vaultOps)}

/-- Live \`cashc\`-compiled bytecode of \`${contracts.proof.contractName}\` (${proofOps.length} ops). -/
def liveProofOps : List Op :=
  ${formatLeanOpList(proofOps)}

/-- Live \`cashc\`-compiled bytecode of \`${contracts.minter.contractName}\` (${minterOps.length} ops). -/
def liveMinterOps : List Op :=
  ${formatLeanOpList(minterOps)}

/-- Live \`cashc\`-compiled bytecode of \`${contracts.mintGuard.contractName}\` (${mintGuardOps.length} ops). -/
def liveMintGuardOps : List Op :=
  ${formatLeanOpList(mintGuardOps)}

/-- Live bytecode-level acceptance predicate over the verbatim \`cashc\`-compiled opcodes
    with universal attacker unlocking stacks \`unlock : List ByteVec\`. -/
def LiveAllBytecodeAccepts (enc : TxEncoding) (sys proof : Category) (tx : Tx) : Prop :=
  ∀ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u →
    match u.script with
    | .mintGuard =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx liveMintGuardOps
          ([enc.catBytes sys, enc.scriptBytes .minter, enc.scriptBytes .vault] ++ unlock)
    | .minter =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx liveMinterOps
          ([enc.catBytes sys, enc.scriptBytes .mintGuard, enc.scriptBytes .vault] ++ unlock)
    | .vault =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx liveVaultOps ([enc.catBytes sys] ++ unlock)
    | .proof =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx liveProofOps ([enc.catBytes proof] ++ unlock)
    | .external => True

theorem ${systemName}_vault_live_bytecode_sound
    (enc : TxEncoding) (sys : Category) (tx : Tx) (i : Nat) (u : Utxo)
    (unlock : List ByteVec)
    (hSysInj : enc.catInjectiveAt sys)
    (hIn     : tx.inputs[i]? = some u)
    (hScript : u.script = .vault)
    (hAccept : EvalAccepts enc tx i liveVaultOps ([enc.catBytes sys] ++ unlock)) :
    VaultEffect sys tx i := by
  have heq : liveVaultOps = vaultCompiledOps := rfl
  rw [heq] at hAccept
  exact vault_bytecode_sound_unbounded enc sys tx i u unlock hSysInj hIn hScript hAccept

theorem ${systemName}_proof_live_bytecode_sound
    (enc : TxEncoding) (proof : Category) (tx : Tx) (i : Nat)
    (unlock : List ByteVec)
    (hAccept : EvalAccepts enc tx i liveProofOps ([enc.catBytes proof] ++ unlock)) :
    ProofEffect proof tx i := by
  have heq : liveProofOps = proofCompiledOps := rfl
  rw [heq] at hAccept
  exact proof_bytecode_sound_unbounded enc proof tx i unlock hAccept

theorem ${systemName}_minter_live_bytecode_sound
    (enc : TxEncoding) (sys proof : Category) (tx : Tx) (i : Nat) (u : Utxo)
    (unlock : List ByteVec)
    (hDistinct : sys ≠ proof)
    (hSysInj   : enc.catInjectiveAt sys)
    (hIn       : tx.inputs[i]? = some u)
    (hScript   : u.script = .minter)
    (hAccept   : EvalAccepts enc tx i liveMinterOps
                   ([enc.catBytes sys, enc.scriptBytes .mintGuard, enc.scriptBytes .vault] ++ unlock)) :
    MinterEffect sys proof tx i := by
  have heq : liveMinterOps = minterCompiledOps := rfl
  rw [heq] at hAccept
  exact minter_bytecode_sound_unbounded enc sys proof tx i u unlock hDistinct hSysInj hIn hScript hAccept

theorem ${systemName}_mintGuard_live_bytecode_sound
    (enc : TxEncoding) (sys proof : Category) (tx : Tx) (i : Nat) (u : Utxo)
    (unlock : List ByteVec)
    (hDistinct : sys ≠ proof)
    (hSysInj   : enc.catInjectiveAt sys)
    (hIn       : tx.inputs[i]? = some u)
    (hScript   : u.script = .mintGuard)
    (hAccept   : EvalAccepts enc tx i liveMintGuardOps
                   ([enc.catBytes sys, enc.scriptBytes .minter, enc.scriptBytes .vault] ++ unlock)) :
    MintGuardEffect sys proof tx i := by
  have heq : liveMintGuardOps = mintGuardCompiledOps := rfl
  rw [heq] at hAccept
  exact mintGuard_bytecode_sound_unbounded enc sys proof tx i u unlock hDistinct hSysInj hIn hScript hAccept

private theorem liveAccepts_eq_certified (enc : TxEncoding) (sys proof : Category) (tx : Tx) :
    LiveAllBytecodeAccepts enc sys proof tx → AllBytecodeAccepts enc sys proof tx := by
  have h1 : liveMintGuardOps = mintGuardCompiledOps := rfl
  have h2 : liveMinterOps = minterCompiledOps := rfl
  have h3 : liveVaultOps = vaultCompiledOps := rfl
  have h4 : liveProofOps = proofCompiledOps := rfl
  intro h idx u hu
  have hRun := h idx u hu
  cases hs : u.script <;> simp only [hs] at hRun ⊢
  · rw [← h1]; exact hRun
  · rw [← h2]; exact hRun
  · rw [← h3]; exact hRun
  · rw [← h4]; exact hRun

/-- End-to-end ZERO-Z3-TRUST unbounded Theorem 1 directly from live \`cashc\` bytecode. -/
theorem ${systemName}_authority_confinement_from_bytecode_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx)
    (hSysInj : enc.catInjectiveAt sys)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : LiveAllBytecodeAccepts enc sys proof tx) :
    ∀ o ∈ tx.outputs, isAuthority sys o = true → isProtocolAuthorityScript o.script :=
  authority_confinement_from_bytecode_unbounded enc sys proof tx hSysInj hCons hHonest
    (liveAccepts_eq_certified enc sys proof tx hAccept)

/-- End-to-end ZERO-Z3-TRUST unbounded Theorem 2 directly from live \`cashc\` bytecode. -/
theorem ${systemName}_single_use_proof_from_bytecode_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx)
    (hSysInj : enc.catInjectiveAt sys)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : LiveAllBytecodeAccepts enc sys proof tx)
    (hProof  : ProofRuns tx) :
    ∀ o ∈ tx.outputs, hasCategory proof o = false :=
  single_use_proof_from_bytecode_unbounded enc sys proof tx hSysInj hCons hHonest
    (liveAccepts_eq_certified enc sys proof tx hAccept) hProof

/-- End-to-end ZERO-Z3-TRUST unbounded Theorem 3 directly from live \`cashc\` bytecode:
    full inductive closure (\`AllInputsHonest\` → \`AllOutputsHonest\`). -/
theorem ${systemName}_all_outputs_honest_from_bytecode_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx)
    (hSysInj : enc.catInjectiveAt sys)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : LiveAllBytecodeAccepts enc sys proof tx) :
    AllOutputsHonest sys proof tx :=
  all_outputs_honest_from_bytecode_unbounded enc sys proof tx hSysInj hCons hHonest
    (liveAccepts_eq_certified enc sys proof tx hAccept)

/-- Live multi-transaction ledger validity predicate directly over verbatim \`cashc\` bytecodes. -/
def LiveVaultValidBytecodeTx (enc : TxEncoding) (sys proof : Category)
    (ltx : LedgerTx ScriptKind Category) : Prop :=
  ∃ tx : Tx, toLedgerTx tx = ltx ∧ ValidConsensus sys proof tx ∧ LiveAllBytecodeAccepts enc sys proof tx

private theorem liveChain_to_certifiedChain (enc : TxEncoding) (sys proof : Category)
    {txs : List (LedgerTx ScriptKind Category)} {genesis final : LedgerState ScriptKind Category}
    (hChain : LedgerChain (LiveVaultValidBytecodeTx enc sys proof) txs genesis final) :
    LedgerChain (VaultValidBytecodeTx enc sys proof) txs genesis final := by
  induction hChain with
  | nil s => exact LedgerChain.nil s
  | cons hStep _ ih =>
    obtain ⟨tx, hProj, hCons, hLive⟩ := hStep.validTx
    exact LedgerChain.cons
      ⟨⟨tx, hProj, hCons, liveAccepts_eq_certified enc sys proof tx hLive⟩, hStep.transition⟩
      ih

/-- End-to-end ZERO-Z3-TRUST multi-transaction unbounded Theorem 4 directly from live \`cashc\` bytecode:
    full honesty policy holds for every UTXO after ANY transaction chain! -/
theorem ${systemName}_vault_policy_forever
    (enc : TxEncoding) (sys proof : Category)
    (hSysInj : enc.catInjectiveAt sys)
    (txs : List (LedgerTx ScriptKind Category))
    {genesis final : LedgerState ScriptKind Category}
    (hGenesis : AllSatisfy (vaultHonestyPolicy sys proof) genesis)
    (hChain : LedgerChain (LiveVaultValidBytecodeTx enc sys proof) txs genesis final) :
    AllSatisfy (vaultHonestyPolicy sys proof) final :=
  vault_policy_forever enc sys proof hSysInj txs hGenesis
    (liveChain_to_certifiedChain enc sys proof hChain)

/-- End-to-end ZERO-Z3-TRUST multi-transaction unbounded Theorem 5 directly from live \`cashc\` bytecode:
    no \`sys\` authority can EVER leak to an unauthorized script across ANY transaction chain! -/
theorem ${systemName}_vault_never_leaks_forever
    (enc : TxEncoding) (sys proof : Category)
    (hSysInj : enc.catInjectiveAt sys)
    (txs : List (LedgerTx ScriptKind Category))
    {genesis final : LedgerState ScriptKind Category}
    (hGenesis : AllSatisfy (vaultHonestyPolicy sys proof) genesis)
    (hChain : LedgerChain (LiveVaultValidBytecodeTx enc sys proof) txs genesis final) :
    ¬ ∃ u ∈ final, HoldsPrivileged sys isAuthorityCap u ∧ ¬ isProtocolAuthorityScript u.script :=
  vault_never_leaks_forever enc sys proof hSysInj txs hGenesis
    (liveChain_to_certifiedChain enc sys proof hChain)

/-- End-to-end ZERO-Z3-TRUST multi-transaction unbounded Theorem 6 directly from live \`cashc\` bytecode:
    no \`sys\` minting capability can EVER appear on a non-\`.minter\` script across ANY transaction chain! -/
theorem ${systemName}_vault_minter_cap_never_leaks_forever
    (enc : TxEncoding) (sys proof : Category)
    (hSysInj : enc.catInjectiveAt sys)
    (txs : List (LedgerTx ScriptKind Category))
    {genesis final : LedgerState ScriptKind Category}
    (hGenesis : AllSatisfy (vaultHonestyPolicy sys proof) genesis)
    (hChain : LedgerChain (LiveVaultValidBytecodeTx enc sys proof) txs genesis final) :
    ¬ ∃ u ∈ final, HoldsPrivileged sys isMintingCap u ∧ u.script ≠ .minter :=
  vault_minter_cap_never_leaks_forever enc sys proof hSysInj txs hGenesis
    (liveChain_to_certifiedChain enc sys proof hChain)

#print axioms ${systemName}_vault_live_bytecode_sound
#print axioms ${systemName}_proof_live_bytecode_sound
#print axioms ${systemName}_minter_live_bytecode_sound
#print axioms ${systemName}_mintGuard_live_bytecode_sound
#print axioms ${systemName}_authority_confinement_from_bytecode_unbounded
#print axioms ${systemName}_single_use_proof_from_bytecode_unbounded
#print axioms ${systemName}_all_outputs_honest_from_bytecode_unbounded
#print axioms ${systemName}_vault_policy_forever
#print axioms ${systemName}_vault_never_leaks_forever
#print axioms ${systemName}_vault_minter_cap_never_leaks_forever

end CashTokens.${systemName}
`;

  return {
    source,
    opCounts: {
      Vault: vaultOps.length,
      Proof: proofOps.length,
      Minter: minterOps.length,
      MintGuard: mintGuardOps.length,
    },
  };
}

/**
 * Compile and machine-check all 4 live `cashc`-compiled contracts directly in pure Lean 4.20.0
 * (ZERO Z3 trust, ZERO `sorryAx`, unbounded `∀ n inputs, ∀ m outputs`).
 */
export function certifyBytecodeWithLean(options: CertifyBytecodeLeanOptions): CertifyBytecodeLeanReport {
  const systemName = options.systemName ?? 'LiveVaultProtocol';
  const leanBin = resolveLeanBin(options.leanBin);
  const outDir = options.outDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cashscript-lean-bytecode-'));
  fs.mkdirSync(outDir, { recursive: true });

  const leanSrcDir = resolveLeanSourceDir('CashVmKernel.lean');
  const baseModules = [
    'CashTokensModel',
    'CashTokensLedger',
    'Proofs',
    'CashVmKernel',
    'VmTactics',
    'BytecodeCert',
  ] as const;

  const { source, opCounts } = generateLiveBytecodeCertLean(systemName, options.contracts);
  const generatedCertPath = path.join(outDir, 'GeneratedBytecodeCert.lean');
  fs.writeFileSync(generatedCertPath, source, 'utf8');

  const expectedTheorems = [
    `CashTokens.${systemName}.${systemName}_vault_live_bytecode_sound`,
    `CashTokens.${systemName}.${systemName}_proof_live_bytecode_sound`,
    `CashTokens.${systemName}.${systemName}_minter_live_bytecode_sound`,
    `CashTokens.${systemName}.${systemName}_mintGuard_live_bytecode_sound`,
    `CashTokens.${systemName}.${systemName}_authority_confinement_from_bytecode_unbounded`,
    `CashTokens.${systemName}.${systemName}_single_use_proof_from_bytecode_unbounded`,
    `CashTokens.${systemName}.${systemName}_all_outputs_honest_from_bytecode_unbounded`,
    `CashTokens.${systemName}.${systemName}_vault_policy_forever`,
    `CashTokens.${systemName}.${systemName}_vault_never_leaks_forever`,
    `CashTokens.${systemName}.${systemName}_vault_minter_cap_never_leaks_forever`,
  ];

  const t0 = Date.now();
  const leanEnv = { ...process.env, LEAN_PATH: outDir };
  try {
    compileLeanModules(baseModules, {
      leanBin,
      srcDir: leanSrcDir,
      outDir,
      copySources: true,
    });
    const output = execFileSync(leanBin, [generatedCertPath], {
      cwd: outDir,
      env: leanEnv,
      encoding: 'utf8',
    });
    const leanMs = Date.now() - t0;
    const axiomsOutput = output.trim();
    const audit = auditLeanAxioms(axiomsOutput, expectedTheorems);

    if (!audit.sorryFree || !audit.standardAxiomsOnly || audit.missingTheorems.length > 0) {
      return {
        systemName,
        status: 'REJECTED',
        zeroZ3Trust: true,
        opCounts,
        generatedCertPath,
        outDir,
        theorems: expectedTheorems,
        axiomAudits: audit.axiomAudits,
        axiomsOutput,
        sorryFree: audit.sorryFree,
        standardAxiomsOnly: audit.standardAxiomsOnly,
        leanMs,
        error: `Lean axiom audit failed (sorryFree=${audit.sorryFree}, standardAxiomsOnly=${audit.standardAxiomsOnly}, missing=${audit.missingTheorems.join(',')})`,
      };
    }

    return {
      systemName,
      status: 'CERTIFIED',
      zeroZ3Trust: true,
      opCounts,
      generatedCertPath,
      outDir,
      theorems: expectedTheorems,
      axiomAudits: audit.axiomAudits,
      axiomsOutput,
      sorryFree: audit.sorryFree,
      standardAxiomsOnly: audit.standardAxiomsOnly,
      leanMs,
    };
  } catch (err) {
    const leanMs = Date.now() - t0;
    const execErr = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const detail = [execErr.stdout?.toString(), execErr.stderr?.toString(), execErr.message]
      .filter(Boolean)
      .join('\n')
      .trim();
    return {
      systemName,
      status: 'REJECTED',
      zeroZ3Trust: true,
      opCounts,
      generatedCertPath,
      outDir,
      theorems: expectedTheorems,
      axiomAudits: [],
      axiomsOutput: '',
      sorryFree: false,
      standardAxiomsOnly: false,
      leanMs,
      error: detail,
    };
  }
}
