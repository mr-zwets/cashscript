// The kinds -> specification generator. Every declaration of the kinds file is classified (SOUNDNESS.md is the table):
// an ASSUMPTION about the deployment (trusted, listed in every result), part of an INDUCTIVE INVARIANT (assumed of the
// inputs and discharged on the outputs), a PROPERTY to check, a DEFINITION other entries use, or UNSUPPORTED (a property
// becomes UNKNOWN, an assumption is listed as not used). Nothing is dropped silently.
//
// The state invariants are those the layout judge checks: PLACEMENT (an authority NFT of a declared category, or an NFT
// matching a contract's declared shape, sits on a contract declaring that shape, unless burned or of a user shape) and
// CLOSURE (in a closed category every NFT matches a declared shape). Two DERIVED conventions are generated for closed
// categories only, because only there do they follow from the declared invariants (closure is their premise): the
// holder-side shape and the identity of an immutable NFT by its commitment length. In an open category users may hold
// look-alikes the declarations say nothing about, and assuming them away would exclude real states.

import type { SystemKinds, TokenShape } from './kinds.js';
import {
  and,
  category,
  implies,
  not,
  on,
  or,
  token,
  type Assumption,
  type ConsumedProperty,
  type Invariant,
  type LedgerEntry,
  type NftCapability,
  type Specification,
  type TokenPattern,
  type Unsupported,
  type UtxoPredicate,
} from '../spec/spec.js';

/** Switches for the mutation tests of the generator; every default is the sound choice. */
export interface GeneratorOptions {
  /** Generate the derived conventions for open categories too (unsound: their premise is not declared). */
  conventionsForOpenCategories?: boolean;
  /** Leave out the user-shape exemption of placement (stricter: more counterexamples). */
  ignoreUserShapes?: boolean;
}

const BURNED: UtxoPredicate = { op: 'burned' };
const NFT: UtxoPredicate = { op: 'nft' };
const AUTHORITY: UtxoPredicate = { op: 'authority' };

export function generateSpecification(kinds: SystemKinds, options: GeneratorOptions = {}): Specification {
  const ledger: LedgerEntry[] = [];
  const unsupported: Unsupported[] = [];
  const assumptions = globalAssumptions();
  const invariants: Invariant[] = [];
  const properties: ConsumedProperty[] = [];
  const add = (declaration: string, classification: LedgerEntry['classification'], becomes: string[]): void => {
    ledger.push({ declaration, classification, becomes });
  };

  for (const facts of kinds.categories.values()) {
    const where = `categories.${facts.name}`;
    add(where, 'assumption', ['distinct-categories']);
    if (!facts.fungibleSupply) {
      const id = `no-fungible:${facts.name}`;
      assumptions.push({
        id,
        statement: `no fungible token of category ${facts.name} exists (fungible tokens are created only at genesis)`,
        sources: [`${where}.fungibleSupply`],
        hypothesis: { kind: 'each-input', holds: not(and(category(facts.name), { op: 'fungible' })) },
      });
      add(`${where}.fungibleSupply`, 'assumption', [id]);
    }
    if (facts.id !== undefined) {
      const id = `literal:${facts.name}`;
      assumptions.push({
        id,
        statement: `the 32-byte literal ${facts.id} in the sources is the id of category ${facts.name}`,
        sources: [`${where}.id`],
      });
      add(`${where}.id`, 'assumption', [id]);
    }
    const placement = placementInvariant(kinds, facts.name, options);
    invariants.push(placement);
    if (facts.closed) {
      const closure = closureInvariant(kinds, facts.name);
      invariants.push(closure);
      add(`${where}.closed`, 'invariant', [closure.id]);
    }
    if (facts.closed || options.conventionsForOpenCategories === true) {
      invariants.push(...derivedConventions(kinds, facts.name));
    }
  }

  for (const contract of kinds.contracts.values()) {
    const where = `contracts.${contract.name}`;
    add(where, 'assumption', ['deployment']);
    for (const [parameter, role] of Object.entries(contract.parameters)) {
      const path = `${where}.parameters.${parameter}`;
      if (role.kind === 'scriptHash') {
        unsupported.push({
          declaration: path,
          kind: 'assumption',
          reason: 'script-hash roles are not modelled: the parameter is an unknown value (sound, weaker)',
        });
        add(path, 'unsupported', []);
      } else if (role.kind === 'other') add(path, 'definition', []);
      else add(path, 'assumption', ['deployment']);
    }
    for (const parameter of Object.keys(contract.arguments)) {
      add(`${where}.arguments.${parameter}`, 'assumption', ['deployment']);
    }
    contract.holds.forEach((shape, index) => {
      const path = `${where}.holds[${index}]`;
      classifyHolding(path, shape, contract.name, { invariants, assumptions, properties, unsupported, add });
    });
    if (contract.companion !== undefined) {
      const paired = pairedInvariant(kinds, contract.name, contract.companion.contract, contract.companion.offset);
      invariants.push(paired);
      add(`${where}.companion`, 'invariant', [paired.id]);
    }
    for (const [fn, reason] of Object.entries(contract.excludeFunctions)) {
      const id = `excluded:${contract.name}.${fn}`;
      assumptions.push({
        id,
        statement: `${contract.name}.${fn} never runs: ${reason}`,
        sources: [`${where}.excludeFunctions.${fn}`],
      });
      add(`${where}.excludeFunctions.${fn}`, 'assumption', [id]);
    }
  }

  for (const user of kinds.userTokens.values()) {
    const path = `userTokens.${user.name}`;
    classifyUserToken(path, user.name, user.token, { invariants, assumptions, properties, unsupported, add });
  }

  // every placement invariant is reported against the categories it covers
  for (const facts of kinds.categories.values()) {
    const entry = ledger.find((item) => item.declaration === `categories.${facts.name}`);
    entry?.becomes.push(`placement:${facts.name}`);
  }

  return {
    categories: [...kinds.categories.keys()],
    contracts: [...kinds.contracts.keys()],
    invariants,
    properties,
    assumptions,
    unsupported,
    ledger,
  };
}

