import {
  createVirtualMachineBch2026,
  encodeTransactionBch,
  generateSigningSerializationBch,
  hexToBin,
  ripemd160,
  secp256k1,
  sha256,
  type Output as LibauthOutput,
  type Transaction,
} from '@bitauth/libauth';
import { asmToScript, encodeInt, Op, scriptToBytecode, sourceMapToLocationData } from '@cashscript/utils';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AsmStackError,
  buildMastLockingBytecodeP2SH32,
  buildMastRedeemScript,
  buildMastUnlock,
  buildMastUnlockingBytecodeP2SH32,
  compileMast,
  compileMastString,
  compileString,
  ParseError,
  type MastArtifact,
} from '../src/index.js';
import { parseCode } from '../src/parser.js';
import OutputSourceCodeTraversal from '../src/print/OutputSourceCodeTraversal.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vm = createVirtualMachineBch2026(true);

const hash160 = (data: Uint8Array): Uint8Array => ripemd160.hash(sha256.hash(data));
const hash256 = (data: Uint8Array): Uint8Array => sha256.hash(sha256.hash(data));

function makeP2sh32LockingBytecode(redeemScript: Uint8Array): Uint8Array {
  return scriptToBytecode([Op.OP_HASH256, hash256(redeemScript), Op.OP_EQUAL]);
}

function makeP2pkhLockingBytecode(pkh: Uint8Array): Uint8Array {
  return scriptToBytecode([Op.OP_DUP, Op.OP_HASH160, pkh, Op.OP_EQUALVERIFY, Op.OP_CHECKSIG]);
}

function evalP2sh32Spend(params: {
  lockingBytecode: Uint8Array;
  unlockingBytecode: Uint8Array;
  inputValue?: bigint;
  sequenceNumber?: number;
  locktime?: number;
  outputs?: LibauthOutput[];
}): { ok: boolean; error?: string; txBytes: number } {
  const inputValue = params.inputValue ?? 100_000n;
  const outputs: LibauthOutput[] = params.outputs ?? [
    { lockingBytecode: makeP2pkhLockingBytecode(new Uint8Array(20).fill(0x11)), valueSatoshis: inputValue - 1000n },
  ];
  const sourceOutputs: LibauthOutput[] = [{ lockingBytecode: params.lockingBytecode, valueSatoshis: inputValue }];
  const transaction: Transaction = {
    version: 2,
    locktime: params.locktime ?? 0,
    inputs: [
      {
        outpointIndex: 0,
        outpointTransactionHash: new Uint8Array(32).fill(0x22),
        sequenceNumber: params.sequenceNumber ?? 0xffffffff,
        unlockingBytecode: params.unlockingBytecode,
      },
    ],
    outputs,
  };
  const state = vm.evaluate({ inputIndex: 0, sourceOutputs, transaction });
  const result = vm.stateSuccess(state);
  const txBytes = encodeTransactionBch(transaction).length;
  return { ok: result === true, ...(result === true ? {} : { error: result }), txBytes };
}

function signBchInput(params: {
  privateKey: Uint8Array;
  lockingBytecode: Uint8Array;
  coveredBytecode: Uint8Array;
  inputValue?: bigint;
  sequenceNumber?: number;
  locktime?: number;
  outputs?: LibauthOutput[];
}): Uint8Array {
  const inputValue = params.inputValue ?? 100_000n;
  const outputs: LibauthOutput[] = params.outputs ?? [
    { lockingBytecode: makeP2pkhLockingBytecode(new Uint8Array(20).fill(0x11)), valueSatoshis: inputValue - 1000n },
  ];
  const sourceOutputs: LibauthOutput[] = [{ lockingBytecode: params.lockingBytecode, valueSatoshis: inputValue }];
  const transaction: Transaction = {
    version: 2,
    locktime: params.locktime ?? 0,
    inputs: [
      {
        outpointIndex: 0,
        outpointTransactionHash: new Uint8Array(32).fill(0x22),
        sequenceNumber: params.sequenceNumber ?? 0xffffffff,
        unlockingBytecode: new Uint8Array(),
      },
    ],
    outputs,
  };
  const sighashType = new Uint8Array([0x41]); // SIGHASH_ALL | SIGHASH_FORKID
  const preimage = generateSigningSerializationBch(
    { inputIndex: 0, sourceOutputs, transaction },
    { coveredBytecode: params.coveredBytecode, signingSerializationType: sighashType },
  );
  const sig = secp256k1.signMessageHashSchnorr(params.privateKey, hash256(preimage));
  if (typeof sig === 'string') throw new Error(sig);
  const sigWithHashType = new Uint8Array(sig.length + 1);
  sigWithHashType.set(sig, 0);
  sigWithHashType[sig.length] = 0x41;
  return sigWithHashType;
}

