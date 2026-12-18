import { Capability, Script, declareTx, type SymbolicTx } from '../../src/engine/model.js';
import {
  Universe,
  evaluateWithLibauth,
  fixTx,
  scriptToBytecode,
  type ConcreteTx,
  type ConcreteUtxo,
} from '../../src/engine/oracle/concrete.js';
import { interpret } from '../../src/engine/script/interpreter.js';
import { Op, type Script as ScriptOps } from '../../src/engine/script/script.js';
import { getContext, newSolver, type Z3 } from '../../src/engine/z3.js';
import { Z3_BIN } from '../support/corpus.js';

// The opcodes the interpreter handles as opaque (bit shifts, OP_INVERT, OP_WITHIN, OP_REVERSEBYTES, OP_INPUTBYTECODE,
// OP_CHECKMULTISIG): each must keep the stack exactly as the VM does, so whatever libauth accepts the model admits, and
// a requirement on an opaque result must not be turned into a constraint (the model admits both outcomes).

const CONTRACT = Script.FIRST_CONTRACT;
let z3: Z3;
let tx: SymbolicTx;
beforeAll(async () => {
  z3 = await getContext();
  tx = declareTx(z3, 2, 2);
});

const utxo = (script: number, commitment: number[] = [1]): ConcreteUtxo => ({
  category: 1,
  capability: Capability.IMMUTABLE,
  script,
  commitment: Uint8Array.from(commitment),
  fts: 0n,
  value: 1000n,
});
const transaction: ConcreteTx = {
  inputs: [utxo(CONTRACT), utxo(Script.ATTACKER, [2])],
  outputs: [utxo(Script.ATTACKER)],
};

async function differential(body: ScriptOps, args: Uint8Array[] = []): Promise<{ real: boolean; admits: boolean }> {
  const universe = new Universe(5);
  universe.setScript(CONTRACT, scriptToBytecode(body));
  const real = evaluateWithLibauth(universe, transaction, 0, args).ok;
  const paths = interpret(z3, tx, body, { activeIndex: 0, initialStack: args.map(() => ({ k: 'opaque' })) });
  const solver = newSolver(z3);
  fixTx(z3, solver, tx, transaction);
  let admits = false;
  for (const path of paths) {
    solver.push();
    solver.add(...path.constraints);
    if ((await solver.check()) === 'sat') admits = true;
    solver.pop();
  }
  return { real, admits };
}

const n = (value: number): Uint8Array => (value === 0 ? new Uint8Array() : Uint8Array.of(value));
const key = (): Uint8Array => Uint8Array.from([0x02, ...new Array(32).fill(7)]);

const cases: { name: string; body: ScriptOps; args?: Uint8Array[] }[] = [
  { name: 'OP_WITHIN true', body: [n(5), n(3), n(10), Op.OP_WITHIN, Op.OP_VERIFY, Op.OP_1] },
  { name: 'OP_WITHIN false', body: [n(5), n(6), n(10), Op.OP_WITHIN, Op.OP_NOT, Op.OP_VERIFY, Op.OP_1] },
  {
    name: 'OP_INVERT keeps the item count',
    body: [Uint8Array.of(0x0f, 0xf0), Op.OP_INVERT, Op.OP_SIZE, Op.OP_NIP, Op.OP_2, Op.OP_NUMEQUAL],
  },
  { name: 'OP_REVERSEBYTES', body: [Uint8Array.of(1, 2, 3), Op.OP_REVERSEBYTES, Uint8Array.of(3, 2, 1), Op.OP_EQUAL] },
  { name: 'OP_LSHIFTNUM', body: [n(3), n(2), Op.OP_LSHIFTNUM, n(12), Op.OP_NUMEQUAL] },
  { name: 'OP_RSHIFTNUM', body: [n(12), n(2), Op.OP_RSHIFTNUM, n(3), Op.OP_NUMEQUAL] },
  { name: 'OP_LSHIFTBIN', body: [Uint8Array.of(0x01), n(1), Op.OP_LSHIFTBIN, Uint8Array.of(0x02), Op.OP_EQUAL] },
  { name: 'OP_RSHIFTBIN', body: [Uint8Array.of(0x02), n(1), Op.OP_RSHIFTBIN, Uint8Array.of(0x01), Op.OP_EQUAL] },
  { name: 'OP_INPUTBYTECODE of an existing input', body: [Op.OP_1, Op.OP_INPUTBYTECODE, Op.OP_DROP, Op.OP_1] },
  // an index outside the transaction fails in the VM, and the model prunes the path
  { name: 'OP_INPUTBYTECODE past the inputs', body: [Op.OP_3, Op.OP_INPUTBYTECODE, Op.OP_DROP, Op.OP_1] },
  {
    // the dummy, no signatures, zero signatures required, one key, one key: an empty multisig is true
    name: 'OP_CHECKMULTISIG 0-of-1',
    body: [Op.OP_0, Op.OP_0, key(), Op.OP_1, Op.OP_CHECKMULTISIG],
  },
  { name: 'OP_CHECKMULTISIGVERIFY 0-of-1', body: [Op.OP_0, Op.OP_0, key(), Op.OP_1, Op.OP_CHECKMULTISIGVERIFY, Op.OP_1] },
];

describe.skipIf(!Z3_BIN)('opaque opcodes vs libauth', () => {
  for (const testCase of cases) {
    it(`${testCase.name}: whatever libauth accepts, the model admits`, async () => {
      const { real, admits } = await differential(testCase.body, testCase.args);
      if (real) expect(admits).toBe(true);
      // the out-of-range read is the one case the model decides, and it decides like the VM
      if (testCase.name.includes('past the inputs')) expect({ real, admits }).toEqual({ real: false, admits: false });
    });
  }

  it('a requirement on an opaque result is not a constraint: the model admits both outcomes', async () => {
    // libauth rejects this script (3 is not within [6, 10)); the model, which keeps OP_WITHIN opaque, admits it
    const { real, admits } = await differential([n(3), n(6), n(10), Op.OP_WITHIN, Op.OP_VERIFY, Op.OP_1]);
    expect(real).toBe(false);
    expect(admits).toBe(true);
  });

  it('OP_CHECKMULTISIG with a key count that is not a constant is not interpreted', () => {
    expect(() =>
      interpret(z3, tx, [Op.OP_0, Op.OP_0, Op.OP_TXOUTPUTCOUNT, Op.OP_CHECKMULTISIG], { activeIndex: 0, initialStack: [] }),
    ).toThrow();
  });
});
