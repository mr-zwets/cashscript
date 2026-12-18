// End-to-end tests for `#548` Proof-Obligation Discharge (`verifyProofObligations`):
// Compiles real `#27` struct contracts with BOTH Stock `cashc` and `CashIR v2`, remaps main-script & `OP_DEFINE`
// helper `debug.proofObligations` onto flat bytecode, and discharges `StructName.unsafe(...)` length obligations
// under inductively proved covenant invariants.

import { compileString, compileStringWithIR } from 'cashc';
import { describe, expect, it } from 'vitest';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import { parseKinds, parseSystemCash, verifyProofObligations } from '../../src/index.js';
import { Z3_BIN } from '../support/corpus.js';

type Backend = 'stock' | 'cashir';

function compileWith(backend: Backend, src: string): Artifact {
  if (backend === 'stock') return compileString(src) as unknown as Artifact;
  return compileStringWithIR(src).artifact as unknown as Artifact;
}

describe.skipIf(Z3_BIN === undefined)('#548 End-to-End Proof-Obligation Discharge (Stock cashc & CashIR v2)', () => {
  for (const backend of ['stock', 'cashir'] as const) {
    describe(`backend: ${backend}`, () => {
      it('1. proves covenant-authenticated fixed-size StructName.unsafe(...) (exactLength) under inductive invariants', async () => {
        const vaultSrc = `
          pragma cashscript ^0.14.0;
          struct VaultState {
            byte tag;
            int32 amount;
            uint32 timestamp;
          }
          contract Vault(bytes32 vaultCat) {
            function step(int delta) {
              require(this.activeInputIndex == 0);
              require(tx.inputs.length == 1);
              require(tx.outputs.length == 1);
              require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
              VaultState s = VaultState.unsafe(tx.inputs[0].nftCommitment);
              int nextAmt = s.amount + delta;
              require(nextAmt >= 0);
              require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
              require(tx.outputs[0].tokenCategory == vaultCat + 0x01);
              require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
            }
          }
        `;
        const vaultArtifact = compileWith(backend, vaultSrc);
        expect(vaultArtifact.debug?.proofObligations?.length).toBeGreaterThanOrEqual(1);

        const kinds = parseKinds(
          {
            schemaVersion: 1,
            categories: { vault: { closed: true, fungibleSupply: false } },
            contracts: {
              Vault: {
                source: './Vault.cash',
                parameters: { vaultCat: 'category:vault' },
                holds: { category: 'vault', capability: 'mutable', commitmentLength: 9 },
              },
            },
          },
          '/vault-ob.json',
        );

        const report = await verifyProofObligations(kinds, {
          z3: Z3_BIN,
          inputs: 2,
          outputs: 2,
          artifacts: { Vault: vaultArtifact },
        });

        expect(report.inductiveInvariants).toContain('placement:vault');
        expect(report.inductiveInvariants).toContain('closure:vault');
        expect(report.summary.total).toBe(1);
        expect(report.summary.proved).toBe(1);
        expect(report.summary.counterexamples).toBe(0);
        expect(report.summary.unknown).toBe(0);
        expect(report.obligations[0]).toMatchObject({
          contract: 'Vault',
          struct: 'VaultState',
          kind: 'exactLength',
          bytes: 9,
          status: 'PROVED',
        });
        expect(report.obligations[0].checkedHits).toBeGreaterThanOrEqual(1);
      });

      it('2. proves two structs sharing one closed token category disambiguated by conjoined 1-byte prefix + length', async () => {
        const loanSrc = `
          pragma cashscript ^0.14.0;
          struct LoanState {
            byte tag;
            int64 debt;
            uint32 updatedAt;
          }
          struct OracleState {
            byte tag;
            int32 price;
            uint32 timestamp;
          }
          contract LoanVault(bytes32 sysCat) {
            function refresh() {
              require(this.activeInputIndex == 0);
              require(tx.inputs.length == 2);
              require(tx.outputs.length == 2);
              require(tx.inputs[0].tokenCategory == sysCat + 0x01);
              require(tx.inputs[0].nftCommitment.split(1)[0] == 0x01);
              require(tx.inputs[1].tokenCategory == sysCat + 0x01);
              require(tx.inputs[1].nftCommitment.split(1)[0] == 0x02);
              LoanState loan = LoanState.unsafe(tx.inputs[0].nftCommitment);
              OracleState oracle = OracleState.unsafe(tx.inputs[1].nftCommitment);
              require(loan.debt >= 0);
              require(oracle.price > 0);
              require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
              require(tx.outputs[0].tokenCategory == sysCat + 0x01);
              require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
            }
          }
        `;
        const oracleSrc = `
          pragma cashscript ^0.14.0;
          contract OracleFeed(bytes32 sysCat) {
            function publish() {
              require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
              require(tx.outputs[this.activeInputIndex].tokenCategory == sysCat + 0x01);
              require(tx.outputs[this.activeInputIndex].nftCommitment == tx.inputs[this.activeInputIndex].nftCommitment);
            }
          }
        `;

        const loanArtifact = compileWith(backend, loanSrc);
        const oracleArtifact = compileWith(backend, oracleSrc);

        const parsed = parseSystemCash(
          `system SharedCategoryStructs {
            token sys { closed: true; fungibleSupply: false; }
            contract LoanVault from "./LoanVault.cash" {
              holds: sys mutable prefix 0x01 commitment.length == 13;
              wire { sysCat: category(sys); }
            }
            contract OracleFeed from "./OracleFeed.cash" {
              holds: sys mutable prefix 0x02 commitment.length == 9;
              wire { sysCat: category(sys); }
            }
          }`,
          '/shared-cat.system.cash',
        );

        const report = await verifyProofObligations(parsed.kinds, {
          z3: Z3_BIN,
          inputs: 2,
          outputs: 3,
          artifacts: { LoanVault: loanArtifact, OracleFeed: oracleArtifact },
        });

        expect(report.inductiveInvariants).toContain('placement:sys');
        expect(report.inductiveInvariants).toContain('closure:sys');
        expect(report.summary.total).toBe(2);
        expect(report.summary.proved).toBe(2);
        expect(report.obligations.find((o) => o.struct === 'LoanState')).toMatchObject({
          status: 'PROVED',
          bytes: 13,
          kind: 'exactLength',
        });
        expect(report.obligations.find((o) => o.struct === 'OracleState')).toMatchObject({
          status: 'PROVED',
          bytes: 9,
          kind: 'exactLength',
        });
      });

      it('3. discharges OP_DEFINE helper obligations per call site (PROVED when authenticated, COUNTEREXAMPLE on unauthenticated caller)', async () => {
        // Large enough helper body called 3 times so both Stock cashc and CashIR v2 emit OP_DEFINE + OP_INVOKE!
        const allAuthSrc = `
          pragma cashscript ^0.14.0;
          struct VaultState {
            byte tag;
            int32 amount;
          }
          function readVault(int idx, bytes33 expectedCat) returns (VaultState) {
            require(tx.inputs[idx].tokenCategory == expectedCat);
            require(tx.inputs[idx].value >= 546);
            return VaultState.unsafe(tx.inputs[idx].nftCommitment);
          }
          contract Vault(bytes32 cat) {
            function merge() {
              require(this.activeInputIndex == 0);
              require(tx.inputs.length == 3);
              require(tx.outputs.length == 3);
              VaultState s0 = readVault(0, cat + 0x01);
              VaultState s1 = readVault(1, cat + 0x01);
              VaultState s2 = readVault(2, cat + 0x01);
              require(s0.amount + s1.amount + s2.amount >= 0);
              require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
              require(tx.outputs[0].tokenCategory == cat + 0x01);
              require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
              require(tx.outputs[1].lockingBytecode == tx.inputs[1].lockingBytecode);
              require(tx.outputs[1].tokenCategory == cat + 0x01);
              require(tx.outputs[1].nftCommitment == tx.inputs[1].nftCommitment);
              require(tx.outputs[2].lockingBytecode == tx.inputs[2].lockingBytecode);
              require(tx.outputs[2].tokenCategory == cat + 0x01);
              require(tx.outputs[2].nftCommitment == tx.inputs[2].nftCommitment);
            }
            function join() {
              require(this.activeInputIndex > 0);
              require(tx.inputs[0].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
            }
          }
        `;
        const allAuthArtifact = compileWith(backend, allAuthSrc);
        // Confirm real OP_DEFINE helper frame with proofObligations was emitted!
        expect(
          allAuthArtifact.debug?.functions?.some((f) => f.id !== undefined && (f.proofObligations?.length ?? 0) > 0),
        ).toBe(true);

        const kinds = parseKinds(
          {
            schemaVersion: 1,
            categories: { vault: { closed: true, fungibleSupply: false } },
            contracts: {
              Vault: {
                source: './Vault.cash',
                parameters: { cat: 'category:vault' },
                holds: { category: 'vault', capability: 'mutable', commitmentLength: 5 },
              },
            },
          },
          '/helper-ob.json',
        );

        const okReport = await verifyProofObligations(kinds, {
          z3: Z3_BIN,
          inputs: 3,
          outputs: 3,
          artifacts: { Vault: allAuthArtifact },
        });
        expect(okReport.summary.total).toBe(3);
        expect(okReport.summary.proved).toBe(3);
        expect(okReport.obligations.every((o) => o.helperName === 'readVault')).toBe(true);
        expect(okReport.obligations.map((o) => o.callSite)).toEqual([0, 1, 2]);

        // Now one call site passes an unauthenticated slot (helper does NOT check tokenCategory; caller forgets it on slot 1)
        const leakyHelperSrc = `
          pragma cashscript ^0.14.0;
          struct VaultState {
            byte tag;
            int32 amount;
          }
          function readUnchecked(int idx) returns (VaultState) {
            require(tx.inputs[idx].value >= 546);
            require(tx.inputs[idx].value <= 100000000);
            return VaultState.unsafe(tx.inputs[idx].nftCommitment);
          }
          contract Vault(bytes32 cat) {
            function merge() {
              require(this.activeInputIndex == 0);
              require(tx.inputs.length == 3);
              require(tx.outputs.length == 2);
              // Slot 0 and slot 2 authenticated; slot 1 FORGOTTEN!
              require(tx.inputs[0].tokenCategory == cat + 0x01);
              require(tx.inputs[2].tokenCategory == cat + 0x01);
              VaultState s0 = readUnchecked(0);
              VaultState s1 = readUnchecked(1);
              VaultState s2 = readUnchecked(2);
              require(s0.amount + s1.amount + s2.amount >= 0);
              require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
              require(tx.outputs[0].tokenCategory == cat + 0x01);
              require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
              require(tx.outputs[1].lockingBytecode == tx.inputs[2].lockingBytecode);
              require(tx.outputs[1].tokenCategory == cat + 0x01);
              require(tx.outputs[1].nftCommitment == tx.inputs[2].nftCommitment);
            }
            function join() {
              require(this.activeInputIndex > 0);
              require(tx.inputs[0].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
            }
          }
        `;
        const leakyArtifact = compileWith(backend, leakyHelperSrc);
        const leakyReport = await verifyProofObligations(kinds, {
          z3: Z3_BIN,
          inputs: 3,
          outputs: 3,
          artifacts: { Vault: leakyArtifact },
        });
        expect(leakyReport.summary.total).toBe(3);
        // Call site 0 (input 0) and call site 2 (input 2) are PROVED; call site 1 (unauthenticated input 1) is COUNTEREXAMPLE!
        expect(leakyReport.obligations[0].status).toBe('PROVED');
        expect(leakyReport.obligations[1].status).toBe('COUNTEREXAMPLE');
        expect(leakyReport.obligations[1].observedLength).not.toBe(5);
        expect(leakyReport.obligations[1].counterexample).toBeDefined();
        expect(leakyReport.obligations[2].status).toBe('PROVED');
      });

      it('4. negative control: refutes VaultState.unsafe(...) when tokenCategory check is missing', async () => {
        const unauthSrc = `
          pragma cashscript ^0.14.0;
          struct VaultState {
            byte tag;
            int32 amount;
            uint32 timestamp;
          }
          contract Vault(bytes32 vaultCat) {
            function bad(int delta) {
              require(this.activeInputIndex == 0);
              require(tx.inputs.length == 2);
              require(tx.outputs.length == 1);
              // Authenticates input 0, but casts UNAUTHENTICATED input 1 without checking tokenCategory!
              require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
              VaultState s = VaultState.unsafe(tx.inputs[1].nftCommitment);
              require(s.amount + delta >= 0);
              require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
              require(tx.outputs[0].tokenCategory == vaultCat + 0x01);
              require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
            }
          }
        `;
        const unauthArtifact = compileWith(backend, unauthSrc);
        const kinds = parseKinds(
          {
            schemaVersion: 1,
            categories: { vault: { closed: true, fungibleSupply: false } },
            contracts: {
              Vault: {
                source: './Vault.cash',
                parameters: { vaultCat: 'category:vault' },
                holds: { category: 'vault', capability: 'mutable', commitmentLength: 9 },
              },
            },
          },
          '/unauth-ob.json',
        );

        const report = await verifyProofObligations(kinds, {
          z3: Z3_BIN,
          inputs: 2,
          outputs: 2,
          artifacts: { Vault: unauthArtifact },
        });
        expect(report.summary.total).toBe(1);
        expect(report.summary.counterexamples).toBe(1);
        expect(report.obligations[0].status).toBe('COUNTEREXAMPLE');
        expect(report.obligations[0].observedLength).not.toBe(9);
        expect(report.obligations[0].counterexample).toBeDefined();
      });

      it('5. reports UNKNOWN (never vacuous PROVED) for an unreachable VaultState.unsafe(...) inside a dead branch', async () => {
        const deadSrc = `
          pragma cashscript ^0.14.0;
          struct VaultState {
            byte tag;
            int32 amount;
          }
          contract DeadCast(bytes32 vaultCat) {
            function spend(int flag) {
              require(this.activeInputIndex == 0);
              require(tx.inputs.length == 1);
              require(tx.outputs.length == 1);
              require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
              // Unsatisfiable branch: tx.inputs.length is already 1 (and >= 1), so == 2 is unreachable!
              if (tx.inputs.length == 2) {
                VaultState s = VaultState.unsafe(tx.inputs[0].nftCommitment);
                require(s.amount == flag);
              }
              require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
              require(tx.outputs[0].tokenCategory == vaultCat + 0x01);
              require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
            }
          }
        `;
        const deadArtifact = compileWith(backend, deadSrc);
        expect(deadArtifact.debug?.proofObligations?.length).toBeGreaterThanOrEqual(1);

        const kinds = parseKinds(
          {
            schemaVersion: 1,
            categories: { vault: { closed: true, fungibleSupply: false } },
            contracts: {
              DeadCast: {
                source: './DeadCast.cash',
                parameters: { vaultCat: 'category:vault' },
                holds: { category: 'vault', capability: 'mutable', commitmentLength: 5 },
              },
            },
          },
          '/dead-ob.json',
        );

        const report = await verifyProofObligations(kinds, {
          z3: Z3_BIN,
          inputs: 2,
          outputs: 2,
          artifacts: { DeadCast: deadArtifact },
        });
        expect(report.summary.total).toBe(1);
        expect(report.summary.proved).toBe(0);
        expect(report.summary.unknown).toBe(1);
        expect(report.obligations[0].status).toBe('UNKNOWN');
        expect(report.obligations[0].reason).toMatch(/unreachable/i);
      });
    });
  }

  it('6. refuses to assume invariants (cannot PROVE obligation) when a dead sibling function triggers compose vacuity blockers', async () => {
    const deadSiblingSrc = `
      pragma cashscript ^0.14.0;
      struct VaultState {
        byte tag;
        int32 amount;
      }
      contract Vault(bytes32 vaultCat) {
        function spend() {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 1);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
          VaultState s = VaultState.unsafe(tx.inputs[0].nftCommitment);
          require(s.amount >= 0);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == vaultCat + 0x01);
          require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
        }
        function deadSibling() {
          // Unreachable within inputs: 2 -> triggers compose vacuity blocker!
          require(tx.inputs.length == 10);
        }
      }
    `;
    const artifact = compileWith('stock', deadSiblingSrc);
    const kinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { vault: { closed: true, fungibleSupply: false } },
        contracts: {
          Vault: {
            source: './Vault.cash',
            parameters: { vaultCat: 'category:vault' },
            holds: { category: 'vault', capability: 'mutable', commitmentLength: 5 },
          },
        },
      },
      '/dead-sibling-ob.json',
    );

    const report = await verifyProofObligations(kinds, {
      z3: Z3_BIN,
      inputs: 2,
      outputs: 2,
      artifacts: { Vault: artifact },
    });
    expect(report.vacuityBlockers.length).toBeGreaterThan(0);
    expect(report.inductiveInvariants).toEqual([]);
    expect(report.summary.total).toBe(1);
    expect(report.summary.proved).toBe(0);
    expect(report.obligations[0].status).not.toBe('PROVED');
  });

  it('7. fails closed as UNKNOWN (never silently drops obligations) on inlineError and uninvoked helper frames', async () => {
    const baseSrc = `
      pragma cashscript ^0.14.0;
      struct VaultState {
        byte tag;
        int32 amount;
      }
      contract Vault(bytes32 vaultCat) {
        function step() {
          require(this.activeInputIndex == 0);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
          VaultState s = VaultState.unsafe(tx.inputs[0].nftCommitment);
          require(s.amount >= 0);
        }
      }
    `;
    const validArtifact = compileWith('stock', baseSrc);
    const kinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { vault: { closed: true, fungibleSupply: false } },
        contracts: {
          Vault: {
            source: './Vault.cash',
            parameters: { vaultCat: 'category:vault' },
            holds: { category: 'vault', capability: 'mutable', commitmentLength: 5 },
          },
        },
      },
      '/fail-closed-ob.json',
    );

    // (a) Corrupted bytecode causing inlineFunctionsWithObligations to throw -> obligation preserved as UNKNOWN
    const brokenInlineArtifact: Artifact = {
      ...validArtifact,
      bytecode: 'OP_0 OP_INVOKE OP_1',
    };
    const inlineErrReport = await verifyProofObligations(kinds, {
      z3: Z3_BIN,
      inputs: 2,
      outputs: 2,
      artifacts: { Vault: brokenInlineArtifact },
    });
    expect(inlineErrReport.summary.total).toBe(1);
    expect(inlineErrReport.summary.unknown).toBe(1);
    expect(inlineErrReport.summary.proved).toBe(0);
    expect(inlineErrReport.obligations[0].status).toBe('UNKNOWN');
    expect(inlineErrReport.obligations[0].reason).toContain('failed to inline');

    // (b) Defined OP_DEFINE helper frame with proofObligations that is never invoked -> preserved as UNKNOWN (unreachable)
    const uninvokedHelperArtifact: Artifact = {
      ...validArtifact,
      debug: {
        proofObligations: validArtifact.debug?.proofObligations,
        functions: [
          {
            id: 7,
            name: 'unusedHelper',
            proofObligations: [
              { ip: 0, stackIndex: 0, struct: 'VaultState', kind: 'exactLength', bytes: 5, line: 99, column: 1 },
            ],
          },
        ],
      },
    };
    const uninvokedReport = await verifyProofObligations(kinds, {
      z3: Z3_BIN,
      inputs: 2,
      outputs: 2,
      artifacts: { Vault: uninvokedHelperArtifact },
    });
    const unused = uninvokedReport.obligations.find((o) => o.helperName === 'unusedHelper');
    expect(unused).toBeDefined();
    expect(unused?.status).toBe('UNKNOWN');
    expect(unused?.reason).toMatch(/unreachable/i);
  });
});

