import { createVirtualMachineBch2026, sha256, type Output as LibauthOutput, type Transaction } from '@bitauth/libauth';
import {
  asmToScript,
  calculateBytesize,
  encodeBool,
  encodeInt,
  Op,
  scriptToBytecode,
  sourceMapToLocationData,
} from '@cashscript/utils';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileString } from '../../src/compiler.js';
import { compileStringWithIR, extractContractArms, isStackOp, sliceArmIntoCutBlockSources } from '../../src/ir/index.js';

const vm = createVirtualMachineBch2026(true);

function evalContract(bytecodeAsm: string, args: Uint8Array[], ctorArgs: Uint8Array[] = []): boolean {
  const redeemScript = scriptToBytecode([...[...ctorArgs].reverse(), ...asmToScript(bytecodeAsm)]);
  const lockingBytecode = scriptToBytecode([Op.OP_HASH256, sha256.hash(sha256.hash(redeemScript)), Op.OP_EQUAL]);
  const unlockingBytecode = scriptToBytecode([...[...args].reverse(), redeemScript]);
  const sourceOutputs: LibauthOutput[] = [{ lockingBytecode, valueSatoshis: 100_000n }];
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
    outputs: [{ lockingBytecode, valueSatoshis: 99_000n }],
  };
  const state = vm.evaluate({ inputIndex: 0, sourceOutputs, transaction });
  return vm.stateSuccess(state) === true;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(THIS_DIR, '../../../../examples');
const VALID_CONTRACTS_DIR = path.resolve(THIS_DIR, '../valid-contract-files');

function metrics(bytecodeAsm: string): { bytes: number; ops: number; stackOps: number } {
  const script = asmToScript(bytecodeAsm);
  const stackOps = script.filter((op) => typeof op === 'number' && isStackOp(op)).length;
  return {
    bytes: calculateBytesize(script),
    ops: script.length,
    stackOps,
  };
}

