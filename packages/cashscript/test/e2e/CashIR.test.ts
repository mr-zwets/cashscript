import { asmToBytecode } from '@cashscript/utils';
import { compileString, compileStringWithIR } from 'cashc';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Contract,
  FailedRequireError,
  MockNetworkProvider,
  SignatureAlgorithm,
  SignatureTemplate,
  TransactionBuilder,
} from '../../src/index.js';
import { randomUtxo } from '../../src/utils.js';
import {
  aliceAddress,
  alicePkh,
  alicePriv,
  alicePub,
  bobAddress,
  bobPkh,
  bobPriv,
  bobPub,
  carolPub,
} from '../fixture/vars.js';
import { addUtxo, gatherUtxos, getLargestUtxo, getTxOutputs } from '../test-util.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(THIS_DIR, '../../../../examples');
const CASHTOO_LEDGER_PATH = path.resolve(THIS_DIR, '../../../../benchmarks/compiler/fixtures/cashtoo/Ledger.cash');

describe('CashIR v2 live BCH_2026_05 VM execution', () => {
  describe('Mecenas (CashIR v2)', () => {
    const provider = new MockNetworkProvider();
    const mecenasSource = fs.readFileSync(path.join(EXAMPLES_DIR, 'mecenas.cash'), 'utf8');
    const artifact = compileStringWithIR(mecenasSource).artifact;
    const pledge = 10_000n;
    const minerFee = 1_000n;
    const mecenas = new Contract(artifact, [alicePkh, bobPkh, pledge], { provider });

    beforeAll(async () => {
      await addUtxo(provider, mecenas.address, randomUtxo({ satoshis: 100_000n }));
    });

    it('accepts valid receive() pledge with change back to covenant', async () => {
      const utxo = getLargestUtxo(await mecenas.getUtxos());
      const changeAmount = utxo.satoshis - pledge - minerFee;

      const tx = await new TransactionBuilder({ provider })
        .addInput(utxo, mecenas.unlock.receive())
        .addOutput({ to: aliceAddress, amount: pledge })
        .addOutput({ to: mecenas.address, amount: changeAmount })
        .send();

      const outputs = getTxOutputs(tx);
      expect(outputs).toEqual(
        expect.arrayContaining([
          { to: aliceAddress, amount: pledge },
          { to: mecenas.address, amount: changeAmount },
        ]),
      );
    });

    it('accepts valid receive() final remainder branch (changeValue <= pledge + minerFee)', async () => {
      const smallRaw = randomUtxo({ satoshis: 15_000n });
      await addUtxo(provider, mecenas.address, smallRaw);
      const smallUtxo = (await mecenas.getUtxos()).find((u) => u.txid === smallRaw.txid && u.vout === smallRaw.vout)!;

      const tx = await new TransactionBuilder({ provider })
        .addInput(smallUtxo, mecenas.unlock.receive())
        .addOutput({ to: aliceAddress, amount: smallUtxo.satoshis - minerFee })
        .send();

      expect(getTxOutputs(tx)).toEqual([{ to: aliceAddress, amount: smallUtxo.satoshis - minerFee }]);
    });

    it('rejects receive() when sending to wrong recipient', async () => {
      const utxo = getLargestUtxo(await mecenas.getUtxos());
      const changeAmount = utxo.satoshis - pledge - minerFee;

      const txPromise = new TransactionBuilder({ provider })
        .addInput(utxo, mecenas.unlock.receive())
        .addOutput({ to: bobAddress, amount: pledge })
        .addOutput({ to: mecenas.address, amount: changeAmount })
        .send();

      await expect(txPromise).rejects.toThrow();
    });

    it('accepts valid reclaim() signed by funder and rejects wrong signer', async () => {
      const utxo = getLargestUtxo(await mecenas.getUtxos());
      const badTx = new TransactionBuilder({ provider })
        .addInput(utxo, mecenas.unlock.reclaim(alicePub, new SignatureTemplate(alicePriv)))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - minerFee })
        .send();
      await expect(badTx).rejects.toThrow();

      const goodTx = await new TransactionBuilder({ provider })
        .addInput(utxo, mecenas.unlock.reclaim(bobPub, new SignatureTemplate(bobPriv)))
        .addOutput({ to: bobAddress, amount: utxo.satoshis - minerFee })
        .send();
      expect(getTxOutputs(goodTx)).toEqual([{ to: bobAddress, amount: utxo.satoshis - minerFee }]);
    });
  });

  describe('TransferWithTimeout (CashIR v2)', () => {
    const provider = new MockNetworkProvider();
    const twtSource = fs.readFileSync(path.join(EXAMPLES_DIR, 'transfer_with_timeout.cash'), 'utf8');
    const artifact = compileStringWithIR(twtSource).artifact;
    const twtPast = new Contract(artifact, [alicePub, bobPub, 100_000n], { provider });
    const twtFuture = new Contract(artifact, [alicePub, bobPub, 2_000_000n], { provider });

    beforeAll(async () => {
      await addUtxo(provider, twtPast.address, randomUtxo({ satoshis: 100_000n }));
      await addUtxo(provider, twtFuture.address, randomUtxo({ satoshis: 100_000n }));
    });

    it('accepts valid transfer() by recipient and rejects wrong signer', async () => {
      const { utxos, changeAmount } = gatherUtxos(await twtPast.getUtxos(), { amount: 10_000n, fee: 2_000n });

      const badTx = new TransactionBuilder({ provider })
        .addInputs(utxos, twtPast.unlock.transfer(new SignatureTemplate(alicePriv)))
        .addOutput({ to: twtPast.address, amount: 10_000n })
        .addOutput({ to: twtPast.address, amount: changeAmount })
        .send();
      await expect(badTx).rejects.toThrow();

      const goodTx = await new TransactionBuilder({ provider })
        .addInputs(utxos, twtPast.unlock.transfer(new SignatureTemplate(bobPriv)))
        .addOutput({ to: twtPast.address, amount: 10_000n })
        .addOutput({ to: twtPast.address, amount: changeAmount })
        .send();
      expect(getTxOutputs(goodTx)).toEqual(expect.arrayContaining([{ to: twtPast.address, amount: 10_000n }]));
    });

    it('accepts timeout() after locktime and rejects before locktime or with wrong signer', async () => {
      const futureGather = gatherUtxos(await twtFuture.getUtxos(), { amount: 10_000n, fee: 2_000n });
      const earlyTx = new TransactionBuilder({ provider })
        .addInputs(futureGather.utxos, twtFuture.unlock.timeout(new SignatureTemplate(alicePriv)))
        .addOutput({ to: twtFuture.address, amount: 10_000n })
        .addOutput({ to: twtFuture.address, amount: futureGather.changeAmount })
        .send();
      await expect(earlyTx).rejects.toThrow();

      const pastGather = gatherUtxos(await twtPast.getUtxos(), { amount: 10_000n, fee: 2_000n });
      const wrongSignerTx = new TransactionBuilder({ provider })
        .addInputs(pastGather.utxos, twtPast.unlock.timeout(new SignatureTemplate(bobPriv)))
        .addOutput({ to: twtPast.address, amount: 10_000n })
        .addOutput({ to: twtPast.address, amount: pastGather.changeAmount })
        .send();
      await expect(wrongSignerTx).rejects.toThrow();

      const okTx = await new TransactionBuilder({ provider })
        .addInputs(pastGather.utxos, twtPast.unlock.timeout(new SignatureTemplate(alicePriv)))
        .addOutput({ to: twtPast.address, amount: 10_000n })
        .addOutput({ to: twtPast.address, amount: pastGather.changeAmount })
        .setLocktime(100_000)
        .send();
      expect(getTxOutputs(okTx)).toEqual(expect.arrayContaining([{ to: twtPast.address, amount: 10_000n }]));
    });
  });

  describe('Loops + LICM + Branch Phi + Global OP_DEFINE (CashIR v2)', () => {
    const provider = new MockNetworkProvider();
    const source = `
      pragma cashscript ^0.14.0;

      function sumOutputs(int count, int minEach) returns (int, int) {
        int total = 0;
        int i = 0;
        while (i < count) {
          int v = tx.outputs[i].value;
          require(v >= minEach);
          total = total + v;
          i = i + 1;
        }
        return total, i;
      }

      contract PayoutLoopVault(int baseMin, int bonus, pubkey owner) {
        function distribute(int count, bool applyBonus) {
          int effectiveMin = baseMin;
          if (applyBonus) {
            effectiveMin = baseMin + bonus;
          }
          int total, int checked = sumOutputs(count, effectiveMin);
          require(checked == count);
          require(total >= count * effectiveMin);
        }

        function sweep(sig s) {
          require(checkSig(s, owner));
        }
      }
    `;
    const artifact = compileStringWithIR(source).artifact;
    const vault = new Contract(artifact, [2_000n, 1_000n, alicePub], { provider });

    beforeAll(async () => {
      await addUtxo(provider, vault.address, randomUtxo({ satoshis: 50_000n }));
      await addUtxo(provider, vault.address, randomUtxo({ satoshis: 50_000n }));
    });

    it('accepts valid distribute() with loop + branch phi (applyBonus=true) and rejects underpaid output', async () => {
      const utxo = getLargestUtxo(await vault.getUtxos());

      // applyBonus=true -> effectiveMin = 3000; 2000 must be rejected!
      const badTx = new TransactionBuilder({ provider })
        .addInput(utxo, vault.unlock.distribute(3n, true))
        .addOutput({ to: aliceAddress, amount: 3_000n })
        .addOutput({ to: bobAddress, amount: 2_000n })
        .addOutput({ to: aliceAddress, amount: 44_000n })
        .send();
      await expect(badTx).rejects.toThrow();

      const goodTx = await new TransactionBuilder({ provider })
        .addInput(utxo, vault.unlock.distribute(3n, true))
        .addOutput({ to: aliceAddress, amount: 3_000n })
        .addOutput({ to: bobAddress, amount: 3_500n })
        .addOutput({ to: aliceAddress, amount: 42_500n })
        .send();
      expect(getTxOutputs(goodTx)).toHaveLength(3);
    });

    it('accepts sweep() arm signed by owner and rejects wrong signer', async () => {
      const utxo = getLargestUtxo(await vault.getUtxos());
      const badTx = new TransactionBuilder({ provider })
        .addInput(utxo, vault.unlock.sweep(new SignatureTemplate(bobPriv)))
        .addOutput({ to: bobAddress, amount: utxo.satoshis - 1_000n })
        .send();
      await expect(badTx).rejects.toThrow();

      const goodTx = await new TransactionBuilder({ provider })
        .addInput(utxo, vault.unlock.sweep(new SignatureTemplate(alicePriv)))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n })
        .send();
      expect(getTxOutputs(goodTx)).toEqual([{ to: aliceAddress, amount: utxo.satoshis - 1_000n }]);
    });
  });

  describe('2-of-3 checkMultiSig (CashIR v2)', () => {
    const provider = new MockNetworkProvider();
    const source = `
      pragma cashscript ^0.14.0;
      contract MultiSig(pubkey pk1, pubkey pk2, pubkey pk3) {
        function spend(sig s1, sig s2) {
          require(checkMultiSig([s1, s2], [pk1, pk2, pk3]));
        }
      }
    `;
    const artifact = compileStringWithIR(source).artifact;
    const ms = new Contract(artifact, [alicePub, bobPub, carolPub], { provider });

    beforeAll(async () => {
      await addUtxo(provider, ms.address, randomUtxo({ satoshis: 50_000n }));
    });

    it('accepts valid 2-of-3 signatures and rejects duplicate/invalid signatures', async () => {
      const utxo = getLargestUtxo(await ms.getUtxos());
      const aliceEcdsa = new SignatureTemplate(alicePriv, undefined, SignatureAlgorithm.ECDSA);
      const bobEcdsa = new SignatureTemplate(bobPriv, undefined, SignatureAlgorithm.ECDSA);

      const badTx = new TransactionBuilder({ provider })
        .addInput(utxo, ms.unlock.spend(aliceEcdsa, aliceEcdsa))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n })
        .send();
      await expect(badTx).rejects.toThrow();

      const goodTx = await new TransactionBuilder({ provider })
        .addInput(utxo, ms.unlock.spend(aliceEcdsa, bobEcdsa))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n })
        .send();
      expect(getTxOutputs(goodTx)).toEqual([{ to: aliceAddress, amount: utxo.satoshis - 1_000n }]);
    });
  });

  describe('Cashtoo Ledger (CashIR v2)', () => {
    const provider = new MockNetworkProvider();
    const ledgerSource = fs.readFileSync(CASHTOO_LEDGER_PATH, 'utf8');
    const stockArtifact = compileString(ledgerSource);
    const irArtifact = compileStringWithIR(ledgerSource).artifact;
    const cat33 = new Uint8Array(33).fill(0xaa);
    cat33[32] = 0x01;
    const ledger = new Contract(irArtifact, [cat33, 10n, alicePub, bobPub], { provider });

    beforeAll(async () => {
      await addUtxo(provider, ledger.address, randomUtxo({ satoshis: 50_000n }));
    });

    it('compiles smaller than stock cashc and executes Close() arm on live BCH_2026_05 VM', async () => {
      expect(asmToBytecode(irArtifact.bytecode).length).toBeLessThan(asmToBytecode(stockArtifact.bytecode).length);
      const utxo = getLargestUtxo(await ledger.getUtxos());

      // Wrong signer B must fail
      const badTx = new TransactionBuilder({ provider })
        .addInput(utxo, ledger.unlock.Close(new SignatureTemplate(alicePriv), new SignatureTemplate(alicePriv)))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n })
        .send();
      await expect(badTx).rejects.toThrow();

      // Valid A + B signatures sweep tokenless airdrop cleanly (verifyStateTermination skips when no channel NFT)
      const goodTx = await new TransactionBuilder({ provider })
        .addInput(utxo, ledger.unlock.Close(new SignatureTemplate(alicePriv), new SignatureTemplate(bobPriv)))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n })
        .send();
      expect(getTxOutputs(goodTx)).toEqual([{ to: aliceAddress, amount: utxo.satoshis - 1_000n }]);
    });
  });

  describe('Live Debugger Metadata: sourceMap, custom require messages & console.log (CashIR v2)', () => {
    const provider = new MockNetworkProvider();
    const source = [
      'pragma cashscript ^0.14.0;',
      'contract IRDebugDemo(int expectedTotal) {',
      '  function verify(int x, bool bonus) {',
      '    int y = x + 10;',
      '    if (bonus) {',
      '      y = y + 5;',
      '      console.log("branch:", "bonus", y);',
      '    }',
      '    console.log("val:", x, "total:", y);',
      '    require(x > 0, "Input x must be positive");',
      '    require(y == expectedTotal, "Custom IR failure message");',
      '  }',
      '}',
    ].join('\n');

    const irResult = compileStringWithIR(source);
    const contract = new Contract(irResult.artifact, [42n], { provider });

    beforeAll(async () => {
      await addUtxo(provider, contract.address, randomUtxo({ satoshis: 50_000n }));
      await addUtxo(provider, contract.address, randomUtxo({ satoshis: 50_000n }));
    });

    it('reports exact custom require message and line number for mid-function failing require', async () => {
      const utxo = getLargestUtxo(await contract.getUtxos());
      const txBuilder = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.verify(0n, false))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n });

      let caught: unknown;
      try {
        await txBuilder.send();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FailedRequireError);
      const requireErr = caught as FailedRequireError;
      expect(requireErr.requireStatement.message).toBe('Input x must be positive');
      expect(requireErr.requireStatement.line).toBe(10);
      expect(requireErr.message).toContain('IRDebugDemo.cash:10');
      expect(requireErr.message).toContain('Input x must be positive');
    });

    it('reports exact custom require message and line number for final implicit failing require', async () => {
      const utxo = getLargestUtxo(await contract.getUtxos());
      const txBuilder = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.verify(20n, false))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n });

      let caught: unknown;
      try {
        await txBuilder.send();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FailedRequireError);
      const requireErr = caught as FailedRequireError;
      expect(requireErr.requireStatement.message).toBe('Custom IR failure message');
      expect(requireErr.requireStatement.line).toBe(11);
      expect(requireErr.message).toContain('IRDebugDemo.cash:11');
      expect(requireErr.message).toContain('Custom IR failure message');
    });

    it('emits decoded console.log runtime values and exact source lines on passing transaction', async () => {
      const utxo = getLargestUtxo(await contract.getUtxos());
      const txBuilder = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.verify(27n, true))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n });

      expect(txBuilder).toLog('[Input #0] IRDebugDemo.cash:7 branch: bonus 42');
      expect(txBuilder).toLog('[Input #0] IRDebugDemo.cash:9 val: 27 total: 42');

      const tx = await txBuilder.send();
      expect(getTxOutputs(tx)).toEqual([{ to: aliceAddress, amount: utxo.satoshis - 1_000n }]);
    });

    it('only logs the executed branch when bonus=false', async () => {
      const utxo = getLargestUtxo(await contract.getUtxos());
      const txBuilder = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.verify(32n, false))
        .addOutput({ to: aliceAddress, amount: utxo.satoshis - 1_000n });

      expect(txBuilder).not.toLog(/branch: bonus/);
      expect(txBuilder).toLog('[Input #0] IRDebugDemo.cash:9 val: 32 total: 42');

      const tx = await txBuilder.send();
      expect(getTxOutputs(tx)).toEqual([{ to: aliceAddress, amount: utxo.satoshis - 1_000n }]);
    });
  });
});
