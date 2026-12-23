import { compileString, type CashScriptWarning } from '../src/index.js';

const warningsOf = (body: string): string[] => {
  const warnings: string[] = [];
  compileString(
    `function check(int a) { require(a == 1); }
    contract Test() { function spend(int a) { ${body} } }`,
    { warningListener: (warning: CashScriptWarning) => warnings.push(warning.message) },
  );
  return warnings.filter((message) => message.includes('without passing any require'));
};

describe('warning about paths without a check', () => {
  it.each([
    ['an if without else', 'if (a == 1) { require(a == 2); }'],
    [
      'one branch without a check on every path',
      'if (a == 1) { if (a == 2) { require(a == 3); } } else { require(a == 4); }',
    ],
    ['a while loop', 'while (a < 3) { a = a + 1; require(a < 9); }'],
    ['a for loop', 'for (int i = 0; i < a; i++) { require(i < 9); }'],
  ])('warns about %s', (_, body) => {
    expect(warningsOf(body)).toEqual([expect.stringContaining("Function 'spend' can be spent")]);
  });

  it.each([
    ['a check at the start', 'require(a > 0); if (a == 1) { require(a == 2); }'],
    ['a check in both branches', 'if (a == 1) { require(a == 2); } else { require(a == 3); }'],
    ['a do-while loop', 'do { a = a + 1; require(a < 9); } while (a < 3);'],
    ['a time check', 'require(tx.time >= 100); if (a == 1) { require(a == 2); }'],
    ['a function that checks', 'check(a); if (a == 1) { require(a == 2); }'],
  ])('does not warn with %s', (_, body) => {
    expect(warningsOf(body)).toEqual([]);
  });
});
