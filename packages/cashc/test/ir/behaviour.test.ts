import { type Argument, combinations, findDifferences } from './compare.js';

// The smallest contracts for which an earlier version of CashIR accepted a spend that the current compiler rejects, or
// the other way around. In most of them, a check was lost because the value that contains it is not used on every path.
interface Case {
  description: string;
  functions?: string;
  body: string;
}

const CASES: Case[] = [
  {
    description: 'a division whose result is replaced in a branch',
    body: 'int r = 10 / z; if (r > 3) { r = 3; } if (a > 1) { require(r == 3); } require(a != 7);',
  },
  {
    description: 'a division whose absolute value is taken in a branch',
    body: 'int x = 10 / z; int r = x; if (x < 0) { r = -x; } if (d) { require(r == a); } require(a != 7);',
  },
  {
    description: 'a division that is only used in unused variables',
    body: 'int x = 10 / z; int r = x; if (x > 3) { r = 3; } int w = r; if (d) { w = 2; } require(a != 7);',
  },
  {
    description: 'a condition with a check that selects between two values',
    body: 'int r = 5; if (10 / z > 3) { r = r + 1; } if (d) { require(r == a); } require(a != 7);',
  },
  {
    description: 'the same split in both branches',
    body: `
      bytes b = bytes(a);
      bytes r = 0x;
      if (z > 1) { r = 0x02 + b.split(1)[0]; } else { r = 0x01 + b.split(1)[0]; }
      if (d) { require(r.length == 2); }
      require(a != 7);`,
  },
  {
    description: 'the same require in both branches',
    body: `
      int r = 0;
      int x = 10 / z;
      if (a > 1) { require(x != 5); r = 1; } else { require(x != 5); r = 2; }
      if (d) { require(r == 1); }
      require(a != 7);`,
  },
  {
    description: 'a check in a loop variable that is not used after the loop',
    body: 'int r = 0; for (int i = 0; i < 2; i++) { r = 10 / (z - i); } require(a != 7);',
  },
  {
    description: 'a check in a loop variable that is only used by that check',
    body: 'int r = a; for (int i = 0; i < 3; i++) { r = 10 / r; } require(a != 7);',
  },
  {
    description: 'a value from before a loop that never runs',
    body: 'int r = 10 / z; for (int i = 0; i < a; i++) { r = 1; } require(a != 7);',
  },
  {
    description: 'a value that a loop always replaces',
    body: 'int r = 10 / z; int i = 0; do { r = 1; i++; } while (i < a); require(a != 7);',
  },
  {
    description: 'a do..while condition with a value from before the update',
    body: 'int i = 0; bool done = false; do { done = i >= a; i++; } while (!done && i < 4); require(i == z);',
  },
  {
    description: 'a value that is evaluated before an if statement that would make it safe',
    body: 'int r = 10 / z; if (z != 0) { require(r > a); } require(a != 7);',
  },
  {
    description: 'a check in a value that is only used in unused comparisons',
    body: 'bytes r = 0x; if (a > 1) { r = bytes(10 / z); } if (d) { bool u = r == 0x01; } else { bool w = r == 0x01; } require(a != 1);',
  },
  {
    description: 'a check in a function call with an unused result',
    functions: 'function divide(int x, int y) returns (int) { return x / y; }',
    body: 'int r = divide(a, z); require(a != 7);',
  },
  {
    description: 'one unused result of a function with two results',
    functions: 'function divideBoth(int x, int y) returns (int, int) { return x / y, x % (y - 1); }',
    body: 'int q, int r = divideBoth(a, z); require(q != 2);',
  },
  {
    description: 'an argument that a function only uses in a loop that does not run',
    functions: `function count(int x, int n) returns (int) {
      int s = 0;
      for (int i = 0; i < n; i++) { s = s + x; }
      return s;
    }`,
    body: 'int r = count(10 / z, 0); require(a != 7);',
  },
  {
    description: 'a function with a check in both branches, called with the same argument',
    functions: `function pick(int c, int x, int y) returns (int) {
      int r = 0;
      if (c > 2) { r = 10 / x; } else { r = 10 / y; }
      return r;
    }`,
    body: 'int r = pick(a, z, z); require(a != 7);',
  },
  {
    description: 'a final require that uses the condition of an earlier if statement',
    body: 'bool ok = a == z; if (ok) { require(d); } require(ok);',
  },
  {
    description: 'a value that is evaluated before the same bytes are split again',
    body: `
      bytes q = bytes(a);
      int v = int(q.split(1)[0]) / z;
      if (d) { v = z; } else { int w = int(q.split(1)[0]); require(w != 3); }
      int x = int(q.split(1)[1]);
      require(v != x);`,
  },
];

describe('CashIR accepts the same spends as the current compiler', () => {
  const argumentLists = combinations<Argument>([0n, 1n, 2n, 3n, 5n, 7n, -1n], [0n, 1n, 2n, 3n, 4n, -1n], [false, true]);

  it.each(CASES)('$description', ({ functions = '', body }) => {
    const source = `${functions} contract Test() { function spend(int a, int z, bool d) { ${body} } }`;
    expect(findDifferences(source, argumentLists)).toEqual([]);
  });

  it('functions of one contract with different unused parameters', () => {
    const source = `contract Test() {
      function first(int a, int z) { require(10 / z > a); }
      function second(int a, int z) { int unusedResult = 10 / a; require(z == 1); }
      function third(int a) { require(a == 3); }
    }`;
    const values = [0n, 1n, 2n, 3n];

    expect(findDifferences(source, combinations(values, values), 0)).toEqual([]);
    expect(findDifferences(source, combinations(values, values), 1)).toEqual([]);
    expect(findDifferences(source, combinations(values), 2)).toEqual([]);
  });
});
