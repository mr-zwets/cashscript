// From a kinds file to the contracts the whole-system build runs: artifacts (compiled from source, or loaded), the ids
// of categories and contracts, and the constructor arguments as interpreter values.

import { compileFile } from 'cashc';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GENESIS_BASE } from '../engine/script/capability.js';
import { Script } from '../engine/model.js';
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
  if (scripts.size > 60) throw new KindsError('at most 60 contracts are supported');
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

/** Load (or compile) every contract's artifact and turn its constructor arguments into interpreter values. */
export async function loadContracts(kinds: SystemKinds, universe: SystemUniverse): Promise<SystemContract[]> {
  const literals = categoryLiterals(kinds, universe);
  const contracts: SystemContract[] = [];
  for (const kind of kinds.contracts.values()) {
    const artifact = await loadArtifact(kinds, kind);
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

async function loadArtifact(kinds: SystemKinds, kind: ContractKind): Promise<Artifact> {
  const artifact = kind.source !== undefined ? compileSource(kinds, kind.source) : await importArtifact(kinds, kind);
  if (artifact.contractName !== kind.name) {
    throw new KindsError(`contracts.${kind.name}: the artifact is contract ${artifact.contractName}`);
  }
  return artifact;
}

function compileSource(kinds: SystemKinds, source: string): Artifact {
  const file = path.resolve(kinds.directory, source);
  if (!fs.existsSync(file)) throw new KindsError(`no such source file: ${file}`);
  return compileFile(file) as Artifact;
}

// A `.json` file, or a module whose default export is the artifact; a bare specifier resolves from the kinds file
async function importArtifact(kinds: SystemKinds, kind: ContractKind): Promise<Artifact> {
  const specifier = kind.artifact as string;
  const relative = specifier.startsWith('.') || path.isAbsolute(specifier);
  const file = relative ? path.resolve(kinds.directory, specifier) : createRequire(kinds.file).resolve(specifier);
  if (!fs.existsSync(file)) throw new KindsError(`contracts.${kind.name}.artifact: no such file ${file}`);
  const loaded: unknown = file.endsWith('.json')
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : ((await import(pathToFileURL(file).href)) as { default?: unknown }).default;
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
    const role = kind.parameters[input.name];
    if (role?.kind === 'category') return seedCategory(universe.categoryId(role.category));
    if (role?.kind === 'lockingBytecode') return seedScript(universe.scriptId(role.contract));
    const value = kind.arguments[input.name];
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
  return hexToBytes(value.slice(2));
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
  return names.flatMap((name, index) => (name in kind.excludeFunctions ? [] : [index]));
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
