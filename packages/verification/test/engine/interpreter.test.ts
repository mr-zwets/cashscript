import { beforeAll, describe, expect, it } from 'vitest';
import { declareTx } from '../../src/engine/model.js';
import { interpret, type Path } from '../../src/engine/script/interpreter.js';
import { Op, bytesToNum } from '../../src/engine/script/script.js';
import { numToBytes } from '../../src/engine/script/value.js';
import { getContext, type Bool, type Z3 } from '../../src/engine/z3.js';

let z3: Z3;
beforeAll(async () => {
  z3 = await getContext();
});

/** Small faithfulness regressions for bugs the libauth oracle found in the interpreter's stack machine. */
describe('interpreter faithfulness regressions', () => {
  it('CScriptNum decoding is sign-magnitude and round-trips the encoder', () => {
    expect(bytesToNum(Uint8Array.of(0x81))).toBe(-1);
    expect(bytesToNum(Uint8Array.of(0x80))).toBe(0); // negative zero
    expect(bytesToNum(Uint8Array.of(0x00, 0xff))).toBe(-0x7f00);
    expect(bytesToNum(Uint8Array.of(0xff, 0x00))).toBe(0xff);
    for (const n of [0, 1, -1, 127, -127, 128, -128, 1000, -1000, 2 ** 31, -(2 ** 31)])
      expect(bytesToNum(numToBytes(n))).toBe(n);
  });

  it('OP_CHECKDATASIG(VERIFY) consumes three operands (sig, message, pubkey), OP_CHECKSIG two', () => {
    const tx = declareTx(z3, 1, 1);
    const run = (script: (number | Uint8Array)[]): Path[] => interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
    const three = [Uint8Array.of(1), Uint8Array.of(2), Uint8Array.of(3)];
    // Three items in, none left: a following OP_1 makes the script end with a single truthy item.
    expect(run([...three, Op.OP_CHECKDATASIGVERIFY, Op.OP_1])).toHaveLength(1);
    expect(run([...three, Op.OP_CHECKDATASIG])).toHaveLength(1);
    expect(() => run([Uint8Array.of(1), Uint8Array.of(2), Op.OP_CHECKDATASIGVERIFY])).toThrow('stack underflow');
    expect(run([Uint8Array.of(1), Uint8Array.of(2), Op.OP_CHECKSIGVERIFY, Op.OP_1])).toHaveLength(1);
  });

  it('OP_NUMNOTEQUAL negates OP_NUMEQUAL on concrete operands', () => {
    const tx = declareTx(z3, 1, 1);
    const run = (script: (number | Uint8Array)[]): Path[] => interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
    // 5 != 6 holds, so VERIFY passes and one path ends on OP_1; 5 != 5 fails the VERIFY and leaves no path
    expect(run([Uint8Array.of(5), Uint8Array.of(6), Op.OP_NUMNOTEQUAL, Op.OP_VERIFY, Op.OP_1])).toHaveLength(1);
    expect(run([Uint8Array.of(5), Uint8Array.of(5), Op.OP_NUMNOTEQUAL, Op.OP_VERIFY, Op.OP_1])).toHaveLength(0);
  });
});

