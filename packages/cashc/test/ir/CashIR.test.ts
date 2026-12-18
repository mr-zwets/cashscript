import { createVirtualMachineBch2026, sha256, type Output as LibauthOutput, type Transaction } from '@bitauth/libauth';
import {
  asmToBytecode,
  asmToScript,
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
import { isStackOp } from '../../src/ir/CashIR.js';
import { compileStringWithIR } from '../../src/ir/compileCashIR.js';
import { optimizeIRContract } from '../../src/ir/OptimizeIR.js';
import {
  extractContractArms,
  extractDefinedFunctions,
  prependDefineOps,
  sliceArmIntoCutBlockSources,
  validateCashIRContract,
} from '../../src/ir/validateCashIR.js';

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
    bytes: asmToBytecode(bytecodeAsm).length,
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
    expect(metrics(gIr.artifact.bytecode).bytes).toBeLessThanOrEqual(metrics(gStock.bytecode).bytes);
  });

  it('gates cross-arm OP_DEFINE outlining behind opt-in allowOutlineCostOverhead (off by default)', () => {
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
    // Default CashIR: zero OP_DEFINE / OP_INVOKE opCost overhead!
    const irDefault = compileStringWithIR(source);
    expect(irDefault.scheduled.definedFunctions).toHaveLength(0);
    expect(irDefault.artifact.bytecode).not.toContain('OP_DEFINE');

    // Opt-in allowOutlineCostOverhead: outlines shared verification sequences cleanly
    const irOutlined = compileStringWithIR(source, { allowOutlineCostOverhead: true });
    expect(irOutlined.scheduled.definedFunctions.some((f) => f.name.startsWith('__cashir_outline_'))).toBe(true);
    expect(metrics(irOutlined.artifact.bytecode).bytes).toBeLessThan(metrics(stock.bytecode).bytes);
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

  it('handles struct destructuring in cut-block slicing and adaptively bisects unknown blocks without masking counterexamples', async () => {
    const structSrc = `
      pragma cashscript ^0.14.0;
      struct Pair {
        bytes4 left;
        bytes4 right;
      }
      contract StructSlice(bytes8 packed) {
        function spend(bytes4 expectedLeft, bytes4 expectedRight) {
          Pair { left, right } = Pair(packed);
          require(left == expectedLeft);
          require(right == expectedRight);
        }
      }
    `;
    const structBlocks = sliceArmIntoCutBlockSources(structSrc, 'spend', 1);
    expect(structBlocks).toHaveLength(3);
    // Struct type name `Pair` must not leak as a live-in parameter, while `left` and `right` carry bytes4 live-outs/ins
    expect(structBlocks[0].source).toContain('bytes4 cutOut_left');
    expect(structBlocks[0].source).toContain('bytes4 cutOut_right');
    expect(structBlocks[0].source).not.toContain('Pair Pair');
    for (const b of structBlocks) {
      expect(() => compileString(b.source)).not.toThrow();
      expect(() => compileStringWithIR(b.source)).not.toThrow();
    }

    // Adaptive bisection: unknown on multi-statement cut-blocks bisects down to single statements
    const bisectSrc = `
      pragma cashscript ^0.14.0;
      contract BisectDemo(int a, int b) {
        function spend(int x, int y) {
          require(x + a > 0);
          require(y + b > 0);
          require(x + y > 0);
          require(a + b > 0);
        }
      }
    `;
    const exactRes = await validateCashIRContract(
      bisectSrc,
      async (_orig, _repl, opts) => {
        if ((opts.exactDepth ?? 0) > 2) {
          return { verdict: 'unknown', assumptions: [], reason: 'simulated solver timeout' };
        }
        return { verdict: 'exact', assumptions: [], cost: { constantDelta: 0, higher: 'no', lower: 'no' } };
      },
      { maxStmtsPerBlock: 2, cutBlockByteThreshold: 0, adaptiveBisect: true },
    );
    expect(exactRes.arms[0].mode).toBe('cut-blocks');
    expect(exactRes.arms[0].verdict).toBe('conditional');
    expect(exactRes.arms[0].allCutBlocksExact).toBe(true);
    expect(exactRes.arms[0].assumptions.some((a) => a.includes('compositional-cut-blocks'))).toBe(true);
    expect(exactRes.arms[0].assumptions.some((a) => a.includes('adaptive-bisect'))).toBe(true);
    expect(exactRes.arms[0].blocks).toHaveLength(4);

    // Soundness: a `not-equivalent` verdict must never be bisected away
    let calls = 0;
    const neqRes = await validateCashIRContract(
      bisectSrc,
      async () => {
        calls += 1;
        return { verdict: 'not-equivalent', assumptions: [], reason: 'confirmed mismatch' };
      },
      { maxStmtsPerBlock: 2, cutBlockByteThreshold: 0, adaptiveBisect: true },
    );
    expect(neqRes.arms[0].verdict).toBe('not-equivalent');
    expect(calls).toBe(2);
  });

  it('preserves whole-arm conditional verdicts, scopes VarCollector lexically, resolves imported structs, and strictly parses defines', async () => {
    // 1. Whole-arm `conditional` must NEVER be erased by falling through to cut-blocks!
    const condSrc = `
      pragma cashscript ^0.14.0;
      contract CondArm(int a) {
        function spend(int x, int y) {
          require(x + a > 0);
          require(y + a > 0);
        }
      }
    `;
    let wholeCalls = 0;
    const condRes = await validateCashIRContract(
      condSrc,
      async () => {
        wholeCalls += 1;
        return { verdict: 'conditional', assumptions: ['number-encoding'] };
      },
      { cutBlockByteThreshold: 1000 },
    );
    expect(wholeCalls).toBe(1);
    expect(condRes.arms[0].mode).toBe('whole-arm');
    expect(condRes.arms[0].verdict).toBe('conditional');
    expect(condRes.arms[0].assumptions).toEqual(['number-encoding']);

    // 2. Lexical scoping in VarCollector:
    // 2a. Inner `if` declaration must NOT suppress outer `else` use or overwrite outer `varTypes`
    const shadowAstSrc = `
      pragma cashscript ^0.14.0;
      contract ScopedShadow(int x) {
        function spend(bool c) {
          if (c) {
            bytes x = 0x01;
            require(x == 0x01);
          } else {
            require(x > 0);
          }
          require(x > 0);
        }
      }
    `;
    const shadowBlocks = sliceArmIntoCutBlockSources(shadowAstSrc, 'spend', 1);
    expect(shadowBlocks).toHaveLength(2);
    expect(shadowBlocks[0].source).toContain('function block(bool c, int x)');

    // 2b. Inner-block local variable must NOT leak into outer liveOut even when a later statement redeclares the same name
    const scopedValidSrc = `
      pragma cashscript ^0.14.0;
      contract ScopedCut(int outerVal) {
        function spend(bool c) {
          if (c) {
            int tmp = 5;
            require(tmp > 0);
          } else {
            require(outerVal > 0);
          }
          int tmp = outerVal + 1;
          require(tmp > 0);
        }
      }
    `;
    const scopedBlocks = sliceArmIntoCutBlockSources(scopedValidSrc, 'spend', 1);
    expect(scopedBlocks).toHaveLength(3);
    expect(scopedBlocks[0].source).toContain('function block(bool c, int outerVal)');
    expect(scopedBlocks[0].source).not.toContain('cutOut_tmp');
    for (const b of scopedBlocks) {
      expect(() => compileString(b.source)).not.toThrow();
      expect(() => compileStringWithIR(b.source)).not.toThrow();
    }

    // 3. Imported struct destructuring resolves field types via `files`
    const importedFiles = {
      './pair.cash': `
        pragma cashscript ^0.14.0;
        struct ImportedPair {
          bytes4 first;
          bytes4 second;
        }
      `,
    };
    const importedSrc = `
      pragma cashscript ^0.14.0;
      import "./pair.cash";
      contract ImportedStructSlice(bytes8 packed) {
        function spend(bytes4 expectedFirst, bytes4 expectedSecond) {
          ImportedPair { first, second } = ImportedPair(packed);
          require(first == expectedFirst);
          require(second == expectedSecond);
        }
      }
    `;
    const importedBlocks = sliceArmIntoCutBlockSources(importedSrc, 'spend', 1, importedFiles);
    expect(importedBlocks).toHaveLength(3);
    expect(importedBlocks[0].source).toContain('bytes4 cutOut_first');
    expect(importedBlocks[0].source).toContain('bytes4 cutOut_second');
    for (const b of importedBlocks) {
      expect(() => compileString(b.source, { files: importedFiles })).not.toThrow();
      expect(() => compileStringWithIR(b.source, { files: importedFiles })).not.toThrow();
    }

    // 4. extractDefinedFunctions & prependDefineOps handle OP_1NEGATE (0x81), non-push guards, and empty bodyHex
    const negDef = extractDefinedFunctions(asmToScript('7693 OP_1NEGATE OP_DEFINE OP_1NEGATE OP_INVOKE'));
    expect(negDef.functions).toEqual({ '81': '7693' });
    expect(prependDefineOps(negDef.functions, 'OP_1NEGATE OP_INVOKE')).toBe(
      '7693 OP_1NEGATE OP_DEFINE OP_1NEGATE OP_INVOKE',
    );

    const emptyDef = extractDefinedFunctions(asmToScript('OP_0 OP_0 OP_DEFINE OP_0 OP_INVOKE'));
    expect(emptyDef.functions).toEqual({ '': '' });
    expect(prependDefineOps(emptyDef.functions, 'OP_0 OP_INVOKE')).toBe('OP_0 OP_0 OP_DEFINE OP_0 OP_INVOKE');

    const nonPushDef = extractDefinedFunctions(asmToScript('OP_DUP OP_0 OP_DEFINE OP_0 OP_INVOKE'));
    expect(nonPushDef.functions).toEqual({});
    expect(nonPushDef.body).toHaveLength(5);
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

  it('pins non-total bindings used only conditionally (PriceContractGuarded sharePrice regression)', () => {
    const source = `
      pragma cashscript ^0.14.0;
      contract PriceGuardRepro() {
        function sharePrice(bool isBorrow) {
          if (isBorrow) {
            bytes loanKeyTokenId = tx.outputs[3].tokenCategory;
            if (tx.outputs.length > 7) {
              bytes cat7 = tx.outputs[7].tokenCategory;
              if (cat7 != 0x) require(cat7 == loanKeyTokenId);
            }
            if (tx.outputs.length > 8) {
              bytes cat8 = tx.outputs[8].tokenCategory;
              if (cat8 != 0x) require(cat8 == loanKeyTokenId);
            }
            if (tx.outputs.length > 9) {
              bytes cat9 = tx.outputs[9].tokenCategory;
              if (cat9 != 0x) require(cat9 == loanKeyTokenId);
            }
          }
          require(tx.outputs.length >= 1);
        }
      }
    `;
    const stock = compileString(source);
    const ir = compileStringWithIR(source);

    // Must not duplicate `OP_3 OP_OUTPUTTOKENCATEGORY` across the 3 nested branches
    const out3Matches = [...ir.artifact.bytecode.matchAll(/OP_3 OP_OUTPUTTOKENCATEGORY/g)];
    expect(out3Matches).toHaveLength(1);
    expect(metrics(ir.artifact.bytecode).bytes).toBeLessThanOrEqual(metrics(stock.bytecode).bytes);

    // 1-output tx with isBorrow=true: both Stock and CashIR v2 MUST reject (invalid output index 3)!
    expect(evalContract(stock.bytecode, [encodeBool(true)])).toBe(false);
    expect(evalContract(ir.artifact.bytecode, [encodeBool(true)])).toBe(false);

    // 1-output tx with isBorrow=false: outer branch skipped, both accept
    expect(evalContract(stock.bytecode, [encodeBool(false)])).toBe(true);
    expect(evalContract(ir.artifact.bytecode, [encodeBool(false)])).toBe(true);
  });

  it('pins non-total tuple splits, reassignments, loop-body-only bindings, and folded-total phi KeepAlives', () => {
    // 1. Tuple split whose parts are only used inside a conditional branch
    const tupleSplitSrc = `
      pragma cashscript ^0.14.0;
      contract ConditionalSplit() {
        function spend(bytes data, bool cond) {
          bytes a, bytes b = data.split(10);
          if (cond) {
            require(b.length >= 0);
            require(a.length == 10);
          }
          require(data.length >= 1);
        }
      }
    `;
    const splitStock = compileString(tupleSplitSrc);
    const splitIr = compileStringWithIR(tupleSplitSrc);
    // data.length < 10 with cond=false MUST reject on both Stock and CashIR v2
    expect(evalContract(splitStock.bytecode, [new Uint8Array(4), encodeBool(false)])).toBe(false);
    expect(evalContract(splitIr.artifact.bytecode, [new Uint8Array(4), encodeBool(false)])).toBe(false);
    expect(evalContract(splitIr.artifact.bytecode, [new Uint8Array(10), encodeBool(false)])).toBe(true);
    expect(evalContract(splitIr.artifact.bytecode, [new Uint8Array(10), encodeBool(true)])).toBe(true);

    // 2. Non-total reassignment used only inside a conditional branch
    const reassignSrc = `
      pragma cashscript ^0.14.0;
      contract ConditionalReassign() {
        function spend(int a, int b, bool cond) {
          int x = 1;
          x = a / b;
          if (cond) {
            require(x > 0);
          }
          require(a >= 0);
        }
      }
    `;
    const reassignStock = compileString(reassignSrc);
    const reassignIr = compileStringWithIR(reassignSrc);
    expect(evalContract(reassignStock.bytecode, [encodeInt(5n), encodeInt(0n), encodeBool(false)])).toBe(false);
    expect(evalContract(reassignIr.artifact.bytecode, [encodeInt(5n), encodeInt(0n), encodeBool(false)])).toBe(false);
    expect(evalContract(reassignIr.artifact.bytecode, [encodeInt(5n), encodeInt(2n), encodeBool(false)])).toBe(true);

    // 3. Non-total binding before a 0-iteration while loop, used only inside loop body
    const loopSrc = `
      pragma cashscript ^0.14.0;
      contract LoopBodyOnlyTrap() {
        function spend(int a, int b, int n) {
          int q = a / b;
          int i = 0;
          while (i < n) {
            require(q > 0);
            i = i + 1;
          }
          require(n >= 0);
        }
      }
    `;
    const loopStock = compileString(loopSrc);
    const loopIr = compileStringWithIR(loopSrc);
    expect(evalContract(loopStock.bytecode, [encodeInt(5n), encodeInt(0n), encodeInt(0n)])).toBe(false);
    expect(evalContract(loopIr.artifact.bytecode, [encodeInt(5n), encodeInt(0n), encodeInt(0n)])).toBe(false);
    expect(evalContract(loopIr.artifact.bytecode, [encodeInt(5n), encodeInt(2n), encodeInt(0n)])).toBe(true);

    // 4. Branch phi whose only post-branch use folds to a total expression (x.split(0)[1] => x)
    const foldedPhiSrc = `
      pragma cashscript ^0.14.0;
      contract FoldedTotalPhiUse() {
        function spend(bool cond) {
          bytes x = 0x00;
          if (cond) {
            x = tx.outputs[3].tokenCategory;
          }
          bytes unused y = x.split(0)[1];
          require(tx.outputs.length >= 1);
        }
      }
    `;
    const foldedPhiStock = compileString(foldedPhiSrc);
    const foldedPhiIr = compileStringWithIR(foldedPhiSrc);
    expect(evalContract(foldedPhiStock.bytecode, [encodeBool(true)])).toBe(false);
    expect(evalContract(foldedPhiIr.artifact.bytecode, [encodeBool(true)])).toBe(false);
    expect(evalContract(foldedPhiIr.artifact.bytecode, [encodeBool(false)])).toBe(true);
  });

  it('never sinks pre-loop or pre-branch KeepAlives into loops or duplicates them across one-sided if', () => {
    const countToken = (asm: string, tok: string): number => asm.split(/\s+/).filter((t) => t === tok).length;

    // 1. Pre-loop asm call used in while condition must materialize once BEFORE OP_BEGIN
    const loopCondSrc = `
      pragma cashscript ^0.14.0;
      asm function computeLimit(int x) -> int {
        OP_2 OP_MUL
      }
      contract SunkIntoLoopCond() {
        function spend(int x, int n) {
          int limit = computeLimit(x);
          int i = 0;
          while (i < limit) {
            i = i + 1;
          }
          require(i == n);
        }
      }
    `;
    const loopCondIr = compileStringWithIR(loopCondSrc);
    expect(countToken(loopCondIr.artifact.bytecode, 'OP_MUL')).toBe(1);
    expect(loopCondIr.artifact.bytecode.indexOf('OP_MUL')).toBeLessThan(loopCondIr.artifact.bytecode.indexOf('OP_BEGIN'));
    expect(evalContract(loopCondIr.artifact.bytecode, [encodeInt(3n), encodeInt(6n)])).toBe(true);
    expect(evalContract(loopCondIr.artifact.bytecode, [encodeInt(3n), encodeInt(5n)])).toBe(false);

    // 2. Pre-loop asm call used inside loop body AND after loop must materialize once BEFORE OP_BEGIN
    const loopBodySrc = `
      pragma cashscript ^0.14.0;
      asm function customMix(bytes x) -> bytes32 {
        OP_SHA256 OP_REVERSEBYTES OP_SHA256
      }
      contract SunkIntoLoopBody() {
        function spend(bytes x, int n) {
          bytes32 h = customMix(x);
          int i = 0;
          while (i < n) {
            require(h != 0x0000000000000000000000000000000000000000000000000000000000000000);
            i = i + 1;
          }
          require(h.length == 32);
        }
      }
    `;
    const loopBodyIr = compileStringWithIR(loopBodySrc);
    expect(countToken(loopBodyIr.artifact.bytecode, 'OP_REVERSEBYTES')).toBe(1);
    expect(loopBodyIr.artifact.bytecode.indexOf('OP_REVERSEBYTES')).toBeLessThan(
      loopBodyIr.artifact.bytecode.indexOf('OP_BEGIN'),
    );
    expect(evalContract(loopBodyIr.artifact.bytecode, [new Uint8Array([1, 2, 3]), encodeInt(3n)])).toBe(true);

    // 3. Pre-branch asm call used inside one-sided if AND after if must execute ONCE before OP_IF
    const oneSidedIfSrc = `
      pragma cashscript ^0.14.0;
      asm function customMix(bytes data) -> bytes32 {
        OP_SHA256 OP_REVERSEBYTES OP_SHA256
      }
      contract DoubleExecBeforeOneSidedIf() {
        function spend(bytes x, bool cond) {
          bytes32 h = customMix(x);
          if (cond) {
            require(h.length == 32);
          }
          require(h != 0x0000000000000000000000000000000000000000000000000000000000000000);
        }
      }
    `;
    const oneSidedIfIr = compileStringWithIR(oneSidedIfSrc);
    expect(countToken(oneSidedIfIr.artifact.bytecode, 'OP_REVERSEBYTES')).toBe(1);
    expect(oneSidedIfIr.artifact.bytecode.indexOf('OP_REVERSEBYTES')).toBeLessThan(
      oneSidedIfIr.artifact.bytecode.indexOf('OP_IF'),
    );
    expect(evalContract(oneSidedIfIr.artifact.bytecode, [new Uint8Array([9]), encodeBool(true)])).toBe(true);
    expect(evalContract(oneSidedIfIr.artifact.bytecode, [new Uint8Array([9]), encodeBool(false)])).toBe(true);

    // 4. Multi-return helper whose parts are split across one-sided if and post-if must execute ONCE before OP_IF
    const multiRetSrc = `
      pragma cashscript ^0.14.0;
      function makePair(int x, int y) returns (int, int) {
        return x * y, x + y;
      }
      contract MultiReturnBeforeIf() {
        function spend(int x, int y, bool cond) {
          (int a, int b) = makePair(x, y);
          if (cond) {
            require(a > 0);
          }
          require(b > 0);
        }
      }
    `;
    const multiRetIr = compileStringWithIR(multiRetSrc);
    expect(countToken(multiRetIr.artifact.bytecode, 'OP_MUL')).toBe(1);
    expect(multiRetIr.artifact.bytecode.indexOf('OP_MUL')).toBeLessThan(multiRetIr.artifact.bytecode.indexOf('OP_IF'));
    expect(evalContract(multiRetIr.artifact.bytecode, [encodeInt(2n), encodeInt(3n), encodeBool(true)])).toBe(true);
    expect(evalContract(multiRetIr.artifact.bytecode, [encodeInt(2n), encodeInt(3n), encodeBool(false)])).toBe(true);
  });

  it('fuses multi-field struct reads and .with() updates into a minimal sequential OP_SPLIT chain matching manual destructuring', () => {
    const structSrc = `
      pragma cashscript ^0.14.0;
      struct State {
        bytes1 version;
        bytes8 fieldA;
        bytes8 fieldB;
        bytes8 fieldC;
      }
      contract StructChain() {
        function update(bytes packed, int delta, bytes expectedOut) {
          State s = State.check(packed);
          require(s.version == 0x01);
          int a = int(s.fieldA);
          int b = int(s.fieldB);
          int c = int(s.fieldC);
          require(a >= delta);
          require(c > 0);
          State next = s.with({ fieldA: toPaddedBytes(a - delta, 8), fieldB: toPaddedBytes(b + delta, 8) });
          require(next == expectedOut);
        }
      }
    `;
    const manualSrc = `
      pragma cashscript ^0.14.0;
      contract ManualChain() {
        function update(bytes packed, int delta, bytes expectedOut) {
          require(packed.length == 25);
          bytes1 version, bytes r1 = packed.split(1);
          bytes8 fieldA, bytes r2 = r1.split(8);
          bytes8 fieldB, bytes fieldC = r2.split(8);
          require(version == 0x01);
          int a = int(fieldA);
          int b = int(fieldB);
          int c = int(fieldC);
          require(a >= delta);
          require(c > 0);
          bytes next = version + toPaddedBytes(a - delta, 8) + toPaddedBytes(b + delta, 8) + fieldC;
          require(next == expectedOut);
        }
      }
    `;

    const structStock = compileString(structSrc);
    const structIr = compileStringWithIR(structSrc).artifact;
    const manualIr = compileStringWithIR(manualSrc).artifact;

    const splitCount = (asm: string): number => asm.split(/\s+/).filter((t) => t === 'OP_SPLIT').length;
    expect(splitCount(structIr.bytecode)).toBe(3);
    expect(structIr.bytecode).toContain('OP_1 OP_SPLIT OP_8 OP_SPLIT OP_8 OP_SPLIT');
    expect(metrics(structIr.bytecode).bytes).toBeLessThan(metrics(structStock.bytecode).bytes - 15);
    expect(metrics(structIr.bytecode).bytes).toBe(metrics(manualIr.bytecode).bytes);

    // Live BCH_2026_05 execution: valid 25-byte packed struct
    const packed = new Uint8Array(25);
    packed[0] = 0x01;
    packed[1] = 100; // fieldA = 100
    packed[9] = 20; // fieldB = 20
    packed[17] = 7; // fieldC = 7
    const expected = new Uint8Array(packed);
    expected[1] = 70; // 100 - 30
    expected[9] = 50; // 20 + 30
    expect(evalContract(structIr.bytecode, [packed, encodeInt(30n), expected])).toBe(true);
    expect(evalContract(structIr.bytecode, [packed, encodeInt(31n), expected])).toBe(false);
    // Too short must trap cleanly
    expect(evalContract(structIr.bytecode, [new Uint8Array(10), encodeInt(30n), expected])).toBe(false);

    // Spanning prefix: `.with({ fieldB })` preserves [0..9] prefix alongside reads of s.version + s.fieldA
    const spanPrefixSrc = `
      pragma cashscript ^0.14.0;
      struct State {
        bytes1 version;
        bytes8 fieldA;
        bytes8 fieldB;
        bytes8 fieldC;
      }
      contract SpanPrefixChain() {
        function update(bytes packed, int delta, bytes expectedOut) {
          State s = State.check(packed);
          require(s.version == 0x01);
          int a = int(s.fieldA);
          int b = int(s.fieldB);
          int c = int(s.fieldC);
          require(a > 0 && b >= delta && c > 0);
          State next = s.with({ fieldB: toPaddedBytes(b - delta, 8) });
          require(next == expectedOut);
        }
      }
    `;
    const spanStock = compileString(spanPrefixSrc);
    const spanIr = compileStringWithIR(spanPrefixSrc).artifact;
    expect(splitCount(spanIr.bytecode)).toBe(3);
    expect(metrics(spanIr.bytecode).bytes).toBeLessThan(metrics(spanStock.bytecode).bytes - 15);
    const expectedSpan = new Uint8Array(packed);
    expectedSpan[9] = 15; // 20 - 5
    expect(evalContract(spanIr.bytecode, [packed, encodeInt(5n), expectedSpan])).toBe(true);
    expect(evalContract(spanIr.bytecode, [packed, encodeInt(25n), expectedSpan])).toBe(false);

    // Dominance & trap safety: conditional slice inside `if` chains off outer split without hoisting trap
    const condSplitSrc = `
      pragma cashscript ^0.14.0;
      contract CondSplitChain() {
        function spend(bytes s, bool cond, bytes4 expected) {
          require(s.split(1)[0] == 0x01);
          if (cond) {
            bytes4 a = s.slice(1, 5);
            bytes4 b = s.slice(5, 9);
            require(a == expected);
            require(b != expected);
          }
        }
      }
    `;
    const condStock = compileString(condSplitSrc);
    const condIr = compileStringWithIR(condSplitSrc).artifact;
    expect(metrics(condIr.bytecode).bytes).toBeLessThan(metrics(condStock.bytecode).bytes);
    const shortS = new Uint8Array([0x01, 0xaa, 0xbb]);
    const fullS = new Uint8Array([0x01, 1, 2, 3, 4, 5, 6, 7, 8]);
    // cond=false with 3-byte s MUST succeed on both Stock and CashIR (no hoisted len >= 9 trap!)
    expect(evalContract(condStock.bytecode, [shortS, encodeBool(false), new Uint8Array([1, 2, 3, 4])])).toBe(true);
    expect(evalContract(condIr.bytecode, [shortS, encodeBool(false), new Uint8Array([1, 2, 3, 4])])).toBe(true);
    // cond=true with 3-byte s MUST fail; with 9-byte s MUST succeed
    expect(evalContract(condIr.bytecode, [shortS, encodeBool(true), new Uint8Array([1, 2, 3, 4])])).toBe(false);
    expect(evalContract(condIr.bytecode, [fullS, encodeBool(true), new Uint8Array([1, 2, 3, 4])])).toBe(true);

    // Cross-branch CSE trap isolation: fusing s.split(4)[0] with s.split(10)[0] inside `if (c2)`
    // MUST NOT leak a len >= 10 trap into non-dominated `if (c1)`!
    const crossBranchSrc = `
      pragma cashscript ^0.14.0;
      contract CrossBranchSplitTrap() {
        function spend(bytes s, bool c1, bool c2, bytes10 expected10) {
          if (c1) {
            require(s.split(4)[0] == 0x11223344);
          }
          if (c2) {
            require(s.split(4)[0] == 0x11223344);
            require(s.split(10)[0] == expected10);
          }
          require(s.length >= 4);
        }
      }
    `;
    const crossStock = compileString(crossBranchSrc);
    const crossIr = compileStringWithIR(crossBranchSrc).artifact;
    const s4 = new Uint8Array([0x11, 0x22, 0x33, 0x44]);
    const s10 = new Uint8Array([0x11, 0x22, 0x33, 0x44, 5, 6, 7, 8, 9, 10]);
    // c1=true, c2=false on 4-byte s MUST ACCEPT on both Stock and CashIR!
    expect(evalContract(crossStock.bytecode, [s4, encodeBool(true), encodeBool(false), s10])).toBe(true);
    expect(evalContract(crossIr.bytecode, [s4, encodeBool(true), encodeBool(false), s10])).toBe(true);
    // c1=false, c2=true on 4-byte s MUST REJECT, and on 10-byte s MUST ACCEPT!
    expect(evalContract(crossIr.bytecode, [s4, encodeBool(false), encodeBool(true), s10])).toBe(false);
    expect(evalContract(crossIr.bytecode, [s10, encodeBool(false), encodeBool(true), s10])).toBe(true);

    // Empty slice `s.slice(4, 4)` alongside another slice must compile cleanly without emitting `OP_0 OP_SPLIT`
    const emptySliceSrc = `
      pragma cashscript ^0.14.0;
      contract EmptySliceSafe() {
        function spend(bytes s) {
          require(s.slice(4, 4) == 0x);
          require(s.split(8)[0].length == 8);
        }
      }
    `;
    const emptySliceIr = compileStringWithIR(emptySliceSrc).artifact;
    expect(emptySliceIr.bytecode).not.toContain('OP_0 OP_SPLIT');
    expect(evalContract(emptySliceIr.bytecode, [new Uint8Array(8)])).toBe(true);
    expect(evalContract(emptySliceIr.bytecode, [new Uint8Array(6)])).toBe(false);
  });

  it('minimizes loop prologue/body stack churn, multi-arm for-loops, and nulldata/toPaddedBytes code size', () => {
    // 1. Tight input-walker loop with 3 loop phis and multiple outer live vars (minimal-roll prologue)
    const walkerSrc = `
      pragma cashscript ^0.14.0;
      contract InputWalkerComplex(bytes32 cat, bytes20 pkh, int minVal) {
        function spend(int startIdx, int expectedCount) {
          int i = startIdx;
          int count = 0;
          int total = 0;
          while (i > 0 && tx.inputs[i - 1].tokenCategory == cat) {
            total = total + tx.inputs[i - 1].value;
            count = count + 1;
            i = i - 1;
          }
          require(count == expectedCount);
          require(total >= minVal);
          require(tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(pkh));
        }
      }
    `;
    const walkerStock = compileString(walkerSrc);
    const walkerIr = compileStringWithIR(walkerSrc).artifact;
    expect(metrics(walkerIr.bytecode).bytes).toBeLessThan(metrics(walkerStock.bytecode).bytes - 6);

    // 2. Multi-arm contract with a for-loop inside one arm
    const multiArmLoopSrc = `
      pragma cashscript ^0.14.0;
      contract MultiArmFor(bytes32 cat, bytes32 govCat, pubkey owner, int feeBps) {
        function deposit(int amount) {
          require(tx.inputs[0].tokenCategory == cat);
          require(tx.outputs[0].value >= tx.inputs[0].value + amount);
        }
        function distribute(int n) {
          int totalOut = 0;
          for (int i = 1; i <= n; i = i + 1) {
            require(tx.outputs[i].tokenCategory == cat);
            totalOut = totalOut + tx.outputs[i].value;
          }
          int fee = totalOut * feeBps / 10000;
          require(tx.outputs[0].value >= tx.inputs[0].value - totalOut - fee);
        }
        function govern(sig s) {
          require(tx.inputs[0].tokenCategory == govCat);
          require(checkSig(s, owner));
        }
        function sweep(sig s) {
          require(checkSig(s, owner));
        }
      }
    `;
    const multiStock = compileString(multiArmLoopSrc);
    const multiIr = compileStringWithIR(multiArmLoopSrc).artifact;
    expect(metrics(multiIr.bytecode).bytes).toBeLessThan(metrics(multiStock.bytecode).bytes - 10);

    // 3. Previously regressing public fixtures now strictly match or beat stock cashc
    for (const file of [
      'slice_optimised.cash',
      'struct_destructuring.cash',
      'do_while_loop_require_inside_loop.cash',
      'while_loop_nested.cash',
      'locking_bytecode_nulldata_chunks.cash',
    ]) {
      const src = fs.readFileSync(path.join(VALID_CONTRACTS_DIR, file), 'utf8');
      const stock = compileString(src);
      const ir = compileStringWithIR(src).artifact;
      expect(metrics(ir.bytecode).bytes, `${file} should be <= stock`).toBeLessThanOrEqual(metrics(stock.bytecode).bytes);
    }
  });

  it('never hoists trapping do..while condition expressions or cross-branch non-total expressions', () => {
    // 1. do..while condition trapping expression (a / b) must NOT be hoisted before the loop body's require(b != 0)
    const doWhileTrapSrc = `
      pragma cashscript ^0.14.0;
      contract DoWhileCondTrap() {
        function spend(int a, int b) {
          int i = 0;
          do {
            require(b != 0, "divisor zero");
            i = i + 1;
          } while (i < a / b);
          require(i >= 1);
        }
      }
    `;
    const doWhileIr = compileStringWithIR(doWhileTrapSrc).artifact;
    const doWhileOps = asmToScript(doWhileIr.bytecode);
    const beginIdx = doWhileOps.indexOf(Op.OP_BEGIN);
    const divIdx = doWhileOps.indexOf(Op.OP_DIV);
    expect(beginIdx).toBeGreaterThanOrEqual(0);
    expect(divIdx).toBeGreaterThan(beginIdx);
    expect(evalContract(doWhileIr.bytecode, [encodeInt(6n), encodeInt(2n)])).toBe(true);
    expect(evalContract(doWhileIr.bytecode, [encodeInt(6n), encodeInt(0n)])).toBe(false);

    // 2. Cross-branch shared trapping expression (a / b) must NOT be hoisted before OP_IF
    const crossBranchTrapSrc = `
      pragma cashscript ^0.14.0;
      contract CrossBranchTrap() {
        function spend(bool c, int a, int b) {
          int x = 0;
          if (c) {
            require(b != 0, "then-zero");
            x = (a + 10) / b;
          } else {
            require(b != 0, "else-zero");
            x = (a + 10) / b;
          }
          require(x > 0);
        }
      }
    `;
    const branchIr = compileStringWithIR(crossBranchTrapSrc).artifact;
    const branchOps = asmToScript(branchIr.bytecode);
    const ifIdx = branchOps.indexOf(Op.OP_IF);
    const firstDivIdx = branchOps.indexOf(Op.OP_DIV);
    expect(ifIdx).toBeGreaterThanOrEqual(0);
    expect(firstDivIdx).toBeGreaterThan(ifIdx);
    // Verify require statements inside then/else execute BEFORE OP_DIV
    const thenReq = branchIr.debug?.requires.find((r) => r.message === 'then-zero');
    const elseReq = branchIr.debug?.requires.find((r) => r.message === 'else-zero');
    expect(thenReq).toBeDefined();
    expect(elseReq).toBeDefined();
    expect(thenReq!.ip).toBeLessThan(firstDivIdx);
    expect(evalContract(branchIr.bytecode, [encodeBool(true), encodeInt(10n), encodeInt(2n)])).toBe(true);
    expect(evalContract(branchIr.bytecode, [encodeBool(false), encodeInt(10n), encodeInt(2n)])).toBe(true);
    expect(evalContract(branchIr.bytecode, [encodeBool(true), encodeInt(10n), encodeInt(0n)])).toBe(false);
  });

  it('materializes shared hot-loop expensive arithmetic once per iteration and hoists unconditional loop-invariant toPaddedBytes', () => {
    // 1. Hot-loop `int share = a * b / c` used in two statements per iteration emits ONLY ONE OP_MUL and ONE OP_DIV
    const hotLoopSrc = `
      pragma cashscript ^0.14.0;
      contract HotLoopShare(int factor, int denom) {
        function spend(int n, int base) {
          int i = 0;
          int acc = 0;
          while (i < n) {
            int share = (base + i) * factor / denom;
            require(share > 0);
            acc = acc + share;
            i = i + 1;
          }
          require(acc > 0);
        }
      }
    `;
    const hotLoopIr = compileStringWithIR(hotLoopSrc).artifact;
    const hotLoopOps = asmToScript(hotLoopIr.bytecode);
    expect(hotLoopOps.filter((op) => op === Op.OP_MUL)).toHaveLength(1);
    expect(hotLoopOps.filter((op) => op === Op.OP_DIV)).toHaveLength(1);
    expect(evalContract(hotLoopIr.bytecode, [encodeInt(3n), encodeInt(10n)], [encodeInt(5n), encodeInt(2n)])).toBe(true);
    expect(evalContract(hotLoopIr.bytecode, [encodeInt(3n), encodeInt(0n)], [encodeInt(1n), encodeInt(10n)])).toBe(false);

    // 2. Unconditionally entered for-loop hoists loop-invariant toPaddedBytes(tagInt, 8) before OP_BEGIN
    const hoistNum2BinSrc = `
      pragma cashscript ^0.14.0;
      contract HoistNum2Bin(int tagInt) {
        function spend(bytes8 expected) {
          bytes8 out = 0x0000000000000000;
          for (int i = 0; i < 3; i = i + 1) {
            bytes8 padded = toPaddedBytes(tagInt, 8);
            require(padded.length == 8);
            out = padded;
          }
          require(out == expected);
        }
      }
    `;
    const hoistIr = compileStringWithIR(hoistNum2BinSrc).artifact;
    const hoistOps = asmToScript(hoistIr.bytecode);
    const num2binIdx = hoistOps.indexOf(Op.OP_NUM2BIN);
    const loopBeginIdx = hoistOps.indexOf(Op.OP_BEGIN);
    expect(num2binIdx).toBeGreaterThanOrEqual(0);
    expect(loopBeginIdx).toBeGreaterThan(num2binIdx);
    const expected8 = new Uint8Array([42, 0, 0, 0, 0, 0, 0, 0]);
    expect(evalContract(hoistIr.bytecode, [expected8], [encodeInt(42n)])).toBe(true);
  });

  it('avoids global function name collisions when cross-arm outlining generates __cashir_outline_* helpers', () => {
    const collisionSrc = `
      pragma cashscript ^0.14.0;
      contract OutlineNameCollision() {
        function armA(int x) {
          require(tx.inputs[0].tokenCategory == tx.outputs[0].tokenCategory);
          require(tx.inputs[0].lockingBytecode == tx.outputs[0].lockingBytecode);
          require(tx.inputs[0].value >= 1000);
          require(tx.outputs[0].value >= 1000);
          require(x > 0);
          require(tx.inputs[1].tokenCategory == tx.outputs[1].tokenCategory);
          require(tx.inputs[1].lockingBytecode == tx.outputs[1].lockingBytecode);
          require(tx.inputs[1].value >= 2000);
          require(tx.outputs[1].value >= 2000);
        }
        function armB(int y) {
          require(tx.inputs[0].tokenCategory == tx.outputs[0].tokenCategory);
          require(tx.inputs[0].lockingBytecode == tx.outputs[0].lockingBytecode);
          require(tx.inputs[0].value >= 1000);
          require(tx.outputs[0].value >= 1000);
          require(y > 10);
          require(tx.inputs[1].tokenCategory == tx.outputs[1].tokenCategory);
          require(tx.inputs[1].lockingBytecode == tx.outputs[1].lockingBytecode);
          require(tx.inputs[1].value >= 2000);
          require(tx.outputs[1].value >= 2000);
        }
      }
    `;
    const first = compileStringWithIR(collisionSrc, { allowOutlineCostOverhead: true });
    expect(first.ir.globalFunctions).toHaveLength(1);
    expect(first.ir.globalFunctions[0].name).toBe('__cashir_outline_0');

    // Rename the existing global function so it occupies `__cashir_outline_1` (`globalFunctions.length === 1`),
    // then run `optimizeIRContract` again to outline the second shared sequence without colliding.
    const renamed = {
      ...first.ir,
      globalFunctions: [{ ...first.ir.globalFunctions[0], name: '__cashir_outline_1' }],
    };
    const second = optimizeIRContract(renamed, { allowOutlineCostOverhead: true });
    expect(second.globalFunctions).toHaveLength(2);
    const names = second.globalFunctions.map((g) => g.name);
    expect(names).toContain('__cashir_outline_1');
    expect(names).toContain('__cashir_outline_2');
    expect(new Set(names).size).toBe(2);
  });

  it('uses altstack parking for (a * b) / c (OP_TOALTSTACK OP_MUL OP_FROMALTSTACK OP_DIV) and collapses redundant OP_BIN2NUM->OP_NUM2BIN', () => {
    // 1. Non-inlined `proRataShare(a, b, c) = a * b / c` compiles to 4-byte `OP_TOALTSTACK OP_MUL OP_FROMALTSTACK OP_DIV`
    const proRataSrc = `
      pragma cashscript ^0.14.0;
      function proRataShare(int a, int b, int c) returns (int) {
        return a * b / c;
      }
      contract ProRata() {
        function spend(int a, int b, int c) {
          require(proRataShare(a, b, c) > 0);
          require(proRataShare(a + 1, b, c) > 0);
        }
      }
    `;
    const proRataIr = compileStringWithIR(proRataSrc).artifact;
    const frame = proRataIr.debug?.functions?.find((f) => f.name === 'proRataShare');
    expect(frame).toBeDefined();
    // 6b = OP_TOALTSTACK, 95 = OP_MUL, 6c = OP_FROMALTSTACK, 96 = OP_DIV (4 bytes, zero OP_ROT / OP_SWAP)
    expect(frame!.bytecode).toBe('6b956c96');
    expect(evalContract(proRataIr.bytecode, [encodeInt(10n), encodeInt(5n), encodeInt(2n)])).toBe(true);
    expect(evalContract(proRataIr.bytecode, [encodeInt(0n), encodeInt(5n), encodeInt(2n)])).toBe(false);

    // 2. Redundant `toPaddedBytes(int(toPaddedBytes(a + b, 8)), 8)` collapses to a single OP_NUM2BIN
    const num2BinCollapseSrc = `
      pragma cashscript ^0.14.0;
      contract CollapseNum2Bin() {
        function spend(int a, int b, bytes8 expected) {
          bytes8 first = toPaddedBytes(a + b, 8);
          bytes8 second = toPaddedBytes(int(first), 8);
          require(second == expected);
        }
      }
    `;
    const collapseIr = compileStringWithIR(num2BinCollapseSrc).artifact;
    const collapseOps = asmToScript(collapseIr.bytecode);
    expect(collapseOps.filter((op) => op === Op.OP_NUM2BIN)).toHaveLength(1);
    expect(collapseOps.filter((op) => op === Op.OP_BIN2NUM)).toHaveLength(0);
    const expected8 = new Uint8Array([15, 0, 0, 0, 0, 0, 0, 0]);
    expect(evalContract(collapseIr.bytecode, [encodeInt(10n), encodeInt(5n), expected8])).toBe(true);
    expect(evalContract(collapseIr.bytecode, [encodeInt(10n), encodeInt(6n), expected8])).toBe(false);
  });

  it('preserves pendingSizeChecks, altstack integrity, and -0 canonicalization across emitBinaryNode fast paths and NUM2BIN folding', () => {
    // 1. Commutative zero-op fast path MUST NOT bypass pendingSizeChecks on bytes4 parameters
    const eqSizeSrc = `
      pragma cashscript ^0.14.0;
      contract EqSizeCheck() {
        function spend(bytes4 a, bytes4 b) {
          require(a == b);
        }
      }
    `;
    const eqSizeStock = compileString(eqSizeSrc);
    const eqSizeIr = compileStringWithIR(eqSizeSrc).artifact;
    expect(evalContract(eqSizeStock.bytecode, [new Uint8Array([1, 2, 3, 4]), new Uint8Array([1, 2, 3, 4])])).toBe(true);
    expect(evalContract(eqSizeIr.bytecode, [new Uint8Array([1, 2, 3, 4]), new Uint8Array([1, 2, 3, 4])])).toBe(true);
    // 1-byte inputs MUST be rejected by bytes4 parameter size validation!
    expect(evalContract(eqSizeStock.bytecode, [Uint8Array.of(0x01), Uint8Array.of(0x01)])).toBe(false);
    expect(evalContract(eqSizeIr.bytecode, [Uint8Array.of(0x01), Uint8Array.of(0x01)])).toBe(false);

    // 2. Altstack-park fast path MUST NOT bypass pendingSizeChecks on right-hand `c`
    const catSizeSrc = `
      pragma cashscript ^0.14.0;
      contract CatSizeCheck() {
        function spend(bytes a, bytes2 b, bytes4 c) {
          require(((a + b) + c).length == 10);
        }
      }
    `;
    const catSizeStock = compileString(catSizeSrc);
    const catSizeIr = compileStringWithIR(catSizeSrc).artifact;
    expect(
      evalContract(catSizeStock.bytecode, [
        new Uint8Array(4).fill(0xaa),
        new Uint8Array(2).fill(0xbb),
        new Uint8Array(4).fill(0xcc),
      ]),
    ).toBe(true);
    expect(
      evalContract(catSizeIr.bytecode, [
        new Uint8Array(4).fill(0xaa),
        new Uint8Array(2).fill(0xbb),
        new Uint8Array(4).fill(0xcc),
      ]),
    ).toBe(true);
    // 1-byte `c` with 7-byte `a` (still total length 10!) MUST be rejected because `c` is bytes4!
    expect(
      evalContract(catSizeStock.bytecode, [new Uint8Array(7).fill(0xaa), new Uint8Array(2).fill(0xbb), Uint8Array.of(0xcc)]),
    ).toBe(false);
    expect(
      evalContract(catSizeIr.bytecode, [new Uint8Array(7).fill(0xaa), new Uint8Array(2).fill(0xbb), Uint8Array.of(0xcc)]),
    ).toBe(false);

    // 3. Altstack-park fast path MUST NOT corrupt or alias values already parked on altStack
    const altAliasSrc = `
      pragma cashscript ^0.14.0;
      contract AltAliasSafe() {
        function spend(int k, int p1, int p2, int p3, int p4, int p5, int p6) {
          require(p1 > 0);
          require(p2 > 0);
          require(p3 > 0);
          require(p4 > 0);
          require(p5 > 0);
          require((k * p1) / p6 > 0);
          require(p2 + p3 + p4 + p5 > 0);
        }
      }
    `;
    const altStock = compileString(altAliasSrc);
    const altIr = compileStringWithIR(altAliasSrc).artifact;
    const altArgs = [10n, 2n, 3n, 4n, 5n, 6n, 5n].map(encodeInt);
    expect(evalContract(altStock.bytecode, altArgs)).toBe(true);
    expect(evalContract(altIr.bytecode, altArgs)).toBe(true);
    const altFailArgs = [1n, 2n, 3n, 4n, 5n, 6n, 5n].map(encodeInt); // (1 * 2) / 5 = 0 -> false
    expect(evalContract(altStock.bytecode, altFailArgs)).toBe(false);
    expect(evalContract(altIr.bytecode, altFailArgs)).toBe(false);

    // 4. `toPaddedBytes(int(toPaddedBytes(int(x), 4)), 4)` canonicalizes `-0` (`0x80`) to `0x00000000`
    //    AND `int(bool)` / non-canonical `int` parameter is NOT mistakenly treated as canonical VM number!
    const negZeroSrc = `
      pragma cashscript ^0.14.0;
      contract NegZeroCanonical() {
        function spend(bytes x, bytes4 expected) {
          bytes4 padded = toPaddedBytes(int(toPaddedBytes(int(x), 4)), 4);
          require(padded == expected);
        }
      }
    `;
    const negZeroStock = compileString(negZeroSrc);
    const negZeroIr = compileStringWithIR(negZeroSrc).artifact;
    const negZero = Uint8Array.of(0x80);
    const posZero4 = new Uint8Array([0, 0, 0, 0]);
    expect(evalContract(negZeroStock.bytecode, [negZero, posZero4])).toBe(true);
    expect(evalContract(negZeroIr.bytecode, [negZero, posZero4])).toBe(true);

    // Non-canonical `int` param passed as raw `0x80` (`-0`) through `toPaddedBytes(int(toPaddedBytes(x, 4)), 4)`:
    // Stock canonicalizes it to `0x00000000`; CashIR MUST NOT collapse away the `OP_BIN2NUM`!
    const paramNegZeroSrc = `
      pragma cashscript ^0.14.0;
      contract ParamNegZero() {
        function spend(int x, bytes4 expected) {
          bytes4 padded = toPaddedBytes(int(toPaddedBytes(x, 4)), 4);
          require(padded == expected);
        }
      }
    `;
    const paramNzStock = compileString(paramNegZeroSrc);
    const paramNzIr = compileStringWithIR(paramNegZeroSrc).artifact;
    expect(evalContract(paramNzStock.bytecode, [negZero, posZero4])).toBe(true);
    expect(evalContract(paramNzIr.bytecode, [negZero, posZero4])).toBe(true);
  });

  it('eliminates uintN passthrough identity round-trips (0 OP_NUM2BIN / 0 OP_BIN2NUM) and folds >64-bit BigInt constants', () => {
    // 1. Copying a uint32 field from `src` into `dst` via struct literal / .with() eliminates the entire
    //    `0x00 OP_CAT OP_BIN2NUM OP_5 OP_NUM2BIN OP_4 OP_SPLIT 0x00 OP_EQUALVERIFY` round-trip!
    const passthroughSrc = `
      pragma cashscript ^0.14.0;
      struct PriceRecord {
        uint32 timestamp;
        bytes4 price;
      }
      contract UintPassthrough() {
        function copyTs(PriceRecord src, bytes4 newPrice, bytes8 expected) {
          PriceRecord updated = PriceRecord({ timestamp: src.timestamp, price: newPrice });
          require(updated == expected);
        }
      }
    `;
    const ptIr = compileStringWithIR(passthroughSrc).artifact;
    const ptOps = asmToScript(ptIr.bytecode);
    expect(ptOps.filter((op) => op === Op.OP_NUM2BIN)).toHaveLength(0);
    expect(ptOps.filter((op) => op === Op.OP_BIN2NUM)).toHaveLength(0);

    const newPrice = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    for (const tsBytes of [
      new Uint8Array([0x00, 0x00, 0x00, 0x00]), // 0x00000000
      new Uint8Array([0xff, 0xff, 0xff, 0x7f]), // 0x7fffffff
      new Uint8Array([0x00, 0x00, 0x00, 0x80]), // 0x80000000 (Y2038)
      new Uint8Array([0xff, 0xff, 0xff, 0xff]), // 0xffffffff (uint32 max)
    ]) {
      const srcBytes = new Uint8Array([...tsBytes, 0x11, 0x22, 0x33, 0x44]);
      const expected = new Uint8Array([...tsBytes, ...newPrice]);
      expect(evalContract(ptIr.bytecode, [srcBytes, newPrice, expected])).toBe(true);
    }

    // 2. BCH-2026 BigInt constant folding above signed 64-bit max (e.g. uint64 max = 2^64 - 1 = 18446744073709551615)
    const bigIntFoldSrc = `
      pragma cashscript ^0.14.0;
      contract BigIntFold() {
        function spend(int x) {
          int u64Max = 18446744073709551614 + 1;
          require(x == u64Max);
        }
      }
    `;
    const bigIr = compileStringWithIR(bigIntFoldSrc).artifact;
    const bigOps = asmToScript(bigIr.bytecode);
    // `18446744073709551614 + 1` MUST fold at compile time (0 OP_ADD, 0 OP_1ADD)
    expect(bigOps.filter((op) => op === Op.OP_ADD || op === Op.OP_1ADD)).toHaveLength(0);
    expect(evalContract(bigIr.bytecode, [encodeInt((1n << 64n) - 1n)])).toBe(true);
    expect(evalContract(bigIr.bytecode, [encodeInt((1n << 64n) - 2n)])).toBe(false);
  });

  it('does not fold uintN passthrough hi == 0x00 when part0 is unused and source split may trap', () => {
    const src = `
      contract UnusedLoSplitTrap() {
        function spend(bytes raw) {
          (bytes4 unused lo, byte hi) = toPaddedBytes(int(raw.split(4)[0] + 0x00), 5).split(4);
          require(hi == 0x00);
        }
      }
    `;
    const stock = compileString(src);
    const ir = compileStringWithIR(src).artifact;

    // 0-byte `raw` MUST trap on `raw.split(4)[0]` in both Stock and CashIR v2
    expect(evalContract(stock.bytecode, [new Uint8Array()])).toBe(false);
    expect(evalContract(ir.bytecode, [new Uint8Array()])).toBe(false);
    // 3-byte `raw` MUST also trap
    expect(evalContract(stock.bytecode, [Uint8Array.of(0x01, 0x02, 0x03)])).toBe(false);
    expect(evalContract(ir.bytecode, [Uint8Array.of(0x01, 0x02, 0x03)])).toBe(false);
    // 4-byte `raw` succeeds in both Stock and CashIR v2
    expect(evalContract(stock.bytecode, [Uint8Array.of(0xff, 0xff, 0xff, 0xff)])).toBe(true);
    expect(evalContract(ir.bytecode, [Uint8Array.of(0xff, 0xff, 0xff, 0xff)])).toBe(true);
  });

  it('eliminates dead uintN/intN unpacks via bounded OP_BIN2NUM totality while preserving unbounded traps', () => {
    const deadUintSrc = `
      pragma cashscript ^0.14.0;
      struct Packet {
        uint32 header;
        int32 payload;
      }
      contract DeadUintUnpack() {
        function spend(Packet p) {
          Packet { unused header, payload } = p;
          require(payload > 0);
        }
      }
    `;
    const deadIr = compileStringWithIR(deadUintSrc).artifact;
    const deadOps = asmToScript(deadIr.bytecode);
    // Only ONE OP_BIN2NUM (for `payload`) and ZERO OP_CAT (dead `header + 0x00` unpack completely eliminated!)
    expect(deadOps.filter((op) => op === Op.OP_BIN2NUM)).toHaveLength(1);
    expect(deadOps.filter((op) => op === Op.OP_CAT)).toHaveLength(0);
    expect(evalContract(deadIr.bytecode, [new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0x00, 0x00])])).toBe(true);
    expect(evalContract(deadIr.bytecode, [new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00])])).toBe(false);

    // Dead uint32 unpack from UNBOUNDED bytes must drop `00 OP_CAT OP_BIN2NUM` while preserving `OP_SPLIT` length trap
    const unboundedSrc = `
      pragma cashscript ^0.14.0;
      contract UnboundedDeadUint() {
        function spend(bytes raw, int x) {
          int unused u = int(raw.split(4)[0] + 0x00);
          require(x > 0);
        }
      }
    `;
    const unbIr = compileStringWithIR(unboundedSrc).artifact;
    const unbOps = asmToScript(unbIr.bytecode);
    expect(unbOps.filter((op) => op === Op.OP_BIN2NUM)).toHaveLength(0);
    expect(unbOps.filter((op) => op === Op.OP_CAT)).toHaveLength(0);
    // Must still trap when `raw` has < 4 bytes!
    expect(evalContract(unbIr.bytecode, [new Uint8Array([1, 2, 3]), encodeInt(1n)])).toBe(false);
    expect(evalContract(unbIr.bytecode, [new Uint8Array([1, 2, 3, 4]), encodeInt(1n)])).toBe(true);
  });

  it('collapses uintN equality/constant comparisons and signed non-zero constant comparisons while guarding -0', () => {
    const uintCmpSrc = `
      pragma cashscript ^0.14.0;
      struct Rec {
        uint32 a;
        uint32 b;
        uint8 tag;
        int8 kind;
        int16 zeroCheck;
      }
      contract WidthComparisons() {
        function verify(Rec r) {
          require(r.a == r.b);
          require(r.a == 42);
          require(r.tag >= 0);
          require(r.kind == 5);
          require(r.zeroCheck == 0);
        }
      }
    `;
    const cmpStock = compileString(uintCmpSrc);
    const cmpIr = compileStringWithIR(uintCmpSrc).artifact;
    const cmpOps = asmToScript(cmpIr.bytecode);
    // Only `r.zeroCheck == 0` keeps OP_BIN2NUM (because signed -0 0x0080 == 0!); all uintN & non-zero int8 collapse to OP_EQUAL
    expect(cmpOps.filter((op) => op === Op.OP_BIN2NUM)).toHaveLength(1);
    expect(cmpOps.filter((op) => op === Op.OP_CAT)).toHaveLength(0);

    // Valid input with signed -0 (0x0080) in `zeroCheck` MUST succeed in both Stock and CashIR v2
    const okNegZero = new Uint8Array([42, 0, 0, 0, 42, 0, 0, 0, 0xff, 5, 0x00, 0x80]);
    expect(evalContract(cmpStock.bytecode, [okNegZero])).toBe(true);
    expect(evalContract(cmpIr.bytecode, [okNegZero])).toBe(true);

    // Mismatched `a != b` fails
    const badEq = new Uint8Array([42, 0, 0, 0, 43, 0, 0, 0, 0xff, 5, 0x00, 0x00]);
    expect(evalContract(cmpStock.bytecode, [badEq])).toBe(false);
    expect(evalContract(cmpIr.bytecode, [badEq])).toBe(false);
  });

  it('elides dominated non-zero intN round-trips, fuses zero-padded OP_CAT chains, and preserves -0 canonicalization', () => {
    const rtSrc = `
      pragma cashscript ^0.14.0;
      struct State {
        int16 rate;
        int16 maybeZero;
        int64 z1;
        int64 z2;
        int64 z3;
      }
      contract DominatedRoundTrip() {
        function update(bytes2 rate, bytes2 maybeZero, bytes28 expected) {
          require(int(rate) >= 100);
          require(int(maybeZero) >= 0);
          State next = State({
            rate: int(rate),
            maybeZero: int(maybeZero),
            z1: 0,
            z2: 0,
            z3: 0,
          });
          require(next == expected);
        }
      }
    `;
    const rtStock = compileString(rtSrc);
    const rtIr = compileStringWithIR(rtSrc).artifact;
    const rtOps = asmToScript(rtIr.bytecode);
    // `rate` round-trip elided (dominated by `>= 100`), `maybeZero` KEPT (`>= 0` allows -0!), and `z1+z2+z3` fused into 1 OP_NUM2BIN(0, 24)
    expect(rtOps.filter((op) => op === Op.OP_NUM2BIN)).toHaveLength(2);

    // `-0` (`0x0080`) in `maybeZero` MUST still canonicalize to `0x0000` in both Stock and CashIR v2
    const rateBytes = new Uint8Array([0x64, 0x00]); // 100
    const negZero2 = new Uint8Array([0x00, 0x80]); // -0
    const expected = new Uint8Array(28);
    expected.set(rateBytes, 0);
    // bytes 2..27 are all 0x00 (canonicalized +0 plus 24 zero bytes)
    expect(evalContract(rtStock.bytecode, [rateBytes, negZero2, expected])).toBe(true);
    expect(evalContract(rtIr.bytecode, [rateBytes, negZero2, expected])).toBe(true);
  });

  it('applies algebraic, zero-padded OP_CAT, boolean factoring, OP_WITHIN, finite-prefix split fusion, and frontier LICM passes soundly', () => {
    // 1. Algebraic identities (0 - x, x * -1, rational GCD reduction on bounded ints, zero-padded OP_CAT fusion)
    const algSrc = `
      pragma cashscript ^0.14.0;
      function feeQuarter(int amount) returns (int) {
        return (amount * 2500) / 10000;
      }
      contract AlgZeroCat() {
        function spend(bytes8 rawAmt, int x, bytes4 tag, bytes29 expected) {
          int amt = int(rawAmt);
          int q = feeQuarter(amt);
          require(q == amt / 4);
          require(0 - x == x * (-1));
          bytes zero16 = toPaddedBytes(0, 8) + toPaddedBytes(0, 8);
          bytes zero25 = zero16 + toPaddedBytes(0, 8) + 0x00;
          require(tag + zero25 == expected);
        }
      }
    `;
    const algIr = compileStringWithIR(algSrc).artifact;
    const algOps = asmToScript(algIr.bytecode);
    // `(amount * 2500) / 10000` reduces to `amount / 4` (no OP_MUL!)
    expect(algOps.filter((op) => op === Op.OP_MUL)).toHaveLength(0);
    // Consecutive zero-padded OP_NUM2BIN + 0x00 fuse into a single OP_NUM2BIN(0, 25)
    expect(algOps.filter((op) => op === Op.OP_NUM2BIN)).toHaveLength(1);
    const amtBytes = new Uint8Array([0xfc, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const negAmtBytes = new Uint8Array([0x09, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80]); // -9
    const tag = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
    const expected29 = new Uint8Array(29);
    expected29.set(tag, 0);
    expect(evalContract(algIr.bytecode, [negAmtBytes, encodeInt(7n), tag, expected29])).toBe(true);
    expect(evalContract(algIr.bytecode, [amtBytes, encodeInt(-123n), tag, expected29])).toBe(true);

    // 2. OP_WITHIN synthesis + boolean factoring + x == 0 -> OP_NOT on valid VM numbers
    const boolSrc = `
      pragma cashscript ^0.14.0;
      contract WithinAndFactor() {
        function spend(bytes4 aBytes, bytes4 bBytes, bytes4 cBytes, bytes4 dBytes) {
          int a = int(aBytes);
          int b = int(bBytes);
          int c = int(cBytes);
          int d = int(dBytes);
          require(a >= 10 && a < 100);
          bool same = a == b;
          bool r1 = same && c > d;
          bool r2 = same && c == d && a == 0;
          require(a < b || r1 || r2);
        }
      }
    `;
    const boolStock = compileString(boolSrc);
    const boolIr = compileStringWithIR(boolSrc).artifact;
    const boolOps = asmToScript(boolIr.bytecode);
    expect(boolOps.filter((op) => op === Op.OP_WITHIN)).toHaveLength(1);
    // Factored boolean chain eliminates one OP_BOOLAND compared to unfactored form
    expect(boolOps.filter((op) => op === Op.OP_BOOLAND).length).toBeLessThanOrEqual(2);
    const i4 = (n: number): Uint8Array => {
      const b = new Uint8Array(4);
      const enc = encodeInt(BigInt(n));
      b.set(enc);
      return b;
    };
    expect(evalContract(boolIr.bytecode, [i4(20), i4(20), i4(5), i4(3)])).toBe(true);
    expect(evalContract(boolStock.bytecode, [i4(20), i4(20), i4(5), i4(3)])).toBe(true);
    expect(evalContract(boolIr.bytecode, [i4(20), i4(20), i4(3), i4(5)])).toBe(false);
    expect(evalContract(boolStock.bytecode, [i4(20), i4(20), i4(3), i4(5)])).toBe(false);
    expect(evalContract(boolIr.bytecode, [i4(5), i4(20), i4(5), i4(3)])).toBe(false);

    // 3. Finite-prefix split-chain fusion: nested fixed prefix slices fuse without losing outer length check
    const nestedSrc = `
      pragma cashscript ^0.14.0;
      struct InnerHeader {
        byte tag;
        bytes4 a;
        bytes4 b;
        byte flag;
      }
      struct Envelope {
        InnerHeader header;
        bytes tail;
      }
      contract FinitePrefixFusion() {
        function spend(bytes raw, bytes4 expectedB) {
          Envelope env = Envelope.unsafe(raw);
          require(env.header.tag == 0x01);
          require(env.header.flag == 0x00);
          require(env.header.b == expectedB);
        }
      }
    `;
    const nestedStock = compileString(nestedSrc);
    const nestedIr = compileStringWithIR(nestedSrc).artifact;
    expect(asmToBytecode(nestedIr.bytecode).length).toBeLessThan(asmToBytecode(nestedStock.bytecode).length);
    const validRaw = new Uint8Array([0x01, 0, 0, 0, 0, 0x11, 0x22, 0x33, 0x44, 0x00, 0xff]);
    const expB = new Uint8Array([0x11, 0x22, 0x33, 0x44]);
    expect(evalContract(nestedIr.bytecode, [validRaw, expB])).toBe(true);
    // Too short (< 10 bytes) MUST still trap identically to stock
    expect(evalContract(nestedStock.bytecode, [validRaw.slice(0, 9), expB])).toBe(false);
    expect(evalContract(nestedIr.bytecode, [validRaw.slice(0, 9), expB])).toBe(false);

    // 4. Frontier-exact LICM: intermediate split parts consumed only by hoisted loop invariants are NOT hoisted
    const licmSrc = `
      pragma cashscript ^0.14.0;
      contract FrontierLicm() {
        function spend(bytes12 packed, int n) {
          (bytes4 aBytes, bytes8 rest) = packed.split(4);
          (bytes4 bBytes, bytes4 cBytes) = rest.split(4);
          int a = int(aBytes);
          int b = int(bBytes);
          int c = int(cBytes);
          int acc = 0;
          int i = n;
          do {
            acc = acc + a + b + c;
            i = i - 1;
          } while (i > 0);
          require(acc == (a + b + c) * n);
        }
      }
    `;
    const licmRes = compileStringWithIR(licmSrc);
    const loopStmt = licmRes.ir.functions[0].body.statements.find((s) => s.kind === 'Loop');
    expect(loopStmt?.kind).toBe('Loop');
    if (loopStmt?.kind === 'Loop') {
      // Only frontier numeric values (not intermediate SplitParts) should be hoisted
      for (const hId of loopStmt.hoisted) {
        const hNode = licmRes.ir.functions[0].values.get(hId);
        expect(hNode?.kind).not.toBe('SplitPart');
      }
    }
    const packed12 = new Uint8Array([0x02, 0, 0, 0, 0x03, 0, 0, 0, 0x05, 0, 0, 0]);
    expect(evalContract(licmRes.artifact.bytecode, [packed12, encodeInt(3n)])).toBe(true);
  });

  it('does not treat unchecked unsafe_bytesN(unboundedRaw) casts as bounded integer width and preserves 10 KB OP_MUL overflow traps', () => {
    const src = `
      pragma cashscript ^0.14.0;
      contract UncheckedBytesCast() {
        function spend(bytes raw) {
          bytes4 b = unsafe_bytes4(raw);
          int x = int(b);
          require((x * 2) / 2 == x);
        }
      }
    `;
    const stock = compileString(src);
    const ir = compileStringWithIR(src).artifact;

    // OP_MUL must NOT be eliminated because `unsafe_bytes4(raw)` emits zero opcodes and does not bound `raw`'s runtime length.
    expect(asmToScript(ir.bytecode).filter((op) => op === Op.OP_MUL).length).toBeGreaterThanOrEqual(1);

    // 10,000-byte maximum positive VM integer (`0xff...ff7f`): `x * 2` overflows the 10,000-byte VM limit and MUST trap.
    const max10KbInt = new Uint8Array(10_000).fill(0xff);
    max10KbInt[9_999] = 0x7f;
    expect(evalContract(stock.bytecode, [max10KbInt])).toBe(false);
    expect(evalContract(ir.bytecode, [max10KbInt])).toBe(false);

    // Valid small input still passes identically on both compilers.
    const small4 = new Uint8Array([0x2a, 0x00, 0x00, 0x00]);
    expect(evalContract(stock.bytecode, [small4])).toBe(true);
    expect(evalContract(ir.bytecode, [small4])).toBe(true);
  });
});