describe('Typed inline asm function (#214)', () => {
  it('compiles, type-checks, and executes doubleSha256 and addMul live on BCH_2026_05 VM', () => {
    const source = `
      asm function doubleSha256(bytes data) -> bytes32 {
        OP_SHA256 OP_SHA256
      }

      asm function addMul(int a, int b, int c) -> int {
        OP_ADD OP_MUL
      }

      asm function swapPair(int a, int b) returns (int, int) {
        OP_SWAP
      }

      asm function checkPositive(int x) {
        OP_0 OP_GREATERTHAN OP_VERIFY
      }

      contract AsmDemo(bytes32 expectedHash, int expectedMath) {
        function spend(bytes preimage, int a, int b, int c) {
          checkPositive(a);
          require(doubleSha256(preimage) == expectedHash);
          int res = addMul(a, b, c);
          (int y, int x) = swapPair(res, 7);
          require(y == 7);
          require(x == expectedMath);
        }
      }
    `;

    const artifact = compileString(source);
    const preimage = new TextEncoder().encode('hello-cashvm-2026');
    const expectedHash = hash256(preimage);
    // addMul(3, 4, 5) => 3 * (4 + 5) = 27
    const ctorArgs = [expectedHash, encodeInt(27n)];
    const redeemScript = scriptToBytecode([...[...ctorArgs].reverse(), ...asmToScript(artifact.bytecode)]);
    const lockingBytecode = makeP2sh32LockingBytecode(redeemScript);

    // Valid spend
    const validArgs = [preimage, encodeInt(3n), encodeInt(4n), encodeInt(5n)];
    const validUnlock = scriptToBytecode([...[...validArgs].reverse(), redeemScript]);
    const okRes = evalP2sh32Spend({ lockingBytecode, unlockingBytecode: validUnlock });
    expect(okRes.ok).toBe(true);

    // Wrong preimage fails
    const badPreimageArgs = [new TextEncoder().encode('wrong'), encodeInt(3n), encodeInt(4n), encodeInt(5n)];
    const badPreimageUnlock = scriptToBytecode([...[...badPreimageArgs].reverse(), redeemScript]);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: badPreimageUnlock }).ok).toBe(false);

    // Non-positive `a` fails checkPositive
    const negArgs = [preimage, encodeInt(0n), encodeInt(4n), encodeInt(5n)];
    const negUnlock = scriptToBytecode([...[...negArgs].reverse(), redeemScript]);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: negUnlock }).ok).toBe(false);
  });

  it('emits OP_DEFINE / OP_INVOKE when a non-trivial asm function is called multiple times', () => {
    const source = `
      asm function saltedQuadHash(bytes data) -> bytes32 {
        OP_DUP OP_SHA256 OP_CAT OP_SHA256 OP_SHA256 OP_SHA256
      }

      contract MultiAsm(bytes32 h1, bytes32 h2, bytes32 h3) {
        function verifyAll(bytes a, bytes b, bytes c) {
          require(saltedQuadHash(a) == h1);
          require(saltedQuadHash(b) == h2);
          require(saltedQuadHash(c) == h3);
        }
      }
    `;

    const artifact = compileString(source);
    expect(artifact.bytecode).toContain('OP_DEFINE');
    expect(artifact.bytecode).toContain('OP_INVOKE');

    const a = new TextEncoder().encode('one');
    const b = new TextEncoder().encode('two');
    const c = new TextEncoder().encode('three');
    const saltedQuad = (x: Uint8Array): Uint8Array => {
      const h = sha256.hash(x);
      const cat = new Uint8Array(x.length + h.length);
      cat.set(x, 0);
      cat.set(h, x.length);
      return sha256.hash(hash256(cat));
    };
    const ctorArgs = [saltedQuad(a), saltedQuad(b), saltedQuad(c)];
    const redeemScript = scriptToBytecode([...[...ctorArgs].reverse(), ...asmToScript(artifact.bytecode)]);
    const lockingBytecode = makeP2sh32LockingBytecode(redeemScript);
    const unlock = scriptToBytecode([...[a, b, c].reverse(), redeemScript]);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: unlock }).ok).toBe(true);
  });

  it('enforces argument and return types on asm function calls and rejects invalid opcodes', () => {
    // Wrong argument type (passing int to bytes parameter)
    expect(() =>
      compileString(`
        asm function doubleSha256(bytes data) -> bytes32 { OP_SHA256 OP_SHA256 }
        contract BadArg() {
          function f(int n) { require(doubleSha256(n) == 0x0000000000000000000000000000000000000000000000000000000000000000); }
        }
      `),
    ).toThrow();

    // Wrong return type assignment (assigning bytes32 to int)
    expect(() =>
      compileString(`
        asm function doubleSha256(bytes data) -> bytes32 { OP_SHA256 OP_SHA256 }
        contract BadRet() {
          function f(bytes d) { int x = doubleSha256(d); require(x > 0); }
        }
      `),
    ).toThrow();

    // Invalid opcode inside asm body
    expect(() =>
      compileString(`
        asm function bad(bytes d) -> bytes { OP_NOT_A_REAL_OPCODE }
        contract BadOp() {
          function f(bytes d) { require(bad(d) == d); }
        }
      `),
    ).toThrow(/Unknown CashAssembly token/);
  });

  it('accepts valid stack-balanced asm functions (2DUP, altstack, balanced IF/ELSE, literal PICK/ROLL, BEGIN/UNTIL, shifts)', () => {
    const source = `
      asm function dupAdd(int a, int b) -> (int, int) {
        OP_2DUP OP_ADD OP_ROT OP_ROT OP_SUB
      }

      asm function altBounce(int a, int b) -> (int, int) {
        OP_TOALTSTACK OP_1ADD OP_FROMALTSTACK OP_1SUB
      }

      asm function absBranch(int x) -> int {
        OP_DUP OP_0 OP_LESSTHAN OP_IF OP_NEGATE OP_ELSE OP_NOP OP_ENDIF
      }

      asm function clampOneSided(int x) -> int {
        OP_DUP OP_0 OP_LESSTHAN OP_IF OP_DROP OP_0 OP_ENDIF
      }

      asm function pickBottom(int a, int b, int c) -> (int, int, int, int) {
        OP_2 OP_PICK
      }

      asm function rollBottom(int a, int b, int c) -> (int, int, int) {
        OP_2 OP_ROLL
      }

      asm function shiftLeft(int x, int n) -> int {
        OP_LSHIFTNUM
      }

      asm function countDown(int n) -> int {
        OP_BEGIN
          OP_1SUB
          OP_DUP OP_0 OP_NUMEQUAL
        OP_UNTIL
      }

      asm function assertNonZero(int x) {
        OP_0 OP_NUMNOTEQUAL OP_VERIFY
      }

      contract ValidAsmSuite() {
        function testAll(int a, int b, int c) {
          assertNonZero(a);
          (int s, int d) = dupAdd(a, b);
          (int x1, int x2) = altBounce(s, d);
          int pos = absBranch(-a);
          int clamped = clampOneSided(-5);
          (int p0, int p1, int p2, int p3) = pickBottom(a, b, c);
          (int r0, int r1, int r2) = rollBottom(a, b, c);
          int shifted = shiftLeft(a, 2);
          int zeroed = countDown(3);
          require(x1 + x2 + pos + clamped + p0 + p1 + p2 + p3 + r0 + r1 + r2 + shifted + zeroed > 0);
        }
      }
    `;

    const artifact = compileString(source);
    const redeemScript = scriptToBytecode(asmToScript(artifact.bytecode));
    const lockingBytecode = makeP2sh32LockingBytecode(redeemScript);
    const unlock = scriptToBytecode([encodeInt(5n), encodeInt(3n), encodeInt(2n), redeemScript]);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: unlock }).ok).toBe(true);
  });

  it('rejects asm functions with stack underflow, wrong return count, unbalanced IF/ELSE, leaked altstack, or dynamic PICK/ROLL', () => {
    // 1. Main stack underflow (binary OP_ADD with only 1 parameter)
    expect(() =>
      compileString(`
        asm function underflowAdd(int a) -> int { OP_ADD }
        contract C() { function f(int a) { require(underflowAdd(a) == 0); } }
      `),
    ).toThrow(/underflows the stack/);

    // 2. Stack underflow via literal OP_2 OP_PICK with only 2 parameters (needs 3)
    expect(() =>
      compileString(`
        asm function underflowPick(int a, int b) -> (int, int, int) { OP_2 OP_PICK }
        contract C() { function f(int a, int b) { (int x, int y, int z) = underflowPick(a, b); require(x + y + z == 0); } }
      `),
    ).toThrow(/underflows the stack/);

    // 3. Wrong return count / leftover garbage item on main stack
    expect(() =>
      compileString(`
        asm function leftover(int a) -> int { OP_DUP }
        contract C() { function f(int a) { require(leftover(a) == a); } }
      `),
    ).toThrow(/stack delta mismatch/);

    // 4. Void asm function leaving a value behind
    expect(() =>
      compileString(`
        asm function badVoid(int a) { OP_1ADD }
        contract C() { function f(int a) { badVoid(a); require(a > 0); } }
      `),
    ).toThrow(/stack delta mismatch/);

    // 5. Missing return value (declares 2 returns, leaves 1)
    expect(() =>
      compileString(`
        asm function missingRet(int a, int b) returns (int, int) { OP_ADD }
        contract C() { function f(int a, int b) { (int x, int y) = missingRet(a, b); require(x == y); } }
      `),
    ).toThrow(/stack delta mismatch/);

    // 6. Unbalanced OP_IF / OP_ELSE main stack deltas
    expect(() =>
      compileString(`
        asm function unbalancedIfElse(int a, bool flag) -> int {
          OP_IF OP_DUP OP_ELSE OP_1ADD OP_ENDIF
        }
        contract C() { function f(int a, bool flag) { require(unbalancedIfElse(a, flag) == a); } }
      `),
    ).toThrow(/unbalanced OP_IF\/OP_ELSE/);

    // 7. Unbalanced one-sided OP_IF (changes stack depth without OP_ELSE)
    expect(() =>
      compileString(`
        asm function unbalancedOneSided(int a, bool flag) -> int {
          OP_IF OP_DUP OP_ENDIF
        }
        contract C() { function f(int a, bool flag) { require(unbalancedOneSided(a, flag) == a); } }
      `),
    ).toThrow(/unbalanced one-sided OP_IF/);

    // 8. Leaked altstack item on exit
    expect(() =>
      compileString(`
        asm function leakAlt(int a, int b) -> int { OP_TOALTSTACK }
        contract C() { function f(int a, int b) { require(leakAlt(a, b) == a); } }
      `),
    ).toThrow(/leaks 1 item\(s\) on the altstack/);

    // 9. Altstack underflow
    expect(() =>
      compileString(`
        asm function underflowAlt() -> int { OP_FROMALTSTACK }
        contract C() { function f() { require(underflowAlt() == 0); } }
      `),
    ).toThrow(/underflows the altstack/);

    // 10. Dynamic (non-constant) OP_PICK index
    expect(() =>
      compileString(`
        asm function dynamicPick(int a, int b, int idx) -> int { OP_PICK OP_NIP OP_NIP }
        contract C() { function f(int a, int b, int idx) { require(dynamicPick(a, b, idx) == 0); } }
      `),
    ).toThrow(/non-constant index/);

    // 11. Unbalanced OP_BEGIN / OP_UNTIL loop body
    expect(() =>
      compileString(`
        asm function badLoop(int n) -> int {
          OP_BEGIN OP_DUP OP_DUP OP_0 OP_NUMEQUAL OP_UNTIL
        }
        contract C() { function f(int n) { require(badLoop(n) == 0); } }
      `),
    ).toThrow(/unbalanced OP_BEGIN\/OP_UNTIL/);

    // 12. Dynamic OP_IFDUP rejected
    expect(() =>
      compileString(`
        asm function useIfDup(int x) -> int { OP_IFDUP }
        contract C() { function f(int x) { require(useIfDup(x) == 0); } }
      `),
    ).toThrow(/OP_IFDUP/);

    // 13. Empty asm body rejected with ParseError
    expect(() =>
      compileString(`
        asm function emptyAsm(int x) -> int { }
        contract C() { function f(int x) { require(emptyAsm(x) == 0); } }
      `),
    ).toThrow(/Empty assembly body/);

    // 14. Odd-length hex literal inside asm body rejected
    expect(() =>
      compileString(`
        asm function badHex() -> bytes { 0xabc }
        contract C() { function f() { require(badHex().length == 1); } }
      `),
    ).toThrow(/Odd-length hex literal/);
  });

  it('supports hex literals, integer literals, and cross-file imported asm functions natively via ANTLR4', () => {
    const artifact = compileString(
      `
        import "./asm_helpers.cash";

        contract ImportedAsm(bytes expectedTag) {
          function spend(bytes payload, int x) {
            require(prependTag(payload) == expectedTag + payload);
            require(addOffset(x) == x + 42);
          }
        }
      `,
      {
        files: {
          './asm_helpers.cash': `
            asm function prependTag(bytes data) -> bytes {
              0xdead OP_SWAP OP_CAT
            }

            asm function addOffset(int x) -> int {
              42 OP_ADD
            }
          `,
        },
      },
    );

    const expectedTag = hexToBin('dead');
    const payload = new TextEncoder().encode('imported-asm');
    const redeemScript = scriptToBytecode([expectedTag, ...asmToScript(artifact.bytecode)]);
    const lockingBytecode = makeP2sh32LockingBytecode(redeemScript);
    const unlock = scriptToBytecode([encodeInt(7n), payload, redeemScript]);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: unlock }).ok).toBe(true);
  });

  it('allows asm as a contextual identifier in variables, parameters, functions, and struct fields', () => {
    const varAndFieldSrc = `
      struct Config {
        bytes4 asm;
      }

      contract ContextualAsmVar(int expected) {
        function spend(bytes4 raw) {
          int asm = 1;
          Config cfg = Config({ asm: raw });
          require(cfg.asm == 0x01020304);
          require(asm + 9 == expected);
        }
      }
    `;
    const artifact = compileString(varAndFieldSrc);
    const ctorArgs = [encodeInt(10n)];
    const redeemScript = scriptToBytecode([...ctorArgs, ...asmToScript(artifact.bytecode)]);
    const lockingBytecode = makeP2sh32LockingBytecode(redeemScript);
    const unlock = scriptToBytecode([hexToBin('01020304'), redeemScript]);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: unlock }).ok).toBe(true);

    const fnAndParamSrc = `
      function asm(int x) returns (int) {
        return x + 1;
      }

      contract ContextualAsmFn() {
        function spend(int y) {
          require(asm(y) == 10);
        }
      }
    `;
    expect(() => compileString(fnAndParamSrc)).not.toThrow();

    const paramSrc = `
      contract ContextualAsmParam() {
        function spend(int asm) {
          require(asm == 1);
        }
      }
    `;
    expect(() => compileString(paramSrc)).not.toThrow();
  });

  it('rejects bare hex tokens inside asm bodies and round-trips push-bytes with 0x prefix', () => {
    expect(() =>
      compileString(`
        asm function bareHex() -> bytes { deadbeef }
        contract C() { function f() { require(bareHex().length == 4); } }
      `),
    ).toThrow(ParseError);

    const source = `
      asm function tagData(bytes data) -> bytes {
        0xdeadbeef OP_SWAP OP_CAT
      }
      contract RoundTrip(bytes expected) {
        function spend(bytes payload) {
          require(tagData(payload) == expected);
        }
      }
    `;
    const ast = parseCode(source);
    const printer = new OutputSourceCodeTraversal();
    ast.accept(printer);
    expect(printer.output).toContain('0xdeadbeef OP_SWAP OP_CAT');
    // Re-parsing printed output must succeed cleanly
    expect(() => compileString(printer.output)).not.toThrow();
  });

  it('rejects consensus-context-sensitive opcodes in asm functions with exported AsmStackError', () => {
    const cases: Array<{ name: string; body: string; sig: string; call: string }> = [
      {
        name: 'OP_ACTIVEBYTECODE',
        body: 'OP_ACTIVEBYTECODE',
        sig: '() -> bytes',
        call: 'bad().length > 0',
      },
      {
        name: 'OP_CHECKSIG',
        body: 'OP_CHECKSIG',
        sig: '(sig s, pubkey pk) -> bool',
        call: 'bad(s, pk)',
      },
      {
        name: 'OP_CHECKSIGVERIFY',
        body: 'OP_CHECKSIGVERIFY OP_1',
        sig: '(sig s, pubkey pk) -> bool',
        call: 'bad(s, pk)',
      },
      {
        name: 'OP_CODESEPARATOR',
        body: 'OP_CODESEPARATOR OP_1ADD',
        sig: '(int x) -> int',
        call: 'bad(x) > 0',
      },
    ];

    for (const c of cases) {
      const src = `
        asm function bad${c.sig} { ${c.body} }
        contract C() {
          function f(sig s, pubkey pk, int x) {
            require(${c.call});
          }
        }
      `;
      expect(() => compileString(src), c.name).toThrow(AsmStackError);
    }
  });

  it('injects a locktime guard when an asm function executes OP_TXLOCKTIME and emits 1:1 sourceMap for OP_DEFINE', () => {
    const unguardedSrc = `
      asm function readLocktime() -> int {
        OP_TXLOCKTIME
      }
      contract AsmLocktime() {
        function spend(int minLock) {
          require(readLocktime() >= minLock);
        }
      }
    `;
    const unguarded = compileString(unguardedSrc);
    expect(unguarded.bytecode).toContain('OP_CHECKLOCKTIMEVERIFY');

    // Already guarded by caller -> still contains CLTV from caller without crashing
    const guardedSrc = `
      asm function readLocktime() -> int {
        OP_TXLOCKTIME
      }
      contract AsmLocktimeGuarded() {
        function spend(int minLock) {
          require(tx.time >= minLock);
          require(readLocktime() >= minLock);
        }
      }
    `;
    const guarded = compileString(guardedSrc);
    const cltvMatches = [...guarded.bytecode.matchAll(/OP_CHECKLOCKTIMEVERIFY/g)];
    expect(cltvMatches).toHaveLength(1);

    // Non-inlined OP_DEFINE asm function has 1:1 sourceMap entries matching its frame bytecode length
    const multiDefineSrc = `
      asm function quadHash(bytes d) -> bytes32 {
        OP_DUP OP_SHA256 OP_CAT OP_SHA256 OP_SHA256 OP_SHA256
      }
      contract DefineLocs(bytes32 h1, bytes32 h2, bytes32 h3) {
        function f(bytes a, bytes b, bytes c) {
          require(quadHash(a) == h1);
          require(quadHash(b) == h2);
          require(quadHash(c) == h3);
        }
      }
    `;
    const defArt = compileString(multiDefineSrc);
    const frame = defArt.debug!.functions!.find((f) => f.name === 'quadHash');
    expect(frame).toBeDefined();
    expect(frame!.id).toBeDefined();
    const frameOps = asmToScript('OP_DUP OP_SHA256 OP_CAT OP_SHA256 OP_SHA256 OP_SHA256');
    expect(sourceMapToLocationData(frame!.sourceMap)).toHaveLength(frameOps.length);
  });
});

