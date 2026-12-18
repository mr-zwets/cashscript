// Parser for `.system.cash` system & transaction-layout manifests (#275 + #528).
// Parses a human- and AI-readable CashScript-style system file directly into:
//   1. `kinds: SystemKinds` — identical data model consumed by `verifyKinds()`
//   2. `layouts: TransactionLayout[]` — declared transaction shapes checked for Feasibility & Conformance.

import fs from 'node:fs';
import path from 'node:path';
import {
  KindsError,
  type ArgumentValue,
  type Capability,
  type CategoryFacts,
  type CommitmentShape,
  type ContractKind,
  type ParameterRole,
  type SystemKinds,
  type TokenShape,
  type UserToken,
} from '../kinds/kinds.js';

export type SlotSpec =
  | { kind: 'any' }
  | { kind: 'burn' }
  | { kind: 'contract'; contract: string; fn?: string }
  | { kind: 'token'; shape: TokenShape }
  | { kind: 'noToken'; categories: string[] };

export interface SlotRule {
  /** Exact 0-based slot index, or start index for a tail range (`from..*`). */
  index: number;
  /** When true, applies to every present slot `j >= index`. */
  tail: boolean;
  /** When true, slot `index` is optional (if present, it must satisfy `spec`). */
  optional: boolean;
  spec: SlotSpec;
}

export interface TransactionLayout {
  name: string;
  /** Contract functions whose execution anchors conformance checking (defaults to every `Contract.fn` input slot). */
  anchors: Array<{ contract: string; fn: string }>;
  inputs: SlotRule[];
  outputs: SlotRule[];
  minInputs?: number;
  maxInputs?: number;
  minOutputs?: number;
  maxOutputs?: number;
}

export interface StructField {
  name: string;
  type: string;
  offset: number;
  len: number;
}

export interface StructDecl {
  name: string;
  fields: StructField[];
  totalLength: number;
}

export type EconExpr =
  | { kind: 'int'; value: bigint }
  | { kind: 'var'; name: string }
  | {
      kind: 'slotField';
      side: 'in' | 'out';
      index: number;
      field: 'value' | 'tokenAmount' | 'commitmentLength' | 'commitment';
    }
  | { kind: 'slotStructField'; side: 'in' | 'out'; index: number; struct: string; field: string }
  | { kind: 'txCount'; of: 'in' | 'out' }
  | { kind: 'unary'; op: '-'; operand: EconExpr }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: EconExpr; right: EconExpr }
  | { kind: 'call'; fn: 'min' | 'max'; args: [EconExpr, EconExpr] };

export type ScriptTarget =
  | { kind: 'burn' }
  | { kind: 'attacker' }
  | { kind: 'contract'; contract: string }
  | { kind: 'slot'; side: 'in' | 'out'; index: number };

export type EconBool =
  | { kind: 'bool'; value: boolean }
  | { kind: 'slotPresent'; side: 'in' | 'out'; index: number }
  | { kind: 'scriptCmp'; op: '==' | '!='; side: 'in' | 'out'; index: number; target: ScriptTarget }
  | { kind: 'cmp'; op: '==' | '!=' | '<' | '<=' | '>' | '>='; left: EconExpr; right: EconExpr }
  | { kind: 'not'; operand: EconBool }
  | { kind: 'logic'; op: '&&' | '||' | '==>'; left: EconBool; right: EconBool };

export interface EconomicInvariant {
  name: string;
  contract: string;
  fn: string;
  requires: EconBool[];
  assertions: EconBool[];
}

export interface ParsedSystemCash {
  name: string;
  file: string;
  kinds: SystemKinds;
  layouts: TransactionLayout[];
  structs: Map<string, StructDecl>;
  invariants: EconomicInvariant[];
}

type TokenKind = 'ident' | 'string' | 'hex' | 'number' | 'punct' | 'eof';
interface Token {
  kind: TokenKind;
  value: string;
  line: number;
}

