import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  UnexpectedCutSiteError,
  VerifyOptionError,
  checkSystemCashLayouts,
  parseKinds,
  parseSystemCash,
  verifyKinds,
  verifyLoadBearing,
} from '../../src/index.js';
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

describe('walksOutputs free-slot guard and cutSites / expectedCutSites assertions', () => {
  it('throws VerifyOptionError when outputs <= walksOutputs.from', async () => {
    const dir = makeTempDir('verify-walks-');
    const src = `
      pragma cashscript ^0.14.0;
      contract Box() {
        function spend() {
          require(tx.outputs.length >= 1);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'Box.cash'), src);
    const kinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { Box: { source: './Box.cash' } } },
      path.join(dir, 'kinds.json'),
    );

    await expect(verifyKinds(kinds, { inputs: 2, outputs: 3, walksOutputs: { from: 3 } })).rejects.toThrow(
      VerifyOptionError,
    );
    await expect(verifyKinds(kinds, { inputs: 2, outputs: 2, walksOutputs: { from: 3 } })).rejects.toThrow(
      VerifyOptionError,
    );
    await expect(verifyKinds(kinds, { inputs: 2, outputs: 3, walksOutputs: { from: -1 } })).rejects.toThrow(
      VerifyOptionError,
    );
    await expect(verifyLoadBearing(kinds, { inputs: 2, outputs: 2, walksOutputs: { from: 2 } })).rejects.toThrow(
      VerifyOptionError,
    );
    await expect(verifyLoadBearing(kinds, { inputs: 2, outputs: 3, timeoutSeconds: 0 })).rejects.toThrow(VerifyOptionError);
    await expect(verifyLoadBearing(kinds, { inputs: 2, outputs: 3, concurrency: 0 })).rejects.toThrow(VerifyOptionError);
    await expect(verifyLoadBearing(kinds, { inputs: 2, outputs: 3, maxLoopIterations: 0 })).rejects.toThrow(
      VerifyOptionError,
    );
    await expect(verifyLoadBearing(kinds, { inputs: 2, outputs: 3, maxPathsPerFunction: 0 })).rejects.toThrow(
      VerifyOptionError,
    );

    const parsed = parseSystemCash(
      `system WalkSys {
        contract Box from "./Box.cash" {}
      }`,
      path.join(dir, 'walk.system.cash'),
    );
    await expect(checkSystemCashLayouts(parsed, { inputs: 2, outputs: 2, walksOutputs: { from: 2 } })).rejects.toThrow(
      VerifyOptionError,
    );
  });

  it('records capacity, loop-budget, and path-budget cutSites and enforces expectedCutSites', async () => {
    const dir = makeTempDir('verify-cuts-');

    // 1. Capacity cut: reads output[this.activeInputIndex + 2], which exceeds outputs=2 at activeInputIndex >= 0
    const capSrc = `
      pragma cashscript ^0.14.0;
      contract CapCheck() {
        function spend() {
          require(tx.outputs[this.activeInputIndex + 2].value >= 0);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'CapCheck.cash'), capSrc);
    const capKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { CapCheck: { source: './CapCheck.cash' } } },
      path.join(dir, 'kinds-cap.json'),
    );

    // Unexpected cut site fails immediately with UnexpectedCutSiteError
    await expect(
      verifyKinds(capKinds, { inputs: 2, outputs: 2, emitSmt: path.join(dir, 'smt-cap-fail'), expectedCutSites: [] }),
    ).rejects.toThrow(UnexpectedCutSiteError);

    // Explicitly allowing the expected cut sites succeeds and records structured cutSites
    const capRes = await verifyKinds(capKinds, {
      inputs: 2,
      outputs: 2,
      emitSmt: path.join(dir, 'smt-cap-ok'),
      expectedCutSites: ['CapCheck.spend@0', 'CapCheck.spend@1'],
    });
    expect(capRes.cutSites).toHaveLength(2);
    expect(capRes.cutSites[0]).toMatchObject({
      id: 'CapCheck.spend@0',
      contract: 'CapCheck',
      fn: 'spend',
      index: 0,
      reason: 'capacity',
      reads: ['out2'],
    });

    // 2. Loop-budget cut: unbounded symbolic loop hits maxLoopIterations
    const loopSrc = `
      pragma cashscript ^0.14.0;
      contract LoopCheck() {
        function spin(int n) {
          int i = 0;
          do {
            i = i + 1;
          } while (i < n);
          require(i > 0);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'LoopCheck.cash'), loopSrc);
    const loopKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { LoopCheck: { source: './LoopCheck.cash' } } },
      path.join(dir, 'kinds-loop.json'),
    );

    let caughtLoop: unknown;
    try {
      await verifyKinds(loopKinds, {
        inputs: 1,
        outputs: 2,
        maxLoopIterations: 3,
        emitSmt: path.join(dir, 'smt-loop-fail'),
        expectedCutSites: [],
      });
    } catch (err) {
      caughtLoop = err;
    }
    expect(caughtLoop).toBeInstanceOf(UnexpectedCutSiteError);
    expect((caughtLoop as UnexpectedCutSiteError).unexpectedCutSites[0]).toMatchObject({
      id: 'LoopCheck.spin@0',
      reason: 'loop-budget',
    });

    const loopRes = await verifyKinds(loopKinds, {
      inputs: 1,
      outputs: 2,
      maxLoopIterations: 3,
      emitSmt: path.join(dir, 'smt-loop-ok'),
      expectedCutSites: ['LoopCheck.spin@0'],
    });
    expect(loopRes.cutSites).toHaveLength(1);
    expect(loopRes.cutSites[0].reason).toBe('loop-budget');

    // 3. Path-budget cut: 3 independent branches produce 8 paths, exceeding maxPathsPerFunction: 2
    const branchSrc = `
      pragma cashscript ^0.14.0;
      contract BranchCheck() {
        function fanout(bool a, bool b, bool c) {
          int x = 0;
          if (a) { require(tx.outputs[0].value >= 1); } else { require(tx.outputs[0].value >= 2); }
          if (b) { require(tx.outputs[1].value >= 1); } else { require(tx.outputs[1].value >= 2); }
          if (c) { x = 1; } else { x = 2; }
          require(x >= 1);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'BranchCheck.cash'), branchSrc);
    const branchKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { BranchCheck: { source: './BranchCheck.cash' } } },
      path.join(dir, 'kinds-branch.json'),
    );

    const branchRes = await verifyKinds(branchKinds, {
      inputs: 1,
      outputs: 2,
      maxPathsPerFunction: 2,
      emitSmt: path.join(dir, 'smt-branch-ok'),
      expectedCutSites: ['BranchCheck.fanout'],
    });
    expect(branchRes.cutSites).toHaveLength(1);
    expect(branchRes.cutSites[0]).toMatchObject({
      id: 'BranchCheck.fanout@0',
      reason: 'path-budget',
    });

    // 4. Regression: Strategy 0 fails with symbolic-count index error, while Strategy 1 (fixed outputCount) hits
    // loop-budget cut — interpretSite must prioritize the loop-budget error so cutSites & expectedCutSites catch it!
    const countLoopSrc = `
      pragma cashscript ^0.14.0;
      contract CountLoop() {
        function walk() {
          int last = tx.outputs.length - 1;
          require(tx.outputs[last].value >= 0);
          int i = 0;
          do {
            require(tx.outputs[i].value >= 0);
            i = i + 1;
          } while (i < tx.outputs.length);
          require(i > 0);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'CountLoop.cash'), countLoopSrc);
    const countLoopKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { CountLoop: { source: './CountLoop.cash' } } },
      path.join(dir, 'kinds-count-loop.json'),
    );

    let caughtCountLoop: unknown;
    try {
      await verifyKinds(countLoopKinds, {
        inputs: 1,
        outputs: 4,
        maxLoopIterations: 2,
        emitSmt: path.join(dir, 'smt-count-loop-fail'),
        expectedCutSites: [],
      });
    } catch (err) {
      caughtCountLoop = err;
    }
    expect(caughtCountLoop).toBeInstanceOf(UnexpectedCutSiteError);
    expect((caughtCountLoop as UnexpectedCutSiteError).unexpectedCutSites[0]).toMatchObject({
      id: 'CountLoop.walk@0',
      reason: 'loop-budget',
    });

    // verifyLoadBearing & checkSystemCashLayouts also enforce expectedCutSites
    const siblingSrc = `
      pragma cashscript ^0.14.0;
      contract Sibling() {
        function spend() {
          require(tx.outputs.length >= 1);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'Sibling.cash'), siblingSrc);
    const capPairKinds = parseKinds(
      {
        schemaVersion: 1,
        categories: {},
        contracts: { CapCheck: { source: './CapCheck.cash' }, Sibling: { source: './Sibling.cash' } },
      },
      path.join(dir, 'kinds-cap-pair.json'),
    );
    await expect(verifyLoadBearing(capPairKinds, { inputs: 1, outputs: 2, expectedCutSites: [] })).rejects.toThrow(
      UnexpectedCutSiteError,
    );

    const parsedCap = parseSystemCash(
      `system CapSys {
        contract CapCheck from "./CapCheck.cash" {}
      }`,
      path.join(dir, 'cap.system.cash'),
    );
    await expect(checkSystemCashLayouts(parsedCap, { inputs: 1, outputs: 2, expectedCutSites: [] })).rejects.toThrow(
      UnexpectedCutSiteError,
    );
  });

  it('suppresses false free-slot warnings for output-walking contracts under walksOutputs while still warning on non-walking reads of the last output', async () => {
    const dir = makeTempDir('verify-walks-warning-');
    const walkerSrc = `
      pragma cashscript ^0.14.0;
      contract OutputWalker() {
        function sweep() {
          require(tx.outputs.length >= 3);
          int i = tx.outputs.length - 1;
          do {
            require(tx.outputs[i].value >= 0);
            i = i - 1;
          } while (i >= 2);
          require(i == 1);
        }
      }
    `;
    const fixedReaderSrc = `
      pragma cashscript ^0.14.0;
      contract FixedLastReader() {
        function check() {
          require(tx.outputs[3].value >= 546);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'OutputWalker.cash'), walkerSrc);
    fs.writeFileSync(path.join(dir, 'FixedLastReader.cash'), fixedReaderSrc);

    const walkerOnly = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { OutputWalker: { source: './OutputWalker.cash' } } },
      path.join(dir, 'kinds-walker.json'),
    );
    // With walksOutputs: { from: 2 } and outputs: 4 (> 2), walked reads at indices 2..3 must NOT emit a free-slot warning
    const walkerRes = await verifyKinds(walkerOnly, {
      inputs: 1,
      outputs: 4,
      walksOutputs: { from: 2 },
      emitSmt: path.join(dir, 'smt-walker'),
    });
    expect(walkerRes.warnings).toEqual([]);

    // Without walksOutputs, reading up to output 3 with outputs=4 still warns as before
    const walkerNoOpt = await verifyKinds(walkerOnly, {
      inputs: 1,
      outputs: 4,
      emitSmt: path.join(dir, 'smt-walker-noopt'),
    });
    expect(walkerNoOpt.warnings.some((w) => w.includes('reads output 3'))).toBe(true);

    // Adding a non-walking contract that reads fixed output[3] MUST STILL emit the free-slot warning even with walksOutputs
    const withFixed = parseKinds(
      {
        schemaVersion: 1,
        categories: {},
        contracts: {
          OutputWalker: { source: './OutputWalker.cash' },
          FixedLastReader: { source: './FixedLastReader.cash' },
        },
      },
      path.join(dir, 'kinds-with-fixed.json'),
    );
    const fixedRes = await verifyKinds(withFixed, {
      inputs: 1,
      outputs: 4,
      walksOutputs: { from: 2 },
      emitSmt: path.join(dir, 'smt-fixed'),
    });
    expect(fixedRes.warnings.some((w) => w.includes('reads output 3'))).toBe(true);

    // Regression: arithmetic OP_BEGIN loop reading fixed tx.outputs[3] MUST still emit the free-slot warning
    const arithLoopSrc = `
      pragma cashscript ^0.14.0;
      contract ArithLoopFixed() {
        function compute() {
          int acc = 0;
          int k = 0;
          do {
            acc = acc + tx.outputs[3].value;
            k = k + 1;
          } while (k < 2);
          require(acc >= 546);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'ArithLoopFixed.cash'), arithLoopSrc);
    const arithKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { ArithLoopFixed: { source: './ArithLoopFixed.cash' } } },
      path.join(dir, 'kinds-arith.json'),
    );
    const arithRes = await verifyKinds(arithKinds, {
      inputs: 1,
      outputs: 4,
      walksOutputs: { from: 2 },
      emitSmt: path.join(dir, 'smt-arith'),
    });
    expect(arithRes.warnings.some((w) => w.includes('reads output 3'))).toBe(true);

    // Regression: non-loop tx.outputs.length == 4 + fixed tx.outputs[3] MUST still emit the free-slot warning
    const countFixedSrc = `
      pragma cashscript ^0.14.0;
      contract CountFixed() {
        function check() {
          require(tx.outputs.length == 4);
          require(tx.outputs[3].value >= 546);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'CountFixed.cash'), countFixedSrc);
    const countFixedKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { CountFixed: { source: './CountFixed.cash' } } },
      path.join(dir, 'kinds-count-fixed.json'),
    );
    const countFixedRes = await verifyKinds(countFixedKinds, {
      inputs: 1,
      outputs: 4,
      walksOutputs: { from: 2 },
      emitSmt: path.join(dir, 'smt-count-fixed'),
    });
    expect(countFixedRes.warnings.some((w) => w.includes('reads output 3'))).toBe(true);

    // Regression: sibling non-walking function reading fixed tx.outputs[3] in a contract whose other function walks outputs
    const mixedFnSrc = `
      pragma cashscript ^0.14.0;
      contract MixedWalker() {
        function sweep() {
          require(tx.outputs.length >= 3);
          int i = tx.outputs.length - 1;
          do {
            require(tx.outputs[i].value >= 0);
            i = i - 1;
          } while (i >= 2);
          require(i == 1);
        }
        function fixedLast() {
          require(tx.outputs[3].value >= 546);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'MixedWalker.cash'), mixedFnSrc);
    const mixedFnKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { MixedWalker: { source: './MixedWalker.cash' } } },
      path.join(dir, 'kinds-mixed-fn.json'),
    );
    const mixedFnRes = await verifyKinds(mixedFnKinds, {
      inputs: 1,
      outputs: 4,
      walksOutputs: { from: 2 },
      emitSmt: path.join(dir, 'smt-mixed-fn'),
    });
    expect(mixedFnRes.warnings.some((w) => w.includes('reads output 3'))).toBe(true);
  });
});

