import {
  authenticationInstructionsAreMalformed,
  binToHex,
  decodeAuthenticationInstructions,
  hexToBin,
} from '@bitauth/libauth';
import { asmToScript, Op, OpOrData, Script, scriptToAsm, scriptToBytecode } from '@cashscript/utils';
import {
  AssignNode,
  Ast,
  BlockNode,
  BranchNode,
  ContractNode,
  DoWhileNode,
  ForNode,
  FunctionDefinitionNode,
  IdentifierNode,
  Node,
  StatementNode,
  StructDestructuringNode,
  TupleAssignmentNode,
  VariableDefinitionNode,
  WhileNode,
} from '../ast/AST.js';
import AstTraversal from '../ast/AstTraversal.js';
import { compileString, CompileStringOptions } from '../compiler.js';
import { createMemoryResolver, resolveDependencies } from '../dependency-resolution.js';
import { version } from '../index.js';
import { parseCode } from '../parser.js';
import { compileStringWithIR } from './compileCashIR.js';

function pushOpToBytes(op: OpOrData): Uint8Array | undefined {
  if (op instanceof Uint8Array) return op;
  if (op === Op.OP_0) return new Uint8Array(0);
  if (op === Op.OP_1NEGATE) return Uint8Array.of(0x81);
  if (op >= Op.OP_1 && op <= Op.OP_16) return Uint8Array.of(op - Op.OP_1 + 1);
  return undefined;
}

function bytesToPushOp(bytes: Uint8Array): OpOrData {
  if (bytes.length === 0) return Op.OP_0;
  if (bytes.length === 1) {
    if (bytes[0] === 0x81) return Op.OP_1NEGATE;
    if (bytes[0] >= 1 && bytes[0] <= 16) return Op.OP_1 + bytes[0] - 1;
  }
  return bytes;
}

export interface CashProofCostSummary {
  constantDelta?: number;
  maxDelta?: number;
  minDelta?: number;
  higher: 'yes' | 'no' | 'unconfirmed';
  lower: 'yes' | 'no' | 'unconfirmed';
}

export interface CashProofResult {
  verdict: 'exact' | 'conditional' | 'not-equivalent' | 'unknown' | 'unsupported';
  assumptions: string[];
  cost?: CashProofCostSummary;
  reason?: string;
  counterexample?: unknown;
}

export interface CashProofOptions {
  timeoutMs?: number;
  withCost?: boolean;
  endOfScript?: boolean;
  exactDepth?: number;
  maxPaths?: number;
  functions?: Record<string, string>;
}

export type CashProofProver = (
  originalAsm: string,
  replacementAsm: string,
  options: CashProofOptions,
) => Promise<CashProofResult>;

export interface ExtractedArm {
  armIndex: number;
  armName: string;
  exactDepth: number;
  stockAsm: string;
  irAsm: string;
  stockFunctions: Record<string, string>;
  irFunctions: Record<string, string>;
  stockBytes: number;
  irBytes: number;
}

export interface CutBlockValidationResult {
  blockIndex: number;
  stmtRange: [number, number];
  exactDepth: number;
  stockBytes: number;
  irBytes: number;
  result: CashProofResult;
  ms: number;
}

export interface ArmValidationResult {
  armName: string;
  mode: 'whole-arm' | 'cut-blocks';
  exactDepth: number;
  stockBytes: number;
  irBytes: number;
  verdict: CashProofResult['verdict'];
  assumptions: string[];
  /**
   * Present in `cut-blocks` mode: true when every synthetic cut-block proved `exact`
   * individually (even though the arm-level verdict is reported as `conditional` with
   * explicit compositional caveats so callers never confuse it with a whole-arm proof).
   */
  allCutBlocksExact?: boolean;
  cost?: CashProofCostSummary;
  blocks?: CutBlockValidationResult[];
  reason?: string;
  ms: number;
}

export interface ContractValidationResult {
  contractName: string;
  stockBytes: number;
  irBytes: number;
  arms: ArmValidationResult[];
}