describe('StructName.check(...) emits zero #548 proof obligations (Stock cashc & CashIR v2)', () => {
  for (const backend of ['stock', 'cashir'] as const) {
    it(`emits 0 proofObligations for StructName.check(...) while preserving StructName.unsafe(...) (${backend})`, () => {
      const checkedOnlySrc = `
        pragma cashscript ^0.14.0;
        struct VaultState {
          byte tag;
          int32 amount;
        }
        struct DynReceipt {
          byte tag;
          int32 amount;
          bytes memo;
        }
        contract CheckedOnly() {
          function step(bytes rawA, bytes rawB) {
            VaultState v = VaultState.check(rawA);
            DynReceipt r = DynReceipt.check(rawB);
            require(v.tag == r.tag && v.amount == r.amount);
          }
        }
      `;
      const checkedArtifact = compileWith(backend, checkedOnlySrc);
      expect(checkedArtifact.debug?.proofObligations).toBeUndefined();

      const mixedSrc = `
        pragma cashscript ^0.14.0;
        struct VaultState {
          byte tag;
          int32 amount;
        }
        contract Mixed() {
          function step(bytes rawChecked, bytes rawUnsafe) {
            VaultState a = VaultState.check(rawChecked);
            VaultState b = VaultState.unsafe(rawUnsafe);
            require(a.tag == b.tag && a.amount == b.amount);
          }
        }
      `;
      const mixedArtifact = compileWith(backend, mixedSrc);
      expect(mixedArtifact.debug?.proofObligations).toHaveLength(1);
      expect(mixedArtifact.debug?.proofObligations?.[0]).toMatchObject({
        struct: 'VaultState',
        kind: 'exactLength',
        bytes: 5,
      });
    });
  }
});
