// Pure-TypeScript SMT-LIB2 AST/term builder and stack-safe DAG serializer.
//
// Builds typed Int/Bool expressions and emits compact, `(let ...)`-shared SMT-LIB2 directly with zero WASM
// dependencies. Solver execution is pluggable: `z3.ts` routes `.check()` through the native `z3 -in` worker pool
// when a native binary is available, and falls back to lazily-loaded `z3-solver` WASM only when native Z3 is absent.

/** Pre-serialized SMT-LIB fragment split into deduplicable declarations and assertion forms. */
export interface SmtChunk {
  decls: Map<string, string>;
  asserts: string;
  bytes: number;
}

/** Valid SMT-LIB2 logic identifiers used by the verification engine. */
export type SmtLogic = 'QF_LIA' | 'QF_NIA';

/** Result returned by a pluggable solver backend for `SmtSolver.check()` / `SmtOptimize.check()`. */
export type SmtCheckResult = { verdict: 'sat'; model: Map<string, string> } | { verdict: 'unsat' } | { verdict: 'unknown' };

/** Backend invoked by `SmtSolver.check()` and `SmtOptimize.check()`. */
export interface SmtCheckBackend {
  check(request: {
    logic: SmtLogic;
    script: string;
    options: ReadonlyMap<string, string | number | boolean>;
    optimize: boolean;
  }): Promise<SmtCheckResult>;
}

const SIMPLE_SYMBOL_RE = /^[A-Za-z~!@$%^&*_+=<>.?/-][A-Za-z0-9~!@$%^&*_+=<>.?/-]*$/;

const RESERVED_SYMBOLS = new Set([
  'BINARY',
  'DECIMAL',
  'HEXADECIMAL',
  'NUMERAL',
  'STRING',
  '_',
  '!',
  'as',
  'let',
  'exists',
  'forall',
  'match',
  'par',
  'true',
  'false',
  'Int',
  'Bool',
  'and',
  'or',
  'not',
  'xor',
  'ite',
  'abs',
  'div',
  'mod',
  'distinct',
  '=',
  '+',
  '-',
  '*',
  '<',
  '<=',
  '>',
  '>=',
  '=>',
  'assert',
  'check-sat',
  'declare-fun',
  'declare-const',
  'define-fun',
  'push',
  'pop',
  'set-logic',
  'set-option',
  'get-model',
  'exit',
  'echo',
  'minimize',
  'maximize',
]);

/** Format an identifier as a valid SMT-LIB2 symbol (pipe-quoting only when required). */
export function formatSmtSymbol(name: string): string {
  if (SIMPLE_SYMBOL_RE.test(name) && !RESERVED_SYMBOLS.has(name)) return name;
  if (name.includes('|') || name.includes('\\')) {
    throw new RangeError(`SMT symbol name cannot contain "|" or "\\": ${JSON.stringify(name)}`);
  }
  return `|${name}|`;
}

/** Format a bigint literal in SMT-LIB2 syntax (`(- n)` for negative values). */
export function formatSmtInt(value: bigint): string {
  return value < 0n ? `(- ${(-value).toString()})` : value.toString();
}

export type SmtOp =
  | 'const'
  | 'val'
  | '+'
  | '-'
  | '*'
  | 'div'
  | 'mod'
  | 'neg'
  | 'ite'
  | '='
  | 'distinct'
  | '<'
  | '<='
  | '>'
  | '>='
  | 'and'
  | 'or'
  | 'not'
  | '=>';

export type NumArg = SmtInt | number | bigint;
export type BoolArg = SmtBool | boolean;

/** Base node for pure-TS SMT-LIB2 AST expressions. */
export abstract class SmtExpr {
  abstract readonly sort: 'Int' | 'Bool';
  readonly op: SmtOp;
  readonly name: string | undefined;
  readonly intVal: bigint | undefined;
  readonly boolVal: boolean | undefined;
  readonly children: readonly SmtExpr[];
  private cachedSexpr: string | undefined;

  protected constructor(
    op: SmtOp,
    children: readonly SmtExpr[],
    atom?: { name?: string; intVal?: bigint; boolVal?: boolean },
  ) {
    this.op = op;
    this.children = children;
    this.name = atom?.name;
    this.intVal = atom?.intVal;
    this.boolVal = atom?.boolVal;
  }

