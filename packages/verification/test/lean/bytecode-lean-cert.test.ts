// Zero-Z3-Trust Exact-Bytecode Regression Certification Tests (#509).
//
// Compiles the real 4-contract vault protocol (`Vault.cash`, `Proof.cash`, `Minter.cash`,
// `MintGuard.cash`) live with `cashc`, translates the compiled opcodes into Lean 4.20.0
// `CashTokens.VM.Op` lists, checks definitional equality (`rfl`) against the kernel-verified
// opcodes in `BytecodeCert.lean`, and machine-checks all 3 unbounded (`∀ n inputs, ∀ m outputs`)
// protocol theorems (authority confinement, single-use proof burn, full inductive closure
// `AllOutputsHonest`) over universal attacker unlocking stacks (`∃ unlock : List ByteVec`)
// directly from `CashVmKernel.EvalAccepts` with ZERO Z3 trust and ZERO `sorryAx`.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFile, compileString } from 'cashc';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import { bytecodeAsmToLeanOps, certifyBytecodeWithLean, generateLiveBytecodeCertLean } from '../../src/lean/bytecodeCert.js';
import {
  auditLeanAxioms,
  compileLeanModules,
  isLeanAvailable,
  resolveLeanBin,
  resolveLeanSourceDir,
} from '../../src/lean/leanRunner.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROTOCOL_DIR = path.resolve(HERE, '../../examples/vault-protocol');
const LEAN_BIN = resolveLeanBin();
const HAS_LEAN = isLeanAvailable(LEAN_BIN);

function loadLiveProtocol(): {
  mintGuard: Artifact;
  minter: Artifact;
  vault: Artifact;
  proof: Artifact;
  sources: { mintGuard: string; minter: string; vault: string; proof: string };
} {
  const mintGuardPath = path.join(PROTOCOL_DIR, 'MintGuard.cash');
  const minterPath = path.join(PROTOCOL_DIR, 'Minter.cash');
  const vaultPath = path.join(PROTOCOL_DIR, 'Vault.cash');
  const proofPath = path.join(PROTOCOL_DIR, 'Proof.cash');
  return {
    mintGuard: compileFile(mintGuardPath) as Artifact,
    minter: compileFile(minterPath) as Artifact,
    vault: compileFile(vaultPath) as Artifact,
    proof: compileFile(proofPath) as Artifact,
    sources: {
      mintGuard: fs.readFileSync(mintGuardPath, 'utf8'),
      minter: fs.readFileSync(minterPath, 'utf8'),
      vault: fs.readFileSync(vaultPath, 'utf8'),
      proof: fs.readFileSync(proofPath, 'utf8'),
    },
  };
}

describe('Zero-Z3-Trust Lean 4 Bytecode Translator', () => {
  it('translates all 4 live cashc-compiled contracts into exact CashVmKernel opcodes', () => {
    const proto = loadLiveProtocol();
    expect(bytecodeAsmToLeanOps(proto.vault.bytecode)).toHaveLength(18);
    expect(bytecodeAsmToLeanOps(proto.proof.bytecode)).toHaveLength(40);
    expect(bytecodeAsmToLeanOps(proto.minter.bytecode)).toHaveLength(64);
    expect(bytecodeAsmToLeanOps(proto.mintGuard.bytecode)).toHaveLength(94);

    const { source, opCounts } = generateLiveBytecodeCertLean('LiveVaultProto', {
      mintGuard: proto.mintGuard,
      minter: proto.minter,
      vault: proto.vault,
      proof: proto.proof,
    });
    expect(opCounts).toEqual({ Vault: 18, Proof: 40, Minter: 64, MintGuard: 94 });
    expect(source).toContain('def liveVaultOps : List Op :=');
    expect(source).toContain('def liveProofOps : List Op :=');
    expect(source).toContain('def liveMinterOps : List Op :=');
    expect(source).toContain('def liveMintGuardOps : List Op :=');
    expect(source).toContain('∃ unlock : List ByteVec');
    expect(source).toContain('.OP_BEGIN');
    expect(source).toContain('.OP_UNTIL');
    expect(source).toContain('.OP_PUSHBYTES [0x20]');
  });

  it('emits OP_DEFINE and OP_INVOKE verbatim without inlining functions', () => {
    const ops = bytecodeAsmToLeanOps('7693 OP_0 OP_DEFINE OP_5 OP_0 OP_INVOKE OP_10 OP_NUMEQUAL');
    expect(ops).toEqual([
      '.OP_PUSHBYTES [0x76, 0x93]',
      '.OP_0',
      '.OP_DEFINE',
      '.OP_5',
      '.OP_0',
      '.OP_INVOKE',
      '.OP_10',
      '.OP_NUMEQUAL',
    ]);
  });
});

