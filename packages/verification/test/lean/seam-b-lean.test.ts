// Seam B end-to-end tests: real CashScript 4-contract protocol -> Z3 bytecode discharge ->
// Lean 4.20.0 machine-checked unbounded (`∀ n inputs, ∀ m outputs`) proofs with 0 `sorryAx`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFile, compileString } from 'cashc';
import { dischargeAndExportLean } from '../../src/index.js';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import { isLeanAvailable, resolveLeanBin } from '../../src/lean/leanRunner.js';
import { Z3_BIN } from '../support/corpus.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROTOCOL_DIR = path.resolve(HERE, '../../examples/vault-protocol');
const LEAN_BIN = resolveLeanBin();
const HAS_LEAN = isLeanAvailable(LEAN_BIN);

function loadRealProtocol(): {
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

describe.skipIf(Z3_BIN === undefined || !HAS_LEAN)(
  'Seam B: Z3 bytecode discharge -> Lean 4.20.0 unbounded ∀ n, m proofs',
  () => {
    it('discharges all 4 compiled .cash contracts with Z3 and certifies both unbounded Lean theorems with 0 sorryAx', async () => {
      const proto = loadRealProtocol();
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-b-certified-'));
      try {
        const report = await dischargeAndExportLean({
          systemName: 'RealVaultProtocol',
          contracts: {
            mintGuard: proto.mintGuard,
            minter: proto.minter,
            vault: proto.vault,
            proof: proto.proof,
          },
          bound: { inputs: 4, outputs: 6 },
          z3: Z3_BIN,
          leanBin: LEAN_BIN,
          outDir,
        });

        expect(report.status).toBe('CERTIFIED');
        expect(report.rejectedContracts).toEqual([]);
        expect(report.discharges).toHaveLength(4);
        for (const d of report.discharges) {
          expect(d.status).toBe('PROVED');
          expect(d.positiveControl).toBe('REACHABLE');
          expect(d.paths).toBeGreaterThan(0);
        }

        expect(report.lean).not.toBeNull();
        expect(report.lean?.sorryFree).toBe(true);
        expect(report.lean?.standardAxiomsOnly).toBe(true);
        expect(report.lean?.axiomAudits).toHaveLength(3);
        expect(report.lean?.axiomsOutput).not.toContain('sorryAx');
        expect(report.lean?.axiomsOutput).not.toContain('trustCompiler');
        expect(report.status).toBe('CERTIFIED');
        expect(report.boundedZ3Bridge).toBe(true);
        expect(report.z3Bound).toEqual({ nInputs: 4, nOutputs: 6 });
        expect(report.lean?.axiomsOutput).toContain('RealVaultProtocol_authority_confinement_unbounded');
        expect(report.lean?.axiomsOutput).toContain('RealVaultProtocol_single_use_proof_consumed_unbounded');
        expect(report.lean?.axiomsOutput).toContain('RealVaultProtocol_all_outputs_honest_unbounded');
        expect(fs.existsSync(report.lean!.generatedSpecPath)).toBe(true);
        expect(fs.readFileSync(report.lean!.generatedSpecPath, 'utf8')).toContain('boundedZ3Bridge = true');
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    });

    it('negative control: rejects a mutated Vault that leaks authority and refuses to emit a Lean certificate', async () => {
      const proto = loadRealProtocol();
      const brokenVaultSrc = proto.sources.vault.replace(
        'require(tx.outputs[i].lockingBytecode == tx.inputs[i].lockingBytecode);',
        '// MUTANT: dropped lockingBytecode check — Vault can send authority NFT to attacker!',
      );
      const brokenVault = compileString(brokenVaultSrc) as Artifact;
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-b-bad-vault-'));
      try {
        const report = await dischargeAndExportLean({
          systemName: 'BrokenVaultProtocol',
          contracts: {
            mintGuard: proto.mintGuard,
            minter: proto.minter,
            vault: brokenVault,
            proof: proto.proof,
          },
          bound: { inputs: 4, outputs: 6 },
          z3: Z3_BIN,
          leanBin: LEAN_BIN,
          outDir,
        });

        expect(report.status).toBe('REJECTED');
        expect(report.rejectedContracts).toEqual(['Vault']);
        expect(report.lean).toBeNull();
        const vaultDischarge = report.discharges.find((d) => d.contract === 'Vault');
        expect(vaultDischarge?.status).toBe('COUNTEREXAMPLE');
        expect(vaultDischarge?.counterexample).toBeDefined();
        expect(fs.existsSync(path.join(outDir, 'GeneratedSpec.lean'))).toBe(false);
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    });

    it('negative control: rejects a mutated Proof that fails to burn proof tokens on output 0', async () => {
      const proto = loadRealProtocol();
      const brokenProofSrc = proto.sources.proof.replace('int k = 0;', 'int k = 1;');
      const brokenProof = compileString(brokenProofSrc) as Artifact;
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-b-bad-proof-'));
      try {
        const report = await dischargeAndExportLean({
          systemName: 'BrokenProofProtocol',
          contracts: {
            mintGuard: proto.mintGuard,
            minter: proto.minter,
            vault: proto.vault,
            proof: brokenProof,
          },
          bound: { inputs: 4, outputs: 6 },
          z3: Z3_BIN,
          leanBin: LEAN_BIN,
          outDir,
        });

        expect(report.status).toBe('REJECTED');
        expect(report.rejectedContracts).toEqual(['Proof']);
        expect(report.lean).toBeNull();
        const proofDischarge = report.discharges.find((d) => d.contract === 'Proof');
        expect(proofDischarge?.status).toBe('COUNTEREXAMPLE');
        expect(fs.existsSync(path.join(outDir, 'GeneratedSpec.lean'))).toBe(false);
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    });

    it('negative control: rejects a mutated MintGuard whose tail loop stops early at output 4', async () => {
      const proto = loadRealProtocol();
      const brokenGuardSrc = proto.sources.mintGuard
        .replace('while (k < tx.outputs.length);', 'while (k < 4);')
        .replace('require(k == tx.outputs.length);', 'require(k >= 3);');
      const brokenGuard = compileString(brokenGuardSrc) as Artifact;
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-b-bad-guard-'));
      try {
        const report = await dischargeAndExportLean({
          systemName: 'BrokenGuardProtocol',
          contracts: {
            mintGuard: brokenGuard,
            minter: proto.minter,
            vault: proto.vault,
            proof: proto.proof,
          },
          bound: { inputs: 4, outputs: 6 },
          z3: Z3_BIN,
          leanBin: LEAN_BIN,
          outDir,
        });

        expect(report.status).toBe('REJECTED');
        expect(report.rejectedContracts).toEqual(['MintGuard']);
        expect(report.lean).toBeNull();
        const guardDischarge = report.discharges.find((d) => d.contract === 'MintGuard');
        expect(guardDischarge?.status).toBe('COUNTEREXAMPLE');
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    });

    it('negative control: rejects a mutated Minter that omits the MintGuard co-input requirement', async () => {
      const proto = loadRealProtocol();
      const brokenMinterSrc = proto.sources.minter.replace(
        'require(tx.inputs[0].lockingBytecode == mintGuardLock);',
        '// MUTANT: dropped MintGuard co-input check!',
      );
      const brokenMinter = compileString(brokenMinterSrc) as Artifact;
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seam-b-bad-minter-'));
      try {
        const report = await dischargeAndExportLean({
          systemName: 'BrokenMinterProtocol',
          contracts: {
            mintGuard: proto.mintGuard,
            minter: brokenMinter,
            vault: proto.vault,
            proof: proto.proof,
          },
          bound: { inputs: 4, outputs: 6 },
          z3: Z3_BIN,
          leanBin: LEAN_BIN,
          outDir,
        });

        expect(report.status).toBe('REJECTED');
        expect(report.rejectedContracts).toEqual(['Minter']);
        expect(report.lean).toBeNull();
        const minterDischarge = report.discharges.find((d) => d.contract === 'Minter');
        expect(minterDischarge?.status).toBe('COUNTEREXAMPLE');
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    });
  },
);
