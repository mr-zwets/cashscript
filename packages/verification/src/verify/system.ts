// From a kinds file to the contracts the whole-system build runs: artifacts (compiled from source, or loaded), the ids
// of categories and contracts, and the constructor arguments as interpreter values.

import { compileFile } from 'cashc';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GENESIS_BASE } from '../engine/script/capability.js';
import { MAX_SCRIPT, Script } from '../engine/model.js';
import type { Artifact, SystemContract } from '../engine/script/wholeSystem.js';
import { bigNumToBytes, constBytes, seedCategory, seedOpaque, seedScript, type SVal } from '../engine/script/value.js';
import { hexToBytes, type Universe } from '../spec/encode.js';
import { KindsError, type ArgumentValue, type ContractKind, type SystemKinds } from '../kinds/kinds.js';

/** The ids of a system: categories from 1, contracts from `Script.FIRST_CONTRACT`. */
export interface SystemUniverse extends Universe {
  categories: Map<string, number>;
  scripts: Map<string, number>;
  categoryName(id: number): string | undefined;
  contractName(id: number): string | undefined;
}

export function makeUniverse(kinds: SystemKinds): SystemUniverse {
  const categories = new Map([...kinds.categories.keys()].map((name, index) => [name, index + 1]));
  const scripts = new Map([...kinds.contracts.keys()].map((name, index) => [name, Script.FIRST_CONTRACT + index]));
  // genesis categories live from GENESIS_BASE on, so declared ids stay below it
  if (categories.size >= GENESIS_BASE - 1) throw new KindsError(`at most ${GENESIS_BASE - 2} categories are supported`);
  const maxContracts = MAX_SCRIPT - Script.FIRST_CONTRACT + 1;
  if (scripts.size > maxContracts) throw new KindsError(`at most ${maxContracts} contracts are supported`);
  const byId = <T>(map: Map<string, T>, id: T): string | undefined => [...map].find(([, value]) => value === id)?.[0];
  return {
    categories,
    scripts,
    categoryId: (name) => required(categories, name, 'category'),
    scriptId: (name) => required(scripts, name, 'contract'),
    categoryName: (id) => byId(categories, id),
    contractName: (id) => byId(scripts, id),
  };
}

function required(map: Map<string, number>, name: string, what: string): number {
  const id = map.get(name);
  if (id === undefined) throw new KindsError(`unknown ${what} "${name}"`);
  return id;
}

export interface LoadContractsOptions {
  /** Allow importing `.js`/`.mjs`/`.cjs` artifact modules (executes code). Disabled by default; only `.json` artifacts are loaded. */
  allowJsArtifacts?: boolean;
  /** Optional in-memory compiled artifacts keyed by contract name (overrides compiling/loading from disk). */
  artifacts?: Readonly<Record<string, Artifact>>;
}

/** Load (or compile) every contract's artifact and turn its constructor arguments into interpreter values. */
export async function loadContracts(
  kinds: SystemKinds,
  universe: SystemUniverse,
  options: LoadContractsOptions = {},
): Promise<SystemContract[]> {
  const literals = categoryLiterals(kinds, universe);
  const contracts: SystemContract[] = [];
  for (const kind of kinds.contracts.values()) {
    const artifact = await loadArtifact(kinds, kind, options);
    contracts.push({
      name: kind.name,
      scriptId: universe.scriptId(kind.name),
      artifact,
      seeds: seedsFor(kind, artifact, universe),
      ...(literals.size > 0 ? { literals } : {}),
      abiIndices: modelledFunctions(kind, artifact),
    });
  }
  checkDistinctScripts(contracts);
  return contracts;
}

async function loadArtifact(kinds: SystemKinds, kind: ContractKind, options: LoadContractsOptions): Promise<Artifact> {
  const preloaded = options.artifacts?.[kind.name];
  const artifact =
    preloaded !== undefined
      ? preloaded
      : kind.source !== undefined
        ? compileSource(kinds, kind.source)
        : await importArtifact(kinds, kind, options);
  if (artifact.contractName !== kind.name) {
    throw new KindsError(`contracts.${kind.name}: the artifact is contract ${artifact.contractName}`);
  }
  return artifact;
}

function compileSource(kinds: SystemKinds, source: string): Artifact {
  const file = path.resolve(kinds.directory, source);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new KindsError(`no such source file: ${file}`);
  return compileFile(file) as Artifact;
}

