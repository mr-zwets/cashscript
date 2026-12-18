// Seam A end-to-end tests: `#27` struct schemas emitted into `cashc` artifacts are consumed
// automatically by `@cashscript/verification` without duplicating `struct` declarations in `.system.cash`.

import { compileString } from 'cashc';
import { parseSystemCash, verifyEconomicInvariants } from '../../src/index.js';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import { Z3_BIN } from '../support/corpus.js';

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

// Mutant: relaxes collateralization check from 110% to 90% and drops the active-redemption withdrawal guard.
const MUTANT_LOAN_VAULT_SRC = STRUCT_LOAN_VAULT_SRC.replace(
  'require(collateralDelta >= 0);',
  'require(collateralDelta >= -100000000);',
).replace(
  'require(newDebt * 11 * 100000000 <= newCollateral * 10 * oraclePrice);',
  'require(newDebt * 9 * 100000000 <= newCollateral * 10 * oraclePrice);',
);

// Note: ZERO `struct` declarations in `.system.cash` — resolved purely from `artifact.structs`!
const SEAM_A_SYSTEM_CASH = `
  system StructLoanSystem {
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

describe.skipIf(Z3_BIN === undefined)('Seam A: cashc #27 artifact structs -> @cashscript/verification (Z3_BIN)', () => {
  it('auto-loads struct schemas from compiled artifact, proves invariants, and catches injected mutants', async () => {
    const artifact = compileString(STRUCT_LOAN_VAULT_SRC) as Artifact;
    expect(artifact.structs).toEqual([
      {
        name: 'PriceOracle',
        fixedSize: 9,
        hasDynamicTail: false,
        fields: [
          { name: 'id', type: 'bytes1', size: 1, offset: 0 },
          { name: 'timestamp', type: 'bytes4', size: 4, offset: 1 },
          { name: 'price', type: 'bytes4', size: 4, offset: 5 },
        ],
      },
      {
        name: 'LoanVault',
        fixedSize: 18,
        hasDynamicTail: false,
        fields: [
          { name: 'id', type: 'bytes1', size: 1, offset: 0 },
          { name: 'debt', type: 'bytes6', size: 6, offset: 1 },
          { name: 'redeemed', type: 'bytes6', size: 6, offset: 7 },
          { name: 'config', type: 'bytes5', size: 5, offset: 13 },
        ],
      },
    ]);

    const parsed = parseSystemCash(SEAM_A_SYSTEM_CASH, '/tmp/seam-a.system.cash');
    expect(parsed.structs.size).toBe(0);

    // Positive run: proves both invariants with NO structs passed outside the artifact
    const goodReport = await verifyEconomicInvariants(
      {
        system: parsed.name,
        contracts: [{ name: 'StructLoanVault', artifact }],
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 2, outputs: 1 },
    );

    const goodByName = new Map(goodReport.invariants.map((r) => [r.name, r]));
    expect(goodByName.get('CollateralRatio')?.status).toBe('PROVED');
    expect(goodByName.get('CollateralRatio')?.positiveControl.status).toBe('REACHABLE');
    expect(goodByName.get('CollateralRatio')?.logic).toBe('QF_NIA');
    expect(goodByName.get('RedemptionNoWithdrawal')?.status).toBe('PROVED');
    expect(goodByName.get('RedemptionNoWithdrawal')?.positiveControl.status).toBe('REACHABLE');

    // Negative control: mutated contract fails BOTH invariants with struct-decoded counterexamples
    const mutantArtifact = compileString(MUTANT_LOAN_VAULT_SRC) as Artifact;
    const badReport = await verifyEconomicInvariants(
      {
        system: `${parsed.name}Mutant`,
        contracts: [{ name: 'StructLoanVault', artifact: mutantArtifact }],
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 2, outputs: 1 },
    );

    const badByName = new Map(badReport.invariants.map((r) => [r.name, r]));
    const ratioCex = badByName.get('CollateralRatio');
    expect(ratioCex?.status).toBe('COUNTEREXAMPLE');
    expect(ratioCex?.counterexample?.outputs[0]?.fields['LoanVault.debt']).toBeDefined();
    expect(ratioCex?.counterexample?.inputs[1]?.fields['PriceOracle.price']).toBeDefined();

    const redeemCex = badByName.get('RedemptionNoWithdrawal');
    expect(redeemCex?.status).toBe('COUNTEREXAMPLE');
    expect(redeemCex?.counterexample?.outputs[0]?.value).toBeLessThan(redeemCex?.counterexample?.inputs[0]?.value ?? 0n);
  });

  it('allows explicit .system.cash struct declarations to supplement or override artifacts without struct metadata', async () => {
    const rawArtifact = compileString(STRUCT_LOAN_VAULT_SRC) as Artifact;
    // Strip `structs` to simulate an already-deployed contract artifact with no struct metadata
    const legacyArtifact: Artifact = {
      contractName: rawArtifact.contractName,
      bytecode: rawArtifact.bytecode,
      constructorInputs: rawArtifact.constructorInputs,
      abi: rawArtifact.abi,
    };

    const withDeclaredStructs = parseSystemCash(
      `system LegacyOverride {
        struct PriceOracle { byte id; bytes4 timestamp; bytes4 price; }
        struct LoanVault { byte id; bytes6 debt; bytes6 redeemed; bytes5 config; }
        contract StructLoanVault from "./StructLoanVault.cash" {}
        invariant RatioLegacy on StructLoanVault.borrow {
          require(in[1].PriceOracle.price > 0);
          assert(out[0].LoanVault.debt * 11 * 100_000_000 <= out[0].value * 10 * in[1].PriceOracle.price);
        }
      }`,
      '/tmp/legacy-override.system.cash',
    );

    const report = await verifyEconomicInvariants(
      {
        system: withDeclaredStructs.name,
        contracts: [{ name: 'StructLoanVault', artifact: legacyArtifact }],
        structs: withDeclaredStructs.structs,
        invariants: withDeclaredStructs.invariants,
      },
      { z3: Z3_BIN, inputs: 2, outputs: 1 },
    );
    expect(report.invariants[0]?.status).toBe('PROVED');
  });
});
