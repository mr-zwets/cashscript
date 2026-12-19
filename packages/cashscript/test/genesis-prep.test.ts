import { binToHex, decodeTransactionUnsafe, encodeCashAddress, hexToBin } from '@bitauth/libauth';
import { hash256, Op, scriptToBytecode } from '@cashscript/utils';
import {
  Contract,
  InsufficientFundsError,
  MockNetworkProvider,
  Network,
  SignatureAlgorithm,
  SignatureTemplate,
  TransactionBuilder,
  VmTarget,
  buildGenesisCategoryPrepTxs,
  calculateDust,
  getOutputsAsUtxos,
  randomNFT,
  randomToken,
  randomUtxo,
  toTxid,
  type GenerateUnlockingBytecodeOptions,
  type Unlocker,
} from '../src/index.js';
import { addressToLockScript, createSighashPreimage } from '../src/utils.js';
import p2pkhArtifact from './fixture/p2pkh.artifact.js';
import {
  aliceAddress,
  alicePkh,
  alicePriv,
  alicePub,
  aliceTokenAddress,
  bobAddress,
  bobTokenAddress,
} from './fixture/vars.js';

const aliceLockingBytecode = binToHex(addressToLockScript(aliceAddress));
const aliceUnlocker = new SignatureTemplate(alicePriv).unlockP2PKH();