/**
 * Strips leading `<bodyBytes> <fnId> OP_DEFINE` statements from a script into a
 * function table (`hex(fnId) -> hex(bodyBytes)`), returning the remaining main body.
 */
export function extractDefinedFunctions(script: Script): {
  functions: Record<string, string>;
  body: Script;
} {
  const functions: Record<string, string> = {};
  let i = 0;
  while (i + 2 < script.length && script[i + 2] === Op.OP_DEFINE) {
    const bodyBytes = pushOpToBytes(script[i]);
    const idBytes = pushOpToBytes(script[i + 1]);
    if (bodyBytes === undefined || idBytes === undefined) break;
    if (authenticationInstructionsAreMalformed(decodeAuthenticationInstructions(bodyBytes))) break;
    functions[binToHex(idBytes)] = binToHex(bodyBytes);
    i += 3;
  }
  return { functions, body: script.slice(i) };
}

/**
 * Finds the matching `OP_ELSE` (if any) and `OP_ENDIF` for an `OP_IF`/`OP_NOTIF` at `ifIdx`.
 */
function findMatchingIfBounds(script: Script, ifIdx: number): { elseIdx: number; endIdx: number } {
  let depth = 0;
  let elseIdx = -1;
  for (let i = ifIdx; i < script.length; i += 1) {
    const op = script[i];
    if (op === Op.OP_IF || op === Op.OP_NOTIF) {
      depth += 1;
    } else if (op === Op.OP_ELSE && depth === 1) {
      elseIdx = i;
    } else if (op === Op.OP_ENDIF) {
      depth -= 1;
      if (depth === 0) {
        return { elseIdx, endIdx: i };
      }
    }
  }
  throw new Error(`Unbalanced OP_IF at index ${ifIdx}`);
}

/**
 * Slices a multi-arm contract's dispatch tree (`OP_IF arm0 OP_ELSE arm1 ... OP_ENDIF`)
 * into independent per-arm scripts ordered by selector index `0..armCount-1` that each
 * execute on the exact same `exactDepth` entry stack when `selector == armIndex`.
 *
 * Supports top-level and nested hoisted prefix blocks, arbitrary selector dispatch order,
 * and shared post-`OP_ENDIF` suffixes.
 */
export function sliceDispatchArms(fullScript: Script, armCount: number): Script[] {
  const { body } = extractDefinedFunctions(fullScript);
  if (armCount <= 1) return [body];

  const bySelector = new Map<number, Script>();
  const ordered: Script[] = [];

  const findDispatchIf = (region: Script): number => {
    let depth = 0;
    for (let i = 0; i < region.length; i += 1) {
      const op = region[i];
      if (op === Op.OP_IF || op === Op.OP_NOTIF) {
        if (depth === 0 && op === Op.OP_IF && i >= 1 && region[i - 1] === Op.OP_NUMEQUAL) {
          return i;
        }
        depth += 1;
      } else if (op === Op.OP_ENDIF) {
        if (depth > 0) depth -= 1;
      }
    }
    return region.findIndex((op) => op === Op.OP_IF);
  };

  const walk = (region: Script, remainingCount: number, accSetup: Script, accSuffix: Script): void => {
    if (remainingCount <= 1) {
      const selVal = extractLeafSelectorVal(region);
      const leafScript: Script = [...accSetup, ...region, ...accSuffix];
      if (selVal !== undefined && !bySelector.has(selVal)) bySelector.set(selVal, leafScript);
      ordered.push(leafScript);
      return;
    }

    const relIf = findDispatchIf(region);
    if (relIf === -1) {
      ordered.push([...accSetup, ...region, ...accSuffix]);
      return;
    }
    const { elseIdx, endIdx } = findMatchingIfBounds(region, relIf);
    if (elseIdx === -1) {
      throw new Error('Missing OP_ELSE in multi-arm dispatch');
    }

    const beforeIf = region.slice(0, relIf);
    const { selVal, sharedPrefix } = extractDispatchTestAndPrefix(beforeIf);
    const localSuffix = region.slice(endIdx + 1);
    const fullSuffix: Script = [...localSuffix, ...accSuffix];

    const thisArm: Script = [...accSetup, ...beforeIf, Op.OP_VERIFY, ...region.slice(relIf + 1, elseIdx), ...fullSuffix];
    if (selVal !== undefined && !bySelector.has(selVal)) bySelector.set(selVal, thisArm);
    ordered.push(thisArm);

    const nextSetup: Script = [...accSetup, ...sharedPrefix];
    walk(region.slice(elseIdx + 1, endIdx), remainingCount - 1, nextSetup, fullSuffix);
  };

  walk(body, armCount, [], []);

  if (bySelector.size === armCount) {
    const sorted: Script[] = [];
    for (let i = 0; i < armCount; i += 1) {
      const arm = bySelector.get(i);
      if (!arm) return ordered;
      sorted.push(arm);
    }
    return sorted;
  }
  return ordered;
}

