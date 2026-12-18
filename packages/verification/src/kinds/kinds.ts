// The kinds file: the facts about a contract system that its code cannot state. It declares which contract holds which
// token (category, capability, commitment shape), what each constructor parameter stands for, and facts about the
// categories. It lists no transactions: what a transaction may do is read from the code.
//
// This is the format of the layout check (schemaVersion 1) with five verification extensions, all optional:
// `artifact` (a compiled artifact instead of a source), `arguments` (values of parameters with role `other`),
// `commitmentMinLength` (a minimum commitment length), `companion` (the contract whose UTXO is created at the next
// output index, for outpoint adjacency) and `excludeFunctions` (functions trusted never to run, with a reason).
// SOUNDNESS.md says what each field becomes.

import fs from 'node:fs';
import path from 'node:path';

export const KINDS_SCHEMA_VERSION = 1;

export type Capability = 'none' | 'mutable' | 'minting' | 'fungible';

export interface CommitmentShape {
  exact?: string;
  prefix?: string;
  length?: number;
  // at least this many bytes (verification extension)
  minLength?: number;
  // disjunction of allowed exact byte lengths, e.g. [24, 36] (verification extension)
  lengths?: number[];
}

export interface CompanionSpec {
  contract: string;
  offset: 1 | -1;
  // companion UTXO carries a bare 32-byte tokenCategory (fungible-only or immutable NFT: category != NO_CATEGORY && capability <= IMMUTABLE)
  holdsTokenId?: boolean;
  // allowed exact byte lengths for the companion UTXO commitment
  commitmentLengths?: number[];
}

export interface TokenShape {
  category: string;
  capability: Capability;
  // how the commitment identifies the UTXO; absent: any commitment
  commitment?: CommitmentShape;
  // at most one UTXO of this kind exists
  unique: boolean;
  // the token proves something once and must not survive the transaction that uses it
  singleUse: boolean;
}

export type ArgumentValue = string | number | boolean;

export interface ContractKind {
  name: string;
  // the `.cash` source, relative to the kinds file (or `artifact`)
  source?: string;
  // a compiled artifact: a `.json` file or a module whose default export is the artifact (extension)
  artifact?: string;
  // constructor parameter name -> role
  parameters: Record<string, ParameterRole>;
  // values of parameters with role `other` (extension)
  arguments: Record<string, ArgumentValue>;
  // the tokens a UTXO of this contract holds (one of them); empty: it holds no system token
  holds: TokenShape[];
  // a UTXO of this contract holding one of its tokens is created with this contract's UTXO at the next output index
  // (extension)
  companion?: CompanionSpec;
  // allowed exact commitment byte lengths for UTXOs of this contract (first-class inductive obligation)
  stateLengths?: number[];
  // functions trusted never to run, with the reason (extension)
  excludeFunctions: Record<string, string>;
}

export type ParameterRole =
  | { kind: 'category'; category: string }
  | { kind: 'lockingBytecode'; contract: string }
  | { kind: 'scriptHash'; contract: string }
  | { kind: 'other' };

export interface CategoryFacts {
  name: string;
  // fungible tokens of the category exist; default true, which is the cautious answer
  fungibleSupply: boolean;
  // every NFT of the category is one of the declared kinds or user tokens
  closed: boolean;
  // attacker is assumed to hold all capabilities/NFTs of this category on arbitrary scripts and commitments
  adversarial: boolean;
  // the category id as the sources write it (a literal, in VM byte order), when they hard-code it
  id?: string;
}

export interface UserToken {
  name: string;
  token: TokenShape;
  use: 'role' | 'singleUse';
}

export interface SystemKinds {
  file: string;
  directory: string;
  categories: Map<string, CategoryFacts>;
  contracts: Map<string, ContractKind>;
  userTokens: Map<string, UserToken>;
}

export class KindsError extends Error {}

