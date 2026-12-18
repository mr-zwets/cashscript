import { verify } from '../../src/index.js';
import type { Status, VerificationResult } from '../../src/verify/result.js';
import { Z3_BIN, classify, kindsFile } from '../support/corpus.js';

// The solver suite's smoke subset: a few corpus variants, decided by the native z3 (Z3_BIN), held against the VM's
// recorded transactions. Skipped, with a message, when no z3 is available. The full corpus is test/corpus/corpus.test.ts.

const BOUND = { inputs: 4, outputs: 6 };
const statusOf = (result: VerificationResult, id: string): Status | undefined =>
  result.properties.find((property) => property.id === id)?.status;

async function run(
  folder: string,
  generator?: NonNullable<Parameters<typeof verify>[1]>['generator'],
): Promise<VerificationResult> {
  const result = await verify(kindsFile(folder), { ...BOUND, z3: Z3_BIN, timeoutSeconds: 120, generator });
  // the hard requirement: nothing PROVED that a recorded VM-accepted transaction within the bound violates
  expect(classify(folder, result).contradictions).toEqual([]);
  return result;
}

if (Z3_BIN === undefined) {
  console.warn('solver suite skipped: set Z3_BIN to a native z3 to run it');
}

describe.skipIf(Z3_BIN === undefined)('solver smoke suite (Z3_BIN)', () => {
  it('proves placement where a guard pins the identity by its commitment', async () => {
    const result = await run('r5-wrong-commitment-identity--fixed');
    expect(statusOf(result, 'placement:sys')).toBe('PROVED');
    expect(result.properties[0].bound).toEqual(BOUND);
  });

  it('finds the look-alike that stands in for the guard', async () => {
    const result = await run('r5-wrong-commitment-identity--leaky');
    expect(statusOf(result, 'placement:sys')).toBe('COUNTEREXAMPLE');
    const counterexample = result.properties.find((property) => property.id === 'placement:sys')?.counterexample;
    expect(counterexample?.outputs.some((output) => output.violates === 'placement:sys')).toBe(true);
    expect(counterexample?.inputs.some((input) => input.runs.includes('State.update'))).toBe(true);
  });

  it('regression: an identity convention applied to an open category would hide that leak', async () => {
    // the switch the mutation tests flip: conventions for open categories assume look-alikes away
    const unsound = await verify(kindsFile('r5-wrong-commitment-identity--leaky'), {
      ...BOUND,
      z3: Z3_BIN,
      timeoutSeconds: 120,
      generator: { conventionsForOpenCategories: true },
    });
    const shipped = await run('r5-wrong-commitment-identity--leaky');
    expect(statusOf(shipped, 'placement:sys')).not.toBe('PROVED');
    expect(shipped.inductiveInvariants.some((id) => id.startsWith('identity:'))).toBe(false);
    // the unsound rule is generated there and discharged on this leaky system, masking the leak
    expect(unsound.inductiveInvariants.some((id) => id.startsWith('identity:'))).toBe(true);
    expect(unsound.ledger.length).toBe(shipped.ledger.length);
  });

  it('r7: the length-identity leak is refuted', async () => {
    const result = await run('r7-length-identity--leaky');
    expect(statusOf(result, 'placement:item')).toBe('COUNTEREXAMPLE');
  });

  it('single use: proved when the reader burns the token, refuted when it can survive', async () => {
    const fixed = await run('b7-single-use-or-signature--fixed');
    expect(statusOf(fixed, 'consumed:proofToken')).toBe('PROVED');
    const leaky = await run('b7-single-use-or-signature--leaky');
    expect(statusOf(leaky, 'consumed:proofToken')).toBe('COUNTEREXAMPLE');
  });

  it('a false uniqueness claim is not relied on', async () => {
    const result = await run('f6-unique-two-steps--leaky');
    expect(statusOf(result, 'placement:sys')).toBe('UNKNOWN');
  });

  it('a closed category with a guard gate: placement and closure proved, every function alive', async () => {
    const result = await run('c3-deny-guard-gate--fixed');
    expect(statusOf(result, 'placement:sys')).toBe('PROVED');
    expect(statusOf(result, 'closure:sys')).toBe('PROVED');
    expect(result.functions.every((fn) => fn.status === 'alive' || fn.status === 'excluded')).toBe(true);
  });

  it('demand-driven consensus CEGAR matches full consensus on both proved and leaky systems', async () => {
    const proved = await verify(kindsFile('c3-deny-guard-gate--fixed'), {
      ...BOUND,
      z3: Z3_BIN,
      timeoutSeconds: 120,
      matchMode: 'demand-driven',
    });
    expect(classify('c3-deny-guard-gate--fixed', proved).contradictions).toEqual([]);
    expect(statusOf(proved, 'placement:sys')).toBe('PROVED');
    expect(statusOf(proved, 'closure:sys')).toBe('PROVED');

    const leaky = await verify(kindsFile('r5-wrong-commitment-identity--leaky'), {
      ...BOUND,
      z3: Z3_BIN,
      timeoutSeconds: 120,
      matchMode: 'demand-driven',
    });
    expect(classify('r5-wrong-commitment-identity--leaky', leaky).contradictions).toEqual([]);
    expect(statusOf(leaky, 'placement:sys')).toBe('COUNTEREXAMPLE');
  });
});