  /** Canonical SMT-LIB2 S-expression string for this term (with DAG `let`-sharing for shared subterms). */
  sexpr(): string {
    if (this.cachedSexpr === undefined) {
      this.cachedSexpr = serializeTerm(this);
    }
    return this.cachedSexpr;
  }

  /**
   * For simple symbol constants, returns the symbol name directly (matching `model.get(sym.toString())`);
   * for all other terms, returns the canonical SMT-LIB2 S-expression.
   */
  toString(): string {
    if (this.op === 'const' && this.name !== undefined) {
      return this.name;
    }
    return this.sexpr();
  }
}

const SMALL_INT_MIN = -16;
const SMALL_INT_MAX = 128;
const smallIntCache = new Map<bigint, SmtInt>();

function coerceInt(arg: NumArg): SmtInt {
  if (arg instanceof SmtInt) return arg;
  return makeIntVal(arg);
}

function makeIntVal(value: number | bigint | string): SmtInt {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n >= BigInt(SMALL_INT_MIN) && n <= BigInt(SMALL_INT_MAX)) {
    let cached = smallIntCache.get(n);
    if (cached === undefined) {
      cached = SmtInt.literal(n);
      smallIntCache.set(n, cached);
    }
    return cached;
  }
  return SmtInt.literal(n);
}

/** Pure-TS SMT-LIB2 integer expression (`Num`). */
export class SmtInt extends SmtExpr {
  readonly sort = 'Int' as const;

  static constant(name: string): SmtInt {
    return new SmtInt('const', [], { name });
  }

  static literal(value: bigint): SmtInt {
    return new SmtInt('val', [], { intVal: value });
  }

  static app(op: '+' | '-' | '*' | 'div' | 'mod' | 'neg' | 'ite', children: readonly SmtExpr[]): SmtInt {
    return new SmtInt(op, children);
  }

  add(other: NumArg): SmtInt {
    return SmtInt.app('+', [this, coerceInt(other)]);
  }

  sub(other: NumArg): SmtInt {
    return SmtInt.app('-', [this, coerceInt(other)]);
  }

  mul(other: NumArg): SmtInt {
    return SmtInt.app('*', [this, coerceInt(other)]);
  }

  div(other: NumArg): SmtInt {
    return SmtInt.app('div', [this, coerceInt(other)]);
  }

  mod(other: NumArg): SmtInt {
    return SmtInt.app('mod', [this, coerceInt(other)]);
  }

  neg(): SmtInt {
    if (this.op === 'val' && this.intVal !== undefined) return makeIntVal(-this.intVal);
    return SmtInt.app('neg', [this]);
  }

  eq(other: NumArg): SmtBool {
    return SmtBool.app('=', [this, coerceInt(other)]);
  }

  neq(other: NumArg): SmtBool {
    return SmtBool.app('distinct', [this, coerceInt(other)]);
  }

  lt(other: NumArg): SmtBool {
    return SmtBool.app('<', [this, coerceInt(other)]);
  }

  le(other: NumArg): SmtBool {
    return SmtBool.app('<=', [this, coerceInt(other)]);
  }

  gt(other: NumArg): SmtBool {
    return SmtBool.app('>', [this, coerceInt(other)]);
  }

  ge(other: NumArg): SmtBool {
    return SmtBool.app('>=', [this, coerceInt(other)]);
  }
}

let BOOL_TRUE: SmtBool | undefined;
let BOOL_FALSE: SmtBool | undefined;

function makeBoolVal(value: boolean): SmtBool {
  if (value) {
    BOOL_TRUE ??= SmtBool.literal(true);
    return BOOL_TRUE;
  }
  BOOL_FALSE ??= SmtBool.literal(false);
  return BOOL_FALSE;
}

function coerceBool(arg: BoolArg): SmtBool {
  if (arg instanceof SmtBool) return arg;
  return makeBoolVal(arg);
}

/** Pure-TS SMT-LIB2 boolean expression (`Bool`). */
export class SmtBool extends SmtExpr {
  readonly sort = 'Bool' as const;

  static constant(name: string): SmtBool {
    return new SmtBool('const', [], { name });
  }

  static literal(value: boolean): SmtBool {
    return new SmtBool('val', [], { boolVal: value });
  }

