import {
  bigIntToCompactUint,
  binToHex,
  decodeCashAddress,
  decodeTransaction,
  encodeTransaction,
  hexToBin,
  isHex,
  Transaction as LibauthTransaction,
} from '@bitauth/libauth';
import { hash256, Op } from '@cashscript/utils';
import { LOCKTIME_SIZE, VERSION_SIZE } from './constants.js';
import { Network, Output, SpendableUtxo, TokenDetails, Unlocker, Utxo } from './interfaces.js';
import { InsufficientFundsError } from './Errors.js';
import type NetworkProvider from './network/NetworkProvider.js';
import { TransactionBuilder } from './TransactionBuilder.js';
import {
  addressToLockScript,
  calculateDust,
  cashScriptOutputToLibauthOutput,
  getInputSize,
  getOutputSize,
  isFungibleTokenUtxo,
  isNonTokenUtxo,
  libauthOutputToSpendableUtxo,
} from './utils.js';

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

export interface GenesisCategoryPrepOptions<K extends string = string> {
  /** Available funding UTXOs. Token UTXOs are strictly ignored (`isNonTokenUtxo`). */
  utxos: Utxo[];
  /** Unlocker for the funding UTXOs (works with SignatureTemplate, P2SH multisig, or any custom Unlocker). */
  unlocker: Unlocker;
  /** Destination CashAddress or raw locking bytecode for the prepared `vout: 0` pre-genesis UTXOs and change. */
  fundingAddress: string | Uint8Array;
  /** Map of logical category names to required satoshi amounts on each resulting `vout: 0` pre-genesis UTXO. */
  categories: Record<K, bigint>;
  /** Fee rate in satoshis per byte (defaults to `1n`, must be `>= 1n`). */
  feePerByte?: bigint;
  /** Optional explicit network for `TransactionBuilder` validation (defaults to `Network.MAINNET` or inferred from `fundingAddress` prefix). */
  network?: Network;
}

export interface PreparedGenesisCategory {
  /** Display-order (big-endian) 64-char lowercase hex category ID (`=== utxo.txid`). */
  category: string;
  /** Ready-to-spend pre-genesis UTXO guaranteed to have `vout === 0`, `token === undefined`, and `satoshis === requested`. */
  utxo: SpendableUtxo;
}

export interface GenesisCategoryPrepResult<K extends string = string> {
  /** Ordered raw transaction hexes to broadcast (max unconfirmed ancestor depth = 2 for any N). */
  transactions: string[];
  /** Prepared pre-genesis `vout: 0` UTXOs keyed by logical category name. */
  categories: Record<K, PreparedGenesisCategory>;
  /** Remaining BCH change UTXO, if change met the dust threshold; omitted when change was absorbed into fees. */
  changeUtxo?: SpendableUtxo;
}

const DEFAULT_PREP_SEQUENCE = 0xfffffffe;
const MAX_PREP_FEE_ITERATIONS = 5;

/**
 * Pure, offline builder that prepares `N` independent CashTokens pre-genesis `vout: 0` UTXOs
 * using a depth-2 fan-out topology (1 fan-out transaction + `N - 1` parallel 1-in-1-out
 * self-transfers). No transactions are broadcast; callers receive the ordered raw hex
 * transactions, the ready-to-spend `vout: 0` UTXOs keyed by category name, and optional change.
 *
 * @param options - Funding UTXOs, unlocker, destination address/script, category amounts, and optional fee/network settings.
 * @returns Ordered raw transaction hexes, prepared pre-genesis `vout: 0` UTXOs, and optional change UTXO.
 * @throws If `categories` is empty, `feePerByte < 1n`, any requested amount is below dust, or BCH funds are insufficient.
 */
