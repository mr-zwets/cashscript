import { consensusRules } from '../../src/engine/consensus.js';
import { Capability, NO_CATEGORY, Script, declareTx, type SymbolicTx } from '../../src/engine/model.js';
import { getContext, newSolver, type Z3, type Z3Solver } from '../../src/engine/z3.js';

// The consensus rules on hand-picked transactions (the libauth differential is in oracle-consensus.test.ts)
const CATEGORY = 1;

let z3: Z3;
beforeAll(async () => {
  z3 = await getContext();
});

function solverFor(tx: SymbolicTx): Z3Solver {
  const solver = newSolver(z3);
  solver.add(...consensusRules(z3, tx, [CATEGORY]));
  return solver;
}

describe('consensus rules', () => {
  it('are not vacuous: a one-input, one-output transaction without tokens is admitted', async () => {
    const tx = declareTx(z3, 2, 2);
    const solver = solverFor(tx);
    solver.add(tx.inputs[0].present, tx.inputs[0].value.eq(10_000), tx.inputs[0].category.eq(NO_CATEGORY));
    solver.add(z3.Not(tx.inputs[1].present), tx.outputs[0].present, tx.outputs[0].category.eq(NO_CATEGORY));
    solver.add(z3.Not(tx.outputs[1].present));
    expect(await solver.check()).toBe('sat');
  });

  it('create no minting NFT without a minting input', async () => {
    const tx = declareTx(z3, 2, 2);
    const solver = solverFor(tx);
    solver.add(tx.inputs[0].present, tx.inputs[0].category.eq(CATEGORY), tx.inputs[0].fts.eq(1000));
    solver.add(tx.inputs[0].capability.eq(Capability.NONE), z3.Not(tx.inputs[1].present));
    solver.add(tx.outputs[0].present, tx.outputs[0].category.eq(CATEGORY), tx.outputs[0].capability.eq(Capability.MINTING));
    expect(await solver.check()).toBe('unsat');
  });

  it('create no more mutable NFTs than there are mutable inputs', async () => {
    const tx = declareTx(z3, 2, 3);
    const solver = solverFor(tx);
    solver.add(tx.inputs[0].present, tx.inputs[0].category.eq(CATEGORY), tx.inputs[0].capability.eq(Capability.MUTABLE));
    solver.add(z3.Not(tx.inputs[1].present));
    for (const output of tx.outputs.slice(0, 2)) {
      solver.add(output.present, output.category.eq(CATEGORY), output.capability.eq(Capability.MUTABLE));
    }
    expect(await solver.check()).toBe('unsat');
  });

  it('create no NFT of a category without NFT inputs', async () => {
    const tx = declareTx(z3, 2, 2);
    const solver = solverFor(tx);
    solver.add(tx.inputs[0].present, tx.inputs[0].category.eq(CATEGORY), tx.inputs[0].fts.eq(1000));
    solver.add(tx.inputs[0].capability.eq(Capability.NONE), z3.Not(tx.inputs[1].present));
    solver.add(tx.outputs[0].present, tx.outputs[0].category.eq(CATEGORY), tx.outputs[0].capability.eq(Capability.MUTABLE));
    expect(await solver.check()).toBe('unsat');
  });

  it('create no fungible tokens of a tallied category', async () => {
    const tx = declareTx(z3, 1, 1);
    const solver = solverFor(tx);
    solver.add(tx.inputs[0].present, tx.inputs[0].category.eq(CATEGORY), tx.inputs[0].fts.eq(5));
    solver.add(tx.outputs[0].present, tx.outputs[0].category.eq(CATEGORY), tx.outputs[0].fts.eq(6));
    expect(await solver.check()).toBe('unsat');
  });

  it('let a minting input create NFTs of its category', async () => {
    const tx = declareTx(z3, 2, 3);
    const solver = solverFor(tx);
    solver.add(tx.inputs[0].present, tx.inputs[0].category.eq(CATEGORY), tx.inputs[0].capability.eq(Capability.MINTING));
    solver.add(z3.Not(tx.inputs[1].present));
    solver.add(tx.outputs[0].present, tx.outputs[0].category.eq(CATEGORY), tx.outputs[0].capability.eq(Capability.MINTING));
    solver.add(tx.outputs[1].present, tx.outputs[1].category.eq(CATEGORY), tx.outputs[1].capability.eq(Capability.MUTABLE));
    solver.add(tx.outputs[1].script.eq(Script.FIRST_CONTRACT));
    expect(await solver.check()).toBe('sat');
  });
});