describe('buildGenesisCategoryPrepTxs', () => {
  it('prepares a single category (N = 1) in 1 transaction with vout 0 and change at vout 1', () => {
    const fundingUtxo = randomUtxo({ satoshis: 50_000n, lockingBytecode: aliceLockingBytecode });

    const result = buildGenesisCategoryPrepTxs({
      utxos: [fundingUtxo],
      unlocker: aliceUnlocker,
      fundingAddress: aliceAddress,
      categories: { primary: 10_000n },
    });

    expect(result.transactions).toHaveLength(1);

    const hop1Txid = toTxid(result.transactions[0]);
    const hop1Outputs = getOutputsAsUtxos(result.transactions[0]);
    expect(hop1Outputs).toHaveLength(2);

    expect(result.categories.primary.category).toBe(hop1Txid);
    expect(result.categories.primary.utxo.txid).toBe(hop1Txid);
    expect(result.categories.primary.utxo.vout).toBe(0);
    expect(result.categories.primary.utxo.satoshis).toBe(10_000n);
    expect(result.categories.primary.utxo.token).toBeUndefined();

    expect(result.changeUtxo).toBeDefined();
    expect(result.changeUtxo!.txid).toBe(hop1Txid);
    expect(result.changeUtxo!.vout).toBe(1);

    const txBytes = BigInt(result.transactions[0].length / 2);
    const fee = fundingUtxo.satoshis - result.categories.primary.utxo.satoshis - result.changeUtxo!.satoshis;
    expect(fee).toBe(txBytes);
  });

  it('absorbs sub-dust change into the transaction fee and omits changeUtxo', () => {
    const dustLimit = calculateDust({ to: aliceAddress, amount: 0n });
    // Leave only 400 sats above output + ~185-byte 1-in-1-out fee (below 546 dust)
    const fundingUtxo = randomUtxo({ satoshis: 10_550n, lockingBytecode: aliceLockingBytecode });

    const result = buildGenesisCategoryPrepTxs({
      utxos: [fundingUtxo],
      unlocker: aliceUnlocker,
      fundingAddress: aliceAddress,
      categories: { solo: 10_000n },
    });

    expect(result.transactions).toHaveLength(1);
    expect(result.changeUtxo).toBeUndefined();
    expect('changeUtxo' in result).toBe(false);

    const outputs = getOutputsAsUtxos(result.transactions[0]);
    expect(outputs).toHaveLength(1);
    expect(outputs[0].vout).toBe(0);
    expect(outputs[0].satoshis).toBe(10_000n);

    const txBytes = BigInt(result.transactions[0].length / 2);
    const fee = fundingUtxo.satoshis - 10_000n;
    expect(fee).toBeGreaterThanOrEqual(txBytes);
    expect(fee - txBytes).toBeLessThan(dustLimit);
  });

  it('prepares N = 5 categories with max ancestor depth 2, all vout 0, distinct category IDs, and change at vout 5', () => {
    const fundingUtxo = randomUtxo({ satoshis: 100_000n, lockingBytecode: aliceLockingBytecode });

    const result = buildGenesisCategoryPrepTxs({
      utxos: [fundingUtxo],
      unlocker: aliceUnlocker,
      fundingAddress: aliceAddress,
      categories: {
        alpha: 2_000n,
        beta: 3_000n,
        gamma: 4_000n,
        delta: 5_000n,
        epsilon: 6_000n,
      },
    });

    // 1 fan-out tx + 4 parallel 1-in-1-out self-transfers
    expect(result.transactions).toHaveLength(5);

    const hop1Txid = toTxid(result.transactions[0]);
    const hop1Outputs = getOutputsAsUtxos(result.transactions[0]);
    expect(hop1Outputs).toHaveLength(6); // 5 category outputs + 1 change output

    // Category 0 is ready immediately at Hop 1 vout 0 (depth 1)
    expect(result.categories.alpha.category).toBe(hop1Txid);
    expect(result.categories.alpha.utxo.vout).toBe(0);
    expect(result.categories.alpha.utxo.satoshis).toBe(2_000n);

    // Categories 1..4 each come from a parallel Hop 2 tx spending Hop 1 vout 1..4 (max depth 2)
    const hop2Names = ['beta', 'gamma', 'delta', 'epsilon'] as const;
    const expectedAmounts = { beta: 3_000n, gamma: 4_000n, delta: 5_000n, epsilon: 6_000n };

    hop2Names.forEach((name, idx) => {
      const hop2Hex = result.transactions[idx + 1];
      const decoded = decodeTransactionUnsafe(hexToBin(hop2Hex));
      expect(decoded.inputs).toHaveLength(1);
      expect(decoded.outputs).toHaveLength(1);
      expect(binToHex(decoded.inputs[0].outpointTransactionHash)).toBe(hop1Txid);
      expect(decoded.inputs[0].outpointIndex).toBe(idx + 1);

      const prepared = result.categories[name];
      expect(prepared.category).toBe(toTxid(hop2Hex));
      expect(prepared.utxo.txid).toBe(prepared.category);
      expect(prepared.utxo.vout).toBe(0);
      expect(prepared.utxo.satoshis).toBe(expectedAmounts[name]);
      expect(prepared.utxo.token).toBeUndefined();
    });

    // All 5 category IDs are 64-char lowercase hex and pairwise distinct
    const categoryIds = Object.values(result.categories).map((entry) => entry.category);
    expect(new Set(categoryIds).size).toBe(5);
    for (const id of categoryIds) {
      expect(id).toMatch(/^[0-9a-f]{64}$/);
    }

    // Change is at vout 5 (never vout 0)
    expect(result.changeUtxo).toBeDefined();
    expect(result.changeUtxo!.txid).toBe(hop1Txid);
    expect(result.changeUtxo!.vout).toBe(5);
  });

  it('strictly ignores CashTokens UTXOs and never spends or burns them', () => {
    const ftUtxo = randomUtxo({ satoshis: 500_000n, token: randomToken(), lockingBytecode: aliceLockingBytecode });
    const nftUtxo = randomUtxo({ satoshis: 500_000n, token: randomNFT(), lockingBytecode: aliceLockingBytecode });
    const smallBchUtxo = randomUtxo({ satoshis: 20_000n, lockingBytecode: aliceLockingBytecode });

    // Fails if only token UTXOs are available, regardless of their satoshi balance
    expect(() =>
      buildGenesisCategoryPrepTxs({
        utxos: [ftUtxo, nftUtxo],
        unlocker: aliceUnlocker,
        fundingAddress: aliceAddress,
        categories: { one: 1_000n },
      }),
    ).toThrow(InsufficientFundsError);

    // Succeeds using only the pure-BCH UTXO, leaving token UTXOs untouched
    const result = buildGenesisCategoryPrepTxs({
      utxos: [ftUtxo, nftUtxo, smallBchUtxo],
      unlocker: aliceUnlocker,
      fundingAddress: aliceAddress,
      categories: { one: 2_000n, two: 2_000n },
    });

    const decodedHop1 = decodeTransactionUnsafe(hexToBin(result.transactions[0]));
    expect(decodedHop1.inputs).toHaveLength(1);
    expect(binToHex(decodedHop1.inputs[0].outpointTransactionHash)).toBe(smallBchUtxo.txid);
    expect(decodedHop1.inputs[0].outpointIndex).toBe(smallBchUtxo.vout);
  });

  it('throws descriptive errors for empty categories, sub-dust amounts, invalid feePerByte, or insufficient funds', () => {
    const fundingUtxo = randomUtxo({ satoshis: 50_000n, lockingBytecode: aliceLockingBytecode });

    expect(() =>
      buildGenesisCategoryPrepTxs({
        utxos: [fundingUtxo],
        unlocker: aliceUnlocker,
        fundingAddress: aliceAddress,
        categories: {},
      }),
    ).toThrow(/at least one entry/);

    expect(() =>
      buildGenesisCategoryPrepTxs({
        utxos: [fundingUtxo],
        unlocker: aliceUnlocker,
        fundingAddress: aliceAddress,
        categories: { tiny: 545n },
      }),
    ).toThrow(/below the dust limit/);

    expect(() =>
      buildGenesisCategoryPrepTxs({
        utxos: [fundingUtxo],
        unlocker: aliceUnlocker,
        fundingAddress: aliceAddress,
        categories: { a: 1_000n },
        feePerByte: 0n,
      }),
    ).toThrow(/feePerByte must be at least 1n/);

    expect(() =>
      buildGenesisCategoryPrepTxs({
        utxos: [randomUtxo({ satoshis: 1_500n, lockingBytecode: aliceLockingBytecode })],
        unlocker: aliceUnlocker,
        fundingAddress: aliceAddress,
        categories: { a: 1_000n, b: 1_000n },
      }),
    ).toThrow(InsufficientFundsError);
  });

  it('infers mainnet and regtest networks from CashAddress prefixes and accepts plain Utxo without lockingBytecode', () => {
    const mainnetAddress = encodeCashAddress({
      prefix: 'bitcoincash',
      type: 'p2pkh',
      payload: alicePkh,
      throwErrors: true,
    }).address;
    const regtestAddress = encodeCashAddress({
      prefix: 'bchreg',
      type: 'p2pkh',
      payload: alicePkh,
      throwErrors: true,
    }).address;

    const mainnetResult = buildGenesisCategoryPrepTxs({
      utxos: [randomUtxo({ satoshis: 30_000n })],
      unlocker: aliceUnlocker,
      fundingAddress: mainnetAddress,
      categories: { m1: 1_000n, m2: 1_000n },
    });
    expect(mainnetResult.transactions).toHaveLength(2);
    expect(mainnetResult.categories.m1.utxo.vout).toBe(0);
    expect(mainnetResult.categories.m2.utxo.vout).toBe(0);

    const regtestResult = buildGenesisCategoryPrepTxs({
      utxos: [randomUtxo({ satoshis: 30_000n })],
      unlocker: aliceUnlocker,
      fundingAddress: regtestAddress,
      categories: { r1: 1_000n, r2: 1_000n },
    });
    expect(regtestResult.transactions).toHaveLength(2);
    expect(regtestResult.categories.r1.utxo.vout).toBe(0);
    expect(regtestResult.categories.r2.utxo.vout).toBe(0);
  });

  it('handles variable-length ECDSA signatures and elevated feePerByte across multiple funding UTXOs', async () => {
    const provider = new MockNetworkProvider({ validateTransactions: true, vmTarget: VmTarget.BCH_2026_05 });
    const ecdsaUnlocker = new SignatureTemplate(alicePriv, undefined, SignatureAlgorithm.ECDSA).unlockP2PKH();
    const feePerByte = 3n;

    const utxos = [
      provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 6_000n })),
      provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 6_000n })),
      provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 6_000n })),
    ];

    const result = buildGenesisCategoryPrepTxs({
      utxos,
      unlocker: ecdsaUnlocker,
      fundingAddress: aliceAddress,
      categories: { c1: 2_000n, c2: 2_000n, c3: 2_000n },
      feePerByte,
    });

    expect(result.transactions).toHaveLength(3);

    // Broadcast every tx onto MockNetworkProvider (validates signatures & UTXO chain)
    for (const txHex of result.transactions) {
      await expect(provider.sendRawTransaction(txHex)).resolves.toBe(toTxid(txHex));
    }

    // Check exact fee >= bytes * feePerByte on every Hop 2 tx
    const hop1Outputs = getOutputsAsUtxos(result.transactions[0]);
    for (let i = 1; i < result.transactions.length; i += 1) {
      const txBytes = BigInt(result.transactions[i].length / 2);
      const hop2Fee = hop1Outputs[i].satoshis - 2_000n;
      expect(hop2Fee).toBeGreaterThanOrEqual(txBytes * feePerByte);
    }
  });

  it('works with a P2SH32 Contract unlocker and validates end-to-end on MockNetworkProvider', async () => {
    const provider = new MockNetworkProvider({ validateTransactions: true, vmTarget: VmTarget.BCH_2026_05 });
    const p2pkhContract = new Contract(p2pkhArtifact, [alicePkh], { provider, contractType: 'p2sh32' });
    const contractUtxo = provider.addUtxo(p2pkhContract.address, randomUtxo({ satoshis: 50_000n }));
    const contractUnlocker = p2pkhContract.unlock.spend(alicePub, new SignatureTemplate(alicePriv));

    const result = buildGenesisCategoryPrepTxs({
      utxos: [contractUtxo],
      unlocker: contractUnlocker,
      fundingAddress: p2pkhContract.address,
      categories: { vault: 3_000n, receipt: 4_000n, baton: 5_000n },
    });

    expect(result.transactions).toHaveLength(3);

    for (const txHex of result.transactions) {
      await expect(provider.sendRawTransaction(txHex)).resolves.toBe(toTxid(txHex));
    }

    expect(result.categories.vault.utxo.vout).toBe(0);
    expect(result.categories.receipt.utxo.vout).toBe(0);
    expect(result.categories.baton.utxo.vout).toBe(0);
    expect(result.categories.vault.utxo.lockingBytecode).toBe(p2pkhContract.lockingBytecode);
    expect(result.changeUtxo?.vout).toBe(3);
  });

  it('works with a custom raw-bytecode Unlocker (P2PK) and Uint8Array fundingAddress', async () => {
    const provider = new MockNetworkProvider({ validateTransactions: true, vmTarget: VmTarget.BCH_2026_05 });
    const p2pkLockingBytecode = scriptToBytecode([alicePub, Op.OP_CHECKSIG]);
    const template = new SignatureTemplate(alicePriv);

    const p2pkUnlocker: Unlocker = {
      generateUnlockingBytecode: ({
        transaction,
        sourceOutputs,
        inputIndex,
        usePlaceholderSignatures,
      }: GenerateUnlockingBytecodeOptions): Uint8Array => {
        if (usePlaceholderSignatures) return scriptToBytecode([template.generatePlaceholderSignature()]);
        const preimage = createSighashPreimage(
          transaction,
          sourceOutputs,
          inputIndex,
          p2pkLockingBytecode,
          template.sighashType,
        );
        return scriptToBytecode([template.generateSignature(hash256(preimage))]);
      },
    };

    const fundingUtxo = provider.addUtxo(binToHex(p2pkLockingBytecode), randomUtxo({ satoshis: 40_000n }));

    const result = buildGenesisCategoryPrepTxs({
      utxos: [fundingUtxo],
      unlocker: p2pkUnlocker,
      fundingAddress: p2pkLockingBytecode,
      categories: { first: 2_000n, second: 3_000n },
      network: Network.MOCKNET,
    });

    expect(result.transactions).toHaveLength(2);
    for (const txHex of result.transactions) {
      await expect(provider.sendRawTransaction(txHex)).resolves.toBe(toTxid(txHex));
    }
    expect(result.categories.first.utxo.vout).toBe(0);
    expect(result.categories.second.utxo.vout).toBe(0);
  });

  it('passes BCH-2026 VM verification end-to-end, matches getSentTransactions(), and mints a CashTokens NFT from a prepared vout 0 UTXO', async () => {
    const provider = new MockNetworkProvider({ validateTransactions: true, vmTarget: VmTarget.BCH_2026_05 });
    const feePerByte = 2n;

    const fundingUtxo = provider.addUtxo(aliceAddress, randomUtxo({ satoshis: 100_000n }));
    const unrelatedTokenUtxo = provider.addUtxo(
      aliceTokenAddress,
      randomUtxo({ satoshis: 10_000n, token: randomToken({ amount: 777n }) }),
    );

    const prep = buildGenesisCategoryPrepTxs({
      utxos: await provider.getUtxos(aliceAddress),
      unlocker: aliceUnlocker,
      fundingAddress: aliceAddress,
      categories: {
        catA: 3_000n,
        catB: 4_000n,
        catC: 5_000n,
        catD: 6_000n,
        catE: 7_000n,
      },
      feePerByte,
    });

    expect(prep.transactions).toHaveLength(5);

    const expectedHistory: Array<{ txid: string; txHex: string }> = [];
    const spentValuesByTx = new Map<string, bigint>();
    spentValuesByTx.set(`${fundingUtxo.txid}:${fundingUtxo.vout}`, fundingUtxo.satoshis);

    for (const txHex of prep.transactions) {
      const decoded = decodeTransactionUnsafe(hexToBin(txHex));
      const inputSum = decoded.inputs.reduce((sum, input) => {
        const key = `${binToHex(input.outpointTransactionHash)}:${input.outpointIndex}`;
        const value = spentValuesByTx.get(key);
        expect(value).toBeDefined();
        return sum + value!;
      }, 0n);
      const outputSum = decoded.outputs.reduce((sum, output) => sum + output.valueSatoshis, 0n);
      const fee = inputSum - outputSum;
      const txBytes = BigInt(txHex.length / 2);
      expect(fee).toBeGreaterThanOrEqual(txBytes * feePerByte);

      const txid = await provider.sendRawTransaction(txHex);
      expect(txid).toBe(toTxid(txHex));
      expectedHistory.push({ txid, txHex });

      decoded.outputs.forEach((output, vout) => {
        spentValuesByTx.set(`${txid}:${vout}`, output.valueSatoshis);
      });
    }

    // MockNetworkProvider.getSentTransactions() matches exact broadcast sequence
    expect(provider.getSentTransactions()).toEqual(expectedHistory);

    // Unrelated token UTXO was never touched
    const aliceUtxosAfterPrep = await provider.getUtxos(aliceAddress);
    expect(aliceUtxosAfterPrep).toContainEqual(unrelatedTokenUtxo);

    // Immediately spend a Hop-2 prepared vout: 0 UTXO to mint a CashTokens NFT whose category === prep.categories.catC.category
    const genesisInput = prep.categories.catC.utxo;
    const expectedCategory = prep.categories.catC.category;
    const mintTx = await new TransactionBuilder({ provider })
      .addInput(genesisInput, aliceUnlocker)
      .addOutput({
        to: bobTokenAddress,
        amount: 2_000n,
        token: {
          category: expectedCategory,
          amount: 1_000_000n,
          nft: { capability: 'minting', commitment: '010203' },
        },
      })
      .addBchChangeOutputIfNeeded({ to: aliceAddress, feeRate: 1 })
      .send();

    const bobUtxos = await provider.getUtxos(bobAddress);
    expect(bobUtxos).toHaveLength(1);
    expect(bobUtxos[0].txid).toBe(mintTx.txid);
    expect(bobUtxos[0].token).toEqual({
      category: expectedCategory,
      amount: 1_000_000n,
      nft: { capability: 'minting', commitment: '010203' },
    });

    // getSentTransactions() now includes the 5 prep txs followed by the mint tx
    expect(provider.getSentTransactions()).toEqual([...expectedHistory, { txid: mintTx.txid, txHex: mintTx.hex }]);
  });
});