export function buildGenesisCategoryPrepTxs<K extends string>(
  options: GenesisCategoryPrepOptions<K>,
): GenesisCategoryPrepResult<K> {
  const { utxos, unlocker, fundingAddress, categories } = options;
  const feePerByte = options.feePerByte ?? 1n;

  if (feePerByte < 1n) {
    throw new Error(`feePerByte must be at least 1n, got ${feePerByte}`);
  }

  const entries = Object.entries(categories) as Array<[K, bigint]>;
  if (entries.length === 0) {
    throw new Error('categories must contain at least one entry');
  }

  const fundingLockingBytecodeHex = resolveFundingLockingBytecodeHex(fundingAddress);
  const network = resolvePrepNetwork(fundingAddress, options.network);
  const provider = createOfflineProvider(network);
  const dustLimit = calculateDust({ to: fundingAddress, amount: 0n });

  for (const [name, amount] of entries) {
    if (amount < dustLimit) {
      throw new Error(`Requested amount ${amount} for category '${name}' is below the dust limit (${dustLimit} satoshis)`);
    }
  }

  const spendableBchUtxos: SpendableUtxo[] = utxos.filter(isNonTokenUtxo).map((utxo) => ({
    ...utxo,
    lockingBytecode: utxo.lockingBytecode ?? fundingLockingBytecodeHex,
  }));

  let hop2Fee =
    entries.length > 1
      ? estimateHop2Fee(provider, fundingAddress, fundingLockingBytecodeHex, unlocker, entries, feePerByte)
      : 0n;

  for (let attempt = 0; attempt < MAX_PREP_FEE_ITERATIONS; attempt += 1) {
    const hop1FixedOutputs = buildHop1FixedOutputs(entries, fundingAddress, hop2Fee);

    const { hop1Hex, hasChange } = buildHop1Transaction({
      provider,
      spendableBchUtxos,
      unlocker,
      fundingAddress,
      fixedOutputs: hop1FixedOutputs,
      dustLimit,
      feePerByte,
    });

    const hop1Outputs = getOutputsAsUtxos(hop1Hex);
    const hop2Result = buildHop2Transactions({
      provider,
      unlocker,
      fundingAddress,
      entries,
      hop1Outputs,
      feePerByte,
    });

    if (hop2Result.requiredFeeIncrease !== undefined) {
      hop2Fee = hop2Result.requiredFeeIncrease;
      continue;
    }

    const preparedCategories = {
      [entries[0][0]]: { category: hop1Outputs[0].txid, utxo: hop1Outputs[0] },
      ...hop2Result.preparedCategories,
    } as Record<K, PreparedGenesisCategory>;

    assertPreparedCategoryInvariants(entries, preparedCategories);

    const transactions = [hop1Hex, ...hop2Result.transactions];
    const changeUtxo = hasChange ? hop1Outputs[entries.length] : undefined;

    return changeUtxo !== undefined
      ? { transactions, categories: preparedCategories, changeUtxo }
      : { transactions, categories: preparedCategories };
  }

  throw new Error('Failed to converge transaction fee sizing while building genesis category prep transactions');
}

function buildHop1FixedOutputs<K extends string>(
  entries: Array<[K, bigint]>,
  fundingAddress: string | Uint8Array,
  hop2Fee: bigint,
): Output[] {
  return entries.map(([, amount], index) => ({
    to: fundingAddress,
    amount: index === 0 ? amount : amount + hop2Fee,
  }));
}

function resolveFundingLockingBytecodeHex(fundingAddress: string | Uint8Array): string {
  const bytecode = typeof fundingAddress === 'string' ? addressToLockScript(fundingAddress) : fundingAddress;
  if (bytecode.byteLength === 0 || bytecode[0] === Op.OP_RETURN) {
    throw new Error('fundingAddress must resolve to a spendable locking bytecode');
  }
  return binToHex(bytecode);
}

function resolvePrepNetwork(fundingAddress: string | Uint8Array, explicitNetwork?: Network): Network {
  if (explicitNetwork !== undefined) return explicitNetwork;
  if (typeof fundingAddress !== 'string') return Network.MAINNET;

  const decoded = decodeCashAddress(fundingAddress);
  if (typeof decoded === 'string') return Network.MAINNET;

  if (decoded.prefix === 'bchtest') return Network.CHIPNET;
  if (decoded.prefix === 'bchreg') return Network.REGTEST;
  return Network.MAINNET;
}

function createOfflineProvider(network: Network): NetworkProvider {
  const unavailable = (): never => {
    throw new Error('Offline transaction builder does not support network calls');
  };
  return {
    network,
    getUtxos: unavailable,
    getUtxosForLockingBytecode: unavailable,
    getBlockHeight: unavailable,
    getRawTransaction: unavailable,
    sendRawTransaction: unavailable,
  };
}

function estimateHop2Fee<K extends string>(
  provider: NetworkProvider,
  fundingAddress: string | Uint8Array,
  fundingLockingBytecodeHex: string,
  unlocker: Unlocker,
  entries: Array<[K, bigint]>,
  feePerByte: bigint,
): bigint {
  const maxCategoryAmount = entries.slice(1).reduce((max, [, amount]) => (amount > max ? amount : max), entries[1][1]);
  const dummyInput: SpendableUtxo = {
    txid: '00'.repeat(32),
    vout: 1,
    satoshis: maxCategoryAmount + 100_000n,
    lockingBytecode: fundingLockingBytecodeHex,
  };
  const hop2Size = measureTxSize(provider, [dummyInput], [{ to: fundingAddress, amount: maxCategoryAmount }], unlocker);
  return hop2Size * feePerByte;
}

