import { generateSpecification } from '../../src/kinds/generate.js';
import { parseKinds } from '../../src/kinds/kinds.js';
import type { Invariant, Specification } from '../../src/spec/spec.js';

// One test per rule of SOUNDNESS.md: what each kinds declaration becomes.

const kindsOf = (json: unknown): ReturnType<typeof parseKinds> => parseKinds(json, '/virtual/kinds.json');
const generate = (json: unknown): Specification => generateSpecification(kindsOf(json));
const invariant = (spec: Specification, id: string): Invariant | undefined => spec.invariants.find((item) => item.id === id);
const assumption = (spec: Specification, id: string): Specification['assumptions'][number] | undefined =>
  spec.assumptions.find((item) => item.id === id);
const ledger = (spec: Specification, declaration: string): Specification['ledger'][number] | undefined =>
  spec.ledger.find((entry) => entry.declaration === declaration);

const BASE = {
  schemaVersion: 1,
  categories: { sys: {} },
  contracts: { Holder: { source: 'Holder.cash', holds: { category: 'sys', capability: 'mutable' } } },
};

describe('kinds -> specification', () => {
  it('R1 every category: the distinct-categories assumption and a placement invariant', () => {
    const spec = generate(BASE);
    expect(assumption(spec, 'distinct-categories')).toBeDefined();
    expect(invariant(spec, 'placement:sys')?.role).toBe('declared');
    expect(ledger(spec, 'categories.sys')?.becomes).toEqual(['distinct-categories', 'placement:sys']);
  });

  it('R2 fungibleSupply false: an assumption with a hypothesis on every input; true (the default) adds nothing', () => {
    const spec = generate({ ...BASE, categories: { sys: { fungibleSupply: false } } });
    expect(assumption(spec, 'no-fungible:sys')?.hypothesis?.kind).toBe('each-input');
    expect(assumption(generate(BASE), 'no-fungible:sys')).toBeUndefined();
  });

  it('R3 closed: a declared closure invariant and the derived conventions; open: neither (regression r5/r7)', () => {
    const json = {
      schemaVersion: 1,
      categories: { sys: { closed: true } },
      contracts: {
        State: { source: 'S.cash', holds: { category: 'sys', capability: 'mutable', commitmentLength: 4 } },
        Guard: { source: 'G.cash', holds: { category: 'sys', capability: 'none', commitment: '01' } },
      },
    };
    const closed = generate(json);
    expect(invariant(closed, 'closure:sys')?.role).toBe('declared');
    expect(invariant(closed, 'holder-shape:sys')?.role).toBe('derived');
    expect(invariant(closed, 'identity:sys:1')?.role).toBe('derived');
    // in an open category users may hold look-alikes: no convention may assume them away
    const open = generate({ ...json, categories: { sys: { closed: false } } });
    expect(open.invariants.map((item) => item.id)).toEqual(['placement:sys']);
  });

  it('R3 a user shape of a minimum length that excludes the identity length keeps the convention (extension)', () => {
    const json = {
      schemaVersion: 1,
      categories: { sys: { closed: true } },
      contracts: { Guard: { source: 'G.cash', holds: { category: 'sys', capability: 'none', commitment: '01' } } },
      userTokens: { receipt: { category: 'sys', capability: 'none', commitmentMinLength: 4 } },
    };
    expect(invariant(generate(json), 'identity:sys:1')).toBeDefined();
    const short = { ...json, userTokens: { receipt: { category: 'sys', capability: 'none', commitmentMinLength: 1 } } };
    expect(invariant(generate(short), 'identity:sys:1')).toBeUndefined();
  });

  it('R3 the identity convention is left out when a look-alike shape is declared', () => {
    const json = {
      schemaVersion: 1,
      categories: { sys: { closed: true } },
      contracts: { Guard: { source: 'G.cash', holds: { category: 'sys', capability: 'none', commitment: '01' } } },
      userTokens: { badge: { category: 'sys', capability: 'none', commitmentLength: 1 } },
    };
    expect(invariant(generate(json), 'identity:sys:1')).toBeUndefined();
  });

  it('R4 a category id: an assumption that the literal is the category', () => {
    const spec = generate({ ...BASE, categories: { sys: { id: 'aa'.repeat(32) } } });
    expect(assumption(spec, 'literal:sys')).toBeDefined();
  });

  it('R5 parameter roles: category and locking bytecode are deployment assumptions, script hash is not used', () => {
    const spec = generate({
      schemaVersion: 1,
      categories: { sys: {} },
      contracts: {
        Holder: {
          source: 'H.cash',
          parameters: { cat: 'category:sys', lock: 'lockingBytecode:Other', hash: 'scriptHash:Other', x: 'other' },
          holds: { category: 'sys', capability: 'mutable' },
        },
        Other: { source: 'O.cash' },
      },
    });
    expect(ledger(spec, 'contracts.Holder.parameters.cat')?.classification).toBe('assumption');
    expect(ledger(spec, 'contracts.Holder.parameters.lock')?.classification).toBe('assumption');
    expect(ledger(spec, 'contracts.Holder.parameters.hash')?.classification).toBe('unsupported');
    expect(spec.unsupported.find((entry) => entry.declaration === 'contracts.Holder.parameters.hash')?.kind).toBe(
      'assumption',
    );
    expect(ledger(spec, 'contracts.Holder.parameters.x')?.classification).toBe('definition');
  });

  it('R6 an NFT holding defines placement; unique is an inductive invariant (no transaction increases the count)', () => {
    const spec = generate({
      ...BASE,
      contracts: { Holder: { source: 'H.cash', holds: { category: 'sys', capability: 'mutable', unique: true } } },
    });
    expect(invariant(spec, 'placement:sys')?.sources).toContain('contracts.Holder.holds[0]');
    const unique = spec.invariants.find((item) => item.id.startsWith('unique:Holder'));
    expect(unique?.kind).toBe('unique');
    expect(unique?.role).toBe('declared');
    expect(spec.assumptions.some((item) => item.id.startsWith('unique:'))).toBe(false);
  });

  it('R7 a single-use holding is a consumed property triggered by spending the holder', () => {
    const spec = generate({
      ...BASE,
      contracts: { Holder: { source: 'H.cash', holds: { category: 'sys', capability: 'none', singleUse: true } } },
    });
    expect(spec.properties).toHaveLength(1);
    expect(spec.properties[0].trigger).toEqual({ kind: 'spent', contract: 'Holder' });
  });

  it('R8 a fungible holding is an unsupported property (UNKNOWN), never dropped', () => {
    const spec = generate({
      ...BASE,
      contracts: { Holder: { source: 'H.cash', holds: [{ category: 'sys', capability: 'fungible' }] } },
    });
    expect(spec.unsupported).toEqual([
      expect.objectContaining({ declaration: 'contracts.Holder.holds[0]', kind: 'property' }),
    ]);
  });

  it('R9 user tokens: a role shape is exempt from placement; single use is a consumed property triggered by a read', () => {
    const spec = generate({
      ...BASE,
      categories: { sys: {}, proof: {} },
      userTokens: {
        badge: { category: 'sys', capability: 'none', commitment: '05' },
        proof: { category: 'proof', capability: 'none', use: 'singleUse' },
      },
    });
    expect(JSON.stringify(invariant(spec, 'placement:sys'))).toContain('"exact":"05"');
    expect(spec.properties.find((property) => property.id === 'consumed:proof')?.trigger).toEqual({ kind: 'read' });
  });

  it('R10 a single-use fungible user token is an unsupported property', () => {
    const spec = generate({
      ...BASE,
      categories: { sys: {}, coin: {} },
      userTokens: { coin: { category: 'coin', capability: 'fungible', use: 'singleUse' } },
    });
    expect(spec.unsupported.map((entry) => entry.declaration)).toEqual(['userTokens.coin']);
  });

  it('R11 companion: a declared paired invariant', () => {
    const spec = generate({
      ...BASE,
      contracts: {
        Holder: { source: 'H.cash', holds: { category: 'sys', capability: 'mutable' }, companion: 'Side' },
        Side: { source: 'S.cash' },
      },
    });
    expect(invariant(spec, 'paired:Holder')).toMatchObject({ kind: 'paired', offset: 1 });
    const before = generate({
      ...BASE,
      contracts: {
        Holder: {
          source: 'H.cash',
          holds: { category: 'sys', capability: 'mutable' },
          companion: { contract: 'Side', offset: -1 },
        },
        Side: { source: 'S.cash' },
      },
    });
    expect(invariant(before, 'paired:Holder')).toMatchObject({ kind: 'paired', offset: -1 });
  });

  it('R12 an excluded function is an assumption with its reason', () => {
    const spec = generate({
      ...BASE,
      contracts: { Holder: { source: 'H.cash', excludeFunctions: { admin: 'the admin key is trusted' } } },
    });
    expect(assumption(spec, 'excluded:Holder.admin')?.statement).toMatch(/the admin key is trusted/);
  });

  it('R13 the base case is always an assumption', () => {
    expect(assumption(generate(BASE), 'base-case')).toBeDefined();
    expect(assumption(generate(BASE), 'deployment')).toBeDefined();
  });

  it('R14 nothing is dropped silently: every declaration is in the ledger', () => {
    const json = {
      schemaVersion: 1,
      categories: { sys: { closed: true, fungibleSupply: false, id: 'bb'.repeat(32) }, coin: {} },
      contracts: {
        Holder: {
          source: 'H.cash',
          parameters: { cat: 'category:sys', hash: 'scriptHash:Side' },
          arguments: { n: 5 },
          holds: [
            { category: 'sys', capability: 'minting', unique: true },
            { category: 'coin', capability: 'fungible' },
          ],
          companion: 'Side',
          excludeFunctions: { admin: 'the admin key is trusted' },
        },
        Side: { source: 'S.cash', holds: { category: 'sys', capability: 'none', singleUse: true } },
      },
      userTokens: { badge: { category: 'coin', capability: 'none', use: 'singleUse' } },
    };
    const spec = generate(json);
    const declared = [
      'categories.sys',
      'categories.sys.fungibleSupply',
      'categories.sys.closed',
      'categories.sys.id',
      'categories.coin',
      'contracts.Holder',
      'contracts.Holder.parameters.cat',
      'contracts.Holder.parameters.hash',
      'contracts.Holder.arguments.n',
      'contracts.Holder.holds[0]',
      'contracts.Holder.holds[1]',
      'contracts.Holder.companion',
      'contracts.Holder.excludeFunctions.admin',
      'contracts.Side',
      'contracts.Side.holds[0]',
      'userTokens.badge',
    ];
    for (const declaration of declared) expect(ledger(spec, declaration), declaration).toBeDefined();
  });

  it('rejects a user authority token in a category a contract holds (its holder could create any NFT of it)', () => {
    expect(() => kindsOf({ ...BASE, userTokens: { admin: { category: 'sys', capability: 'minting' } } })).toThrow(
      /could create any NFT/,
    );
  });

  it('parses the verification extensions strictly', () => {
    expect(() => kindsOf({ ...BASE, contracts: { Holder: { source: 'a', artifact: 'b' } } })).toThrow(/exactly one/);
    expect(() => kindsOf({ ...BASE, contracts: { Holder: { source: 'a', companion: 'Nope' } } })).toThrow(
      /unknown contract/,
    );
    expect(() => kindsOf({ ...BASE, contracts: { Holder: { source: 'a', arguments: { x: 'zz' } } } })).toThrow(
      /0x-prefixed/,
    );
    expect(() => kindsOf({ ...BASE, contracts: { Holder: { source: 'a', excludeFunctions: { f: 'short' } } } })).toThrow(
      /reason/,
    );
    expect(() =>
      kindsOf({
        ...BASE,
        contracts: { Holder: { source: 'a', parameters: { c: 'category:sys' }, arguments: { c: '0x00' } } },
      }),
    ).toThrow(/role category/);
  });
});
