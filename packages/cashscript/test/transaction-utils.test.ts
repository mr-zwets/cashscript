import { binToHex, hexToBin } from '@bitauth/libauth';
import {
  InsufficientFundsError,
  SpendableUtxo,
  continueOutput,
  gatherBchUtxos,
  randomNFT,
  randomToken,
  randomUtxo,
  reverseHex,
} from '../src/index.js';
import { addressToLockScript } from '../src/utils.js';
import { aliceAddress, aliceTokenAddress, bobTokenAddress } from './fixture/vars.js';

describe('transaction-utils', () => {
  describe('continueOutput', () => {
    const aliceLockingBytecode = binToHex(addressToLockScript(aliceAddress));

    const makeSpendableUtxo = (overrides?: Partial<SpendableUtxo>): SpendableUtxo =>
      randomUtxo({
        satoshis: 50_000n,
        lockingBytecode: aliceLockingBytecode,
        ...overrides,
      });

    it('creates a continuation output preserving lockingBytecode, amount, and deep-cloned token without mutating utxo', () => {
      const token = {
        category: '11'.repeat(32),
        amount: 250n,
        nft: { capability: 'mutable' as const, commitment: 'aabbccdd' },
      };
      const utxo = makeSpendableUtxo({ token });

      const out = continueOutput(utxo);
      expect(out).toEqual({
        to: hexToBin(aliceLockingBytecode),
        amount: 50_000n,
        token: {
          category: '11'.repeat(32),
          amount: 250n,
          nft: { capability: 'mutable', commitment: 'aabbccdd' },
        },
      });

      // Mutating returned output and nested token/nft must not mutate the source UTXO
      expect(out.token).not.toBe(utxo.token);
      expect(out.token!.nft).not.toBe(utxo.token!.nft);
      out.token!.amount = 999n;
      out.token!.nft!.commitment = 'ffffffff';
      expect(utxo.token!.amount).toBe(250n);
      expect(utxo.token!.nft!.commitment).toBe('aabbccdd');
    });

    it('handles BCH-only UTXOs cleanly without adding a token property', () => {
      const utxo = makeSpendableUtxo();
      const out = continueOutput(utxo);

      expect(out).toEqual({ to: hexToBin(aliceLockingBytecode), amount: 50_000n });
      expect('token' in out).toBe(false);
    });

    it('overrides to, amount, and partial token/NFT fields', () => {
      const utxo = makeSpendableUtxo({
        token: {
          category: '22'.repeat(32),
          amount: 100n,
          nft: { capability: 'mutable', commitment: '0102' },
        },
      });

      const patched = continueOutput(utxo, {
        to: bobTokenAddress,
        amount: 49_000n,
        token: { amount: 200n, nft: { commitment: '0304' } },
      });

      expect(patched).toEqual({
        to: bobTokenAddress,
        amount: 49_000n,
        token: {
          category: '22'.repeat(32),
          amount: 200n,
          nft: { capability: 'mutable', commitment: '0304' },
        },
      });
      // Original UTXO untouched
      expect(utxo.token!.amount).toBe(100n);
      expect(utxo.token!.nft!.commitment).toBe('0102');
    });

    it('allows patching commitment on an NFT with capability "none" (e.g. sibling minting baton)', () => {
      const utxo = makeSpendableUtxo({
        token: {
          category: '33'.repeat(32),
          amount: 0n,
          nft: { capability: 'none', commitment: '0000' },
        },
      });

      const out = continueOutput(utxo, { token: { nft: { commitment: '0001' } } });
      expect(out.token).toEqual({
        category: '33'.repeat(32),
        amount: 0n,
        nft: { capability: 'none', commitment: '0001' },
      });
    });

    it('omits token cleanly when resulting amount === 0n and no NFT remains', () => {
      // NFT-only UTXO with nft: null
      const nftOnlyUtxo = makeSpendableUtxo({ token: randomNFT() });
      const droppedNft = continueOutput(nftOnlyUtxo, { token: { nft: null } });
      expect('token' in droppedNft).toBe(false);

      // FT-only UTXO with amount: 0n
      const ftOnlyUtxo = makeSpendableUtxo({ token: randomToken({ amount: 500n }) });
      const droppedFt = continueOutput(ftOnlyUtxo, { token: { amount: 0n } });
      expect('token' in droppedFt).toBe(false);

      // Explicit token: null
      const stripped = continueOutput(ftOnlyUtxo, { token: null });
      expect('token' in stripped).toBe(false);

      // FT+NFT UTXO with nft: null keeps the FT token
      const bothUtxo = makeSpendableUtxo({
        token: { category: '44'.repeat(32), amount: 500n, nft: { capability: 'mutable', commitment: 'aa' } },
      });
      const keptFt = continueOutput(bothUtxo, { token: { nft: null } });
      expect(keptFt.token).toEqual({ category: '44'.repeat(32), amount: 500n });

      // FT+NFT UTXO with amount: 0n keeps the NFT
      const keptNft = continueOutput(bothUtxo, { token: { amount: 0n } });
      expect(keptNft.token).toEqual({
        category: '44'.repeat(32),
        amount: 0n,
        nft: { capability: 'mutable', commitment: 'aa' },
      });
    });

    it('allows attaching a new token onto a tokenless UTXO when category is provided, and throws on partial patches without category', () => {
      const bchOnly = makeSpendableUtxo();
      const cat = '55'.repeat(32);

      // FT-only token attached to tokenless UTXO
      expect(continueOutput(bchOnly, { token: { category: cat, amount: 100n } }).token).toEqual({
        category: cat,
        amount: 100n,
      });

      // NFT-only token attached to tokenless UTXO (amount defaults to 0n)
      expect(
        continueOutput(bchOnly, { token: { category: cat, nft: { capability: 'mutable', commitment: 'ab' } } }).token,
      ).toEqual({
        category: cat,
        amount: 0n,
        nft: { capability: 'mutable', commitment: 'ab' },
      });

      // Full FT+NFT token attached to tokenless UTXO
      const fullToken = {
        category: cat,
        amount: 10n,
        nft: { capability: 'minting' as const, commitment: '01' },
      };
      expect(continueOutput(bchOnly, { token: fullToken }).token).toEqual(fullToken);

      // Rejects missing or empty category when patching tokenless UTXO
      expect(() => continueOutput(bchOnly, { token: { amount: 10n } })).toThrow(/without a token/);
      expect(() => continueOutput(bchOnly, { token: { category: '', amount: 10n } })).toThrow(/without a token/);
      expect(() => continueOutput(bchOnly, { token: { nft: { commitment: '01' } } })).toThrow(/without a token/);

      const ftOnly = makeSpendableUtxo({ token: { category: '66'.repeat(32), amount: 100n } });
      expect(continueOutput(ftOnly, { token: { nft: { capability: 'mutable', commitment: 'ab' } } }).token).toEqual({
        category: '66'.repeat(32),
        amount: 100n,
        nft: { capability: 'mutable', commitment: 'ab' },
      });

      expect(() => continueOutput(ftOnly, { token: { nft: { commitment: 'ab' } } })).toThrow(/without an NFT/);
      expect(() => continueOutput(ftOnly, { token: { nft: { capability: 'mutable' } } })).toThrow(/without an NFT/);
    });

    it('throws when lockingBytecode is missing or invalid hex unless overrides.to is provided', () => {
      const missingLock = { txid: 'aa'.repeat(32), vout: 0, satoshis: 1_000n, lockingBytecode: '' };
      expect(() => continueOutput(missingLock)).toThrow(/missing lockingBytecode/);
      expect(continueOutput(missingLock, { to: aliceTokenAddress })).toEqual({
        to: aliceTokenAddress,
        amount: 1_000n,
      });

      const invalidLock = { txid: 'aa'.repeat(32), vout: 0, satoshis: 1_000n, lockingBytecode: 'not-hex' };
      expect(() => continueOutput(invalidLock)).toThrow(/invalid lockingBytecode hex/);
    });
  });

  describe('fee-aware gatherBchUtxos', () => {
    it('remains backward-compatible when options are omitted', () => {
      const utxos = [
        randomUtxo({ satoshis: 500n }),
        randomUtxo({ satoshis: 2_000n }),
        randomUtxo({ satoshis: 1_000n }),
        randomUtxo({ satoshis: 10_000n, token: randomToken() }),
      ];

      const res = gatherBchUtxos(utxos, 2_500n);
      expect(res.utxos.map((u) => u.satoshis)).toEqual([2_000n, 1_000n]);
      expect(res.totalAmount).toBe(3_000n);
    });

    it('accounts for baseFee and feePerInput per selected input', () => {
      const utxos = [randomUtxo({ satoshis: 1_300n }), randomUtxo({ satoshis: 500n }), randomUtxo({ satoshis: 400n })];

      // Target = 1000 + 200 = 1200. Picking 1300 adds feePerInput=150 -> required=1350 > 1300.
      // Must pick 500 too -> total=1800, required=1500 -> satisfied!
      const res = gatherBchUtxos(utxos, 1_000n, { baseFee: 200n, feePerInput: 150n });
      expect(res.utxos.map((u) => u.satoshis)).toEqual([1_300n, 500n]);
      expect(res.totalAmount).toBe(1_800n);
    });

    it('skips uneconomical UTXOs where satoshis <= feePerInput', () => {
      const utxos = [
        randomUtxo({ satoshis: 1_300n }),
        randomUtxo({ satoshis: 150n }), // equal to feePerInput -> uneconomical
        randomUtxo({ satoshis: 100n }), // less than feePerInput -> uneconomical
      ];

      // Without skipping dust, picking 150n/100n would inflate required more than total.
      // With skipping, only 1300n is selected and shortfall stays 50n (required 1350n vs available 1300n).
      try {
        gatherBchUtxos(utxos, 1_000n, { baseFee: 200n, feePerInput: 150n });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(InsufficientFundsError);
        expect(error).toMatchObject({ required: 1_350n, available: 1_300n, shortfall: 50n });
      }
    });

    it('validates non-negative baseFee and feePerInput, handles zero amount with baseFee, and preserves input array', () => {
      const utxos = [randomUtxo({ satoshis: 300n }), randomUtxo({ satoshis: 1_000n }), randomUtxo({ satoshis: 200n })];
      const originalOrder = [...utxos];

      expect(() => gatherBchUtxos(utxos, 500n, { baseFee: -1n })).toThrow(/baseFee must be non-negative/);
      expect(() => gatherBchUtxos(utxos, 500n, { feePerInput: -1n })).toThrow(/feePerInput must be non-negative/);

      expect(gatherBchUtxos(utxos, 0n, { baseFee: 0n, feePerInput: 150n })).toEqual({ utxos: [], totalAmount: 0n });

      // amount === 0n with non-zero baseFee selects UTXOs to cover baseFee + k * feePerInput (200 + 150 = 350)
      const feeOnly = gatherBchUtxos(utxos, 0n, { baseFee: 200n, feePerInput: 150n });
      expect(feeOnly.utxos.map((u) => u.satoshis)).toEqual([1_000n]);
      expect(feeOnly.totalAmount).toBe(1_000n);

      // Caller's input array is never mutated or reordered
      expect(utxos).toEqual(originalOrder);
    });
  });

  describe('reverseHex re-export', () => {
    it('re-exports reverseHex from cashscript', () => {
      expect(reverseHex('aabbccdd')).toBe('ddccbbaa');
    });
  });
});
