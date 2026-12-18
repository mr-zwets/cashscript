import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileString } from 'cashc';
import { afterAll, describe, expect, it } from 'vitest';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import {
  checkWidthBounds,
  parseSystemCash,
  verifyEconomicSystemCash,
  verifyWidthBounds,
  verifyWidthSafety,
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

describe.skipIf(Z3_BIN === undefined)('Fits v n (OP_NUM2BIN / toPaddedBytes) width-overflow prover', () => {
  it('PROVES guarded toPaddedBytes(x, 2) and REFUTES unguarded toPaddedBytes(x, 2) with concrete x >= 32768', async () => {
    const guardedSrc = `
      pragma cashscript ^0.14.0;
      contract GuardedEncoder() {
        function encode(int x) {
          require(x >= 0 && x <= 32767);
          bytes2 b = toPaddedBytes(x, 2);
          require(tx.outputs[0].nftCommitment == b);
        }
      }
    `;
    const unguardedSrc = `
      pragma cashscript ^0.14.0;
      contract UnguardedEncoder() {
        function encode(int x) {
          require(x >= 0);
          bytes2 b = toPaddedBytes(x, 2);
          require(tx.outputs[0].nftCommitment == b);
        }
      }
    `;
    const negativeOverflowSrc = `
      pragma cashscript ^0.14.0;
      contract NegOverflowEncoder() {
        function encode(int x) {
          require(x <= 0);
          bytes2 b = toPaddedBytes(x, 2);
          require(tx.outputs[0].nftCommitment == b);
        }
      }
    `;

    const guardedArtifact = compileString(guardedSrc) as Artifact;
    const unguardedArtifact = compileString(unguardedSrc) as Artifact;
    const negArtifact = compileString(negativeOverflowSrc) as Artifact;

    const guardedReport = await verifyWidthBounds(
      { contracts: [{ name: 'GuardedEncoder', artifact: guardedArtifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(guardedReport.status).toBe('PROVED');
    expect(guardedReport.functions).toHaveLength(1);
    expect(guardedReport.functions[0].sites).toHaveLength(1);
    expect(guardedReport.functions[0].sites[0]).toMatchObject({
      contract: 'GuardedEncoder',
      fn: 'encode',
      width: 2,
      maxMagnitude: 32767n,
      status: 'PROVED',
    });

    const unguardedReport = await checkWidthBounds(
      { contracts: [{ name: 'UnguardedEncoder', artifact: unguardedArtifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(unguardedReport.status).toBe('REFUTED');
    const site = unguardedReport.functions[0].sites[0];
    expect(site.status).toBe('REFUTED');
    expect(site.width).toBe(2);
    expect(site.maxMagnitude).toBe(32767n);
    expect(site.overflowValue).toBeDefined();
    expect(site.overflowValue! >= 32768n).toBe(true);
    expect(site.counterexample?.functionArgs.x).toBe(site.overflowValue);

    const negReport = await verifyWidthSafety(
      { contracts: [{ name: 'NegOverflowEncoder', artifact: negArtifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(negReport.status).toBe('REFUTED');
    expect(negReport.functions[0].sites[0].overflowValue! <= -32768n).toBe(true);
  });

  it('proves and refutes nonlinear QF_NIA width bounds for products', async () => {
    const src = `
      pragma cashscript ^0.14.0;
      contract ProductEncoder() {
        function safeMul(int a, int b) {
          require(a >= 0 && a <= 100);
          require(b >= 0 && b <= 300);
          bytes2 p = toPaddedBytes(a * b, 2);
          require(tx.outputs[0].nftCommitment == p);
        }
        function unsafeMul(int a, int b) {
          require(a >= 0 && a <= 200);
          require(b >= 0 && b <= 200);
          bytes2 p = toPaddedBytes(a * b, 2);
          require(tx.outputs[0].nftCommitment == p);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    const report = await verifyWidthBounds(
      { contracts: [{ name: 'ProductEncoder', artifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(report.status).toBe('REFUTED');
    const safeFn = report.functions.find((f) => f.fn === 'safeMul');
    const unsafeFn = report.functions.find((f) => f.fn === 'unsafeMul');
    expect(safeFn?.status).toBe('PROVED');
    expect(safeFn?.sites[0].logic).toBe('QF_NIA');
    expect(unsafeFn?.status).toBe('REFUTED');
    expect(unsafeFn?.sites[0].logic).toBe('QF_NIA');
    expect(unsafeFn?.sites[0].overflowValue! >= 32768n).toBe(true);
    const args = unsafeFn?.sites[0].counterexample?.functionArgs;
    expect(args).toBeDefined();
    expect(args!.a * args!.b).toBe(unsafeFn!.sites[0].overflowValue);
  });

  it('proves bounded 2-byte slice copy and refutes unguarded increment overflow on 2-byte commitment slice', async () => {
    const src = `
      pragma cashscript ^0.14.0;
      contract Counter() {
        function copySafe() {
          int prev = int(tx.inputs[0].nftCommitment.slice(0, 2));
          bytes2 out = toPaddedBytes(prev, 2);
          require(tx.outputs[0].nftCommitment == out);
        }
        function incUnsafe() {
          int prev = int(tx.inputs[0].nftCommitment.slice(0, 2));
          bytes2 out = toPaddedBytes(prev + 1, 2);
          require(tx.outputs[0].nftCommitment == out);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    const report = await verifyWidthBounds(
      { contracts: [{ name: 'Counter', artifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    const safeFn = report.functions.find((f) => f.fn === 'copySafe');
    const unsafeFn = report.functions.find((f) => f.fn === 'incUnsafe');
    expect(safeFn?.status).toBe('PROVED');
    expect(unsafeFn?.status).toBe('REFUTED');
    expect(unsafeFn?.sites[0].overflowValue).toBe(32768n);
  });

  it('integrates width checks into verifyEconomicSystemCash when checkWidthBounds: true and respects excludeFunctions', async () => {
    const dir = makeTempDir('verify-econ-width-');
    const vaultSrc = `
      pragma cashscript ^0.14.0;
      contract Vault() {
        function deposit(int delta) {
          require(delta >= 0 && delta <= 1000);
          int prev = int(tx.inputs[0].nftCommitment.slice(1, 3));
          require(prev >= 0 && prev <= 30000);
          int next = prev + delta;
          bytes3 nextCommit = 0x01 + toPaddedBytes(next, 2);
          require(tx.outputs[0].nftCommitment == nextCommit);
        }
        function adminUnsafe(int big) {
          bytes2 b = toPaddedBytes(big, 2);
          require(tx.outputs[0].nftCommitment == b);
        }
      }
    `;
    fs.writeFileSync(path.join(dir, 'Vault.cash'), vaultSrc);
    const parsed = parseSystemCash(
      `system WidthVaultSys {
        struct VaultState {
          byte tag;
          bytes2 balance;
        }
        contract Vault from "./Vault.cash" {
          exclude adminUnsafe: "emergency migration path handled offline";
        }
        invariant Monotonic on Vault.deposit {
          assert(out[0].VaultState.balance >= in[0].VaultState.balance);
        }
      }`,
      path.join(dir, 'vault.system.cash'),
    );

    const report = await verifyEconomicSystemCash(parsed, {
      z3: Z3_BIN,
      inputs: 1,
      outputs: 1,
      checkWidthBounds: true,
    });
    expect(report.invariants[0].status).toBe('PROVED');
    expect(report.widthChecks).toBeDefined();
    expect(report.widthChecks?.status).toBe('PROVED');
    expect(report.widthChecks?.functions.map((f) => f.fn)).toEqual(['deposit']);
    expect(report.widthChecks?.functions[0].sites[0]).toMatchObject({
      contract: 'Vault',
      fn: 'deposit',
      width: 2,
      status: 'PROVED',
    });
  });

  it('guards against vacuous proofs (undersized FiveInputs bound and contradictory requires) -> UNKNOWN, never PROVED', async () => {
    const fiveInputsSrc = `
      pragma cashscript ^0.14.0;
      contract FiveInputs() {
        function spend(int x) {
          require(tx.inputs.length == 5);
          bytes2 b = toPaddedBytes(x, 2);
          require(tx.outputs[0].nftCommitment == b);
        }
      }
    `;
    const artifact = compileString(fiveInputsSrc) as Artifact;

    // With bound inputs=4, FiveInputs.spend is unreachable within the bound: MUST be UNKNOWN, NEVER PROVED!
    const undersized = await verifyWidthBounds(
      { contracts: [{ name: 'FiveInputs', artifact }] },
      { z3: Z3_BIN, inputs: 4, outputs: 1 },
    );
    expect(undersized.status).toBe('UNKNOWN');
    expect(undersized.functions[0].status).toBe('UNKNOWN');
    expect(undersized.functions[0].reason).toMatch(/vacuous|reachable/i);

    // With bound inputs=5, the unguarded toPaddedBytes(x, 2) IS reachable and REFUTED!
    const adequate = await verifyWidthBounds(
      { contracts: [{ name: 'FiveInputs', artifact }] },
      { z3: Z3_BIN, inputs: 5, outputs: 1 },
    );
    expect(adequate.status).toBe('REFUTED');

    // Contradictory requires precondition on a safe contract -> UNKNOWN (vacuous), never PROVED!
    const guardedSrc = `
      pragma cashscript ^0.14.0;
      contract Guarded() {
        function encode(int x) {
          require(x >= 0 && x <= 100);
          bytes2 b = toPaddedBytes(x, 2);
          require(tx.outputs[0].nftCommitment == b);
        }
      }
    `;
    const guardedArtifact = compileString(guardedSrc) as Artifact;
    const vacuousReq = await verifyWidthBounds(
      {
        contracts: [{ name: 'Guarded', artifact: guardedArtifact }],
        targets: [
          {
            contract: 'Guarded',
            fn: 'encode',
            requires: [{ kind: 'cmp', op: '>', left: { kind: 'var', name: 'x' }, right: { kind: 'int', value: 200n } }],
          },
        ],
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(vacuousReq.status).toBe('UNKNOWN');
    expect(vacuousReq.functions[0].reason).toMatch(/vacuous|unsatisfiable/i);
  });

  it('handles edge widths (n = 0, n < 0, n > 10000 MAX_SCRIPT_ELEMENT_SIZE) and conditional branch OP_NUM2BIN', async () => {
    // 1. n = 0 (raw OP_NUM2BIN with width 0): guarded x == 0 PROVED, unguarded REFUTED
    const zeroSafeArtifact: Artifact = {
      contractName: 'ZeroSafe',
      constructorInputs: [],
      abi: [{ name: 'f', inputs: [{ name: 'x', type: 'int' }] }],
      // x DUP 0 NUMEQUALVERIFY 0 NUM2BIN SIZE 0 NUMEQUAL
      bytecode: 'OP_DUP OP_0 OP_NUMEQUALVERIFY OP_0 OP_NUM2BIN OP_SIZE OP_NIP OP_0 OP_NUMEQUAL',
    };
    const zeroUnsafeArtifact: Artifact = {
      contractName: 'ZeroUnsafe',
      constructorInputs: [],
      abi: [{ name: 'f', inputs: [{ name: 'x', type: 'int' }] }],
      // x 0 NUM2BIN SIZE 0 NUMEQUAL
      bytecode: 'OP_0 OP_NUM2BIN OP_SIZE OP_NIP OP_0 OP_NUMEQUAL',
    };
    // 2. n = -1 (negative byte width): unconditionally REFUTED
    const negWidthArtifact: Artifact = {
      contractName: 'NegWidth',
      constructorInputs: [],
      abi: [{ name: 'f', inputs: [{ name: 'x', type: 'int' }] }],
      bytecode: 'OP_1NEGATE OP_NUM2BIN OP_DROP OP_1',
    };
    // 3. n = 10001 (> MAX_SCRIPT_ELEMENT_SIZE = 10000): unconditionally REFUTED without crashing BigInt
    const hugeWidthArtifact: Artifact = {
      contractName: 'HugeWidth',
      constructorInputs: [],
      abi: [{ name: 'f', inputs: [{ name: 'x', type: 'int' }] }],
      // 10001 = 0x2711 -> little-endian push bytes 1127
      bytecode: '1127 OP_NUM2BIN OP_DROP OP_1',
    };

    const edgeReport = await verifyWidthBounds(
      {
        contracts: [
          { name: 'ZeroSafe', artifact: zeroSafeArtifact },
          { name: 'ZeroUnsafe', artifact: zeroUnsafeArtifact },
          { name: 'NegWidth', artifact: negWidthArtifact },
          { name: 'HugeWidth', artifact: hugeWidthArtifact },
        ],
      },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    const byContract = new Map(edgeReport.functions.map((f) => [f.contract, f]));
    expect(byContract.get('ZeroSafe')?.status).toBe('PROVED');
    expect(byContract.get('ZeroSafe')?.sites[0]).toMatchObject({ width: 0, maxMagnitude: 0n, status: 'PROVED' });

    expect(byContract.get('ZeroUnsafe')?.status).toBe('REFUTED');
    expect(byContract.get('ZeroUnsafe')?.sites[0].overflowValue).not.toBe(0n);

    expect(byContract.get('NegWidth')?.status).toBe('REFUTED');
    expect(byContract.get('NegWidth')?.sites[0].reason).toMatch(/negative byte width -1/i);

    expect(byContract.get('HugeWidth')?.status).toBe('REFUTED');
    expect(byContract.get('HugeWidth')?.sites[0].reason).toMatch(/MAX_SCRIPT_ELEMENT_SIZE \(10000\)/);

    // 4. Conditional branch OP_NUM2BIN: guarded inside `if (flag)` PROVED, unguarded inside `if (flag)` REFUTED
    const branchSrc = `
      pragma cashscript ^0.14.0;
      contract BranchEncoder() {
        function safeBranch(bool flag, int x) {
          if (flag) {
            require(x >= 0 && x <= 32767);
            bytes2 b = toPaddedBytes(x, 2);
            require(tx.outputs[0].nftCommitment == b);
          } else {
            require(tx.outputs[0].value >= 546);
          }
        }
        function unsafeBranch(bool flag, int x) {
          if (flag) {
            bytes2 b = toPaddedBytes(x, 2);
            require(tx.outputs[0].nftCommitment == b);
          } else {
            require(x >= 0 && x <= 10);
            require(tx.outputs[0].value >= 546);
          }
        }
      }
    `;
    const branchArtifact = compileString(branchSrc) as Artifact;
    const branchReport = await verifyWidthBounds(
      { contracts: [{ name: 'BranchEncoder', artifact: branchArtifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(branchReport.functions.find((f) => f.fn === 'safeBranch')?.status).toBe('PROVED');
    expect(branchReport.functions.find((f) => f.fn === 'unsafeBranch')?.status).toBe('REFUTED');
  });

  it('proves 8-byte tokenAmount and value encodings out-of-the-box via BCH consensus upper bounds (without manual requires)', async () => {
    const src = `
      pragma cashscript ^0.14.0;
      contract ConsensusBounded() {
        function encode8() {
          bytes8 amt = toPaddedBytes(tx.inputs[0].tokenAmount, 8);
          bytes8 val = toPaddedBytes(tx.inputs[0].value, 8);
          require(tx.outputs[0].nftCommitment == amt + val);
        }
        function encode4TooSmall() {
          bytes4 amt = toPaddedBytes(tx.inputs[0].tokenAmount, 4);
          require(tx.outputs[0].nftCommitment == amt);
        }
      }
    `;
    const artifact = compileString(src) as Artifact;
    const report = await verifyWidthBounds(
      { contracts: [{ name: 'ConsensusBounded', artifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    const fn8 = report.functions.find((f) => f.fn === 'encode8');
    const fn4 = report.functions.find((f) => f.fn === 'encode4TooSmall');
    expect(fn8?.status).toBe('PROVED');
    expect(fn8?.sites).toHaveLength(2);
    expect(fn4?.status).toBe('REFUTED');
    expect(fn4?.sites[0].overflowValue! >= 2147483648n).toBe(true);
  });

  it('short-circuits functions with zero OP_NUM2BIN opcodes (including dual-count loops) immediately without symbolic execution', async () => {
    const dualLoopSrc = `
      pragma cashscript ^0.14.0;
      contract DualLoopNoNum2Bin() {
        function sweep() {
          int i = 0;
          do {
            require(tx.inputs[i].value >= 0);
            i = i + 1;
          } while (i < tx.inputs.length);
          int j = 0;
          do {
            require(tx.outputs[j].value >= 0);
            j = j + 1;
          } while (j < tx.outputs.length);
          require(i > 0 && j > 0);
        }
      }
    `;
    const multiFnSrc = `
      pragma cashscript ^0.14.0;
      contract MixedContract(bytes32 tag) {
        function fastLoop() {
          int i = 0;
          do {
            require(tx.inputs[i].value >= 0);
            i = i + 1;
          } while (i < tx.inputs.length);
          int j = 0;
          do {
            require(tx.outputs[j].value >= 0);
            j = j + 1;
          } while (j < tx.outputs.length);
          require(tag.length == 32 && i > 0 && j > 0);
        }
        function guardedEncode(int x) {
          require(x >= 0 && x <= 32767);
          bytes2 b = toPaddedBytes(x, 2);
          require(tag.length == 32 && tx.outputs[0].nftCommitment == b);
        }
      }
    `;

    const dualArtifact = compileString(dualLoopSrc) as Artifact;
    const t0 = Date.now();
    const dualReport = await verifyWidthBounds(
      { contracts: [{ name: 'DualLoopNoNum2Bin', artifact: dualArtifact }] },
      { z3: Z3_BIN, inputs: 8, outputs: 10 },
    );
    const elapsed = Date.now() - t0;
    expect(dualReport.status).toBe('PROVED');
    expect(dualReport.functions[0].sites).toEqual([]);
    // Zero-OP_NUM2BIN fast-path skips dual-count interpretation completely
    expect(elapsed).toBeLessThan(2000);

    const mixedArtifact = compileString(multiFnSrc) as Artifact;
    const mixedReport = await verifyWidthBounds(
      { contracts: [{ name: 'MixedContract', artifact: mixedArtifact }] },
      { z3: Z3_BIN, inputs: 2, outputs: 2 },
    );
    const fastFn = mixedReport.functions.find((f) => f.fn === 'fastLoop');
    const encFn = mixedReport.functions.find((f) => f.fn === 'guardedEncode');
    expect(fastFn?.status).toBe('PROVED');
    expect(fastFn?.sites).toEqual([]);
    expect(encFn?.status).toBe('PROVED');
    expect(encFn?.sites).toHaveLength(1);

    // Regression: 3-arm nested OP_ENDIF with OP_2 OP_NUM2BIN in the inner epilogue shared by arms 1 & 2!
    // Arm 0 returns before the inner epilogue (PROVED, 0 sites), while arms 1 & 2 MUST catch the unguarded overflow.
    const nestedEpilogueArtifact: Artifact = {
      contractName: 'NestedEpilogue',
      constructorInputs: [],
      abi: [
        { name: 'arm0', inputs: [{ name: 'x', type: 'int' }] },
        { name: 'arm1', inputs: [{ name: 'x', type: 'int' }] },
        { name: 'arm2', inputs: [{ name: 'x', type: 'int' }] },
      ],
      bytecode: [
        'OP_DUP OP_0 OP_NUMEQUAL OP_IF OP_DROP OP_DROP OP_1',
        'OP_ELSE',
        'OP_DUP OP_1 OP_NUMEQUAL OP_IF OP_DROP',
        'OP_ELSE OP_2 OP_NUMEQUALVERIFY',
        'OP_ENDIF',
        // Inner epilogue shared by arm1 and arm2 (between inner OP_ENDIF and outer OP_ENDIF):
        'OP_2 OP_NUM2BIN OP_SIZE OP_NIP OP_2 OP_NUMEQUAL',
        'OP_ENDIF',
      ].join(' '),
    };
    const nestedReport = await verifyWidthBounds(
      { contracts: [{ name: 'NestedEpilogue', artifact: nestedEpilogueArtifact }] },
      { z3: Z3_BIN, inputs: 1, outputs: 1 },
    );
    expect(nestedReport.functions.find((f) => f.fn === 'arm0')?.status).toBe('PROVED');
    expect(nestedReport.functions.find((f) => f.fn === 'arm0')?.sites).toEqual([]);
    expect(nestedReport.functions.find((f) => f.fn === 'arm1')?.status).toBe('REFUTED');
    expect(nestedReport.functions.find((f) => f.fn === 'arm2')?.status).toBe('REFUTED');

    // Regression: invalid variable in `requires` must throw even when the function has 0 OP_NUM2BIN opcodes!
    await expect(
      verifyWidthBounds(
        {
          contracts: [{ name: 'DualLoopNoNum2Bin', artifact: dualArtifact }],
          targets: [
            {
              contract: 'DualLoopNoNum2Bin',
              fn: 'sweep',
              requires: [
                {
                  kind: 'cmp',
                  op: '>',
                  left: { kind: 'var', name: 'nonExistentVar' },
                  right: { kind: 'int', value: 0n },
                },
              ],
            },
          ],
        },
        { z3: Z3_BIN, inputs: 2, outputs: 2 },
      ),
    ).rejects.toThrow(/unknown variable "nonExistentVar"/);
  });
});