function tokenize(input: string, file: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const startLine = line;
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n') line += 1;
        i += 1;
      }
      if (i >= input.length) {
        throw new KindsError(`${file}:${startLine}: unterminated block comment`);
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let val = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < input.length) {
          val += input[i + 1];
          i += 2;
        } else {
          val += input[i];
          i += 1;
        }
      }
      if (input[i] !== quote) throw new KindsError(`${file}:${line}: unterminated string literal`);
      i += 1;
      tokens.push({ kind: 'string', value: val, line });
      continue;
    }
    if (ch === '0' && (input[i + 1] === 'x' || input[i + 1] === 'X')) {
      let j = i + 2;
      while (j < input.length && /[0-9a-fA-F]/.test(input[j])) j += 1;
      if ((j - (i + 2)) % 2 !== 0) {
        throw new KindsError(`${file}:${line}: odd-length hex literal "${input.slice(i, j)}"`);
      }
      tokens.push({ kind: 'hex', value: input.slice(i, j).toLowerCase(), line });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < input.length && /[0-9_]/.test(input[j])) j += 1;
      tokens.push({ kind: 'number', value: input.slice(i, j).replace(/_/g, ''), line });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < input.length && /[A-Za-z0-9_]/.test(input[j])) j += 1;
      tokens.push({ kind: 'ident', value: input.slice(i, j), line });
      i = j;
      continue;
    }
    const three = input.slice(i, i + 3);
    if (three === '==>') {
      tokens.push({ kind: 'punct', value: three, line });
      i += 3;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '..' || two === '==' || two === '!=' || two === '>=' || two === '<=' || two === '&&' || two === '||') {
      tokens.push({ kind: 'punct', value: two, line });
      i += 2;
      continue;
    }
    if ('{}[]():;,.*?+-/<>!'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, line });
      i += 1;
      continue;
    }
    throw new KindsError(`${file}:${line}: unexpected character "${ch}"`);
  }
  tokens.push({ kind: 'eof', value: '', line });
  return tokens;
}

class Parser {
  private pos = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly file: string,
  ) {}

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  next(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return tok;
  }

  expect(value: string): Token {
    const tok = this.next();
    if (tok.value !== value) {
      throw new KindsError(`${this.file}:${tok.line}: expected "${value}", found "${tok.value}"`);
    }
    return tok;
  }

  expectKind(kind: TokenKind, label: string): Token {
    const tok = this.next();
    if (tok.kind !== kind) {
      throw new KindsError(`${this.file}:${tok.line}: expected ${label}, found "${tok.value}"`);
    }
    return tok;
  }

  match(value: string): boolean {
    if (this.peek().value === value) {
      this.next();
      return true;
    }
    return false;
  }

  save(): number {
    return this.pos;
  }

  restore(pos: number): void {
    this.pos = pos;
  }
}

export function readSystemCashFile(filePath: string): ParsedSystemCash {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new KindsError(`No such file: ${resolved}`);
  }
  return parseSystemCash(fs.readFileSync(resolved, 'utf8'), resolved);
}

export function parseSystemCash(source: string, file: string): ParsedSystemCash {
  const p = new Parser(tokenize(source, file), file);
  p.expect('system');
  const systemName = p.expectKind('ident', 'system name').value;
  p.expect('{');

  const categories = new Map<string, CategoryFacts>();
  const contracts = new Map<string, ContractKind>();
  const userTokens = new Map<string, UserToken>();
  const layouts: TransactionLayout[] = [];
  const structs = new Map<string, StructDecl>();
  const invariants: EconomicInvariant[] = [];

  while (!p.match('}')) {
    const kw = p.peek();
    if (kw.kind === 'eof') throw new KindsError(`${file}:${kw.line}: unexpected end of file inside system block`);
    if (kw.value === 'token') {
      parseTokenDecl(p, file, categories);
    } else if (kw.value === 'user') {
      parseUserDecl(p, file, categories, userTokens);
    } else if (kw.value === 'contract') {
      parseContractDecl(p, file, categories, contracts);
    } else if (kw.value === 'transaction') {
      layouts.push(parseTransactionDecl(p, file, categories));
    } else if (kw.value === 'struct') {
      parseStructDecl(p, file, structs);
    } else if (kw.value === 'invariant') {
      invariants.push(parseInvariantDecl(p, file));
    } else {
      throw new KindsError(`${file}:${kw.line}: unexpected declaration "${kw.value}"`);
    }
  }
  if (p.peek().kind !== 'eof') {
    const extra = p.peek();
    throw new KindsError(`${file}:${extra.line}: unexpected trailing token "${extra.value}" after system block`);
  }

  // Validate cross-references
  for (const contract of contracts.values()) {
    for (const [param, role] of Object.entries(contract.parameters)) {
      if ((role.kind === 'lockingBytecode' || role.kind === 'scriptHash') && !contracts.has(role.contract)) {
        throw new KindsError(`${file}: contract ${contract.name}.${param} references unknown contract "${role.contract}"`);
      }
    }
    if (contract.companion && !contracts.has(contract.companion.contract)) {
      throw new KindsError(`${file}: contract ${contract.name} companion "${contract.companion.contract}" is not declared`);
    }
  }
  for (const layout of layouts) {
    for (const anchor of layout.anchors) {
      if (!contracts.has(anchor.contract)) {
        throw new KindsError(`${file}: transaction ${layout.name} anchor references unknown contract "${anchor.contract}"`);
      }
    }
    for (const slot of [...layout.inputs, ...layout.outputs]) {
      if (slot.spec.kind === 'contract' && !contracts.has(slot.spec.contract)) {
        throw new KindsError(`${file}: transaction ${layout.name} references unknown contract "${slot.spec.contract}"`);
      }
    }
  }
  for (const inv of invariants) {
    if (!contracts.has(inv.contract)) {
      throw new KindsError(`${file}: invariant ${inv.name} references unknown contract "${inv.contract}"`);
    }
    for (const expr of [...inv.requires, ...inv.assertions]) {
      validateEconBool(expr, file, inv.name, structs, contracts);
    }
  }

  const kinds: SystemKinds = {
    file: path.resolve(file),
    directory: path.dirname(path.resolve(file)),
    categories,
    contracts,
    userTokens,
  };
  return { name: systemName, file: path.resolve(file), kinds, layouts, structs, invariants };
}

