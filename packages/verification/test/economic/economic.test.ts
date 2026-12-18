import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import BorrowingArtifact from '@paryonusd/contracts/dist/artifacts/Borrowing.js';
import manageArtifact from '@paryonusd/contracts/dist/artifacts/manage.js';
import { compileString } from 'cashc';
import { KindsError, parseSystemCash, verifyEconomicInvariants, verifyEconomicSystemCash } from '../../src/index.js';
import { declareTx } from '../../src/engine/model.js';
import { interpret } from '../../src/engine/script/interpreter.js';
import { asmToScript, inlineFunctions } from '../../src/engine/script/script.js';
import { bigNumToBytes, constBytes } from '../../src/engine/script/value.js';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import { getContext } from '../../src/engine/z3.js';
import { Z3_BIN } from '../support/corpus.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const MECENAS_PATH = path.join(REPO_ROOT, 'examples/mecenas.cash');

describe('.system.cash struct and invariant parser', () => {
  it('computes sequential struct field offsets and parses invariant expressions', () => {
    const parsed = parseSystemCash(
      `system Demo {
        struct PriceState {
          byte id;
          bytes4 timestamp;
          bytes4 oraclePrice;
        }
        struct LoanState {
          byte id;
          bytes6 borrowedAmount;
          bytes6 amountBeingRedeemed;
        }
        contract Borrowing from "./Borrowing.cash" {}
        invariant Ratio on Borrowing.borrow {
          require(in[1].PriceState.oraclePrice > 0);
          assert((out[2].LoanState.borrowedAmount * 11 * 100_000_000) <= out[2].value * 10 * in[1].PriceState.oraclePrice);
        }
      }`,
      '/tmp/demo.system.cash',
    );
    const price = parsed.structs.get('PriceState');
    expect(price?.totalLength).toBe(9);
    expect(price?.fields).toEqual([
      { name: 'id', type: 'byte', offset: 0, len: 1 },
      { name: 'timestamp', type: 'bytes4', offset: 1, len: 4 },
      { name: 'oraclePrice', type: 'bytes4', offset: 5, len: 4 },
    ]);
    const loan = parsed.structs.get('LoanState');
    expect(loan?.totalLength).toBe(13);
    expect(loan?.fields[1]).toEqual({ name: 'borrowedAmount', type: 'bytes6', offset: 1, len: 6 });
    expect(loan?.fields[2]).toEqual({ name: 'amountBeingRedeemed', type: 'bytes6', offset: 7, len: 6 });
    expect(parsed.invariants).toHaveLength(1);
    expect(parsed.invariants[0].requires).toHaveLength(1);
    expect(parsed.invariants[0].assertions).toHaveLength(1);
  });

  it('rejects unknown struct or field references in invariants', () => {
    expect(() =>
      parseSystemCash(
        `system Bad {
          struct S { byte a; }
          contract C from "./C.cash" {}
          invariant I on C.f { assert(out[0].S.missing == 1); }
        }`,
        '/tmp/bad.system.cash',
      ),
    ).toThrow(KindsError);
  });
});

