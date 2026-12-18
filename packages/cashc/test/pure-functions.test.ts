import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AuthenticationProgramStateBch2026,
  bigIntToVmNumber,
  binToHex,
  createVirtualMachineBch2026,
  encodeDataPush,
  flattenBinArray,
  hexToBin,
  ripemd160,
  secp256k1,
  sha256,
  vmNumberToBigInt,
} from '@bitauth/libauth';
import { type ArtifactPureFunction, bytecodeToScript, decodeInt, Op } from '@cashscript/utils';
import { describe, expect, it } from 'vitest';
import { stripArtifact } from '../src/artifact/Artifact.js';
import {
  compilePureLibraryFile,
  compilePureLibraryString,
  compileString,
  compileStringWithIR,
  compileStructLibraryFile,
  compileStructLibraryString,
  MissingContractError,
  superoptimizeArtifact,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vm = createVirtualMachineBch2026(true);

const CLEAN_STACK_ERRORS =
  /completed evaluation with an unexpected number of items on the stack|Unsuccessful evaluation: completed with a non-truthy value on top of the stack/;

interface PureExecResult {
  ok: boolean;
  stack: Uint8Array[];
  error?: string;
  /** Last failing VM state (before clean-stack check) when `ok === false`. */
  failedState?: AuthenticationProgramStateBch2026;
  states: AuthenticationProgramStateBch2026[];
}

/**
 * Executes a compiled pure function's self-contained hex bytecode on the live BCH-2026 VM.
 *
 * Stack argument convention (verified below):
 *   - `args[0]` is pushed first (deepest on stack, index 0 in `state.stack`)
 *   - `args[N - 1]` is pushed last (top of stack, index N - 1 in `state.stack`)
 * Stack return convention:
 *   - `stack[0]` is `returns[0]` (deepest)
 *   - `stack[M - 1]` is `returns[M - 1]` (top of stack)
 */
function executePureBytecode(bytecodeHex: string, args: Uint8Array[] = []): PureExecResult {
  const unlockingBytecode = flattenBinArray(args.map((arg) => encodeDataPush(arg)));
  const lockingBytecode = hexToBin(bytecodeHex);

  const states = vm.debug({
    inputIndex: 0,
    sourceOutputs: [{ lockingBytecode, valueSatoshis: 10_000n }],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [
        {
          outpointIndex: 0,
          outpointTransactionHash: new Uint8Array(32),
          sequenceNumber: 0xffffffff,
          unlockingBytecode,
        },
      ],
      outputs: [{ lockingBytecode: Uint8Array.of(0x6a), valueSatoshis: 0n }],
    },
  });

  const failedState = states.find((state) => state.error !== undefined && !CLEAN_STACK_ERRORS.test(state.error));
  if (failedState) {
    return { ok: false, stack: failedState.stack, error: failedState.error, failedState, states };
  }

  // Final stack after locking bytecode finishes (before any clean-stack error state)
  const lastState = states.at(-1)!;
  return { ok: true, stack: lastState.stack, states };
}

function getPureFn(pureFunctions: readonly ArtifactPureFunction[] | undefined, name: string): ArtifactPureFunction {
  const fn = pureFunctions?.find((entry) => entry.name === name);
  if (!fn) {
    throw new Error(`Expected pure function '${name}' to be exported`);
  }
  return fn;
}

