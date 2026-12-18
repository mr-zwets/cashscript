import { compileString } from 'cashc';
import { seedCategory } from '../../src/engine/script/value.js';
import { buildSystem, type Artifact, type SystemContract } from '../../src/engine/script/wholeSystem.js';
import { getContext, type Z3 } from '../../src/engine/z3.js';

// The whole-system build without a solver: the cut-site ledger, unconstrained sites, and read tracking.

let z3: Z3;
beforeAll(async () => {
  z3 = await getContext();
});

function contract(source: string, seeds: SystemContract['seeds'] = []): SystemContract {
  const artifact = compileString(source) as Artifact;
  return { name: artifact.contractName, scriptId: 2, artifact, seeds, abiIndices: artifact.abi.map((_fn, index) => index) };
}

describe('whole-system build', () => {
  it('records every site the bound cut, by the read that cut it', () => {
    const reader = contract(
      'contract Far() { function f() { require(tx.inputs[3].value > 0); require(tx.outputs[5].value > 0); } }',
    );
    const built = buildSystem(z3, { nInputs: 2, nOutputs: 3, categories: [1], contracts: [reader] });
    expect(built.cutSites.map((cut) => `${cut.name}@${cut.index}:${cut.reads.join(',')}`)).toEqual([
      'Far.f@0:in3',
      'Far.f@1:in3',
    ]);
    // within the bound the function runs nowhere: no path survives
    expect(built.sites.every((site) => site.paths === 0)).toBe(true);
  });

  it('leaves a site it cannot interpret unconstrained, with the reason', () => {
    const symbolicSplit = contract(
      'contract SplitAt() { function f(int i) { require(tx.inputs[0].nftCommitment.split(i)[0] == 0x); } }',
    );
    const built = buildSystem(z3, { nInputs: 2, nOutputs: 2, categories: [1], contracts: [symbolicSplit] });
    expect(built.sites.every((site) => site.havoc !== undefined && site.paths === 1)).toBe(true);
    expect(built.sites[0].havoc).toMatch(/index/);
  });

  it('resolves an index computed from the input or output count by running once per count', () => {
    const last = contract('contract Last() { function f() { require(tx.outputs[tx.outputs.length - 1].value > 0); } }');
    const built = buildSystem(z3, { nInputs: 1, nOutputs: 3, categories: [1], contracts: [last] });
    expect(built.sites[0].havoc).toBeUndefined();
    expect(built.sites[0].paths).toBe(3);
  });

  it('tracks which inputs a path reads the token of, and an unconstrained site reads them all', () => {
    const reader = contract('contract R(bytes32 c) { function f() { require(tx.inputs[1].tokenCategory == c); } }', [
      seedCategory(1),
    ]);
    const built = buildSystem(z3, { nInputs: 3, nOutputs: 2, categories: [1], contracts: [reader], trackReads: true });
    const atZero = built.sites.find((site) => site.index === 0);
    expect([...(atZero?.readLits.keys() ?? [])]).toEqual([1]);
    const symbolic = contract('contract Pick() { function f(int i) { require(tx.inputs[i].tokenCategory == 0x); } }');
    const split = buildSystem(z3, { nInputs: 2, nOutputs: 2, categories: [1], contracts: [symbolic], trackReads: true });
    expect(split.sites[0].havoc).toBeUndefined();
    expect(split.sites[0].paths).toBe(2);
    expect([...(split.sites[0].readLits.keys() ?? [])]).toEqual([0, 1]);
    const uninterpretable = contract(
      'contract SplitAt() { function f(int i) { require(tx.inputs[0].nftCommitment.split(i)[0] == 0x); } }',
    );
    const havoc = buildSystem(z3, {
      nInputs: 2,
      nOutputs: 2,
      categories: [1],
      contracts: [uninterpretable],
      trackReads: true,
    });
    expect(havoc.sites[0].havoc).toBeDefined();
    expect([...(havoc.sites[0].readLits.keys() ?? [])]).toEqual([0, 1]);
  });

  it('warns when no output is left free beyond the ones contracts read', () => {
    const reader = contract('contract Last() { function f() { require(tx.outputs[2].value > 0); } }');
    const built = buildSystem(z3, { nInputs: 1, nOutputs: 3, categories: [1], contracts: [reader] });
    expect(built.warnings.join(' ')).toMatch(/reads output 2/);
  });
});