function parseTokenDecl(p: Parser, file: string, categories: Map<string, CategoryFacts>): void {
  p.expect('token');
  const name = p.expectKind('ident', 'token category name').value;
  let closed = false;
  let fungibleSupply = true;
  let id: string | undefined;

  if (p.match('{')) {
    while (!p.match('}')) {
      const key = p.expectKind('ident', 'token property').value;
      p.expect(':');
      if (key === 'closed') {
        closed = parseBool(p, file);
      } else if (key === 'fungibleSupply') {
        fungibleSupply = parseBool(p, file);
      } else if (key === 'id') {
        const hex = p.expectKind('hex', '32-byte hex category id').value.slice(2);
        if (hex.length !== 64) throw new KindsError(`${file}: token ${name}.id must be 32 bytes`);
        id = hex;
      } else {
        throw new KindsError(`${file}: unknown token property "${key}"`);
      }
      p.match(';');
    }
  } else {
    p.expect(';');
  }
  categories.set(name, { name, closed, fungibleSupply, ...(id ? { id } : {}) });
}

function parseUserDecl(
  p: Parser,
  file: string,
  categories: Map<string, CategoryFacts>,
  userTokens: Map<string, UserToken>,
): void {
  p.expect('user');
  const name = p.expectKind('ident', 'user token name').value;
  p.expect(':');
  const shape = parseTokenShape(p, file, categories);
  p.expect(';');
  userTokens.set(name, { name, token: shape, use: shape.singleUse ? 'singleUse' : 'role' });
}

