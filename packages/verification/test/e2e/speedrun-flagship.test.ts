// Unified Speedrun Flagship Showcase (Tracks A + B + C):
//   1. `#27` Structs + `CashIR` v2 (`#508`) + Seam A (`artifact.structs`) + `QF_NIA` Economic Verifier (`#528`)
//   2. Real compiled `.cash` bytecode (BOTH stock `cashc` AND `CashIR` v2) -> Z3 Discharge -> Lean 4.20.0 Unbounded ∀ n, m (Seam B, `#509`)
//   3. `#27` Structs + Typed Inline `asm function` (`#214`/`#157`) + `CashIR` v2 (`--ir`) + `--mast` (`#348`) Live BCH_2026_05 VM

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  binToHex,
  createVirtualMachineBch2026,
  hexToBin,
  sha256,
  type Output as LibauthOutput,
  type Transaction,
} from '@bitauth/libauth';
import { asmToScript, calculateBytesize, encodeInt, Op, scriptToBytecode } from '@cashscript/utils';
import {
  buildMastLockingBytecodeP2SH32,
  buildMastUnlockingBytecodeP2SH32,
  compileFile,
  compileFileWithIR,
  compileMastString,
  compileString,
  compileStringWithIR,
} from 'cashc';
import { dischargeAndExportLean, parseSystemCash, verifyEconomicInvariants } from '../../src/index.js';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import { certifyBytecodeWithLean } from '../../src/lean/bytecodeCert.js';
import { isLeanAvailable, resolveLeanBin } from '../../src/lean/leanRunner.js';
import { Z3_BIN } from '../support/corpus.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROTOCOL_DIR = path.resolve(HERE, '../../examples/vault-protocol');
const LEAN_BIN = resolveLeanBin();
const HAS_LEAN = isLeanAvailable(LEAN_BIN);

const STRUCT_LOAN_VAULT_SRC = `
  pragma cashscript ^0.14.0;

  struct PriceOracle {
    byte id;
    bytes4 timestamp;
    bytes4 price;
  }

  struct LoanVault {
    byte id;
    bytes6 debt;
    bytes6 redeemed;
    bytes5 config;
  }

  contract StructLoanVault() {
    function borrow(int extraDebt, int collateralDelta) {
      require(tx.inputs[0].nftCommitment.length == 18);
      require(tx.inputs[1].nftCommitment.length == 9);
      LoanVault loan = LoanVault(tx.inputs[0].nftCommitment);
      PriceOracle oracle = PriceOracle(tx.inputs[1].nftCommitment);
      require(loan.id == 0x01);
      require(oracle.id == 0x02);
      int curDebt = int(loan.debt);
      int curRedeemed = int(loan.redeemed);
      int oraclePrice = int(oracle.price);
      require(oraclePrice > 0);
      require(curDebt >= 0);
      require(extraDebt > 0);

      // Guard: no collateral withdrawal while a redemption is active
      if (curRedeemed > 0) {
        require(collateralDelta >= 0);
      }

      int newDebt = curDebt + extraDebt;
      int newCollateral = tx.inputs[0].value + collateralDelta;
      require(newCollateral > 0);

      // Maintain >= 110% collateralization ratio (1e8 sats per BCH)
      require(newDebt * 11 * 100000000 <= newCollateral * 10 * oraclePrice);

      bytes18 nextState = loan.with({
        debt: toPaddedBytes(newDebt, 6),
      });
      require(tx.outputs[0].nftCommitment == nextState);
      require(tx.outputs[0].value == newCollateral);
      require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
    }
  }
`;

const MUTANT_LOAN_VAULT_SRC = STRUCT_LOAN_VAULT_SRC.replace(
  'require(collateralDelta >= 0);',
  'require(collateralDelta >= -100000000);',
).replace(
  'require(newDebt * 11 * 100000000 <= newCollateral * 10 * oraclePrice);',
  'require(newDebt * 9 * 100000000 <= newCollateral * 10 * oraclePrice);',
);

