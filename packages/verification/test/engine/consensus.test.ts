import {
  analyzeImmutableMatchingViolations,
  concreteTokenCountRule,
  consensusRules,
  immutableMatchingRules,
  modelSatisfiesImmutableMatching,
} from '../../src/engine/consensus.js';
import { Capability, NO_CATEGORY, Script, declareTx, type SymbolicTx } from '../../src/engine/model.js';
import { getContext, newSolver, type Z3, type Z3Solver } from '../../src/engine/z3.js';
import { Z3_BIN } from '../support/corpus.js';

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

describe.skipIf(!Z3_BIN)('consensus rules', () => {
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

  it('supports tally-only, copy-only, exists-only, and concrete token-count lemmas with exact violation analysis', async () => {
    const tx = declareTx(z3, 2, 2);
    // Input 0: immutable NFT with commitment 0x01; Input 1: absent.
    // Output 0: immutable NFT with commitment 0x02 (forged!). Output 1: absent.
    const forgeConstraints = [
      tx.inputs[0].present,
      tx.inputs[0].category.eq(CATEGORY),
      tx.inputs[0].capability.eq(Capability.IMMUTABLE),
      tx.inputs[0].commitment.eq(1),
      tx.inputs[0].commitmentLength.eq(1),
      tx.inputs[0].commitmentHead.eq(1),
      z3.Not(tx.inputs[1].present),
      tx.outputs[0].present,
      tx.outputs[0].category.eq(CATEGORY),
      tx.outputs[0].capability.eq(Capability.IMMUTABLE),
      tx.outputs[0].commitment.eq(2),
      tx.outputs[0].commitmentLength.eq(1),
      tx.outputs[0].commitmentHead.eq(2),
      z3.Not(tx.outputs[1].present),
    ];

    // tally-only admits forging 0x01 -> 0x02 (strict over-approximation), but violation analysis catches it!
    const sTally = newSolver(z3);
    sTally.add(...consensusRules(z3, tx, [CATEGORY], { matchMode: 'tally-only' }), ...forgeConstraints);
    expect(await sTally.check()).toBe('sat');
    const fakeModel = new Map<string, string>([
      [tx.inputs[0].present.toString(), 'true'],
      [tx.inputs[0].category.toString(), String(CATEGORY)],
      [tx.inputs[0].capability.toString(), String(Capability.IMMUTABLE)],
      [tx.inputs[0].commitment.toString(), '1'],
      [tx.inputs[0].commitmentLength.toString(), '1'],
      [tx.inputs[0].commitmentHead.toString(), '1'],
      [tx.outputs[0].present.toString(), 'true'],
      [tx.outputs[0].category.toString(), String(CATEGORY)],
      [tx.outputs[0].capability.toString(), String(Capability.IMMUTABLE)],
      [tx.outputs[0].commitment.toString(), '2'],
      [tx.outputs[0].commitmentLength.toString(), '1'],
      [tx.outputs[0].commitmentHead.toString(), '2'],
    ]);
    expect(modelSatisfiesImmutableMatching(tx, [CATEGORY], fakeModel)).toBe(false);
    const violations = analyzeImmutableMatchingViolations(tx, [CATEGORY], fakeModel);
    expect(violations).toHaveLength(1);
    expect(violations[0].forged).toHaveLength(1);
    expect(violations[0].forged[0].commitment).toBe(2n);
    expect(violations[0].duplicated).toHaveLength(0);

    // exists-only refutes the forged commitment without a match matrix!
    const sExists = newSolver(z3);
    sExists.add(
      ...consensusRules(z3, tx, [CATEGORY], { matchMode: 'tally-only' }),
      ...immutableMatchingRules(z3, tx, [CATEGORY], 'exists-only'),
      ...forgeConstraints,
    );
    expect(await sExists.check()).toBe('unsat');

    // Duplication: 2 inputs (0x01 and 0x02) -> 2 outputs (both 0x01).
    // exists-only admits it (0x01 exists on input 0), concreteTokenCountRule refutes it!
    const dupConstraints = [
      tx.inputs[0].present,
      tx.inputs[0].category.eq(CATEGORY),
      tx.inputs[0].capability.eq(Capability.IMMUTABLE),
      tx.inputs[0].commitment.eq(1),
      tx.inputs[0].commitmentLength.eq(1),
      tx.inputs[0].commitmentHead.eq(1),
      tx.inputs[1].present,
      tx.inputs[1].category.eq(CATEGORY),
      tx.inputs[1].capability.eq(Capability.IMMUTABLE),
      tx.inputs[1].commitment.eq(2),
      tx.inputs[1].commitmentLength.eq(1),
      tx.inputs[1].commitmentHead.eq(2),
      tx.outputs[0].present,
      tx.outputs[0].category.eq(CATEGORY),
      tx.outputs[0].capability.eq(Capability.IMMUTABLE),
      tx.outputs[0].commitment.eq(1),
      tx.outputs[0].commitmentLength.eq(1),
      tx.outputs[0].commitmentHead.eq(1),
      tx.outputs[1].present,
      tx.outputs[1].category.eq(CATEGORY),
      tx.outputs[1].capability.eq(Capability.IMMUTABLE),
      tx.outputs[1].commitment.eq(1),
      tx.outputs[1].commitmentLength.eq(1),
      tx.outputs[1].commitmentHead.eq(1),
    ];
    const sDupExists = newSolver(z3);
    sDupExists.add(
      ...consensusRules(z3, tx, [CATEGORY], { matchMode: 'tally-only' }),
      ...immutableMatchingRules(z3, tx, [CATEGORY], 'exists-only'),
      ...dupConstraints,
    );
    expect(await sDupExists.check()).toBe('sat');

    const sDupCount = newSolver(z3);
    sDupCount.add(
      ...consensusRules(z3, tx, [CATEGORY], { matchMode: 'tally-only' }),
      concreteTokenCountRule(z3, tx, { category: CATEGORY, commitment: 1n, commitmentLength: 1, commitmentHead: 1 }),
      ...dupConstraints,
    );
    expect(await sDupCount.check()).toBe('unsat');

    // copy-only also refutes both forging and duplication
    const sCopy = newSolver(z3);
    sCopy.add(...consensusRules(z3, tx, [CATEGORY], { matchMode: 'copy-only' }), ...dupConstraints);
    expect(await sCopy.check()).toBe('unsat');
  });
});
