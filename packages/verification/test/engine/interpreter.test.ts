import { compileString } from 'cashc';
import { beforeAll, describe, expect, it } from 'vitest';
import { Capability, declareTx } from '../../src/engine/model.js';
import {
  ARG,
  argOfLength,
  interpret,
  seedCategory,
  seedOpaque,
  seedScript,
  type Path,
} from '../../src/engine/script/interpreter.js';
import { Op, bytesToNum, inlineFunctions, isTruthyBytes } from '../../src/engine/script/script.js';
import { bigNumToBytes, numToBytes } from '../../src/engine/script/value.js';
import { buildSystem, type Artifact } from '../../src/engine/script/wholeSystem.js';
import { getContext, newSolver, type Bool, type Z3 } from '../../src/engine/z3.js';
import { Z3_BIN } from '../support/corpus.js';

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

  it('handles >53-bit BigInts, >=9-byte truthiness, and >=128-byte pushes without precision loss or looping', () => {
    const tx = declareTx(z3, 1, 1);
    const run = (script: (number | Uint8Array)[]): Path[] => interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
    // 9-byte truthy value whose low byte is 1 and high byte is 0x80 (float64 loses the 1 bit and returns 0!)
    const nineByteTruthy = Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0x80);
    expect(isTruthyBytes(nineByteTruthy)).toBe(true);
    expect(isTruthyBytes(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0x80))).toBe(false);
    expect(run([nineByteTruthy, Op.OP_VERIFY, Op.OP_1])).toHaveLength(1);
    expect(run([nineByteTruthy, Op.OP_IF, Op.OP_1, Op.OP_ELSE, Op.OP_0, Op.OP_ENDIF])).toHaveLength(1);

    // Distinct 64-bit integers beyond 2^53 must not fold to equal
    const a = bigNumToBytes(10_000_000_000_000_000n);
    const b = bigNumToBytes(10_000_000_000_000_001n);
    expect(run([a, b, Op.OP_NUMNOTEQUAL, Op.OP_VERIFY, Op.OP_1])).toHaveLength(1);
    expect(run([a, b, Op.OP_NUMEQUAL, Op.OP_VERIFY, Op.OP_1])).toHaveLength(0);

    // >=128-byte pushes in arithmetic must not overflow float64 to Infinity and spin in numToBytes
    const huge = new Uint8Array(130);
    huge[0] = 1;
    huge[128] = 1;
    expect(run([huge, Op.OP_1, Op.OP_ADD, Op.OP_VERIFY, Op.OP_1])).toHaveLength(1);
    expect(() => numToBytes(Infinity)).toThrow(RangeError);
  });

  it.skipIf(!Z3_BIN)(
    'appendedCategory only pins outpoint + capability to a fresh genesis category when outpointIndex == 0',
    async () => {
      const tx = declareTx(z3, 2, 2);
      // Buggy factory: checks outputs[0].tokenCategory == inputs[0].outpointTransactionHash + 0x02 WITHOUT checking outpointIndex == 0
      const buggy = [
        Op.OP_0,
        Op.OP_OUTPUTTOKENCATEGORY,
        Op.OP_0,
        Op.OP_OUTPOINTTXHASH,
        Uint8Array.of(Capability.MINTING),
        Op.OP_CAT,
        Op.OP_EQUALVERIFY,
        Op.OP_1,
      ];
      const buggyPaths = interpret(z3, tx, buggy, { activeIndex: 0, initialStack: [] });
      expect(buggyPaths).toHaveLength(1);
      // Sibling non-genesis input (outpointIndex == 1) CAN match declared category 1
      const sBuggy = newSolver(z3);
      sBuggy.add(
        ...buggyPaths[0].constraints,
        tx.inputs[0].outpointIndex.eq(1),
        tx.outputs[0].category.eq(1),
        tx.outputs[0].capability.eq(Capability.MINTING),
      );
      expect(await sBuggy.check()).toBe('sat');

      // Correct factory: also enforces inputs[0].outpointIndex == 0 -> cannot equal declared category 1 (outpointTx >= 0)
      const fixed = [Op.OP_0, Op.OP_OUTPOINTINDEX, Op.OP_0, Op.OP_NUMEQUALVERIFY, ...buggy];
      const fixedPaths = interpret(z3, tx, fixed, { activeIndex: 0, initialStack: [] });
      expect(fixedPaths).toHaveLength(1);
      const sFixed = newSolver(z3);
      sFixed.add(
        ...fixedPaths[0].constraints,
        tx.inputs[0].outpointTx.ge(0),
        tx.outputs[0].category.eq(1),
        tx.outputs[0].capability.eq(Capability.MINTING),
      );
      expect(await sFixed.check()).toBe('unsat');

      // split(32)[0] on an outpoint-derived category must preserve outpointGuard so outpointIndex == 1 is still sat
      const splitBuggy = [
        Op.OP_0,
        Op.OP_OUTPUTTOKENCATEGORY,
        Uint8Array.of(32),
        Op.OP_SPLIT,
        Op.OP_DROP,
        Op.OP_0,
        Op.OP_OUTPOINTTXHASH,
        Uint8Array.of(Capability.MINTING),
        Op.OP_CAT,
        Uint8Array.of(32),
        Op.OP_SPLIT,
        Op.OP_DROP,
        Op.OP_EQUALVERIFY,
        Op.OP_1,
      ];
      const splitPaths = interpret(z3, tx, splitBuggy, { activeIndex: 0, initialStack: [] });
      expect(splitPaths).toHaveLength(1);
      const sSplit = newSolver(z3);
      sSplit.add(
        ...splitPaths[0].constraints,
        tx.inputs[0].outpointTx.ge(0),
        tx.inputs[0].outpointIndex.eq(1),
        tx.outputs[0].category.eq(1),
        tx.outputs[0].capability.eq(Capability.MINTING),
      );
      expect(await sSplit.check()).toBe('sat');
    },
  );

  it.skipIf(!Z3_BIN)(
    'OP_ACTIVEBYTECODE compared with a 0x76-prefixed redeem script does not falsely contradict the contract script id',
    async () => {
      const tx = declareTx(z3, 1, 1);
      // OP_ACTIVEBYTECODE == 0x7651 (a redeem script starting with OP_DUP = 0x76)
      const paths = interpret(z3, tx, [Op.OP_ACTIVEBYTECODE, Uint8Array.of(0x76, 0x51), Op.OP_EQUALVERIFY, Op.OP_1], {
        activeIndex: 0,
        initialStack: [],
      });
      expect(paths).toHaveLength(1);
      const s = newSolver(z3);
      s.add(...paths[0].constraints, tx.inputs[0].script.eq(2));
      expect(await s.check()).toBe('sat');
    },
  );

  it.skipIf(!Z3_BIN)(
    'chained category append on a symbolic field does not collapse classes 4..9 into 0x01/0x02',
    async () => {
      const tx = declareTx(z3, 1, 1);
      // (inputs[0].tokenCategory + 0x01) + 0x01 != (0x + 0x01): when input 0 has no token, LHS is 0x0101 != 0x01
      const script = [
        Op.OP_0,
        Op.OP_UTXOTOKENCATEGORY,
        Uint8Array.of(Capability.MUTABLE),
        Op.OP_CAT,
        Uint8Array.of(Capability.MUTABLE),
        Op.OP_CAT,
        Uint8Array.of(),
        Uint8Array.of(Capability.MUTABLE),
        Op.OP_CAT,
        Op.OP_EQUAL,
        Op.OP_NOT,
        Op.OP_VERIFY,
        Op.OP_1,
      ];
      const paths = interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
      expect(paths).toHaveLength(1);
      const s = newSolver(z3);
      s.add(...paths[0].constraints, tx.inputs[0].category.eq(0));
      expect(await s.check()).toBe('sat');
    },
  );

  it('rejects multiple OP_ELSE in one OP_IF block so unsupported control flow degrades to havoc', () => {
    const tx = declareTx(z3, 1, 1);
    const script = [Op.OP_1, Op.OP_IF, Op.OP_1, Op.OP_ELSE, Op.OP_0, Op.OP_ELSE, Op.OP_1, Op.OP_ENDIF];
    expect(() => interpret(z3, tx, script, { activeIndex: 0, initialStack: [] })).toThrow(/multiple OP_ELSE/);
  });
});

