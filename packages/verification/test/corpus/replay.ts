// Replay a counterexample (a model, not a transaction) on the SDK's MockNetworkProvider: deploy the system's contracts,
// rebuild the model's transaction with concrete bytes, send it, and judge the outputs with the corpus rule. Used to
// tell real leaks from false alarms; a replay that is rejected proves nothing either way (the model leaves values,
// arguments and commitment bytes beyond length and first byte open, and the replay picks one guess).

import {
  binToHex,
  cashAddressToLockingBytecode,
  encodeCashAddress,
  hash160,
  hash256,
  hexToBin,
  secp256k1,
  sha256,
} from '@bitauth/libauth';
import { compileFile } from 'cashc';
import { Contract, MockNetworkProvider, SignatureTemplate, TransactionBuilder, randomUtxo } from 'cashscript';
import type { Artifact } from 'cashscript';
import path from 'node:path';
import type { SystemKinds, TokenShape } from '../../src/kinds/kinds.js';
import type { Counterexample, ModelToken } from '../../src/verify/result.js';

export interface ReplayOutcome {
  accepted: boolean;
  error?: string;
  /** What the judge finds wrong on the outputs of an accepted replay. */
  violations: string[];
  /** What is already wrong on the inputs (then the replay is no counterexample to the kinds). */
  invalidInputs: string[];
  attempt?: string;
}

interface Token {
  category: string;
  amount: bigint;
  nft?: { capability: 'none' | 'mutable' | 'minting'; commitment: string };
}

interface Side {
  holder: string;
  token?: Token;
  runs?: string;
}

const encoder = new TextEncoder();
const key = sha256.hash(encoder.encode('verification replay key'));
const publicKey = secp256k1.derivePublicKeyCompressed(key) as Uint8Array;
const payload = hash160(publicKey);
const attacker = {
  template: new SignatureTemplate(key),
  address: encodeCashAddress({ prefix: 'bchtest', type: 'p2pkh', payload, throwErrors: true }).address,
  tokenAddress: encodeCashAddress({ prefix: 'bchtest', type: 'p2pkhWithTokens', payload, throwErrors: true }).address,
};
const attackerLock = lockingBytecode(attacker.address);

export async function replay(kinds: SystemKinds, counterexample: Counterexample): Promise<ReplayOutcome> {
  let last: ReplayOutcome = { accepted: false, error: 'no attempt', violations: [], invalidInputs: [] };
  for (const argument of [0, 1, 9, 1000]) {
    for (const fund of [false, true]) {
      last = await attempt(kinds, counterexample, { argument, fund });
      if (last.accepted) return { ...last, attempt: `arguments ${argument}${fund ? ', extra funding input' : ''}` };
    }
  }
  return last;
}

async function attempt(
  kinds: SystemKinds,
  counterexample: Counterexample,
  options: { argument: number; fund: boolean },
): Promise<ReplayOutcome> {
  const provider = new MockNetworkProvider();
  const categories = categoryIds(kinds);
  const contracts = deploy(kinds, provider, categories);
  const tokens = new TokenMapper(categories);
  const builder = new TransactionBuilder({ provider, allowImplicitFungibleTokenBurn: true });
  const inputs: Side[] = [];
  const outputs: Side[] = [];
  let inputValue = 0n;
  try {
    for (const input of counterexample.inputs) {
      const contract = contracts.get(input.lockedBy);
      const token = tokens.forInput(input.token);
      const satoshis = BigInt(input.satoshis ?? '0') >= 1000n ? BigInt(input.satoshis) : 100_000n;
      inputValue += satoshis;
      const outpoint = {
        txid: binToHex(sha256.hash(encoder.encode(`outpoint ${input.outpoint.tx}`))),
        vout: input.outpoint.index,
      };
      if (contract && input.runs.length > 0) {
        const name = input.runs[0];
        const fn = name.split('.')[1];
        const abi = contract.artifact.abi.find((entry) => entry.name === fn);
        const args = (abi?.inputs ?? []).map((parameter) =>
          argumentValue(parameter.type, input.argumentLengths?.[name]?.[parameter.name], options.argument),
        );
        const utxo = provider.addUtxo(token ? contract.tokenAddress : contract.address, {
          ...randomUtxo({ satoshis, ...(token ? { token } : {}) }),
          ...outpoint,
        });
        builder.addInput(utxo, contract.unlock[fn](...(args as never[])));
        inputs.push({ holder: input.lockedBy, token, runs: name });
      } else {
        const utxo = provider.addUtxo(token ? attacker.tokenAddress : attacker.address, {
          ...randomUtxo({ satoshis, ...(token ? { token } : {}) }),
          ...outpoint,
        });
        builder.addInput(utxo, attacker.template.unlockP2PKH());
        inputs.push({ holder: contract ? input.lockedBy : 'attacker', token });
      }
    }
    let outputValue = 0n;
    for (const output of counterexample.outputs) {
      const contract = contracts.get(output.lockedBy);
      const burn = output.lockedBy === 'burn';
      const lock = burn ? Uint8Array.of(0x6a, 0x4c, 0x00) : contract ? lockingBytecode(contract.tokenAddress) : attackerLock;
      const token = tokens.forOutput(output.token);
      const modelled = BigInt(output.satoshis ?? '0');
      const amount = burn ? 0n : modelled >= 546n ? modelled : 1000n;
      outputValue += amount;
      builder.addOutput({ to: lock, amount, ...(token ? { token } : {}) });
      outputs.push({ holder: burn ? 'burn' : contract ? output.lockedBy : 'attacker', token });
    }
    if (options.fund || outputValue >= inputValue) {
      builder.addInput(
        provider.addUtxo(attacker.address, randomUtxo({ satoshis: 10_000_000n })),
        attacker.template.unlockP2PKH(),
      );
    }
  } catch (error) {
    return { accepted: false, error: `could not build: ${(error as Error).message}`, violations: [], invalidInputs: [] };
  }
  const invalidInputs = inputs.flatMap((side, index) =>
    judgeSide(kinds, categories, contracts, side, `input ${index}`, false),
  );
  try {
    await provider.sendRawTransaction(builder.build());
  } catch (error) {
    return { accepted: false, error: failingStatement(builder) ?? firstLine(error), violations: [], invalidInputs };
  }
  const violations = outputs.flatMap((side, index) =>
    judgeSide(kinds, categories, contracts, side, `output ${index}`, true),
  );
  return { accepted: true, violations, invalidInputs };
}