interface DifferentialTxSpec {
  inputValue?: bigint;
  inputToken?: LibauthOutput['token'];
  extraInputs?: Array<{ valueSatoshis: bigint; lockingBytecode?: Uint8Array; token?: LibauthOutput['token'] }>;
  outputs?: Array<{ valueSatoshis: bigint; lockingBytecode?: Uint8Array | 'self'; token?: LibauthOutput['token'] }>;
  locktime?: number;
}

interface DifferentialVector {
  label: string;
  fnIndex?: number;
  args: Uint8Array[];
  ctorArgs?: Uint8Array[];
  tx?: DifferentialTxSpec;
  expectedPass: boolean;
  checkNonIncreasingOpCost?: boolean;
}

function evalContractDetailed(
  bytecodeAsm: string,
  args: Uint8Array[],
  ctorArgs: Uint8Array[] = [],
  fnIndex?: number,
  txSpec?: DifferentialTxSpec,
): { ok: boolean; opCost: number; error?: string } {
  const redeemScript = scriptToBytecode([...[...ctorArgs].reverse(), ...asmToScript(bytecodeAsm)]);
  const lockingBytecode = scriptToBytecode([Op.OP_HASH256, sha256.hash(sha256.hash(redeemScript)), Op.OP_EQUAL]);
  const unlockPushes: Uint8Array[] = [...[...args].reverse()];
  if (fnIndex !== undefined) {
    unlockPushes.push(encodeInt(BigInt(fnIndex)));
  }
  unlockPushes.push(redeemScript);
  const unlockingBytecode = scriptToBytecode(unlockPushes);

  const sourceOutputs: LibauthOutput[] = [
    {
      lockingBytecode,
      valueSatoshis: txSpec?.inputValue ?? 100_000n,
      ...(txSpec?.inputToken ? { token: txSpec.inputToken } : {}),
    },
    ...(txSpec?.extraInputs ?? []).map((inp) => ({
      lockingBytecode: inp.lockingBytecode ?? lockingBytecode,
      valueSatoshis: inp.valueSatoshis,
      ...(inp.token ? { token: inp.token } : {}),
    })),
  ];

  const outputs: LibauthOutput[] = txSpec?.outputs
    ? txSpec.outputs.map((out) => ({
        lockingBytecode:
          out.lockingBytecode === 'self' || out.lockingBytecode === undefined ? lockingBytecode : out.lockingBytecode,
        valueSatoshis: out.valueSatoshis,
        ...(out.token ? { token: out.token } : {}),
      }))
    : [{ lockingBytecode, valueSatoshis: 99_000n }];

  const transaction: Transaction = {
    version: 2,
    locktime: txSpec?.locktime ?? 0,
    inputs: sourceOutputs.map((_, idx) => ({
      outpointIndex: idx,
      outpointTransactionHash: new Uint8Array(32).fill(0x22 + idx),
      sequenceNumber: 0xffffffff,
      unlockingBytecode: idx === 0 ? unlockingBytecode : new Uint8Array(),
    })),
    outputs,
  };

  const state = vm.evaluate({ inputIndex: 0, sourceOutputs, transaction });
  const success = vm.stateSuccess(state);
  return {
    ok: success === true,
    opCost: state.metrics.operationCost,
    ...(typeof success === 'string' ? { error: success } : {}),
  };
}