/** A branch with no else that only adds requires is taken as one path carrying `A → C`. */
describe('constraint-only branch merging', () => {
  // The output count above two, then a require on two output values: an exact condition and an exact body
  const cond = [Op.OP_TXOUTPUTCOUNT, Op.OP_2, Op.OP_GREATERTHAN];
  const body = [Op.OP_1, Op.OP_OUTPUTVALUE, Op.OP_0, Op.OP_OUTPUTVALUE, Op.OP_NUMEQUALVERIFY];
  const either = (paths: { constraints: Bool[] }[]): Bool => z3.Or(...paths.map((p) => z3.And(...p.constraints)));

  [Op.OP_IF, Op.OP_NOTIF].forEach((ifOp) => {
    it.skipIf(!Z3_BIN)(
      `${ifOp === Op.OP_IF ? 'OP_IF' : 'OP_NOTIF'}: one path, equivalent to the fork an empty else forces`,
      () => {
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
      },
    );
  });

  it('a body that leaves the stack changed, or a condition kept for later, still forks', () => {
    const tx = declareTx(z3, 1, 3);
    const run = (script: (number | Uint8Array)[]): Path[] => interpret(z3, tx, script, { activeIndex: 0, initialStack: [] });
    expect(run([...cond, Op.OP_IF, Op.OP_1, Op.OP_ENDIF, Op.OP_DEPTH, Op.OP_DROP, Op.OP_1])).toHaveLength(2);
    expect(run([...cond, Op.OP_DUP, Op.OP_IF, ...body, Op.OP_ENDIF, Op.OP_DROP, Op.OP_1])).toHaveLength(2);
  });

  it.skipIf(!Z3_BIN)('a body the probe finds infeasible forks, and the taken branch is pruned as before', () => {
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
  it('inlines a body that invokes an earlier definition, as cashc emits for a shared constant used inside a shared function', () => {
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

  it('rejects a redefined identifier and a definition nested in a body, which it does not model', () => {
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

  it('supports empty function bodies and distinct byte-vector identifiers (0x vs 0x00)', () => {
    const push1 = Uint8Array.of(0x51);
    const push2 = Uint8Array.of(0x52);
    // Empty body via OP_0, plus distinct ids 0x (OP_0) and 0x00
    expect(inlineFunctions([Op.OP_0, Op.OP_0, Op.OP_DEFINE, Op.OP_0, Op.OP_INVOKE, Op.OP_1])).toEqual([Op.OP_1]);
    expect(
      inlineFunctions([
        push1,
        Op.OP_0,
        Op.OP_DEFINE,
        push2,
        Uint8Array.of(0x00),
        Op.OP_DEFINE,
        Op.OP_0,
        Op.OP_INVOKE,
        Uint8Array.of(0x00),
        Op.OP_INVOKE,
      ]),
    ).toEqual([Op.OP_1, Op.OP_2]);
  });

  it('buildSystem degrades invalid OP_INVOKE contracts to havoc instead of crashing, and validates domain bounds', () => {
    const badArtifact = {
      contractName: 'Bad',
      bytecode: 'OP_0 OP_INVOKE OP_1',
      constructorInputs: [],
      abi: [{ name: 'f', inputs: [] }],
    };
    const built = buildSystem(z3, {
      nInputs: 2,
      nOutputs: 2,
      categories: [1],
      contracts: [{ name: 'Bad', scriptId: 2, artifact: badArtifact, seeds: [], abiIndices: [0] }],
    });
    expect(built.sites.every((site) => site.havoc !== undefined && site.havoc.includes('OP_INVOKE'))).toBe(true);

    const okArtifact = {
      contractName: 'Ok',
      bytecode: 'OP_1',
      constructorInputs: [],
      abi: [{ name: 'f', inputs: [] }],
    };
    expect(() =>
      buildSystem(z3, {
        nInputs: 45,
        nOutputs: 2,
        categories: [1],
        contracts: [{ name: 'Ok', scriptId: 2, artifact: okArtifact, seeds: [], abiIndices: [0] }],
      }),
    ).toThrow(RangeError);
    expect(() =>
      buildSystem(z3, {
        nInputs: 2,
        nOutputs: 2,
        categories: [20],
        contracts: [{ name: 'Ok', scriptId: 2, artifact: okArtifact, seeds: [], abiIndices: [0] }],
      }),
    ).toThrow(RangeError);
    expect(() =>
      buildSystem(z3, {
        nInputs: 2,
        nOutputs: 2,
        categories: [1],
        contracts: [{ name: 'Ok', scriptId: 0, artifact: okArtifact, seeds: [], abiIndices: [0] }],
      }),
    ).toThrow(RangeError);
  });
});

describe('bounded symbolic-index case-splitting', () => {
  it.skipIf(!Z3_BIN)(
    'forks over valid input and output slots for symbolic parameters i and j with exact guards',
    async () => {
      const artifact = compileString(`
      contract SymIdx(bytes32 cat, bytes targetLock) {
        function spend(int i, int j) {
          require(tx.inputs[i].tokenCategory == cat);
          require(tx.outputs[j].lockingBytecode == targetLock);
        }
      }
    `) as Artifact;
      const built = buildSystem(z3, {
        nInputs: 2,
        nOutputs: 3,
        categories: [1],
        contracts: [
          {
            name: 'SymIdx',
            scriptId: 2,
            artifact,
            seeds: [seedCategory(1), seedScript(3)],
            abiIndices: [0],
          },
        ],
        trackReads: true,
      });
      expect(built.sites).toHaveLength(2);
      expect(built.sites.every((site) => site.havoc === undefined)).toBe(true);
      // 2 inputs x 3 outputs = 6 paths at each site
      expect(built.sites[0].paths).toBe(6);
      expect([...built.sites[0].readLits.keys()].sort((a, b) => a - b)).toEqual([0, 1]);

      // Check Z3 semantics on site 0: with i == 1 and j == 2, input 1 must be present & hold cat 1,
      // and output 2 must be present & carry script 3.
      const argI = z3.Int.const(`${built.tx.prefix}argval.s2.f0.in0.i`);
      const argJ = z3.Int.const(`${built.tx.prefix}argval.s2.f0.in0.j`);
      const satSolver = newSolver(z3);
      satSolver.add(
        ...built.base,
        ...built.definitions,
        ...built.implications,
        built.tx.inputs[0].present,
        built.tx.inputs[0].script.eq(2),
        argI.eq(1),
        argJ.eq(2),
        built.tx.inputs[1].category.eq(1),
        built.tx.outputs[2].script.eq(3),
      );
      expect(await satSolver.check()).toBe('sat');

      // Wrong category on input 1 while i == 1 must be unsat
      const unsatCat = newSolver(z3);
      unsatCat.add(
        ...built.base,
        ...built.definitions,
        ...built.implications,
        built.tx.inputs[0].present,
        built.tx.inputs[0].script.eq(2),
        argI.eq(1),
        argJ.eq(2),
        built.tx.inputs[1].category.neq(1),
      );
      expect(await unsatCat.check()).toBe('unsat');

      // Absent output 2 while j == 2 must be unsat (slot[k].present guard)
      const unsatAbsent = newSolver(z3);
      unsatAbsent.add(
        ...built.base,
        ...built.definitions,
        ...built.implications,
        built.tx.inputs[0].present,
        built.tx.inputs[0].script.eq(2),
        argI.eq(1),
        argJ.eq(2),
        z3.Not(built.tx.outputs[2].present),
      );
      expect(await unsatAbsent.check()).toBe('unsat');
    },
  );

  it('correlates repeated reads of the same symbolic index and linear offsets (i and i + 1) without quadratic blowup', () => {
    const artifact = compileString(`
      contract Correlated() {
        function spend(int i) {
          require(tx.inputs[i].tokenCategory == tx.outputs[i].tokenCategory);
          require(tx.outputs[i + 1].lockingBytecode == tx.inputs[i].lockingBytecode);
        }
      }
    `) as Artifact;
    const built = buildSystem(z3, {
      nInputs: 3,
      nOutputs: 3,
      categories: [1],
      contracts: [{ name: 'Correlated', scriptId: 2, artifact, seeds: [], abiIndices: [0] }],
    });
    expect(built.sites.every((site) => site.havoc === undefined)).toBe(true);
    // i = 0 -> out 0 & 1; i = 1 -> out 1 & 2; i = 2 -> out 3 pruned (beyond capacity 3): exactly 2 paths
    expect(built.sites[0].paths).toBe(2);
  });

  it('handles opaque ARG indices, concrete inputCount bounds, and degrades cleanly to havoc on path explosion', () => {
    const tx = declareTx(z3, 3, 2);
    // Opaque ARG as input index: respects inputCount = 2 -> only slots 0 and 1
    const paths = interpret(z3, tx, [Op.OP_UTXOVALUE, Op.OP_0, Op.OP_GREATERTHAN], {
      activeIndex: 0,
      initialStack: [ARG],
      inputCount: 2,
    });
    expect(paths).toHaveLength(2);

    // Path explosion limit still throws cleanly (preserving havoc soundness in buildSystem)
    const aLen = z3.Int.const('sym.a.len');
    const aVal = z3.Int.const('sym.a.val');
    const bLen = z3.Int.const('sym.b.len');
    const bVal = z3.Int.const('sym.b.val');
    const twoSym = [Op.OP_UTXOVALUE, Op.OP_SWAP, Op.OP_OUTPUTVALUE, Op.OP_NUMEQUAL];
    expect(() =>
      interpret(z3, tx, twoSym, {
        activeIndex: 0,
        initialStack: [argOfLength(bLen, bVal), argOfLength(aLen, aVal)],
        maxPaths: 2,
      }),
    ).toThrow(/path explosion/);
  });

  it.skipIf(!Z3_BIN)('correlates opaque int constructor arguments across input and output offsets (count + 1)', async () => {
    const artifact = compileString(`
      contract Counted(int count) {
        function spend() {
          require(tx.inputs[count + 1].tokenCategory == tx.outputs[count + 1].tokenCategory);
        }
      }
    `) as Artifact;
    const built = buildSystem(z3, {
      nInputs: 3,
      nOutputs: 4,
      categories: [1],
      contracts: [{ name: 'Counted', scriptId: 2, artifact, seeds: [seedOpaque], abiIndices: [0] }],
    });
    expect(built.sites.every((site) => site.havoc === undefined)).toBe(true);
    // count + 1 ranges over 0..2 (3 inputs), and the output uses the exact same index (no 3x4 blowup)
    expect(built.sites[0].paths).toBe(3);

    const ctorCount = z3.Int.const(`${built.tx.prefix}ctorval.s2.count`);
    const s = newSolver(z3);
    s.add(
      ...built.base,
      ...built.definitions,
      ...built.implications,
      built.tx.inputs[0].present,
      built.tx.inputs[0].script.eq(2),
      ctorCount.eq(1),
      built.tx.inputs[2].category.eq(1),
      built.tx.outputs[2].category.neq(1),
    );
    expect(await s.check()).toBe('unsat');
  });
});