// Zero `struct` declarations here — schemas are resolved automatically from `artifact.structs` (Seam A).
const SEAM_A_SYSTEM_CASH = `
  system UnifiedLoanSystem {
    contract StructLoanVault from "./StructLoanVault.cash" {}

    invariant CollateralRatio on StructLoanVault.borrow {
      require(in[1].PriceOracle.price > 0);
      assert(out[0].LoanVault.debt * 11 * 100_000_000 <= out[0].value * 10 * in[1].PriceOracle.price);
    }

    invariant RedemptionNoWithdrawal on StructLoanVault.borrow {
      require(in[0].LoanVault.redeemed > 0);
      assert(out[0].value >= in[0].value);
    }
  }
`;

// Multi-arm contract combining `#27` structs + typed inline `asm function` (`#214`) for `--mast` (`#348`) & `CashIR` v2 (`#508`).
const STRUCT_ASM_MAST_SRC = `
  pragma cashscript ^0.14.0;

  struct VaultState {
    byte tag;
    bytes4 balance;
    bytes4 nonce;
  }

  asm function doubleSha256(bytes data) -> bytes32 {
    OP_SHA256 OP_SHA256
  }

  asm function addScaled(int base, int delta, int factor) -> int {
    OP_MUL OP_ADD
  }

  contract UnifiedMastVault(bytes32 expectedDigest, int scaleFactor) {
    function deposit(bytes9 rawState, int delta, bytes preimage) {
      VaultState st = VaultState(rawState);
      require(st.tag == 0x01);
      require(doubleSha256(preimage) == expectedDigest);
      int updated = addScaled(int(st.balance), delta, scaleFactor);
      require(updated >= 100);
      bytes9 next = st.with({ balance: toPaddedBytes(updated, 4) });
      require(next.length == 9);
    }

    function bumpNonce(bytes9 rawState, int step) {
      VaultState st = VaultState(rawState);
      require(st.tag == 0x01);
      int nextNonce = addScaled(int(st.nonce), step, scaleFactor);
      require(nextNonce > int(st.nonce));
      bytes9 next = st.with({ nonce: toPaddedBytes(nextNonce, 4) });
      require(next.length == 9);
    }

    function verifyHash(bytes payload) {
      require(doubleSha256(payload) == expectedDigest);
    }

    function auditScale(int a, int b, int expected) {
      require(addScaled(a, b, scaleFactor) == expected);
    }
  }
`;

const vm = createVirtualMachineBch2026(true);

function makeP2pkhLock(byteFill: number): Uint8Array {
  return scriptToBytecode([Op.OP_DUP, Op.OP_HASH160, new Uint8Array(20).fill(byteFill), Op.OP_EQUALVERIFY, Op.OP_CHECKSIG]);
}

function evalP2sh32Spend(lockingBytecode: Uint8Array, unlockingBytecode: Uint8Array): { ok: boolean; error?: string } {
  const inputValue = 100_000n;
  const sourceOutputs: LibauthOutput[] = [{ lockingBytecode, valueSatoshis: inputValue }];
  const transaction: Transaction = {
    version: 2,
    locktime: 0,
    inputs: [
      {
        outpointIndex: 0,
        outpointTransactionHash: new Uint8Array(32).fill(0x22),
        sequenceNumber: 0xffffffff,
        unlockingBytecode,
      },
    ],
    outputs: [{ lockingBytecode: makeP2pkhLock(0x11), valueSatoshis: inputValue - 1000n }],
  };
  const state = vm.evaluate({ inputIndex: 0, sourceOutputs, transaction });
  const result = vm.stateSuccess(state);
  return { ok: result === true, ...(result === true ? {} : { error: result }) };
}

function encodeVaultState(tag: number, balance: bigint, nonce: bigint): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = tag;
  const b = encodeInt(balance);
  const n = encodeInt(nonce);
  out.set(b, 1);
  out.set(n, 5);
  return out;
}

