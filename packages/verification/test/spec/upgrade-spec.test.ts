import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KindsError, generateSpecification, parseKinds, parseSystemCash, verifyKinds } from '../../src/index.js';
import { Z3_BIN } from '../support/corpus.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('multi-length commitment shapes, companion predicates, stateLengths, and adversarial categories (parsing & spec)', () => {
  it('parses commitmentLengths, stateLengths, companion predicates, and adversarial/untrusted in kinds.json', () => {
    const kinds = parseKinds(
      {
        schemaVersion: 1,
        categories: {
          vault: { closed: true },
          oracle: { adversarial: true },
          admin: { untrusted: true },
        },
        contracts: {
          Vault: {
            source: 'Vault.cash',
            holds: { category: 'vault', capability: 'mutable', commitmentLengths: [36, 24, 24] },
            stateLengths: [36, 24],
            companion: { contract: 'Sidecar', offset: 1, holdsTokenId: true, commitmentLengths: [32, 36] },
          },
          Sidecar: {
            source: 'Sidecar.cash',
            holds: { category: 'vault', capability: 'none', commitmentLengths: [32, 36] },
          },
          Oracle: {
            source: 'Oracle.cash',
            holds: { category: 'oracle', capability: 'mutable' },
          },
        },
      },
      '/virtual/kinds.json',
    );

    expect(kinds.categories.get('vault')?.adversarial).toBe(false);
    expect(kinds.categories.get('oracle')?.adversarial).toBe(true);
    expect(kinds.categories.get('admin')?.adversarial).toBe(true);
    expect(kinds.contracts.get('Vault')?.holds[0].commitment).toEqual({ lengths: [24, 36] });
    expect(kinds.contracts.get('Vault')?.stateLengths).toEqual([24, 36]);
    expect(kinds.contracts.get('Vault')?.companion).toEqual({
      contract: 'Sidecar',
      offset: 1,
      holdsTokenId: true,
      commitmentLengths: [32, 36],
    });

    const spec = generateSpecification(kinds);
    expect(spec.invariants.some((inv) => inv.id === 'placement:vault')).toBe(true);
    expect(spec.invariants.some((inv) => inv.id === 'placement:oracle')).toBe(false);
    expect(spec.invariants.some((inv) => inv.id === 'placement:admin')).toBe(false);
    expect(spec.assumptions.some((a) => a.id === 'adversarial:oracle')).toBe(true);
    expect(spec.assumptions.some((a) => a.id === 'adversarial:admin')).toBe(true);
    expect(spec.invariants.some((inv) => inv.id === 'state-lengths:Vault' && inv.kind === 'state-lengths')).toBe(true);
    const paired = spec.invariants.find((inv) => inv.id === 'paired:Vault');
    expect(paired?.kind).toBe('paired');
    if (paired?.kind === 'paired') {
      expect(paired.companionHoldsTokenId).toBe(true);
      expect(paired.companionCommitmentLengths).toEqual([32, 36]);
    }
  });

  it('parses multi-length, companion predicates, stateLengths, and untrusted/adversarial in .system.cash', () => {
    const parsed = parseSystemCash(
      `system GenericVault {
        token vault { closed: true; fungibleSupply: false; }
        token oracle { untrusted: true; }
        contract Vault from "./Vault.cash" {
          holds: vault mutable len in (24, 36);
          stateLengths: [24, 36];
          companion: Sidecar(1) holdsTokenId commitment.length in (32, 36);
        }
        contract Sidecar from "./Sidecar.cash" {
          holds: vault none commitment.length in (32, 36);
        }
        contract Oracle from "./Oracle.cash" {
          holds: oracle mutable;
        }
      }`,
      '/virtual/generic.system.cash',
    );

    expect(parsed.kinds.categories.get('oracle')?.adversarial).toBe(true);
    expect(parsed.kinds.contracts.get('Vault')?.holds[0].commitment).toEqual({ lengths: [24, 36] });
    expect(parsed.kinds.contracts.get('Vault')?.stateLengths).toEqual([24, 36]);
    expect(parsed.kinds.contracts.get('Vault')?.companion).toEqual({
      contract: 'Sidecar',
      offset: 1,
      holdsTokenId: true,
      commitmentLengths: [32, 36],
    });
    expect(parsed.kinds.contracts.get('Sidecar')?.holds[0].commitment).toEqual({ lengths: [32, 36] });
  });

  it('rejects contradictory closed + adversarial categories and invalid commitmentLengths', () => {
    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { bad: { closed: true, adversarial: true } },
          contracts: { A: { source: 'A.cash' } },
        },
        '/k.json',
      ),
    ).toThrow(KindsError);

    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { sys: {} },
          contracts: { A: { source: 'A.cash', holds: { category: 'sys', capability: 'mutable', commitmentLengths: [] } } },
        },
        '/k.json',
      ),
    ).toThrow(KindsError);

    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { sys: {} },
          contracts: { A: { source: 'A.cash', companionHoldsTokenId: true } },
        },
        '/k.json',
      ),
    ).toThrow(KindsError);

    // companion.holdsTokenId: false vs companionHoldsTokenId: true conflict
    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { sys: {} },
          contracts: {
            A: { source: 'A.cash', companion: { contract: 'B', holdsTokenId: false }, companionHoldsTokenId: true },
            B: { source: 'B.cash' },
          },
        },
        '/k.json',
      ),
    ).toThrow(KindsError);

    // adversarial + fungibleSupply: false rejected
    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { adv: { adversarial: true, fungibleSupply: false } },
          contracts: { A: { source: 'A.cash' } },
        },
        '/k.json',
      ),
    ).toThrow(KindsError);

    // unique / singleUse on adversarial category rejected
    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { adv: { adversarial: true } },
          contracts: { A: { source: 'A.cash', holds: { category: 'adv', capability: 'mutable', unique: true } } },
        },
        '/k.json',
      ),
    ).toThrow(KindsError);

    // stateLengths on a contract whose holds only reference adversarial or fungible tokens rejected
    const advOnlyKinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { honest: {}, adv: { adversarial: true } },
        contracts: {
          A: { source: 'A.cash', holds: { category: 'adv', capability: 'mutable' }, stateLengths: [24, 36] },
        },
      },
      '/k.json',
    );
    expect(() => generateSpecification(advOnlyKinds)).toThrow(KindsError);

    const fungibleOnlyKinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { honest: {} },
        contracts: {
          A: { source: 'A.cash', holds: { category: 'honest', capability: 'fungible' }, stateLengths: [24] },
        },
      },
      '/k.json',
    );
    expect(() => generateSpecification(fungibleOnlyKinds)).toThrow(KindsError);
  });

  it('rejects combined commitment modifiers, fungible commitments, out-of-range lengths, and companion conflicts in .system.cash', () => {
    // combined prefix + len in (24, 36)
    expect(() =>
      parseSystemCash(
        `system Bad {
          token vault {}
          contract A from "./A.cash" {
            holds: vault mutable prefix 0x01 len in (24, 36);
          }
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);

    // fungible token with commitment modifier
    expect(() =>
      parseSystemCash(
        `system Bad {
          token coin {}
          contract A from "./A.cash" {
            holds: coin fungible commitment.length == 4;
          }
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);

    // out-of-range commitment length (> 128)
    expect(() =>
      parseSystemCash(
        `system Bad {
          token vault {}
          contract A from "./A.cash" {
            holds: vault mutable commitment.length == 129;
          }
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);

    // inline vs top-level companion conflicts
    expect(() =>
      parseSystemCash(
        `system Bad {
          token vault {}
          contract A from "./A.cash" {
            companion: B(1) holdsTokenId;
            companionHoldsTokenId: false;
          }
          contract B from "./B.cash" {}
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);

    expect(() =>
      parseSystemCash(
        `system Bad {
          token vault {}
          contract A from "./A.cash" {
            companion: B(1) len in (24, 36);
            companionCommitmentLengths: [32];
          }
          contract B from "./B.cash" {}
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);

    // adversarial + fungibleSupply: false in .system.cash
    expect(() =>
      parseSystemCash(
        `system Bad {
          token oracle { adversarial: true; fungibleSupply: false; }
          contract A from "./A.cash" {}
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);
  });
});

describe.skipIf(Z3_BIN === undefined)('Z3 end-to-end: multi-length sidecar & companionHoldsTokenId', () => {
  it('proves valid [24, 36] sidecar & companionHoldsTokenId covenant and refutes broken 20-byte sidecar', async () => {
    const dir = makeTempDir('verify-sidecar-');

    // Valid covenant: Vault preserves its minting NFT at output 0 with length 24 or 36,
    // and always creates its Sidecar companion at output 1 carrying an immutable NFT with a 32-byte token id commitment.
    const validVaultSrc = `
      pragma cashscript ^0.14.0;
      contract Vault(bytes32 vaultCat, bytes sidecarLock) {
        function update(bool useLong, bytes24 shortState, bytes36 longState) {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 2);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x02);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == vaultCat + 0x02);
          if (useLong) {
            require(longState.length == 36);
            require(tx.outputs[0].nftCommitment == longState);
          } else {
            require(shortState.length == 24);
            require(tx.outputs[0].nftCommitment == shortState);
          }
          require(tx.outputs[1].lockingBytecode == sidecarLock);
          require(tx.outputs[1].tokenCategory == vaultCat);
          require(tx.outputs[1].nftCommitment == vaultCat);
        }
      }
    `;

    // Broken sidecar covenant: Vault keeps valid 24-byte state at output 0,
    // but writes a 20-byte commitment onto the Sidecar companion at output 1 (violating companionHoldsTokenId + length 32).
    const brokenSidecarSrc = `
      pragma cashscript ^0.14.0;
      contract Vault(bytes32 vaultCat, bytes sidecarLock) {
        function update(bytes24 okState, bytes20 badSidecar) {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 2);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x02);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == vaultCat + 0x02);
          require(okState.length == 24);
          require(tx.outputs[0].nftCommitment == okState);
          require(tx.outputs[1].lockingBytecode == sidecarLock);
          require(tx.outputs[1].tokenCategory == vaultCat);
          require(badSidecar.length == 20);
          require(tx.outputs[1].nftCommitment == badSidecar);
        }
      }
    `;

    // Broken vault-state covenant: writes a 20-byte commitment on Vault itself (violating stateLengths [24, 36]).
    const brokenStateSrc = `
      pragma cashscript ^0.14.0;
      contract Vault(bytes32 vaultCat, bytes sidecarLock) {
        function update(bytes20 badState) {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 2);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x02);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == vaultCat + 0x02);
          require(badState.length == 20);
          require(tx.outputs[0].nftCommitment == badState);
          require(tx.outputs[1].lockingBytecode == sidecarLock);
          require(tx.outputs[1].tokenCategory == vaultCat);
          require(tx.outputs[1].nftCommitment == vaultCat);
        }
      }
    `;

    const sidecarSrc = `
      pragma cashscript ^0.14.0;
      contract Sidecar(bytes32 vaultCat) {
        function consume() {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 1);
          require(tx.inputs[0].tokenCategory == vaultCat);
          require(tx.outputs[0].lockingBytecode == 0x6a);
        }
      }
    `;

    const validDir = path.join(dir, 'valid');
    const brokenSidecarDir = path.join(dir, 'broken-sidecar');
    const brokenStateDir = path.join(dir, 'broken-state');
    fs.mkdirSync(validDir);
    fs.mkdirSync(brokenSidecarDir);
    fs.mkdirSync(brokenStateDir);
    fs.writeFileSync(path.join(validDir, 'Vault.cash'), validVaultSrc);
    fs.writeFileSync(path.join(validDir, 'Sidecar.cash'), sidecarSrc);
    fs.writeFileSync(path.join(brokenSidecarDir, 'Vault.cash'), brokenSidecarSrc);
    fs.writeFileSync(path.join(brokenSidecarDir, 'Sidecar.cash'), sidecarSrc);
    fs.writeFileSync(path.join(brokenStateDir, 'Vault.cash'), brokenStateSrc);
    fs.writeFileSync(path.join(brokenStateDir, 'Sidecar.cash'), sidecarSrc);

    const makeKindsJson = (): Record<string, unknown> => ({
      schemaVersion: 1,
      categories: { vault: { closed: true, fungibleSupply: false } },
      contracts: {
        Vault: {
          source: './Vault.cash',
          parameters: { vaultCat: 'category:vault', sidecarLock: 'lockingBytecode:Sidecar' },
          holds: { category: 'vault', capability: 'minting', commitmentLengths: [24, 36] },
          stateLengths: [24, 36],
          companion: { contract: 'Sidecar', offset: 1, holdsTokenId: true, commitmentLengths: [32] },
        },
        Sidecar: {
          source: './Sidecar.cash',
          parameters: { vaultCat: 'category:vault' },
          holds: { category: 'vault', capability: 'none', commitmentLength: 32 },
        },
      },
    });

    const validKinds = parseKinds(makeKindsJson(), path.join(validDir, 'kinds.json'));
    const validResult = await verifyKinds(validKinds, { z3: Z3_BIN, inputs: 2, outputs: 3 });
    const validById = new Map(validResult.properties.map((p) => [p.id, p]));
    expect(validById.get('placement:vault')?.status).toBe('PROVED');
    expect(validById.get('state-lengths:Vault')?.status).toBe('PROVED');
    expect(validById.get('paired:Vault')?.status).toBe('PROVED');

    // Also verify under demand-driven CEGAR mode (must match full mode on both proved and broken variants)
    const validCegar = await verifyKinds(validKinds, { z3: Z3_BIN, inputs: 2, outputs: 3, matchMode: 'demand-driven' });
    const validCegarById = new Map(validCegar.properties.map((p) => [p.id, p]));
    expect(validCegarById.get('placement:vault')?.status).toBe('PROVED');
    expect(validCegarById.get('state-lengths:Vault')?.status).toBe('PROVED');
    expect(validCegarById.get('paired:Vault')?.status).toBe('PROVED');

    const brokenSidecarKinds = parseKinds(makeKindsJson(), path.join(brokenSidecarDir, 'kinds.json'));
    const brokenSidecarResult = await verifyKinds(brokenSidecarKinds, {
      z3: Z3_BIN,
      inputs: 2,
      outputs: 3,
      matchMode: 'demand-driven',
    });
    const brokenSidecarById = new Map(brokenSidecarResult.properties.map((p) => [p.id, p]));
    expect(brokenSidecarById.get('paired:Vault')?.status).toBe('COUNTEREXAMPLE');

    const brokenStateKinds = parseKinds(makeKindsJson(), path.join(brokenStateDir, 'kinds.json'));
    const brokenStateResult = await verifyKinds(brokenStateKinds, {
      z3: Z3_BIN,
      inputs: 2,
      outputs: 3,
      matchMode: 'demand-driven',
    });
    const brokenStateById = new Map(brokenStateResult.properties.map((p) => [p.id, p]));
    expect(brokenStateById.get('state-lengths:Vault')?.status).toBe('COUNTEREXAMPLE');
  });
});

describe.skipIf(Z3_BIN === undefined)('Z3 end-to-end: adversarial / untrusted category isolation', () => {
  it('proves honest vault isolation under a compromised oracle category and refutes a cross-category leak', async () => {
    const dir = makeTempDir('verify-adversarial-');

    // Oracle contract stays active in the system (no excludeFunctions!), holding an adversarial oracle category.
    const oracleSrc = `
      pragma cashscript ^0.14.0;
      contract Oracle(bytes32 oracleCat) {
        function publish(bytes4 price) {
          require(tx.inputs[this.activeInputIndex].tokenCategory == oracleCat + 0x01);
          require(tx.outputs[this.activeInputIndex].tokenCategory == oracleCat + 0x01);
          require(tx.outputs[this.activeInputIndex].nftCommitment == price);
        }
      }
    `;

    // Isolated Vault: reads an oracle input at index 1, but strictly keeps its honest vault NFT on Vault at output 0.
    const isolatedVaultSrc = `
      pragma cashscript ^0.14.0;
      contract Vault(bytes32 vaultCat, bytes32 oracleCat) {
        function rebalance() {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 2);
          require(tx.outputs.length == 2);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
          require(tx.inputs[1].tokenCategory == oracleCat + 0x01);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == vaultCat + 0x01);
          require(tx.outputs[1].tokenCategory == oracleCat + 0x01);
        }
      }
    `;

    // Leaky Vault: trusts a compromised oracle NFT to authorize sending the honest vault NFT to an arbitrary destination!
    const leakyVaultSrc = `
      pragma cashscript ^0.14.0;
      contract Vault(bytes32 vaultCat, bytes32 oracleCat) {
        function rebalance() {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 2);
          require(tx.outputs.length == 2);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
          require(tx.inputs[1].tokenCategory == oracleCat + 0x01);
          // BUG: trusts oracle input instead of pinning output 0 lockingBytecode back to Vault
          require(tx.outputs[0].tokenCategory == vaultCat + 0x01);
          require(tx.outputs[1].tokenCategory == oracleCat + 0x01);
        }
      }
    `;

    const safeDir = path.join(dir, 'safe');
    const leakyDir = path.join(dir, 'leaky');
    fs.mkdirSync(safeDir);
    fs.mkdirSync(leakyDir);
    fs.writeFileSync(path.join(safeDir, 'Oracle.cash'), oracleSrc);
    fs.writeFileSync(path.join(safeDir, 'Vault.cash'), isolatedVaultSrc);
    fs.writeFileSync(path.join(leakyDir, 'Oracle.cash'), oracleSrc);
    fs.writeFileSync(path.join(leakyDir, 'Vault.cash'), leakyVaultSrc);

    const makeKindsJson = (): Record<string, unknown> => ({
      schemaVersion: 1,
      categories: {
        vault: { closed: true, fungibleSupply: false },
        oracle: { adversarial: true },
      },
      contracts: {
        Vault: {
          source: './Vault.cash',
          parameters: { vaultCat: 'category:vault', oracleCat: 'category:oracle' },
          holds: { category: 'vault', capability: 'mutable' },
        },
        Oracle: {
          source: './Oracle.cash',
          parameters: { oracleCat: 'category:oracle' },
          holds: { category: 'oracle', capability: 'mutable' },
        },
      },
    });

    const safeKinds = parseKinds(makeKindsJson(), path.join(safeDir, 'kinds.json'));
    const safeResult = await verifyKinds(safeKinds, { z3: Z3_BIN, inputs: 2, outputs: 3 });
    expect(safeResult.assumptions.some((a) => a.id === 'adversarial:oracle')).toBe(true);
    expect(safeResult.properties.find((p) => p.id === 'placement:vault')?.status).toBe('PROVED');
    expect(safeResult.properties.some((p) => p.id === 'placement:oracle')).toBe(false);
    // Oracle contract stays modelled and alive (no excludeFunctions trust assumption)
    expect(safeResult.functions.find((f) => f.name === 'Oracle.publish')?.status).toBe('alive');

    const safeCegar = await verifyKinds(safeKinds, { z3: Z3_BIN, inputs: 2, outputs: 3, matchMode: 'demand-driven' });
    expect(safeCegar.properties.find((p) => p.id === 'placement:vault')?.status).toBe('PROVED');

    const leakyKinds = parseKinds(makeKindsJson(), path.join(leakyDir, 'kinds.json'));
    const leakyResult = await verifyKinds(leakyKinds, { z3: Z3_BIN, inputs: 2, outputs: 3, matchMode: 'demand-driven' });
    expect(leakyResult.properties.find((p) => p.id === 'placement:vault')?.status).toBe('COUNTEREXAMPLE');
  });
});
