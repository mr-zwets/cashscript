import { Capability, NO_CATEGORY, Script, declareTx, type Utxo } from '../../src/engine/model.js';
import { makeRng, type Rng } from '../../src/engine/oracle/concrete.js';
import { bytesToBigNum } from '../../src/engine/script/script.js';
import { getContext, newSolver, type Bool, type Z3 } from '../../src/engine/z3.js';
import { generateSpecification } from '../../src/kinds/generate.js';
import { parseKinds, type SystemKinds, type TokenShape } from '../../src/kinds/kinds.js';
import {
  encodePredicate,
  invariantHypothesis,
  invariantViolation,
  isZeroMagnitude,
  type Polarity,
} from '../../src/spec/encode.js';
import type { StateInvariant } from '../../src/spec/spec.js';
import { makeUniverse, type SystemUniverse } from '../../src/verify/system.js';

// The polarity of the encoding against the judge of the corpus (the same rule as the VM harness): for a concrete UTXO,
// the 'under' encoding of the state invariants implies the judge's verdict "fine", which implies the 'over' encoding.
// That is what makes a hypothesis (over) implied by reality and a violation (not under) implied by a real violation.

const CASES = Number(process.env.ENCODE_CASES ?? 300);
let z3: Z3;
beforeAll(async () => {
  z3 = await getContext();
});

interface Concrete {
  category: string | null;
  capability: 'none' | 'mutable' | 'minting' | null;
  commitment: Uint8Array;
  lockedBy: string;
}

describe('encoding polarity vs the judge', () => {
  it('under implies the judge, which implies over (random kinds and UTXOs)', async () => {
    const failures: string[] = [];
    let judgedBad = 0;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const rng = makeRng(seed);
      const kinds = randomKinds(rng);
      const universe = makeUniverse(kinds);
      const invariants = generateSpecification(kinds).invariants.filter(
        (item): item is StateInvariant => item.kind === 'placement' || item.kind === 'closure',
      );
      const utxo = randomUtxo(rng, kinds);
      const fine = judge(kinds, utxo);
      if (!fine) judgedBad += 1;
      const under = await holdsAll(invariants, utxo, 'under', universe);
      const over = await holdsAll(invariants, utxo, 'over', universe);
      if ((under && !fine) || (fine && !over)) {
        failures.push(`seed ${seed}: under=${under} judge=${fine} over=${over} ${JSON.stringify(utxo)}`);
      }
    }
    expect(judgedBad).toBeGreaterThan(CASES / 10);
    expect(failures).toEqual([]);
  });

  it('exact commitments: equal bytes always match; the two zero encodings of one length are not told apart from length 2', async () => {
    const pattern = (exact: string): StateInvariant['holds'] => ({
      op: 'token',
      pattern: { category: 'sys', capability: 'none', commitment: { exact } },
    });
    const universe = makeUniverse(
      parseKinds({ schemaVersion: 1, categories: { sys: {} }, contracts: { A: { source: 'a' } } }, '/k.json'),
    );
    const utxo = (commitment: number[]): Concrete => ({
      category: 'sys',
      capability: 'none',
      commitment: Uint8Array.from(commitment),
      lockedBy: 'A',
    });
    expect(await holds(pattern('0102'), utxo([1, 2]), 'under', universe)).toBe(true);
    expect(await holds(pattern('0000'), utxo([0, 0]), 'over', universe)).toBe(true);
    expect(await holds(pattern('0000'), utxo([0, 0x80]), 'over', universe)).toBe(true);
    expect(await holds(pattern('0000'), utxo([0, 0]), 'under', universe)).toBe(false);
    // one byte is its own first byte: 0x00 and 0x80 are told apart
    expect(await holds(pattern('00'), utxo([0x80]), 'over', universe)).toBe(false);
    expect(isZeroMagnitude(Uint8Array.of(0, 0x80))).toBe(true);
    expect(isZeroMagnitude(Uint8Array.of(0, 0x81))).toBe(false);
  });
});

async function holdsAll(
  invariants: StateInvariant[],
  utxo: Concrete,
  polarity: Polarity,
  universe: SystemUniverse,
): Promise<boolean> {
  for (const invariant of invariants) if (!(await holds(invariant.holds, utxo, polarity, universe))) return false;
  return true;
}