  static app(
    op: '=' | 'distinct' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | 'not' | '=>' | 'ite',
    children: readonly SmtExpr[],
  ): SmtBool {
    return new SmtBool(op, children);
  }

  eq(other: BoolArg): SmtBool {
    return SmtBool.app('=', [this, coerceBool(other)]);
  }

  neq(other: BoolArg): SmtBool {
    return SmtBool.app('distinct', [this, coerceBool(other)]);
  }
}

// ---- Stack-safe iterative DAG serializer with level-ordered `(let ...)` sharing ----

function formatAtom(node: SmtExpr): string {
  if (node.op === 'const') return formatSmtSymbol(node.name as string);
  if (node.sort === 'Int') return formatSmtInt(node.intVal as bigint);
  return node.boolVal ? 'true' : 'false';
}

function formatCompound(op: SmtOp, renderedChildren: readonly string[]): string {
  const smtOp = op === 'neg' ? '-' : op;
  return `(${smtOp} ${renderedChildren.join(' ')})`;
}

/**
 * Serialize a single term to SMT-LIB2, sharing any compound sub-DAG referenced >= 2 times via level-ordered `(let ...)`.
 * Optionally collects all free constant declarations into `decls`.
 */
export function serializeTerm(root: SmtExpr, decls?: Map<string, string>): string {
  if (root.op === 'const' || root.op === 'val') {
    if (decls !== undefined && root.op === 'const' && root.name !== undefined && !decls.has(root.name)) {
      decls.set(root.name, `(declare-fun ${formatSmtSymbol(root.name)} () ${root.sort})`);
    }
    return formatAtom(root);
  }

  // Pass 1: iterative post-order DFS over the DAG, collecting declarations and exact compound reference counts.
  // State transitions: 0 (unexpanded) -> 1 (children pushed) -> 2 (emitted to postOrder).
  const state = new Map<SmtExpr, 0 | 1 | 2>();
  const refCount = new Map<SmtExpr, number>();
  const postOrder: SmtExpr[] = [];
  const stack: SmtExpr[] = [root];
  const seenNames = new Set<string>();
  state.set(root, 0);

  while (stack.length > 0) {
    const node = stack[stack.length - 1];
    const st = state.get(node);
    if (st === 2) {
      stack.pop();
      continue;
    }
    if (st === 1) {
      stack.pop();
      state.set(node, 2);
      postOrder.push(node);
      continue;
    }
    state.set(node, 1);
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i];
      if (child.op === 'const') {
        const symName = child.name as string;
        seenNames.add(symName);
        if (decls !== undefined && !decls.has(symName)) {
          decls.set(symName, `(declare-fun ${formatSmtSymbol(symName)} () ${child.sort})`);
        }
        continue;
      }
      if (child.op === 'val') continue;

      refCount.set(child, (refCount.get(child) ?? 0) + 1);
      const childState = state.get(child);
      if (childState === undefined) {
        state.set(child, 0);
        stack.push(child);
      } else if (childState === 0) {
        // Re-push above `node` so `child` finishes before `node`; the older copy on the stack will skip at state === 2.
        stack.push(child);
      }
    }
  }

  // Pass 2: assign collision-free `let` names to every shared compound node (excluding root) and group by level.
  const letNames = new Map<SmtExpr, string>();
  const letLevels = new Map<SmtExpr, number>();
  const maxChildDep = new Map<SmtExpr, number>();
  const levels: SmtExpr[][] = [];
  let letSeq = 0;

  for (const node of postOrder) {
    let maxDep = -1;
    for (const child of node.children) {
      if (child.op === 'const' || child.op === 'val') continue;
      const childLevel = letLevels.get(child);
      if (childLevel !== undefined) {
        if (childLevel > maxDep) maxDep = childLevel;
      } else {
        const dep = maxChildDep.get(child) ?? -1;
        if (dep > maxDep) maxDep = dep;
      }
    }

    if (node !== root && (refCount.get(node) ?? 0) >= 2) {
      let alias = `?x${letSeq++}`;
      while (seenNames.has(alias) || (decls !== undefined && decls.has(alias))) {
        alias = `?x${letSeq++}`;
      }
      const level = maxDep + 1;
      letNames.set(node, alias);
      letLevels.set(node, level);
      while (levels.length <= level) levels.push([]);
      levels[level].push(node);
    } else {
      maxChildDep.set(node, maxDep);
    }
  }

  // Pass 3: single bottom-up render pass (each non-let compound node is consumed once => O(DAG size)).
  const rendered = new Map<SmtExpr, string>();
  const letRhs = new Map<SmtExpr, string>();

  for (const node of postOrder) {
    const childTexts = node.children.map((child) => {
      if (child.op === 'const' || child.op === 'val') return formatAtom(child);
      return letNames.get(child) ?? (rendered.get(child) as string);
    });
    const text = formatCompound(node.op, childTexts);
    if (letNames.has(node)) {
      letRhs.set(node, text);
    } else {
      rendered.set(node, text);
    }
  }

  let body = rendered.get(root) as string;
  for (let level = levels.length - 1; level >= 0; level -= 1) {
    const bindings = levels[level]
      .map((node) => `(${letNames.get(node) as string} ${letRhs.get(node) as string})`)
      .join(' ');
    body = `(let (${bindings}) ${body})`;
  }
  return body;
}