export function readKindsFile(file: string): SystemKinds {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new KindsError(`No such file: ${file}`);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new KindsError(`${file}: could not read file: ${(error as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new KindsError(`${file}: not valid JSON: ${(error as Error).message}`);
  }
  return parseKinds(json, path.resolve(file));
}

export function parseKinds(json: unknown, file: string): SystemKinds {
  const root = expectObject(json, 'kinds file');
  expectKeys(root, ['schemaVersion', 'categories', 'contracts', 'userTokens', '$comment'], 'kinds file');
  if (root.schemaVersion !== KINDS_SCHEMA_VERSION) {
    throw new KindsError(
      `kinds file: schemaVersion must be ${KINDS_SCHEMA_VERSION}, found ${JSON.stringify(root.schemaVersion)}`,
    );
  }
  const categories = parseCategories(root.categories);
  const contracts = parseContracts(root.contracts, categories);
  const userTokens = parseUserTokens(root.userTokens ?? {}, categories);
  checkReferences(contracts, userTokens);
  checkCategoryIds(categories);
  checkUserAuthority(categories, contracts, userTokens);
  return { file, directory: path.dirname(file), categories, contracts, userTokens };
}

// A user holding a mutable or minting NFT of a category can create NFTs of that category anywhere, so no placement of
// the category's contract tokens can be guaranteed: such a kinds file is rejected (unless the category is declared
// adversarial, where the attacker is already assumed to hold full authority over it)
function checkUserAuthority(
  categories: Map<string, CategoryFacts>,
  contracts: Map<string, ContractKind>,
  userTokens: Map<string, UserToken>,
): void {
  for (const user of userTokens.values()) {
    if (user.token.capability !== 'mutable' && user.token.capability !== 'minting') continue;
    if (categories.get(user.token.category)?.adversarial === true) continue;
    const holder = [...contracts.values()].find((kind) =>
      kind.holds.some((token) => token.category === user.token.category),
    );
    if (holder) {
      throw new KindsError(
        `userTokens.${user.name}: a user ${user.token.capability} NFT of category ${user.token.category}, which ` +
          `${holder.name} holds tokens of: its holder could create any NFT of the category, so nothing about the ` +
          'category can be guaranteed (declare who holds it as a contract, or use another category)',
      );
    }
  }
}

const IDENTIFIER = /^[A-Za-z_][\w]*$/;

function checkIdentifier(name: string, what: string): void {
  if (!IDENTIFIER.test(name)) {
    throw new KindsError(
      `${what} "${name}": expected an identifier (letters, digits and underscores, not starting with a digit)`,
    );
  }
}

function parseCategories(value: unknown): Map<string, CategoryFacts> {
  const result = new Map<string, CategoryFacts>();
  for (const [name, raw] of Object.entries(expectObject(value, 'categories'))) {
    checkIdentifier(name, 'categories');
    const where = `categories.${name}`;
    const entry = expectObject(raw, where);
    expectKeys(entry, ['fungibleSupply', 'closed', 'adversarial', 'untrusted', 'id'], where);
    const id = entry.id === undefined ? undefined : expectHex(entry.id, `${where}.id`);
    if (id !== undefined && id.length !== 64) throw new KindsError(`${where}.id: expected 32 bytes`);
    const closed = optionalBoolean(entry.closed, `${where}.closed`) ?? false;
    const fungibleSupply = optionalBoolean(entry.fungibleSupply, `${where}.fungibleSupply`) ?? true;
    const advFlag = optionalBoolean(entry.adversarial, `${where}.adversarial`);
    const untrustedFlag = optionalBoolean(entry.untrusted, `${where}.untrusted`);
    if (advFlag !== undefined && untrustedFlag !== undefined && advFlag !== untrustedFlag) {
      throw new KindsError(`${where}: adversarial and untrusted disagree`);
    }
    const adversarial = advFlag ?? untrustedFlag ?? false;
    if (closed && adversarial) {
      throw new KindsError(`${where}: a category cannot be both closed and adversarial`);
    }
    if (adversarial && !fungibleSupply) {
      throw new KindsError(`${where}: an adversarial category cannot declare fungibleSupply: false`);
    }
    result.set(name, {
      name,
      id,
      fungibleSupply,
      closed,
      adversarial,
    });
  }
  return result;
}

function parseContracts(value: unknown, categories: Map<string, CategoryFacts>): Map<string, ContractKind> {
  const result = new Map<string, ContractKind>();
  if (Object.keys(expectObject(value, 'contracts')).length === 0) throw new KindsError('contracts: no contract declared');
  for (const [name, raw] of Object.entries(expectObject(value, 'contracts'))) {
    checkIdentifier(name, 'contracts');
    const where = `contracts.${name}`;
    const entry = expectObject(raw, where);
    expectKeys(
      entry,
      [
        'source',
        'artifact',
        'parameters',
        'arguments',
        'holds',
        'companion',
        'companionHoldsTokenId',
        'companionCommitmentLengths',
        'stateLengths',
        'excludeFunctions',
      ],
      where,
    );
    if ((entry.source === undefined) === (entry.artifact === undefined)) {
      throw new KindsError(`${where}: give exactly one of source and artifact`);
    }
    const holdsRaw = entry.holds === undefined ? [] : Array.isArray(entry.holds) ? entry.holds : [entry.holds];
    const companion = parseContractCompanion(entry, where);
    const stateLengths =
      entry.stateLengths === undefined ? undefined : parseLengthList(entry.stateLengths, `${where}.stateLengths`);
    result.set(name, {
      name,
      ...(entry.source === undefined ? {} : { source: expectString(entry.source, `${where}.source`) }),
      ...(entry.artifact === undefined ? {} : { artifact: expectString(entry.artifact, `${where}.artifact`) }),
      parameters: parseParameters(entry.parameters ?? {}, `${where}.parameters`, categories),
      arguments: parseArguments(entry.arguments ?? {}, `${where}.arguments`),
      holds: holdsRaw.map((token, index) => parseToken(token, `${where}.holds[${index}]`, categories)),
      ...(companion === undefined ? {} : { companion }),
      ...(stateLengths === undefined ? {} : { stateLengths }),
      excludeFunctions: parseReasons(entry.excludeFunctions ?? {}, `${where}.excludeFunctions`),
    });
  }
  return result;
}

function parseParameters(
  value: unknown,
  where: string,
  categories: Map<string, CategoryFacts>,
): Record<string, ParameterRole> {
  const result: Record<string, ParameterRole> = Object.create(null);
  for (const [name, raw] of Object.entries(expectObject(value, where))) {
    result[name] = parseRole(expectString(raw, `${where}.${name}`), `${where}.${name}`, categories);
  }
  return result;
}

function parseArguments(value: unknown, where: string): Record<string, ArgumentValue> {
  const result: Record<string, ArgumentValue> = Object.create(null);
  for (const [name, raw] of Object.entries(expectObject(value, where))) {
    if (typeof raw === 'boolean') result[name] = raw;
    else if (typeof raw === 'number' && Number.isSafeInteger(raw)) result[name] = raw;
    else if (typeof raw === 'string' && /^-?\d+$/.test(raw)) result[name] = raw;
    else if (typeof raw === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(raw)) result[name] = raw.toLowerCase();
    else throw new KindsError(`${where}.${name}: expected an integer, a decimal string, 0x-prefixed hex or a boolean`);
  }
  return result;
}

function parseContractCompanion(entry: Record<string, unknown>, where: string): CompanionSpec | undefined {
  const topTokenId = optionalBoolean(entry.companionHoldsTokenId, `${where}.companionHoldsTokenId`);
  const topLengths =
    entry.companionCommitmentLengths === undefined
      ? undefined
      : parseLengthList(entry.companionCommitmentLengths, `${where}.companionCommitmentLengths`);
  if (entry.companion === undefined) {
    if (topTokenId !== undefined || topLengths !== undefined) {
      throw new KindsError(`${where}: companionHoldsTokenId/companionCommitmentLengths require companion to be declared`);
    }
    return undefined;
  }
  const base = parseCompanion(entry.companion, `${where}.companion`);
  if (topTokenId !== undefined && base.holdsTokenId !== undefined && topTokenId !== base.holdsTokenId) {
    throw new KindsError(`${where}: companion.holdsTokenId and companionHoldsTokenId disagree`);
  }
  if (topLengths !== undefined && base.commitmentLengths !== undefined) {
    throw new KindsError(`${where}: specify companion commitment lengths in one place`);
  }
  const holdsTokenId = base.holdsTokenId ?? topTokenId;
  const commitmentLengths = base.commitmentLengths ?? topLengths;
  return {
    contract: base.contract,
    offset: base.offset,
    ...(holdsTokenId === true ? { holdsTokenId: true } : {}),
    ...(commitmentLengths === undefined ? {} : { commitmentLengths }),
  };
}

// `"Contract"` (created at the next output index) or
// `{ "contract": "Contract", "offset"?: 1 | -1, "holdsTokenId"?: boolean, "commitmentLengths"?: number[] }`
function parseCompanion(
  value: unknown,
  where: string,
): { contract: string; offset: 1 | -1; holdsTokenId?: boolean; commitmentLengths?: number[] } {
  if (typeof value === 'string') return { contract: expectString(value, where), offset: 1 };
  const entry = expectObject(value, where);
  expectKeys(
    entry,
    ['contract', 'offset', 'holdsTokenId', 'companionHoldsTokenId', 'commitmentLengths', 'companionCommitmentLengths'],
    where,
  );
  const offset = entry.offset === undefined ? 1 : entry.offset;
  if (offset !== 1 && offset !== -1) throw new KindsError(`${where}.offset: expected 1 or -1`);
  const h1 = optionalBoolean(entry.holdsTokenId, `${where}.holdsTokenId`);
  const h2 = optionalBoolean(entry.companionHoldsTokenId, `${where}.companionHoldsTokenId`);
  if (h1 !== undefined && h2 !== undefined && h1 !== h2) {
    throw new KindsError(`${where}: holdsTokenId and companionHoldsTokenId disagree`);
  }
  const holdsTokenId = h1 ?? h2;
  if (entry.commitmentLengths !== undefined && entry.companionCommitmentLengths !== undefined) {
    throw new KindsError(`${where}: give one of commitmentLengths and companionCommitmentLengths`);
  }
  const rawLengths = entry.commitmentLengths ?? entry.companionCommitmentLengths;
  const commitmentLengths = rawLengths === undefined ? undefined : parseLengthList(rawLengths, `${where}.commitmentLengths`);
  return {
    contract: expectString(entry.contract, `${where}.contract`),
    offset,
    ...(holdsTokenId === undefined ? {} : { holdsTokenId }),
    ...(commitmentLengths === undefined ? {} : { commitmentLengths }),
  };
}

export function parseLengthList(value: unknown, where: string): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new KindsError(`${where}: expected a non-empty array of integers from 0 to 128`);
  }
  const seen = new Set<number>();
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 128) {
      throw new KindsError(`${where}: expected an integer from 0 to 128`);
    }
    seen.add(item);
  }
  return [...seen].sort((a, b) => a - b);
}

function parseReasons(value: unknown, where: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const [name, raw] of Object.entries(expectObject(value, where))) {
    const reason = expectString(raw, `${where}.${name}`);
    if (reason.trim().length < 10) throw new KindsError(`${where}.${name}: give the reason the function is trusted`);
    result[name] = reason;
  }
  return result;
}

function parseRole(text: string, where: string, categories: Map<string, CategoryFacts>): ParameterRole {
  const match = /^(category|lockingBytecode|scriptHash):([A-Za-z_][\w]*)$/.exec(text);
  if (text === 'other') return { kind: 'other' };
  if (!match)
    throw new KindsError(
      `${where}: expected "category:<name>", "lockingBytecode:<Contract>", "scriptHash:<Contract>" or "other"`,
    );
  const [, role, name] = match;
  if (role === 'category') {
    if (!categories.has(name)) throw new KindsError(`${where}: unknown category "${name}"`);
    return { kind: 'category', category: name };
  }
  return { kind: role as 'lockingBytecode' | 'scriptHash', contract: name };
}

function parseToken(value: unknown, where: string, categories: Map<string, CategoryFacts>): TokenShape {
  const entry = expectObject(value, where);
  expectKeys(
    entry,
    [
      'category',
      'capability',
      'commitment',
      'commitmentPrefix',
      'commitmentLength',
      'commitmentMinLength',
      'commitmentLengths',
      'unique',
      'singleUse',
    ],
    where,
  );
  const category = expectString(entry.category, `${where}.category`);
  if (!categories.has(category)) throw new KindsError(`${where}.category: unknown category "${category}"`);
  const capability = expectString(entry.capability, `${where}.capability`);
  if (!['none', 'mutable', 'minting', 'fungible'].includes(capability)) {
    throw new KindsError(`${where}.capability: expected none, mutable, minting or fungible`);
  }
  const unique = optionalBoolean(entry.unique, `${where}.unique`) ?? false;
  const singleUse = optionalBoolean(entry.singleUse, `${where}.singleUse`) ?? false;
  if (categories.get(category)?.adversarial === true && (unique || singleUse)) {
    throw new KindsError(`${where}: cannot declare unique or singleUse on adversarial category "${category}"`);
  }
  return {
    category,
    capability: capability as Capability,
    commitment: parseCommitment(entry, where, capability as Capability),
    unique,
    singleUse,
  };
}

function parseCommitment(
  entry: Record<string, unknown>,
  where: string,
  capability: Capability,
): CommitmentShape | undefined {
  const hasExact = entry.commitment !== undefined;
  const hasPrefix = entry.commitmentPrefix !== undefined;
  const lengthKeys = ['commitmentLength', 'commitmentMinLength', 'commitmentLengths'].filter(
    (key) => entry[key] !== undefined,
  );
  if (!hasExact && !hasPrefix && lengthKeys.length === 0) return undefined;
  if (capability === 'fungible') throw new KindsError(`${where}: a fungible-only token has no commitment`);
  if (hasExact && (hasPrefix || lengthKeys.length > 0)) {
    throw new KindsError(`${where}: exact commitment cannot be combined with commitmentPrefix or length modifiers`);
  }
  if (lengthKeys.length > 1) {
    throw new KindsError(`${where}: give at most one of commitmentLength, commitmentMinLength, commitmentLengths`);
  }
  if (hasExact) return { exact: expectHex(entry.commitment, `${where}.commitment`) };

  const shape: CommitmentShape = {};
  if (hasPrefix) {
    const prefix = expectHex(entry.commitmentPrefix, `${where}.commitmentPrefix`);
    if (prefix === '') throw new KindsError(`${where}.commitmentPrefix: empty prefix; leave the commitment out instead`);
    shape.prefix = prefix;
  }
  if (entry.commitmentLengths !== undefined) {
    shape.lengths = parseLengthList(entry.commitmentLengths, `${where}.commitmentLengths`);
  } else if (entry.commitmentLength !== undefined || entry.commitmentMinLength !== undefined) {
    const key = entry.commitmentLength !== undefined ? 'commitmentLength' : 'commitmentMinLength';
    const length = entry[key];
    if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > 128) {
      throw new KindsError(`${where}.${key}: expected an integer from 0 to 128`);
    }
    if (key === 'commitmentLength') shape.length = length;
    else shape.minLength = length;
  }
  if (shape.prefix !== undefined) {
    const prefixLen = shape.prefix.length / 2;
    if (shape.length !== undefined && shape.length < prefixLen) {
      throw new KindsError(
        `${where}: commitmentLength ${shape.length} is shorter than commitmentPrefix (${prefixLen} bytes)`,
      );
    }
    if (shape.lengths !== undefined && shape.lengths.every((l) => l < prefixLen)) {
      throw new KindsError(`${where}: all commitmentLengths are shorter than commitmentPrefix (${prefixLen} bytes)`);
    }
  }
  return shape;
}

function parseUserTokens(value: unknown, categories: Map<string, CategoryFacts>): Map<string, UserToken> {
  const result = new Map<string, UserToken>();
  for (const [name, raw] of Object.entries(expectObject(value, 'userTokens'))) {
    checkIdentifier(name, 'userTokens');
    const where = `userTokens.${name}`;
    const entry = expectObject(raw, where);
    const use = entry.use ?? 'role';
    if (use !== 'role' && use !== 'singleUse') throw new KindsError(`${where}.use: expected "role" or "singleUse"`);
    if (entry.singleUse !== undefined)
      throw new KindsError(`${where}: a user token says single use with "use", not "singleUse"`);
    const tokenFields = Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'use'));
    const token = parseToken(tokenFields, where, categories);
    if (use === 'singleUse' && categories.get(token.category)?.adversarial === true) {
      throw new KindsError(`${where}: cannot declare singleUse on adversarial category "${token.category}"`);
    }
    result.set(name, { name, token: { ...token, singleUse: use === 'singleUse' }, use });
  }
  return result;
}

function checkCategoryIds(categories: Map<string, CategoryFacts>): void {
  const seen = new Map<string, string>();
  for (const facts of categories.values()) {
    if (facts.id === undefined) continue;
    const other = seen.get(facts.id);
    if (other) throw new KindsError(`categories.${facts.name}.id: the same id as categories.${other}`);
    seen.set(facts.id, facts.name);
  }
}

function checkReferences(contracts: Map<string, ContractKind>, userTokens: Map<string, UserToken>): void {
  for (const contract of contracts.values()) {
    for (const [parameter, role] of Object.entries(contract.parameters)) {
      if ((role.kind === 'lockingBytecode' || role.kind === 'scriptHash') && !contracts.has(role.contract)) {
        throw new KindsError(`contracts.${contract.name}.parameters.${parameter}: unknown contract "${role.contract}"`);
      }
    }
    if (contract.companion !== undefined) {
      if (!contracts.has(contract.companion.contract)) {
        throw new KindsError(`contracts.${contract.name}.companion: unknown contract "${contract.companion.contract}"`);
      }
      if (contract.companion.contract === contract.name) {
        throw new KindsError(`contracts.${contract.name}.companion: a contract cannot be its own companion`);
      }
    }
    for (const parameter of Object.keys(contract.arguments)) {
      const role = Object.hasOwn(contract.parameters, parameter) ? contract.parameters[parameter] : undefined;
      if (role !== undefined && role.kind !== 'other') {
        throw new KindsError(`contracts.${contract.name}.arguments.${parameter}: the parameter has role ${role.kind}`);
      }
    }
    if (userTokens.has(contract.name)) throw new KindsError(`"${contract.name}" is both a contract and a user token`);
  }
}

function expectObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new KindsError(`${where}: expected an object`);
  return value as Record<string, unknown>;
}

function expectKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new KindsError(`${where}: unknown field(s) ${unknown.join(', ')}`);
}

function expectString(value: unknown, where: string): string {
  if (typeof value !== 'string' || value === '') throw new KindsError(`${where}: expected a non-empty string`);
  return value;
}

function expectHex(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new KindsError(`${where}: expected hex`);
  const hex = value.startsWith('0x') ? value.slice(2) : value;
  if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw new KindsError(`${where}: expected hex bytes`);
  if (hex.length > 256) throw new KindsError(`${where}: longer than 128 bytes`);
  return hex.toLowerCase();
}

function optionalBoolean(value: unknown, where: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new KindsError(`${where}: expected true or false`);
  return value;
}