describe.skipIf(Z3_BIN === undefined)(
  'verifyLoadBearing: distinguishes load-bearing, redundant, and exempt covenants',
  () => {
    it('identifies Vault as load-bearing, StatelessHelper as redundant, and PassiveSink as exempt', async () => {
      const dir = makeTempDir('verify-load-bearing-');

      // Load-bearing covenant: enforces that the vault mutable NFT stays locked by Vault at output 0.
      const vaultSrc = `
      pragma cashscript ^0.14.0;
      contract Vault(bytes32 vaultCat) {
        function step() {
          require(this.activeInputIndex == 0);
          require(tx.inputs.length == 1);
          require(tx.outputs.length == 1);
          require(tx.inputs[0].tokenCategory == vaultCat + 0x01);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == vaultCat + 0x01);
        }
      }
    `;

      // Redundant covenant: holds no system token; removing its guard cannot violate placement:vault.
      const helperSrc = `
      pragma cashscript ^0.14.0;
      contract StatelessHelper() {
        function assist() {
          require(tx.outputs[0].value >= 546);
        }
      }
    `;

      // Exempt covenant: explicitly marked exempt by the caller.
      const sinkSrc = `
      pragma cashscript ^0.14.0;
      contract PassiveSink() {
        function claim() {
          require(tx.outputs.length >= 1);
        }
      }
    `;

      fs.writeFileSync(path.join(dir, 'Vault.cash'), vaultSrc);
      fs.writeFileSync(path.join(dir, 'StatelessHelper.cash'), helperSrc);
      fs.writeFileSync(path.join(dir, 'PassiveSink.cash'), sinkSrc);

      const kinds = parseKinds(
        {
          schemaVersion: 1,
          categories: { vault: { closed: true, fungibleSupply: false } },
          contracts: {
            Vault: {
              source: './Vault.cash',
              parameters: { vaultCat: 'category:vault' },
              holds: { category: 'vault', capability: 'mutable' },
            },
            StatelessHelper: { source: './StatelessHelper.cash' },
            PassiveSink: { source: './PassiveSink.cash' },
          },
        },
        path.join(dir, 'kinds.json'),
      );

      // Baseline check: full system proves placement:vault with free-slot guard satisfied (outputs=2 > from=1)
      const baseline = await verifyKinds(kinds, { z3: Z3_BIN, inputs: 2, outputs: 2, walksOutputs: { from: 1 } });
      expect(baseline.properties.find((p) => p.id === 'placement:vault')?.status).toBe('PROVED');

      // Load-bearing ablation check
      const report = await verifyLoadBearing(kinds, {
        z3: Z3_BIN,
        inputs: 2,
        outputs: 2,
        walksOutputs: { from: 1 },
        exempt: ['PassiveSink'],
      });
      expect(report.loadBearing).toEqual(['Vault']);
      expect(report.redundant).toEqual(['StatelessHelper']);
      expect(report.exempt).toEqual(['PassiveSink']);
      expect(report.unknown).toEqual([]);

      const vaultRes = report.contracts.find((c) => c.contract === 'Vault');
      expect(vaultRes?.status).toBe('load-bearing');
      expect(vaultRes?.brokenProperties).toContain('placement:vault');
      expect(vaultRes?.counterexample).toBeDefined();

      const helperRes = report.contracts.find((c) => c.contract === 'StatelessHelper');
      expect(helperRes?.status).toBe('redundant');
      expect(helperRes?.brokenProperties).toEqual([]);
      expect(report.baselineUnproved).toEqual([]);
    });

    it('does not falsely mark an unrelated contract load-bearing on singleUse read-triggered user tokens', async () => {
      const dir = makeTempDir('verify-lb-singleuse-');

      // BurnGuard at input 0 enforces that output 0 carries no ticketCat and caps outputs to 1.
      const burnGuardSrc = `
        pragma cashscript ^0.14.0;
        contract BurnGuard(bytes32 ticketCat) {
          function enforce() {
            require(this.activeInputIndex == 0);
            require(tx.outputs.length == 1);
            require(tx.outputs[0].tokenCategory == 0x || tx.outputs[0].tokenCategory.split(32)[0] != ticketCat);
          }
        }
      `;
      // Consumer at input 1 reads input 2's single-use ticket and requires BurnGuard at input 0.
      const consumerSrc = `
        pragma cashscript ^0.14.0;
        contract Consumer(bytes32 ticketCat, bytes guardLocking) {
          function redeem() {
            require(this.activeInputIndex == 1);
            require(tx.inputs.length == 3);
            require(tx.inputs[0].lockingBytecode == guardLocking);
            require(tx.inputs[2].tokenCategory == ticketCat);
          }
        }
      `;
      // Unrelated sibling contract: does not read or touch ticketCat at all.
      const unrelatedSrc = `
        pragma cashscript ^0.14.0;
        contract UnrelatedHelper() {
          function ping() {
            require(tx.outputs[0].value >= 546);
          }
        }
      `;
      fs.writeFileSync(path.join(dir, 'BurnGuard.cash'), burnGuardSrc);
      fs.writeFileSync(path.join(dir, 'Consumer.cash'), consumerSrc);
      fs.writeFileSync(path.join(dir, 'UnrelatedHelper.cash'), unrelatedSrc);

      const kinds = parseKinds(
        {
          schemaVersion: 1,
          categories: { ticket: { fungibleSupply: false } },
          contracts: {
            BurnGuard: { source: './BurnGuard.cash', parameters: { ticketCat: 'category:ticket' } },
            Consumer: {
              source: './Consumer.cash',
              parameters: { ticketCat: 'category:ticket', guardLocking: 'lockingBytecode:BurnGuard' },
            },
            UnrelatedHelper: { source: './UnrelatedHelper.cash' },
          },
          userTokens: {
            ticket: { category: 'ticket', capability: 'none', use: 'singleUse' },
          },
        },
        path.join(dir, 'kinds.json'),
      );

      const report = await verifyLoadBearing(kinds, { z3: Z3_BIN, inputs: 3, outputs: 2 });
      expect(report.baselineUnproved).toEqual([]);
      // Ablating BurnGuard lets Consumer read ticket while ticket escapes; ablating Consumer preserves its real read
      // of input 2 while dropping its guard requirement -> BOTH BurnGuard and Consumer are load-bearing!
      expect(report.loadBearing).toEqual(['BurnGuard', 'Consumer']);
      // Ablating UnrelatedHelper (real reads: []) must NOT falsely trigger singleUse reads -> stays redundant!
      expect(report.redundant).toEqual(['UnrelatedHelper']);
    });

    it('runs a baseline check first and never blames contracts as load-bearing for already-broken baseline properties', async () => {
      const dir = makeTempDir('verify-lb-broken-baseline-');

      // Broken vault: forgets to check output lockingBytecode so placement:vault ALREADY fails on baseline!
      const brokenVaultSrc = `
        pragma cashscript ^0.14.0;
        contract BrokenVault(bytes32 vaultCat) {
          function spend() {
            require(tx.inputs[this.activeInputIndex].tokenCategory == vaultCat + 0x01);
            require(tx.outputs[0].value >= 546);
          }
        }
      `;
      const innocentSrc = `
        pragma cashscript ^0.14.0;
        contract InnocentSibling() {
          function noop() {
            require(tx.outputs[0].value >= 546);
          }
        }
      `;
      fs.writeFileSync(path.join(dir, 'BrokenVault.cash'), brokenVaultSrc);
      fs.writeFileSync(path.join(dir, 'InnocentSibling.cash'), innocentSrc);

      const kinds = parseKinds(
        {
          schemaVersion: 1,
          categories: { vault: { closed: true, fungibleSupply: false } },
          contracts: {
            BrokenVault: {
              source: './BrokenVault.cash',
              parameters: { vaultCat: 'category:vault' },
              holds: { category: 'vault', capability: 'mutable' },
            },
            InnocentSibling: { source: './InnocentSibling.cash' },
          },
        },
        path.join(dir, 'kinds.json'),
      );

      const report = await verifyLoadBearing(kinds, { z3: Z3_BIN, inputs: 2, outputs: 2 });
      expect(report.baselineUnproved).toContain('placement:vault');
      // Neither contract may be falsely blamed as load-bearing for a property already broken on the intact baseline!
      expect(report.loadBearing).toEqual([]);
      expect(report.unknown).toEqual(['BrokenVault', 'InnocentSibling']);
    });
  },
);