/** Serialize a list of `SmtBool` assertions directly into a deduplicable `SmtChunk` (zero WASM). */
export function serializeSmtChunk(assertions: readonly SmtBool[]): SmtChunk {
  if (assertions.length === 0) return { decls: new Map(), asserts: '', bytes: 0 };
  const decls = new Map<string, string>();
  const assertLines: string[] = [];
  for (const term of assertions) {
    const body = serializeTerm(term, decls);
    assertLines.push(`(assert ${body})`);
  }
  const asserts = assertLines.join('\n');
  let bytes = Buffer.byteLength(asserts, 'utf8');
  for (const decl of decls.values()) bytes += Buffer.byteLength(decl, 'utf8') + 1;
  return { decls, asserts, bytes };
}

/** Detect whether any assertion contains nonlinear integer multiplication/division/modulo. */
export function containsNonlinearArith(assertions: readonly SmtExpr[]): boolean {
  const visited = new Set<SmtExpr>();
  const stack: SmtExpr[] = [...assertions];
  while (stack.length > 0) {
    const node = stack.pop() as SmtExpr;
    if (visited.has(node)) continue;
    visited.add(node);
    if (node.op === '*') {
      const nonConstChildren = node.children.filter((c) => c.op !== 'val');
      if (nonConstChildren.length >= 2) return true;
    } else if (node.op === 'div' || node.op === 'mod') {
      const rhs = node.children[1];
      if (rhs !== undefined && rhs.op !== 'val') return true;
    }
    for (const child of node.children) {
      if (child.op !== 'const' && child.op !== 'val' && !visited.has(child)) {
        stack.push(child);
      }
    }
  }
  return false;
}

// ---- Model evaluation ----

function smtEuclidDiv(a: bigint, b: bigint): bigint {
  if (b === 0n) return 0n;
  let q = a / b;
  const r = a % b;
  if (r < 0n) q += b > 0n ? -1n : 1n;
  return q;
}

function smtEuclidMod(a: bigint, b: bigint): bigint {
  if (b === 0n) return 0n;
  return a - smtEuclidDiv(a, b) * b;
}

/** Model returned by `SmtSolver.model()` / `SmtOptimize.model()`. */
export class SmtModel {
  private readonly values: ReadonlyMap<string, string>;

  constructor(values: ReadonlyMap<string, string>) {
    this.values = values;
  }

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  entries(): ReadonlyMap<string, string> {
    return this.values;
  }

  eval(expr: SmtInt): SmtInt;
  eval(expr: SmtBool): SmtBool;
  eval(expr: SmtInt | SmtBool): SmtInt | SmtBool {
    const result = this.evalRaw(expr);
    return expr.sort === 'Int' ? makeIntVal(result as bigint) : makeBoolVal(result as boolean);
  }

