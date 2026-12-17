import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decideNative, interpretOutcome, parseModel, probeZ3, readVerdict } from '../../src/engine/z3.js';

// The native decision procedure must fail loudly, never quietly. Every proof is an expected `unsat`, so a decision
// that answered "unsat" when z3 did not run (a timeout, a kill, a malformed query, a missing or wrong binary) would
// pass every check without running any of them. Each way a run can go wrong must come back as `unknown`.

const QUERY = '(declare-fun x () Int)\n(assert (= x 1))';

describe('reading a z3 run', () => {
  it('accepts exactly sat, unsat and unknown as the first token', () => {
    expect(readVerdict('sat\n(model)')).toBe('sat');
    expect(readVerdict('  unsat\n')).toBe('unsat');
    expect(readVerdict('unknown')).toBe('unknown');
    expect(readVerdict('timeout')).toBe('timeout');
    expect(readVerdict('satisfiable')).toBeNull();
    expect(readVerdict(['(error "line 1")', 'unsat'].join('\n'))).toBeNull();
    expect(readVerdict('')).toBeNull();
  });

  const unknowns: [string, Parameters<typeof interpretOutcome>[0]][] = [
    ['no output', { stdout: '', exitCode: 0, killed: false }],
    ['no output and a failed exit', { stdout: '', exitCode: 1, killed: false }],
    ['an error instead of a verdict', { stdout: '(error "unknown constant")\n', exitCode: 0, killed: false }],
    ['a verdict-shaped word', { stdout: 'satisfiable\n', exitCode: 0, killed: false }],
    [
      'sat with a failed exit (a truncated model)',
      { stdout: 'sat\n(\n  (define-fun x () Int 1)\n', exitCode: 1, killed: false },
    ],
    ['a killed process, even after printing unsat', { stdout: 'unsat\n', exitCode: null, killed: true }],
    ['a binary that does not start', { stdout: '', exitCode: null, killed: false, spawnError: 'ENOENT (z3)' }],
    ['z3 answering unknown', { stdout: 'unknown\n', exitCode: 0, killed: false }],
    ['z3 giving up at its time limit', { stdout: 'timeout\n', exitCode: 0, killed: false }],
  ];
  for (const [name, outcome] of unknowns) {
    it(`${name} is unknown`, () => {
      expect(interpretOutcome(outcome).verdict).toBe('unknown');
    });
  }

  it('unsat followed by the error of (get-model) is unsat', () => {
    const outcome = { stdout: 'unsat\n(error "model is not available")\n', exitCode: 1, killed: false };
    expect(interpretOutcome(outcome).verdict).toBe('unsat');
  });

  it('parses a model, negative numbers and quoted names included', () => {
    const model = parseModel(
      'sat\n(\n  (define-fun x () Int\n    (- 5))\n  (define-fun |a b| () Bool true)\n  (define-fun t0.in0.c () Int 7)\n)',
    );
    expect(model.get('x')).toBe('-5');
    expect(model.get('a b')).toBe('true');
    expect(model.get('t0.in0.c')).toBe('7');
  });
});

// Stub solvers run through node: each prints something and exits with some code
describe('decideNative with misbehaving solvers', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-stub-'));
  const stub = (name: string, body: string): string[] => {
    const file = path.join(directory, `${name}.cjs`);
    fs.writeFileSync(file, body);
    return [file];
  };
  const run = (prefixArgs: string[], timeoutMs = 20_000): ReturnType<typeof decideNative> =>
    decideNative(QUERY, 'stub', { bin: process.execPath, prefixArgs, timeoutMs, smtDir: directory });

  it('a solver that prints nothing', async () => {
    expect((await run(stub('silent', ''))).verdict).toBe('unknown');
  });
  it('a solver that reports an error', async () => {
    expect((await run(stub('error', 'console.log("(error \\"bad\\")"); process.exit(1)'))).verdict).toBe('unknown');
  });
  it('a solver that answers sat but fails', async () => {
    expect((await run(stub('partial', 'console.log("sat\\n("); process.exit(1)'))).verdict).toBe('unknown');
  });
  it('a solver that never answers is stopped, and that is not a verdict', async () => {
    const decision = await run(stub('hang', 'setTimeout(() => console.log("unsat"), 60000)'), 1000);
    expect(decision.verdict).toBe('unknown');
  }, 40_000);
  it('a missing binary', async () => {
    const decision = await decideNative(QUERY, 'missing', {
      bin: path.join(directory, 'no-such-z3'),
      timeoutMs: 5000,
      smtDir: directory,
    });
    expect(decision.verdict).toBe('unknown');
  });
  it('a stub that answers unsat is unsat, and one that answers sat with a model is sat', async () => {
    expect((await run(stub('unsat', 'console.log("unsat")'))).verdict).toBe('unsat');
    const sat = await run(stub('sat', 'console.log("sat\\n(\\n  (define-fun x () Int 1)\\n)")'));
    expect(sat.verdict === 'sat' && sat.model.get('x')).toBe('1');
  });
});

const realZ3 = process.env.Z3_BIN;
describe.skipIf(realZ3 === undefined)('the real z3 (Z3_BIN)', () => {
  it('names itself and decides a trivial query', async () => {
    expect(await probeZ3({ bin: realZ3 })).toMatch(/Z3 version/);
    const decision = await decideNative(QUERY, 'real', { bin: realZ3, timeoutMs: 20_000 });
    expect(decision.verdict).toBe('sat');
  });
});
