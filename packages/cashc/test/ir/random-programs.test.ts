import { Argument, combinations, findDifferences } from './compare.js';
import { generateProgram } from './random-programs.js';

// Run more programs with e.g. CASHIR_RANDOM_PROGRAMS=5000 CASHIR_FIRST_SEED=1000 pnpm test random-programs
const PROGRAMS = Number(process.env.CASHIR_RANDOM_PROGRAMS ?? 200);
const FIRST_SEED = Number(process.env.CASHIR_FIRST_SEED ?? 1);

describe('CashIR on random programs', () => {
  const argumentLists = combinations<Argument>(
    [0n, 1n, 2n, 3n, -1n],
    [0n, 1n, 2n, 5n],
    [false, true],
    [Uint8Array.of(), Uint8Array.of(1, 2, 0)],
  );

  it(`accepts the same spends as the current compiler for ${PROGRAMS} programs`, { timeout: PROGRAMS * 100 }, () => {
    const failures = Array.from({ length: PROGRAMS }, (_, index) => FIRST_SEED + index)
      .map((seed) => ({ seed, differences: findDifferences(generateProgram(seed), argumentLists) }))
      .filter(({ differences }) => differences.length > 0);

    expect(failures).toEqual([]);
  });
});