function parseContractDecl(
  p: Parser,
  file: string,
  categories: Map<string, CategoryFacts>,
  contracts: Map<string, ContractKind>,
): void {
  p.expect('contract');
  const name = p.expectKind('ident', 'contract name').value;
  p.expect('from');
  const refPath = p.expectKind('string', 'source or artifact path').value;
  const isSource = refPath.endsWith('.cash');

  const parameters: Record<string, ParameterRole> = Object.create(null);
  const args: Record<string, ArgumentValue> = Object.create(null);
  const holds: TokenShape[] = [];
  const excludeFunctions: Record<string, string> = Object.create(null);
  let companion: { contract: string; offset: 1 | -1 } | undefined;

  if (p.match('{')) {
    while (!p.match('}')) {
      const key = p.expectKind('ident', 'contract property').value;
      if (key === 'holds') {
        p.expect(':');
        holds.push(parseTokenShape(p, file, categories));
        p.expect(';');
      } else if (key === 'companion') {
        p.expect(':');
        const target = p.expectKind('ident', 'companion contract name').value;
        let offset: 1 | -1 = 1;
        if (p.match('(')) {
          const neg = p.match('-');
          const raw = Number(p.expectKind('number', 'offset').value);
          const n = neg ? -raw : raw;
          if (n !== 1 && n !== -1) throw new KindsError(`${file}: companion offset must be 1 or -1`);
          offset = n;
          p.expect(')');
        }
        companion = { contract: target, offset };
        p.expect(';');
      } else if (key === 'wire') {
        p.expect('{');
        while (!p.match('}')) {
          const param = p.expectKind('ident', 'parameter name').value;
          p.expect(':');
          const roleOrLit = p.peek();
          if (roleOrLit.kind === 'ident' && ['category', 'lockingBytecode', 'scriptHash'].includes(roleOrLit.value)) {
            const roleKind = p.next().value as 'category' | 'lockingBytecode' | 'scriptHash';
            p.expect('(');
            const target = p.expectKind('ident', `${roleKind} target`).value;
            p.expect(')');
            if (roleKind === 'category') {
              if (!categories.has(target)) throw new KindsError(`${file}: unknown category "${target}"`);
              parameters[param] = { kind: 'category', category: target };
            } else {
              parameters[param] = { kind: roleKind, contract: target };
            }
          } else if (roleOrLit.value === 'other') {
            p.next();
            parameters[param] = { kind: 'other' };
          } else if (roleOrLit.kind === 'hex') {
            args[param] = p.next().value;
          } else if (roleOrLit.value === '-' && p.peek(1).kind === 'number') {
            p.next();
            args[param] = parseWireInt(p.next().value, true);
          } else if (roleOrLit.kind === 'number') {
            args[param] = parseWireInt(p.next().value, false);
          } else if (roleOrLit.value === 'true' || roleOrLit.value === 'false') {
            args[param] = p.next().value === 'true';
          } else {
            throw new KindsError(`${file}:${roleOrLit.line}: invalid wire value "${roleOrLit.value}"`);
          }
          p.expect(';');
        }
      } else if (key === 'exclude') {
        const fnName = p.expectKind('ident', 'excluded function name').value;
        p.expect(':');
        const reason = p.expectKind('string', 'exclusion reason').value;
        excludeFunctions[fnName] = reason;
        p.expect(';');
      } else {
        throw new KindsError(`${file}: unknown contract property "${key}"`);
      }
    }
  } else {
    p.expect(';');
  }

  contracts.set(name, {
    name,
    ...(isSource ? { source: refPath } : { artifact: refPath }),
    parameters,
    arguments: args,
    holds,
    ...(companion ? { companion } : {}),
    excludeFunctions,
  });
}

function parseTokenShape(p: Parser, file: string, categories: Map<string, CategoryFacts>): TokenShape {
  const category = p.expectKind('ident', 'token category').value;
  if (!categories.has(category)) throw new KindsError(`${file}: unknown token category "${category}"`);
  const capTok = p.expectKind('ident', 'token capability').value;
  if (!['none', 'mutable', 'minting', 'fungible'].includes(capTok)) {
    throw new KindsError(`${file}: expected capability none|mutable|minting|fungible, found "${capTok}"`);
  }
  const capability = capTok as Capability;
  let commitment: CommitmentShape | undefined;
  let unique = false;
  let singleUse = false;

  while (
    p.peek().kind !== 'eof' &&
    p.peek().value !== ';' &&
    p.peek().value !== ',' &&
    p.peek().value !== ']' &&
    p.peek().value !== ')'
  ) {
    const mod = p.next().value;
    if (mod === 'unique') {
      unique = true;
    } else if (mod === 'singleUse') {
      singleUse = true;
    } else if (mod === 'prefix') {
      const hex = p.expectKind('hex', 'commitment prefix hex').value.slice(2);
      commitment = { ...(commitment ?? {}), prefix: hex };
    } else if (mod === 'commitment') {
      if (p.match('==')) {
        const hex = p.expectKind('hex', 'exact commitment hex').value.slice(2);
        commitment = { ...(commitment ?? {}), exact: hex };
      } else if (p.match('.')) {
        p.expect('length');
        if (p.match('==')) {
          commitment = { ...(commitment ?? {}), length: Number(p.expectKind('number', 'length').value) };
        } else if (p.match('>=')) {
          commitment = { ...(commitment ?? {}), minLength: Number(p.expectKind('number', 'minLength').value) };
        } else {
          throw new KindsError(`${file}: expected == or >= after commitment.length`);
        }
      } else {
        throw new KindsError(`${file}: expected == or .length after commitment`);
      }
    } else {
      throw new KindsError(`${file}: unexpected token modifier "${mod}"`);
    }
  }

  return { category, capability, ...(commitment ? { commitment } : {}), unique, singleUse };
}