const intArg = (n: bigint): Uint8Array => bigIntToVmNumber(n);
const boolArg = (b: boolean): Uint8Array => (b ? Uint8Array.of(1) : new Uint8Array());
const strArg = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('Pure function compilation (#546) & AbiInput.struct (#544)', () => {
  describe('#544 AbiInput.struct metadata', () => {
    it('emits struct names on constructorInputs and abi inputs while preserving lowered types', () => {
      const source = `
        struct Order {
          bytes32 maker;
          bytes8 amount;
        }

        contract Book(Order initial, int fee) {
          function fill(Order next, bytes payload) {
            require(initial.maker == next.maker);
            require(payload.length >= 0);
            require(fee >= 0);
          }
        }
      `;

      const artifact = compileString(source);
      expect(artifact.constructorInputs).toEqual([
        { name: 'initial', type: 'bytes40', struct: 'Order' },
        { name: 'fee', type: 'int' },
      ]);
      expect(artifact.abi[0].inputs).toEqual([
        { name: 'next', type: 'bytes40', struct: 'Order' },
        { name: 'payload', type: 'bytes' },
      ]);
      expect('struct' in artifact.constructorInputs[1]).toBe(false);
      expect('struct' in artifact.abi[0].inputs[1]).toBe(false);

      // CashIR backend produces identical AbiInput.struct metadata
      const irArtifact = compileStringWithIR(source).artifact;
      expect(irArtifact.constructorInputs).toEqual(artifact.constructorInputs);
      expect(irArtifact.abi).toEqual(artifact.abi);
    });

    it('preserves AbiInput.struct on debug.functions inputs in both stock compileString and CashIR v2', () => {
      const source = `
        struct VaultState {
          byte version;
          bytes6 debt;
        }

        function checkVault(VaultState s, int minDebt) returns (bool) {
          require(s.version == 0x01);
          return int(s.debt) >= minDebt;
        }

        contract Vault() {
          function spend(VaultState a, VaultState b) {
            require(checkVault(a, 10));
            require(checkVault(b, 20));
          }
        }
      `;

      const stockArtifact = compileString(source);
      const irArtifact = compileStringWithIR(source).artifact;

      const stockFrame = stockArtifact.debug?.functions?.find((f) => f.name === 'checkVault');
      const irFrame = irArtifact.debug?.functions?.find((f) => f.name === 'checkVault');
      expect(stockFrame?.inputs).toEqual([
        { name: 's', type: 'bytes7', struct: 'VaultState' },
        { name: 'minDebt', type: 'int' },
      ]);
      expect(irFrame?.inputs).toEqual(stockFrame?.inputs);
    });
  });

  describe('Context-free pure functions & live BCH-2026 VM execution', () => {
    it('omits pureFunctions by default unless exportPureFunctions is enabled', () => {
      const source = `
        function add(int a, int b) returns (int) {
          return a + b;
        }

        contract C() {
          function f(int x) {
            require(add(x, 1) > 0);
          }
        }
      `;

      const defaultArtifact = compileString(source);
      expect(defaultArtifact.pureFunctions).toBeUndefined();
      expect('pureFunctions' in defaultArtifact).toBe(false);
      expect(defaultArtifact.compiler.options?.exportPureFunctions).toBeUndefined();

      const exportedArtifact = compileString(source, { exportPureFunctions: true });
      expect(exportedArtifact.pureFunctions).toHaveLength(1);
      expect(exportedArtifact.compiler.options?.exportPureFunctions).toBe(true);
    });

    it('verifies exact stack argument order, OP_DIV/OP_MOD semantics, conditionals, and loops live on BCH-2026 VM', () => {
      const source = `
        // Non-commutative 3-arg function verifies exact stack argument ordering (a deepest, c on top)
        function subDivMod(int a, int b, int c) returns (int, int) {
          int diff = a - b;
          return diff / c, diff % c;
        }

        function sumUpTo(int n) returns (int) {
          int acc = 0;
          int i = 1;
          while (i <= n) {
            acc = acc + i;
            i = i + 1;
          }
          return acc;
        }

        function factFor(int n) returns (int) {
          int acc = 1;
          for (int i = 2; i <= n; i = i + 1) {
            acc = acc * i;
          }
          return acc;
        }

        function clampDoWhile(int start, int limit) returns (int) {
          int cur = start;
          do {
            cur = cur + 3;
          } while (cur < limit);
          if (cur > 100) {
            cur = 100;
          } else {
            cur = cur + 1;
          }
          return cur;
        }

        contract Dummy() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      const subDivMod = getPureFn(artifact.pureFunctions, 'subDivMod');
      expect(subDivMod.inputs).toEqual([
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
        { name: 'c', type: 'int' },
      ]);
      expect(subDivMod.returns).toEqual([{ type: 'int' }, { type: 'int' }]);

      // (10 - 17) = -7; -7 / 2 = -3 (truncation toward zero), -7 % 2 = -1
      const r1 = executePureBytecode(subDivMod.bytecode, [intArg(10n), intArg(17n), intArg(2n)]);
      expect(r1.ok).toBe(true);
      expect(r1.stack).toHaveLength(2);
      expect(vmNumberToBigInt(r1.stack[0])).toBe(-3n); // returns[0] deepest
      expect(vmNumberToBigInt(r1.stack[1])).toBe(-1n); // returns[1] on top

      // (20 - 3) = 17; 17 / 5 = 3, 17 % 5 = 2
      const r2 = executePureBytecode(subDivMod.bytecode, [intArg(20n), intArg(3n), intArg(5n)]);
      expect(r2.ok).toBe(true);
      expect(vmNumberToBigInt(r2.stack[0])).toBe(3n);
      expect(vmNumberToBigInt(r2.stack[1])).toBe(2n);

      // while loop
      const sumUpTo = getPureFn(artifact.pureFunctions, 'sumUpTo');
      const rSum = executePureBytecode(sumUpTo.bytecode, [intArg(10n)]);
      expect(rSum.ok).toBe(true);
      expect(vmNumberToBigInt(rSum.stack[0])).toBe(55n);

      // for loop
      const factFor = getPureFn(artifact.pureFunctions, 'factFor');
      const rFact = executePureBytecode(factFor.bytecode, [intArg(6n)]);
      expect(rFact.ok).toBe(true);
      expect(vmNumberToBigInt(rFact.stack[0])).toBe(720n);

      // do..while + if/else
      const clamp = getPureFn(artifact.pureFunctions, 'clampDoWhile');
      const rClamp = executePureBytecode(clamp.bytecode, [intArg(1n), intArg(10n)]);
      expect(rClamp.ok).toBe(true);
      expect(vmNumberToBigInt(rClamp.stack[0])).toBe(11n); // 1 -> 4 -> 7 -> 10, else +1 => 11
    });

    it('supports direct and mutual recursion in pure functions', () => {
      const source = `
        function fib(int n) returns (int) {
          int res = n;
          if (n > 1) {
            res = fib(n - 1) + fib(n - 2);
          }
          return res;
        }

        function isEven(int n) returns (bool) {
          bool res = true;
          if (n > 0) {
            res = isOdd(n - 1);
          }
          return res;
        }

        function isOdd(int n) returns (bool) {
          bool res = false;
          if (n > 0) {
            res = isEven(n - 1);
          }
          return res;
        }

        contract C() {
          function f() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });

      const fib = getPureFn(artifact.pureFunctions, 'fib');
      const rFib = executePureBytecode(fib.bytecode, [intArg(5n)]);
      expect(rFib.ok, rFib.error).toBe(true);
      expect(vmNumberToBigInt(rFib.stack[0])).toBe(5n);

      const isEven = getPureFn(artifact.pureFunctions, 'isEven');
      const rEven6 = executePureBytecode(isEven.bytecode, [intArg(6n)]);
      expect(rEven6.ok).toBe(true);
      expect(decodeInt(rEven6.stack[0])).toBe(1n);

      const rEven5 = executePureBytecode(isEven.bytecode, [intArg(5n)]);
      expect(rEven5.ok).toBe(true);
      expect(rEven5.stack[0]).toEqual(new Uint8Array());
    });

    it('executes crypto hashes (sha256, hash256, hash160, ripemd160) and checkDataSig live on BCH-2026 VM', () => {
      const source = `
        function hashAll(bytes msg) returns (bytes32, bytes32, bytes20, bytes20) {
          return sha256(msg), hash256(msg), hash160(msg), ripemd160(msg);
        }

        function verifyOracle(datasig s, bytes msg, pubkey pk) returns (bool) {
          return checkDataSig(s, msg, pk);
        }

        contract C() {
          function f() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      const msg = strArg('cashscript-pure-vm');

      const hashAll = getPureFn(artifact.pureFunctions, 'hashAll');
      const rHash = executePureBytecode(hashAll.bytecode, [msg]);
      expect(rHash.ok).toBe(true);
      expect(rHash.stack).toHaveLength(4);
      expect(rHash.stack[0]).toEqual(sha256.hash(msg));
      expect(rHash.stack[1]).toEqual(sha256.hash(sha256.hash(msg)));
      expect(rHash.stack[2]).toEqual(ripemd160.hash(sha256.hash(msg)));
      expect(rHash.stack[3]).toEqual(ripemd160.hash(msg));

      // Live Schnorr checkDataSig verification
      const privKey = new Uint8Array(32).fill(0x42);
      const pubKey = secp256k1.derivePublicKeyCompressed(privKey);
      if (typeof pubKey === 'string') throw new Error(pubKey);
      const msgHash = sha256.hash(msg);
      const sig = secp256k1.signMessageHashSchnorr(privKey, msgHash);
      if (typeof sig === 'string') throw new Error(sig);

      const verifyOracle = getPureFn(artifact.pureFunctions, 'verifyOracle');
      const rValid = executePureBytecode(verifyOracle.bytecode, [sig, msg, pubKey]);
      expect(rValid.ok).toBe(true);
      expect(rValid.stack[0]).toEqual(Uint8Array.of(1));

      // Empty signature returns false cleanly (BCH NULLFAIL rejects non-empty invalid signatures)
      const rEmptySig = executePureBytecode(verifyOracle.bytecode, [new Uint8Array(), msg, pubKey]);
      expect(rEmptySig.ok).toBe(true);
      expect(rEmptySig.stack[0]).toEqual(new Uint8Array());

      // Non-empty signature over tampered message triggers BCH NULLFAIL error
      const rTampered = executePureBytecode(verifyOracle.bytecode, [sig, strArg('tampered'), pubKey]);
      expect(rTampered.ok).toBe(false);
    });

    it('supports #27 structs as pure function inputs and returns (including mixed multi-return tuples)', () => {
      const source = `
        struct VaultState {
          byte version;
          bytes6 debt;
          bytes3 ownerTag;
        }

        function bumpDebt(VaultState state, int delta) returns (VaultState, int) {
          int nextDebt = int(state.debt) + delta;
          require(nextDebt >= 0, "debt cannot be negative");
          VaultState updated = state.with({ debt: toPaddedBytes(nextDebt, 6) });
          return updated, nextDebt;
        }

        contract Vault(VaultState init) {
          function check(VaultState s) {
            require(s.version == init.version);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      const bumpDebt = getPureFn(artifact.pureFunctions, 'bumpDebt');

      expect(bumpDebt.inputs).toEqual([
        { name: 'state', type: 'bytes10', struct: 'VaultState' },
        { name: 'delta', type: 'int' },
      ]);
      expect(bumpDebt.returns).toEqual([{ type: 'bytes10', struct: 'VaultState' }, { type: 'int' }]);

      // Pack VaultState: version=0x01, debt=1000 (6-byte LE: e80300000000), ownerTag=aabbcc
      const initialPacked = hexToBin('01e80300000000aabbcc');
      const res = executePureBytecode(bumpDebt.bytecode, [initialPacked, intArg(250n)]);
      expect(res.ok).toBe(true);
      expect(res.stack).toHaveLength(2);
      // 1250 = 0x04e2 -> 6-byte LE: e20400000000
      expect(binToHex(res.stack[0])).toBe('01e20400000000aabbcc');
      expect(vmNumberToBigInt(res.stack[1])).toBe(1250n);

      // Failing require on negative debt
      const failed = executePureBytecode(bumpDebt.bytecode, [initialPacked, intArg(-2000n)]);
      expect(failed.ok).toBe(false);
      expect(bumpDebt.frames).toHaveLength(1);
      expect(bumpDebt.frames![0].requires[0].message).toBe('debt cannot be negative');
    });

    it('handles void return, falsy returns (0, false, ""), console.log, transitive A -> B -> globalConst, and frame-local requires', () => {
      const source = `
        int constant MIN_AMOUNT = 100;

        function checkMin(int x) returns (int) {
          require(x >= MIN_AMOUNT, "below minimum");
          return x - MIN_AMOUNT;
        }

        function process(int x) returns (int) {
          console.log("processing", x, MIN_AMOUNT);
          int adjusted = checkMin(x);
          require(adjusted <= 500, "above maximum");
          return adjusted;
        }

        function assertPositive(int x) {
          require(x > 0, "must be positive");
        }

        function returnFalsy(bool pickEmpty) returns (int, bool, string) {
          string s = "";
          if (!pickEmpty) {
            s = "";
          }
          return 0, false, s;
        }

        // Unreachable from contract — exported under 'all', omitted under true / 'used'
        function unreachableHelper(int a) returns (int) {
          return a * 7 + MIN_AMOUNT;
        }

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });

      // Contract bytecode itself does NOT contain unreachableHelper (DCE still runs on contract!)
      expect(artifact.bytecode).toBe('OP_1');

      // All 5 pure global functions are exported (and global constant MIN_AMOUNT is NOT exported as a standalone pure function)
      const exportedNames = artifact.pureFunctions!.map((fn) => fn.name);
      expect(exportedNames).toEqual(['checkMin', 'process', 'assertPositive', 'returnFalsy', 'unreachableHelper']);

      // Transitive A -> B -> globalConst success
      const processFn = getPureFn(artifact.pureFunctions, 'process');
      const rOk = executePureBytecode(processFn.bytecode, [intArg(250n)]);
      expect(rOk.ok).toBe(true);
      expect(vmNumberToBigInt(rOk.stack[0])).toBe(150n);

      // Frame-local requires: only frames with requires (checkMin and process, NOT MIN_AMOUNT) are emitted
      expect(processFn.frames).toHaveLength(2);
      const checkMinFrame = processFn.frames!.find((f) => f.name === 'checkMin')!;
      const processFrame = processFn.frames!.find((f) => f.name === 'process')!;
      expect(checkMinFrame.requires).toHaveLength(1);
      expect(checkMinFrame.requires[0].message).toBe('below minimum');
      expect(processFrame.requires).toHaveLength(1);
      expect(processFrame.requires[0].message).toBe('above maximum');

      // Verify failing require in checkMin hits exact frame-local IP
      const rFailB = executePureBytecode(processFn.bytecode, [intArg(50n)]);
      expect(rFailB.ok).toBe(false);
      // In libauth BCH-2026 VM, state.ip points right after the failing instruction (or at it depending on error); verify exact ip match
      const failingIpB = rFailB.failedState!.ip - 1;
      expect(failingIpB).toBe(checkMinFrame.requires[0].ip);

      // Verify failing require in process hits exact frame-local IP
      const rFailA = executePureBytecode(processFn.bytecode, [intArg(900n)]);
      expect(rFailA.ok).toBe(false);
      const failingIpA = rFailA.failedState!.ip - 1;
      expect(failingIpA).toBe(processFrame.requires[0].ip);

      // void return function
      const assertPos = getPureFn(artifact.pureFunctions, 'assertPositive');
      expect(assertPos.returns).toEqual([]);
      const rVoidOk = executePureBytecode(assertPos.bytecode, [intArg(5n)]);
      expect(rVoidOk.ok).toBe(true);
      expect(rVoidOk.stack).toEqual([]);
      const rVoidFail = executePureBytecode(assertPos.bytecode, [intArg(0n)]);
      expect(rVoidFail.ok).toBe(false);

      // 0, false, "" falsy returns succeed with empty byte arrays on stack
      const returnFalsy = getPureFn(artifact.pureFunctions, 'returnFalsy');
      const rFalsy = executePureBytecode(returnFalsy.bytecode, [boolArg(true)]);
      expect(rFalsy.ok).toBe(true);
      expect(rFalsy.stack).toEqual([new Uint8Array(), new Uint8Array(), new Uint8Array()]);

      // Unreachable helper still executes live
      const unreachable = getPureFn(artifact.pureFunctions, 'unreachableHelper');
      const rUnreach = executePureBytecode(unreachable.bytecode, [intArg(3n)]);
      expect(rUnreach.ok).toBe(true);
      expect(vmNumberToBigInt(rUnreach.stack[0])).toBe(121n);
    });

    it('supports pure asm functions and global functions calling pure asm functions', () => {
      const source = `
        asm function doublePlusOne(int x) returns (int) {
          OP_DUP OP_ADD OP_1ADD
        }

        asm function identity(int x) returns (int) {
          OP_NOP
        }

        function quadPlusTwo(int x) returns (int) {
          return doublePlusOne(identity(x)) * 2;
        }

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      expect(artifact.pureFunctions!.map((fn) => fn.name)).toEqual(['doublePlusOne', 'identity', 'quadPlusTwo']);

      const dpo = getPureFn(artifact.pureFunctions, 'doublePlusOne');
      expect(vmNumberToBigInt(executePureBytecode(dpo.bytecode, [intArg(10n)]).stack[0])).toBe(21n);

      const id = getPureFn(artifact.pureFunctions, 'identity');
      expect(vmNumberToBigInt(executePureBytecode(id.bytecode, [intArg(42n)]).stack[0])).toBe(42n);

      const qpt = getPureFn(artifact.pureFunctions, 'quadPlusTwo');
      expect(vmNumberToBigInt(executePureBytecode(qpt.bytecode, [intArg(10n)]).stack[0])).toBe(42n);
    });

    it('excludes global functions with direct, transitive, mutual-recursive, or asm tx/context impurity', () => {
      const source = `
        function pureOk(int a, int b) returns (int) {
          return a + b;
        }

        function usesTxTime(int t) {
          require(tx.time >= t);
        }

        function usesThisAge(int a) {
          require(this.age >= a);
        }

        function usesTxVersion() returns (int) {
          return tx.version;
        }

        function usesTxLocktime() returns (int) {
          return tx.locktime;
        }

        function usesInputCount() returns (int) {
          return tx.inputs.length;
        }

        function usesOutputCount() returns (int) {
          return tx.outputs.length;
        }

        function usesActiveInputIndex() returns (int) {
          return this.activeInputIndex;
        }

        function usesInputValue(int i) returns (int) {
          return tx.inputs[i].value;
        }

        function usesOutputValue(int i) returns (int) {
          return tx.outputs[i].value;
        }

        function usesTokenCommitment(int i) returns (bytes) {
          return tx.inputs[i].nftCommitment;
        }

        function callsImpureHelper(int x) returns (int) {
          usesTxTime(x);
          return x + 1;
        }

        // Mutual recursion where mutB is impure — BOTH mutA and mutB must be excluded
        function mutA(int n) returns (int) {
          int r = 0;
          if (n > 0) {
            r = mutB(n - 1);
          }
          return r;
        }

        function mutB(int n) returns (int) {
          int r = tx.version;
          if (n > 0) {
            r = mutA(n - 1);
          }
          return r;
        }

        asm function asmImpureTxVersion() returns (int) {
          OP_TXVERSION
        }

        asm function asmImpureUtxoValue(int idx) returns (int) {
          OP_UTXOVALUE
        }

        asm function asmImpureOutpoint(int idx) returns (bytes32) {
          OP_OUTPOINTTXHASH
        }

        asm function asmImpureCltv(int t) {
          OP_CHECKLOCKTIMEVERIFY OP_DROP
        }

        asm function leakyDepth() returns (int) {
          OP_DEPTH
        }

        function callsLeakyDepth(int x) returns (int) {
          return leakyDepth() + x;
        }

        function callsImpureAsm(int i) returns (int) {
          return asmImpureUtxoValue(i) + 1;
        }

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });
      expect(artifact.pureFunctions!.map((fn) => fn.name)).toEqual(['pureOk']);
    });

    it('supports 0-parameter pure functions (value-returning and void), >16 dependency closures (ID >= 17), and LockingBytecode classes live on BCH-2026 VM', () => {
      // Build a 19-function chain f0 -> f1 -> ... -> f18 so target ID is 18 (>= 17, pushdata-encoded ID!)
      const chainFns: string[] = ['function f0(int x) returns (int) { return x + 1; }'];
      for (let i = 1; i <= 18; i += 1) {
        chainFns.push(`function f${i}(int x) returns (int) { return f${i - 1}(x) + 1; }`);
      }

      const source = `
        function answer() returns (int) {
          return 42;
        }

        function assertAlways() {
          require(1 + 1 == 2, "math broke");
        }

        function buildScripts(bytes20 pkh, bytes32 scriptHash, bytes memo) returns (bytes25, bytes35, bytes) {
          bytes25 p2pkh = new LockingBytecodeP2PKH(pkh);
          bytes35 p2sh32 = new LockingBytecodeP2SH32(scriptHash);
          bytes nulldata = new LockingBytecodeNullData([0xbeef, memo]);
          return p2pkh, p2sh32, nulldata;
        }

        ${chainFns.join('\n        ')}

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'all' });

      // 0-parameter value-returning pure function
      const answerFn = getPureFn(artifact.pureFunctions, 'answer');
      expect(answerFn.inputs).toEqual([]);
      expect(answerFn.returns).toEqual([{ type: 'int' }]);
      const rAnswer = executePureBytecode(answerFn.bytecode, []);
      expect(rAnswer.ok, rAnswer.error).toBe(true);
      expect(rAnswer.stack).toHaveLength(1);
      expect(vmNumberToBigInt(rAnswer.stack[0])).toBe(42n);

      // 0-parameter void pure function
      const assertAlwaysFn = getPureFn(artifact.pureFunctions, 'assertAlways');
      expect(assertAlwaysFn.inputs).toEqual([]);
      expect(assertAlwaysFn.returns).toEqual([]);
      const rVoid = executePureBytecode(assertAlwaysFn.bytecode, []);
      expect(rVoid.ok, rVoid.error).toBe(true);
      expect(rVoid.stack).toEqual([]);

      // LockingBytecodeP2PKH / LockingBytecodeP2SH32 / LockingBytecodeNullData
      const pkh = new Uint8Array(20).fill(0x11);
      const sh = new Uint8Array(32).fill(0x22);
      const memo = strArg('hello');
      const buildScriptsFn = getPureFn(artifact.pureFunctions, 'buildScripts');
      const rScripts = executePureBytecode(buildScriptsFn.bytecode, [pkh, sh, memo]);
      expect(rScripts.ok, rScripts.error).toBe(true);
      expect(rScripts.stack).toHaveLength(3);
      expect(binToHex(rScripts.stack[0])).toBe(`76a914${binToHex(pkh)}88ac`);
      expect(binToHex(rScripts.stack[1])).toBe(`aa20${binToHex(sh)}87`);
      expect(binToHex(rScripts.stack[2])).toBe(`6a02beef05${binToHex(memo)}`);

      // >16 dependency chain (19 OP_DEFINE frames, IDs 0..18 -> IDs 17 and 18 use pushbytes 0x0111 / 0x0112)
      const f18 = getPureFn(artifact.pureFunctions, 'f18');
      const rChain = executePureBytecode(f18.bytecode, [intArg(100n)]);
      expect(rChain.ok, rChain.error).toBe(true);
      expect(vmNumberToBigInt(rChain.stack[0])).toBe(119n);
    });

    it('emits sourceFile on PureFunctionFrame for imported helpers with require()', () => {
      const files = {
        'guards.cash': `
          function requireNonZero(int x) returns (int) {
            require(x != 0, "cannot be zero");
            return x;
          }
        `,
      };

      const source = `
        import "./guards.cash";

        function safeDiv(int a, int b) returns (int) {
          int denom = requireNonZero(b);
          require(a >= 0, "negative numerator");
          return a / denom;
        }

        contract C() {
          function spend() {
            require(true);
          }
        }
      `;

      const artifact = compileString(source, { files, exportPureFunctions: 'all' });
      const safeDiv = getPureFn(artifact.pureFunctions, 'safeDiv');
      expect(safeDiv.frames).toHaveLength(2);

      const importedFrame = safeDiv.frames!.find((f) => f.name === 'requireNonZero')!;
      const localFrame = safeDiv.frames!.find((f) => f.name === 'safeDiv')!;

      expect(importedFrame.sourceFile).toBe('guards.cash');
      expect(importedFrame.requires[0].message).toBe('cannot be zero');
      expect(localFrame.sourceFile).toBeUndefined();
      expect('sourceFile' in localFrame).toBe(false);
      expect(localFrame.requires[0].message).toBe('negative numerator');
    });
  });

  describe('Integration: CashIR v2, stripArtifact, superoptimizeArtifact, CLI --export-pure, and standalone libraries', () => {
    it('exports identical pureFunctions on stock compileString and CashIR compileStringWithIR, and preserves them in stripArtifact and superoptimizeArtifact', async () => {
      const source = `
        int constant MULT = 3;

        function scale(int x) returns (int) {
          require(x >= 0, "negative");
          return x * MULT;
        }

        contract C(int target) {
          function spend(int a) {
            int b = scale(a);
            require(b == target);
          }
        }
      `;

      const stockArtifact = compileString(source, { exportPureFunctions: true });
      const irArtifact = compileStringWithIR(source, { exportPureFunctions: true }).artifact;

      expect(stockArtifact.pureFunctions).toHaveLength(1);
      expect(irArtifact.pureFunctions).toEqual(stockArtifact.pureFunctions);

      // Verify live execution of stock artifact
      const scaleFn = getPureFn(stockArtifact.pureFunctions, 'scale');
      expect(vmNumberToBigInt(executePureBytecode(scaleFn.bytecode, [intArg(9n)]).stack[0])).toBe(27n);

      // Verify superoptimizeArtifact preserves pureFunctions untouched
      const { artifact: superoptArtifact } = await superoptimizeArtifact(stockArtifact);
      expect(superoptArtifact.pureFunctions).toEqual(stockArtifact.pureFunctions);

      // Verify stripArtifact removes debug while preserving pureFunctions
      const cloned = structuredClone(stockArtifact);
      const stripped = stripArtifact(cloned);
      expect('debug' in stripped).toBe(false);
      expect(stripped.pureFunctions).toEqual(stockArtifact.pureFunctions);
    });

    it('compiles standalone pure libraries (no contract block) via compilePureLibraryString and compilePureLibraryFile', () => {
      const files = {
        'types.cash': `
          struct Point {
            bytes4 x;
            bytes4 y;
          }
          struct UnusedStruct {
            bytes2 z;
          }
          int constant BIAS = 5;
        `,
      };

      const librarySource = `
        pragma cashscript ^0.14.0;
        import "./types.cash";

        function shiftPoint(Point p, int dx, int dy) returns (Point) {
          int nx = int(p.x) + dx + BIAS;
          int ny = int(p.y) + dy + BIAS;
          return Point({ x: toPaddedBytes(nx, 4), y: toPaddedBytes(ny, 4) });
        }

        function impureSkipped() returns (int) {
          return tx.version;
        }
      `;

      // Normal compileString MUST still throw MissingContractError when no contract block exists
      expect(() => compileString(librarySource, { files })).toThrow(MissingContractError);

      // Standalone pure library compilation succeeds without a contract block
      const lib = compilePureLibraryString(librarySource, { files });
      expect(lib.structs).toEqual([
        {
          name: 'Point',
          fields: [
            { name: 'x', type: 'bytes4', size: 4, offset: 0 },
            { name: 'y', type: 'bytes4', size: 4, offset: 4 },
          ],
          fixedSize: 8,
          hasDynamicTail: false,
        },
      ]);
      expect(lib.pureFunctions.map((fn) => fn.name)).toEqual(['shiftPoint']);
      expect(lib.pureFunctions[0].inputs).toEqual([
        { name: 'p', type: 'bytes8', struct: 'Point' },
        { name: 'dx', type: 'int' },
        { name: 'dy', type: 'int' },
      ]);
      expect(lib.pureFunctions[0].returns).toEqual([{ type: 'bytes8', struct: 'Point' }]);
      expect(lib.source).toBe(librarySource);
      expect(lib.compiler.name).toBe('cashc');
      expect(typeof lib.updatedAt).toBe('string');

      // Live execute shiftPoint: x=10 (0a000000), y=20 (14000000), dx=2, dy=3, BIAS=5 => nx=17 (11000000), ny=28 (1c000000)
      const res = executePureBytecode(lib.pureFunctions[0].bytecode, [hexToBin('0a00000014000000'), intArg(2n), intArg(3n)]);
      expect(res.ok).toBe(true);
      expect(binToHex(res.stack[0])).toBe('110000001c000000');

      // Test compilePureLibraryFile from disk with a relative import
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashc-pure-lib-'));
      try {
        fs.writeFileSync(path.join(tmpDir, 'types.cash'), files['types.cash']);
        const libPath = path.join(tmpDir, 'lib.cash');
        fs.writeFileSync(libPath, librarySource);

        const fromDisk = compilePureLibraryFile(libPath);
        expect(fromDisk.pureFunctions).toEqual(lib.pureFunctions);
        expect(fromDisk.structs).toEqual(lib.structs);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('supports --export-pure, --export-pure --mast, and --pure-library CLI flags on cashc-cli', () => {
      const cliPath = path.resolve(__dirname, '../dist/cashc-cli.js');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashc-cli-pure-'));
      try {
        const contractPath = path.join(tmpDir, 'pure_cli.cash');
        fs.writeFileSync(
          contractPath,
          `
          struct Pair {
            bytes4 a;
            bytes4 b;
          }

          function square(int n) returns (int) {
            return n * n;
          }

          contract SquareContract() {
            function checkA(Pair p) {
              require(square(int(p.a)) >= 0);
            }
            function checkB(Pair p) {
              require(square(int(p.b)) >= 0);
            }
          }
          `,
        );

        // --export-pure on standard artifact
        const stdout = execFileSync(process.execPath, [cliPath, '--export-pure', contractPath], { encoding: 'utf-8' });
        const parsed = JSON.parse(stdout);
        expect(parsed.pureFunctions).toHaveLength(1);
        expect(parsed.pureFunctions[0].name).toBe('square');
        expect(parsed.compiler.options.exportPureFunctions).toBe(true);

        const res = executePureBytecode(parsed.pureFunctions[0].bytecode, [intArg(12n)]);
        expect(res.ok).toBe(true);
        expect(vmNumberToBigInt(res.stack[0])).toBe(144n);

        // --export-pure --mast preserves both structs and pureFunctions on MastArtifact
        const mastStdout = execFileSync(process.execPath, [cliPath, '--export-pure', '--mast', contractPath], {
          encoding: 'utf-8',
        });
        const mastParsed = JSON.parse(mastStdout);
        expect(mastParsed.structs).toEqual(parsed.structs);
        expect(mastParsed.pureFunctions).toEqual(parsed.pureFunctions);

        // --pure-library compiles a standalone contract-less library file
        const libPath = path.join(tmpDir, 'math_lib.cash');
        fs.writeFileSync(
          libPath,
          `
          struct Vec2 {
            bytes4 x;
            bytes4 y;
          }

          function addOne(int n) returns (int) {
            return n + 1;
          }
          `,
        );

        const libStdout = execFileSync(process.execPath, [cliPath, '--pure-library', libPath], { encoding: 'utf-8' });
        const libParsed = JSON.parse(libStdout);
        expect(libParsed.structs).toHaveLength(1);
        expect(libParsed.structs[0].name).toBe('Vec2');
        expect(libParsed.pureFunctions).toHaveLength(1);
        expect(libParsed.pureFunctions[0].name).toBe('addOne');
        expect(vmNumberToBigInt(executePureBytecode(libParsed.pureFunctions[0].bytecode, [intArg(41n)]).stack[0])).toBe(42n);

        // --pure-library rejects incompatible flags cleanly
        expect(() =>
          execFileSync(process.execPath, [cliPath, '--pure-library', '--mast', libPath], { stdio: 'pipe' }),
        ).toThrow();
        expect(() =>
          execFileSync(process.execPath, [cliPath, '--pure-library', '--ir', libPath], { stdio: 'pipe' }),
        ).toThrow();

        // --export-pure=used vs --export-pure=all CLI modes
        const multiHelperPath = path.join(tmpDir, 'multi_helper.cash');
        fs.writeFileSync(
          multiHelperPath,
          `
          function usedFn(int x) returns (int) { return x + 1; }
          function unusedFn(int x) returns (int) { return x + 2; }
          contract Gate() {
            function spend(int a) {
              require(usedFn(a) > 0);
            }
          }
          `,
        );

        const usedOut = JSON.parse(
          execFileSync(process.execPath, [cliPath, '--export-pure=used', multiHelperPath], { encoding: 'utf-8' }),
        );
        expect(usedOut.pureFunctions.map((f: ArtifactPureFunction) => f.name)).toEqual(['usedFn']);
        expect(usedOut.compiler.options.exportPureFunctions).toBe('used');

        const allOut = JSON.parse(
          execFileSync(process.execPath, [cliPath, '--export-pure=all', multiHelperPath], { encoding: 'utf-8' }),
        );
        expect(allOut.pureFunctions.map((f: ArtifactPureFunction) => f.name)).toEqual(['usedFn', 'unusedFn']);
        expect(allOut.compiler.options.exportPureFunctions).toBe('all');

        expect(() =>
          execFileSync(process.execPath, [cliPath, '--export-pure=invalid', multiHelperPath], { stdio: 'pipe' }),
        ).toThrow();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('drops unreachable pure functions and spurious imported structs under exportPureFunctions: true / "used", and includes them under "all"', () => {
      const files = {
        'shared.cash': `
          struct ActiveInner {
            int16 bps;
          }

          struct ActiveBox {
            ActiveInner inner;
            int48 amount;
          }

          struct DeadPureStruct {
            int32 code;
          }

          struct DeadImpureStruct {
            bytes4 tag;
          }

          struct CompletelyUnusedStruct {
            byte b;
          }

          function activeSubHelper(int x) returns (int) {
            return x * 2;
          }

          function activeHelper(ActiveBox b) returns (int) {
            return activeSubHelper(b.amount) + b.inner.bps;
          }

          function deadPureHelper(DeadPureStruct d) returns (int) {
            return d.code + 1;
          }

          function deadImpureHelper(DeadImpureStruct d) returns (int) {
            require(d.tag == 0x01020304);
            return tx.version;
          }
        `,
      };

      const source = `
        import "./shared.cash";

        contract FilteredVault() {
          function check(ActiveBox box) {
            require(activeHelper(box) > 0);
          }
        }
      `;

      // Default (no pure export): only ActiveBox + transitive ActiveInner in structs; no Dead* structs!
      const defaultStock = compileString(source, { files });
      const defaultIr = compileStringWithIR(source, { files }).artifact;
      expect(defaultStock.structs?.map((s) => s.name)).toEqual(['ActiveInner', 'ActiveBox']);
      expect(defaultIr.structs?.map((s) => s.name)).toEqual(['ActiveInner', 'ActiveBox']);
      expect(defaultStock.pureFunctions).toBeUndefined();

      // exportPureFunctions: true and 'used' export ONLY reachable pure functions + their transitive callees,
      // and NEVER leak deadPureHelper or DeadPureStruct / DeadImpureStruct / CompletelyUnusedStruct!
      for (const mode of [true, 'used'] as const) {
        const stock = compileString(source, { files, exportPureFunctions: mode });
        const ir = compileStringWithIR(source, { files, exportPureFunctions: mode }).artifact;

        expect(stock.pureFunctions?.map((f) => f.name).sort()).toEqual(['activeHelper', 'activeSubHelper']);
        expect(ir.pureFunctions?.map((f) => f.name).sort()).toEqual(['activeHelper', 'activeSubHelper']);
        expect(stock.structs?.map((s) => s.name)).toEqual(['ActiveInner', 'ActiveBox']);
        expect(ir.structs?.map((s) => s.name)).toEqual(['ActiveInner', 'ActiveBox']);
        expect(stock.compiler.options?.exportPureFunctions).toBe(mode);
        expect(ir.compiler.options?.exportPureFunctions).toBe(mode);
      }

      // exportPureFunctions: 'all' exports deadPureHelper AND includes DeadPureStruct so artifact.structs
      // is complete for every exported pureFunction, while still omitting DeadImpureStruct & CompletelyUnusedStruct!
      const allStock = compileString(source, { files, exportPureFunctions: 'all' });
      const allIr = compileStringWithIR(source, { files, exportPureFunctions: 'all' }).artifact;

      expect(allStock.pureFunctions?.map((f) => f.name)).toEqual(['activeSubHelper', 'activeHelper', 'deadPureHelper']);
      expect(allIr.pureFunctions?.map((f) => f.name)).toEqual(['activeSubHelper', 'activeHelper', 'deadPureHelper']);
      expect(allStock.structs?.map((s) => s.name)).toEqual(['ActiveInner', 'ActiveBox', 'DeadPureStruct']);
      expect(allIr.structs?.map((s) => s.name)).toEqual(['ActiveInner', 'ActiveBox', 'DeadPureStruct']);
      expect(allStock.compiler.options?.exportPureFunctions).toBe('all');
      expect(allIr.compiler.options?.exportPureFunctions).toBe('all');

      // Live execute activeHelper (nested struct + int16 + int48) and deadPureHelper (int32) on BCH-2026 VM
      const activeFn = getPureFn(allStock.pureFunctions, 'activeHelper');
      // bps = 5 (0500), amount = 100 (640000000000) -> 100 * 2 + 5 = 205
      const activeRes = executePureBytecode(activeFn.bytecode, [hexToBin('0500640000000000')]);
      expect(activeRes.ok, activeRes.error).toBe(true);
      expect(vmNumberToBigInt(activeRes.stack[0])).toBe(205n);

      const deadFn = getPureFn(allStock.pureFunctions, 'deadPureHelper');
      // code = -10 (0a000080) -> -10 + 1 = -9
      const deadRes = executePureBytecode(deadFn.bytecode, [hexToBin('0a000080')]);
      expect(deadRes.ok, deadRes.error).toBe(true);
      expect(vmNumberToBigInt(deadRes.stack[0])).toBe(-9n);
    });

    it('executes StructName.unsafe, nested structs, and signed int8..int64 fields (including negatives & overflow) live on BCH-2026 VM', () => {
      const source = `
        struct RateCfg {
          int16 minRate;
          int16 maxRate;
          byte mode;
        }

        struct Position {
          RateCfg cfg;
          int48 balance;
          int8 delta;
        }

        struct DynPayload {
          int8 tag;
          bytes body;
        }

        struct Envelope {
          int32 seq;
          DynPayload payload;
        }

        function adjustPosition(bytes raw, int step) returns (Position, int) {
          Position pos = Position.unsafe(raw);
          int nextBalance = pos.balance + step + pos.delta;
          RateCfg nextCfg = pos.cfg.with({ minRate: pos.cfg.minRate - 1 });
          Position updated = pos.with({ cfg: nextCfg, balance: nextBalance });
          Position { cfg, balance } = updated;
          return updated, balance + cfg.minRate + cfg.maxRate;
        }

        function unpackEnvelopeUnsafe(bytes raw) returns (int, int, bytes) {
          Envelope { seq, payload } = Envelope.unsafe(raw);
          return seq, payload.tag, payload.body;
        }

        function packInt8(int v) returns (DynPayload) {
          return DynPayload({ tag: v, body: 0xab });
        }

        contract LiveTest() {
          function check(bytes raw, bytes envRaw, int step) {
            Position p, int total = adjustPosition(raw, step);
            int seq, int tag, bytes body = unpackEnvelopeUnsafe(envRaw);
            DynPayload packed = packInt8(tag);
            require(p.balance + total + seq + packed.tag + body.length >= 0);
          }
        }
      `;

      const artifact = compileString(source, { exportPureFunctions: 'used' });
      const irArtifact = compileStringWithIR(source, { exportPureFunctions: 'used' }).artifact;
      expect(irArtifact.pureFunctions).toEqual(artifact.pureFunctions);

      // Position: minRate=-5 (0580), maxRate=100 (6400), mode=0x01, balance=-1000 (e80300000080), delta=-2 (82)
      const adjustFn = getPureFn(artifact.pureFunctions, 'adjustPosition');
      const posInput = hexToBin('0580640001e8030000008082');
      // nextBalance = -1000 + 250 + (-2) = -752 (f00200000080)
      // nextCfg.minRate = -5 - 1 = -6 (0680)
      // total = -752 + (-6) + 100 = -658
      const posRes = executePureBytecode(adjustFn.bytecode, [posInput, intArg(250n)]);
      expect(posRes.ok, posRes.error).toBe(true);
      expect(binToHex(posRes.stack[0])).toBe('0680640001f0020000008082');
      expect(vmNumberToBigInt(posRes.stack[1])).toBe(-658n);

      // Dynamic-tail nested struct via Envelope.unsafe (0 OP_SIZE guards)
      const envFn = getPureFn(artifact.pureFunctions, 'unpackEnvelopeUnsafe');
      // seq=-42 (2a000080), tag=-127 (ff), body=deadbeef
      const envRes = executePureBytecode(envFn.bytecode, [hexToBin('2a000080ffdeadbeef')]);
      expect(envRes.ok, envRes.error).toBe(true);
      expect(vmNumberToBigInt(envRes.stack[0])).toBe(-42n);
      expect(vmNumberToBigInt(envRes.stack[1])).toBe(-127n);
      expect(binToHex(envRes.stack[2])).toBe('deadbeef');

      // int8 boundary: 127 and -127 succeed, 128 and -128 fail OP_NUM2BIN cleanly on CashVM!
      const packFn = getPureFn(artifact.pureFunctions, 'packInt8');
      const okMax = executePureBytecode(packFn.bytecode, [intArg(127n)]);
      expect(okMax.ok, okMax.error).toBe(true);
      expect(binToHex(okMax.stack[0])).toBe('7fab');

      const okMin = executePureBytecode(packFn.bytecode, [intArg(-127n)]);
      expect(okMin.ok, okMin.error).toBe(true);
      expect(binToHex(okMin.stack[0])).toBe('ffab');

      const overflowPos = executePureBytecode(packFn.bytecode, [intArg(128n)]);
      expect(overflowPos.ok).toBe(false);

      const overflowNeg = executePureBytecode(packFn.bytecode, [intArg(-128n)]);
      expect(overflowNeg.ok).toBe(false);
    });

    it('inlines global constants directly into pure functions (ZERO OP_DEFINE / OP_INVOKE for constants)', () => {
      const source = `
        int constant SCALE = 10000;
        int constant BASE_BPS = 10;
        int constant EXTRA_BPS = BASE_BPS * 2 + 5;
        int constant MIN_OUT = 1000;

        function netAmount(int gross) returns (int) {
          int fee = gross * EXTRA_BPS / SCALE;
          int net = gross - fee;
          require(net >= MIN_OUT, "below min out");
          return net;
        }
      `;

      const lib = compilePureLibraryString(source);
      const netFn = getPureFn(lib.pureFunctions, 'netAmount');
      const outerScript = bytecodeToScript(hexToBin(netFn.bytecode));

      // Only the target pure function itself gets 1 OP_DEFINE + 1 OP_INVOKE; ZERO OP_DEFINE for SCALE/BASE_BPS/EXTRA_BPS/MIN_OUT!
      expect(outerScript.filter((op) => op === Op.OP_DEFINE)).toHaveLength(1);
      expect(outerScript.filter((op) => op === Op.OP_INVOKE)).toHaveLength(1);

      // Inside netAmount's OP_DEFINE body, ZERO OP_INVOKE calls exist — all constants (including transitive chains) are folded!
      const defineIdx = outerScript.indexOf(Op.OP_DEFINE);
      const bodyPush = outerScript[defineIdx - 2];
      expect(bodyPush).toBeInstanceOf(Uint8Array);
      const bodyScript = bytecodeToScript(bodyPush as Uint8Array);
      expect(bodyScript.filter((op) => op === Op.OP_INVOKE)).toHaveLength(0);

      // Live BCH-2026 VM execution
      const resOk = executePureBytecode(netFn.bytecode, [intArg(100_000n)]);
      expect(resOk.ok, resOk.error).toBe(true);
      // 100_000 - (100_000 * 25 / 10000) = 99_750
      expect(vmNumberToBigInt(resOk.stack[0])).toBe(99_750n);

      const resLow = executePureBytecode(netFn.bytecode, [intArg(500n)]);
      expect(resLow.ok).toBe(false);
    });

    it('compiles standalone struct-only libraries (0 pure functions) and exports structs in topological order', () => {
      const source = `
        pragma cashscript ^0.14.0;

        struct Envelope {
          Header hdr;
          uint32 timestamp;
          bytes payload;
        }

        struct Header {
          byte version;
          uint16 flags;
        }
      `;

      const viaPureLib = compilePureLibraryString(source);
      const viaStructLib = compileStructLibraryString(source);
      expect(viaPureLib.pureFunctions).toEqual([]);
      expect(viaStructLib.pureFunctions).toEqual([]);
      expect(viaPureLib.structs?.map((s) => s.name)).toEqual(['Header', 'Envelope']);
      expect(viaStructLib.structs).toEqual(viaPureLib.structs);
      expect(viaStructLib.structs![0].fields).toEqual([
        { name: 'version', type: 'bytes1', size: 1, offset: 0 },
        { name: 'flags', type: 'uint16', size: 2, offset: 1 },
      ]);
      expect(viaStructLib.structs![1].fields).toEqual([
        { name: 'hdr', type: 'bytes3', struct: 'Header', size: 3, offset: 0 },
        { name: 'timestamp', type: 'uint32', size: 4, offset: 3 },
        { name: 'payload', type: 'bytes', offset: 7 },
      ]);

      // File-based compileStructLibraryFile
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashc-struct-lib-'));
      try {
        const libFile = path.join(tmpDir, 'schemas.cash');
        fs.writeFileSync(libFile, source, 'utf8');
        const fromFile = compileStructLibraryFile(libFile);
        expect(fromFile.pureFunctions).toEqual([]);
        expect(fromFile.structs?.map((s) => s.name)).toEqual(['Header', 'Envelope']);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