function fixedLeInt(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  const enc = encodeInt(value);
  if (enc.length > width) {
    throw new Error(`Value ${value} does not fit in ${width} bytes`);
  }
  out.set(enc, 0);
  if (value < 0n && enc.length < width) {
    out[enc.length - 1] &= 0x7f;
    out[width - 1] |= 0x80;
  }
  return out;
}

function fixedUintLe(value: bigint, width: number): Uint8Array {
  const out = new Uint8Array(width);
  let v = value;
  for (let i = 0; i < width; i += 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

describe('Stock vs CashIR v2 differential BCH-2026 VM behavior', () => {
  const catA = new Uint8Array(32).fill(0xaa);
  const catB = new Uint8Array(32).fill(0xbb);
  const otherLock = Uint8Array.of(0x76, 0xa9, 0x14, ...new Uint8Array(20).fill(0x33), 0x88, 0xac);

  const cases: Array<{ name: string; source: string; vectors: DifferentialVector[] }> = [
    {
      name: 'multi-function contract with constructor params and dead-param pruning',
      source: `
        pragma cashscript ^0.14.0;
        contract MultiArmDiff(int floorVal, int ceilVal, bytes4 magic) {
          function checkRange(int x) {
            require(x >= floorVal);
            require(x <= ceilVal);
          }
          function checkMagic(bytes4 tag, int delta) {
            require(tag == magic);
            require(floorVal + delta <= ceilVal);
          }
          function checkPair(int a, int b) {
            require(a + b == floorVal + ceilVal);
            require(a != b);
          }
        }
      `,
      vectors: [
        {
          label: 'arm 0 in range',
          fnIndex: 0,
          args: [encodeInt(50n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: true,
        },
        {
          label: 'arm 0 below floor fails',
          fnIndex: 0,
          args: [encodeInt(9n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: false,
        },
        {
          label: 'arm 0 above ceil fails',
          fnIndex: 0,
          args: [encodeInt(101n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: false,
        },
        {
          label: 'arm 1 matching magic passes',
          fnIndex: 1,
          args: [Uint8Array.of(1, 2, 3, 4), encodeInt(40n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: true,
        },
        {
          label: 'arm 1 wrong magic fails',
          fnIndex: 1,
          args: [Uint8Array.of(1, 2, 3, 5), encodeInt(40n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: false,
        },
        {
          label: 'arm 1 wrong-length bytes4 fails',
          fnIndex: 1,
          args: [Uint8Array.of(1, 2, 3), encodeInt(40n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: false,
        },
        {
          label: 'arm 2 valid pair passes',
          fnIndex: 2,
          args: [encodeInt(30n), encodeInt(80n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: true,
        },
        {
          label: 'arm 2 equal pair fails',
          fnIndex: 2,
          args: [encodeInt(55n), encodeInt(55n)],
          ctorArgs: [encodeInt(10n), encodeInt(100n), Uint8Array.of(1, 2, 3, 4)],
          expectedPass: false,
        },
      ],
    },
    {
      name: 'loops (for, while, do..while) with LICM and accumulators',
      source: `
        pragma cashscript ^0.14.0;
        contract LoopsDiff(int weight, int bias) {
          function run(int n, int expected) {
            int acc = 0;
            for (int i = 0; i < n; i = i + 1) {
              int step = weight * 2 + bias;
              acc = acc + step + i;
            }
            int j = 0;
            while (j < n) {
              acc = acc + j * weight;
              j = j + 1;
            }
            int k = 0;
            do {
              acc = acc + 1;
              k = k + 1;
            } while (k < n);
            require(acc == expected);
          }
        }
      `,
      vectors: [
        {
          label: 'n=0 (0 for/while iterations, 1 do..while)',
          args: [encodeInt(0n), encodeInt(1n)],
          ctorArgs: [encodeInt(3n), encodeInt(5n)],
          expectedPass: true,
          checkNonIncreasingOpCost: true,
        },
        {
          label: 'n=4 passes with non-increasing opCost',
          args: [encodeInt(4n), encodeInt(72n)],
          ctorArgs: [encodeInt(3n), encodeInt(5n)],
          expectedPass: true,
          checkNonIncreasingOpCost: true,
        },
        {
          label: 'n=7 passes with non-increasing opCost',
          args: [encodeInt(7n), encodeInt(168n)],
          ctorArgs: [encodeInt(3n), encodeInt(5n)],
          expectedPass: true,
          checkNonIncreasingOpCost: true,
        },
        {
          label: 'n=4 wrong expected fails',
          args: [encodeInt(4n), encodeInt(71n)],
          ctorArgs: [encodeInt(3n), encodeInt(5n)],
          expectedPass: false,
        },
      ],
    },
    {
      name: 'branches and nested SSA phi-node reassignments',
      source: `
        pragma cashscript ^0.14.0;
        contract BranchPhiDiff(int base) {
          function evalBranch(int mode, int x, bool boost, int expected) {
            int out = base;
            int mult = 1;
            if (mode == 0) {
              out = out + x;
              if (boost) {
                mult = 3;
              }
            } else if (mode == 1) {
              out = out - x;
              mult = 2;
            } else {
              out = x * 2;
              if (!boost) {
                out = out + 1;
              }
            }
            require(out * mult == expected);
          }
        }
      `,
      vectors: [
        {
          label: 'mode=0 boost=true',
          args: [encodeInt(0n), encodeInt(5n), encodeBool(true), encodeInt(45n)],
          ctorArgs: [encodeInt(10n)],
          expectedPass: true,
        },
        {
          label: 'mode=0 boost=false',
          args: [encodeInt(0n), encodeInt(5n), encodeBool(false), encodeInt(15n)],
          ctorArgs: [encodeInt(10n)],
          expectedPass: true,
        },
        {
          label: 'mode=1',
          args: [encodeInt(1n), encodeInt(4n), encodeBool(false), encodeInt(12n)],
          ctorArgs: [encodeInt(10n)],
          expectedPass: true,
        },
        {
          label: 'mode=2 boost=false',
          args: [encodeInt(2n), encodeInt(7n), encodeBool(false), encodeInt(15n)],
          ctorArgs: [encodeInt(10n)],
          expectedPass: true,
        },
        {
          label: 'mode=2 boost=true wrong expected fails',
          args: [encodeInt(2n), encodeInt(7n), encodeBool(true), encodeInt(15n)],
          ctorArgs: [encodeInt(10n)],
          expectedPass: false,
        },
      ],
    },
    {
      name: 'structs (check, unsafe, destructuring, .with(), dynamic tail)',
      source: `
        pragma cashscript ^0.14.0;
        struct Header {
          byte version;
          bytes4 nonce;
          bytes4 amount;
        }
        struct Envelope {
          Header hdr;
          bytes payload;
        }
        contract StructDiff() {
          function update(bytes raw, int delta, bytes expectedHdr, int minPayloadLen) {
            Envelope env = Envelope.check(raw);
            require(env.hdr.version == 0x01);
            require(env.payload.length >= minPayloadLen);
            Header { version, nonce, amount } = env.hdr;
            int nextAmt = int(amount) + delta;
            Header updated = env.hdr.with({ amount: toPaddedBytes(nextAmt, 4) });
            require(updated == version + nonce + toPaddedBytes(nextAmt, 4));
            require(updated == expectedHdr);
          }
        }
      `,
      vectors: (() => {
        const hdr = new Uint8Array([0x01, 0xaa, 0xbb, 0xcc, 0xdd, 0x10, 0x00, 0x00, 0x00]);
        const raw = new Uint8Array([...hdr, 0xde, 0xad, 0xbe, 0xef]);
        const expected = new Uint8Array([0x01, 0xaa, 0xbb, 0xcc, 0xdd, 0x15, 0x00, 0x00, 0x00]);
        return [
          {
            label: 'valid envelope update passes',
            args: [raw, encodeInt(5n), expected, encodeInt(4n)],
            expectedPass: true,
          },
          {
            label: 'empty payload with minPayloadLen=0 passes',
            args: [hdr, encodeInt(5n), expected, encodeInt(0n)],
            expectedPass: true,
          },
          {
            label: 'too-short raw (< 9 bytes) rejected by Struct.check',
            args: [hdr.slice(0, 8), encodeInt(5n), expected, encodeInt(0n)],
            expectedPass: false,
          },
          {
            label: 'wrong version rejected',
            args: [new Uint8Array([0x02, ...raw.slice(1)]), encodeInt(5n), expected, encodeInt(4n)],
            expectedPass: false,
          },
          {
            label: 'mismatched expectedHdr rejected',
            args: [raw, encodeInt(6n), expected, encodeInt(4n)],
            expectedPass: false,
          },
        ];
      })(),
    },
    {
      name: 'intN / uintN bit-width struct fields, passthrough, and -0 edge cases',
      source: `
        pragma cashscript ^0.14.0;
        struct Metrics {
          uint8 flags;
          int16 temp;
          uint32 ts;
          int64 balance;
        }
        contract WidthDiff() {
          function process(Metrics m, int delta, bytes15 expected) {
            require(m.flags == 255);
            require(m.temp >= 0);
            require(m.ts >= 2147483648);
            Metrics next = m.with({ balance: m.balance + delta });
            require(next == expected);
          }
        }
      `,
      vectors: (() => {
        const makeMetrics = (flags: bigint, temp: Uint8Array, ts: bigint, bal: bigint): Uint8Array =>
          new Uint8Array([...fixedUintLe(flags, 1), ...temp, ...fixedUintLe(ts, 4), ...fixedLeInt(bal, 8)]);
        const posTemp = fixedLeInt(12n, 2);
        const negZeroTemp = Uint8Array.of(0x00, 0x80);
        const y2038 = 0x80000000n;
        const u32Max = 0xffffffffn;
        return [
          {
            label: 'valid uint32 Y2038 and positive int64 update',
            args: [
              makeMetrics(255n, posTemp, y2038, 1_000_000n),
              encodeInt(-250_000n),
              makeMetrics(255n, posTemp, y2038, 750_000n),
            ],
            expectedPass: true,
          },
          {
            label: 'signed -0 in int16 satisfies >= 0 and preserves raw bytes on unchanged field',
            args: [
              makeMetrics(255n, negZeroTemp, u32Max, 500n),
              encodeInt(500n),
              makeMetrics(255n, negZeroTemp, u32Max, 1000n),
            ],
            expectedPass: true,
          },
          {
            label: 'uint32 below threshold fails',
            args: [
              makeMetrics(255n, posTemp, 0x7fffffffn, 100n),
              encodeInt(1n),
              makeMetrics(255n, posTemp, 0x7fffffffn, 101n),
            ],
            expectedPass: false,
          },
          {
            label: 'negative int16 fails temp >= 0',
            args: [
              makeMetrics(255n, fixedLeInt(-1n, 2), u32Max, 100n),
              encodeInt(1n),
              makeMetrics(255n, fixedLeInt(-1n, 2), u32Max, 101n),
            ],
            expectedPass: false,
          },
        ];
      })(),
    },
    {
      name: 'OP_SPLIT / OP_CAT / slice / reverse / zero-padding',
      source: `
        pragma cashscript ^0.14.0;
        contract BytesOpsDiff() {
          function transform(bytes raw, bytes expected) {
            bytes4 head = raw.slice(0, 4);
            bytes4 mid = raw.slice(4, 8);
            bytes tail = raw.split(8)[1];
            bytes built = head.reverse() + mid + toPaddedBytes(0, 4) + tail;
            require(built == expected);
          }
        }
      `,
      vectors: [
        {
          label: 'valid 10-byte transform passes',
          args: [
            new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
            new Uint8Array([4, 3, 2, 1, 5, 6, 7, 8, 0, 0, 0, 0, 9, 10]),
          ],
          expectedPass: true,
        },
        {
          label: 'valid 8-byte (empty tail) transform passes',
          args: [new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), new Uint8Array([4, 3, 2, 1, 5, 6, 7, 8, 0, 0, 0, 0])],
          expectedPass: true,
        },
        {
          label: 'too-short 7-byte input traps identically',
          args: [new Uint8Array([1, 2, 3, 4, 5, 6, 7]), new Uint8Array(12)],
          expectedPass: false,
        },
        {
          label: 'mismatched expected fails',
          args: [new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0])],
          expectedPass: false,
        },
      ],
    },
    {
      name: 'nested global helpers (OP_DEFINE/OP_INVOKE, multi-return, void, shared constants)',
      source: `
        pragma cashscript ^0.14.0;
        int constant SCALE = 1000;
        function feeOf(int amount, int bps) returns (int) {
          return (amount * bps) / SCALE;
        }
        function splitPayout(int amount, int bps) returns (int, int) {
          int fee = feeOf(amount, bps);
          return amount - fee, fee;
        }
        function assertPositive(int v) {
          require(v > 0);
        }
        contract NestedGlobalsDiff(int bps) {
          function armA(int amt, int expectedNet, int expectedFee) {
            assertPositive(amt);
            (int net, int fee) = splitPayout(amt, bps);
            assertPositive(net);
            require(net == expectedNet && fee == expectedFee);
          }
          function armB(int amt, int minFee) {
            assertPositive(amt);
            (int unused net, int fee) = splitPayout(amt, bps);
            require(fee >= minFee);
          }
        }
      `,
      vectors: [
        {
          label: 'armA exact payout passes',
          fnIndex: 0,
          args: [encodeInt(10_000n), encodeInt(9_750n), encodeInt(250n)],
          ctorArgs: [encodeInt(25n)],
          expectedPass: true,
          checkNonIncreasingOpCost: true,
        },
        {
          label: 'armA zero amount fails assertPositive',
          fnIndex: 0,
          args: [encodeInt(0n), encodeInt(0n), encodeInt(0n)],
          ctorArgs: [encodeInt(25n)],
          expectedPass: false,
        },
        {
          label: 'armB fee threshold passes',
          fnIndex: 1,
          args: [encodeInt(4_000n), encodeInt(100n)],
          ctorArgs: [encodeInt(25n)],
          expectedPass: true,
          checkNonIncreasingOpCost: true,
        },
        {
          label: 'armB fee below min fails',
          fnIndex: 1,
          args: [encodeInt(3_000n), encodeInt(100n)],
          ctorArgs: [encodeInt(25n)],
          expectedPass: false,
        },
      ],
    },
    {
      name: 'introspection and CashTokens covenant checks',
      source: `
        pragma cashscript ^0.14.0;
        contract CovenantDiff(bytes32 expectedCat, int minFee) {
          function roll(int payout) {
            require(this.activeInputIndex == 0);
            require(tx.inputs[0].tokenCategory == expectedCat);
            require(tx.outputs[0].tokenCategory == expectedCat);
            require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
            require(tx.outputs[0].nftCommitment == tx.inputs[0].nftCommitment);
            require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount - payout);
            require(tx.outputs[1].value >= minFee);
          }
        }
      `,
      vectors: [
        {
          label: 'valid covenant continuation passes',
          args: [encodeInt(400n)],
          ctorArgs: [catA],
          tx: {
            inputValue: 50_000n,
            inputToken: { category: catA, amount: 1_000n },
            outputs: [
              { valueSatoshis: 45_000n, lockingBytecode: 'self', token: { category: catA, amount: 600n } },
              { valueSatoshis: 2_000n, lockingBytecode: otherLock },
            ],
          },
          expectedPass: true,
        },
        {
          label: 'wrong token category rejected',
          args: [encodeInt(400n)],
          ctorArgs: [catA],
          tx: {
            inputValue: 50_000n,
            inputToken: { category: catB, amount: 1_000n },
            outputs: [
              { valueSatoshis: 45_000n, lockingBytecode: 'self', token: { category: catB, amount: 600n } },
              { valueSatoshis: 2_000n, lockingBytecode: otherLock },
            ],
          },
          expectedPass: false,
        },
        {
          label: 'missing second output traps identically',
          args: [encodeInt(400n)],
          ctorArgs: [catA],
          tx: {
            inputValue: 50_000n,
            inputToken: { category: catA, amount: 1_000n },
            outputs: [{ valueSatoshis: 45_000n, lockingBytecode: 'self', token: { category: catA, amount: 600n } }],
          },
          expectedPass: false,
        },
        {
          label: 'wrong output lockingBytecode rejected',
          args: [encodeInt(400n)],
          ctorArgs: [catA],
          tx: {
            inputValue: 50_000n,
            inputToken: { category: catA, amount: 1_000n },
            outputs: [
              { valueSatoshis: 45_000n, lockingBytecode: otherLock, token: { category: catA, amount: 600n } },
              { valueSatoshis: 2_000n, lockingBytecode: otherLock },
            ],
          },
          expectedPass: false,
        },
      ].map((v) => ({ ...v, ctorArgs: [catA, encodeInt(1_000n)] })),
    },
    {
      name: 'pro-rata and bounded arithmetic with non-increasing opCost',
      source: `
        pragma cashscript ^0.14.0;
        contract ProRataMathDiff(int feeBps) {
          function settle(bytes8 rawPrincipal, int rate, int denom, int expectedNet) {
            int principal = int(rawPrincipal);
            require(denom > 0);
            int gross = (principal * rate) / denom;
            int fee = (gross * feeBps) / 10000;
            int net = gross - fee;
            require(net == expectedNet);
          }
        }
      `,
      vectors: [
        {
          label: 'standard pro-rata settlement passes with <= opCost',
          args: [fixedLeInt(100_000n, 8), encodeInt(105n), encodeInt(100n), encodeInt(103_950n)],
          ctorArgs: [encodeInt(100n)],
          expectedPass: true,
          checkNonIncreasingOpCost: true,
        },
        {
          label: 'large 64-bit principal settlement passes with <= opCost',
          args: [fixedLeInt(1_000_000_000_000n, 8), encodeInt(3n), encodeInt(2n), encodeInt(1_492_500_000_000n)],
          ctorArgs: [encodeInt(50n)],
          expectedPass: true,
          checkNonIncreasingOpCost: true,
        },
        {
          label: 'zero denominator fails cleanly',
          args: [fixedLeInt(100_000n, 8), encodeInt(105n), encodeInt(0n), encodeInt(0n)],
          ctorArgs: [encodeInt(100n)],
          expectedPass: false,
        },
        {
          label: 'mismatched expectedNet fails',
          args: [fixedLeInt(100_000n, 8), encodeInt(105n), encodeInt(100n), encodeInt(103_951n)],
          ctorArgs: [encodeInt(100n)],
          expectedPass: false,
        },
      ],
    },
    {
      name: 'math, division/modulo traps, >64-bit bigints, console.log, and custom error requires',
      source: `
        pragma cashscript ^0.14.0;
        contract MathAndLogsDiff() {
          function compute(int a, int b, int expectedQ, int expectedR) {
            console.log("inputs:", a, b);
            require(b != 0, "zero divisor");
            int q = a / b;
            int r = a % b;
            int big = (a * 1000000000000) / 1000000000000;
            console.log("result:", q, r, big);
            require(q == expectedQ, "quotient mismatch");
            require(r == expectedR, "remainder mismatch");
            require(big == a, "bigint mismatch");
          }
        }
      `,
      vectors: [
        {
          label: 'positive division and modulo passes',
          args: [encodeInt(123_456n), encodeInt(97n), encodeInt(1272n), encodeInt(72n)],
          expectedPass: true,
        },
        {
          label: 'negative dividend follows CashVM truncation-toward-zero semantics',
          args: [encodeInt(-17n), encodeInt(5n), encodeInt(-3n), encodeInt(-2n)],
          expectedPass: true,
        },
        {
          label: '>64-bit bigint arithmetic passes identically',
          args: [
            encodeInt((1n << 80n) + 7n),
            encodeInt(10n),
            encodeInt(((1n << 80n) + 7n) / 10n),
            encodeInt(((1n << 80n) + 7n) % 10n),
          ],
          expectedPass: true,
        },
        {
          label: 'zero divisor fails cleanly',
          args: [encodeInt(10n), encodeInt(0n), encodeInt(0n), encodeInt(0n)],
          expectedPass: false,
        },
        {
          label: 'quotient mismatch fails',
          args: [encodeInt(17n), encodeInt(5n), encodeInt(4n), encodeInt(2n)],
          expectedPass: false,
        },
        {
          label: '10KB VM integer overflow traps identically on both compilers',
          args: [
            (() => {
              const huge = new Uint8Array(9_999).fill(0xff);
              huge[9_998] = 0x7f;
              return huge;
            })(),
            encodeInt(1n),
            encodeInt(0n),
            encodeInt(0n),
          ],
          expectedPass: false,
        },
      ],
    },
  ];

  it('matches Stock cashc on every passing and failing BCH-2026 VM vector with <= byte size and non-increasing loop/math opCost', () => {
    let totalStockBytes = 0;
    let totalIrBytes = 0;
    let totalVectors = 0;

    for (const c of cases) {
      const stock = compileString(c.source);
      const ir = compileStringWithIR(c.source).artifact;

      const stockBytes = asmToBytecode(stock.bytecode).length;
      const irBytes = asmToBytecode(ir.bytecode).length;
      totalStockBytes += stockBytes;
      totalIrBytes += irBytes;

      expect(irBytes, `${c.name}: CashIR byte size (${irBytes}) should be <= Stock (${stockBytes})`).toBeLessThanOrEqual(
        stockBytes,
      );

      for (const v of c.vectors) {
        totalVectors += 1;
        const stockRes = evalContractDetailed(stock.bytecode, v.args, v.ctorArgs, v.fnIndex, v.tx);
        const irRes = evalContractDetailed(ir.bytecode, v.args, v.ctorArgs, v.fnIndex, v.tx);

        expect(stockRes.ok, `[Stock] ${c.name} :: ${v.label} (error=${stockRes.error ?? 'none'})`).toBe(v.expectedPass);
        expect(irRes.ok, `[CashIR] ${c.name} :: ${v.label} (error=${irRes.error ?? 'none'})`).toBe(stockRes.ok);

        if (v.checkNonIncreasingOpCost && v.expectedPass) {
          expect(
            irRes.opCost,
            `${c.name} :: ${v.label}: CashIR opCost (${irRes.opCost}) should be <= Stock (${stockRes.opCost})`,
          ).toBeLessThanOrEqual(stockRes.opCost);
        }
      }
    }

    expect(totalVectors).toBeGreaterThanOrEqual(40);
    expect(totalIrBytes).toBeLessThan(totalStockBytes);
  });
});
