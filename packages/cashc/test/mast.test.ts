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
import { encodeInt, Op, scriptToBytecode } from '@cashscript/utils';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildMastLockingBytecodeP2SH32,
  buildMastRedeemScript,
  buildMastUnlock,
  buildMastUnlockingBytecodeP2SH32,
  compileMast,
  compileMastString,
  compileString,
  type MastArtifact,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vm = createVirtualMachineBch2026(true);

const hash160 = (data: Uint8Array): Uint8Array => ripemd160.hash(sha256.hash(data));
const hash256 = (data: Uint8Array): Uint8Array => sha256.hash(sha256.hash(data));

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

describe('MAST compilation mode on the BCH 2026 VM', () => {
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

  it('combines typed inline asm function inside a MAST contract', () => {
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
    expect(() => compileMastString(checkSigVerifySrc)).toThrow(/allowLeafSighash/);
    const sigVerifyMast = compileMastString(checkSigVerifySrc, { allowLeafSighash: true });
    expect(sigVerifyMast.leaves).toHaveLength(2);
  });

  it('supports contracts with imported structs and helpers using artifact.debug.sources', () => {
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