function parseTransactionDecl(p: Parser, file: string, categories: Map<string, CategoryFacts>): TransactionLayout {
  p.expect('transaction');
  const name = p.expectKind('ident', 'transaction name').value;
  p.expect('{');

  const anchors: Array<{ contract: string; fn: string }> = [];
  let inputs: SlotRule[] = [];
  let outputs: SlotRule[] = [];
  let minInputs: number | undefined;
  let maxInputs: number | undefined;
  let minOutputs: number | undefined;
  let maxOutputs: number | undefined;

  while (!p.match('}')) {
    const field = p.expectKind('ident', 'transaction field').value;
    p.expect(':');
    if (field === 'anchor') {
      const contract = p.expectKind('ident', 'contract name').value;
      p.expect('.');
      const fn = p.expectKind('ident', 'function name').value;
      anchors.push({ contract, fn });
      while (p.match(',')) {
        const c2 = p.expectKind('ident', 'contract name').value;
        p.expect('.');
        const f2 = p.expectKind('ident', 'function name').value;
        anchors.push({ contract: c2, fn: f2 });
      }
      p.expect(';');
    } else if (field === 'inputs') {
      inputs = parseSlotList(p, file, categories);
      p.expect(';');
    } else if (field === 'outputs') {
      outputs = parseSlotList(p, file, categories);
      p.expect(';');
    } else if (field === 'minInputs') {
      minInputs = Number(p.expectKind('number', 'minInputs').value);
      p.expect(';');
    } else if (field === 'maxInputs') {
      maxInputs = Number(p.expectKind('number', 'maxInputs').value);
      p.expect(';');
    } else if (field === 'minOutputs') {
      minOutputs = Number(p.expectKind('number', 'minOutputs').value);
      p.expect(';');
    } else if (field === 'maxOutputs') {
      maxOutputs = Number(p.expectKind('number', 'maxOutputs').value);
      p.expect(';');
    } else {
      throw new KindsError(`${file}: unknown transaction property "${field}"`);
    }
  }

  // Default anchor: every input slot specifying `Contract.fn`
  if (anchors.length === 0) {
    for (const slot of inputs) {
      if (!slot.optional && !slot.tail && slot.spec.kind === 'contract' && slot.spec.fn) {
        anchors.push({ contract: slot.spec.contract, fn: slot.spec.fn });
      }
    }
  }

  return { name, anchors, inputs, outputs, minInputs, maxInputs, minOutputs, maxOutputs };
}

function parseSlotList(p: Parser, file: string, categories: Map<string, CategoryFacts>): SlotRule[] {
  p.expect('[');
  const rules: SlotRule[] = [];
  while (!p.match(']')) {
    const index = Number(p.expectKind('number', 'slot index').value);
    let tail = false;
    let optional = false;
    if (p.match('..')) {
      p.expect('*');
      tail = true;
    } else if (p.match('?')) {
      optional = true;
    }
    p.expect(':');
    const spec = parseSlotSpec(p, file, categories);
    rules.push({ index, tail, optional, spec });
    p.match(',');
  }
  return rules;
}

function parseSlotSpec(p: Parser, file: string, categories: Map<string, CategoryFacts>): SlotSpec {
  const tok = p.peek();
  if (tok.value === 'any') {
    p.next();
    return { kind: 'any' };
  }
  if (tok.value === 'burn' || tok.value === 'OP_RETURN') {
    p.next();
    return { kind: 'burn' };
  }
  if (tok.value === 'noToken') {
    p.next();
    p.expect('(');
    const cats: string[] = [];
    while (!p.match(')')) {
      const cat = p.expectKind('ident', 'category name').value;
      if (!categories.has(cat)) throw new KindsError(`${file}: unknown category "${cat}" in noToken(...)`);
      cats.push(cat);
      p.match(',');
    }
    return { kind: 'noToken', categories: cats };
  }
  if (tok.value === 'token') {
    p.next();
    p.expect('(');
    const shape = parseTokenShape(p, file, categories);
    p.expect(')');
    return { kind: 'token', shape };
  }
  const contract = p.expectKind('ident', 'contract name').value;
  let fn: string | undefined;
  if (p.match('.')) {
    fn = p.expectKind('ident', 'function name').value;
  }
  return { kind: 'contract', contract, ...(fn ? { fn } : {}) };
}

