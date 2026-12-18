import { binToHex, decodeTransaction, hexToBin, isHex, Transaction as LibauthTransaction } from '@bitauth/libauth';
import { hash256, Op } from '@cashscript/utils';
import { Output, SpendableUtxo, TokenDetails, Utxo } from './interfaces.js';
import { InsufficientFundsError } from './Errors.js';
import { isFungibleTokenUtxo, isNonTokenUtxo, libauthOutputToSpendableUtxo } from './utils.js';

/**
 * Result of `gatherBchUtxos` and `gatherFungibleTokenUtxos`: the selected UTXOs and the total
 * amount they cover (satoshis for BCH, token amount for fungible tokens).
 */
export interface GatherUtxosResult<U extends Utxo = Utxo> {
  utxos: U[];
  totalAmount: bigint;
}

/**
 * Optional fee-awareness settings for `gatherBchUtxos`.
 */
export interface GatherBchUtxosOptions {
  /** Fixed base fee in satoshis added to the initial target amount. Defaults to `0n`. */
  baseFee?: bigint;
  /** Additional fee in satoshis incurred per selected input. UTXOs with `satoshis <= feePerInput` are skipped. Defaults to `0n`. */
  feePerInput?: bigint;
}

export interface ContinueOutputNftOverride {
  capability?: 'none' | 'mutable' | 'minting';
  commitment?: string;
}

export interface ContinueOutputTokenOverride {
  category?: string;
  amount?: bigint;
  nft?: ContinueOutputNftOverride | null;
}

export interface ContinueOutputOverrides {
  /** Override the output destination. Defaults to `hexToBin(utxo.lockingBytecode)`. */
  to?: string | Uint8Array;
  /** Override the output satoshi amount. Defaults to `utxo.satoshis`. */
  amount?: bigint;
  /**
   * Override or patch the UTXO's token details:
   * - omitted / `undefined`: preserve a deep clone of `utxo.token`
   * - `null`: remove all tokens from the output
   * - object: replace or partially patch `category`, `amount`, and `nft` (`nft: null` removes the NFT).
   *   On a tokenless UTXO, providing `category` attaches a new token (`amount` defaults to `0n`).
   */
  token?: ContinueOutputTokenOverride | null;
}

/**
 * Build a covenant continuation `Output` from an existing `SpendableUtxo`, defaulting to the same
 * locking bytecode, satoshi amount, and deep-cloned token details while allowing selective overrides.
 *
 * When the resulting token has `amount === 0n` and no NFT, `token` is omitted from the returned output.
 *
 * @param utxo - The input UTXO being continued. Never mutated.
 * @param overrides - Optional overrides for `to`, `amount`, and `token` (including partial token/NFT patches).
 * @returns A fresh `Output` ready to pass to `TransactionBuilder.addOutput`.
 * @throws If `overrides.to` is omitted and `utxo.lockingBytecode` is missing or invalid hex, or if
 *   patching token/NFT fields that do not exist on `utxo` without providing the required fields.
 */
export function continueOutput(utxo: SpendableUtxo, overrides?: ContinueOutputOverrides): Output {
  const to = resolveContinuationDestination(utxo, overrides?.to);
  const amount = overrides?.amount ?? utxo.satoshis;
  const token = resolveContinuationToken(utxo.token, overrides?.token);

  return token ? { to, amount, token } : { to, amount };
}

function resolveContinuationDestination(utxo: SpendableUtxo, overrideTo?: string | Uint8Array): string | Uint8Array {
  if (overrideTo !== undefined) return overrideTo;

  if (!utxo.lockingBytecode || typeof utxo.lockingBytecode !== 'string') {
    throw new Error('Cannot build continuation output: UTXO is missing lockingBytecode');
  }

  if (!isHex(utxo.lockingBytecode)) {
    throw new Error(`Cannot build continuation output: UTXO has invalid lockingBytecode hex '${utxo.lockingBytecode}'`);
  }

  return hexToBin(utxo.lockingBytecode);
}

function resolveContinuationToken(
  baseToken: TokenDetails | undefined,
  overrideToken: ContinueOutputTokenOverride | null | undefined,
): TokenDetails | undefined {
  if (overrideToken === null) return undefined;

  if (overrideToken === undefined) {
    if (!baseToken) return undefined;
    const cloned: TokenDetails = {
      category: baseToken.category,
      amount: baseToken.amount,
      ...(baseToken.nft ? { nft: { ...baseToken.nft } } : {}),
    };
    return cloned.amount === 0n && !cloned.nft ? undefined : cloned;
  }

  const category = overrideToken.category ?? baseToken?.category;
  if (!category) {
    throw new Error("Cannot patch token fields on a UTXO without a token; provide a non-empty 'category'");
  }

  const amount = overrideToken.amount ?? baseToken?.amount ?? 0n;
  const nft = resolveContinuationNft(baseToken?.nft, overrideToken.nft);

  if (amount === 0n && !nft) return undefined;

  return nft ? { category, amount, nft } : { category, amount };
}

function resolveContinuationNft(
  baseNft: TokenDetails['nft'],
  overrideNft: ContinueOutputNftOverride | null | undefined,
): TokenDetails['nft'] {
  if (overrideNft === null) return undefined;
  if (overrideNft === undefined) return baseNft ? { ...baseNft } : undefined;

  const capability = overrideNft.capability ?? baseNft?.capability;
  const commitment = overrideNft.commitment ?? baseNft?.commitment;

  if (capability === undefined || commitment === undefined) {
    throw new Error("Cannot patch NFT fields on a UTXO without an NFT; provide both 'capability' and 'commitment'");
  }

  return { capability, commitment };
}

