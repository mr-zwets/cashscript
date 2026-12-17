import {
  compose,
  type Composed,
  type Decider,
  type FunctionInfo,
  type Outcome,
  type QueryRequest,
} from '../../src/verify/compose.js';
import type { PropertyResult } from '../../src/verify/result.js';
import type { Specification } from '../../src/spec/spec.js';

// The composition rules, against a stub decision procedure: which verdicts may become PROVED, COUNTEREXAMPLE or
// UNKNOWN. No solver runs here.

const SAT: Outcome = { verdict: 'sat', unmodelledRuns: [] };
const UNSAT: Outcome = { verdict: 'unsat' };
const TIMEOUT: Outcome = { verdict: 'unknown', reason: 'timeout' };

function spec(overrides: Partial<Specification> = {}): Specification {
  return {
    categories: ['c'],
    contracts: ['A'],
    invariants: [
      { id: 'placement:c', kind: 'placement', role: 'declared', statement: 'p', sources: [], holds: { op: 'true' } },
      { id: 'closure:c', kind: 'closure', role: 'declared', statement: 'q', sources: [], holds: { op: 'true' } },
    ],
    properties: [
      {
        id: 'consumed:t',
        kind: 'consumed',
        statement: 's',
        sources: [],
        token: { category: 'c', capability: 'none' },
        trigger: { kind: 'read' },
      },
    ],
    assumptions: [
      { id: 'deployment', statement: 'd', sources: [] },
      { id: 'no-fungible:c', statement: 'n', sources: [], hypothesis: { kind: 'each-input', holds: { op: 'true' } } },
    ],
    unsupported: [],
    ledger: [],
    ...overrides,
  };
}

type Rule = (request: QueryRequest) => Outcome | undefined;

// The default world: every discharge and property witness unsat, every control and liveness sat
function stub(...rules: Rule[]): Decider & { requests: QueryRequest[] } {
  const requests: QueryRequest[] = [];
  return {
    requests,
    decide: async (request) => {
      requests.push(request);
      for (const rule of rules) {
        const outcome = rule(request);
        if (outcome) return outcome;
      }
      if (request.kind === 'discharge' || request.kind === 'property') return UNSAT;
      return SAT;
    },
  };
}

const FUNCTIONS: FunctionInfo[] = [{ name: 'A.f' }, { name: 'A.g', excluded: 'trusted' }];
const shapeOf = (request: QueryRequest): string | undefined => (request.kind === 'liveness' ? request.shape : undefined);

async function run(
  decider: Decider,
  specification = spec(),
  extra: { emitOnly?: boolean } = {},
): Promise<{ result: Composed; status: (id: string) => PropertyResult | undefined }> {
  const result = await compose({
    spec: specification,
    bound: { inputs: 2, outputs: 3 },
    functions: FUNCTIONS,
    decider,
    ...extra,
  });
  const status = (id: string): PropertyResult | undefined => result.properties.find((property) => property.id === id);
  return { result, status };
}

const target = (request: QueryRequest): string | undefined => ('target' in request ? request.target : undefined);
const hypothesesOf = (request: QueryRequest): string[] => ('hypotheses' in request ? (request.hypotheses ?? []) : []);

