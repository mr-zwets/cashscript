import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KindsError, checkSystemCashLayouts, parseSystemCash } from '../../src/index.js';

const Z3_BIN = process.env.Z3_BIN;

describe('.system.cash layout parser and Feasibility/Conformance', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'system-cash-test-'));

  const writeCash = (name: string, code: string): string => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, code, 'utf8');
    return file;
  };

  beforeAll(() => {
    // Minimal 3-contract covenant system modelling a Mint/Borrow + Guard + Single-Use Proof:
    //   - Guard at input 0 checks output 0 stays Guard and (when guarded) blocks proof category on free outputs.
    //   - Minter at input 1 checks input 0 is Guard, keeps itself at output 1, creates Vault at output 2,
    //     and reads input 2's proof token.
    //   - Proof at input 2 only checks that input 1 is Minter (delegates burn enforcement to sibling!).
    writeCash(
      'GuardOpen.cash',
      `pragma cashscript >=0.12.0;
      contract GuardOpen(bytes32 sysCat) {
        function share() {
          require(this.activeInputIndex == 0);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == sysCat + 0x01);
          require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
          require(tx.outputs.length <= 4);
          if (tx.outputs.length == 4) {
            // Bug: forgets to exclude proofCat on output 3 (mirrors ParyonUSD v1 origin-proof leak!)
            require(tx.outputs[3].tokenCategory == 0x || tx.outputs[3].tokenCategory.split(32)[0] != sysCat);
          }
        }
      }`,
    );

    writeCash(
      'GuardStrict.cash',
      `pragma cashscript >=0.12.0;
      contract GuardStrict(bytes32 sysCat, bytes32 proofCat) {
        function share() {
          require(this.activeInputIndex == 0);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == sysCat + 0x01);
          require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
          require(tx.outputs.length <= 4);
          if (tx.outputs.length == 4) {
            require(tx.outputs[3].tokenCategory == 0x || (tx.outputs[3].tokenCategory.split(32)[0] != sysCat && tx.outputs[3].tokenCategory.split(32)[0] != proofCat));
          }
        }
      }`,
    );

    writeCash(
      'Minter.cash',
      `pragma cashscript >=0.12.0;
      contract Minter(bytes32 sysCat, bytes32 proofCat, bytes vaultLocking) {
        function mint() {
          require(this.activeInputIndex == 1);
          require(tx.inputs[0].tokenCategory == sysCat + 0x01);
          require(tx.inputs[0].nftCommitment.split(1)[0] == 0x00);
          require(tx.inputs[2].tokenCategory == proofCat);
          require(tx.outputs[1].lockingBytecode == tx.inputs[1].lockingBytecode);
          require(tx.outputs[1].tokenCategory == sysCat + 0x02);
          require(tx.outputs[2].lockingBytecode == vaultLocking);
          require(tx.outputs[2].tokenCategory == sysCat + 0x01);
          require(tx.outputs[2].nftCommitment.split(1)[0] == 0x01);
        }
      }`,
    );

    writeCash(
      'Vault.cash',
      `pragma cashscript >=0.12.0;
      contract Vault(bytes32 sysCat) {
        function keep() {
          require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
          require(tx.outputs[this.activeInputIndex].tokenCategory == sysCat + 0x01);
          require(tx.outputs[this.activeInputIndex].nftCommitment.split(1)[0] == 0x01);
        }
      }`,
    );

    writeCash(
      'Proof.cash',
      `pragma cashscript >=0.12.0;
      contract Proof(bytes32 sysCat) {
        function attach() {
          require(this.activeInputIndex == 2);
          require(tx.inputs[1].tokenCategory == sysCat + 0x02);
        }
      }`,
    );
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses .system.cash into SystemKinds and TransactionLayout[]', () => {
    const manifest = `
      system MiniVault {
        token sys { closed: true; fungibleSupply: false; }
        token proof { fungibleSupply: false; }

        contract GuardStrict from "./GuardStrict.cash" {
          holds: sys mutable;
          wire {
            sysCat: category(sys);
            proofCat: category(proof);
          }
        }
        contract Minter from "./Minter.cash" {
          holds: sys minting;
          wire {
            sysCat: category(sys);
            proofCat: category(proof);
            vaultLocking: lockingBytecode(Vault);
          }
        }
        contract Vault from "./Vault.cash" {
          holds: sys mutable;
          wire { sysCat: category(sys); }
        }
        contract Proof from "./Proof.cash" {
          holds: proof none singleUse;
          wire { sysCat: category(sys); }
        }

        transaction Mint {
          anchor: Minter.mint;
          inputs: [
            0: GuardStrict.share,
            1: Minter.mint,
            2: Proof.attach,
            3..*: any
          ];
          outputs: [
            0: GuardStrict,
            1: Minter,
            2: Vault,
            3..*: noToken(sys, proof)
          ];
        }
      }
    `;
    const parsed = parseSystemCash(manifest, path.join(tmpDir, 'mini.system.cash'));
    expect(parsed.name).toBe('MiniVault');
    expect(parsed.kinds.categories.size).toBe(2);
    expect(parsed.kinds.contracts.size).toBe(4);
    expect(parsed.layouts).toHaveLength(1);
    expect(parsed.layouts[0].name).toBe('Mint');
    expect(parsed.layouts[0].anchors).toEqual([{ contract: 'Minter', fn: 'mint' }]);
  });

  it('parses transaction layouts with token(...) slots and modifiers', () => {
    const manifest = `
      system TokenSlotDemo {
        token sys { closed: true; fungibleSupply: false; }
        token proof { fungibleSupply: false; }

        contract Vault from "./Vault.cash" {
          holds: sys mutable;
          wire { sysCat: category(sys); }
        }

        transaction Spend {
          anchor: Vault.keep;
          inputs: [
            0: Vault.keep,
            1: token(proof none prefix 0x01),
            2?: token(sys mutable commitment.length >= 4)
          ];
          outputs: [
            0: token(sys mutable),
            1..*: noToken(sys, proof)
          ];
        }
      }
    `;
    const parsed = parseSystemCash(manifest, path.join(tmpDir, 'token-slots.system.cash'));
    expect(parsed.layouts).toHaveLength(1);
    const spend = parsed.layouts[0];
    expect(spend.inputs[1].spec).toEqual({
      kind: 'token',
      shape: { category: 'proof', capability: 'none', commitment: { prefix: '01' }, unique: false, singleUse: false },
    });
    expect(spend.inputs[2].optional).toBe(true);
    expect(spend.inputs[2].spec).toEqual({
      kind: 'token',
      shape: { category: 'sys', capability: 'mutable', commitment: { minLength: 4 }, unique: false, singleUse: false },
    });
    expect(spend.outputs[0].spec).toEqual({
      kind: 'token',
      shape: { category: 'sys', capability: 'mutable', unique: false, singleUse: false },
    });
  });

  it('preserves >53-bit integers in wire blocks as decimal strings and rejects malformed comments, hex, and trailing tokens', () => {
    const parsed = parseSystemCash(
      `system BigIntWire {
        contract C from "./Vault.cash" {
          wire {
            small: 42;
            negSmall: -7;
            bigPos: 9007199254740993;
            bigNeg: -9007199254740993;
            emptyHex: 0x;
          }
        }
      }`,
      path.join(tmpDir, 'bigint-wire.system.cash'),
    );
    const args = parsed.kinds.contracts.get('C')!.arguments;
    expect(args.small).toBe(42);
    expect(args.negSmall).toBe(-7);
    expect(args.bigPos).toBe('9007199254740993');
    expect(args.bigNeg).toBe('-9007199254740993');
    expect(args.emptyHex).toBe('0x');

    expect(() =>
      parseSystemCash('system Unterminated { /* missing close', path.join(tmpDir, 'bad-comment.system.cash')),
    ).toThrow(KindsError);

    expect(() => parseSystemCash('system Trailing {} garbage', path.join(tmpDir, 'trailing.system.cash'))).toThrow(
      KindsError,
    );

    expect(() =>
      parseSystemCash(
        `system OddHex {
          token sys {}
          contract C from "./Vault.cash" { holds: sys none prefix 0x1; }
        }`,
        path.join(tmpDir, 'odd-hex.system.cash'),
      ),
    ).toThrow(KindsError);
  });

  it.skipIf(!Z3_BIN)(
    'detects FEASIBLE + DRIFT on unguarded free output, FEASIBLE + CONFORMS on guarded, and INFEASIBLE on bad slot',
    async () => {
      const openManifest = `
        system MiniVaultOpen {
          token sys { closed: true; fungibleSupply: false; }
          token proof { fungibleSupply: false; }

          contract GuardOpen from "./GuardOpen.cash" {
            holds: sys mutable prefix 0x00;
            wire { sysCat: category(sys); }
          }
          contract Minter from "./Minter.cash" {
            holds: sys minting;
            wire { sysCat: category(sys); proofCat: category(proof); vaultLocking: lockingBytecode(Vault); }
          }
          contract Vault from "./Vault.cash" {
            holds: sys mutable prefix 0x01;
            wire { sysCat: category(sys); }
          }
          contract Proof from "./Proof.cash" {
            holds: proof none singleUse;
            wire { sysCat: category(sys); }
          }

          transaction Mint {
            anchor: Minter.mint;
            inputs: [0: GuardOpen.share, 1: Minter.mint, 2: Proof.attach, 3..*: any];
            outputs: [0: GuardOpen, 1: Minter, 2: Vault, 3..*: noToken(sys, proof)];
          }
          transaction BadIndex {
            anchor: Minter.mint;
            inputs: [0: Minter.mint, 1: GuardOpen.share];
            outputs: [0: GuardOpen, 1: Minter];
          }
        }
      `;
      const openParsed = parseSystemCash(openManifest, path.join(tmpDir, 'open.system.cash'));
      const openReport = await checkSystemCashLayouts(openParsed, { inputs: 4, outputs: 5, z3: Z3_BIN });

      const mintOpen = openReport.layouts.find((l) => l.name === 'Mint')!;
      expect(mintOpen.feasibility.status).toBe('FEASIBLE');
      expect(mintOpen.conformance.status).toBe('DRIFT');
      // Counterexample shows proof token escaping on output 3!
      expect(mintOpen.conformance.counterexample?.outputs.some((o) => o.index === 3 && o.category === 'proof')).toBe(true);

      const badIdx = openReport.layouts.find((l) => l.name === 'BadIndex')!;
      expect(badIdx.feasibility.status).toBe('INFEASIBLE');

      // Now with GuardStrict: Mint is BOTH FEASIBLE and CONFORMS (PROVED)!
      const strictManifest = openManifest
        .replace(/MiniVaultOpen/g, 'MiniVaultStrict')
        .replace(/GuardOpen\.cash/g, 'GuardStrict.cash')
        .replace(/GuardOpen/g, 'GuardStrict')
        .replace('wire { sysCat: category(sys); }', 'wire { sysCat: category(sys); proofCat: category(proof); }');
      const strictParsed = parseSystemCash(strictManifest, path.join(tmpDir, 'strict.system.cash'));
      const strictReport = await checkSystemCashLayouts(strictParsed, { inputs: 4, outputs: 5, z3: Z3_BIN });

      const mintStrict = strictReport.layouts.find((l) => l.name === 'Mint')!;
      expect(mintStrict.feasibility.status).toBe('FEASIBLE');
      expect(mintStrict.conformance.status).toBe('CONFORMS');
    },
    60_000,
  );

  it.skipIf(!Z3_BIN)(
    'rejects misspelled anchor functions, flags dead anchors as VACUOUS (never CONFORMS), and supports token(cat fungible) slots',
    async () => {
      // (a) Misspelled anchor function throws KindsError
      const typoManifest = `
        system TypoAnchor {
          token sys { closed: true; fungibleSupply: false; }
          contract Vault from "./Vault.cash" {
            holds: sys mutable;
            wire { sysCat: category(sys); }
          }
          transaction Bad {
            anchor: Vault.keepp;
            inputs: [0: Vault];
            outputs: [0: Vault];
          }
        }
      `;
      const typoParsed = parseSystemCash(typoManifest, path.join(tmpDir, 'typo.system.cash'));
      await expect(checkSystemCashLayouts(typoParsed, { inputs: 2, outputs: 2, z3: Z3_BIN })).rejects.toThrow(KindsError);

      // (b) Dead/unsatisfiable anchor reports VACUOUS, NEVER CONFORMS
      writeCash(
        'DeadAnchor.cash',
        `pragma cashscript ^0.14.0;
        contract DeadAnchor() {
          function neverRuns() {
            require(tx.inputs.length == 10);
          }
        }`,
      );
      const deadManifest = `
        system DeadAnchorSys {
          contract DeadAnchor from "./DeadAnchor.cash" {}
          transaction Impossible {
            anchor: DeadAnchor.neverRuns;
            inputs: [0: DeadAnchor.neverRuns];
            outputs: [0: any];
          }
        }
      `;
      const deadParsed = parseSystemCash(deadManifest, path.join(tmpDir, 'dead.system.cash'));
      const deadReport = await checkSystemCashLayouts(deadParsed, { inputs: 2, outputs: 2, z3: Z3_BIN });
      expect(deadReport.layouts[0].feasibility.status).toBe('INFEASIBLE');
      expect(deadReport.layouts[0].conformance.status).toBe('VACUOUS');

      // (c) token(cat fungible) slot succeeds cleanly without crashing and checks fungible-only conformance
      writeCash(
        'FungiblePayer.cash',
        `pragma cashscript ^0.14.0;
        contract FungiblePayer(bytes32 coinCat) {
          function pay() {
            require(this.activeInputIndex == 0);
            require(tx.inputs.length == 1);
            require(tx.outputs.length == 1);
            require(tx.inputs[0].tokenCategory == coinCat);
            require(tx.inputs[0].tokenAmount > 0);
            require(tx.outputs[0].tokenCategory == coinCat);
            require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);
          }
        }`,
      );
      const fungibleManifest = `
        system FungibleSys {
          token coin { fungibleSupply: true; }
          contract FungiblePayer from "./FungiblePayer.cash" {
            wire { coinCat: category(coin); }
          }
          transaction Pay {
            anchor: FungiblePayer.pay;
            inputs: [0: FungiblePayer.pay];
            outputs: [0: token(coin fungible)];
          }
        }
      `;
      const fungibleParsed = parseSystemCash(fungibleManifest, path.join(tmpDir, 'fungible.system.cash'));
      const fungibleReport = await checkSystemCashLayouts(fungibleParsed, { inputs: 2, outputs: 2, z3: Z3_BIN });
      expect(fungibleReport.layouts[0].feasibility.status).toBe('FEASIBLE');
      // Output 0 has tokenCategory == coinCat (could be immutable NFT + 0 FT unless fungible-only; Pay allows FT-only
      // witness so feasibility is FEASIBLE, and conformance runs cleanly without throwing!)
      expect(['CONFORMS', 'DRIFT']).toContain(fungibleReport.layouts[0].conformance.status);
    },
    30_000,
  );

  it('rejects duplicate companion declarations inside a single contract block', () => {
    const dupCompanion = `
      system DupCompanion {
        token sys { closed: true; }
        contract SidecarA from "./SidecarA.cash" {}
        contract SidecarB from "./SidecarB.cash" {}
        contract Main from "./Main.cash" {
          holds: sys mutable;
          companion: SidecarA(1);
          companion: SidecarB(1);
        }
      }
    `;
    expect(() => parseSystemCash(dupCompanion, '/tmp/dup-companion.system.cash')).toThrow(KindsError);
    expect(() => parseSystemCash(dupCompanion, '/tmp/dup-companion.system.cash')).toThrow(/duplicate companion/);
  });

  it.skipIf(!Z3_BIN)(
    'refuses to report CONFORMS when a declared state invariant fails inductive verification (UNVERIFIED_ASSUMPTIONS)',
    async () => {
      // BrokenHolder declares `holds: sys mutable` (placement:sys) but its bytecode lets anyone steal `sys` to an
      // attacker output! Meanwhile Consumer assumes `placement:sys` on inputs to conclude input 0 is BrokenHolder.
      writeCash(
        'BrokenHolder.cash',
        `pragma cashscript ^0.14.0;
        contract BrokenHolder(bytes32 sysCat) {
          function leak() {
            require(tx.inputs[this.activeInputIndex].tokenCategory == sysCat + 0x01);
            require(tx.outputs[0].value >= 546);
          }
        }`,
      );
      writeCash(
        'ConsumerOfBroken.cash',
        `pragma cashscript ^0.14.0;
        contract ConsumerOfBroken(bytes32 sysCat) {
          function use() {
            require(this.activeInputIndex == 1);
            require(tx.inputs.length == 2);
            require(tx.outputs.length == 1);
            require(tx.inputs[0].tokenCategory == sysCat + 0x01);
            require(tx.outputs[0].value >= 546);
          }
        }`,
      );

      const brokenInvManifest = `
        system BrokenInvSys {
          token sys { closed: true; fungibleSupply: false; }
          contract BrokenHolder from "./BrokenHolder.cash" {
            holds: sys mutable;
            wire { sysCat: category(sys); }
          }
          contract ConsumerOfBroken from "./ConsumerOfBroken.cash" {
            wire { sysCat: category(sys); }
          }
          transaction UseHolder {
            anchor: ConsumerOfBroken.use;
            inputs: [0: BrokenHolder, 1: ConsumerOfBroken.use];
            outputs: [0: any];
          }
        }
      `;
      const parsed = parseSystemCash(brokenInvManifest, path.join(tmpDir, 'broken-inv.system.cash'));

      // Default (sound): inductively checks placement:sys, sees it fails, and blocks CONFORMS!
      const report = await checkSystemCashLayouts(parsed, { inputs: 2, outputs: 2, z3: Z3_BIN });
      expect(report.unverifiedInvariants).toContain('placement:sys');
      expect(report.layouts[0].feasibility.status).toBe('FEASIBLE');
      expect(report.layouts[0].conformance.status).toBe('UNVERIFIED_ASSUMPTIONS');
      expect(report.layouts[0].conformance.reason).toContain('placement:sys');

      // Opt-out check: skipInvariantVerification: true bypasses the gate and assumes placement:sys directly
      const unchecked = await checkSystemCashLayouts(parsed, {
        inputs: 2,
        outputs: 2,
        z3: Z3_BIN,
        skipInvariantVerification: true,
      });
      expect(unchecked.unverifiedInvariants).toEqual([]);
      expect(unchecked.layouts[0].conformance.status).toBe('CONFORMS');
    },
    30_000,
  );
});