function parseWireInt(raw: string, negative: boolean): number | string {
  const value = negative ? -BigInt(raw) : BigInt(raw);
  if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  return value.toString();
}

function parseBool(p: Parser, file: string): boolean {
  const tok = p.next();
  if (tok.value === 'true') return true;
  if (tok.value === 'false') return false;
  throw new KindsError(`${file}:${tok.line}: expected true or false, found "${tok.value}"`);
}

function structFieldWidth(type: string, file: string, line: number): number {
  if (type === 'byte' || type === 'bytes1' || type === 'int8') return 1;
  if (type === 'int16') return 2;
  if (type === 'int32') return 4;
  if (type === 'int48') return 6;
  if (type === 'int64') return 8;
  const m = /^bytes(\d+)$/.exec(type);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 128) return n;
  }
  throw new KindsError(`${file}:${line}: unsupported struct field type "${type}" (expected byte or bytes1..bytes128)`);
}

function parseStructDecl(p: Parser, file: string, structs: Map<string, StructDecl>): void {
  p.expect('struct');
  const name = p.expectKind('ident', 'struct name').value;
  if (structs.has(name)) throw new KindsError(`${file}: duplicate struct declaration "${name}"`);
  p.expect('{');
  const fields: StructField[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (!p.match('}')) {
    const typeTok = p.expectKind('ident', 'struct field type');
    const len = structFieldWidth(typeTok.value, file, typeTok.line);
    const fieldName = p.expectKind('ident', 'struct field name').value;
    if (seen.has(fieldName))
      throw new KindsError(`${file}:${typeTok.line}: duplicate field "${fieldName}" in struct ${name}`);
    seen.add(fieldName);
    p.expect(';');
    fields.push({ name: fieldName, type: typeTok.value, offset, len });
    offset += len;
    if (offset > 128) throw new KindsError(`${file}:${typeTok.line}: struct ${name} exceeds 128-byte commitment limit`);
  }
  structs.set(name, { name, fields, totalLength: offset });
}

function parseInvariantDecl(p: Parser, file: string): EconomicInvariant {
  p.expect('invariant');
  const name = p.expectKind('ident', 'invariant name').value;
  p.expect('on');
  const contract = p.expectKind('ident', 'contract name').value;
  p.expect('.');
  const fn = p.expectKind('ident', 'function name').value;
  p.expect('{');
  const requires: EconBool[] = [];
  const assertions: EconBool[] = [];
  while (!p.match('}')) {
    const kw = p.expectKind('ident', 'require or assert');
    if (kw.value !== 'require' && kw.value !== 'assert') {
      throw new KindsError(`${file}:${kw.line}: expected "require" or "assert" inside invariant, found "${kw.value}"`);
    }
    p.expect('(');
    const expr = parseEconBool(p, file);
    p.expect(')');
    p.expect(';');
    if (kw.value === 'require') requires.push(expr);
    else assertions.push(expr);
  }
  if (assertions.length === 0) {
    throw new KindsError(`${file}: invariant ${name} must contain at least one assert(...)`);
  }
  return { name, contract, fn, requires, assertions };
}

function parseEconBool(p: Parser, file: string): EconBool {
  return parseImplies(p, file);
}

function parseImplies(p: Parser, file: string): EconBool {
  const left = parseOr(p, file);
  if (p.match('==>')) {
    const right = parseImplies(p, file);
    return { kind: 'logic', op: '==>', left, right };
  }
  return left;
}

function parseOr(p: Parser, file: string): EconBool {
  let left = parseAnd(p, file);
  while (p.match('||')) {
    left = { kind: 'logic', op: '||', left, right: parseAnd(p, file) };
  }
  return left;
}

function parseAnd(p: Parser, file: string): EconBool {
  let left = parseNot(p, file);
  while (p.match('&&')) {
    left = { kind: 'logic', op: '&&', left, right: parseNot(p, file) };
  }
  return left;
}

function parseNot(p: Parser, file: string): EconBool {
  if (p.match('!')) {
    return { kind: 'not', operand: parseNot(p, file) };
  }
  return parseAtomBool(p, file);
}

function parseAtomBool(p: Parser, file: string): EconBool {
  const tok = p.peek();
  if (tok.value === 'true') {
    p.next();
    return { kind: 'bool', value: true };
  }
  if (tok.value === 'false') {
    p.next();
    return { kind: 'bool', value: false };
  }
  // Check slot boolean / script comparisons first (`in[i].present`, `out[i].script == BURN`)
  if ((tok.value === 'in' || tok.value === 'out') && p.peek(1).value === '[') {
    const saved = p.save();
    const side = p.next().value as 'in' | 'out';
    p.expect('[');
    const index = Number(p.expectKind('number', 'slot index').value);
    p.expect(']');
    p.expect('.');
    const prop = p.expectKind('ident', 'slot property').value;
    if (prop === 'present') return { kind: 'slotPresent', side, index };
    if (prop === 'script') {
      const opTok = p.next();
      if (opTok.value !== '==' && opTok.value !== '!=') {
        throw new KindsError(`${file}:${opTok.line}: expected == or != after .script, found "${opTok.value}"`);
      }
      const target = parseScriptTarget(p);
      return { kind: 'scriptCmp', op: opTok.value, side, index, target };
    }
    p.restore(saved);
  }
  // Try numeric comparison first (handles `(a + b) <= c`), falling back to parenthesized boolean `(p || q)`
  if (tok.value === '(') {
    const saved = p.save();
    try {
      return parseComparison(p, file);
    } catch {
      p.restore(saved);
      p.expect('(');
      const inner = parseEconBool(p, file);
      p.expect(')');
      return inner;
    }
  }
  return parseComparison(p, file);
}

function parseScriptTarget(p: Parser): ScriptTarget {
  const tok = p.peek();
  if (tok.value === 'BURN' || tok.value === 'burn' || tok.value === 'OP_RETURN') {
    p.next();
    return { kind: 'burn' };
  }
  if (tok.value === 'ATTACKER' || tok.value === 'attacker') {
    p.next();
    return { kind: 'attacker' };
  }
  if ((tok.value === 'in' || tok.value === 'out') && p.peek(1).value === '[') {
    const side = p.next().value as 'in' | 'out';
    p.expect('[');
    const index = Number(p.expectKind('number', 'slot index').value);
    p.expect(']');
    p.expect('.');
    p.expect('script');
    return { kind: 'slot', side, index };
  }
  const contract = p.expectKind('ident', 'contract name').value;
  return { kind: 'contract', contract };
}

function parseComparison(p: Parser, file: string): EconBool {
  const left = parseAddExpr(p, file);
  const opTok = p.next();
  if (!['==', '!=', '<', '<=', '>', '>='].includes(opTok.value)) {
    throw new KindsError(`${file}:${opTok.line}: expected comparison operator, found "${opTok.value}"`);
  }
  const right = parseAddExpr(p, file);
  return { kind: 'cmp', op: opTok.value as '==' | '!=' | '<' | '<=' | '>' | '>=', left, right };
}

function parseAddExpr(p: Parser, file: string): EconExpr {
  let left = parseMulExpr(p, file);
  while (p.peek().value === '+' || p.peek().value === '-') {
    const op = p.next().value as '+' | '-';
    left = { kind: 'binary', op, left, right: parseMulExpr(p, file) };
  }
  return left;
}

function parseMulExpr(p: Parser, file: string): EconExpr {
  let left = parseUnaryExpr(p, file);
  while (p.peek().value === '*' || p.peek().value === '/') {
    const op = p.next().value as '*' | '/';
    left = { kind: 'binary', op, left, right: parseUnaryExpr(p, file) };
  }
  return left;
}

function parseUnaryExpr(p: Parser, file: string): EconExpr {
  if (p.match('-')) {
    return { kind: 'unary', op: '-', operand: parseUnaryExpr(p, file) };
  }
  return parsePrimaryExpr(p, file);
}

function parsePrimaryExpr(p: Parser, file: string): EconExpr {
  const tok = p.peek();
  if (tok.kind === 'number') {
    p.next();
    return { kind: 'int', value: BigInt(tok.value) };
  }
  if (tok.value === '(') {
    p.next();
    const inner = parseAddExpr(p, file);
    p.expect(')');
    return inner;
  }
  if ((tok.value === 'min' || tok.value === 'max') && p.peek(1).value === '(') {
    const fn = p.next().value as 'min' | 'max';
    p.expect('(');
    const a = parseAddExpr(p, file);
    p.expect(',');
    const b = parseAddExpr(p, file);
    p.expect(')');
    return { kind: 'call', fn, args: [a, b] };
  }
  if (tok.value === 'tx' && p.peek(1).value === '.') {
    p.next();
    p.expect('.');
    const side = p.expectKind('ident', 'inputs or outputs').value;
    if (side !== 'inputs' && side !== 'outputs') {
      throw new KindsError(`${file}:${tok.line}: expected tx.inputs.length or tx.outputs.length`);
    }
    p.expect('.');
    p.expect('length');
    return { kind: 'txCount', of: side === 'inputs' ? 'in' : 'out' };
  }
  if ((tok.value === 'in' || tok.value === 'out') && p.peek(1).value === '[') {
    const side = p.next().value as 'in' | 'out';
    p.expect('[');
    const index = Number(p.expectKind('number', 'slot index').value);
    p.expect(']');
    p.expect('.');
    const prop = p.expectKind('ident', 'slot field or struct name');
    if (p.match('.')) {
      const field = p.expectKind('ident', 'struct field name').value;
      return { kind: 'slotStructField', side, index, struct: prop.value, field };
    }
    if (prop.value === 'value' || prop.value === 'commitmentLength' || prop.value === 'commitment') {
      return { kind: 'slotField', side, index, field: prop.value };
    }
    if (prop.value === 'tokenAmount' || prop.value === 'fts') {
      return { kind: 'slotField', side, index, field: 'tokenAmount' };
    }
    throw new KindsError(
      `${file}:${prop.line}: unknown slot numeric field "${prop.value}" (expected value, tokenAmount, fts, commitmentLength, commitment, or Struct.field)`,
    );
  }
  if (tok.kind === 'ident') {
    p.next();
    return { kind: 'var', name: tok.value };
  }
  throw new KindsError(`${file}:${tok.line}: unexpected token "${tok.value}" in invariant expression`);
}

function validateEconBool(
  expr: EconBool,
  file: string,
  invName: string,
  structs: Map<string, StructDecl>,
  contracts: Map<string, ContractKind>,
): void {
  switch (expr.kind) {
    case 'bool':
    case 'slotPresent':
      return;
    case 'scriptCmp':
      if (expr.target.kind === 'contract' && !contracts.has(expr.target.contract)) {
        throw new KindsError(`${file}: invariant ${invName} references unknown contract "${expr.target.contract}"`);
      }
      return;
    case 'cmp':
      validateEconExpr(expr.left, file, invName, structs);
      validateEconExpr(expr.right, file, invName, structs);
      return;
    case 'not':
      validateEconBool(expr.operand, file, invName, structs, contracts);
      return;
    case 'logic':
      validateEconBool(expr.left, file, invName, structs, contracts);
      validateEconBool(expr.right, file, invName, structs, contracts);
      return;
  }
}

function validateEconExpr(expr: EconExpr, file: string, invName: string, structs: Map<string, StructDecl>): void {
  switch (expr.kind) {
    case 'int':
    case 'var':
    case 'slotField':
    case 'txCount':
      return;
    case 'slotStructField': {
      const decl = structs.get(expr.struct);
      // Structs omitted from `.system.cash` may be provided by compiled contract artifacts (`artifact.structs`) and
      // are validated when the verifier merges artifact and `.system.cash` struct schemas.
      if (!decl) return;
      if (!decl.fields.some((f) => f.name === expr.field)) {
        throw new KindsError(`${file}: invariant ${invName} references unknown field "${expr.struct}.${expr.field}"`);
      }
      return;
    }
    case 'unary':
      validateEconExpr(expr.operand, file, invName, structs);
      return;
    case 'binary':
      validateEconExpr(expr.left, file, invName, structs);
      validateEconExpr(expr.right, file, invName, structs);
      return;
    case 'call':
      validateEconExpr(expr.args[0], file, invName, structs);
      validateEconExpr(expr.args[1], file, invName, structs);
      return;
  }
}