describe('CashIR v2 optimising backend', () => {
  it('compiles Mecenas strictly smaller than stock cashc', () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, 'mecenas.cash'), 'utf8');
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    const stockM = metrics(stock.bytecode);
    const irM = metrics(ir.artifact.bytecode);

    expect(irM.bytes).toBeLessThan(stockM.bytes);
    expect(irM.ops).toBeLessThan(stockM.ops);
    expect(irM.stackOps).toBeLessThan(stockM.stackOps);
    expect(ir.artifact.contractName).toBe('Mecenas');
    expect(ir.artifact.abi).toEqual(stock.abi);
  });

  it('compiles TransferWithTimeout strictly smaller than stock cashc', () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, 'transfer_with_timeout.cash'), 'utf8');
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    const stockM = metrics(stock.bytecode);
    const irM = metrics(ir.artifact.bytecode);

    expect(irM.bytes).toBeLessThan(stockM.bytes);
    expect(irM.bytes).toBeLessThanOrEqual(18);
    expect(irM.stackOps).toBeLessThan(stockM.stackOps);
  });

  it('compiles HodlVault and Announcement strictly smaller than stock cashc', () => {
    for (const file of ['hodl_vault.cash', 'announcement.cash']) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), 'utf8');
      const stock = compileString(source);
      const ir = compileStringWithIR(source);

      expect(metrics(ir.artifact.bytecode).bytes).toBeLessThan(metrics(stock.bytecode).bytes);
    }
  });

  it('eliminates dead local bindings and inlines single-use expressions inside branches', () => {
    const source = `
      pragma cashscript ^0.14.0;
      contract BranchInline(int target) {
        function spend(int x) {
          if (x > 0) {
            int doubled = x + x;
            require(doubled == target);
          } else {
            int neg = -x;
            require(neg == target);
          }
        }
      }
    `;
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    expect(metrics(ir.artifact.bytecode).bytes).toBeLessThan(metrics(stock.bytecode).bytes);
  });

  it('performs pure CSE for repeated expensive expressions and drops unused per-arm params', () => {
    const source = `
      pragma cashscript ^0.14.0;
      contract CseAndDeadParams(bytes32 cat, bytes20 pkh, int unusedInB) {
        function armA() {
          require(tx.inputs[0].tokenCategory.split(32)[0] == cat);
          require(tx.outputs[0].tokenCategory.split(32)[0] == cat);
          require(tx.outputs[0].value == unusedInB);
        }
        function armB(pubkey pk, sig s) {
          require(hash160(pk) == pkh);
          require(checkSig(s, pk));
        }
      }
    `;
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    expect(metrics(ir.artifact.bytecode).bytes).toBeLessThan(metrics(stock.bytecode).bytes);
  });

  it('lowers branch variable reassignments via SSA phi-nodes', () => {
    const source = `
      pragma cashscript ^0.14.0;
      contract BranchPhi(int base) {
        function spend(bool flag, int delta) {
          int idx = 1;
          int limit = base;
          if (!flag) {
            idx = 3;
            limit = base + delta;
          }
          require(tx.outputs[idx].value >= limit);
        }
      }
    `;
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    expect(metrics(ir.artifact.bytecode).bytes).toBeLessThanOrEqual(metrics(stock.bytecode).bytes);
    expect(ir.artifact.abi).toEqual(stock.abi);
  });

  it('lowers for, while, and do..while loops with LICM and LCSSA phi-nodes', () => {
    const source = `
      pragma cashscript ^0.14.0;
      contract LoopAndLicm(int baseFee, int bonus, pubkey owner) {
        function verifyAll(int count) {
          int total = 0;
          for (int i = 0; i < count; i = i + 1) {
            int minOutput = baseFee + bonus + 500;
            require(tx.outputs[i].value >= minOutput);
            total = total + tx.outputs[i].value;
          }
          int j = 0;
          do {
            j = j + 1;
          } while (j < count);
          require(total >= j * (baseFee + bonus));
        }
        function sweep(sig s) {
          require(checkSig(s, owner));
        }
      }
    `;
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    expect(ir.artifact.bytecode).toContain('OP_BEGIN');
    expect(ir.artifact.bytecode).toContain('OP_UNTIL');
    expect(metrics(ir.artifact.bytecode).bytes).toBeLessThan(metrics(stock.bytecode).bytes);
  });

  it('lowers global functions (void, multi-return, OP_DEFINE/OP_INVOKE) and checkMultiSig', () => {
    const multiSigSrc = fs.readFileSync(path.join(VALID_CONTRACTS_DIR, '2_of_3_multisig.cash'), 'utf8');
    const msStock = compileString(multiSigSrc);
    const msIr = compileStringWithIR(multiSigSrc);
    expect(msIr.artifact.bytecode).toContain('OP_CHECKMULTISIG');
    expect(metrics(msIr.artifact.bytecode).bytes).toBeLessThanOrEqual(metrics(msStock.bytecode).bytes);

    const globalSrc = `
      pragma cashscript ^0.14.0;
      function checkSelf(bytes expectedCat) {
        require(tx.inputs[this.activeInputIndex].tokenCategory == expectedCat);
        require(tx.outputs[this.activeInputIndex].tokenCategory == expectedCat);
        require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
      }
      function unpackPair(bytes commitment) returns (int, int) {
        bytes4 a, bytes b = commitment.split(4);
        return int(a), int(b);
      }
      contract GlobalHelper(bytes32 cat) {
        function armA(int minSum) {
          checkSelf(cat);
          int x, int y = unpackPair(tx.inputs[this.activeInputIndex].nftCommitment);
          require(x + y >= minSum);
        }
        function armB(int targetDiff) {
          checkSelf(cat);
          int x, int y = unpackPair(tx.inputs[this.activeInputIndex].nftCommitment);
          require(x - y == targetDiff);
        }
      }
    `;
    const gStock = compileString(globalSrc);
    const gIr = compileStringWithIR(globalSrc);
    expect(gIr.artifact.bytecode).toContain('OP_DEFINE');
    expect(gIr.artifact.bytecode).toContain('OP_INVOKE');
    expect(metrics(gIr.artifact.bytecode).bytes).toBeLessThan(metrics(gStock.bytecode).bytes);
  });

  it('automatically outlines shared verification sequences across arms via OP_DEFINE', () => {
    const source = `
      pragma cashscript ^0.14.0;
      contract SharedVerifyArms(bytes32 cat) {
        function armA(int minVal) {
          require(this.activeInputIndex == 0);
          require(tx.inputs[0].tokenCategory == cat);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
          require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
          require(tx.outputs[0].value >= minVal);
        }
        function armB(int maxVal) {
          require(this.activeInputIndex == 0);
          require(tx.inputs[0].tokenCategory == cat);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
          require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
          require(tx.outputs[0].value <= maxVal);
        }
      }
    `;
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    expect(ir.scheduled.definedFunctions.some((f) => f.name.startsWith('__cashir_outline_'))).toBe(true);
    expect(metrics(ir.artifact.bytecode).bytes).toBeLessThan(metrics(stock.bytecode).bytes);
  });

  it('compiles all valid-contract-files fixtures without errors', () => {
    const files = fs
      .readdirSync(VALID_CONTRACTS_DIR)
      .filter((f) => f.endsWith('.cash'))
      .sort();

    for (const file of files) {
      const source = fs.readFileSync(path.join(VALID_CONTRACTS_DIR, file), 'utf8');
      const stock = compileString(source);
      const ir = compileStringWithIR(source);
      expect(ir.artifact.contractName).toBe(stock.contractName);
      expect(ir.artifact.abi).toEqual(stock.abi);
    }
  });

  it('extracts per-arm and cut-block translation validation slices cleanly', () => {
    const mecenasSrc = fs.readFileSync(path.join(EXAMPLES_DIR, 'mecenas.cash'), 'utf8');
    const extracted = extractContractArms(mecenasSrc);
    expect(extracted.arms).toHaveLength(2);
    expect(extracted.arms[0].armName).toBe('receive');
    expect(extracted.arms[1].armName).toBe('reclaim');

    const blocks = sliceArmIntoCutBlockSources(mecenasSrc, 'receive', 2);
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const b of blocks) {
      expect(() => compileString(b.source)).not.toThrow();
      expect(() => compileStringWithIR(b.source)).not.toThrow();
    }
  });

  it('emits 1:1 sourceMap, require messages, console.log entries, and debug frames without byte regressions', () => {
    // 1. Verify exact 1:1 sourceMap length on all four canonical example contracts
    for (const file of ['mecenas.cash', 'transfer_with_timeout.cash', 'announcement.cash', 'hodl_vault.cash']) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), 'utf8');
      const stock = compileString(source);
      const ir = compileStringWithIR(source);
      const script = asmToScript(ir.artifact.bytecode);
      const locs = sourceMapToLocationData(ir.artifact.debug!.sourceMap);

      expect(ir.artifact.debug!.sourceMap.length).toBeGreaterThan(0);
      expect(locs).toHaveLength(script.length);
      expect(ir.artifact.debug!.requires.length).toBeGreaterThan(0);
      expect(metrics(ir.artifact.bytecode).bytes).toBeLessThan(metrics(stock.bytecode).bytes);
    }

    // 2. Verify custom require messages, line numbers, console.log metadata, and global debug frames
    const source = [
      'pragma cashscript ^0.14.0;',
      'function checkRange(int v, int lo, int hi) {',
      '  require(v >= lo, "Range too low");',
      '  require(v <= hi, "Range too high");',
      '}',
      'contract DebugMeta(int target) {',
      '  function spend(int x) {',
      '    int y = x + 10;',
      '    console.log("val:", x, "y:", y);',
      '    require(x > 0, "Must be positive");',
      '    checkRange(y, 10, 100);',
      '    require(y == target, "Custom IR failure message");',
      '  }',
      '}',
    ].join('\n');

    const ir = compileStringWithIR(source);
    const debug = ir.artifact.debug!;
    const script = asmToScript(ir.artifact.bytecode);
    const locs = sourceMapToLocationData(debug.sourceMap);

    expect(locs).toHaveLength(script.length);
    expect(debug.logs).toHaveLength(1);
    expect(debug.logs[0].line).toBe(9);
    expect(debug.logs[0].data[0]).toBe('val:');
    expect(debug.logs[0].data[2]).toBe('y:');
    expect(typeof debug.logs[0].data[1]).toBe('object');
    expect(typeof debug.logs[0].data[3]).toBe('object');

    const messages = debug.requires.map((r) => ({ line: r.line, message: r.message }));
    expect(messages).toContainEqual({ line: 10, message: 'Must be positive' });
    expect(messages).toContainEqual({ line: 12, message: 'Custom IR failure message' });
    expect(debug.functions).toBeDefined();
    expect(debug.functions!.some((f) => f.name === 'checkRange')).toBe(true);
  });

  it('flushes pending parameter size checks unconditionally before branches and loops', () => {
    const branchSrc = `
      pragma cashscript ^0.14.0;
      contract SizeCheckBranch() {
        function spend(bytes4 a, bool c) {
          if (c) {
            require(a == 0x11223344);
          }
          require(a != 0x00000000);
        }
      }
    `;
    const branchIr = compileStringWithIR(branchSrc);
    const branchAsm = branchIr.artifact.bytecode;
    const sizeCheckIdx = branchAsm.indexOf('OP_SIZE OP_4 OP_EQUALVERIFY');
    const ifIdx = branchAsm.indexOf('OP_IF');
    expect(sizeCheckIdx).toBeGreaterThanOrEqual(0);
    expect(ifIdx).toBeGreaterThan(sizeCheckIdx);

    // Must reject wrong-length bytes4 even when c == false!
    expect(evalContract(branchAsm, [new Uint8Array([1, 2, 3]), encodeBool(false)])).toBe(false);
    expect(evalContract(branchAsm, [new Uint8Array([0x11, 0x22, 0x33, 0x44]), encodeBool(false)])).toBe(true);
    expect(evalContract(branchAsm, [new Uint8Array([0x11, 0x22, 0x33, 0x44]), encodeBool(true)])).toBe(true);

    const loopSrc = `
      pragma cashscript ^0.14.0;
      contract SizeCheckLoop() {
        function spend(bytes4 a, int n) {
          int i = 0;
          while (i < n) {
            require(a != 0x11111111);
            i = i + 1;
          }
          require(a != 0x00000000);
        }
      }
    `;
    const loopIr = compileStringWithIR(loopSrc);
    const loopAsm = loopIr.artifact.bytecode;
    const loopSizeIdx = loopAsm.indexOf('OP_SIZE OP_4 OP_EQUALVERIFY');
    const beginIdx = loopAsm.indexOf('OP_BEGIN');
    expect(loopSizeIdx).toBeGreaterThanOrEqual(0);
    expect(beginIdx).toBeGreaterThan(loopSizeIdx);
    expect(evalContract(loopAsm, [new Uint8Array([1, 2, 3]), encodeInt(0n)])).toBe(false);
    expect(evalContract(loopAsm, [new Uint8Array([0x22, 0x22, 0x22, 0x22]), encodeInt(2n)])).toBe(true);
  });

  it('keeps dead-phi KeepAlive before tail require without stack corruption', () => {
    const source = `
      pragma cashscript ^0.14.0;
      contract DeadPhiTailRequire() {
        function spend(int a, int b, bool cond) {
          int x = 0;
          if (cond) {
            x = a / b;
            require(a > 0);
          } else {
            require(b > 0);
          }
        }
      }
    `;
    const ir = compileStringWithIR(source);
    expect(ir.artifact.bytecode).toContain('OP_DIV');

    expect(evalContract(ir.artifact.bytecode, [encodeInt(10n), encodeInt(2n), encodeBool(true)])).toBe(true);
    // Division by zero inside dead reassignment must still trap!
    expect(evalContract(ir.artifact.bytecode, [encodeInt(10n), encodeInt(0n), encodeBool(true)])).toBe(false);
    expect(evalContract(ir.artifact.bytecode, [encodeInt(-1n), encodeInt(2n), encodeBool(false)])).toBe(true);
    expect(evalContract(ir.artifact.bytecode, [encodeInt(10n), encodeInt(0n), encodeBool(false)])).toBe(false);
  });

  it('preserves deep runtime traps on unused/overwritten bindings and marks trapping helpers impure', () => {
    const unusedSplitSrc = `
      pragma cashscript ^0.14.0;
      contract DeepTrapUnused() {
        function spend(bytes x) {
          bytes32 unused h = sha256(x.split(4)[0]);
          require(x.length >= 1);
        }
      }
    `;
    const unusedIr = compileStringWithIR(unusedSplitSrc);
    expect(unusedIr.artifact.bytecode).toContain('OP_SPLIT');
    // x shorter than 4 bytes must still trap on OP_SPLIT!
    expect(evalContract(unusedIr.artifact.bytecode, [new Uint8Array([1, 2])])).toBe(false);
    expect(evalContract(unusedIr.artifact.bytecode, [new Uint8Array([1, 2, 3, 4])])).toBe(true);

    const overwrittenSrc = `
      pragma cashscript ^0.14.0;
      contract OverwrittenTrap() {
        function spend(int a, int b) {
          int x = a / b;
          x = 5;
          require(x == 5);
        }
      }
    `;
    const overwrittenIr = compileStringWithIR(overwrittenSrc);
    expect(overwrittenIr.artifact.bytecode).toContain('OP_DIV');
    expect(evalContract(overwrittenIr.artifact.bytecode, [encodeInt(10n), encodeInt(0n)])).toBe(false);
    expect(evalContract(overwrittenIr.artifact.bytecode, [encodeInt(10n), encodeInt(2n)])).toBe(true);

    const impureHelperSrc = `
      pragma cashscript ^0.14.0;
      function divHelper(int a, int b) returns (int) {
        return a / b;
      }
      contract ImpureHelper() {
        function spend(int a, int b, int n) {
          int acc = 0;
          for (int i = 0; i < n; i = i + 1) {
            acc = acc + divHelper(a, b);
          }
          require(acc >= 0);
        }
      }
    `;
    const impureIr = compileStringWithIR(impureHelperSrc);
    expect(impureIr.ir.globalFunctions[0].isPure).toBe(false);
    // When n == 0, divHelper(a, 0) must NOT have been hoisted before the loop!
    expect(evalContract(impureIr.artifact.bytecode, [encodeInt(10n), encodeInt(0n), encodeInt(0n)])).toBe(true);
    expect(evalContract(impureIr.artifact.bytecode, [encodeInt(10n), encodeInt(0n), encodeInt(1n)])).toBe(false);
  });

  it('emits an asm function inside an if branch exactly once (never 2x)', () => {
    const source = `
      pragma cashscript ^0.14.0;
      asm function customMix(bytes data) -> bytes32 {
        OP_SHA256 OP_REVERSEBYTES OP_SHA256
      }
      contract AsmInBranch(bytes32 expected) {
        function spend(bytes x, bool cond, bool inner) {
          if (cond) {
            bytes32 h = customMix(x);
            if (inner) {
              require(h == expected);
            }
          }
          require(x.length > 0);
        }
      }
    `;
    const ir = compileStringWithIR(source);
    const matches = [...ir.artifact.bytecode.matchAll(/OP_SHA256 OP_REVERSEBYTES OP_SHA256/g)];
    expect(matches).toHaveLength(1);

    const x = new TextEncoder().encode('hello');
    const mixed = sha256.hash(new Uint8Array(sha256.hash(x)).reverse());
    expect(evalContract(ir.artifact.bytecode, [x, encodeBool(true), encodeBool(true)], [mixed])).toBe(true);
    expect(evalContract(ir.artifact.bytecode, [x, encodeBool(true), encodeBool(false)], [mixed])).toBe(true);
    expect(evalContract(ir.artifact.bytecode, [x, encodeBool(false), encodeBool(true)], [mixed])).toBe(true);
  });

  it('handles multi-return call with unused deeper return followed by a one-sided if', () => {
    const source = `
      pragma cashscript ^0.14.0;
      function makePair(int a, int b) returns (int, int) {
        return a + 1, b + 2;
      }
      contract OneSidedAnon() {
        function spend(int a, int b, bool cond, int expected) {
          (int unused dropped, int kept) = makePair(a, b);
          if (cond) {
            kept = kept + 10;
          }
          require(kept == expected);
        }
      }
    `;
    const ir = compileStringWithIR(source);
    // b = 5 -> kept = 7; cond=true -> 17, cond=false -> 7
    expect(evalContract(ir.artifact.bytecode, [encodeInt(1n), encodeInt(5n), encodeBool(true), encodeInt(17n)])).toBe(true);
    expect(evalContract(ir.artifact.bytecode, [encodeInt(1n), encodeInt(5n), encodeBool(false), encodeInt(7n)])).toBe(true);
    expect(evalContract(ir.artifact.bytecode, [encodeInt(1n), encodeInt(5n), encodeBool(false), encodeInt(17n)])).toBe(
      false,
    );
  });

  it('compiles user-defined and asm functions inside while, for, and do..while loop conditions without double execution', () => {
    const source = `
      pragma cashscript ^0.14.0;
      function lt(int a, int b) returns (bool) {
        return a < b;
      }
      asm function asmLt(int a, int b) -> bool {
        OP_LESSTHAN
      }
      contract LoopCondCalls() {
        function spend(int n, int expected) {
          int sum = 0;
          int i = 0;
          while (lt(i, n)) {
            sum = sum + i;
            i = i + 1;
          }
          for (int j = 0; asmLt(j, n); j = j + 1) {
            sum = sum + j;
          }
          int k = 0;
          do {
            sum = sum + 1;
            k = k + 1;
          } while (asmLt(k, n));
          require(sum == expected);
        }
      }
    `;
    const ir = compileStringWithIR(source);
    // n = 3: while(0+1+2=3) + for(0+1+2=3) + do..while(3 iterations = 3) = 9
    expect(evalContract(ir.artifact.bytecode, [encodeInt(3n), encodeInt(9n)])).toBe(true);
    expect(evalContract(ir.artifact.bytecode, [encodeInt(3n), encodeInt(8n)])).toBe(false);
    // n = 1: while(0) + for(0) + do..while(1) = 1
    expect(evalContract(ir.artifact.bytecode, [encodeInt(1n), encodeInt(1n)])).toBe(true);
  });
});