  private evalRaw(root: SmtExpr): bigint | boolean {
    const memo = new Map<SmtExpr, bigint | boolean>();
    const stack: Array<{ node: SmtExpr; expanded: boolean }> = [{ node: root, expanded: false }];
    while (stack.length > 0) {
      const top = stack.pop() as { node: SmtExpr; expanded: boolean };
      const { node } = top;
      if (memo.has(node)) continue;
      if (node.op === 'const') {
        const raw = this.values.get(node.name as string);
        if (node.sort === 'Int') {
          memo.set(node, raw !== undefined ? BigInt(raw) : 0n);
        } else {
          memo.set(node, raw === 'true');
        }
        continue;
      }
      if (node.op === 'val') {
        memo.set(node, node.sort === 'Int' ? (node.intVal as bigint) : (node.boolVal as boolean));
        continue;
      }
      if (!top.expanded) {
        stack.push({ node, expanded: true });
        for (const child of node.children) {
          if (!memo.has(child)) stack.push({ node: child, expanded: false });
        }
        continue;
      }
      const vals = node.children.map((c) => memo.get(c) as bigint | boolean);
      switch (node.op) {
        case '+':
          memo.set(
            node,
            (vals as bigint[]).reduce((a, b) => a + b, 0n),
          );
          break;
        case '-':
          memo.set(node, (vals[0] as bigint) - (vals[1] as bigint));
          break;
        case '*':
          memo.set(
            node,
            (vals as bigint[]).reduce((a, b) => a * b, 1n),
          );
          break;
        case 'div':
          memo.set(node, smtEuclidDiv(vals[0] as bigint, vals[1] as bigint));
          break;
        case 'mod':
          memo.set(node, smtEuclidMod(vals[0] as bigint, vals[1] as bigint));
          break;
        case 'neg':
          memo.set(node, -(vals[0] as bigint));
          break;
        case 'ite':
          memo.set(node, (vals[0] as boolean) ? vals[1] : vals[2]);
          break;
        case '=':
          memo.set(node, vals[0] === vals[1]);
          break;
        case 'distinct': {
          const seen = new Set(vals);
          memo.set(node, seen.size === vals.length);
          break;
        }
        case '<':
          memo.set(node, (vals[0] as bigint) < (vals[1] as bigint));
          break;
        case '<=':
          memo.set(node, (vals[0] as bigint) <= (vals[1] as bigint));
          break;
        case '>':
          memo.set(node, (vals[0] as bigint) > (vals[1] as bigint));
          break;
        case '>=':
          memo.set(node, (vals[0] as bigint) >= (vals[1] as bigint));
          break;
        case 'and':
          memo.set(node, (vals as boolean[]).every(Boolean));
          break;
        case 'or':
          memo.set(node, (vals as boolean[]).some(Boolean));
          break;
        case 'not':
          memo.set(node, !(vals[0] as boolean));
          break;
        case '=>':
          memo.set(node, !(vals[0] as boolean) || (vals[1] as boolean));
          break;
      }
    }
    return memo.get(root) as bigint | boolean;
  }

  toString(): string {
    const lines: string[] = ['(model'];
    for (const [name, raw] of this.values) {
      const sort = raw === 'true' || raw === 'false' ? 'Bool' : 'Int';
      const val = sort === 'Int' && raw.startsWith('-') ? `(- ${raw.slice(1)})` : raw;
      lines.push(`  (define-fun ${formatSmtSymbol(name)} () ${sort} ${val})`);
    }
    lines.push(')');
    return lines.join('\n');
  }
}

// ---- Pure-TS Solver and Optimize ----

/** Pure-TS SMT-LIB2 solver with incremental frame stack (`push`/`pop`), serialization, and pluggable `.check()`. */
export class SmtSolver {
  private readonly explicitLogic: SmtLogic | undefined;
  private readonly backend: SmtCheckBackend;
  private readonly frames: SmtBool[][] = [[]];
  private readonly options = new Map<string, string | number | boolean>();
  private lastModel: SmtModel | null = null;

  constructor(logic: string | undefined, backend: SmtCheckBackend) {
    if (logic === 'QF_LIA' || logic === 'QF_NIA') {
      this.explicitLogic = logic;
    }
    this.backend = backend;
  }

  add(...terms: SmtBool[]): void {
    const top = this.frames[this.frames.length - 1];
    for (const term of terms) top.push(term);
  }

  set(option: string, value: string | number | boolean): void {
    this.options.set(option, value);
  }

  push(): void {
    this.frames.push([]);
  }

  pop(levels = 1): void {
    for (let i = 0; i < levels; i += 1) {
      if (this.frames.length <= 1) throw new Error('SmtSolver: cannot pop root frame');
      this.frames.pop();
    }
  }