// ---- deployment ----

function categoryIds(kinds: SystemKinds): Map<string, string> {
  return new Map(
    [...kinds.categories.values()].map((facts) => [
      facts.name,
      facts.id
        ? binToHex(hexToBin(facts.id).reverse())
        : binToHex(sha256.hash(encoder.encode(`replay category ${facts.name}`))),
    ]),
  );
}

function deploy(kinds: SystemKinds, provider: MockNetworkProvider, categories: Map<string, string>): Map<string, Contract> {
  const contracts = new Map<string, Contract>();
  const pending = [...kinds.contracts.values()];
  while (pending.length > 0) {
    const index = pending.findIndex((kind) =>
      Object.values(kind.parameters).every(
        (role) => role.kind === 'category' || role.kind === 'other' || contracts.has(role.contract),
      ),
    );
    if (index < 0) throw new Error('cyclic locking bytecode parameters');
    const [kind] = pending.splice(index, 1);
    const artifact = compileFile(path.resolve(kinds.directory, kind.source as string)) as Artifact;
    const values = artifact.constructorInputs.map((input) => {
      const role = kind.parameters[input.name];
      if (role?.kind === 'category') return hexToBin(categories.get(role.category) as string).reverse();
      if (role?.kind === 'lockingBytecode') return lockingBytecode((contracts.get(role.contract) as Contract).address);
      if (role?.kind === 'scriptHash') return hash256(hexToBin((contracts.get(role.contract) as Contract).bytecode));
      const value = kind.arguments[input.name];
      if (value !== undefined) {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number' || /^-?\d+$/.test(value)) return BigInt(value);
        return hexToBin(value.slice(2));
      }
      return argumentValue(input.type, undefined, 0);
    });
    contracts.set(kind.name, new Contract(artifact, values as never, { provider }));
  }
  return contracts;
}

function argumentValue(type: string, length: number | undefined, variant: number): unknown {
  if (type === 'int') return BigInt(variant);
  if (type === 'bool') return variant % 2 === 1;
  if (type === 'sig') return attacker.template;
  if (type === 'pubkey') return publicKey;
  if (type === 'datasig') return new Uint8Array(64);
  const fixed = /^bytes(\d+)$/.exec(type);
  return new Uint8Array(fixed ? Number(fixed[1]) : Math.max(0, Math.min(length ?? 0, 520)));
}

// ---- tokens: the model's (category, reading, length, first byte) as concrete bytes, equal ones equal ----

class TokenMapper {
  private readonly canonical = new Map<string, string>();
  private readonly inputTokens: Token[] = [];

  constructor(private readonly categories: Map<string, string>) {}

  forInput(token: ModelToken | undefined): Token | undefined {
    const mapped = this.map(token);
    if (mapped) this.inputTokens.push(mapped);
    return mapped;
  }