interface BuildHop1Options {
  provider: NetworkProvider;
  spendableBchUtxos: SpendableUtxo[];
  unlocker: Unlocker;
  fundingAddress: string | Uint8Array;
  fixedOutputs: Output[];
  dustLimit: bigint;
  feePerByte: bigint;
}

function buildHop1Transaction(options: BuildHop1Options): { hop1Hex: string; hasChange: boolean } {
  const { provider, spendableBchUtxos, unlocker, fundingAddress, fixedOutputs, dustLimit, feePerByte } = options;
  const totalFixedOutputs = fixedOutputs.reduce((sum, output) => sum + output.amount, 0n);
  const baseBytesWithoutChange = calculateBaseTxBytesWithoutInputs(fixedOutputs);

  if (spendableBchUtxos.length === 0) {
    gatherBchUtxos(spendableBchUtxos, totalFixedOutputs, {
      baseFee: BigInt(baseBytesWithoutChange) * feePerByte,
    });
  }

  const singleInputBytes = measureSingleInputBytes(spendableBchUtxos[0], fixedOutputs, unlocker);
  const feePerInput = BigInt(singleInputBytes) * feePerByte;
  let baseFee = BigInt(baseBytesWithoutChange) * feePerByte;
  let extraFeeMargin = 0n;

  for (let attempt = 0; attempt < MAX_PREP_FEE_ITERATIONS; attempt += 1) {
    const { utxos: selectedUtxos, totalAmount: totalIn } = gatherBchUtxos(spendableBchUtxos, totalFixedOutputs, {
      baseFee,
      feePerInput,
    });

    const sizeWithoutChange = measureTxSize(provider, selectedUtxos, fixedOutputs, unlocker);
    const feeWithoutChange = sizeWithoutChange * feePerByte + extraFeeMargin;

    if (totalIn - totalFixedOutputs < feeWithoutChange) {
      const targetBaseFee = feeWithoutChange - BigInt(selectedUtxos.length) * feePerInput;
      baseFee = targetBaseFee > baseFee ? targetBaseFee : baseFee + 1n;
      continue;
    }

    const outputsWithProbeChange: Output[] = [...fixedOutputs, { to: fundingAddress, amount: dustLimit }];
    const sizeWithChange = measureTxSize(provider, selectedUtxos, outputsWithProbeChange, unlocker);
    const feeWithChange = sizeWithChange * feePerByte + extraFeeMargin;

    const changeAmount = totalIn - totalFixedOutputs - feeWithChange;
    const hasChange = changeAmount >= dustLimit;
    const finalOutputs = hasChange ? [...fixedOutputs, { to: fundingAddress, amount: changeAmount }] : fixedOutputs;
    const totalOut = hasChange ? totalFixedOutputs + changeAmount : totalFixedOutputs;

    const hop1Builder = new TransactionBuilder({ provider }).addInputs(selectedUtxos, unlocker).addOutputs(finalOutputs);

    const actualSize = hop1Builder.getTransactionSize();
    const actualFee = totalIn - totalOut;
    if (actualFee < actualSize * feePerByte) {
      extraFeeMargin += actualSize * feePerByte - actualFee;
      continue;
    }

    const hop1Hex = hop1Builder.build();
    const builtBytes = BigInt(hop1Hex.length / 2);
    if (actualFee < builtBytes * feePerByte) {
      extraFeeMargin += builtBytes * feePerByte - actualFee;
      continue;
    }

    return { hop1Hex, hasChange };
  }

  throw new Error('Failed to converge Hop 1 fee sizing while building genesis category prep transactions');
}

interface BuildHop2Options<K extends string> {
  provider: NetworkProvider;
  unlocker: Unlocker;
  fundingAddress: string | Uint8Array;
  entries: Array<[K, bigint]>;
  hop1Outputs: SpendableUtxo[];
  feePerByte: bigint;
}

interface BuildHop2Result<K extends string> {
  transactions: string[];
  preparedCategories: Partial<Record<K, PreparedGenesisCategory>>;
  requiredFeeIncrease?: bigint;
}