/**
 * Select non-token UTXOs from the provided list, largest-first, until the requested amount of
 * satoshis (plus optional `baseFee` and per-input `feePerInput`) is covered.
 *
 * @param utxos - UTXOs to choose from. Token UTXOs (and uneconomical UTXOs with `satoshis <= feePerInput`
 *   when `feePerInput > 0n`) are ignored.
 * @param amount - The minimum total satoshis (excluding fees) that the selected UTXOs must cover.
 * @param options - Optional fee-awareness settings (`baseFee` and `feePerInput`).
 * @returns The selected UTXOs and their cumulative satoshi amount.
 * @throws If `baseFee` or `feePerInput` is negative, or if the available non-token UTXOs do not cover
 *   the requested amount plus fees.
 */
export function gatherBchUtxos<U extends Utxo>(
  utxos: U[],
  amount: bigint,
  options?: GatherBchUtxosOptions,
): GatherUtxosResult<U> {
  const baseFee = options?.baseFee ?? 0n;
  const feePerInput = options?.feePerInput ?? 0n;

  if (baseFee < 0n) {
    throw new Error(`baseFee must be non-negative, got ${baseFee}`);
  }
  if (feePerInput < 0n) {
    throw new Error(`feePerInput must be non-negative, got ${feePerInput}`);
  }

  const sortedBchUtxos = utxos
    .filter((utxo) => isNonTokenUtxo(utxo) && (feePerInput === 0n || utxo.satoshis > feePerInput))
    .toSorted((a, b) => compareBigIntDesc(a.satoshis, b.satoshis));

  const targetUtxos: U[] = [];
  let total = 0n;
  let required = amount + baseFee;

  for (const utxo of sortedBchUtxos) {
    if (total >= required) break;
    total += utxo.satoshis;
    required += feePerInput;
    targetUtxos.push(utxo);
  }

  if (total < required) {
    throw new InsufficientFundsError(required, total);
  }

  return { utxos: targetUtxos, totalAmount: total };
}

/**
 * Select fungible token UTXOs (for a specific token category) from the provided list,
 * largest-first, until the requested token amount is covered. NFT UTXOs are ignored.
 *
 * @param utxos - UTXOs to choose from.
 * @param tokenCategory - The hex-encoded token category to filter on.
 * @param amount - The minimum total token amount that the selected UTXOs must cover.
 * @returns The selected UTXOs and their cumulative token amount.
 * @throws If the available fungible token UTXOs do not cover the requested amount.
 */
export function gatherFungibleTokenUtxos<U extends Utxo>(
  utxos: U[],
  tokenCategory: string,
  amount: bigint,
): GatherUtxosResult<U> {
  const sortedTokenUtxos = utxos
    .filter((utxo) => isFungibleTokenUtxo(utxo) && utxo.token!.category.toLowerCase() === tokenCategory.toLowerCase())
    .toSorted((a, b) => compareBigIntDesc(a.token!.amount, b.token!.amount));

  const targetUtxos: U[] = [];
  let total = 0n;

  for (const utxo of sortedTokenUtxos) {
    if (total >= amount) break;
    total += utxo.token!.amount;
    targetUtxos.push(utxo);
  }

  if (total < amount) {
    throw new InsufficientFundsError(amount, total, tokenCategory);
  }

  return { utxos: targetUtxos, totalAmount: total };
}

/**
 * Compute the transaction ID (lowercase hex, display byte order) of an encoded transaction.
 *
 * @param tx - The raw transaction as a hex string or `Uint8Array` (e.g. from `TransactionBuilder.build()`).
 * @returns The transaction ID as a 64-character hex string.
 * @throws If `tx` is not a valid encoded transaction.
 */
export function toTxid(tx: string | Uint8Array): string {
  const { bytes } = parseRawTransaction(tx);
  return binToHex(hash256(bytes).reverse());
}

/**
 * Extract the spendable outputs of an encoded transaction as `SpendableUtxo` objects (with the
 * computed `txid`, original `vout`, `satoshis`, `lockingBytecode`, and optional `token`).
 * Unspendable `OP_RETURN` outputs are excluded while preserving the original `vout` indices of
 * remaining outputs. Useful for chaining transactions before broadcast or spending outputs from
 * externally signed or fetched transactions.
 *
 * @param tx - The raw transaction as a hex string or `Uint8Array` (e.g. from `TransactionBuilder.build()`).
 * @returns The spendable outputs as `SpendableUtxo` objects.
 * @throws If `tx` is not a valid encoded transaction.
 */
export function getOutputsAsUtxos(tx: string | Uint8Array): SpendableUtxo[] {
  const { transaction, bytes } = parseRawTransaction(tx);
  const txid = binToHex(hash256(bytes).reverse());

  return transaction.outputs.flatMap((output, vout) =>
    output.lockingBytecode[0] === Op.OP_RETURN ? [] : [libauthOutputToSpendableUtxo(output, txid, vout)],
  );
}

function parseRawTransaction(tx: string | Uint8Array): { transaction: LibauthTransaction; bytes: Uint8Array } {
  if (typeof tx === 'string' && !isHex(tx)) {
    throw new Error('Invalid transaction hex');
  }

  const bytes = typeof tx === 'string' ? hexToBin(tx) : tx;
  const decoded = decodeTransaction(bytes);
  if (typeof decoded === 'string') {
    throw new Error(`Invalid transaction: ${decoded}`);
  }

  return { transaction: decoded, bytes };
}

function compareBigIntDesc(a: bigint, b: bigint): number {
  if (b > a) return 1;
  if (b < a) return -1;
  return 0;
}