describe.skipIf(Z3_BIN === undefined)('economic bytecode arithmetic & truncation semantics (Z3_BIN)', () => {
  it('models exact BCH truncation-toward-zero OP_DIV and OP_MOD across all four sign combinations', async () => {
    const src = `
      contract TruncCheck() {
        function check(int a, int b) {
          int q = a / b;
          int r = a % b;
          require(tx.outputs[0].value == q + 100);
          require(tx.outputs[1].value == r + 100);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    const parsed = parseSystemCash(
      `system TruncSys {
        contract TruncCheck from "./TruncCheck.cash" {}
        invariant PosPos on TruncCheck.check {
          require(a == 7 && b == 2);
          assert(out[0].value == 103 && out[1].value == 101);
        }
        invariant NegPos on TruncCheck.check {
          require(a == -7 && b == 2);
          assert(out[0].value == 97 && out[1].value == 99);
        }
        invariant PosNeg on TruncCheck.check {
          require(a == 7 && b == -2);
          assert(out[0].value == 97 && out[1].value == 101);
        }
        invariant NegNeg on TruncCheck.check {
          require(a == -7 && b == -2);
          assert(out[0].value == 103 && out[1].value == 99);
        }
        invariant DivByZeroVacuous on TruncCheck.check {
          require(b == 0);
          assert(out[0].value == 100);
        }
      }`,
      '/tmp/trunc.system.cash',
    );
    const report = await verifyEconomicInvariants(
      {
        system: 'TruncSys',
        contracts: [{ name: 'TruncCheck', artifact }],
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 1, outputs: 2 },
    );
    const byName = new Map(report.invariants.map((r) => [r.name, r]));
    expect(byName.get('PosPos')?.status).toBe('PROVED');
    expect(byName.get('NegPos')?.status).toBe('PROVED');
    expect(byName.get('PosNeg')?.status).toBe('PROVED');
    expect(byName.get('NegNeg')?.status).toBe('PROVED');
    // Division by zero fails the script on BCH, so b == 0 is unreachable (VACUOUS, never PROVED)
    expect(byName.get('DivByZeroVacuous')?.status).toBe('VACUOUS');
    expect(byName.get('DivByZeroVacuous')?.positiveControl.status).toBe('VACUOUS');
  });

  it('tracks OP_CAT + OP_NUM2BIN commitment slices and rejects vacuous preconditions', async () => {
    const src = `
      contract Vault() {
        function update(int delta) {
          require(delta >= 0);
          int prev = int(tx.inputs[0].nftCommitment.slice(1, 5));
          int next = prev + delta;
          bytes5 nextCommit = 0x01 + toPaddedBytes(next, 4);
          require(tx.outputs[0].nftCommitment == nextCommit);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    const parsed = parseSystemCash(
      `system VaultSys {
        struct VaultState { byte tag; bytes4 balance; }
        contract Vault from "./Vault.cash" {}
        invariant Monotonic on Vault.update {
          assert(out[0].VaultState.balance >= in[0].VaultState.balance);
        }
        invariant VacuousPrecond on Vault.update {
          require(delta < 0);
          assert(out[0].VaultState.balance == 0);
        }
      }`,
      '/tmp/vault.system.cash',
    );
    const report = await verifyEconomicInvariants(
      {
        system: 'VaultSys',
        contracts: [{ name: 'Vault', artifact }],
        structs: parsed.structs,
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    const byName = new Map(report.invariants.map((r) => [r.name, r]));
    expect(byName.get('Monotonic')?.status).toBe('PROVED');
    expect(byName.get('Monotonic')?.positiveControl.status).toBe('REACHABLE');
    expect(byName.get('Monotonic')?.logic).toBe('QF_LIA');
    expect(byName.get('VacuousPrecond')?.status).toBe('VACUOUS');
  });

  it('rejects empty invariant assertions instead of trivially returning PROVED', async () => {
    const artifact = compileString('contract C() { function f() { require(tx.outputs[0].value >= 0); } }') as Artifact;
    await expect(
      verifyEconomicInvariants(
        {
          system: 'EmptyAssert',
          contracts: [{ name: 'C', artifact }],
          invariants: [{ name: 'Empty', contract: 'C', fn: 'f', requires: [], assertions: [] }],
        },
        { z3: Z3_BIN, inputs: 1, outputs: 1 },
      ),
    ).rejects.toThrow(/at least one assertion/);
  });

  it('constant-folds constant division in QF_LIA expressions like x * (1000 / 3) and rejects / 0', async () => {
    const src = `
      contract ConstDiv() {
        function scale(int x) {
          require(x >= 1);
          require(tx.outputs[0].value == x * 333);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    const parsed = parseSystemCash(
      `system ConstDivSys {
        contract ConstDiv from "./ConstDiv.cash" {}
        invariant FoldedLinear on ConstDiv.scale {
          assert(out[0].value == x * (1000 / 3));
        }
      }`,
      '/tmp/const-div.system.cash',
    );
    const report = await verifyEconomicInvariants(
      {
        system: 'ConstDivSys',
        contracts: [{ name: 'ConstDiv', artifact }],
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(report.invariants[0].status).toBe('PROVED');
    expect(report.invariants[0].logic).toBe('QF_LIA');

    const divZeroParsed = parseSystemCash(
      `system DivZeroSys {
        contract ConstDiv from "./ConstDiv.cash" {}
        invariant BadConstDiv on ConstDiv.scale {
          assert(out[0].value == x * (1000 / 0));
        }
      }`,
      '/tmp/div-zero.system.cash',
    );
    await expect(
      verifyEconomicInvariants(
        {
          system: 'DivZeroSys',
          contracts: [{ name: 'ConstDiv', artifact }],
          invariants: divZeroParsed.invariants,
        },
        { z3: Z3_BIN, inputs: 1, outputs: 1 },
      ),
    ).rejects.toThrow(/division by zero/);
  });

  it('pins concrete bytes constructor seeds to constructorParams and uses unique div symbols across interpret calls', async () => {
    const src = `
      contract SeededDiv(int rate) {
        function check(int amount) {
          require(amount >= 10);
          require(tx.outputs[0].value == amount / 3 + rate);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    // Verify two interpret() calls on the same SymbolicTx do not collide on divq_0/divr_0
    const z3 = await getContext();
    const tx = declareTx(z3, 2, 1);
    const code = inlineFunctions(asmToScript(artifact.bytecode));
    const seed = constBytes(bigNumToBytes(500n));
    const paths0 = interpret(z3, tx, code, {
      activeIndex: 0,
      initialStack: [{ k: 'num', e: tx.inputs[0].value }, seed],
      economicMode: true,
    });
    const paths1 = interpret(z3, tx, code, {
      activeIndex: 1,
      initialStack: [{ k: 'num', e: tx.inputs[1].value }, seed],
      economicMode: true,
    });
    const text0 = paths0.flatMap((p) => p.constraints.map((c) => c.toString())).join('\n');
    const text1 = paths1.flatMap((p) => p.constraints.map((c) => c.toString())).join('\n');
    expect(text0).toContain(`${tx.prefix}divq_0`);
    expect(text1).toContain(`${tx.prefix}divq_1`);
    expect(text1).not.toContain(`${tx.prefix}divq_0`);

    // Verify concrete bytes seed pins constructorParam `rate` to 500
    const parsed = parseSystemCash(
      `system SeededSys {
        contract SeededDiv from "./SeededDiv.cash" {}
        invariant RatePinned on SeededDiv.check {
          assert(rate == 500 && out[0].value >= 503);
        }
      }`,
      '/tmp/seeded.system.cash',
    );
    const report = await verifyEconomicInvariants(
      {
        system: 'SeededSys',
        contracts: [{ name: 'SeededDiv', artifact, seeds: [seed] }],
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 2, outputs: 1 },
    );
    expect(report.invariants[0].status).toBe('PROVED');
    expect(report.invariants[0].positiveControl.witness?.constructorParams.rate).toBe(500n);
  });
});

describe.skipIf(Z3_BIN === undefined)('Mecenas.cash economic invariants & mutation testing (Z3_BIN)', () => {
  it('proves PledgeConservation universally over symbolic pledge and refutes weakened mutant', async () => {
    const mecenasSystem = parseSystemCash(
      `system MecenasSystem {
        contract Mecenas from "${MECENAS_PATH}" {}

        invariant PledgeConservation on Mecenas.receive {
          assert(
            (out[0].value == pledge && out[1].value == in[0].value - pledge - 1000) ||
            (out[0].value == in[0].value - 1000 && in[0].value <= 2 * pledge + 2000)
          );
        }
      }`,
      path.join(REPO_ROOT, 'examples/mecenas.system.cash'),
    );

    const report = await verifyEconomicSystemCash(mecenasSystem, { z3: Z3_BIN, inputs: 2, outputs: 3 });
    const res = report.invariants[0];
    expect(res.status).toBe('PROVED');
    expect(res.positiveControl.status).toBe('REACHABLE');
    expect(res.logic).toBe('QF_LIA');
    expect(res.warnings).toEqual([]);

    // Mutation test: weaken `tx.outputs[0].value == pledge` to `>= pledge - 1`
    const originalSource = fs.readFileSync(MECENAS_PATH, 'utf8');
    const mutatedSource = originalSource.replace(
      'require(tx.outputs[0].value == pledge);',
      'require(tx.outputs[0].value >= pledge - 1);',
    );
    expect(mutatedSource).not.toBe(originalSource);
    const mutatedArtifact = compileString(mutatedSource) as Artifact;

    const mutReport = await verifyEconomicInvariants(
      {
        system: 'MecenasMutant',
        contracts: [{ name: 'Mecenas', artifact: mutatedArtifact }],
        invariants: mecenasSystem.invariants,
      },
      { z3: Z3_BIN, inputs: 2, outputs: 3 },
    );
    const mutRes = mutReport.invariants[0];
    expect(mutRes.status).toBe('COUNTEREXAMPLE');
    expect(mutRes.positiveControl.status).toBe('REACHABLE');
    expect(mutRes.counterexample).toBeDefined();
    const cex = mutRes.counterexample!;
    const pledge = cex.constructorParams.pledge;
    const in0 = cex.inputs.find((i) => i.index === 0)!;
    const out0 = cex.outputs.find((o) => o.index === 0)!;
    // In the counterexample, it took the non-drain branch (in0 > 2*pledge + 2000) and violated out0 == pledge!
    expect(in0.value > 2n * pledge + 2000n).toBe(true);
    expect(out0.value !== pledge).toBe(true);
    expect(out0.value >= pledge - 1n).toBe(true);
  });
});

describe.skipIf(Z3_BIN === undefined)('ParyonUSD v1 Borrowing.cash economic invariants & mutation testing (Z3_BIN)', () => {
  const borrowingSystem = parseSystemCash(
    `system ParyonUSDBorrowing {
      struct PriceState {
        byte id;
        bytes4 timestamp;
        bytes4 oraclePrice;
      }

      struct LoanState {
        byte id;
        bytes6 borrowedAmount;
        bytes6 amountBeingRedeemed;
        byte flags;
        bytes4 period;
        bytes2 interestRate;
        bytes2 startingInterest;
        bytes5 managerConfig;
      }

      contract Borrowing from "@paryonusd/contracts/dist/artifacts/Borrowing.js" {}

      invariant MinDebt on Borrowing.borrow {
        assert(out[2].LoanState.borrowedAmount >= 100_00);
      }

      invariant DebtAccountingConservation on Borrowing.borrow {
        assert(
          out[2].LoanState.borrowedAmount == in[0].tokenAmount - out[0].tokenAmount &&
          out[2].LoanState.borrowedAmount == out[6].tokenAmount
        );
      }

      invariant BorrowingFeeFloor on Borrowing.borrow {
        assert(out[4].value >= 1000);
      }

      invariant BorrowingFeeRateCap on Borrowing.borrow {
        require(out[4].value > 1000);
        assert(out[4].value * 10_000 * in[1].PriceState.oraclePrice <= out[2].LoanState.borrowedAmount * 100_000_000 * 25);
      }

      invariant InitialRedemptionZero on Borrowing.borrow {
        assert(out[2].LoanState.amountBeingRedeemed == 0);
      }

      invariant CollateralRatio110 on Borrowing.borrow {
        require(in[1].PriceState.oraclePrice > 0);
        assert(out[2].LoanState.borrowedAmount * 11 * 100_000_000 <= out[2].value * 10 * in[1].PriceState.oraclePrice);
      }

      invariant CollateralRatio110_Unconditional on Borrowing.borrow {
        assert(out[2].LoanState.borrowedAmount * 11 * 100_000_000 <= out[2].value * 10 * in[1].PriceState.oraclePrice);
      }
    }`,
    path.join(REPO_ROOT, 'packages/verification/paryon-borrowing.system.cash'),
  );

  it('proves MinDebt, DebtAccountingConservation, BorrowingFeeFloor, InitialRedemptionZero, and 110% CollateralRatio directly from compiled Borrowing bytecode', async () => {
    const report = await verifyEconomicInvariants(
      {
        system: borrowingSystem.name,
        contracts: [{ name: 'Borrowing', artifact: BorrowingArtifact as unknown as Artifact }],
        structs: borrowingSystem.structs,
        invariants: borrowingSystem.invariants,
      },
      { z3: Z3_BIN, inputs: 5, outputs: 10 },
    );

    const byName = new Map(report.invariants.map((r) => [r.name, r]));
    for (const inv of borrowingSystem.invariants) {
      const r = byName.get(inv.name)!;
      expect(r.positiveControl.status, `${inv.name} positive control`).toBe('REACHABLE');
      expect(r.status, `${inv.name} status`).toBe('PROVED');
      expect(r.warnings, `${inv.name} warnings`).toEqual([]);
    }
    expect(byName.get('CollateralRatio110')?.logic).toBe('QF_NIA');
    expect(byName.get('CollateralRatio110_Unconditional')?.logic).toBe('QF_NIA');
    expect(byName.get('BorrowingFeeRateCap')?.logic).toBe('QF_NIA');
  });

  it('catches under-collateralized borrow mutant (+1 to maxBorrow) with exact numeric counterexample', async () => {
    const source = (BorrowingArtifact as unknown as { source: string }).source;
    const mutatedSource = source
      .replace('pragma cashscript ^0.13.0;', 'pragma cashscript ^0.14.0;')
      .replace(
        'require(borrowedAmount <= maxBorrow, "Invalid borrow amount, exceeds maxBorrow");',
        'require(borrowedAmount <= maxBorrow + 1, "Invalid borrow amount, exceeds maxBorrow");',
      );
    expect(mutatedSource).not.toBe(source);
    const mutatedArtifact = compileString(mutatedSource) as Artifact;

    const report = await verifyEconomicInvariants(
      {
        system: 'BorrowingMutant',
        contracts: [{ name: 'Borrowing', artifact: mutatedArtifact }],
        structs: borrowingSystem.structs,
        invariants: borrowingSystem.invariants.filter((i) => i.name === 'CollateralRatio110'),
      },
      { z3: Z3_BIN, inputs: 5, outputs: 10 },
    );
    const r = report.invariants[0];
    expect(r.status).toBe('COUNTEREXAMPLE');
    expect(r.positiveControl.status).toBe('REACHABLE');
    expect(r.logic).toBe('QF_NIA');
    const cex = r.counterexample!;
    const oraclePrice = cex.inputs.find((i) => i.index === 1)!.fields['PriceState.oraclePrice'];
    const out2 = cex.outputs.find((o) => o.index === 2)!;
    const collateral = out2.value;
    const borrowed = out2.fields['LoanState.borrowedAmount'];
    expect(oraclePrice > 0n).toBe(true);
    expect(borrowed >= 10000n).toBe(true);
    // Exact violation of 110% collateralization ratio:
    expect(borrowed * 11n * 100_000_000n > collateral * 10n * oraclePrice).toBe(true);
    // Yet accepted by the mutated contract (`borrowed <= ((collateral * 10) / 11) * oraclePrice / 100_000_000 + 1`):
    const maxBorrow = (((collateral * 10n) / 11n) * oraclePrice) / 100_000_000n;
    expect(borrowed <= maxBorrow + 1n).toBe(true);
  });
});

describe.skipIf(Z3_BIN === undefined)('ParyonUSD v1 manage.cash economic invariants & mutation testing (Z3_BIN)', () => {
  const manageSystem = parseSystemCash(
    `system ParyonUSDManage {
      struct PriceState {
        byte id;
        bytes4 timestamp;
        bytes4 oraclePrice;
      }

      struct LoanState {
        byte id;
        bytes6 borrowedAmount;
        bytes6 amountBeingRedeemed;
        byte flags;
        bytes4 period;
        bytes2 interestRate;
        bytes2 startingInterest;
        bytes5 managerConfig;
      }

      contract manageLoan from "@paryonusd/contracts/dist/artifacts/manage.js" {}

      invariant NoCollateralWithdrawalDuringRedemption on manageLoan.manage {
        require(in[1].LoanState.amountBeingRedeemed > 0);
        assert(out[1].value >= in[1].value);
      }

      invariant RepaidPusdBurned on manageLoan.manage {
        require(repayAmount > 0);
        assert(
          (out[5].script == BURN && out[5].tokenAmount == repayAmount) ||
          (out[2].script == BURN && out[2].tokenAmount == repayAmount)
        );
      }

      invariant ContinuedLoanAccounting on manageLoan.manage {
        require(in[1].LoanState.amountBeingRedeemed > 0);
        assert(
          out[1].LoanState.borrowedAmount == in[1].LoanState.borrowedAmount - repayAmount &&
          out[1].LoanState.amountBeingRedeemed == in[1].LoanState.amountBeingRedeemed &&
          out[1].LoanState.borrowedAmount >= 100_00
        );
      }

      invariant ContinuedLoanCollateralRatio110 on manageLoan.manage {
        require(in[1].LoanState.amountBeingRedeemed > 0);
        assert(out[1].LoanState.borrowedAmount * 11 * 100_000_000 <= out[1].value * 10 * in[0].PriceState.oraclePrice);
      }
    }`,
    path.join(REPO_ROOT, 'packages/verification/paryon-manage.system.cash'),
  );

  it('proves redemption collateral lock, PUSD burn accounting, state preservation, and 110% CR directly from compiled manage bytecode', async () => {
    const report = await verifyEconomicInvariants(
      {
        system: manageSystem.name,
        contracts: [{ name: 'manageLoan', artifact: manageArtifact as unknown as Artifact }],
        structs: manageSystem.structs,
        invariants: manageSystem.invariants,
      },
      { z3: Z3_BIN, inputs: 6, outputs: 7 },
    );

    const byName = new Map(report.invariants.map((r) => [r.name, r]));
    for (const inv of manageSystem.invariants) {
      const r = byName.get(inv.name)!;
      expect(r.positiveControl.status, `${inv.name} positive control`).toBe('REACHABLE');
      expect(r.status, `${inv.name} status`).toBe('PROVED');
      expect(r.warnings, `${inv.name} warnings`).toEqual([]);
    }
  });

  it('catches collateral withdrawal during active redemption when guard is mutated out', async () => {
    const source = (manageArtifact as unknown as { source: string }).source;
    const mutatedSource = source
      .replace('pragma cashscript ^0.13.0;', 'pragma cashscript ^0.14.0;')
      .replace(
        'require(newCollateral >= collateral, "Cannot withdraw collateral during redemptions");',
        'require(newCollateral >= 0);',
      );
    expect(mutatedSource).not.toBe(source);
    const mutatedArtifact = compileString(mutatedSource) as Artifact;

    const report = await verifyEconomicInvariants(
      {
        system: 'ManageMutant',
        contracts: [{ name: 'manageLoan', artifact: mutatedArtifact }],
        structs: manageSystem.structs,
        invariants: manageSystem.invariants.filter((i) => i.name === 'NoCollateralWithdrawalDuringRedemption'),
      },
      { z3: Z3_BIN, inputs: 6, outputs: 7 },
    );
    const r = report.invariants[0];
    expect(r.status).toBe('COUNTEREXAMPLE');
    expect(r.positiveControl.status).toBe('REACHABLE');
    const cex = r.counterexample!;
    const in1 = cex.inputs.find((i) => i.index === 1)!;
    const out1 = cex.outputs.find((o) => o.index === 1)!;
    expect(in1.fields['LoanState.amountBeingRedeemed'] > 0n).toBe(true);
    expect(out1.value < in1.value).toBe(true);
  });

  it('caches positive-control reachability across matching preconditions while preserving VACUOUS and auto QF_LIA/QF_NIA logic', async () => {
    const src = `
      contract LinearVault() {
        function deposit(int amount) {
          require(amount >= 10);
          require(tx.outputs[0].value == tx.inputs[0].value + amount);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    const parsed = parseSystemCash(
      `system CacheLogicSys {
        contract LinearVault from "./LinearVault.cash" {}
        invariant PosFirst on LinearVault.deposit {
          assert(out[0].value >= in[0].value + 10);
        }
        invariant PosCached on LinearVault.deposit {
          assert(out[0].value > in[0].value);
        }
        invariant NonlinearAssert on LinearVault.deposit {
          assert(amount * amount >= 100);
        }
        invariant DistinctVacuous on LinearVault.deposit {
          require(amount < 0);
          assert(out[0].value == 0);
        }
      }`,
      '/tmp/cache-logic.system.cash',
    );
    const report = await verifyEconomicInvariants(
      {
        system: 'CacheLogicSys',
        contracts: [{ name: 'LinearVault', artifact }],
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    const byName = new Map(report.invariants.map((r) => [r.name, r]));
    expect(byName.get('PosFirst')?.status).toBe('PROVED');
    expect(byName.get('PosFirst')?.logic).toBe('QF_LIA');
    expect(byName.get('PosCached')?.status).toBe('PROVED');
    expect(byName.get('PosCached')?.logic).toBe('QF_LIA');
    expect(byName.get('PosCached')?.positiveControl.status).toBe('REACHABLE');
    expect(byName.get('PosCached')?.positiveControl.ms).toBe(0);
    expect(byName.get('NonlinearAssert')?.status).toBe('PROVED');
    expect(byName.get('NonlinearAssert')?.logic).toBe('QF_NIA');
    expect(byName.get('NonlinearAssert')?.positiveControl.status).toBe('REACHABLE');
    expect(byName.get('NonlinearAssert')?.positiveControl.ms).toBe(0);
    expect(byName.get('DistinctVacuous')?.status).toBe('VACUOUS');
    expect(byName.get('DistinctVacuous')?.positiveControl.status).toBe('VACUOUS');
  });

  it('returns UNKNOWN (instead of aborting the batch) when a function fails bytecode inlining or symbolic interpretation', async () => {
    const validArtifact = compileString(`pragma cashscript ^0.14.0;
      contract GoodVault() {
        function spend(int amount) {
          require(amount >= 10);
          require(tx.outputs[0].value >= amount);
        }
      }`) as Artifact;

    // Synthetic artifact with an unhandled opcode (OP_CHECKDATASIG) that causes symbolic interpretation to throw.
    const unsupportedArtifact: Artifact = {
      ...validArtifact,
      contractName: 'OpaqueVault',
      bytecode: 'OP_CHECKDATASIG OP_VERIFY OP_1',
    };
    // Synthetic artifact with an invalid OP_INVOKE target that causes bytecode inlining to throw.
    const badInlineArtifact: Artifact = {
      ...validArtifact,
      contractName: 'BrokenInlineVault',
      bytecode: 'OP_0 OP_INVOKE OP_1',
    };

    const parsed = parseSystemCash(
      `system BatchResilience {
        contract OpaqueVault from "./OpaqueVault.cash" {}
        contract BrokenInlineVault from "./BrokenInlineVault.cash" {}
        contract GoodVault from "./GoodVault.cash" {}
        invariant OpaqueCheck on OpaqueVault.spend {
          assert(out[0].value >= 10);
        }
        invariant BrokenInlineCheck on BrokenInlineVault.spend {
          assert(out[0].value >= 10);
        }
        invariant GoodCheck on GoodVault.spend {
          assert(out[0].value >= 10);
        }
      }`,
      '/tmp/batch-resilience.system.cash',
    );

    const report = await verifyEconomicInvariants(
      {
        system: 'BatchResilience',
        contracts: [
          { name: 'OpaqueVault', artifact: unsupportedArtifact },
          { name: 'BrokenInlineVault', artifact: badInlineArtifact },
          { name: 'GoodVault', artifact: validArtifact },
        ],
        invariants: parsed.invariants,
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );

    const byName = new Map(report.invariants.map((r) => [r.name, r]));
    expect(byName.get('OpaqueCheck')?.status).toBe('UNKNOWN');
    expect(byName.get('OpaqueCheck')?.positiveControl.status).toBe('UNKNOWN');
    expect(byName.get('OpaqueCheck')?.reason).toContain('failed to interpret OpaqueVault.spend');
    expect(byName.get('BrokenInlineCheck')?.status).toBe('UNKNOWN');
    expect(byName.get('BrokenInlineCheck')?.positiveControl.status).toBe('UNKNOWN');
    expect(byName.get('BrokenInlineCheck')?.reason).toContain('failed to inline contract bytecode');
    // Sibling contract in the same verification batch still proves cleanly!
    expect(byName.get('GoodCheck')?.status).toBe('PROVED');
  });

  it('supports all 16 signed/unsigned bit-widths and models uint32 values >= 2^31 without signed-bound truncation', async () => {
    // 1. Parser supports all 16 signed (int8..int64) and unsigned (uint8..uint64) bit-widths with exact offsets & flags
    const allWidths = parseSystemCash(
      `system AllWidths {
        struct SignedPack {
          int8 s1; int16 s2; int24 s3; int32 s4; int40 s5; int48 s6; int56 s7; int64 s8;
        }
        struct UnsignedPack {
          uint8 u1; uint16 u2; uint24 u3; uint32 u4; uint40 u5; uint48 u6; uint56 u7; uint64 u8;
        }
      }`,
      '/tmp/all-widths.system.cash',
    );
    const sp = allWidths.structs.get('SignedPack')!;
    const up = allWidths.structs.get('UnsignedPack')!;
    expect(sp.totalLength).toBe(36);
    expect(up.totalLength).toBe(36);
    expect(sp.fields.map((f) => [f.len, f.unsigned])).toEqual([
      [1, undefined],
      [2, undefined],
      [3, undefined],
      [4, undefined],
      [5, undefined],
      [6, undefined],
      [7, undefined],
      [8, undefined],
    ]);
    expect(up.fields.map((f) => [f.len, f.unsigned])).toEqual([
      [1, true],
      [2, true],
      [3, true],
      [4, true],
      [5, true],
      [6, true],
      [7, true],
      [8, true],
    ]);

    // 2. Contract reading a uint32 timestamp via `slice(0, 4) + 0x00 -> int` (exact #27 uint32 read bytecode) and
    //    packing an updated uint32 via `toPaddedBytes(nextTs, 5).split(4)[0]` (exact #27 uint32 write bytecode).
    const makeClockArtifact = (minTs: number): Artifact =>
      compileString(`pragma cashscript ^0.14.0;
        contract ClockVault() {
          function tick(int delta) {
            require(this.activeInputIndex == 0);
            require(delta >= 0 && delta <= 1000);
            bytes4 rawTs = tx.inputs[0].nftCommitment.split(4)[0];
            int ts = int(rawTs + 0x00);
            require(ts >= ${minTs});
            int nextTs = ts + delta;
            require(nextTs <= 4294967295);
            bytes4 packedNext = toPaddedBytes(nextTs, 5).split(4)[0];
            require(tx.outputs[0].nftCommitment == packedNext);
          }
        }`) as Artifact;

    const validClock = makeClockArtifact(2_500_000_000);
    const clockSys = parseSystemCash(
      `system ClockSys {
        struct Clock { uint32 ts; }
        contract ClockVault from "./ClockVault.cash" {}
        invariant OutputAboveY2038 on ClockVault.tick {
          assert(out[0].Clock.ts >= 2_500_000_000);
        }
        invariant FalseBelowInt32Max on ClockVault.tick {
          assert(in[0].Clock.ts < 2_147_483_648);
        }
      }`,
      '/tmp/clock.system.cash',
    );

    const report = await verifyEconomicInvariants(
      {
        system: 'ClockSys',
        contracts: [{ name: 'ClockVault', artifact: validClock }],
        structs: clockSys.structs,
        invariants: clockSys.invariants,
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );

    const byName = new Map(report.invariants.map((r) => [r.name, r]));
    // Y2038 timestamp >= 2.5e9 (> 2^31) MUST be REACHABLE and PROVED!
    expect(byName.get('OutputAboveY2038')?.positiveControl.status).toBe('REACHABLE');
    expect(byName.get('OutputAboveY2038')?.status).toBe('PROVED');
    // Asserting uint32 < 2^31 MUST be REFUTED (COUNTEREXAMPLE), never falsely PROVED via signed int32 bounds!
    expect(byName.get('FalseBelowInt32Max')?.positiveControl.status).toBe('REACHABLE');
    expect(byName.get('FalseBelowInt32Max')?.status).toBe('COUNTEREXAMPLE');
    expect((byName.get('FalseBelowInt32Max')?.counterexample?.inputs[0]?.fields['Clock.ts'] ?? 0n) >= 2_147_483_648n).toBe(
      true,
    );

    // Mutant check: relaxing minTs by 1 MUST be caught as COUNTEREXAMPLE on OutputAboveY2038!
    const mutatedClock = makeClockArtifact(2_499_999_999);
    const mutantReport = await verifyEconomicInvariants(
      {
        system: 'ClockSysMutant',
        contracts: [{ name: 'ClockVault', artifact: mutatedClock }],
        structs: clockSys.structs,
        invariants: clockSys.invariants.filter((i) => i.name === 'OutputAboveY2038'),
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(mutantReport.invariants[0].positiveControl.status).toBe('REACHABLE');
    expect(mutantReport.invariants[0].status).toBe('COUNTEREXAMPLE');
    expect(mutantReport.invariants[0].counterexample?.outputs[0]?.fields['Clock.ts']).toBe(2_499_999_999n);
  });
});
