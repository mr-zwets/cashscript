import type { Artifact } from '@cashscript/utils';
import { compileString } from '../../src/index.js';

const compileWithIR = (body: string): Artifact =>
  compileString(`contract Test() { function spend(int a, int b, bool c) { ${body} } }`, { ir: true });

describe('console.log with CashIR', () => {
  // Every pair only differs in its logs
  it.each([
    ['a value that is used later', 'int x = a + b;', 'require(x == 3 || c);'],
    ['a value that is not used', 'int x = a + b;', 'require(a == 3 && b == 2 || c);'],
    ['a value that is used in a branch', 'int x = a + b;', 'if (c) { require(x == 3); } require(a != b);'],
    ['a value that is used in a loop', 'int x = a + b;', 'for (int i = 0; i < x; i++) { require(b != i || c); }'],
  ])('does not change the bytecode when it logs %s', (_, definition, rest) => {
    const withLog = compileWithIR(`${definition} console.log(x, a, "text"); ${rest} console.log(b);`);

    expect(withLog.bytecode).toEqual(compileWithIR(definition + rest).bytecode);
    expect(withLog.debug!.logs).toHaveLength(2);
  });

  it('refers to the first instruction after the logged value is evaluated', () => {
    const { bytecode, debug } = compileWithIR('int x = a + b; console.log(x); require(x == 3 || c);');
    const [log] = debug!.logs;

    const instructionBeforeLog = bytecode.split(' ')[log.ip - 1];
    expect(instructionBeforeLog).toEqual('OP_ADD');
    expect(log.data).toEqual([{ type: 'int', stackIndex: 0, ip: log.ip }]);
  });

  it('shows that a value is optimised out if the contract never evaluates it', () => {
    const { debug } = compileWithIR(
      'int x = this.activeInputIndex; console.log("x is", x, a); require(a == 3 && b == 2 || c);',
    );
    expect(debug!.logs[0].data).toEqual(['x is', '<optimised out>', expect.objectContaining({ type: 'int' })]);
  });

  it('logs constants', () => {
    const { debug } = compileWithIR('int x = 2 + 0; bytes2 y = 0x1234; console.log(5, y); require(a == x && b == 2 || c);');
    expect(debug!.logs[0].data).toEqual(['5', '0x1234']);
  });
});

describe('The ir compiler option', () => {
  it('is only added to the artifact when it is used', () => {
    const source = 'contract Test() { function spend(int a) { require(a * 2 == 4); } }';

    expect(compileString(source, { ir: true }).compiler.options).toMatchObject({ ir: true });
    expect(compileString(source, { ir: false })).toEqual({ ...compileString(source), updatedAt: expect.any(String) });
  });
});