interface Collectors {
  invariants: Invariant[];
  assumptions: Assumption[];
  properties: ConsumedProperty[];
  unsupported: Unsupported[];
  add: (declaration: string, classification: LedgerEntry['classification'], becomes: string[]) => void;
}

function classifyHolding(path: string, shape: TokenShape, contract: string, out: Collectors): void {
  if (shape.capability === 'fungible') {
    const extras = [shape.unique ? 'unique' : '', shape.singleUse ? 'singleUse' : ''].filter(Boolean);
    const suffix = extras.length > 0 ? ` (including ${extras.join(' and ')})` : '';
    out.unsupported.push({
      declaration: path,
      kind: 'property',
      reason: `where fungible tokens sit is not verified${suffix} (token amounts are not modelled)`,
    });
    out.add(path, 'unsupported', []);
    return;
  }
  const pattern = toPattern(shape);
  const becomes = [`placement:${shape.category}`];
  if (shape.unique) {
    const id = `unique:${contract}:${describePattern(pattern)}`;
    if (!out.invariants.some((existing) => existing.id === id)) {
      out.invariants.push({
        id,
        kind: 'unique',
        role: 'declared',
        statement: `at most one UTXO of ${contract} holds ${describePattern(pattern)}: no transaction creates more of them than it spends`,
        sources: [`${path}.unique`],
        matches: and(on(contract), token(pattern)),
      });
    }
    becomes.push(id);
  }
  if (shape.singleUse) {
    const id = `consumed:${contract}:${describePattern(pattern)}`;
    if (!out.properties.some((existing) => existing.id === id)) {
      out.properties.push({
        id,
        kind: 'consumed',
        statement: `the single-use ${describePattern(pattern)} held by ${contract} does not survive a transaction that spends it`,
        sources: [`${path}.singleUse`],
        token: pattern,
        trigger: { kind: 'spent', contract },
      });
    }
    becomes.push(id);
  }
  out.add(path, becomes.some((id) => id.startsWith('consumed:')) ? 'property' : 'invariant', becomes);
}

function classifyUserToken(path: string, name: string, shape: TokenShape, out: Collectors): void {
  if (shape.capability === 'fungible') {
    const reasons: string[] = [];
    if (shape.singleUse) reasons.push('single use of fungible tokens is not verified');
    if (shape.unique) reasons.push('uniqueness of fungible tokens is not verified');
    if (reasons.length > 0) {
      out.unsupported.push({ declaration: path, kind: 'property', reason: reasons.join('; ') });
      out.add(path, 'unsupported', []);
    } else out.add(path, 'definition', []);
    return;
  }
  const pattern = toPattern(shape);
  const becomes: string[] = [];
  if (shape.unique) {
    const id = `unique:${name}`;
    out.invariants.push({
      id,
      kind: 'unique',
      role: 'declared',
      statement: `at most one UTXO holds the user token ${name}: no transaction creates more of them than it spends`,
      sources: [`${path}.unique`],
      matches: token(pattern),
    });
    becomes.push(id);
  }
  if (shape.singleUse) {
    const id = `consumed:${name}`;
    out.properties.push({
      id,
      kind: 'consumed',
      statement: `the single-use user token ${name} does not survive a transaction in which a function reads it`,
      sources: [path],
      token: pattern,
      trigger: { kind: 'read' },
    });
    becomes.push(id);
  }
  out.add(
    path,
    becomes.some((id) => id.startsWith('consumed:')) ? 'property' : becomes.length > 0 ? 'invariant' : 'definition',
    becomes,
  );
}