describe.skipIf(!HAS_LEAN)('Zero-Z3-Trust End-to-End Lean 4.20.0 Bytecode Certification (#509)', () => {
  it('certifies all 4 live cashc-compiled contracts directly in Lean 4.20.0 with 0 Z3 trust, 0 sorryAx, and standard core axioms only', () => {
    const proto = loadLiveProtocol();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-bytecode-cert-'));
    try {
      const report = certifyBytecodeWithLean({
        systemName: 'LiveVaultProtocol',
        contracts: {
          mintGuard: proto.mintGuard,
          minter: proto.minter,
          vault: proto.vault,
          proof: proto.proof,
        },
        leanBin: LEAN_BIN,
        outDir,
      });

      expect(report.status).toBe('CERTIFIED');
      expect(report.zeroZ3Trust).toBe(true);
      expect(report.opCounts).toEqual({ Vault: 18, Proof: 40, Minter: 64, MintGuard: 94 });
      expect(report.sorryFree).toBe(true);
      expect(report.standardAxiomsOnly).toBe(true);
      expect(report.axiomsOutput).not.toContain('sorryAx');
      expect(report.axiomsOutput).not.toContain('trustCompiler');
      expect(report.axiomAudits).toHaveLength(10);

      for (const expected of [
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_vault_live_bytecode_sound',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_proof_live_bytecode_sound',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_minter_live_bytecode_sound',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_mintGuard_live_bytecode_sound',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_authority_confinement_from_bytecode_unbounded',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_single_use_proof_from_bytecode_unbounded',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_all_outputs_honest_from_bytecode_unbounded',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_vault_policy_forever',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_vault_never_leaks_forever',
        'CashTokens.LiveVaultProtocol.LiveVaultProtocol_vault_minter_cap_never_leaks_forever',
      ]) {
        expect(report.axiomAudits.some((a) => a.theorem === expected)).toBe(true);
      }

      const generated = fs.readFileSync(report.generatedCertPath, 'utf8');
      expect(generated).toContain('liveVaultOps');
      expect(generated).toContain('liveProofOps');
      expect(generated).toContain('liveMinterOps');
      expect(generated).toContain('liveMintGuardOps');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('negative control: Lean rejects live certification when Vault.cash is mutated (exact-bytecode regression check fails rfl against kernel-verified opcodes)', () => {
    const proto = loadLiveProtocol();
    const mutatedVault = compileString(
      proto.sources.vault.replace(
        'require(tx.outputs[i].lockingBytecode == tx.inputs[i].lockingBytecode);',
        '// MUTANT: dropped lockingBytecode check',
      ),
    ) as Artifact;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-bytecode-bad-vault-'));
    try {
      const report = certifyBytecodeWithLean({
        systemName: 'MutatedVaultProtocol',
        contracts: {
          mintGuard: proto.mintGuard,
          minter: proto.minter,
          vault: mutatedVault,
          proof: proto.proof,
        },
        leanBin: LEAN_BIN,
        outDir,
      });

      expect(report.status).toBe('REJECTED');
      expect(report.opCounts.Vault).toBeLessThan(18);
      expect(report.error).toContain('liveVaultOps = vaultCompiledOps');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('negative control: Lean rejects live certification when Proof.cash skips output 0 in its loop', () => {
    const proto = loadLiveProtocol();
    const mutatedProof = compileString(proto.sources.proof.replace('int k = 0;', 'int k = 1;')) as Artifact;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-bytecode-bad-proof-'));
    try {
      const report = certifyBytecodeWithLean({
        systemName: 'MutatedProofProtocol',
        contracts: {
          mintGuard: proto.mintGuard,
          minter: proto.minter,
          vault: proto.vault,
          proof: mutatedProof,
        },
        leanBin: LEAN_BIN,
        outDir,
      });

      expect(report.status).toBe('REJECTED');
      expect(report.error).toContain('liveProofOps = proofCompiledOps');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('negative control: Lean rejects live certification when Minter.cash omits MintGuard co-input check', () => {
    const proto = loadLiveProtocol();
    const mutatedMinter = compileString(
      proto.sources.minter.replace(
        'require(tx.inputs[0].lockingBytecode == mintGuardLock);',
        '// MUTANT: dropped MintGuard co-input check',
      ),
    ) as Artifact;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-bytecode-bad-minter-'));
    try {
      const report = certifyBytecodeWithLean({
        systemName: 'MutatedMinterProtocol',
        contracts: {
          mintGuard: proto.mintGuard,
          minter: mutatedMinter,
          vault: proto.vault,
          proof: proto.proof,
        },
        leanBin: LEAN_BIN,
        outDir,
      });

      expect(report.status).toBe('REJECTED');
      expect(report.error).toContain('liveMinterOps = minterCompiledOps');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('negative control: Lean rejects live certification when MintGuard.cash truncates its tail loop', () => {
    const proto = loadLiveProtocol();
    const mutatedGuard = compileString(
      proto.sources.mintGuard
        .replace('while (k < tx.outputs.length);', 'while (k < 4);')
        .replace('require(k == tx.outputs.length);', 'require(k >= 3);'),
    ) as Artifact;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-bytecode-bad-guard-'));
    try {
      const report = certifyBytecodeWithLean({
        systemName: 'MutatedGuardProtocol',
        contracts: {
          mintGuard: mutatedGuard,
          minter: proto.minter,
          vault: proto.vault,
          proof: proto.proof,
        },
        leanBin: LEAN_BIN,
        outDir,
      });

      expect(report.status).toBe('REJECTED');
      expect(report.error).toContain('liveMintGuardOps = mintGuardCompiledOps');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('verifies CashTokensLedger.lean and VmTacticsTest.lean with 0 sorryAx and standard Lean core axioms only', () => {
    const leanSrcDir = resolveLeanSourceDir('CashVmKernel.lean');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-ledger-tactics-'));
    try {
      compileLeanModules(['CashTokensModel', 'CashTokensLedger', 'CashVmKernel', 'VmTactics'], {
        leanBin: LEAN_BIN,
        srcDir: leanSrcDir,
        outDir,
      });

      const ledgerOut = execFileSync(LEAN_BIN, [path.join(leanSrcDir, 'CashTokensLedger.lean')], {
        cwd: leanSrcDir,
        env: { ...process.env, LEAN_PATH: outDir },
        encoding: 'utf8',
      });
      const ledgerAudit = auditLeanAxioms(ledgerOut, [
        'CashTokens.Ledger.ledger_step_preserves_policy',
        'CashTokens.Ledger.invariant_forever',
        'CashTokens.Ledger.never_leaks_forever',
        'CashTokens.Ledger.no_unauthorized_holder_forever',
      ]);
      expect(ledgerAudit.sorryFree).toBe(true);
      expect(ledgerAudit.standardAxiomsOnly).toBe(true);
      expect(ledgerAudit.missingTheorems).toEqual([]);
      expect(ledgerAudit.disallowedAxioms).toEqual([]);

      const tacticsOut = execFileSync(LEAN_BIN, [path.join(leanSrcDir, 'VmTacticsTest.lean')], {
        cwd: leanSrcDir,
        env: { ...process.env, LEAN_PATH: outDir },
        encoding: 'utf8',
      });
      const tacticsAudit = auditLeanAxioms(tacticsOut, [
        'CashTokens.VM.TacticsTest.define_invoke_authority_subroutine_sound',
        'CashTokens.VM.TacticsTest.mul_div_fee_floor_covenant_sound',
        'CashTokens.VM.TacticsTest.output_value_floor_loop_sound',
        'CashTokens.VM.TacticsTest.nonvacuity_define_invoke_authority_subroutine',
        'CashTokens.VM.TacticsTest.nonvacuity_mul_div_fee_floor_covenant',
        'CashTokens.VM.TacticsTest.nonvacuity_output_value_floor_loop',
      ]);
      expect(tacticsAudit.sorryFree).toBe(true);
      expect(tacticsAudit.standardAxiomsOnly).toBe(true);
      expect(tacticsAudit.missingTheorems).toEqual([]);
      expect(tacticsAudit.disallowedAxioms).toEqual([]);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 60_000);
});