function buildHop2Transactions<K extends string>(options: BuildHop2Options<K>): BuildHop2Result<K> {
  const { provider, unlocker, fundingAddress, entries, hop1Outputs, feePerByte } = options;
  const transactions: string[] = [];
  const preparedCategories: Partial<Record<K, PreparedGenesisCategory>> = {};

  for (let i = 1; i < entries.length; i += 1) {
    const [name, amount] = entries[i];
    const intermediateUtxo = hop1Outputs[i];
    const hop2Builder = new TransactionBuilder({ provider })
      .addInput(intermediateUtxo, unlocker)
      .addOutput({ to: fundingAddress, amount });

    const actualSize = hop2Builder.getTransactionSize();
    const requiredFee = actualSize * feePerByte;
    if (intermediateUtxo.satoshis - amount < requiredFee) {
      return { transactions: [], preparedCategories: {}, requiredFeeIncrease: requiredFee };
    }

    const hop2Hex = hop2Builder.build();
    const builtRequiredFee = BigInt(hop2Hex.length / 2) * feePerByte;
    if (intermediateUtxo.satoshis - amount < builtRequiredFee) {
      return { transactions: [], preparedCategories: {}, requiredFeeIncrease: builtRequiredFee };
    }

    const [hop2Output] = getOutputsAsUtxos(hop2Hex);
    transactions.push(hop2Hex);
    preparedCategories[name] = { category: hop2Output.txid, utxo: hop2Output };
  }

  return { transactions, preparedCategories };
}

function calculateBaseTxBytesWithoutInputs(outputs: Output[]): number {
  const outputBytes = outputs.reduce((acc, output) => acc + getOutputSize(output), 0);
  return (
    VERSION_SIZE +
    LOCKTIME_SIZE +
    bigIntToCompactUint(1n).byteLength +
    bigIntToCompactUint(BigInt(outputs.length)).byteLength +
    outputBytes
  );
}

function measureSingleInputBytes(sampleUtxo: SpendableUtxo, outputs: Output[], unlocker: Unlocker): number {
  const placeholderTx = buildLibauthTxForMeasurement([sampleUtxo], outputs, unlocker, true);
  const signedTx = buildLibauthTxForMeasurement([sampleUtxo], outputs, unlocker, false);
  const placeholderScript = placeholderTx.inputs[0].unlockingBytecode;
  const signedScript = signedTx.inputs[0].unlockingBytecode;
  const maxScript = placeholderScript.byteLength >= signedScript.byteLength ? placeholderScript : signedScript;
  return getInputSize(maxScript);
}

function measureTxSize(provider: NetworkProvider, inputs: SpendableUtxo[], outputs: Output[], unlocker: Unlocker): bigint {
  const builder = new TransactionBuilder({ provider }).addInputs(inputs, unlocker).addOutputs(outputs);
  const signedSize = builder.getTransactionSize();
  const placeholderTx = buildLibauthTxForMeasurement(inputs, outputs, unlocker, true);
  const placeholderSize = BigInt(encodeTransaction(placeholderTx).byteLength);
  return signedSize > placeholderSize ? signedSize : placeholderSize;
}

function buildLibauthTxForMeasurement(
  inputs: SpendableUtxo[],
  outputs: Output[],
  unlocker: Unlocker,
  usePlaceholderSignatures: boolean,
): LibauthTransaction {
  const libauthInputs: LibauthTransaction['inputs'] = inputs.map((utxo) => ({
    outpointIndex: utxo.vout,
    outpointTransactionHash: hexToBin(utxo.txid),
    sequenceNumber: DEFAULT_PREP_SEQUENCE,
    unlockingBytecode: new Uint8Array(),
  }));

  const transaction: LibauthTransaction = {
    inputs: libauthInputs,
    locktime: 0,
    outputs: outputs.map(cashScriptOutputToLibauthOutput),
    version: 2,
  };

  const sourceOutputs = inputs.map((utxo) =>
    cashScriptOutputToLibauthOutput({
      to: hexToBin(utxo.lockingBytecode),
      amount: utxo.satoshis,
      token: utxo.token,
    }),
  );

  inputs.forEach((_, inputIndex) => {
    transaction.inputs[inputIndex].unlockingBytecode = unlocker.generateUnlockingBytecode({
      transaction,
      sourceOutputs,
      inputIndex,
      usePlaceholderSignatures,
    });
  });

  return transaction;
}

function assertPreparedCategoryInvariants<K extends string>(
  entries: Array<[K, bigint]>,
  preparedCategories: Record<K, PreparedGenesisCategory>,
): void {
  const seenCategories = new Set<string>();

  for (const [name, requestedAmount] of entries) {
    const entry = preparedCategories[name];
    if (
      !entry ||
      entry.utxo.vout !== 0 ||
      entry.utxo.token !== undefined ||
      entry.utxo.satoshis !== requestedAmount ||
      entry.category !== entry.utxo.txid
    ) {
      throw new Error(`Prepared pre-genesis UTXO invariant violated for category '${name}'`);
    }
    seenCategories.add(entry.category);
  }

  if (seenCategories.size !== entries.length) {
    throw new Error('Prepared pre-genesis category IDs are not pairwise distinct');
  }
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