  reset(): void {
    this.frames.length = 0;
    this.frames.push([]);
    this.lastModel = null;
  }

  assertions(): SmtBool[] {
    const allTerms: SmtBool[] = [];
    for (const frame of this.frames) {
      for (const term of frame) allTerms.push(term);
    }
    return allTerms;
  }

  sexpr(): string {
    const chunk = serializeSmtChunk(this.assertions());
    const parts: string[] = [];
    if (chunk.decls.size > 0) parts.push([...chunk.decls.values()].join('\n'));
    if (chunk.asserts.length > 0) parts.push(chunk.asserts);
    return parts.join('\n');
  }

  toString(): string {
    return this.sexpr();
  }

  async check(): Promise<'sat' | 'unsat' | 'unknown'> {
    this.lastModel = null;
    const allTerms = this.assertions();
    const logic: SmtLogic = this.explicitLogic ?? (containsNonlinearArith(allTerms) ? 'QF_NIA' : 'QF_LIA');
    const result = await this.backend.check({
      logic,
      script: this.sexpr(),
      options: this.options,
      optimize: false,
    });
    if (result.verdict === 'sat') {
      this.lastModel = new SmtModel(result.model);
      return 'sat';
    }
    return result.verdict;
  }

  model(): SmtModel {
    if (this.lastModel === null) {
      throw new Error('SmtSolver: model is only available after check() returns "sat"');
    }
    return this.lastModel;
  }
}

/** Pure-TS SMT-LIB2 optimization solver supporting `minimize`/`maximize` objectives. */
export class SmtOptimize {
  private readonly backend: SmtCheckBackend;
  private readonly frames: SmtBool[][] = [[]];
  private readonly objectiveFrames: Array<Array<{ kind: 'minimize' | 'maximize'; expr: SmtInt }>> = [[]];
  private readonly options = new Map<string, string | number | boolean>();
  private lastModel: SmtModel | null = null;

  constructor(backend: SmtCheckBackend) {
    this.backend = backend;
  }

  add(...terms: SmtBool[]): void {
    const top = this.frames[this.frames.length - 1];
    for (const term of terms) top.push(term);
  }

  set(option: string, value: string | number | boolean): void {
    this.options.set(option, value);
  }

  push(): void {
    this.frames.push([]);
    this.objectiveFrames.push([]);
  }

  pop(levels = 1): void {
    for (let i = 0; i < levels; i += 1) {
      if (this.frames.length <= 1) throw new Error('SmtOptimize: cannot pop root frame');
      this.frames.pop();
      this.objectiveFrames.pop();
    }
  }

  minimize(expr: SmtInt): void {
    this.objectiveFrames[this.objectiveFrames.length - 1].push({ kind: 'minimize', expr });
  }

  maximize(expr: SmtInt): void {
    this.objectiveFrames[this.objectiveFrames.length - 1].push({ kind: 'maximize', expr });
  }

  sexpr(): string {
    const decls = new Map<string, string>();
    const lines: string[] = [];
    for (const frame of this.frames) {
      for (const term of frame) {
        lines.push(`(assert ${serializeTerm(term, decls)})`);
      }
    }
    for (const objFrame of this.objectiveFrames) {
      for (const obj of objFrame) {
        lines.push(`(${obj.kind} ${serializeTerm(obj.expr, decls)})`);
      }
    }
    const parts: string[] = [];
    if (decls.size > 0) parts.push([...decls.values()].join('\n'));
    if (lines.length > 0) parts.push(lines.join('\n'));
    return parts.join('\n');
  }

  toString(): string {
    return this.sexpr();
  }

  async check(): Promise<'sat' | 'unsat' | 'unknown'> {
    this.lastModel = null;
    const allExprs: SmtExpr[] = [...this.frames.flat(), ...this.objectiveFrames.flat().map((o) => o.expr)];
    const logic: SmtLogic = containsNonlinearArith(allExprs) ? 'QF_NIA' : 'QF_LIA';
    const result = await this.backend.check({
      logic,
      script: this.sexpr(),
      options: this.options,
      optimize: true,
    });
    if (result.verdict === 'sat') {
      this.lastModel = new SmtModel(result.model);
      return 'sat';
    }
    return result.verdict;
  }

  model(): SmtModel {
    if (this.lastModel === null) {
      throw new Error('SmtOptimize: model is only available after check() returns "sat"');
    }
    return this.lastModel;
  }
}