async function holds(
  predicate: StateInvariant['holds'],
  utxo: Concrete,
  polarity: Polarity,
  universe: SystemUniverse,
): Promise<boolean> {
  const tx = declareTx(z3, 1, 0);
  const slot = tx.inputs[0];
  const solver = newSolver(z3);
  solver.add(...fix(slot, utxo, universe), encodePredicate(z3, slot, predicate, polarity, universe));
  return (await solver.check()) === 'sat';
}

function fix(slot: Utxo, utxo: Concrete, universe: SystemUniverse): Bool[] {
  const capability = utxo.capability === null ? Capability.NONE : { none: 0, mutable: 1, minting: 2 }[utxo.capability];
  const script =
    utxo.lockedBy === 'burn'
      ? Script.BURN
      : utxo.lockedBy === 'attacker'
        ? Script.ATTACKER
        : universe.scriptId(utxo.lockedBy);
  return [
    slot.present,
    slot.category.eq(utxo.category === null ? NO_CATEGORY : universe.categoryId(utxo.category)),
    slot.capability.eq(capability),
    slot.script.eq(script),
    slot.fts.eq(0),
    slot.commitmentLength.eq(utxo.commitment.length),
    slot.commitmentHead.eq(utxo.commitment[0] ?? 0),
    slot.commitment.eq(z3.Int.val(bytesToBigNum(utxo.commitment))),
  ];
}

// ---- random kinds and UTXOs ----

const COMMITMENTS = [[], [0], [0x80], [1], [2], [1, 2], [1, 3], [0, 0], [0, 0x80], [2, 1, 0], [1, 2, 3]];

function randomCommitment(rng: Rng): Uint8Array {
  return Uint8Array.from(rng.pick(COMMITMENTS));
}

function randomShape(rng: Rng, category: string, contract: boolean): Record<string, unknown> {
  const capability = contract ? rng.pick(['none', 'mutable', 'minting']) : 'none';
  const shape: Record<string, unknown> = { category, capability };
  const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const r = rng.int(5);
  const commitment = randomCommitment(rng);
  if (r === 1) shape.commitment = hex(commitment);
  if (r === 2 && commitment.length > 0) shape.commitmentPrefix = hex(commitment);
  if (r === 3) shape.commitmentLength = commitment.length;
  if (r === 4) shape.commitmentMinLength = commitment.length;
  return shape;
}

function randomKinds(rng: Rng): SystemKinds {
  const categories = { a: { closed: rng.bool() }, b: { closed: rng.bool() } };
  const contracts: Record<string, unknown> = {};
  for (const name of ['P', 'Q']) {
    const shapes = Array.from({ length: 1 + rng.int(2) }, () => randomShape(rng, rng.pick(['a', 'b']), true));
    contracts[name] = { source: `${name}.cash`, holds: shapes };
  }
  const userTokens: Record<string, unknown> = {};
  if (rng.bool()) userTokens.u = randomShape(rng, rng.pick(['a', 'b']), false);
  return parseKinds({ schemaVersion: 1, categories, contracts, userTokens }, '/virtual/kinds.json');
}

function randomUtxo(rng: Rng, kinds: SystemKinds): Concrete {
  // bias towards declared shapes so the matching cases occur
  const shapes = [...kinds.contracts.values()].flatMap((contract) =>
    contract.holds.map((shape) => ({ shape, contract: contract.name })),
  );
  const base = rng.bool(0.6) ? rng.pick(shapes) : null;
  const category = base && rng.bool(0.8) ? base.shape.category : rng.pick(['a', 'b', null]);
  const capability =
    category === null
      ? null
      : base && rng.bool(0.7)
        ? (base.shape.capability as Concrete['capability'])
        : rng.pick(['none', 'mutable', 'minting'] as const);
  const commitment =
    capability === null
      ? new Uint8Array()
      : base && rng.bool(0.6)
        ? exampleCommitment(base.shape, rng)
        : randomCommitment(rng);
  const lockedBy = rng.pick(['P', 'Q', 'attacker', 'burn', ...(base ? [base.contract, base.contract] : [])]);
  return { category, capability: capability === null ? null : capability, commitment, lockedBy };
}