/** A branch with no else that only adds requires is taken as one path carrying `A → C`. */
describe('constraint-only branch merging', () => {
  // The output count above two, then a require on two output values: an exact condition and an exact body
  const cond = [Op.OP_TXOUTPUTCOUNT, Op.OP_2, Op.OP_GREATERTHAN];
  const body = [Op.OP_1, Op.OP_OUTPUTVALUE, Op.OP_0, Op.OP_OUTPUTVALUE, Op.OP_NUMEQUALVERIFY];
  const either = (paths: { constraints: Bool[] }[]): Bool => z3.Or(...paths.map((p) => z3.And(...p.constraints)));

  [Op.OP_IF, Op.OP_NOTIF].forEach((ifOp) => {
    it(`${ifOp === Op.OP_IF ? 'OP_IF' : 'OP_NOTIF'}: one path, equivalent to the fork an empty else forces`, () => {
      const tx = declareTx(z3, 1, 3);
      const run = (script: (number | Uint8Array)[]): Path[] =>
        interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
      const merged = run([...cond, ifOp, ...body, Op.OP_ENDIF, Op.OP_1]);
      // An empty OP_ELSE runs the same in the VM but is not merged, so it is the fork
      const forked = run([...cond, ifOp, ...body, Op.OP_ELSE, Op.OP_ENDIF, Op.OP_1]);
      expect(merged).toHaveLength(1);
      expect(forked).toHaveLength(2);
      const s = new z3.Solver();
      s.add(z3.Not(z3.Eq(either(merged), either(forked))));
      return s.check().then((r) => expect(r).toBe('unsat'));
    });
  });

  it('a body that leaves the stack changed, or a condition kept for later, still forks', () => {
    const tx = declareTx(z3, 1, 3);
    const run = (script: (number | Uint8Array)[]): Path[] => interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
    expect(run([...cond, Op.OP_IF, Op.OP_1, Op.OP_ENDIF, Op.OP_DEPTH, Op.OP_DROP, Op.OP_1])).toHaveLength(2);
    expect(run([...cond, Op.OP_DUP, Op.OP_IF, ...body, Op.OP_ENDIF, Op.OP_DROP, Op.OP_1])).toHaveLength(2);
  });

  it('a body the probe finds infeasible forks, and the taken branch is pruned as before', () => {
    const tx = declareTx(z3, 1, 3);
    const run = (script: (number | Uint8Array)[]): Path[] => interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
    // A concrete-false require, and a read of output 3 past the capacity of 3: only the untaken branch is left
    expect(run([...cond, Op.OP_IF, Op.OP_0, Op.OP_VERIFY, Op.OP_ENDIF, Op.OP_1])).toHaveLength(1);
    expect(run([...cond, Op.OP_IF, Op.OP_3, Op.OP_OUTPUTVALUE, Op.OP_DROP, Op.OP_ENDIF, Op.OP_1])).toHaveLength(1);
    // The surviving path is the untaken branch, the same as the fork an empty else forces
    const merged = run([...cond, Op.OP_IF, Op.OP_0, Op.OP_VERIFY, Op.OP_ENDIF, Op.OP_1]);
    const forked = run([...cond, Op.OP_IF, Op.OP_0, Op.OP_VERIFY, Op.OP_ELSE, Op.OP_ENDIF, Op.OP_1]);
    const s = new z3.Solver();
    s.add(z3.Not(z3.Eq(either(merged), either(forked))));
    return s.check().then((r) => expect(r).toBe('unsat'));
  });
});

/** The OP_DEFINE / OP_INVOKE pre-pass, which the interpreter runs before executing an artifact. */
describe('inlineFunctions', () => {
  it('inlines a body that invokes an earlier definition, as cashc emits for a shared constant used inside a shared function', async () => {
    const { inlineFunctions } = await import('../../src/engine/script/script.js');
    const constantBody = Uint8Array.of(0x02, 0xe8, 0x03); // push 1000
    const helperBody = Uint8Array.of(Op.OP_0, Op.OP_INVOKE, Op.OP_MAX); // max(x, 1000)
    const script = [
      constantBody,
      Op.OP_0,
      Op.OP_DEFINE,
      helperBody,
      Op.OP_1,
      Op.OP_DEFINE,
      Uint8Array.of(0x05),
      Op.OP_1,
      Op.OP_INVOKE,
    ];
    expect(inlineFunctions(script)).toEqual([Uint8Array.of(0x05), Uint8Array.of(0xe8, 0x03), Op.OP_MAX]);
  });

  it('rejects a redefined identifier and a definition nested in a body, which it does not model', async () => {
    const { inlineFunctions } = await import('../../src/engine/script/script.js');
    const push1 = Uint8Array.of(0x51);
    expect(() => inlineFunctions([push1, Op.OP_0, Op.OP_DEFINE, push1, Op.OP_0, Op.OP_DEFINE])).toThrow(
      'OP_DEFINE redefines function 0',
    );
    // body: <0x51> OP_1 OP_DEFINE, a definition inside a definition
    const nested = Uint8Array.of(0x01, 0x51, Op.OP_1, Op.OP_DEFINE);
    expect(() => inlineFunctions([nested, Op.OP_0, Op.OP_DEFINE])).toThrow(
      'OP_DEFINE inside a function body is not modelled',
    );
  });
});