  // a category the model leaves untallied (foreign, or created in the transaction) stays only as an input carries it
  forOutput(token: ModelToken | undefined): Token | undefined {
    const mapped = this.map(token);
    if (!mapped || this.categories.has(token?.category ?? '')) return mapped;
    if (!mapped.nft) return undefined;
    // a minting input of the category can create any NFT of it
    if (this.inputTokens.some((input) => input.category === mapped.category && input.nft?.capability === 'minting')) {
      return { ...mapped, amount: 0n };
    }
    const carried = this.inputTokens.find(
      (input) =>
        input.category === mapped.category &&
        input.nft?.capability === mapped.nft?.capability &&
        input.nft?.commitment === mapped.nft?.commitment,
    );
    if (!carried) return undefined;
    this.inputTokens.splice(this.inputTokens.indexOf(carried), 1);
    return { ...mapped, amount: 0n };
  }

  private map(token: ModelToken | undefined): Token | undefined {
    if (token === undefined) return undefined;
    const category =
      this.categories.get(token.category) ?? binToHex(sha256.hash(encoder.encode(`replay foreign ${token.category}`)));
    const amount = BigInt(token.fungible);
    if (token.capability === 'fungible-only') return { category, amount: amount > 0n ? amount : 1000n };
    const commitment = token.commitment ?? { length: 0, firstByte: 0, reading: '0' };
    const identity = `${category}:${commitment.reading}:${commitment.length}:${commitment.firstByte}`;
    const bytes =
      this.canonical.get(identity) ?? commitmentBytes(commitment.length, commitment.firstByte, BigInt(commitment.reading));
    this.canonical.set(identity, bytes);
    return { category, amount: amount > 0n ? amount : 0n, nft: { capability: token.capability, commitment: bytes } };
  }
}

// Bytes of the given length with that reading and first byte where both fit, else with that first byte
function commitmentBytes(length: number, firstByte: number, reading: bigint): string {
  if (length === 0) return '';
  const magnitude = reading < 0n ? -reading : reading;
  const bytes = new Uint8Array(length);
  let rest = magnitude;
  for (let i = 0; i < length && rest > 0n; i += 1) {
    bytes[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  const fits = rest === 0n && (bytes[length - 1] & 0x80) === 0;
  if (fits && reading < 0n) bytes[length - 1] |= 0x80;
  if (!fits || bytes[0] !== firstByte) {
    bytes.fill(0);
    bytes[0] = firstByte;
  }
  return binToHex(bytes);
}

// ---- the judge (the corpus rule) ----

function judgeSide(
  kinds: SystemKinds,
  categories: Map<string, string>,
  contracts: Map<string, Contract>,
  side: Side,
  where: string,
  output: boolean,
): string[] {
  const nft = side.token?.nft;
  if (!side.token || !nft) return [];
  const category = [...categories].find(([, id]) => id === side.token?.category)?.[0];
  if (category === undefined) return [];
  const matches = (shape: TokenShape): boolean => {
    if (shape.category !== category || shape.capability !== nft.capability) return false;
    if (!shape.commitment) return true;
    if (shape.commitment.exact !== undefined) return nft.commitment === shape.commitment.exact;
    if (shape.commitment.prefix !== undefined) return nft.commitment.startsWith(shape.commitment.prefix);
    if (shape.commitment.minLength !== undefined) return nft.commitment.length >= shape.commitment.minLength * 2;
    return nft.commitment.length === (shape.commitment.length ?? 0) * 2;
  };
  const holders = [...kinds.contracts.values()].filter((contract) => contract.holds.some(matches));
  const users = [...kinds.userTokens.values()].filter((user) => matches(user.token));
  const burned = side.holder === 'burn';
  const singleUse = [
    ...holders.flatMap((contract) => contract.holds.filter(matches)),
    ...users.map((user) => user.token),
  ].some((shape) => shape.singleUse);
  if (output && !burned && singleUse) return [`${where}: single-use ${category} token survives`];
  if (burned) return [];
  const closed = kinds.categories.get(category)?.closed ?? false;
  if (closed && holders.length === 0 && users.length === 0)
    return [`${where}: ${category} NFT matches no declared kind of the closed category`];
  if (users.length > 0 || (nft.capability === 'none' && holders.length === 0)) return [];
  if (holders.some((contract) => contract.name === side.holder && contracts.has(side.holder))) return [];
  return [`${where}: ${category} ${nft.capability} NFT is not on a declared holder (on ${side.holder})`];
}

function lockingBytecode(address: string): Uint8Array {
  const decoded = cashAddressToLockingBytecode(address);
  if (typeof decoded === 'string') throw new Error(decoded);
  return decoded.bytecode;
}

// The SDK debugger names the failing require of a CashScript contract
function failingStatement(builder: TransactionBuilder): string | undefined {
  try {
    builder.debug();
  } catch (error) {
    return /Failing statement: .*/.exec(String((error as Error)?.message ?? error))?.[0];
  }
  return undefined;
}

function firstLine(error: unknown): string {
  const message = String((error as Error)?.message ?? error);
  return message.match(/Failing statement: .*/)?.[0] ?? message.split('\n').find((line) => line.trim() !== '') ?? message;
}