function exampleCommitment(shape: TokenShape, rng: Rng): Uint8Array {
  const bytes = (hex: string): number[] => (hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16));
  if (shape.commitment?.exact !== undefined) return Uint8Array.from(bytes(shape.commitment.exact));
  if (shape.commitment?.prefix !== undefined)
    return Uint8Array.from([...bytes(shape.commitment.prefix), ...(rng.bool() ? [9] : [])]);
  if (shape.commitment?.minLength !== undefined) {
    return Uint8Array.from({ length: shape.commitment.minLength + rng.int(2) }, () => rng.int(256));
  }
  if (shape.commitment?.length !== undefined)
    return Uint8Array.from({ length: shape.commitment.length }, () => rng.int(256));
  return randomCommitment(rng);
}

// ---- the judge (the corpus harness's rule for one UTXO, single use aside) ----

function judge(kinds: SystemKinds, utxo: Concrete): boolean {
  if (utxo.category === null || utxo.capability === null) return true;
  if (utxo.lockedBy === 'burn') return true;
  const hex = Array.from(utxo.commitment, (b) => b.toString(16).padStart(2, '0')).join('');
  const matches = (shape: TokenShape): boolean => {
    if (shape.category !== utxo.category || shape.capability !== utxo.capability) return false;
    const commitment = shape.commitment;
    if (!commitment) return true;
    if (commitment.exact !== undefined) return hex === commitment.exact;
    if (commitment.prefix !== undefined) return hex.startsWith(commitment.prefix);
    if (commitment.minLength !== undefined) return hex.length >= commitment.minLength * 2;
    return hex.length === (commitment.length ?? 0) * 2;
  };
  const contractMatches = [...kinds.contracts.values()].filter((contract) => contract.holds.some(matches));
  const userMatch = [...kinds.userTokens.values()].some((user) => matches(user.token));
  const closed = kinds.categories.get(utxo.category)?.closed ?? false;
  if (closed && contractMatches.length === 0 && !userMatch) return false;
  if (userMatch || (utxo.capability === 'none' && contractMatches.length === 0)) return true;
  return contractMatches.some((contract) => contract.name === utxo.lockedBy);
}

// The hypothesis on an input must hold of every real UTXO the judge accepts, and a violation on an output must be found
// for every real UTXO the judge rejects: here with a two-byte prefix, which the model knows only by its first byte
describe('hypotheses and violations on a token the model knows only partly', () => {
  const kinds = parseKinds(
    {
      schemaVersion: 1,
      categories: { sys: {} },
      contracts: { Holder: { source: 'H.cash', holds: { category: 'sys', capability: 'none', commitmentPrefix: '0102' } } },
    },
    '/virtual/kinds.json',
  );
  const longer: Concrete = { category: 'sys', capability: 'none', commitment: Uint8Array.of(1, 2, 9), lockedBy: 'Holder' };

  async function decide(side: 'input' | 'output', utxo: Concrete): Promise<boolean> {
    const universe = makeUniverse(kinds);
    const placement = generateSpecification(kinds).invariants.find((item) => item.id === 'placement:sys');
    if (placement === undefined) throw new Error('no placement invariant');
    const tx = declareTx(z3, 1, 1);
    const solver = newSolver(z3);
    const slot = side === 'input' ? tx.inputs[0] : tx.outputs[0];
    solver.add(...fix(slot, utxo, universe));
    solver.add(
      side === 'input'
        ? invariantHypothesis(z3, tx, placement, universe)
        : z3.And(z3.Not(tx.inputs[0].present), invariantViolation(z3, tx, placement, universe)),
    );
    return (await solver.check()) === 'sat';
  }

  it('the judge accepts the token on its holder: the input hypothesis admits it', async () => {
    expect(judge(kinds, longer)).toBe(true);
    expect(await decide('input', longer)).toBe(true);
  });

  it('the judge rejects the token on an attacker output: the violation is found', async () => {
    const stolen = { ...longer, lockedBy: 'attacker' };
    expect(judge(kinds, stolen)).toBe(false);
    expect(await decide('output', stolen)).toBe(true);
  });
});