describe('Speedrun Unified Flagship Showcase (Tracks A + B + C)', () => {
  describe.skipIf(Z3_BIN === undefined)(
    '1. #27 Structs + CashIR v2 (#508) + Seam A (artifact.structs) + QF_NIA Economic Verifier (#528)',
    () => {
      it('shrinks bytecode with CashIR v2, preserves artifact.structs, proves both artifacts, and rejects mutants', async () => {
        const stockArtifact = compileString(STRUCT_LOAN_VAULT_SRC) as Artifact;
        const irResult = compileStringWithIR(STRUCT_LOAN_VAULT_SRC);
        const irArtifact = irResult.artifact as Artifact;

        const stockBytes = calculateBytesize(asmToScript(stockArtifact.bytecode));
        const irBytes = calculateBytesize(asmToScript(irArtifact.bytecode));
        expect(irBytes).toBeLessThan(stockBytes);

        // Seam A metadata is identical between stock cashc and CashIR v2
        expect(irArtifact.structs).toEqual(stockArtifact.structs);
        expect(irArtifact.structs?.map((s) => s.name)).toEqual(['PriceOracle', 'LoanVault']);

        const parsed = parseSystemCash(SEAM_A_SYSTEM_CASH, path.join(HERE, 'unified-flagship.system.cash'));
        expect(parsed.structs.size).toBe(0);

        // Prove BOTH stock cashc and CashIR v2 compiled artifacts directly in QF_NIA verifier
        for (const [label, artifact] of [
          ['StockCashc', stockArtifact],
          ['CashIRv2', irArtifact],
        ] as const) {
          const report = await verifyEconomicInvariants(
            {
              system: `${parsed.name}_${label}`,
              contracts: [{ name: 'StructLoanVault', artifact }],
              invariants: parsed.invariants,
            },
            { z3: Z3_BIN, inputs: 2, outputs: 1 },
          );
          const byName = new Map(report.invariants.map((r) => [r.name, r]));
          expect(byName.get('CollateralRatio')?.status).toBe('PROVED');
          expect(byName.get('CollateralRatio')?.positiveControl.status).toBe('REACHABLE');
          expect(byName.get('CollateralRatio')?.logic).toBe('QF_NIA');
          expect(byName.get('RedemptionNoWithdrawal')?.status).toBe('PROVED');
          expect(byName.get('RedemptionNoWithdrawal')?.positiveControl.status).toBe('REACHABLE');
        }

        // Negative control: CashIR v2 compiled mutant is rejected with struct-decoded counterexamples
        const irMutant = compileStringWithIR(MUTANT_LOAN_VAULT_SRC).artifact as Artifact;
        const badReport = await verifyEconomicInvariants(
          {
            system: `${parsed.name}_CashIRv2Mutant`,
            contracts: [{ name: 'StructLoanVault', artifact: irMutant }],
            invariants: parsed.invariants,
          },
          { z3: Z3_BIN, inputs: 2, outputs: 1 },
        );
        const badByName = new Map(badReport.invariants.map((r) => [r.name, r]));
        expect(badByName.get('CollateralRatio')?.status).toBe('COUNTEREXAMPLE');
        expect(badByName.get('CollateralRatio')?.counterexample?.outputs[0]?.fields['LoanVault.debt']).toBeDefined();
        expect(badByName.get('RedemptionNoWithdrawal')?.status).toBe('COUNTEREXAMPLE');
      });
    },
  );

  describe.skipIf(Z3_BIN === undefined || !HAS_LEAN)(
    '2. Real Bytecode (stock cashc & CashIR v2) -> Z3 Discharge -> Lean 4.20.0 Unbounded ∀ n, m (Seam B, #509)',
    () => {
      it('certifies all 4 vault-protocol contracts with 0 sorryAx for BOTH stock cashc and CashIR v2', async () => {
        const paths = {
          mintGuard: path.join(PROTOCOL_DIR, 'MintGuard.cash'),
          minter: path.join(PROTOCOL_DIR, 'Minter.cash'),
          vault: path.join(PROTOCOL_DIR, 'Vault.cash'),
          proof: path.join(PROTOCOL_DIR, 'Proof.cash'),
        };

        const variants: Array<{
          label: string;
          contracts: { mintGuard: Artifact; minter: Artifact; vault: Artifact; proof: Artifact };
        }> = [
          {
            label: 'UnifiedStockVault',
            contracts: {
              mintGuard: compileFile(paths.mintGuard) as Artifact,
              minter: compileFile(paths.minter) as Artifact,
              vault: compileFile(paths.vault) as Artifact,
              proof: compileFile(paths.proof) as Artifact,
            },
          },
          {
            label: 'UnifiedCashIRVault',
            contracts: {
              mintGuard: compileFileWithIR(paths.mintGuard).artifact as Artifact,
              minter: compileFileWithIR(paths.minter).artifact as Artifact,
              vault: compileFileWithIR(paths.vault).artifact as Artifact,
              proof: compileFileWithIR(paths.proof).artifact as Artifact,
            },
          },
        ];

        for (const variant of variants) {
          const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `speedrun-lean-${variant.label}-`));
          try {
            const report = await dischargeAndExportLean({
              systemName: variant.label,
              contracts: variant.contracts,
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
            }
            expect(report.lean?.sorryFree).toBe(true);
            expect(report.lean?.standardAxiomsOnly).toBe(true);
            expect(report.lean?.axiomsOutput).not.toContain('sorryAx');
            expect(report.lean?.axiomsOutput).not.toContain('trustCompiler');
            expect(report.lean?.axiomsOutput).toContain(`${variant.label}_authority_confinement_unbounded`);
            expect(report.lean?.axiomsOutput).toContain(`${variant.label}_single_use_proof_consumed_unbounded`);
            expect(report.lean?.axiomsOutput).toContain(`${variant.label}_all_outputs_honest_unbounded`);
          } finally {
            fs.rmSync(outDir, { recursive: true, force: true });
          }
        }

        // Zero-Z3 exact-bytecode regression certification directly in Lean 4 CashVM kernel on stock compiled contracts
        const certOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speedrun-lean-bytecode-cert-'));
        try {
          const certReport = certifyBytecodeWithLean({
            systemName: 'UnifiedDirectVault',
            contracts: variants[0].contracts,
            leanBin: LEAN_BIN,
            outDir: certOutDir,
          });
          expect(certReport.status).toBe('CERTIFIED');
          expect(certReport.zeroZ3Trust).toBe(true);
          expect(certReport.sorryFree).toBe(true);
          expect(certReport.standardAxiomsOnly).toBe(true);
          expect(certReport.axiomAudits).toHaveLength(10);
          expect(certReport.axiomsOutput).not.toContain('sorryAx');
          expect(certReport.axiomsOutput).not.toContain('trustCompiler');
          expect(certReport.axiomsOutput).toContain('UnifiedDirectVault_authority_confinement_from_bytecode_unbounded');
          expect(certReport.axiomsOutput).toContain('UnifiedDirectVault_single_use_proof_from_bytecode_unbounded');
          expect(certReport.axiomsOutput).toContain('UnifiedDirectVault_all_outputs_honest_from_bytecode_unbounded');
          expect(certReport.axiomsOutput).toContain('UnifiedDirectVault_vault_policy_forever');
          expect(certReport.axiomsOutput).toContain('UnifiedDirectVault_vault_never_leaks_forever');
          expect(certReport.axiomsOutput).toContain('UnifiedDirectVault_vault_minter_cap_never_leaks_forever');
        } finally {
          fs.rmSync(certOutDir, { recursive: true, force: true });
        }
      });
    },
  );

  describe('3. #27 Structs + Inline asm function (#214) + CashIR v2 (--ir) + --mast (#348) Live BCH_2026_05 VM', () => {
    it('executes struct + inline asm MAST arms live on BCH_2026_05 VM for both stock and CashIR v2 leaves and rejects tampered proofs', () => {
      const preimage = new TextEncoder().encode('speedrun-unified-preimage');
      const expectedDigest = sha256.hash(sha256.hash(preimage));
      const ctorArgs = [expectedDigest, encodeInt(10n)];
      const rawState = encodeVaultState(0x01, 50n, 3n);

      for (const useIr of [false, true]) {
        const mast = compileMastString(STRUCT_ASM_MAST_SRC, { useIr });
        expect(mast.leaves).toHaveLength(4);
        expect(mast.treeDepth).toBe(2);
        expect(mast.dispatcherBytesize).toBeLessThan(mast.traditionalBytesize);

        const lockingBytecode = buildMastLockingBytecodeP2SH32(mast, ctorArgs);

        // Arm 0: deposit(rawState, delta=7, preimage) -> 50 + 7 * 10 = 120 >= 100 -> PASS
        const validDepositUnlock = buildMastUnlockingBytecodeP2SH32(mast, 0, [rawState, encodeInt(7n), preimage], ctorArgs);
        expect(evalP2sh32Spend(lockingBytecode, validDepositUnlock).ok).toBe(true);

        // Arm 0 negative: wrong preimage fails `doubleSha256(preimage) == expectedDigest`
        const badPreimageUnlock = buildMastUnlockingBytecodeP2SH32(
          mast,
          0,
          [rawState, encodeInt(7n), new TextEncoder().encode('wrong-preimage')],
          ctorArgs,
        );
        expect(evalP2sh32Spend(lockingBytecode, badPreimageUnlock).ok).toBe(false);

        // Arm 1: bumpNonce(rawState, step=2) -> 3 + 2 * 10 = 23 > 3 -> PASS
        const validNonceUnlock = buildMastUnlockingBytecodeP2SH32(mast, 1, [rawState, encodeInt(2n)], ctorArgs);
        expect(evalP2sh32Spend(lockingBytecode, validNonceUnlock).ok).toBe(true);

        // Arm 1 negative: step=0 does not advance nonce (`3 > 3` fails)
        const badNonceUnlock = buildMastUnlockingBytecodeP2SH32(mast, 1, [rawState, encodeInt(0n)], ctorArgs);
        expect(evalP2sh32Spend(lockingBytecode, badNonceUnlock).ok).toBe(false);

        // Arm 2: verifyHash(payload=preimage) -> doubleSha256(preimage) == expectedDigest -> PASS
        const validHashUnlock = buildMastUnlockingBytecodeP2SH32(mast, 2, [preimage], ctorArgs);
        expect(evalP2sh32Spend(lockingBytecode, validHashUnlock).ok).toBe(true);

        // Arm 2 negative: wrong payload fails digest check
        const badHashUnlock = buildMastUnlockingBytecodeP2SH32(mast, 2, [new TextEncoder().encode('bad-payload')], ctorArgs);
        expect(evalP2sh32Spend(lockingBytecode, badHashUnlock).ok).toBe(false);

        // Arm 3: auditScale(a=15, b=4, expected=55) -> 15 + 4 * 10 = 55 -> PASS
        const validScaleUnlock = buildMastUnlockingBytecodeP2SH32(
          mast,
          3,
          [encodeInt(15n), encodeInt(4n), encodeInt(55n)],
          ctorArgs,
        );
        expect(evalP2sh32Spend(lockingBytecode, validScaleUnlock).ok).toBe(true);

        // Arm 3 negative: wrong expected value fails `addScaled(15, 4, 10) == 54`
        const badScaleUnlock = buildMastUnlockingBytecodeP2SH32(
          mast,
          3,
          [encodeInt(15n), encodeInt(4n), encodeInt(54n)],
          ctorArgs,
        );
        expect(evalP2sh32Spend(lockingBytecode, badScaleUnlock).ok).toBe(false);

        // Tampered Merkle proof sibling -> REJECTED by MAST dispatcher
        const tamperedSibling = hexToBin(mast.leaves[0].merkleProofHex[0]);
        tamperedSibling[0] ^= 0xff;
        const tamperedProofUnlock = buildMastUnlockingBytecodeP2SH32(
          mast,
          0,
          [rawState, encodeInt(7n), preimage],
          ctorArgs,
          { proofHex: [binToHex(tamperedSibling), ...mast.leaves[0].merkleProofHex.slice(1)] },
        );
        expect(evalP2sh32Spend(lockingBytecode, tamperedProofUnlock).ok).toBe(false);
      }
    });
  });
});