function globalAssumptions(): Assumption[] {
  return [
    {
      id: 'distinct-categories',
      statement:
        'the declared categories are pairwise distinct, already exist, and no analysed transaction creates one (genesis)',
      sources: ['categories'],
    },
    {
      id: 'deployment',
      statement:
        'each declared contract is deployed once, its locking script runs exactly the given code with the declared ' +
        'parameter roles and arguments, and distinct contracts have distinct locking bytecode',
      sources: ['contracts'],
    },
    {
      id: 'base-case',
      statement:
        'where verification starts (genesis, or today), every UTXO satisfies the declared state invariants ' +
        '(placement, closure, unique, companions)',
      sources: ['contracts.*.holds', 'categories.*.closed', 'contracts.*.companion', 'userTokens'],
    },
  ];
}

// ---- the state invariants ----

interface Kind {
  contract: string;
  pattern: TokenPattern;
}

function contractKinds(kinds: SystemKinds, categoryName: string): Kind[] {
  return [...kinds.contracts.values()].flatMap((contract) =>
    contract.holds
      .filter((shape) => shape.category === categoryName && shape.capability !== 'fungible')
      .map((shape) => ({ contract: contract.name, pattern: toPattern(shape) })),
  );
}

function userPatterns(kinds: SystemKinds, categoryName: string): TokenPattern[] {
  return [...kinds.userTokens.values()]
    .filter((user) => user.token.category === categoryName && user.token.capability !== 'fungible')
    .map((user) => toPattern(user.token));
}

/**
 * PLACEMENT of a category: an NFT of the category that is not burned and matches no user shape, and that is an
 * authority NFT or matches a contract's declared shape, sits on a contract declaring a shape it matches.
 */
function placementInvariant(kinds: SystemKinds, categoryName: string, options: GeneratorOptions): Invariant {
  const holders = contractKinds(kinds, categoryName);
  const users = options.ignoreUserShapes === true ? [] : userPatterns(kinds, categoryName);
  const premise = and(
    NFT,
    category(categoryName),
    not(BURNED),
    not(or(...users.map(token))),
    or(AUTHORITY, ...holders.map((kind) => token(kind.pattern))),
  );
  const placed = or(...holders.map((kind) => and(on(kind.contract), token(kind.pattern))));
  const where = holders.length === 0 ? 'no contract' : [...new Set(holders.map((kind) => kind.contract))].join(', ');
  return {
    id: `placement:${categoryName}`,
    kind: 'placement',
    role: 'declared',
    statement:
      `every ${categoryName} authority NFT, and every ${categoryName} NFT of a contract-declared shape, sits on a ` +
      `contract declaring its shape (${where}), is burned, or matches a user token`,
    sources: [`categories.${categoryName}`, ...holderSources(kinds, categoryName)],
    holds: implies(premise, placed),
  };
}

/** CLOSURE of a closed category: every NFT of it that is not burned matches a declared contract or user shape. */
function closureInvariant(kinds: SystemKinds, categoryName: string): Invariant {
  const shapes = [...contractKinds(kinds, categoryName).map((kind) => kind.pattern), ...userPatterns(kinds, categoryName)];
  return {
    id: `closure:${categoryName}`,
    kind: 'closure',
    role: 'declared',
    statement: `every ${categoryName} NFT that is not burned matches a declared shape (the category is closed)`,
    sources: [`categories.${categoryName}.closed`],
    holds: implies(and(NFT, category(categoryName), not(BURNED)), or(...shapes.map(token))),
  };
}

/** COMPANION: a UTXO of the contract holding one of its declared tokens has the companion right after (or before) it. */
function pairedInvariant(kinds: SystemKinds, contractName: string, companion: string, offset: 1 | -1): Invariant {
  const contract = kinds.contracts.get(contractName);
  const tokens = (contract?.holds ?? []).filter((shape) => shape.capability !== 'fungible').map(toPattern);
  const holder = tokens.length === 0 ? on(contractName) : and(on(contractName), or(...tokens.map(token)));
  return {
    id: `paired:${contractName}`,
    kind: 'paired',
    role: 'declared',
    statement: `a ${contractName} UTXO${tokens.length === 0 ? '' : ' holding its token'} is created with a ${companion} UTXO at the ${offset === 1 ? 'next' : 'previous'} output index`,
    sources: [`contracts.${contractName}.companion`],
    holder,
    companion: on(companion),
    offset,
  };
}

