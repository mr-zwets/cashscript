import { compileString } from 'cashc';
import type { Artifact } from '@cashscript/utils';
import { describe, expect, it } from 'vitest';
import { verifyEconomicInvariants, verifyWidthBounds } from '../../src/economic/economic.js';
import {
  containsNonlinearArith,
  formatSmtInt,
  formatSmtSymbol,
  serializeSmtChunk,
  serializeTerm,
} from '../../src/engine/smt.js';
import { extractWasmModel, getContext, isWasmLoaded, newSolver, toSmtChunk, type WasmZ3Model } from '../../src/engine/z3.js';
import { parseSystemCash } from '../../src/layout/systemCash.js';
import { Z3_BIN } from '../support/corpus.js';

describe('pure-TS SMT-LIB2 AST builder & DAG serializer (src/engine/smt.ts)', () => {
  it('formats symbols, negative integers, arithmetic, booleans, and comparisons in exact SMT-LIB2', async () => {
    const z3 = await getContext();
    const x = z3.Int.const('t0.in0.value');
    const y = z3.Int.const('select'); // non-reserved simple symbol
    const reserved = z3.Int.const('let'); // reserved SMT-LIB2 keyword -> pipe-quoted
    const flag = z3.Bool.const('t0.in0.present');

    expect(x.toString()).toBe('t0.in0.value');
    expect(flag.toString()).toBe('t0.in0.present');
    expect(formatSmtSymbol('t0.in0.value')).toBe('t0.in0.value');
    expect(formatSmtSymbol('let')).toBe('|let|');
    expect(formatSmtSymbol('xor')).toBe('|xor|');
    expect(formatSmtSymbol('abs')).toBe('|abs|');
    expect(formatSmtSymbol('has space')).toBe('|has space|');
    expect(() => formatSmtSymbol('bad|sym')).toThrow(RangeError);

    expect(formatSmtInt(0n)).toBe('0');
    expect(formatSmtInt(42n)).toBe('42');
    expect(formatSmtInt(-7n)).toBe('(- 7)');
    expect(z3.Int.val(-5).sexpr()).toBe('(- 5)');
    expect(x.neg().sexpr()).toBe('(- t0.in0.value)');
    expect(z3.Int.val(5).neg().sexpr()).toBe('(- 5)');

    const expr = z3.Implies(
      z3.And(flag, x.ge(0), z3.Not(y.eq(0))),
      z3.Eq(z3.If(flag, x.add(y).sub(1).mul(2).div(3).mod(5), reserved), z3.Int.val(-1)),
    );
    expect(expr.sexpr()).toBe(
      '(=> (and t0.in0.present (>= t0.in0.value 0) (not (= select 0))) (= (ite t0.in0.present (mod (div (* (- (+ t0.in0.value select) 1) 2) 3) 5) |let|) (- 1)))',
    );
    expect(z3.Distinct(x, y, z3.Int.val(0)).sexpr()).toBe('(distinct t0.in0.value select 0)');
    expect(containsNonlinearArith([x.mul(2).eq(y)])).toBe(false);
    expect(containsNonlinearArith([x.mul(y).eq(10)])).toBe(true);
    expect(containsNonlinearArith([x.div(y).eq(1)])).toBe(true);
  });

  it('shares deep diamond DAGs via level-ordered `(let ...)` without exponential blowup or stack overflow', async () => {
    const z3 = await getContext();
    const x = z3.Int.const('x');
    // Depth 80 diamond: naive tree expansion would have 2^80 nodes; DAG serialization must stay tiny and linear.
    let cur = x.add(1);
    for (let i = 0; i < 80; i += 1) {
      cur = cur.add(cur);
    }
    const assertion = cur.gt(0);
    const decls = new Map<string, string>();
    const serialized = serializeTerm(assertion, decls);

    expect(decls.get('x')).toBe('(declare-fun x () Int)');
    expect(serialized).toContain('(let (');
    expect(serialized.length).toBeLessThan(8_000);

    // Also verify the diamond where a child appears both directly and inside a sibling (`(and A C)` with `A = (not C)`).
    const c = x.ge(10);
    const a = z3.Not(c);
    const mixed = z3.And(a, c);
    const chunk = serializeSmtChunk([mixed]);
    expect(chunk.decls.get('x')).toBe('(declare-fun x () Int)');
    expect(chunk.asserts).toContain('(let ((?x0 (>= x 10))) (and (not ?x0) ?x0))');
  });

  it.skipIf(!Z3_BIN)(
    'decides SmtSolver (with push/pop + model.eval) and SmtOptimize on native Z3 without ever loading WASM',
    async () => {
      const z3 = await getContext();
      const x = z3.Int.const('x');
      const y = z3.Int.const('y');
      const ok = z3.Bool.const('ok');

      // Deep shared DAG solved cleanly by native Z3
      let cur = x.add(1);
      for (let i = 0; i < 20; i += 1) {
        cur = cur.add(cur);
      }
      const solver = newSolver(z3, 'QF_LIA');
      solver.add(x.ge(0), cur.eq(1 << 20), z3.Eq(ok, x.eq(0)));
      expect(await solver.check()).toBe('sat');
      const model = solver.model();
      expect(model.get('x')).toBe('0');
      expect(model.eval(x).sexpr()).toBe('0');
      expect(model.eval(ok).sexpr()).toBe('true');

      // push / pop isolation
      solver.push();
      solver.add(x.gt(0));
      expect(await solver.check()).toBe('unsat');
      solver.pop();
      expect(await solver.check()).toBe('sat');

      // Native option forwarding (`timeout` + custom SMT-LIB option without polluting pooled workers)
      const optSolver = newSolver(z3, 'QF_LIA');
      optSolver.set('timeout', 5_000);
      optSolver.set('smt.random_seed', 7);
      optSolver.add(x.eq(42));
      expect(await optSolver.check()).toBe('sat');
      expect(optSolver.model().get('x')).toBe('42');
      // Subsequent pooled check works cleanly after discarded custom-option worker
      const nextSolver = newSolver(z3, 'QF_LIA');
      nextSolver.add(x.eq(9));
      expect(await nextSolver.check()).toBe('sat');
      expect(nextSolver.model().get('x')).toBe('9');

      // SmtOptimize minimize / maximize + push / pop objective scoping
      const opt = new z3.Optimize();
      opt.add(x.ge(5), x.le(20), y.eq(x.mul(2)));
      opt.push();
      opt.maximize(x);
      expect(await opt.check()).toBe('sat');
      expect(opt.model().eval(x).sexpr()).toBe('20');
      opt.pop();
      opt.minimize(x);
      expect(await opt.check()).toBe('sat');
      expect(opt.model().eval(x).sexpr()).toBe('5');
      expect(opt.model().eval(y).sexpr()).toBe('10');

      // Verify `toSmtChunk` + `verifyEconomicInvariants` + `verifyWidthBounds` all keep WASM completely unloaded
      const chunk = toSmtChunk(z3, [x.ge(0), y.eq(x.add(1))]);
      expect(chunk.decls.size).toBe(2);

      const artifact = compileString(`pragma cashscript ^0.14.0;
        contract SimpleWidth() {
          function pack(int v) {
            require(v >= 0 && v <= 32767);
            bytes2 b = toPaddedBytes(v, 2);
            require(b.length == 2);
          }
        }`) as Artifact;

      const widthReport = await verifyWidthBounds({ contracts: [{ name: 'SimpleWidth', artifact }] }, { z3: Z3_BIN });
      expect(widthReport.functions[0].status).toBe('PROVED');

      const parsed = parseSystemCash(
        `system SimpleSys {
          contract SimpleWidth from "./SimpleWidth.cash" {}
          invariant NonNeg on SimpleWidth.pack {
            assert(v >= 0);
          }
        }`,
        '/tmp/simple-smt.system.cash',
      );
      const econReport = await verifyEconomicInvariants(
        {
          system: 'SimpleSys',
          contracts: [{ name: 'SimpleWidth', artifact }],
          invariants: parsed.invariants,
        },
        { z3: Z3_BIN, inputs: 1, outputs: 1 },
      );
      expect(econReport.invariants[0].status).toBe('PROVED');

      // Critical guarantee: z3-solver WASM was NEVER loaded on the native Z3 path!
      expect(isWasmLoaded()).toBe(false);
    },
  );

  it('extractWasmModel decodes 0-ary constants, normalizes negative ints, strips pipe quotes, and skips higher-arity decls', () => {
    const decls = [
      { arity: () => 0, name: () => 't0.in0.value' },
      { arity: () => 0, name: () => 't0.in0.delta' },
      { arity: () => 0, name: () => 't0.in0.present' },
      { arity: () => 0, name: () => '|quoted sym|' },
      { arity: () => 0, name: () => 'unassigned' },
      { arity: () => 1, name: () => 'helperFn' },
    ];
    const interps = new Map<string, { sexpr?: () => string; toString: () => string } | null>([
      ['t0.in0.value', { sexpr: () => '1000', toString: () => '1000' }],
      ['t0.in0.delta', { sexpr: () => '(- 42)', toString: () => '(- 42)' }],
      ['t0.in0.present', { sexpr: () => 'true', toString: () => 'true' }],
      ['|quoted sym|', { toString: () => '(- 7)' }],
      ['unassigned', null],
      ['helperFn', { toString: () => '(else -> 0)' }],
    ]);
    const fakeModel: WasmZ3Model = {
      decls: () => decls,
      getInterp: (decl) => interps.get(String(decl.name())),
    };

    const extracted = extractWasmModel(fakeModel);
    expect(extracted.get('t0.in0.value')).toBe('1000');
    expect(extracted.get('t0.in0.delta')).toBe('-42');
    expect(extracted.get('t0.in0.present')).toBe('true');
    expect(extracted.get('quoted sym')).toBe('-7');
    expect(extracted.has('unassigned')).toBe(false);
    expect(extracted.has('helperFn')).toBe(false);
    expect(extracted.size).toBe(4);
  });
});
