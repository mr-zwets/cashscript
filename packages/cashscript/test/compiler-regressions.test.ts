import { binToHex } from '@bitauth/libauth';
import { compileString } from 'cashc';
import { Contract, FunctionArgument, MockNetworkProvider, randomUtxo, TransactionBuilder } from '../src/index.js';

const spend = (source: string, args: FunctionArgument[], opReturn: string[] = []): (() => unknown) => {
  const provider = new MockNetworkProvider();
  const contract = new Contract(compileString(source), [], { provider });
  const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 10_000n }));

  return () => {
    const builder = new TransactionBuilder({ provider }).addInput(utxo, contract.unlock.spend(...args));
    if (opReturn.length > 0) builder.addOpReturnOutput(opReturn);
    return builder.addOutput({ to: contract.address, amount: 1000n }).debug();
  };
};

describe('for loops that start with the final use of other variables', () => {
  const source = `
    contract Test() {
      function spend(int a, int b, int total) {
        int sum = 0;
        for (int i = a + b; i < 10; i++) { sum += i; }
        int i = 7;
        require(i + sum == total, "wrong total");
        console.log("i is", i);
        require(sum > 0);
      }
    }`;

  it('computes the right result', () => {
    expect(spend(source, [3n, 5n, 24n])).not.toThrow();
    expect(spend(source, [3n, 5n, 25n])).toThrow('wrong total');
  });

  it('logs the variable that is in scope', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    spend(source, [3n, 5n, 24n])();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('i is 7'));
    log.mockRestore();
  });
});

describe('adding to empty bytes', () => {
  it('keeps the length of the other value', () => {
    const source = `
      contract Test() {
        function spend(bytes20 hash) {
          bytes20 same = 0x + hash;
          require(tx.outputs[0].lockingBytecode == new LockingBytecodeNullData([0x + same]), "wrong output");
        }
      }`;
    const hash = new Uint8Array(20).fill(7);
    expect(spend(source, [hash], [`0x${binToHex(hash)}`])).not.toThrow();
    expect(spend(source, [hash], [`0x${'08'.repeat(20)}`])).toThrow('wrong output');
  });

  it('does not allow a struct cast of the wrong length', () => {
    const source = `
      struct State { bytes4 id; uint32 credit; }
      contract Test() { function spend(bytes8 x) { require(State(0x + x.split(3)[0]).credit == 5); } }`;
    expect(() => compileString(source)).toThrow(/bytes3/);
  });
});