// A `.json` artifact file, or (when explicitly opted in) a module whose default export is the artifact
async function importArtifact(kinds: SystemKinds, kind: ContractKind, options: LoadContractsOptions): Promise<Artifact> {
  const specifier = kind.artifact as string;
  const relative = specifier.startsWith('.') || path.isAbsolute(specifier);
  let file: string;
  if (relative) {
    file = path.resolve(kinds.directory, specifier);
  } else {
    try {
      file = createRequire(kinds.file).resolve(specifier);
    } catch (error) {
      throw new KindsError(`contracts.${kind.name}.artifact: could not resolve "${specifier}": ${(error as Error).message}`);
    }
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw new KindsError(`contracts.${kind.name}.artifact: no such file ${file}`);
  }
  let loaded: unknown;
  if (file.endsWith('.json')) {
    try {
      loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new KindsError(`contracts.${kind.name}.artifact: ${file} is not valid JSON: ${(error as Error).message}`);
    }
  } else {
    if (options.allowJsArtifacts !== true) {
      throw new KindsError(
        `contracts.${kind.name}.artifact: ${specifier} is not a .json artifact (pass --allow-js-artifacts / allowJsArtifacts: true to execute JS artifact modules)`,
      );
    }
    try {
      loaded = ((await import(pathToFileURL(file).href)) as { default?: unknown }).default;
    } catch (error) {
      throw new KindsError(`contracts.${kind.name}.artifact: failed to import ${file}: ${(error as Error).message}`);
    }
  }
  if (!isArtifact(loaded)) throw new KindsError(`contracts.${kind.name}.artifact: ${file} is not a CashScript artifact`);
  return loaded;
}

function isArtifact(value: unknown): value is Artifact {
  const candidate = value as Partial<Artifact> | undefined;
  return (
    typeof candidate?.contractName === 'string' &&
    typeof candidate.bytecode === 'string' &&
    Array.isArray(candidate.abi) &&
    Array.isArray(candidate.constructorInputs)
  );
}

function seedsFor(kind: ContractKind, artifact: Artifact, universe: SystemUniverse): SVal[] {
  const inputs = artifact.constructorInputs.map((input) => input.name);
  for (const parameter of [...Object.keys(kind.parameters), ...Object.keys(kind.arguments)]) {
    if (!inputs.includes(parameter)) {
      throw new KindsError(`contracts.${kind.name}: ${artifact.contractName} has no constructor parameter ${parameter}`);
    }
  }
  return artifact.constructorInputs.map((input) => {
    const role = Object.hasOwn(kind.parameters, input.name) ? kind.parameters[input.name] : undefined;
    if (role?.kind === 'category') return seedCategory(universe.categoryId(role.category));
    if (role?.kind === 'lockingBytecode') return seedScript(universe.scriptId(role.contract));
    const value = Object.hasOwn(kind.arguments, input.name) ? kind.arguments[input.name] : undefined;
    if (value === undefined) return seedOpaque;
    return constBytes(argumentBytes(value, input.type, `contracts.${kind.name}.arguments.${input.name}`));
  });
}

function argumentBytes(value: ArgumentValue, type: string, where: string): Uint8Array {
  if (typeof value === 'boolean') {
    if (type !== 'bool') throw new KindsError(`${where}: a boolean for a ${type} parameter`);
    return value ? Uint8Array.of(1) : new Uint8Array();
  }
  if (typeof value === 'number' || /^-?\d+$/.test(value)) {
    if (type !== 'int') throw new KindsError(`${where}: a number for a ${type} parameter`);
    return bigNumToBytes(BigInt(value));
  }
  if (type === 'int' || type === 'bool') throw new KindsError(`${where}: hex bytes for a ${type} parameter`);
  const bytes = hexToBytes(value.slice(2));
  const expected = expectedByteLength(type);
  if (expected !== undefined && bytes.length !== expected) {
    throw new KindsError(`${where}: expected ${expected} byte(s) for ${type}, got ${bytes.length}`);
  }
  return bytes;
}

function expectedByteLength(type: string): number | undefined {
  if (type === 'byte') return 1;
  if (type === 'pubkey') return 33;
  const match = /^bytes(\d+)$/.exec(type);
  return match ? Number(match[1]) : undefined;
}

// The category ids the sources hard-code stand for their category wherever they are pushed
function categoryLiterals(kinds: SystemKinds, universe: SystemUniverse): Map<string, SVal> {
  const literals = new Map<string, SVal>();
  for (const facts of kinds.categories.values()) {
    if (facts.id !== undefined) literals.set(facts.id, seedCategory(universe.categoryId(facts.name)));
  }
  return literals;
}

function modelledFunctions(kind: ContractKind, artifact: Artifact): number[] {
  const names = artifact.abi.map((fn) => fn.name);
  for (const fn of Object.keys(kind.excludeFunctions)) {
    if (!names.includes(fn)) throw new KindsError(`contracts.${kind.name}.excludeFunctions: no function ${fn}`);
  }
  return names.flatMap((name, index) => (Object.hasOwn(kind.excludeFunctions, name) ? [] : [index]));
}

// Two contracts with the same code and the same known arguments would be one locking script under two names, which the
// model (one id per contract) cannot represent
function checkDistinctScripts(contracts: SystemContract[]): void {
  for (let i = 0; i < contracts.length; i += 1) {
    for (let j = i + 1; j < contracts.length; j += 1) {
      const [a, b] = [contracts[i], contracts[j]];
      if (a.artifact.bytecode !== b.artifact.bytecode) continue;
      const known = a.seeds.every((seed) => seed.k !== 'seed' || seed.seed.kind !== 'opaque');
      if (known && JSON.stringify(a.seeds) === JSON.stringify(b.seeds)) {
        throw new KindsError(`contracts ${a.name} and ${b.name} would have the same locking bytecode`);
      }
    }
  }
}
