import { hexToBin } from '@bitauth/libauth';
import { compileString } from 'cashc';
import {
  Contract,
  MockNetworkProvider,
  TransactionBuilder,
  createStructCodecs,
  randomToken,
  randomUtxo,
} from '../../src/index.js';

describe('Packed Commitment Structs (e2e)', () => {
  const loanVaultSource = `
    struct LoanState {
      byte id;
      bytes6 debt;
      byte redeemed;
    }

    contract LoanVault(LoanState initialMarker) {
      function repayWithUpdate(int payment) {
        LoanState loan = LoanState.check(tx.inputs[this.activeInputIndex].nftCommitment);
        require(loan.id == initialMarker.id, "Invalid loan id");
        require(loan.redeemed == 0x00, "Loan already redeemed");

        int currentDebt = int(loan.debt);
        require(payment > 0 && payment <= currentDebt, "Invalid repayment amount");

        LoanState updated = loan.with({ debt: toPaddedBytes(currentDebt - payment, 6) });
        require(tx.outputs[0].nftCommitment == updated, "Commitment mismatch");
      }

      function repayWithDestructuring(int payment) {
        LoanState { id, debt, redeemed } = LoanState.check(tx.inputs[this.activeInputIndex].nftCommitment);
        require(id == initialMarker.id, "Invalid loan id");
        require(redeemed == 0x00, "Loan already redeemed");

        int remaining = int(debt) - payment;
        require(remaining >= 0, "Payment exceeds debt");

        byte nextRedeemed = 0x00;
        if (remaining == 0) {
          nextRedeemed = 0x01;
        }

        LoanState next = LoanState({
          redeemed: nextRedeemed,
          id: id,
          debt: toPaddedBytes(remaining, 6),
        });
        require(tx.outputs[0].nftCommitment == next, "Commitment mismatch");
      }
    }
  `;

  it('spends a CashTokens covenant using .with() updates and reports exact require errors on failure', async () => {
    const artifact = compileString(loanVaultSource);
    expect(artifact.structs).toHaveLength(1);
    expect(artifact.structs?.[0].name).toBe('LoanState');

    const provider = new MockNetworkProvider();
    // Initial marker: id=0x01, debt=0x000000000000, redeemed=0x00
    const initialMarker = hexToBin('0100000000000000');
    const contract = new Contract(artifact, [initialMarker], { provider });

    // 1000 in 6-byte little-endian script number = 0xe80300000000
    // id=0x01, debt=1000 (e80300000000), redeemed=0x00
    const tokenCategory = randomToken().category;
    const inputCommitment = '01e8030000000000';
    // After paying 400 -> remaining debt = 600 = 0x580200000000
    const expectedOutputCommitment = '0158020000000000';

    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // Passing transaction using .with()
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.repayWithUpdate(400n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedOutputCommitment },
        },
      });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();

    // Failing transaction with payment > debt triggers exact custom require message & line
    const utxo2 = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo2);
    const [contractUtxo2] = (await contract.getUtxos()).filter((u) => u.txid === utxo2.txid);

    const failingTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo2, contract.unlock.repayWithUpdate(2000n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedOutputCommitment },
        },
      });

    expect(failingTx).toFailRequireWith('Invalid repayment amount');
  });

  it('spends a CashTokens covenant using sequential-split destructuring and named struct literal', async () => {
    const artifact = compileString(loanVaultSource);
    const provider = new MockNetworkProvider();
    const initialMarker = hexToBin('0100000000000000');
    const contract = new Contract(artifact, [initialMarker], { provider });

    const tokenCategory = randomToken().category;
    // id=0x01, debt=1000 (e80300000000), redeemed=0x00
    const inputCommitment = '01e8030000000000';
    // Paying full 1000 -> remaining debt = 0 (000000000000), redeemed = 0x01
    const redeemedCommitment = '0100000000000001';

    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    const tx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.repayWithDestructuring(1000n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: redeemedCommitment },
        },
      });

    expect(() => tx.debug()).not.toThrow();
    await expect(tx.send()).resolves.toBeDefined();
  });

  it('spends a covenant with a dynamic-tail struct commitment', async () => {
    const artifact = compileString(`
      struct MemoPacket {
        byte tag;
        bytes2 nonce;
        bytes memo;
      }

      contract MemoVault() {
        function bumpNonce(MemoPacket expected) {
          MemoPacket current = MemoPacket.check(tx.inputs[this.activeInputIndex].nftCommitment);
          require(current.tag == 0xaa);
          MemoPacket next = current.with({ nonce: toPaddedBytes(int(current.nonce) + 1, 2) });
          require(next == expected);
          require(tx.outputs[0].nftCommitment == next);
        }
      }
    `);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });

    const tokenCategory = randomToken().category;
    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: 'aa05001122334455667788' },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // nonce 5 (0x0500) -> 6 (0x0600), dynamic tail '1122334455667788' preserved verbatim
    const expectedNext = 'aa06001122334455667788';

    const tx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.bumpNonce(hexToBin(expectedNext)))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedNext },
        },
      });

    expect(() => tx.debug()).not.toThrow();
    await expect(tx.send()).resolves.toBeDefined();
  });

  it('rejects wrong-length unbounded bytes in LoanState.check(raw) cast and destructuring at runtime', async () => {
    const artifact = compileString(loanVaultSource);
    const provider = new MockNetworkProvider();
    const initialMarker = hexToBin('0100000000000000');
    const contract = new Contract(artifact, [initialMarker], { provider });
    const tokenCategory = randomToken().category;

    // 7-byte (too short) and 12-byte (too long) commitments must fail the automatic length guard
    for (const badCommitment of ['01e80300000000', '01e803000000000011223344']) {
      const utxoA = randomUtxo({
        satoshis: 100_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: badCommitment },
        },
      });
      provider.addUtxo(contract.tokenAddress, utxoA);
      const [fetchedA] = (await contract.getUtxos()).filter((u) => u.txid === utxoA.txid);

      const badCastTx = new TransactionBuilder({ provider })
        .addInput(fetchedA, contract.unlock.repayWithUpdate(100n))
        .addOutput({
          to: contract.tokenAddress,
          amount: 99_000n,
          token: {
            category: tokenCategory,
            amount: 0n,
            nft: { capability: 'mutable', commitment: '0184030000000000' },
          },
        });
      expect(badCastTx).toFailRequireWith("Struct 'LoanState' requires exactly 8 bytes");

      const badDestructureTx = new TransactionBuilder({ provider })
        .addInput(fetchedA, contract.unlock.repayWithDestructuring(100n))
        .addOutput({
          to: contract.tokenAddress,
          amount: 99_000n,
          token: {
            category: tokenCategory,
            amount: 0n,
            nft: { capability: 'mutable', commitment: '0184030000000000' },
          },
        });
      expect(badDestructureTx).toFailRequireWith("Struct 'LoanState' requires exactly 8 bytes");
    }
  });

  it('rejects too-short dynamic-tail struct function parameters at runtime', async () => {
    const artifact = compileString(`
      struct Packet {
        byte kind;
        bytes4 seq;
        bytes payload;
      }

      contract PacketGate() {
        function accept(Packet incoming) {
          require(incoming.kind == 0xaa, "Wrong kind");
        }
      }
    `);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });

    const utxo = randomUtxo({ satoshis: 100_000n });
    provider.addUtxo(contract.address, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // The SDK refuses a 1-byte argument, since the struct has 5 bytes of fixed fields
    expect(() => contract.unlock.accept(hexToBin('aa'))).toThrow(
      "Parameter 'incoming' of struct 'Packet' needs at least 5 bytes but got 1",
    );

    // The contract refuses it as well, for anyone who does not use the SDK
    const uncheckedContract = new Contract({ ...artifact, structs: undefined }, [], { provider });
    const shortTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, uncheckedContract.unlock.accept(hexToBin('aa')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(shortTx).toFailRequireWith("Struct 'Packet' requires at least 5 bytes");

    // 5-byte argument (empty dynamic tail) satisfies fixedSize (5) -> succeeds!
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.accept(hexToBin('aa00000000')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();
  });

  it('refuses a too-short dynamic-tail struct as constructor argument, since that contract could never be spent', () => {
    const artifact = compileString(`
      struct State { bytes4 id; uint32 credit; bytes memo; }
      contract Test(State state) { function spend() { require(state.credit == 5); } }
    `);

    const provider = new MockNetworkProvider();
    expect(() => new Contract(artifact, [hexToBin('01020304')], { provider })).toThrow(
      "Parameter 'state' of struct 'State' needs at least 8 bytes but got 4",
    );
    expect(() => new Contract(artifact, [hexToBin('0102030405000000')], { provider })).not.toThrow();
  });

  it('retains require side effects in receiver when .with() replaces all fields', async () => {
    const artifact = compileString(`
      struct LoanState {
        byte id;
        bytes6 debt;
        byte redeemed;
      }

      function getValidatedLoan(LoanState s) returns (LoanState) {
        require(s.id == 0x01, "must be id 1");
        return s;
      }

      contract SideEffectCheck() {
        function replaceAll(LoanState loan) {
          LoanState next = getValidatedLoan(loan).with({
            id: 0x01,
            debt: 0x000000000000,
            redeemed: 0x01,
          });
          require(next.redeemed == 0x01);
        }
      }
    `);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });
    const utxo = randomUtxo({ satoshis: 100_000n });
    provider.addUtxo(contract.address, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // Passing loan with id=0x02 MUST fail `must be id 1` even though .with() overwrites all 3 fields
    const failingTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.replaceAll(hexToBin('0200000000000000')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(failingTx).toFailRequireWith('must be id 1');

    // Passing loan with id=0x01 succeeds
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.replaceAll(hexToBin('0100000000000000')))
      .addOutput({ to: contract.address, amount: 99_000n });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();
  });

  it('encodes and decodes commitments with contract.structs and accepts typed struct arguments (#544)', async () => {
    const artifact = compileString(loanVaultSource);
    const provider = new MockNetworkProvider();

    // Pass a typed struct object directly to the constructor (using artifact.constructorInputs[0].struct)
    const contract = new Contract(artifact, [{ id: '01', debt: '000000000000', redeemed: '00' }], { provider });

    const tokenCategory = randomToken().category;
    const inputCommitment = contract.structs.LoanState.encodeHex({
      id: '01',
      debt: 'e80300000000',
      redeemed: '00',
    });
    const decodedInput = contract.structs.LoanState.decode(inputCommitment);
    expect(decodedInput).toEqual({
      id: hexToBin('01'),
      debt: hexToBin('e80300000000'),
      redeemed: hexToBin('00'),
    });

    const expectedOutputCommitment = contract.structs.LoanState.encodeHex({
      ...decodedInput,
      debt: '580200000000',
    });

    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.repayWithUpdate(400n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedOutputCommitment },
        },
      });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();
  });

  it('accepts typed struct objects in contract.unlock for dynamic-tail structs and rejects invalid objects (#544)', async () => {
    const artifact = compileString(`
      struct MemoPacket {
        byte tag;
        bytes2 nonce;
        bytes memo;
      }

      contract MemoVault() {
        function bumpNonce(MemoPacket expected) {
          MemoPacket current = MemoPacket.check(tx.inputs[this.activeInputIndex].nftCommitment);
          require(current.tag == 0xaa, "Wrong tag");
          MemoPacket next = current.with({ nonce: toPaddedBytes(int(current.nonce) + 1, 2) });
          require(next == expected, "Expected mismatch");
          require(tx.outputs[0].nftCommitment == next, "Output mismatch");
        }
      }
    `);

    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });

    const tokenCategory = randomToken().category;
    const inputCommitment = contract.structs.MemoPacket.encodeHex({
      tag: 'aa',
      nonce: '0500',
      memo: '1122334455667788',
    });
    const expectedNext = {
      tag: 'aa',
      nonce: '0600',
      memo: '1122334455667788',
    };
    const expectedNextHex = contract.structs.MemoPacket.encodeHex(expectedNext);

    const utxo = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo);
    const [contractUtxo] = await contract.getUtxos();

    // Passing a typed struct object to contract.unlock.bumpNonce succeeds
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.bumpNonce(expectedNext))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedNextHex },
        },
      });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();

    // Failing tx using a typed struct object still debugs and produces Bitauth URI cleanly
    const utxo2 = randomUtxo({
      satoshis: 100_000n,
      token: {
        category: tokenCategory,
        amount: 0n,
        nft: { capability: 'mutable', commitment: inputCommitment },
      },
    });
    provider.addUtxo(contract.tokenAddress, utxo2);
    const [contractUtxo2] = (await contract.getUtxos()).filter((u) => u.txid === utxo2.txid);

    const mismatchTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo2, contract.unlock.bumpNonce({ tag: 'aa', nonce: '0700', memo: '1122334455667788' }))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: expectedNextHex },
        },
      });
    expect(mismatchTx).toFailRequireWith('Expected mismatch');

    // Invalid struct object field typo / wrong size throws immediately
    expect(() => contract.unlock.bumpNonce({ tag: 'aa', noncee: '0600', nonce: '0600', memo: '' })).toThrow(
      /Unexpected field 'noncee'/,
    );
    expect(() => contract.unlock.bumpNonce({ tag: 'aabb', nonce: '0600', memo: '' })).toThrow(/requires exactly 1 bytes/);

    // Passing a plain object to a non-struct parameter throws clearly
    const nonStructArtifact = compileString(`
      contract Plain() {
        function check(bytes8 raw) {
          require(raw.length == 8);
        }
      }
    `);
    const plainContract = new Contract(nonStructArtifact, [], { provider });
    expect(() => plainContract.unlock.check({ raw: '0000000000000000' })).toThrow(/not a struct/);
  });

  it('supports nested struct objects end-to-end across constructor, contract.unlock, contract.structs, createStructCodecs, and contract.eval', async () => {
    const artifact = compileString(
      `
      struct InnerCfg {
        int16 minFee;
        int16 maxFee;
      }

      struct OuterState {
        InnerCfg cfg;
        int32 nonce;
      }

      function bumpState(OuterState state) returns (OuterState) {
        return state.with({
          cfg: state.cfg.with({ minFee: state.cfg.minFee + 1 }),
          nonce: state.nonce + 1,
        });
      }

      contract NestedVault(OuterState initial) {
        function advance(OuterState expected) {
          OuterState current = OuterState.check(tx.inputs[this.activeInputIndex].nftCommitment);
          require(current.cfg == initial.cfg, "Unexpected cfg");
          OuterState next = bumpState(current);
          require(next == expected, "Expected mismatch");
          require(tx.outputs[0].nftCommitment == next, "Output mismatch");
        }
      }
    `,
      { exportPureFunctions: true },
    );

    const provider = new MockNetworkProvider();
    const codecs = createStructCodecs(artifact);

    const initialState = { cfg: { minFee: 10n, maxFee: 500n }, nonce: 1n };
    const contract = new Contract(artifact, [initialState], { provider });

    // contract.eval accepts nested struct objects and returns recursively decoded nested objects
    const nextState = contract.eval.bumpState(initialState) as {
      cfg: { minFee: bigint; maxFee: bigint };
      nonce: bigint;
    };
    expect(nextState).toEqual({ cfg: { minFee: 11n, maxFee: 500n }, nonce: 2n });

    // Standalone createStructCodecs matches contract.structs byte-for-byte
    const inputCommitment = codecs.OuterState.encodeHex(initialState);
    const outputCommitment = contract.structs.OuterState.encodeHex(nextState);
    expect(contract.structs.OuterState.encodeHex(initialState)).toBe(inputCommitment);
    expect(codecs.OuterState.decode(outputCommitment)).toEqual(nextState);

    const tokenCategory = randomToken().category;
    provider.addUtxo(
      contract.tokenAddress,
      randomUtxo({
        satoshis: 100_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: inputCommitment },
        },
      }),
    );
    const [contractUtxo] = await contract.getUtxos();

    // contract.unlock accepts the nested struct object directly
    const validTx = new TransactionBuilder({ provider })
      .addInput(contractUtxo, contract.unlock.advance(nextState))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: {
          category: tokenCategory,
          amount: 0n,
          nft: { capability: 'mutable', commitment: outputCommitment },
        },
      });

    expect(() => validTx.debug()).not.toThrow();
    await expect(validTx.send()).resolves.toBeDefined();
  });

  describe('length checks on pubkey, sig and datasig fields', () => {
    // The parameter is declared as `bytes`, so that the SDK accepts any length, like a malicious spender could
    const createTransaction = (type: string, newEntry: string, valueLength: number): TransactionBuilder => {
      const artifact = compileString(`
        struct Entry {
          ${type} value;
          byte flag;
          bytes memo;
        }

        contract Test() {
          function spend(bytes value, Entry old) {
            Entry entry = ${newEntry};
            require(entry.flag == old.flag);
          }
        }
      `);

      const provider = new MockNetworkProvider();
      const contract = new Contract(artifact, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));
      const unlocker = contract.unlock.spend(new Uint8Array(valueLength).fill(1), new Uint8Array(100));

      return new TransactionBuilder({ provider })
        .addInput(utxo, unlocker)
        .addOutput({ to: contract.address, amount: 99_000n });
    };

    it.each([
      { type: 'pubkey', size: 33 },
      { type: 'sig', size: 65 },
      { type: 'datasig', size: 64 },
    ])('only accepts a $type of $size bytes', ({ type, size }) => {
      const message = `Field 'value' of struct 'Entry' requires exactly ${size} bytes`;
      const literal = `Entry({ value: ${type}(value), flag: old.flag, memo: old.memo })`;
      const update = `old.with({ value: ${type}(value) })`;

      [literal, update].forEach((newEntry) => {
        expect(() => createTransaction(type, newEntry, size).debug()).not.toThrow();
        expect(createTransaction(type, newEntry, size + 1)).toFailRequireWith(message);
        expect(createTransaction(type, newEntry, size - 1)).toFailRequireWith(message);
      });
    });

    it('does not let an oversized pubkey shift bytes into the next field of a fixed-size struct', () => {
      const artifact = compileString(`
        struct Keys {
          pubkey first;
          byte flag;
          pubkey second;
        }

        contract Test() {
          function spend(bytes first, bytes second) {
            Keys keys = Keys({ first: pubkey(first), flag: 0x00, second: pubkey(second) });
            require(keys.flag == 0x01);
          }
        }
      `);

      const provider = new MockNetworkProvider();
      const contract = new Contract(artifact, [], { provider });
      const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000n }));

      // The total length is correct, but the last byte of `first` ends up in the position of `flag`
      const transaction = new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spend(new Uint8Array(34).fill(1), new Uint8Array(32)))
        .addOutput({ to: contract.address, amount: 99_000n });

      expect(transaction).toFailRequireWith("Field 'first' of struct 'Keys' requires exactly 33 bytes");
    });

    it.each([
      { name: 'copied from another struct', value: 'old.value' },
      { name: 'cast from bytes33', value: 'pubkey(key)' },
    ])('does not add a check for a value that is $name', ({ value }) => {
      const artifact = compileString(`
        struct Entry {
          pubkey value;
          byte flag;
        }

        contract Test() {
          function spend(Entry old, bytes33 key) {
            require(bytes(key) != bytes(old.value));
            Entry next = Entry({ value: ${value}, flag: 0x00 });
            require(tx.outputs[0].nftCommitment == next);
          }
        }
      `);

      expect(artifact.debug?.requires.map(({ message }) => message)).not.toContain(
        "Field 'value' of struct 'Entry' requires exactly 33 bytes",
      );
    });
  });
});