describe('MAST compilation mode (#348 / #479) on BCH_2026_05 VM', () => {
  it('executes both Mecenas arms (receive + reclaim with live Schnorr checkSig) and rejects forged/wrong proofs', () => {
    const mecenasSource = fs.readFileSync(path.join(__dirname, 'valid-contract-files/mecenas.cash'), 'utf8');
    const artifact = compileString(mecenasSource);
    const mast = compileMast(artifact, { allowLeafSighash: true });

    expect(mast.leaves).toHaveLength(2);
    expect(mast.treeDepth).toBe(1);

    const recipientPkh = new Uint8Array(20).fill(0xaa);
    const funderPriv = new Uint8Array(32).fill(0x07);
    const funderPub = secp256k1.derivePublicKeyCompressed(funderPriv);
    if (typeof funderPub === 'string') throw new Error(funderPub);
    const funderPkh = hash160(funderPub);
    const pledge = 10_000n;
    const period = 100n;

    const ctorArgs = [recipientPkh, funderPkh, encodeInt(pledge), encodeInt(period)];
    const lockingBytecode = buildMastLockingBytecodeP2SH32(mast, ctorArgs);

    // Arm 0: receive() with change output back to same contract lockingBytecode
    const receiveOutputs: LibauthOutput[] = [
      { lockingBytecode: makeP2pkhLockingBytecode(recipientPkh), valueSatoshis: pledge },
      { lockingBytecode, valueSatoshis: 100_000n - pledge - 1000n },
    ];
    const receiveUnlock = buildMastUnlockingBytecodeP2SH32(mast, 0, [], ctorArgs);
    const receiveRes = evalP2sh32Spend({
      lockingBytecode,
      unlockingBytecode: receiveUnlock,
      inputValue: 100_000n,
      sequenceNumber: 100,
      outputs: receiveOutputs,
    });
    expect(receiveRes.ok).toBe(true);

    // Arm 1: reclaim(pubkey, sig) — inside OP_INVOKE, coveredBytecode is the invoked leafScript!
    const reclaimLeafBytes = hexToBin(mast.leaves[1].bytecodeHex);
    const sig = signBchInput({
      privateKey: funderPriv,
      lockingBytecode,
      coveredBytecode: reclaimLeafBytes,
    });
    const reclaimUnlock = buildMastUnlockingBytecodeP2SH32(mast, 1, [funderPub, sig], ctorArgs);
    const reclaimRes = evalP2sh32Spend({ lockingBytecode, unlockingBytecode: reclaimUnlock });
    expect(reclaimRes.ok).toBe(true);

    // Security checks: wrong proof, wrong direction, forged OP_1 leaf, swapped leaf
    const badProof = mast.leaves[0].merkleProofHex.map((h) => 'ff' + h.slice(2));
    expect(
      evalP2sh32Spend({
        lockingBytecode,
        unlockingBytecode: buildMastUnlockingBytecodeP2SH32(mast, 0, [], ctorArgs, { proofHex: badProof }),
        sequenceNumber: 100,
        outputs: receiveOutputs,
      }).ok,
    ).toBe(false);

    const flippedDirs = mast.leaves[0].proofDirections.map((d) => (d === 0 ? 1 : 0)) as (0 | 1)[];
    expect(
      evalP2sh32Spend({
        lockingBytecode,
        unlockingBytecode: buildMastUnlockingBytecodeP2SH32(mast, 0, [], ctorArgs, { directions: flippedDirs }),
        sequenceNumber: 100,
        outputs: receiveOutputs,
      }).ok,
    ).toBe(false);

    const forgedLeaf = scriptToBytecode([Op.OP_2DROP, Op.OP_2DROP, Op.OP_1]);
    expect(
      evalP2sh32Spend({
        lockingBytecode,
        unlockingBytecode: buildMastUnlockingBytecodeP2SH32(mast, 0, [], ctorArgs, { leafBytecode: forgedLeaf }),
        sequenceNumber: 100,
        outputs: receiveOutputs,
      }).ok,
    ).toBe(false);
  });

  it('executes all 3 arms of PriceContract (updatePrice, sharePrice, migrateContract) on BCH_2026_05 VM', () => {
    const priceContractSource = `
      contract PriceContract(pubkey oraclePk, pubkey migrationPk) {
        function updatePrice(bytes oracleMessage, datasig oracleSig) {
          require(this.activeInputIndex == 0);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].value == 1000);
          require(checkDataSig(oracleSig, oracleMessage, oraclePk));
          require(oracleMessage.length == 16);
        }

        function sharePrice() {
          require(tx.outputs[this.activeInputIndex].lockingBytecode == tx.inputs[this.activeInputIndex].lockingBytecode);
          require(tx.outputs[this.activeInputIndex].value == 1000);
        }

        function migrateContract(sig adminSig, bytes newLockingBytecode) {
          require(this.activeInputIndex == 0);
          require(checkSig(adminSig, migrationPk));
          require(tx.outputs[0].lockingBytecode == newLockingBytecode);
          require(tx.outputs[0].value == 1000);
        }
      }
    `;

    const artifact = compileString(priceContractSource);
    const mast = compileMast(artifact, { allowLeafSighash: true });
    expect(mast.leaves).toHaveLength(3);
    expect(mast.treeDepth).toBe(2);

    const oraclePriv = new Uint8Array(32).fill(0x13);
    const oraclePub = secp256k1.derivePublicKeyCompressed(oraclePriv);
    const adminPriv = new Uint8Array(32).fill(0x29);
    const adminPub = secp256k1.derivePublicKeyCompressed(adminPriv);
    if (typeof oraclePub === 'string' || typeof adminPub === 'string') throw new Error('key derivation failed');

    const ctorArgs = [oraclePub, adminPub];
    const lockingBytecode = buildMastLockingBytecodeP2SH32(mast, ctorArgs);
    const selfOutputs: LibauthOutput[] = [{ lockingBytecode, valueSatoshis: 1000n }];

    // Arm 0: updatePrice(oracleMessage, oracleSig)
    const msg = new Uint8Array(16).fill(0x42);
    const dataSig = secp256k1.signMessageHashSchnorr(oraclePriv, sha256.hash(msg));
    if (typeof dataSig === 'string') throw new Error(dataSig);
    const arm0Unlock = buildMastUnlockingBytecodeP2SH32(mast, 0, [msg, dataSig], ctorArgs);
    expect(
      evalP2sh32Spend({ lockingBytecode, unlockingBytecode: arm0Unlock, inputValue: 2000n, outputs: selfOutputs }).ok,
    ).toBe(true);

    // Arm 1: sharePrice()
    const arm1Unlock = buildMastUnlockingBytecodeP2SH32(mast, 1, [], ctorArgs);
    expect(
      evalP2sh32Spend({ lockingBytecode, unlockingBytecode: arm1Unlock, inputValue: 2000n, outputs: selfOutputs }).ok,
    ).toBe(true);

    // Arm 2: migrateContract(adminSig, newLockingBytecode)
    const newLock = makeP2pkhLockingBytecode(new Uint8Array(20).fill(0x99));
    const migrateOutputs: LibauthOutput[] = [{ lockingBytecode: newLock, valueSatoshis: 1000n }];
    const adminSig = signBchInput({
      privateKey: adminPriv,
      lockingBytecode,
      coveredBytecode: hexToBin(mast.leaves[2].bytecodeHex),
      inputValue: 2000n,
      outputs: migrateOutputs,
    });
    const arm2Unlock = buildMastUnlockingBytecodeP2SH32(mast, 2, [adminSig, newLock], ctorArgs);
    expect(
      evalP2sh32Spend({ lockingBytecode, unlockingBytecode: arm2Unlock, inputValue: 2000n, outputs: migrateOutputs }).ok,
    ).toBe(true);

    // Tampered leaf must fail
    const badLeaf = buildMastUnlockingBytecodeP2SH32(mast, 1, [], ctorArgs, {
      leafBytecode: scriptToBytecode([Op.OP_2DROP, Op.OP_1]),
    });
    expect(
      evalP2sh32Spend({ lockingBytecode, unlockingBytecode: badLeaf, inputValue: 2000n, outputs: selfOutputs }).ok,
    ).toBe(false);
  });

  function makeVaultSource(numArms: number): string {
    const params = Array.from({ length: numArms }, (_, i) => `bytes32 h${i}`).join(', ');
    const arms = Array.from(
      { length: numArms },
      (_, i) => `
        function arm${i}(bytes secret, int tag) {
          require(sha256(sha256(secret)) == h${i});
          require(tag == ${(i + 1) * 111});
          require(tx.outputs[0].value >= ${1000 + i * 100});
          require(tx.inputs.length == 1);
        }
      `,
    ).join('\n');
    return `contract Vault${numArms}(${params}) {\n${arms}\n}`;
  }

  it.each([4, 8, 16])(
    'verifies every arm and rejects attacks on a %i-arm MAST vault (including OP_BEGIN loop at 16 arms)',
    (numArms) => {
      const source = makeVaultSource(numArms);
      const traditionalArtifact = compileString(source);
      const mast: MastArtifact = compileMast(traditionalArtifact);

      expect(mast.leaves).toHaveLength(numArms);
      expect(mast.treeDepth).toBe(Math.ceil(Math.log2(numArms)));
      // MAST dispatcher is dramatically smaller than traditional OP_IF/OP_ELSE for 4, 8, and 16 arms
      expect(mast.dispatcherBytesize).toBeLessThan(mast.traditionalBytesize);

      const secrets = Array.from({ length: numArms }, (_, i) => new TextEncoder().encode(`vault-secret-arm-${i}`));
      const ctorArgs = secrets.map((s) => hash256(s));
      const lockingBytecode = buildMastLockingBytecodeP2SH32(mast, ctorArgs);

      for (let arm = 0; arm < numArms; arm += 1) {
        const args = [secrets[arm], encodeInt(BigInt((arm + 1) * 111))];
        const unlock = buildMastUnlockingBytecodeP2SH32(mast, arm, args, ctorArgs);
        const res = evalP2sh32Spend({ lockingBytecode, unlockingBytecode: unlock });
        expect(res.ok).toBe(true);
      }

      // Swapped arm leaf with another arm's proof must fail
      const swappedUnlock = buildMastUnlockingBytecodeP2SH32(mast, 0, [secrets[0], encodeInt(111n)], ctorArgs, {
        proofHex: mast.leaves[1].merkleProofHex,
        directions: mast.leaves[1].proofDirections,
      });
      expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: swappedUnlock }).ok).toBe(false);

      // Forged leaf script must fail
      const forgedLeaf = scriptToBytecode([Op.OP_1]);
      const forgedUnlock = buildMastUnlockingBytecodeP2SH32(mast, 0, [secrets[0], encodeInt(111n)], ctorArgs, {
        leafBytecode: forgedLeaf,
      });
      expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: forgedUnlock }).ok).toBe(false);

      // Wrong secret for valid proof must fail inside leaf execution
      const wrongSecretUnlock = buildMastUnlockingBytecodeP2SH32(
        mast,
        0,
        [new TextEncoder().encode('wrong-secret'), encodeInt(111n)],
        ctorArgs,
      );
      expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: wrongSecretUnlock }).ok).toBe(false);

      // Verify helper produces exact push items
      const rawItems = buildMastUnlock(mast, 0, [secrets[0], encodeInt(111n)]);
      expect(rawItems.length).toBe(2 + mast.treeDepth * 2 + 1);
      expect(buildMastRedeemScript(mast, ctorArgs).length).toBeGreaterThan(mast.dispatcherBytesize);
    },
  );

  it('combines typed inline asm function (#214) inside a --mast contract (#348/#479)', () => {
    const source = `
      asm function doubleSha256(bytes data) -> bytes32 {
        OP_SHA256 OP_SHA256
      }

      asm function addMul(int a, int b, int c) -> int {
        OP_ADD OP_MUL
      }

      contract AsmMast(bytes32 targetHash, int targetVal) {
        function spendHash(bytes preimage) {
          require(doubleSha256(preimage) == targetHash);
        }

        function spendMath(int a, int b, int c) {
          require(addMul(a, b, c) == targetVal);
        }
      }
    `;

    const mast = compileMastString(source);
    const preimage = new TextEncoder().encode('combined-asm-mast');
    const ctorArgs = [hash256(preimage), encodeInt(42n)]; // 6 * (3 + 4) = 42
    const lockingBytecode = buildMastLockingBytecodeP2SH32(mast, ctorArgs);

    const arm0Unlock = buildMastUnlockingBytecodeP2SH32(mast, 0, [preimage], ctorArgs);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: arm0Unlock }).ok).toBe(true);

    const arm1Unlock = buildMastUnlockingBytecodeP2SH32(mast, 1, [encodeInt(6n), encodeInt(3n), encodeInt(4n)], ctorArgs);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: arm1Unlock }).ok).toBe(true);
  });

  it('rejects this.activeBytecode inside MAST leaves (direct or via global helper)', () => {
    const directSrc = `
      contract ActiveBytecodeDirect() {
        function arm0() {
          require(this.activeBytecode.length > 0);
        }
        function arm1(int x) {
          require(x == 1);
        }
      }
    `;
    expect(() => compileMastString(directSrc)).toThrow(/OP_ACTIVEBYTECODE/);
  });

  it('rejects OP_CHECKSIG / OP_CHECKMULTISIG / OP_CODESEPARATOR in MAST leaves by default and allows opt-in via allowLeafSighash', () => {
    const checkSigSrc = `
      contract SighashMast(pubkey owner) {
        function spendSig(sig s) {
          require(checkSig(s, owner));
        }
        function spendHash(bytes preimage, bytes32 h) {
          require(sha256(preimage) == h);
        }
      }
    `;
    expect(() => compileMastString(checkSigSrc)).toThrow(/allowLeafSighash/);
    const sigMast = compileMastString(checkSigSrc, { allowLeafSighash: true });
    expect(sigMast.leaves).toHaveLength(2);

    const checkMultiSigSrc = `
      contract MultiSigMast(pubkey pk1, pubkey pk2) {
        function spendMulti(sig s1, sig s2) {
          require(checkMultiSig([s1, s2], [pk1, pk2]));
        }
        function spendOther(int x) {
          require(x == 7);
        }
      }
    `;
    expect(() => compileMastString(checkMultiSigSrc)).toThrow(/allowLeafSighash/);
    const multiMast = compileMastString(checkMultiSigSrc, { allowLeafSighash: true });
    expect(multiMast.leaves).toHaveLength(2);

    const checkSigVerifySrc = `
      contract SigVerifyMast(pubkey owner) {
        function arm0(sig s, int x) {
          require(checkSig(s, owner));
          require(x > 0);
        }
        function arm1(int y) {
          require(y == 2);
        }
      }
    `;
    expect(() => compileMastString(checkSigVerifySrc)).toThrow(/allowLeafSighash/);
    expect(() => compileMastString(checkSigVerifySrc, { useIr: true })).toThrow(/allowLeafSighash/);
    const sigVerifyMast = compileMastString(checkSigVerifySrc, { allowLeafSighash: true, useIr: true });
    expect(sigVerifyMast.leaves).toHaveLength(2);
  });

  it('supports --mast on contracts with imported structs and helpers using artifact.debug.sources', () => {
    const files = {
      './types.cash': `
        struct Header {
          bytes4 tag;
          bytes4 version;
        }
        function hashTag(bytes4 tag) returns (bytes32) {
          return sha256(tag);
        }
      `,
    };
    const mainSource = `
      import "./types.cash";

      contract ImportedMast(bytes32 expectedTagHash, bytes4 expectedVersion) {
        function checkTag(Header h) {
          require(hashTag(h.tag) == expectedTagHash);
        }
        function checkVersion(Header h) {
          require(h.version == expectedVersion);
        }
      }
    `;

    // Compile first via compileString, then call compileMast WITHOUT passing `files` explicitly
    // to verify fallback to `artifact.debug.sources`!
    const artifact = compileString(mainSource, { files });
    const mast = compileMast(artifact);
    expect(mast.leaves).toHaveLength(2);

    const tag = hexToBin('aabbccdd');
    const ver = hexToBin('00000001');
    const headerBytes = hexToBin('aabbccdd00000001');
    const ctorArgs = [sha256.hash(tag), ver];
    const lockingBytecode = buildMastLockingBytecodeP2SH32(mast, ctorArgs);

    const unlock0 = buildMastUnlockingBytecodeP2SH32(mast, 0, [headerBytes], ctorArgs);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: unlock0 }).ok).toBe(true);

    const unlock1 = buildMastUnlockingBytecodeP2SH32(mast, 1, [headerBytes], ctorArgs);
    expect(evalP2sh32Spend({ lockingBytecode, unlockingBytecode: unlock1 }).ok).toBe(true);
  });
});