describe('composition', () => {
  it('PROVED when the witness is unsat, the control sat, the hypotheses satisfiable and every function alive', async () => {
    const { result, status } = await run(stub());
    expect(status('placement:c')?.status).toBe('PROVED');
    expect(status('consumed:t')?.status).toBe('PROVED');
    expect(status('placement:c')?.bounded).toBe(true);
    expect(status('placement:c')?.bound).toEqual({ inputs: 2, outputs: 3 });
    expect(status('placement:c')?.assumptions).toEqual(['deployment', 'no-fungible:c']);
    expect(result.inductive).toEqual(['placement:c', 'closure:c']);
  });

  it('a discharge that is sat with every declared invariant assumed is a COUNTEREXAMPLE, and is not assumed further', async () => {
    const decider = stub((request) => (request.kind === 'discharge' && target(request) === 'closure:c' ? SAT : undefined));
    const { result, status } = await run(decider);
    expect(status('closure:c')?.status).toBe('COUNTEREXAMPLE');
    expect(result.inductive).toEqual(['placement:c']);
    // every query after the fixpoint assumes only what is inductive
    const later = decider.requests.filter((request) => request.kind !== 'discharge' && request.kind !== 'liveness');
    for (const request of later) expect(hypothesesOf(request)).not.toContain('closure:c');
  });

  it('an invariant that holds only together with a dropped one is UNKNOWN, not PROVED and not a counterexample', async () => {
    const decider = stub((request) => {
      if (request.kind !== 'discharge') return undefined;
      if (target(request) === 'closure:c') return SAT;
      // placement holds while closure is assumed, and fails once it is dropped
      return hypothesesOf(request).includes('closure:c') ? UNSAT : SAT;
    });
    const { result, status } = await run(decider);
    expect(status('placement:c')?.status).toBe('UNKNOWN');
    expect(status('placement:c')?.reason).toMatch(/only together with closure:c/);
    expect(result.inductive).toEqual([]);
  });

  it('a timeout is never a verdict', async () => {
    const decider = stub((request) =>
      request.kind === 'discharge' && target(request) === 'placement:c' ? TIMEOUT : undefined,
    );
    const { result, status } = await run(decider);
    expect(status('placement:c')?.status).toBe('UNKNOWN');
    expect(status('placement:c')?.reason).toBe('timeout');
    expect(result.inductive).not.toContain('placement:c');
  });

  it('a property timeout is UNKNOWN', async () => {
    const { status } = await run(stub((request) => (request.kind === 'property' ? TIMEOUT : undefined)));
    expect(status('consumed:t')?.status).toBe('UNKNOWN');
  });

  it('the vacuity guard: a function that runs without the hypotheses but not with them blocks every PROVED', async () => {
    const decider = stub((request) =>
      request.kind === 'liveness' ? (request.hypotheses === null ? SAT : UNSAT) : undefined,
    );
    const { result, status } = await run(decider);
    for (const id of ['placement:c', 'closure:c', 'consumed:t']) {
      expect(status(id)?.status).toBe('UNKNOWN');
      expect(status(id)?.reason).toMatch(/liveness failed.*A\.f vacuous/);
    }
    expect(result.functions.find((fn) => fn.name === 'A.f')?.status).toBe('vacuous');
  });

  it('a function that runs in no transaction at all also blocks PROVED, and so does an undecided liveness', async () => {
    const dead = await run(stub((request) => (request.kind === 'liveness' ? UNSAT : undefined)));
    expect(dead.status('placement:c')?.status).toBe('UNKNOWN');
    expect(dead.result.functions.find((fn) => fn.name === 'A.f')?.status).toBe('dead');
    const undecided = await run(stub((request) => (request.kind === 'liveness' ? TIMEOUT : undefined)));
    expect(undecided.status('placement:c')?.status).toBe('UNKNOWN');
  });

  it('an excluded function is not checked for liveness and blocks nothing', async () => {
    const decider = stub();
    const { result, status } = await run(decider);
    expect(decider.requests.some((request) => request.kind === 'liveness' && target(request) === 'A.g')).toBe(false);
    expect(result.functions.find((fn) => fn.name === 'A.g')?.status).toBe('excluded');
    expect(status('placement:c')?.status).toBe('PROVED');
  });

  it('hypotheses that admit no transaction block every PROVED', async () => {
    const { status } = await run(stub((request) => (request.kind === 'base' ? UNSAT : undefined)));
    expect(status('placement:c')?.status).toBe('UNKNOWN');
    expect(status('placement:c')?.reason).toMatch(/admit no transaction/);
  });

  it('positive control: unsat without the contracts and unsat as a bare witness is vacuous', async () => {
    const { status } = await run(
      stub((request) => (request.kind === 'control' || request.kind === 'witness' ? UNSAT : undefined)),
    );
    expect(status('placement:c')?.status).toBe('UNKNOWN');
    expect(status('placement:c')?.reason).toMatch(/positive control failed/);
    expect(status('consumed:t')?.status).toBe('UNKNOWN');
  });

  it('positive control: unsat without the contracts but a satisfiable witness holds by consensus, with a note', async () => {
    const { status } = await run(stub((request) => (request.kind === 'control' ? UNSAT : undefined)));
    expect(status('placement:c')?.status).toBe('PROVED');
    expect(status('placement:c')?.notes.join(' ')).toMatch(/consensus/);
  });

  it('an undecided positive control is UNKNOWN', async () => {
    const { status } = await run(stub((request) => (request.kind === 'control' ? TIMEOUT : undefined)));
    expect(status('placement:c')?.status).toBe('UNKNOWN');
  });

  it('a counterexample that runs a function the build could not interpret is UNKNOWN', async () => {
    const havoc: Outcome = { verdict: 'sat', unmodelledRuns: ['A.f at input 0 (unhandled opcode)'] };
    const { status } = await run(
      stub((request) =>
        request.kind === 'property' || (request.kind === 'discharge' && target(request) === 'closure:c') ? havoc : undefined,
      ),
    );
    expect(status('consumed:t')?.status).toBe('UNKNOWN');
    expect(status('consumed:t')?.reason).toMatch(/could not interpret/);
    expect(status('closure:c')?.status).toBe('UNKNOWN');
  });

  it('a property violated only when a non-inductive invariant is dropped is UNKNOWN; with every invariant, a counterexample', async () => {
    const dropClosure: Rule = (request) =>
      request.kind === 'discharge' && target(request) === 'closure:c' ? SAT : undefined;
    const onlyWithoutClosure: Rule = (request) =>
      request.kind === 'property' ? (hypothesesOf(request).includes('closure:c') ? UNSAT : SAT) : undefined;
    const unknown = await run(stub(dropClosure, onlyWithoutClosure));
    expect(unknown.status('consumed:t')?.status).toBe('UNKNOWN');
    expect(unknown.status('consumed:t')?.reason).toMatch(/holds only if closure:c/);
    const always = await run(stub(dropClosure, (request) => (request.kind === 'property' ? SAT : undefined)));
    expect(always.status('consumed:t')?.status).toBe('COUNTEREXAMPLE');
  });

  it('a property no transaction triggers is vacuous: UNKNOWN', async () => {
    const { status } = await run(stub((request) => (request.kind === 'trigger' ? UNSAT : undefined)));
    expect(status('consumed:t')?.status).toBe('UNKNOWN');
    expect(status('consumed:t')?.reason).toMatch(/vacuous: no transaction within the bound uses the token/);
    expect(status('placement:c')?.status).toBe('PROVED');
  });

  it('liveness on the declared token: excluded by the hypotheses is vacuous; impossible even without them falls back to any UTXO', async () => {
    const functions: FunctionInfo[] = [{ name: 'A.f', declaresToken: true }];
    const runWith = async (rule: Rule): Promise<Composed> =>
      compose({ spec: spec(), bound: { inputs: 2, outputs: 3 }, functions, decider: stub(rule) });
    const vacuous = await runWith((request) =>
      request.kind === 'liveness' && shapeOf(request) === 'declared'
        ? request.hypotheses === null
          ? SAT
          : UNSAT
        : undefined,
    );
    expect(vacuous.functions[0].status).toBe('vacuous');
    expect(vacuous.properties.every((property) => property.status !== 'PROVED')).toBe(true);
    const tokenless = await runWith((request) =>
      request.kind === 'liveness' && shapeOf(request) === 'declared' ? UNSAT : undefined,
    );
    expect(tokenless.functions[0]).toMatchObject({
      status: 'alive',
      detail: expect.stringMatching(/without its declared token/),
    });
    expect(tokenless.properties.find((property) => property.id === 'placement:c')?.status).toBe('PROVED');
  });

  it('an unsupported property is UNKNOWN, never dropped', async () => {
    const specification = spec({
      unsupported: [{ declaration: 'contracts.A.holds[1]', kind: 'property', reason: 'fungible placement' }],
    });
    const { result } = await run(stub(), specification);
    const entry = result.properties.find((property) => property.id === 'unsupported:contracts.A.holds[1]');
    expect(entry?.status).toBe('UNKNOWN');
    expect(entry?.reason).toMatch(/^not verified: contracts\.A\.holds\[1\]/);
  });

  it('only written, nothing is decided and nothing is PROVED', async () => {
    const decider = stub(() => ({ verdict: 'unknown', reason: 'not decided' }));
    const { result } = await run(decider, spec(), { emitOnly: true });
    expect(result.properties.every((property) => property.status === 'UNKNOWN')).toBe(true);
  });

  it('derived invariants are hypotheses, not reported properties', async () => {
    const specification = spec();
    specification.invariants.push({
      id: 'holder-shape:c',
      kind: 'holder-shape',
      role: 'derived',
      statement: 'h',
      sources: [],
      holds: { op: 'true' },
    });
    const { result } = await run(stub(), specification);
    expect(result.inductive).toContain('holder-shape:c');
    expect(result.properties.some((property) => property.id === 'holder-shape:c')).toBe(false);
  });
});

describe('uniqueness', () => {
  const uniqueSpec = (): Specification =>
    spec({
      invariants: [
        { id: 'unique:A', kind: 'unique', role: 'declared', statement: 'u', sources: [], matches: { op: 'true' } },
      ],
      properties: [],
    });
  const failing: Rule = (request) => (request.kind === 'discharge' ? SAT : undefined);

  it('a transaction that creates one more than it spends is not a counterexample by itself: UNKNOWN', async () => {
    const { status } = await run(
      stub(failing, (request) => (request.kind === 'refute' ? UNSAT : undefined)),
      uniqueSpec(),
    );
    expect(status('unique:A')?.status).toBe('UNKNOWN');
    expect(status('unique:A')?.reason).toMatch(/not shown/);
  });

  it('a transaction that creates two is a counterexample', async () => {
    const { status } = await run(stub(failing), uniqueSpec());
    expect(status('unique:A')?.status).toBe('COUNTEREXAMPLE');
  });
});