/**
 * Conventions that follow from placement and closure of a closed category:
 *  - holder-side shape: an NFT of the category on a holder matches one of that holder's shapes or a user shape;
 *  - identity by length: when the only shapes an immutable NFT of a given commitment length can match are exact
 *    contract commitments, every such NFT sits on one of those holders with its commitment.
 */
function derivedConventions(kinds: SystemKinds, categoryName: string): Invariant[] {
  const holders = contractKinds(kinds, categoryName);
  if (holders.length === 0) return [];
  const users = userPatterns(kinds, categoryName);
  const contracts = [...new Set(holders.map((kind) => kind.contract))];
  const holderShape: Invariant = {
    id: `holder-shape:${categoryName}`,
    kind: 'holder-shape',
    role: 'derived',
    statement: `an NFT of ${categoryName} on ${contracts.join(', ')} matches that contract's shapes or a user shape`,
    sources: [`categories.${categoryName}.closed`],
    holds: and(
      ...contracts.map((contract) =>
        implies(
          and(NFT, category(categoryName), on(contract)),
          or(
            ...holders.filter((kind) => kind.contract === contract).map((kind) => token(kind.pattern)),
            ...users.map(token),
          ),
        ),
      ),
    ),
  };
  return [holderShape, ...identityConventions(categoryName, holders, users)];
}

function identityConventions(categoryName: string, holders: Kind[], users: TokenPattern[]): Invariant[] {
  const exact = holders.filter((kind) => kind.pattern.capability === 'none' && kind.pattern.commitment?.exact !== undefined);
  const lengths = [...new Set(exact.map((kind) => (kind.pattern.commitment?.exact?.length ?? 0) / 2))];
  return lengths.flatMap((length) => {
    const sameLength = exact.filter((kind) => (kind.pattern.commitment?.exact?.length ?? 0) / 2 === length);
    const others = [...holders.filter((kind) => !sameLength.includes(kind)).map((kind) => kind.pattern), ...users];
    if (others.some((pattern) => immutableOfLength(pattern, length))) return [];
    const premise = and(token({ category: categoryName, capability: 'none', commitment: { length } }), not(BURNED));
    const sited = or(...sameLength.map((kind) => and(on(kind.contract), token(kind.pattern))));
    return [
      {
        id: `identity:${categoryName}:${length}`,
        kind: 'identity',
        role: 'derived',
        statement:
          `every immutable ${categoryName} NFT with a ${length}-byte commitment is one of the declared identities ` +
          `(${sameLength.map((kind) => `${kind.contract} ${kind.pattern.commitment?.exact}`).join(', ')})`,
        sources: [`categories.${categoryName}.closed`],
        holds: implies(premise, sited),
      } satisfies Invariant,
    ];
  });
}

// Whether an immutable NFT with a commitment of this length can match the pattern
function immutableOfLength(pattern: TokenPattern, length: number): boolean {
  if (pattern.capability !== 'none') return false;
  const commitment = pattern.commitment;
  if (commitment === undefined) return true;
  if (commitment.length !== undefined) return commitment.length === length;
  if (commitment.minLength !== undefined) return commitment.minLength <= length;
  if (commitment.prefix !== undefined) return commitment.prefix.length / 2 <= length;
  return (commitment.exact?.length ?? 0) / 2 === length;
}

function holderSources(kinds: SystemKinds, categoryName: string): string[] {
  return [...kinds.contracts.values()].flatMap((contract) =>
    contract.holds.flatMap((shape, index) =>
      shape.category === categoryName && shape.capability !== 'fungible'
        ? [`contracts.${contract.name}.holds[${index}]`]
        : [],
    ),
  );
}

export function toPattern(shape: TokenShape): TokenPattern {
  return {
    category: shape.category,
    capability: shape.capability as NftCapability,
    ...(shape.commitment === undefined ? {} : { commitment: { ...shape.commitment } }),
  };
}

export function describePattern(pattern: TokenPattern): string {
  const capability = pattern.capability === 'none' ? 'immutable' : pattern.capability;
  const commitment = pattern.commitment;
  const detail =
    commitment === undefined
      ? ''
      : commitment.exact !== undefined
        ? ` ${commitment.exact || 'empty'}`
        : commitment.prefix !== undefined
          ? ` ${commitment.prefix}..`
          : commitment.minLength !== undefined
            ? ` len >= ${commitment.minLength}`
            : ` len ${commitment.length}`;
  return `${pattern.category} ${capability}${detail}`;
}
