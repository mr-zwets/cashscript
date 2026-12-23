import { compileString } from 'cashc';
import { Contract, MockNetworkProvider, TransactionBuilder } from '../src/index.js';
import { randomUtxo } from '../src/utils.js';
import '../src/test/VitestExtensions.js';

const SOURCE = `function requirePositive(int value) {
  require(value > 0, "value must be positive");
}

contract Test() {
  function callFunction(int a) {
    requirePositive(a);
    require(a < 100);
  }

  function reuseCondition(int a, int b) {
    bool isEqual = a == b;
    if (isEqual) {
      require(a > 5);
    }
    require(isEqual, "a and b must be equal");
  }

  function splitBytes(int a) {
    bytes prefix = bytes(a).split(4)[0];
    require(prefix == 0x01);
  }

  function logSum(int a, int b) {
    int sum = a + b;
    console.log("sum is", sum);
    require(sum == 3, "sum must be 3");
  }
}`;

describe('Debugging contracts that are compiled with CashIR', () => {
  const provider = new MockNetworkProvider();
  const contract = new Contract(compileString(SOURCE, { ir: true }), [], { provider });

  const spend = (functionName: keyof typeof contract.unlock, ...args: bigint[]): TransactionBuilder => {
    const utxo = provider.addUtxo(contract.address, randomUtxo());
    return new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock[functionName](...args))
      .addOutput({ to: contract.address, amount: 1000n });
  };

  it('shows the message and call stack of a require in a function', () => {
    expect(spend('callFunction', 0n)).toFailRequireWith('value must be positive');
    expect(spend('callFunction', 0n))
      .toFailRequireWith(`  at requirePositive (Test.cash:2) — require(value > 0, "value must be positive");
  at Test.cash:7 — requirePositive(a)`);
  });

  it('shows the message of a final require that uses an earlier condition', () => {
    expect(spend('reuseCondition', 1n, 2n)).toFailRequireWith('Test.cash:16 Require statement failed');
    expect(spend('reuseCondition', 1n, 2n)).toFailRequireWith('a and b must be equal');
    expect(spend('reuseCondition', 6n, 6n)).not.toFailRequire();
  });

  it('shows the line of a failed split', () => {
    expect(() => spend('splitBytes', 1n).debug()).toThrow('Test.cash:20 Error in transaction');
  });

  it('logs values, also when a later require fails', () => {
    expect(spend('logSum', 1n, 2n)).toLog('[Input #0] Test.cash:26 sum is 3');
    expect(spend('logSum', 2n, 2n)).toLog('[Input #0] Test.cash:26 sum is 4');
    expect(spend('logSum', 2n, 2n)).toFailRequireWith('sum must be 3');
  });
});