// ---- Pure-TS Context ----

export interface SmtContext {
  readonly Int: {
    const(name: string): SmtInt;
    val(value: number | bigint | string): SmtInt;
  };
  readonly Bool: {
    const(name: string): SmtBool;
    val(value: boolean): SmtBool;
  };
  And(...args: SmtBool[]): SmtBool;
  Or(...args: SmtBool[]): SmtBool;
  Not(a: SmtBool): SmtBool;
  Implies(a: SmtBool, b: SmtBool): SmtBool;
  Eq(a: SmtBool, b: SmtBool): SmtBool;
  Eq(a: SmtInt, b: SmtInt): SmtBool;
  If(cond: SmtBool, thenBranch: SmtInt, elseBranch: SmtInt): SmtInt;
  If(cond: SmtBool, thenBranch: SmtBool, elseBranch: SmtBool): SmtBool;
  Distinct(...args: (SmtInt | SmtBool)[]): SmtBool;
  readonly Solver: new (logic?: string) => SmtSolver;
  readonly Optimize: new () => SmtOptimize;
}

/** Create a pure-TS SMT-LIB2 context backed by `backend` for `.check()` calls (zero WASM initialization). */
export function createSmtContext(backend: SmtCheckBackend): SmtContext {
  class BoundSolver extends SmtSolver {
    constructor(logic?: string) {
      super(logic, backend);
    }
  }

  class BoundOptimize extends SmtOptimize {
    constructor() {
      super(backend);
    }
  }

  function And(...args: SmtBool[]): SmtBool {
    const filtered: SmtBool[] = [];
    for (const arg of args) {
      if (arg.op === 'val' && arg.boolVal === true) continue;
      filtered.push(arg);
    }
    if (filtered.length === 0) return makeBoolVal(true);
    if (filtered.length === 1) return filtered[0];
    return SmtBool.app('and', filtered);
  }

  function Or(...args: SmtBool[]): SmtBool {
    const filtered: SmtBool[] = [];
    for (const arg of args) {
      if (arg.op === 'val' && arg.boolVal === false) continue;
      filtered.push(arg);
    }
    if (filtered.length === 0) return makeBoolVal(false);
    if (filtered.length === 1) return filtered[0];
    return SmtBool.app('or', filtered);
  }

  function Not(a: SmtBool): SmtBool {
    if (a.op === 'val' && a.boolVal !== undefined) return makeBoolVal(!a.boolVal);
    return SmtBool.app('not', [a]);
  }

  function Implies(a: SmtBool, b: SmtBool): SmtBool {
    return SmtBool.app('=>', [a, b]);
  }

  function Eq(a: SmtBool, b: SmtBool): SmtBool;
  function Eq(a: SmtInt, b: SmtInt): SmtBool;
  function Eq(a: SmtBool | SmtInt, b: SmtBool | SmtInt): SmtBool {
    return SmtBool.app('=', [a, b]);
  }

  function If(cond: SmtBool, thenBranch: SmtInt, elseBranch: SmtInt): SmtInt;
  function If(cond: SmtBool, thenBranch: SmtBool, elseBranch: SmtBool): SmtBool;
  function If(cond: SmtBool, thenBranch: SmtInt | SmtBool, elseBranch: SmtInt | SmtBool): SmtInt | SmtBool {
    if (thenBranch.sort === 'Int') {
      return SmtInt.app('ite', [cond, thenBranch, elseBranch]);
    }
    return SmtBool.app('ite', [cond, thenBranch, elseBranch]);
  }

  function Distinct(...args: (SmtInt | SmtBool)[]): SmtBool {
    if (args.length <= 1) return makeBoolVal(true);
    return SmtBool.app('distinct', args);
  }

  return {
    Int: {
      const: (name: string): SmtInt => SmtInt.constant(name),
      val: (value: number | bigint | string): SmtInt => makeIntVal(value),
    },
    Bool: {
      const: (name: string): SmtBool => SmtBool.constant(name),
      val: (value: boolean): SmtBool => makeBoolVal(value),
    },
    And,
    Or,
    Not,
    Implies,
    Eq,
    If,
    Distinct,
    Solver: BoundSolver,
    Optimize: BoundOptimize,
  };
}
