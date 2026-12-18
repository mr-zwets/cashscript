import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KindsError, generateSpecification, parseKinds, parseSystemCash, verifyKinds } from '../../src/index.js';
import { Capability, NO_CATEGORY, declareTx } from '../../src/engine/model.js';
import { getContext, newSolver } from '../../src/engine/z3.js';
import { encodePredicate, evalPredicateOnModel, invariantViolation } from '../../src/spec/encode.js';
import { on, type PairedInvariant } from '../../src/spec/spec.js';
import { makeUniverse } from '../../src/verify/system.js';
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

  it('supports conjoined prefix + length/minLength/lengths and rejects invalid commitment combinations in .system.cash and kinds.json', () => {
    // Valid conjoined prefix + length / minLength / lengths in .system.cash
    const conjoined = parseSystemCash(
      `system Conjoined {
        token vault {}
        contract Fixed from "./Fixed.cash" {
          holds: vault mutable prefix 0x01 commitment.length == 79;
        }
        contract Multi from "./Multi.cash" {
          holds: vault mutable prefix 0x01 len in (24, 36);
        }
        contract MinLen from "./MinLen.cash" {
          holds: vault mutable prefix 0x02 commitment.length >= 14;
        }
      }`,
      '/conjoined.system.cash',
    );
    expect(conjoined.kinds.contracts.get('Fixed')?.holds[0].commitment).toEqual({ prefix: '01', length: 79 });
    expect(conjoined.kinds.contracts.get('Multi')?.holds[0].commitment).toEqual({ prefix: '01', lengths: [24, 36] });
    expect(conjoined.kinds.contracts.get('MinLen')?.holds[0].commitment).toEqual({ prefix: '02', minLength: 14 });

    // Valid conjoined prefix + length in kinds.json
    const conjoinedJson = parseKinds(
      {
        schemaVersion: 1,
        categories: { vault: {} },
        contracts: {
          Fixed: {
            source: 'Fixed.cash',
            holds: { category: 'vault', capability: 'mutable', commitmentPrefix: '01', commitmentLength: 79 },
          },
        },
      },
      '/conjoined.json',
    );
    expect(conjoinedJson.contracts.get('Fixed')?.holds[0].commitment).toEqual({ prefix: '01', length: 79 });

    // Invalid: exact commitment combined with length modifier
    expect(() =>
      parseSystemCash(
        `system Bad {
          token vault {}
          contract A from "./A.cash" {
            holds: vault mutable commitment == 0x01 commitment.length == 1;
          }
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);

    // Invalid: two length modifiers combined (`commitment.length == 24` + `len in (24, 36)`)
    expect(() =>
      parseSystemCash(
        `system Bad {
          token vault {}
          contract A from "./A.cash" {
            holds: vault mutable commitment.length == 24 len in (24, 36);
          }
        }`,
        '/bad.system.cash',
      ),
    ).toThrow(KindsError);

    // Invalid: length shorter than prefix
    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { vault: {} },
          contracts: {
            A: {
              source: 'A.cash',
              holds: { category: 'vault', capability: 'mutable', commitmentPrefix: '0102', commitmentLength: 1 },
            },
          },
        },
        '/bad.json',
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
  it('encodes companionHoldsTokenId as exact bare 32-byte tokenCategory (FT-only or immutable NFT; rejects mutable/minting even with 32B commitment)', async () => {
    const z3 = await getContext();
    const kinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { sys: {} },
        contracts: {
          Holder: { source: 'H.cash' },
          Sidecar: { source: 'S.cash' },
        },
      },
      '/virtual/kinds.json',
    );
    const universe = makeUniverse(kinds);
    const inv: PairedInvariant = {
      id: 'paired:Holder',
      kind: 'paired',
      role: 'declared',
      statement: 'Holder is paired with Sidecar carrying a bare 32-byte tokenCategory',
      sources: ['contracts.Holder.companion'],
      holder: on('Holder'),
      companion: on('Sidecar'),
      offset: 1,
      companionHoldsTokenId: true,
    };

    const isViolated = async (opts: {
      category: number;
      capability: number;
      fts: bigint;
      commitLen: number;
    }): Promise<boolean> => {
      const tx = declareTx(z3, 0, 2);
      const s = newSolver(z3);
      const out0 = tx.outputs[0];
      const out1 = tx.outputs[1];
      s.add(
        out0.present,
        out0.script.eq(universe.scriptId('Holder')),
        out1.present,
        out1.script.eq(universe.scriptId('Sidecar')),
        out1.category.eq(opts.category),
        out1.capability.eq(opts.capability),
        out1.fts.eq(z3.Int.val(opts.fts)),
        out1.commitmentLength.eq(opts.commitLen),
        invariantViolation(z3, tx, inv, universe),
      );
      return (await s.check()) === 'sat';
    };

    const sysId = universe.categoryId('sys');
    // (a) FT-only companion (capability = NONE, fts > 0, commitLen = 0): tokenCategory is 32 bytes -> NOT violated
    expect(await isViolated({ category: sysId, capability: Capability.NONE, fts: 100n, commitLen: 0 })).toBe(false);
    // (a) Immutable NFT companion with 1-byte commitment: tokenCategory is 32 bytes -> NOT violated
    expect(await isViolated({ category: sysId, capability: Capability.IMMUTABLE, fts: 0n, commitLen: 1 })).toBe(false);
    // (b) Tokenless companion (category = NO_CATEGORY): tokenCategory is 0 bytes -> VIOLATED
    expect(await isViolated({ category: NO_CATEGORY, capability: Capability.NONE, fts: 0n, commitLen: 0 })).toBe(true);
    // (b) Mutable NFT companion even with 32-byte commitment: tokenCategory is 33 bytes -> VIOLATED
    expect(await isViolated({ category: sysId, capability: Capability.MUTABLE, fts: 0n, commitLen: 32 })).toBe(true);
    // (b) Minting NFT companion even with 32-byte commitment: tokenCategory is 33 bytes -> VIOLATED
    expect(await isViolated({ category: sysId, capability: Capability.MINTING, fts: 0n, commitLen: 32 })).toBe(true);
  });

  it('encodes and evaluates conjoined prefix + exact length in both polarities (accepts 01+79B, rejects 02+79B and 01+40B)', async () => {
    const z3 = await getContext();
    const kinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { vault: {} },
        contracts: {
          Loan: {
            source: 'Loan.cash',
            holds: { category: 'vault', capability: 'mutable', commitmentPrefix: '01', commitmentLength: 79 },
          },
        },
      },
      '/conjoined-z3.json',
    );
    const universe = makeUniverse(kinds);
    const tx = declareTx(z3, 1, 1);
    const pred = {
      op: 'token' as const,
      pattern: {
        category: 'vault',
        capability: 'mutable' as const,
        commitment: { prefix: '01', length: 79 },
      },
    };

    const checkSlot = async (polarity: 'over' | 'under', head: number, len: number): Promise<boolean> => {
      const s = newSolver(z3);
      const u = tx.outputs[0];
      s.add(
        u.present,
        u.category.eq(universe.categoryId('vault')),
        u.capability.eq(Capability.MUTABLE),
        u.commitmentHead.eq(head),
        u.commitmentLength.eq(len),
        encodePredicate(z3, u, pred, polarity, universe),
      );
      const sat = (await s.check()) === 'sat';
      const fakeModel = new Map<string, string>([
        [u.category.toString(), String(universe.categoryId('vault'))],
        [u.capability.toString(), String(Capability.MUTABLE)],
        [u.commitmentHead.toString(), String(head)],
        [u.commitmentLength.toString(), String(len)],
      ]);
      expect(evalPredicateOnModel(u, pred, polarity, universe, fakeModel)).toBe(sat);
      return sat;
    };

    for (const polarity of ['over', 'under'] as const) {
      // Exact match: prefix 0x01 AND length 79 -> SAT
      expect(await checkSlot(polarity, 0x01, 79)).toBe(true);
      // Wrong prefix: 0x02 with length 79 -> UNSAT
      expect(await checkSlot(polarity, 0x02, 79)).toBe(false);
      // Wrong length: prefix 0x01 with length 40 -> UNSAT
      expect(await checkSlot(polarity, 0x01, 40)).toBe(false);
    }
  });

  it('proves valid [24, 36] sidecar & companionHoldsTokenId (1B immutable NFT keeps 32B tokenCategory) and refutes mutable/20B bugs', async () => {
    const dir = makeTempDir('verify-sidecar-');

    // Valid covenant: Vault preserves its minting NFT at output 0 with length 24 or 36,
    // and always creates its Sidecar companion at output 1 carrying an immutable NFT (bare 32-byte tokenCategory)
    // with a 1-byte commitment. Consuming Sidecar proves `len(tokenCategory + bytes8) == 40`.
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
          require(tx.outputs[1].nftCommitment == 0x01);
        }
      }
    `;

    // Broken sidecar covenant: Vault puts a MUTABLE NFT (33-byte tokenCategory) with a 32-byte commitment on Sidecar ->
    // MUST be REFUTED by companionHoldsTokenId even though commitment length 32 is allowed!
    const brokenMutableSidecarSrc = `
      pragma cashscript ^0.14.0;
      contract Vault(bytes32 vaultCat, bytes sidecarLock) {
        function update(bytes24 okState) {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 2);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x02);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == vaultCat + 0x02);
          require(okState.length == 24);
          require(tx.outputs[0].nftCommitment == okState);
          require(tx.outputs[1].lockingBytecode == sidecarLock);
          require(tx.outputs[1].tokenCategory == vaultCat + 0x01);
          require(tx.outputs[1].nftCommitment == vaultCat);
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
          require(tx.outputs[1].nftCommitment == 0x01);
        }
      }
    `;

    const sidecarSrc = `
      pragma cashscript ^0.14.0;
      contract Sidecar(bytes32 vaultCat) {
        function consume(bytes8 tag) {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 1);
          require(tx.inputs[0].tokenCategory == vaultCat);
          require(tag.length == 8);
          bytes combined = tx.inputs[0].tokenCategory + tag;
          require(combined.length == 40);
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
    fs.writeFileSync(path.join(brokenSidecarDir, 'Vault.cash'), brokenMutableSidecarSrc);
    fs.writeFileSync(path.join(brokenSidecarDir, 'Sidecar.cash'), sidecarSrc);
    fs.writeFileSync(path.join(brokenStateDir, 'Vault.cash'), brokenStateSrc);
    fs.writeFileSync(path.join(brokenStateDir, 'Sidecar.cash'), sidecarSrc);

    const makeKindsJson = (sidecarCanHoldMutable = false): Record<string, unknown> => ({
      schemaVersion: 1,
      categories: { vault: { closed: true, fungibleSupply: false } },
      contracts: {
        Vault: {
          source: './Vault.cash',
          parameters: { vaultCat: 'category:vault', sidecarLock: 'lockingBytecode:Sidecar' },
          holds: { category: 'vault', capability: 'minting', commitmentLengths: [24, 36] },
          stateLengths: [24, 36],
          companion: { contract: 'Sidecar', offset: 1, holdsTokenId: true, commitmentLengths: [1, 32] },
        },
        Sidecar: {
          source: './Sidecar.cash',
          parameters: { vaultCat: 'category:vault' },
          holds: sidecarCanHoldMutable
            ? [
                { category: 'vault', capability: 'none', commitmentLength: 1 },
                { category: 'vault', capability: 'mutable', commitmentLength: 32 },
              ]
            : { category: 'vault', capability: 'none', commitmentLength: 1 },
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

    // Even when Sidecar's holds allow mutable + 32B commitment and companionCommitmentLengths allows 32,
    // companionHoldsTokenId: true MUST STILL REFUTE the mutable NFT companion (33B tokenCategory != 32B bare ID)!
    const brokenSidecarKinds = parseKinds(makeKindsJson(true), path.join(brokenSidecarDir, 'kinds.json'));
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