function decodeSmallSelectorOp(op: OpOrData | undefined): number | undefined {
  if (op === undefined) return undefined;
  if (op === Op.OP_0) return 0;
  if (typeof op === 'number' && op >= Op.OP_1 && op <= Op.OP_16) return op - Op.OP_1 + 1;
  if (op instanceof Uint8Array) {
    if (op.byteLength === 0) return 0;
    if (op.byteLength === 1 && (op[0] & 0x80) === 0) return op[0];
  }
  return undefined;
}

function extractLeafSelectorVal(region: Script): number | undefined {
  for (let i = 1; i < Math.min(region.length, 8); i += 1) {
    if (region[i] === Op.OP_NUMEQUALVERIFY) {
      const val = decodeSmallSelectorOp(region[i - 1]);
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

/**
 * Splits `[prefix] <selectorTest>` right before a dispatch `OP_IF`, returning the tested
 * selector index and the `sharedPrefix` executed before the non-destructive selector test.
 */
function extractDispatchTestAndPrefix(beforeIf: Script): { selVal?: number; sharedPrefix: Script } {
  if (beforeIf.length >= 3 && beforeIf[beforeIf.length - 1] === Op.OP_NUMEQUAL) {
    const selVal = decodeSmallSelectorOp(beforeIf[beforeIf.length - 2]);
    const beforeSel = beforeIf[beforeIf.length - 3];
    if (beforeSel === Op.OP_DUP || beforeSel === Op.OP_OVER) {
      return { selVal, sharedPrefix: beforeIf.slice(0, beforeIf.length - 3) };
    }
    if (beforeSel === Op.OP_PICK && beforeIf.length >= 4) {
      return { selVal, sharedPrefix: beforeIf.slice(0, beforeIf.length - 4) };
    }
  }
  return { sharedPrefix: [] };
}

/**
 * Extracts per-arm `(stockAsm, irAsm, exactDepth, functions)` pairs for a CashScript contract.
 */
export function extractContractArms(
  source: string,
  options: CompileStringOptions = {},
): {
  contractName: string;
  stockBytes: number;
  irBytes: number;
  arms: ExtractedArm[];
} {
  const stockArt = compileString(source, options);
  const irRes = compileStringWithIR(source, options);
  const irArt = irRes.artifact;

  const stockScript = asmToScript(stockArt.bytecode);
  const irScript = asmToScript(irArt.bytecode);
  const stockBytes = scriptToBytecode(stockScript).length;
  const irBytes = scriptToBytecode(irScript).length;

  const { functions: stockFunctions } = extractDefinedFunctions(stockScript);
  const { functions: irFunctions } = extractDefinedFunctions(irScript);

  const armCount = stockArt.abi.length;
  const isMulti = armCount > 1;
  const stockArms = sliceDispatchArms(stockScript, armCount);
  const irArms = sliceDispatchArms(irScript, armCount);

  const arms: ExtractedArm[] = stockArt.abi.map((fn, idx) => {
    const sArm = stockArms[idx] ?? stockScript;
    const iArm = irArms[idx] ?? irScript;
    const exactDepth = stockArt.constructorInputs.length + (isMulti ? 1 : 0) + fn.inputs.length;
    return {
      armIndex: idx,
      armName: fn.name,
      exactDepth,
      stockAsm: scriptToAsm(sArm),
      irAsm: scriptToAsm(iArm),
      stockFunctions,
      irFunctions,
      stockBytes: scriptToBytecode(sArm).length,
      irBytes: scriptToBytecode(iArm).length,
    };
  });

  return { contractName: stockArt.contractName, stockBytes, irBytes, arms };
}

export interface CutBlockSource {
  stmtRange: [number, number];
  source: string;
  exactDepth: number;
}

interface CutBlockContext {
  stmts: StatementNode[];
  lines: string[];
  preamble: string;
  pragmaLine: string;
  varTypes: Map<string, string>;
  stmtDefs: Array<Set<string>>;
  stmtUses: Array<Set<string>>;
}

function createCutBlockContext(
  source: string,
  armName: string,
  files?: Record<string, string>,
): CutBlockContext | undefined {
  const ast = parseCode(source) as Ast;
  if (files && ast.imports.length > 0) {
    resolveDependencies(ast, createMemoryResolver(files));
  }
  const contract: ContractNode | undefined = ast.contract;
  if (!contract) return undefined;
  const fn: FunctionDefinitionNode | undefined = contract.functions.find((f) => f.name === armName);
  if (!fn || !fn.body.statements || fn.body.statements.length === 0) return undefined;

  const stmts = fn.body.statements;
  const lines = source.split('\n');

  // Preserve top-level imports, structs, global constants, and global functions declared before `contract`
  const contractStartLine = contract.location.start.line - 1;
  const preamble = lines
    .slice(0, contractStartLine)
    .join('\n')
    .replace(/^\uFEFF?[ \t]*pragma\s+cashscript\s+[^;]+;/gm, '');
  const pragmaLine = `pragma cashscript >=${version.replace(/-.*/g, '')};`;

  const structDefs = new Map<string, Map<string, string>>();
  for (const s of ast.structs ?? []) {
    const fields = new Map<string, string>();
    for (const f of s.fields) fields.set(f.name, f.type.toString());
    structDefs.set(s.name, fields);
  }

  // Track declared variable types across the function
  const varTypes = new Map<string, string>();
  for (const p of contract.parameters) varTypes.set(p.name, p.type.toString());
  for (const p of fn.parameters) varTypes.set(p.name, p.type.toString());

  const stmtDefs: Array<Set<string>> = [];
  const stmtUses: Array<Set<string>> = [];

  for (const s of stmts) {
    const defs = new Set<string>();
    const uses = new Set<string>();
    collectStmtVars(s, defs, uses, varTypes, structDefs);
    stmtDefs.push(defs);
    stmtUses.push(uses);
  }

  return { stmts, lines, preamble, pragmaLine, varTypes, stmtDefs, stmtUses };
}

function sliceNodeSource(lines: string[], node: Node): string {
  const sl = node.location.start.line - 1;
  const sc = node.location.start.column;
  const el = node.location.end.line - 1;
  const ec = node.location.end.column;
  if (sl === el) return lines[sl].slice(sc, ec);
  const parts = [lines[sl].slice(sc)];
  for (let l = sl + 1; l < el; l += 1) parts.push(lines[l]);
  parts.push(lines[el].slice(0, ec));
  return parts.join('\n');
}

function buildCutBlockSource(ctx: CutBlockContext, start: number, end: number): CutBlockSource {
  // Live-in = variables used in [start, end) that were NOT defined earlier inside [start, end)
  const definedInside = new Set<string>();
  const liveIn: string[] = [];
  const liveInSet = new Set<string>();
  for (let i = start; i < end; i += 1) {
    for (const u of ctx.stmtUses[i]) {
      if (!definedInside.has(u) && !liveInSet.has(u) && ctx.varTypes.has(u)) {
        liveInSet.add(u);
        liveIn.push(u);
      }
    }
    for (const d of ctx.stmtDefs[i]) definedInside.add(d);
  }

  // Live-out = variables defined/reassigned in [start, end) and used in [end, stmts.length)
  const usedAfter = new Set<string>();
  for (let i = end; i < ctx.stmts.length; i += 1) {
    for (const u of ctx.stmtUses[i]) usedAfter.add(u);
  }
  const liveOut = [...definedInside].filter((v) => usedAfter.has(v) && ctx.varTypes.has(v));

  const paramDecls = liveIn.map((v) => `${ctx.varTypes.get(v)} ${v}`);
  const targetDecls = liveOut.map((v) => `${ctx.varTypes.get(v)} cutOut_${v}`);
  const allParams = [...paramDecls, ...targetDecls];

  const bodyTexts = ctx.stmts.slice(start, end).map((s) => {
    const txt = sliceNodeSource(ctx.lines, s).trim();
    const needsSemi = !(s instanceof BranchNode || s instanceof WhileNode || s instanceof ForNode || s instanceof BlockNode);
    return needsSemi && !txt.endsWith(';') ? `${txt};` : txt;
  });

  for (const v of liveOut) {
    bodyTexts.push(`require(${v} == cutOut_${v});`);
  }
  // Ensure final statement is a require (if last stmt was an if/assign with no liveOut)
  const lastText = bodyTexts[bodyTexts.length - 1] ?? '';
  if (liveOut.length === 0 && !lastText.startsWith('require(')) {
    bodyTexts.push('require(tx.inputs.length > 0);');
  }

  const chunkSrc = [
    ctx.pragmaLine,
    ctx.preamble,
    `contract CutBlock_${start}_${end}() {`,
    `  function block(${allParams.join(', ')}) {`,
    ...bodyTexts.map((t) => `    ${t}`),
    '  }',
    '}',
  ].join('\n');

  return {
    stmtRange: [start, end - 1],
    source: chunkSrc,
    exactDepth: allParams.length,
  };
}

/**
 * Splits a large contract arm into smaller contiguous statement cut-blocks (default 6 statements/block)
 * by extracting source slices with explicit live-in parameters and live-out verification checks.
 * Compiling each cut-block with both Stock `cashc` and `CashIR v2` breaks the monolithic 400B Z3 wall!
 */
export function sliceArmIntoCutBlockSources(
  source: string,
  armName: string,
  maxStmtsPerBlock = 6,
  files?: Record<string, string>,
): CutBlockSource[] {
  const ctx = createCutBlockContext(source, armName, files);
  if (!ctx || ctx.stmts.length <= maxStmtsPerBlock) return [];

  const chunks: CutBlockSource[] = [];
  for (let start = 0; start < ctx.stmts.length; start += maxStmtsPerBlock) {
    const end = Math.min(ctx.stmts.length, start + maxStmtsPerBlock);
    chunks.push(buildCutBlockSource(ctx, start, end));
  }

  return chunks;
}

class VarCollector extends AstTraversal {
  private readonly scopeStack: Array<Set<string>> = [];

  constructor(
    private readonly defs: Set<string>,
    private readonly uses: Set<string>,
    private readonly varTypes: Map<string, string>,
    private readonly structDefs: Map<string, Map<string, string>>,
  ) {
    super();
  }

  private isLocallyDeclared(name: string): boolean {
    for (let i = this.scopeStack.length - 1; i >= 0; i -= 1) {
      if (this.scopeStack[i].has(name)) return true;
    }
    return false;
  }

  private declareVar(name: string, typeStr?: string): void {
    if (this.scopeStack.length > 0) {
      this.scopeStack[this.scopeStack.length - 1].add(name);
      return;
    }
    this.defs.add(name);
    if (typeStr) {
      this.varTypes.set(name, typeStr);
    }
  }

  private withChildScope(fn: () => void): void {
    this.scopeStack.push(new Set<string>());
    try {
      fn();
    } finally {
      this.scopeStack.pop();
    }
  }

  visitBlock(node: BlockNode): Node {
    this.withChildScope(() => {
      super.visitBlock(node);
    });
    return node;
  }

  visitBranch(node: BranchNode): Node {
    this.visit(node.condition);
    this.withChildScope(() => {
      this.visit(node.ifBlock);
    });
    if (node.elseBlock) {
      this.withChildScope(() => {
        this.visit(node.elseBlock!);
      });
    }
    return node;
  }

  visitWhile(node: WhileNode): Node {
    this.visit(node.condition);
    this.withChildScope(() => {
      this.visit(node.block);
    });
    return node;
  }

  visitDoWhile(node: DoWhileNode): Node {
    this.withChildScope(() => {
      this.visit(node.block);
    });
    this.visit(node.condition);
    return node;
  }

  visitFor(node: ForNode): Node {
    this.withChildScope(() => {
      this.visit(node.init);
      this.visit(node.condition);
      this.visit(node.update);
      this.visit(node.block);
    });
    return node;
  }

  visitVariableDefinition(node: VariableDefinitionNode): Node {
    this.visit(node.expression);
    this.declareVar(node.name, node.type.toString());
    return node;
  }

  visitTupleAssignment(node: TupleAssignmentNode): Node {
    this.visit(node.tuple);
    for (const t of node.targets) {
      if (t.isReassignment) {
        if (!this.isLocallyDeclared(t.identifier.name)) {
          if (!this.defs.has(t.identifier.name)) {
            this.uses.add(t.identifier.name);
          }
          this.defs.add(t.identifier.name);
        }
      } else {
        this.declareVar(t.identifier.name, t.type?.toString());
      }
    }
    return node;
  }

  visitStructDestructuring(node: StructDestructuringNode): Node {
    this.visit(node.expression);
    const structFields = this.structDefs.get(node.structIdentifier.name);
    for (const t of node.targets) {
      const fieldType = t.type?.toString() ?? structFields?.get(t.fieldName);
      this.declareVar(t.identifier.name, fieldType);
    }
    return node;
  }

  visitAssign(node: AssignNode): Node {
    this.visit(node.expression);
    if (!this.isLocallyDeclared(node.identifier.name)) {
      if (!this.defs.has(node.identifier.name)) {
        this.uses.add(node.identifier.name);
      }
      this.defs.add(node.identifier.name);
    }
    return node;
  }

  visitIdentifier(node: IdentifierNode): Node {
    if (!this.isLocallyDeclared(node.name) && !this.defs.has(node.name)) {
      this.uses.add(node.name);
    }
    return node;
  }
}

function collectStmtVars(
  stmt: StatementNode,
  defs: Set<string>,
  uses: Set<string>,
  varTypes: Map<string, string>,
  structDefs: Map<string, Map<string, string>>,
): void {
  const collector = new VarCollector(defs, uses, varTypes, structDefs);
  collector.visit(stmt);
}

async function proveCutBlockRange(
  ctx: CutBlockContext,
  start: number,
  end: number,
  proveFn: CashProofProver,
  options: {
    files?: Record<string, string>;
    withCost: boolean;
    timeoutMs: number;
    adaptiveBisect: boolean;
  },
): Promise<{ blocks: CutBlockValidationResult[]; bisected: boolean }> {
  const ch = buildCutBlockSource(ctx, start, end);
  const bt0 = performance.now();
  const sArt = compileString(ch.source, {
    files: options.files,
    enforceFunctionParameterTypes: false,
    enforceLocktimeGuard: false,
  });
  const iArt = compileStringWithIR(ch.source, {
    files: options.files,
    enforceFunctionParameterTypes: false,
    enforceLocktimeGuard: false,
  }).artifact;
  const bRes = await proveFn(sArt.bytecode, iArt.bytecode, {
    endOfScript: true,
    exactDepth: ch.exactDepth,
    withCost: options.withCost,
    maxPaths: 64,
    timeoutMs: options.timeoutMs,
  });
  const bMs = Math.round(performance.now() - bt0);

  if (bRes.verdict === 'unknown' && options.adaptiveBisect && end - start > 1) {
    const mid = start + Math.floor((end - start) / 2);
    const left = await proveCutBlockRange(ctx, start, mid, proveFn, options);
    const right = await proveCutBlockRange(ctx, mid, end, proveFn, options);
    return { blocks: [...left.blocks, ...right.blocks], bisected: true };
  }

  return {
    blocks: [
      {
        blockIndex: 0,
        stmtRange: ch.stmtRange,
        exactDepth: ch.exactDepth,
        stockBytes: scriptToBytecode(asmToScript(sArt.bytecode)).length,
        irBytes: scriptToBytecode(asmToScript(iArt.bytecode)).length,
        result: bRes,
        ms: bMs,
      },
    ],
    bisected: false,
  };
}

function summarizeCutBlocks(
  blocks: CutBlockValidationResult[],
  wasBisected: boolean,
): {
  verdict: CashProofResult['verdict'];
  assumptions: string[];
  allCutBlocksExact: boolean;
  cost?: CashProofCostSummary;
} {
  let totalMaxDelta = 0;
  let totalMinDelta = 0;
  let costValid = blocks.length > 0;
  let anyHigher: 'yes' | 'no' | 'unconfirmed' = 'no';
  let anyLower: 'yes' | 'no' | 'unconfirmed' = 'no';
  const assumptionSet = new Set<string>([
    'compositional-cut-blocks: synthetic per-block proof (parameter/locktime guards disabled; does not prove whole-arm equivalence)',
  ]);
  if (wasBisected) {
    assumptionSet.add(
      'adaptive-bisect: multi-statement block(s) split into smaller slices (does not prove cross-statement reordering across loop/branch boundaries)',
    );
  }

  for (let i = 0; i < blocks.length; i += 1) {
    blocks[i].blockIndex = i;
    const bRes = blocks[i].result;
    for (const a of bRes.assumptions) assumptionSet.add(a);
    if (bRes.cost) {
      const bMax = bRes.cost.constantDelta ?? bRes.cost.maxDelta;
      const bMin = bRes.cost.constantDelta ?? bRes.cost.minDelta;
      if (bMax !== undefined && bMin !== undefined) {
        totalMaxDelta += bMax;
        totalMinDelta += bMin;
      } else {
        costValid = false;
      }
      if (bRes.cost.higher === 'yes') anyHigher = 'yes';
      else if (bRes.cost.higher === 'unconfirmed' && anyHigher !== 'yes') anyHigher = 'unconfirmed';
      if (bRes.cost.lower === 'yes') anyLower = 'yes';
      else if (bRes.cost.lower === 'unconfirmed' && anyLower !== 'yes') anyLower = 'unconfirmed';
    } else {
      costValid = false;
    }
  }

  const allCutBlocksExact = blocks.length > 0 && blocks.every((b) => b.result.verdict === 'exact');
  // Synthetic per-block proofs are always compositional (`conditional`), never unqualified whole-arm `exact`
  const verdict: CashProofResult['verdict'] = blocks.some((b) => b.result.verdict === 'not-equivalent')
    ? 'not-equivalent'
    : blocks.every((b) => b.result.verdict === 'exact' || b.result.verdict === 'conditional')
      ? 'conditional'
      : 'unknown';

  return {
    verdict,
    assumptions: [...assumptionSet],
    allCutBlocksExact,
    cost: costValid ? { minDelta: totalMinDelta, maxDelta: totalMaxDelta, higher: anyHigher, lower: anyLower } : undefined,
  };
}

/**
 * Full per-arm + cut-point block compositional translation validator for CashIR v2.
 * Uses the caller-provided `cashproof-ts` `prove` oracle (`--with-cost`, native Z3,
 * unbounded lockstep loop bisimulation).
 */
export async function validateCashIRContract(
  source: string,
  proveFn: CashProofProver,
  options: {
    compileOptions?: CompileStringOptions;
    timeoutMs?: number;
    withCost?: boolean;
    maxStmtsPerBlock?: number;
    cutBlockByteThreshold?: number;
    adaptiveBisect?: boolean;
  } = {},
): Promise<ContractValidationResult> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const withCost = options.withCost ?? true;
  const maxStmtsPerBlock = options.maxStmtsPerBlock ?? 5;
  const cutThreshold = options.cutBlockByteThreshold ?? 210;
  const adaptiveBisect = options.adaptiveBisect ?? true;
  const extracted = extractContractArms(source, options.compileOptions);
  const armResults: ArmValidationResult[] = [];

  for (const arm of extracted.arms) {
    const t0 = performance.now();
    const cutCtx = createCutBlockContext(source, arm.armName, options.compileOptions?.files);
    const canCut = cutCtx !== undefined && cutCtx.stmts.length >= 2;
    const sameFuncTables = JSON.stringify(arm.stockFunctions) === JSON.stringify(arm.irFunctions);

    // For arms below the monolithic Z3 wall (<= cutThreshold bytes) or unspliceable arms, prove whole-arm directly!
    if (arm.stockBytes <= cutThreshold || !canCut) {
      const wholeRes = sameFuncTables
        ? await proveFn(arm.stockAsm, arm.irAsm, {
            endOfScript: true,
            exactDepth: arm.exactDepth,
            withCost,
            maxPaths: 64,
            functions: Object.keys(arm.stockFunctions).length > 0 ? arm.stockFunctions : undefined,
            timeoutMs,
          })
        : await proveFn(prependDefineOps(arm.stockFunctions, arm.stockAsm), prependDefineOps(arm.irFunctions, arm.irAsm), {
            endOfScript: true,
            exactDepth: arm.exactDepth,
            withCost,
            maxPaths: 64,
            timeoutMs,
          });

      const wholeMs = Math.round(performance.now() - t0);
      if (
        wholeRes.verdict === 'exact' ||
        wholeRes.verdict === 'conditional' ||
        wholeRes.verdict === 'not-equivalent' ||
        !canCut
      ) {
        armResults.push({
          armName: arm.armName,
          mode: 'whole-arm',
          exactDepth: arm.exactDepth,
          stockBytes: arm.stockBytes,
          irBytes: arm.irBytes,
          verdict: wholeRes.verdict,
          assumptions: wholeRes.assumptions,
          cost: wholeRes.cost,
          reason: wholeRes.reason,
          ms: wholeMs,
        });
        continue;
      }
    }

    // Above the monolithic Z3 wall (or timed out / unknown) -> decompose into cut-point blocks!
    const blockResults: CutBlockValidationResult[] = [];
    let wasBisected = false;
    const step =
      cutCtx.stmts.length > maxStmtsPerBlock ? maxStmtsPerBlock : Math.max(1, Math.floor(cutCtx.stmts.length / 2));
    for (let start = 0; start < cutCtx.stmts.length; start += step) {
      const end = Math.min(cutCtx.stmts.length, start + step);
      const sub = await proveCutBlockRange(cutCtx, start, end, proveFn, {
        files: options.compileOptions?.files,
        withCost,
        timeoutMs,
        adaptiveBisect,
      });
      blockResults.push(...sub.blocks);
      if (sub.bisected) wasBisected = true;
    }

    const summary = summarizeCutBlocks(blockResults, wasBisected);
    const totalMs = Math.round(performance.now() - t0);
    armResults.push({
      armName: arm.armName,
      mode: 'cut-blocks',
      exactDepth: arm.exactDepth,
      stockBytes: arm.stockBytes,
      irBytes: arm.irBytes,
      verdict: summary.verdict,
      assumptions: summary.assumptions,
      allCutBlocksExact: summary.allCutBlocksExact,
      cost: summary.cost,
      blocks: blockResults,
      ms: totalMs,
    });
  }

  return {
    contractName: extracted.contractName,
    stockBytes: extracted.stockBytes,
    irBytes: extracted.irBytes,
    arms: armResults,
  };
}

export function prependDefineOps(functions: Record<string, string>, bodyAsm: string): string {
  const entries = Object.entries(functions);
  if (entries.length === 0) return bodyAsm;
  const parts: string[] = [];
  for (const [idHex, bodyHex] of entries) {
    const bodyToken = bodyHex === '' ? 'OP_0' : scriptToAsm([bytesToPushOp(hexToBin(bodyHex))]);
    const idToken = idHex === '' ? 'OP_0' : scriptToAsm([bytesToPushOp(hexToBin(idHex))]);
    parts.push(`${bodyToken} ${idToken} OP_DEFINE`);
  }
  parts.push(bodyAsm);
  return parts.join(' ');
}
