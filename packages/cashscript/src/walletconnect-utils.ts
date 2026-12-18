import {
  type LibauthOutput,
  isContractUnlocker,
  isPlaceholderUnlocker,
  type PlaceholderP2PKHUnlocker,
  type PlaceholderUnlocker,
  type UnlockableUtxo,
  type Unlocker,
} from './interfaces.js';
import { PLACEHOLDER_P2PKH_UNLOCKING_SIZE } from './constants.js';
import { type AbiFunction, type Artifact } from '@cashscript/utils';
import {
  binToHex,
  cashAddressToLockingBytecode,
  hexToBin,
  isHex,
  type Input,
  type TransactionCommon,
} from '@bitauth/libauth';

// Wallet Connect interfaces according to the spec
// see https://github.com/mainnet-pat/wc2-bch-bcr

export interface WcTransactionOptions {
  broadcast?: boolean;
  userPrompt?: string;
}

export interface WcTransactionObject {
  transaction: TransactionCommon; // spec also allows for a tx hex string but we use the libauth transaction object
  sourceOutputs: WcSourceOutput[];
  broadcast?: boolean;
  userPrompt?: string;
}

export type WcSourceOutput = Input & LibauthOutput & WcContractInfo;

export interface WcContractInfo {
  contract?: {
    abiFunction: AbiFunction;
    redeemScript: Uint8Array;
    artifact: Partial<Artifact>;
  };
}

export function getWcContractInfo(input: UnlockableUtxo): WcContractInfo | {} {
  // If the input does not have a contract unlocker, return an empty object
  if (!isContractUnlocker(input.unlocker)) return {};
  const contract = input.unlocker.contract;
  const abiFunctionName = input.unlocker.abiFunction?.name;
  const abiFunction = contract.artifact.abi.find((abi) => abi.name === abiFunctionName);
  if (!abiFunction) {
    throw new Error(`ABI function ${abiFunctionName} not found in contract artifact`);
  }
  const wcContractObj: WcContractInfo = {
    contract: {
      abiFunction: abiFunction,
      redeemScript: hexToBin(contract.bytecode),
      artifact: contract.artifact,
    },
  };
  return wcContractObj;
}

/**
 * A zero-filled 65-byte Schnorr signature placeholder. Used when building a WalletConnect
 * transaction object where the final signature will be supplied by the connected wallet, so the
 * transaction can be assembled and size-estimated beforehand.
 *
 * @returns A 65-byte `Uint8Array` filled with zeros.
 */
export const placeholderSignature = (): Uint8Array => Uint8Array.from(Array(65));

/**
 * A zero-filled 33-byte compressed public key placeholder. Used when building a WalletConnect
 * transaction object where the actual public key will be filled in by the connected wallet.
 *
 * @returns A 33-byte `Uint8Array` filled with zeros.
 */
export const placeholderPublicKey = (): Uint8Array => Uint8Array.from(Array(33));

/**
 * Create a placeholder P2PKH `Unlocker` for the provided user address. The returned unlocker
 * generates an empty unlocking bytecode and is flagged as `placeholder: true`, which is useful
 * when building a transaction object for WalletConnect signing where the final signing is
 * performed by the connected wallet.
 *
 * @param userAddress - The user's CashAddress that will eventually sign the input.
 * @returns A placeholder unlocker that can be passed to `TransactionBuilder.addInput`.
 * @throws If `userAddress` is not a valid CashAddress.
 */
export const placeholderP2PKHUnlocker = (userAddress: string): PlaceholderP2PKHUnlocker => {
  const decodeAddressResult = cashAddressToLockingBytecode(userAddress);

  if (typeof decodeAddressResult === 'string') {
    throw new Error(`Invalid address: ${decodeAddressResult}`);
  }

  return {
    generateUnlockingBytecode: () => Uint8Array.from(Array(0)),
    placeholder: true,
    address: userAddress,
    lockingBytecode: binToHex(decodeAddressResult.bytecode),
    unlockingBytecodeSize: PLACEHOLDER_P2PKH_UNLOCKING_SIZE,
  };
};

/**
 * Type guard that checks whether a value is a `PlaceholderP2PKHUnlocker` (as created by
 * `placeholderP2PKHUnlocker`), returning `false` for generic `PlaceholderUnlocker` instances and
 * non-placeholder unlockers.
 */
export function isPlaceholderP2PKHUnlocker(unlocker: unknown): unlocker is PlaceholderP2PKHUnlocker {
  if (typeof unlocker !== 'object' || unlocker === null) return false;
  if (!isPlaceholderUnlocker(unlocker as Unlocker)) return false;
  const candidate = unlocker as Partial<PlaceholderP2PKHUnlocker>;
  return (
    candidate.placeholder === true &&
    typeof candidate.generateUnlockingBytecode === 'function' &&
    typeof candidate.lockingBytecode === 'string' &&
    typeof candidate.address === 'string' &&
    typeof candidate.unlockingBytecodeSize === 'number'
  );
}

/**
 * Create a generic placeholder `Unlocker` for any locking bytecode and expected signed unlocking
 * bytecode size (in bytes). Useful when building transactions whose inputs will be signed
 * externally with a non-P2PKH script of known final size.
 *
 * @param lockingBytecode - Locking bytecode of the UTXO as a hex string or `Uint8Array`.
 * @param unlockingBytecodeSize - Expected byte length of the final unlocking script.
 * @returns A placeholder unlocker that can be passed to `TransactionBuilder.addInput`.
 * @throws If `lockingBytecode` is not valid even-length hex or `unlockingBytecodeSize` is not a
 *   non-negative integer.
 */
export const placeholderUnlocker = (
  lockingBytecode: string | Uint8Array,
  unlockingBytecodeSize: number,
): PlaceholderUnlocker => {
  if (typeof lockingBytecode === 'string' && !isHex(lockingBytecode)) {
    throw new Error(`Invalid locking bytecode hex: '${lockingBytecode}'`);
  }

  if (!Number.isSafeInteger(unlockingBytecodeSize) || unlockingBytecodeSize < 0) {
    throw new Error(`unlockingBytecodeSize must be a non-negative safe integer, got ${unlockingBytecodeSize}`);
  }

  return {
    generateUnlockingBytecode: () => new Uint8Array(),
    placeholder: true,
    lockingBytecode: typeof lockingBytecode === 'string' ? lockingBytecode : binToHex(lockingBytecode),
    unlockingBytecodeSize,
  };
};
