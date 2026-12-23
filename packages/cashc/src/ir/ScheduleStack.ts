import { binToHex, hexToBin } from '@bitauth/libauth';
import {
  asmToScript,
  BytesType,
  DebugFrame,
  decodeString,
  encodeBool,
  encodeInt,
  encodeNullDataPushOpcode,
  encodeNullDataScript,
  FullLocationData,
  generateInlineRanges,
  generateSourceMap,
  generateSourceTags,
  InlineRange,
  LogData,
  LogEntry,
  Op,
  OpOrData,
  optimiseBytecode,
  OptimiseBytecodeResult,
  parseSourceTags,
  PositionHint,
  PrimitiveType,
  RequireStatement,
  Script,
  scriptToAsm,
  scriptToBytecode,
  SingleLocationData,
  SourceTagEntry,
  SourceTagKind,
  StackItem,
} from '@cashscript/utils';
import { Class, GlobalFunction } from '../ast/Globals.js';
import { compileBinaryOp, compileCast, compileNullaryOp, compileTimeOp, compileUnaryOp } from '../generation/utils.js';
import {
  ConstValue,
  encodeConstValue,
  estimateRecomputeCost,
  flippedComparisonOp,
  getNodeOperands,
  IRBinaryNode,
  IRBlock,
  IRBranchStmt,
  IRContract,
  IRFunction,
  IRLockingBytecodeNode,
  IRLogArg,
  IRLoopPhi,
  IRLoopStmt,
  IRNode,
  IRRequireStmt,
  IRStatement,
  IRUserCallNode,
  isCheapRecompute,
  isCommutativeBinaryOp,
  isDeeplyTotal,
  isNullaryIntrospection,
  replaceNodeOperands,
  ValueId,
} from './CashIR.js';

const ANON = -1;
const PHI_SLOT_BASE = -100_000;
const DEFAULT_LOC: SingleLocationData = {
  location: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
  positionHint: PositionHint.START,
};

interface IRInlineRange extends InlineRange {
  line: number;
}

const LOCKING_BYTECODE_TEMPLATES: Partial<Record<Class, { prefix: Uint8Array; suffix: Uint8Array }>> = {
  [Class.LOCKING_BYTECODE_P2PKH]: { prefix: hexToBin('76a914'), suffix: hexToBin('88ac') },
  [Class.LOCKING_BYTECODE_P2SH20]: { prefix: hexToBin('a914'), suffix: hexToBin('87') },
  [Class.LOCKING_BYTECODE_P2SH32]: { prefix: hexToBin('aa20'), suffix: hexToBin('87') },
};

const BUILTIN_OPS: Partial<Record<GlobalFunction, Op>> = {
  [GlobalFunction.ABS]: Op.OP_ABS,
  [GlobalFunction.MIN]: Op.OP_MIN,
  [GlobalFunction.MAX]: Op.OP_MAX,
  [GlobalFunction.WITHIN]: Op.OP_WITHIN,
  [GlobalFunction.RIPEMD160]: Op.OP_RIPEMD160,
  [GlobalFunction.SHA1]: Op.OP_SHA1,
  [GlobalFunction.SHA256]: Op.OP_SHA256,
  [GlobalFunction.HASH160]: Op.OP_HASH160,
  [GlobalFunction.HASH256]: Op.OP_HASH256,
  [GlobalFunction.CHECKSIG]: Op.OP_CHECKSIG,
  [GlobalFunction.CHECKDATASIG]: Op.OP_CHECKDATASIG,
  [GlobalFunction.TO_PADDED_BYTES]: Op.OP_NUM2BIN,
};

interface PendingLog {
  ip: number;
  line: number;
  args: Array<IRLogArg | LogData>;
}

interface LogScope {
  pending: PendingLog[];
  /** The last instruction and stack position at which every logged value was on the stack */
  lastSeen: Map<ValueId, Pick<StackItem, 'ip' | 'stackIndex'>>;
}

const CLEANUP_OPCODES = [Op.OP_NIP, Op.OP_DROP, Op.OP_2DROP];

export interface CompiledGlobalFunction {
  name: string;
  functionId?: number;
  inlinedScript?: Script;
  inlineExprFn?: {
    fn: IRFunction;
    returnVal: ValueId;
    paramUseCounts: Map<ValueId, number>;
  };
  definedScript?: Script;
  debugFrame?: DebugFrame;
  location?: SingleLocationData;
  endLocation?: SingleLocationData;
  paramCount: number;
  returnCount: number;
}

export interface ScheduleResult {
  script: Script;
  locationData: FullLocationData;
  logs: LogEntry[];
  requires: RequireStatement[];
  sourceTags: SourceTagEntry[];
  inlineRanges: InlineRange[];
  frames: DebugFrame[];
}

export interface ScheduleOptions {
  disableInlining?: boolean;
}

export function scheduleIRContract(contract: IRContract, options: ScheduleOptions = {}): ScheduleResult {
  const out: Script = [];
  const outLocs: FullLocationData = [];
  const outLogs: LogEntry[] = [];
  const outRequires: RequireStatement[] = [];
  const outSourceTags: SourceTagEntry[] = [];
  const outInlineRanges: IRInlineRange[] = [];
  const ipOffset = contract.contractParams.length;

  const pushOut = (op: OpOrData, loc: SingleLocationData): void => {
    out.push(op);
    outLocs.push(loc);
  };

  const appendScheduler = (scheduler: FunctionScheduler): void => {
    const tagOffset = out.length;
    for (let k = 0; k < scheduler.script.length; k += 1) {
      out.push(scheduler.script[k]);
      outLocs.push(scheduler.locationData[k]);
    }
    outLogs.push(...scheduler.logs);
    outRequires.push(...scheduler.requires);
    for (const tag of scheduler.sourceTags) {
      outSourceTags.push({
        startIndex: tag.startIndex + tagOffset,
        endIndex: tag.endIndex + tagOffset,
        kind: tag.kind,
      });
    }
    outInlineRanges.push(...scheduler.inlineRanges);
  };

  // 1. Compile global functions in topological dependency order & decide OP_DEFINE vs inline
  const compiledGlobals = compileGlobalFunctions(contract, options);

  // Emit OP_DEFINE prologue in functionId order
  const toDefine = [...compiledGlobals.values()]
    .filter((g) => g.functionId !== undefined && g.definedScript !== undefined)
    .sort((a, b) => a.functionId! - b.functionId!);

  for (const g of toDefine) {
    const defStart = g.location ?? contract.location ?? DEFAULT_LOC;
    const defEnd = g.endLocation ?? defStart;
    pushOut(scriptToBytecode(g.definedScript!), defStart);
    pushOut(encodeInt(BigInt(g.functionId!)), defStart);
    pushOut(Op.OP_DEFINE, defEnd);
  }

  // 2. Schedule contract arms
  if (contract.functions.length === 1) {
    const fn = contract.functions[0];
    const scheduler = new FunctionScheduler(fn, [...fn.entryStack], compiledGlobals, ipOffset + out.length);
    scheduler.schedule();
    appendScheduler(scheduler);
  } else {
    // Drop contract parameters unused across ALL functions and hoisted prefixes once upfront
    const usedContractIndices = new Set<number>();
    const armUsedContractIndices: Array<Set<number>> = contract.functions.map((fn) => {
      const usedInFn = collectAllReferencedIds(fn);
      const set = new Set<number>();
      fn.contractParams.forEach((id, idx) => {
        if (usedInFn.has(id)) {
          usedContractIndices.add(idx);
          set.add(idx);
        }
      });
      return set;
    });

    let survivingContractIndices: number[] = [];
    let currentDepth = 0;
    for (let idx = 0; idx < contract.contractParams.length; idx += 1) {
      if (!usedContractIndices.has(idx)) {
        const paramLoc = contract.contractParams[idx].location ?? contract.location ?? DEFAULT_LOC;
        emitRollAndDrop(out, outLocs, currentDepth, paramLoc);
      } else {
        survivingContractIndices.push(idx);
        currentDepth += 1;
      }
    }

    const selectorLoc = contract.functions[0]?.location ?? contract.location ?? DEFAULT_LOC;
    const contractEndLoc = contract.endLocation ?? contract.location ?? DEFAULT_LOC;

    // Roll selector to top ONCE before dispatch so every arm checks index 0
    emitRoll(out, outLocs, survivingContractIndices.length, selectorLoc);

    const scheduleArmLeaf = (armIndex: number, isLast: boolean, remainingIndices: number[]): void => {
      const fn = contract.functions[armIndex];
      const fnStartLoc = fn.location ?? contract.location ?? DEFAULT_LOC;
      const armEntryStack: ValueId[] = [];
      if (!isLast && fn.selectorParam !== undefined) {
        armEntryStack.push(fn.selectorParam);
      }
      for (const cIdx of remainingIndices) {
        armEntryStack.push(fn.contractParams[cIdx]);
      }
      for (const fId of fn.functionParams) {
        armEntryStack.push(fId);
      }
      if (isLast) {
        pushOut(encodeInt(BigInt(armIndex)), fnStartLoc);
        pushOut(Op.OP_NUMEQUALVERIFY, fnStartLoc);
      }
      const scheduler = new FunctionScheduler(fn, armEntryStack, compiledGlobals, ipOffset + out.length);
      scheduler.schedule();
      appendScheduler(scheduler);
    };

    const lastArm = contract.functions.length - 1;
    for (let armIndex = 0; armIndex < lastArm; armIndex += 1) {
      const fn = contract.functions[armIndex];
      const fnStartLoc = fn.location ?? contract.location ?? DEFAULT_LOC;

      // Drop contract parameters that no remaining function uses, when enough functions remain to make up for it
      if (armIndex > 0 && lastArm - armIndex >= 2) {
        const neededLater = (idx: number): boolean => armUsedContractIndices.slice(armIndex).some((used) => used.has(idx));
        while (survivingContractIndices.length > 0 && !neededLater(survivingContractIndices[0])) {
          const paramLoc =
            contract.contractParams[survivingContractIndices[0]]?.location ?? contract.location ?? DEFAULT_LOC;
          pushOut(Op.OP_NIP, paramLoc);
          survivingContractIndices = survivingContractIndices.slice(1);
        }
      }

      pushOut(Op.OP_DUP, fnStartLoc);
      pushOut(encodeInt(BigInt(armIndex)), fnStartLoc);
      pushOut(Op.OP_NUMEQUAL, fnStartLoc);
      pushOut(Op.OP_IF, fnStartLoc);
      scheduleArmLeaf(armIndex, false, survivingContractIndices);
      pushOut(Op.OP_ELSE, fn.endLocation ?? fnStartLoc);
    }

    scheduleArmLeaf(lastArm, true, survivingContractIndices);
    for (let armIndex = 0; armIndex < lastArm; armIndex += 1) pushOut(Op.OP_ENDIF, contractEndLoc);
  }

  mergeInlinedDebugInfo(outInlineRanges, outRequires, outLogs, outSourceTags, ipOffset);

  // Minimally encode pushes via Script -> ASM -> Script, then apply standard peephole rules
  const rawScript = asmToScript(scriptToAsm(out));
  const optimised = optimiseBytecode(rawScript, outLocs, outLogs, outRequires, outSourceTags, outInlineRanges, ipOffset);

  const frames: DebugFrame[] = [];
  for (const g of toDefine) {
    if (g.debugFrame) frames.push(g.debugFrame);
  }
  for (const g of compiledGlobals.values()) {
    if (g.functionId === undefined && g.debugFrame) {
      frames.push(g.debugFrame);
    }
  }

  return {
    script: optimised.script,
    locationData: optimised.locationData,
    logs: optimised.logs,
    requires: optimised.requires,
    sourceTags: optimised.sourceTags,
    inlineRanges: optimised.inlineRanges,
    frames,
  };
}

function compileGlobalFunctions(contract: IRContract, options: ScheduleOptions): Map<string, CompiledGlobalFunction> {
  const result = new Map<string, CompiledGlobalFunction>();
  if (contract.globalFunctions.length === 0) return result;

  // Count total call sites for every global function across contract + global functions
  const callCounts = new Map<string, number>();
  const bumpCall = (name: string): void => {
    callCounts.set(name, (callCounts.get(name) ?? 0) + 1);
  };
  const scanCalls = (fn: IRFunction): void => {
    const visitedNodes = new Set<ValueId>();
    const visitExpr = (id: ValueId): void => {
      if (visitedNodes.has(id)) return;
      visitedNodes.add(id);
      const node = fn.values.get(id);
      if (!node) return;
      if (node.kind === 'UserCall') bumpCall(node.fnName);
      for (const opId of getNodeOperands(node)) visitExpr(opId);
    };
    const visitBlock = (block: IRBlock): void => {
      for (const s of block.statements) {
        if (s.kind === 'Require') visitExpr(s.condition);
        else if (s.kind === 'TimeCheck') visitExpr(s.value);
        else if (s.kind === 'Check') visitExpr(s.value);
        else if (s.kind === 'UserCallStmt') {
          bumpCall(s.fnName);
          for (const a of s.args) visitExpr(a);
        } else if (s.kind === 'Return') {
          for (const v of s.values) visitExpr(v);
        } else if (s.kind === 'Branch') {
          visitExpr(s.condition);
          visitBlock(s.thenBlock);
          if (s.elseBlock) visitBlock(s.elseBlock);
          for (const p of s.phis) {
            visitExpr(p.thenVal);
            visitExpr(p.elseVal);
          }
        } else if (s.kind === 'Loop') {
          for (const p of s.phis) {
            visitExpr(p.initVal);
            visitExpr(p.nextVal);
          }
          visitExpr(s.condition);
          visitBlock(s.body);
        }
      }
    };
    visitBlock(fn.body);
  };

  for (const fn of contract.globalFunctions) scanCalls(fn);
  for (const fn of contract.functions) scanCalls(fn);
  // Pre-assign IDs to recursive functions first (matches stock cashc ordering)
  let nextFnId = 0;
  for (const fn of contract.globalFunctions) {
    if (fn.isRecursive) {
      result.set(fn.name, {
        name: fn.name,
        functionId: nextFnId++,
        location: fn.location,
        endLocation: fn.endLocation,
        paramCount: fn.entryStack.length,
        returnCount: fn.returnCount ?? 0,
      });
    }
  }

  // Topological sort of non-recursive global functions so callees compile before callers
  const fnByName = new Map<string, IRFunction>(contract.globalFunctions.map((f) => [f.name, f]));
  const ordered: IRFunction[] = [];
  const state = new Map<string, 'visiting' | 'done'>();

  const visitCallees = (fn: IRFunction): void => {
    if (state.get(fn.name) === 'done' || state.get(fn.name) === 'visiting') return;
    state.set(fn.name, 'visiting');
    for (const node of fn.values.values()) {
      if (node.kind === 'UserCall') {
        const callee = fnByName.get(node.fnName);
        if (callee) visitCallees(callee);
      }
    }
    const scanStmtCalls = (block: IRBlock): void => {
      for (const s of block.statements) {
        if (s.kind === 'UserCallStmt') {
          const callee = fnByName.get(s.fnName);
          if (callee) visitCallees(callee);
        } else if (s.kind === 'Branch') {
          scanStmtCalls(s.thenBlock);
          if (s.elseBlock) scanStmtCalls(s.elseBlock);
        } else if (s.kind === 'Loop') {
          scanStmtCalls(s.body);
        }
      }
    };
    scanStmtCalls(fn.body);
    state.set(fn.name, 'done');
    ordered.push(fn);
  };

  for (const fn of contract.globalFunctions) {
    visitCallees(fn);
  }

  for (const fn of ordered) {
    const scheduler = new FunctionScheduler(fn, [...fn.entryStack], result, 0);
    scheduler.schedule();
    mergeInlinedDebugInfo(scheduler.inlineRanges, scheduler.requires, scheduler.logs, scheduler.sourceTags, 0);
    const optResult = optimiseBytecode(
      asmToScript(scriptToAsm(scheduler.script)),
      scheduler.locationData,
      scheduler.logs,
      scheduler.requires,
      scheduler.sourceTags,
      scheduler.inlineRanges,
      0,
    );
    const optBody = optResult.script;

    const existing = result.get(fn.name);
    if (existing && existing.functionId !== undefined) {
      // Recursive function: always defined
      existing.definedScript = optBody;
      existing.debugFrame = buildIRDebugFrame(fn, optResult, existing.functionId);
      continue;
    }

    const calls = callCounts.get(fn.name) ?? 0;
    const bodyBytes = scriptToBytecode(optBody).length;
    const candidateId = encodeInt(BigInt(nextFnId));
    const defineBytes = scriptToBytecode([scriptToBytecode(optBody), candidateId, Op.OP_DEFINE]).length;
    const invokeBytes = scriptToBytecode([candidateId, Op.OP_INVOKE]).length;
    const worthInlining = !options.disableInlining && calls * bodyBytes <= defineBytes + calls * invokeBytes;

    if (worthInlining) {
      result.set(fn.name, {
        name: fn.name,
        inlinedScript: optBody,
        inlineExprFn: extractInlineExprFn(fn, optResult),
        debugFrame: buildIRDebugFrame(fn, optResult),
        location: fn.location,
        endLocation: fn.endLocation,
        paramCount: fn.entryStack.length,
        returnCount: fn.returnCount ?? 0,
      });
    } else {
      const assignedId = nextFnId++;
      result.set(fn.name, {
        name: fn.name,
        functionId: assignedId,
        definedScript: optBody,
        debugFrame: buildIRDebugFrame(fn, optResult, assignedId),
        location: fn.location,
        endLocation: fn.endLocation,
        paramCount: fn.entryStack.length,
        returnCount: fn.returnCount ?? 0,
      });
    }
  }

  return result;
}

class FunctionScheduler {
  readonly script: Script = [];
  readonly locationData: FullLocationData = [];
  readonly logs: LogEntry[] = [];
  readonly requires: RequireStatement[] = [];
  readonly sourceTags: SourceTagEntry[] = [];
  readonly inlineRanges: IRInlineRange[] = [];

  private mainStack: ValueId[];
  private altStack: ValueId[] = [];
  private currentLoc: SingleLocationData;
  private logScope: LogScope = { pending: [], lastSeen: new Map() };
  private readonly loggedValues: Set<ValueId>;

  private readonly values: Map<ValueId, IRNode>;
  private nextTempId: ValueId;
  private readonly matSet: Set<ValueId>;
  private readonly splitParts = new Map<ValueId, { part0?: ValueId; part1?: ValueId }>();
  private readonly callParts = new Map<ValueId, Map<number, ValueId>>();
  // Maps a SplitPart (part 1 = top of stack!) to a downstream Split that consumes it directly
  private readonly splitChain = new Map<ValueId, ValueId>();
  private readonly pendingSizeChecks = new Map<ValueId, number>();
  private controlFlowDepth = 0;

  constructor(
    private readonly fn: IRFunction,
    initialStack: ValueId[],
    private readonly compiledGlobals: Map<string, CompiledGlobalFunction>,
    private readonly baseIp: number = 0,
  ) {
    this.values = new Map(fn.values);
    this.nextTempId = fn.nextValueId;
    this.mainStack = [...initialStack];
    this.currentLoc = fn.location ?? DEFAULT_LOC;
    this.matSet = new Set<ValueId>(fn.materializedHints);
    for (const id of initialStack) {
      this.matSet.add(id);
    }
    this.loggedValues = collectLoggedValues(fn.body);
    this.indexMultiOutputs();
  }

  private get nextIp(): number {
    return this.baseIp + this.script.length;
  }

  private get lastIp(): number {
    return this.baseIp + this.script.length - 1;
  }

  private appendRaw(op: OpOrData, loc?: SingleLocationData): void {
    this.script.push(op);
    this.locationData.push(loc ?? this.currentLoc);
  }

  private withLocation<T>(loc: SingleLocationData | undefined, body: () => T): T {
    if (!loc) return body();
    const prev = this.currentLoc;
    this.currentLoc = loc;
    try {
      return body();
    } finally {
      this.currentLoc = prev;
    }
  }

  private tagged(kind: SourceTagKind, body: () => void): void {
    const startIndex = this.script.length;
    body();
    if (this.script.length > startIndex) {
      this.sourceTags.push({ startIndex, endIndex: this.script.length - 1, kind });
    }
  }

  private indexMultiOutputs(): void {
    const referenced = collectAllReferencedIds(this.fn);
    for (const [id, node] of this.values) {
      if (node.kind === 'SplitPart' && referenced.has(id)) {
        const entry = this.splitParts.get(node.split) ?? {};
        if (node.part === 0) entry.part0 = id;
        else entry.part1 = id;
        this.splitParts.set(node.split, entry);
      } else if (node.kind === 'CallPart' && referenced.has(id)) {
        let map = this.callParts.get(node.call);
        if (!map) {
          map = new Map<number, ValueId>();
          this.callParts.set(node.call, map);
        }
        map.set(node.part, id);
      }
    }

    for (const { part0, part1 } of this.splitParts.values()) {
      if (part0 !== undefined && part1 !== undefined) {
        this.matSet.add(part0);
        this.matSet.add(part1);
      }
    }

    for (const partMap of this.callParts.values()) {
      for (const partId of partMap.values()) {
        this.matSet.add(partId);
      }
    }

    // Index chained splits where part1 (TOS after OP_SPLIT) immediately feeds another Split
    for (const [splitId, node] of this.values) {
      if (node.kind !== 'Split') continue;
      const inputNode = this.values.get(node.input);
      if (inputNode?.kind === 'SplitPart' && inputNode.part === 1) {
        const parts = this.splitParts.get(splitId);
        if (parts && (parts.part0 !== undefined || parts.part1 !== undefined)) {
          this.splitChain.set(node.input, splitId);
        }
      }
    }
  }

  schedule(): void {
    if (this.fn.isGlobal) {
      const returnCount = this.fn.returnCount ?? 0;
      this.scheduleBlock(this.fn.body, new Set<ValueId>(), false);
      this.emitUnresolvedLogs();
      if (returnCount === 0) {
        this.dropAllDead(new Set());
      }
      if (this.mainStack.length !== returnCount) {
        throw new Error(
          `CashIR internal error: global fn '${this.fn.name}' expected exit stack depth ${returnCount}, got ${this.mainStack.length}`,
        );
      }
      return;
    }

    const entryStatements = this.prepareEntryStatements(this.fn.body.statements);
    this.scheduleBlock({ ...this.fn.body, statements: entryStatements }, new Set<ValueId>(), true);
    this.emitUnresolvedLogs();

    if (this.mainStack.length !== 1) {
      throw new Error(`CashIR internal error: expected final stack depth 1, got ${this.mainStack.length}`);
    }
  }

  private prepareEntryStatements(stmts: IRStatement[]): IRStatement[] {
    const entryUnconditionalRefs = new Set<ValueId>();
    const collectExpr = (id: ValueId, visited = new Set<ValueId>()): void => {
      if (visited.has(id)) return;
      visited.add(id);
      entryUnconditionalRefs.add(id);
      const node = this.values.get(id);
      if (!node) return;
      for (const opId of getNodeOperands(node)) {
        collectExpr(opId, visited);
      }
    };

    for (const s of stmts) {
      if (s.kind === 'Require') collectExpr(s.condition);
      else if (s.kind === 'TimeCheck') collectExpr(s.value);
      else if (s.kind === 'Check') collectExpr(s.value);
      else if (s.kind === 'UserCallStmt') {
        for (const a of s.args) collectExpr(a);
      } else if (s.kind === 'Branch') collectExpr(s.condition);
      else if (s.kind === 'Loop') {
        for (const p of s.phis) collectExpr(p.initVal);
      }
    }

    const filtered: IRStatement[] = [];
    for (const s of stmts) {
      if (s.kind === 'ParamSizeCheck' && entryUnconditionalRefs.has(s.param)) {
        this.pendingSizeChecks.set(s.param, s.bound);
      } else {
        filtered.push(s);
      }
    }

    // Reorder trailing straight-line TimeCheck before preceding Require to avoid trailing `OP_DROP OP_1`
    if (
      filtered.length >= 2 &&
      filtered[filtered.length - 1].kind === 'TimeCheck' &&
      filtered[filtered.length - 2].kind === 'Require'
    ) {
      const last = filtered[filtered.length - 1];
      filtered[filtered.length - 1] = filtered[filtered.length - 2];
      filtered[filtered.length - 2] = last;
    }

    return filtered;
  }

  private planBlockMaterializations(
    stmts: IRStatement[],
    liveOut: Set<ValueId>,
    entryAvail: Set<ValueId>,
  ): {
    preMat: ValueId[][];
    liveAfter: Set<ValueId>[];
    liveBefore: Set<ValueId>[];
  } {
    const n = stmts.length;
    const preMat: ValueId[][] = Array.from({ length: n }, () => []);
    const avail = new Set<ValueId>(entryAvail);
    const availableBefore: Set<ValueId>[] = new Array(n);

    const addLiveOutRefs = (refs: Set<ValueId>): void => {
      const walk = (id: ValueId): void => {
        if (refs.has(id)) return;
        refs.add(id);
        if (avail.has(id)) return;
        const node = this.values.get(id);
        if (!node) return;
        if (node.kind === 'SplitPart') {
          const splitNode = this.values.get(node.split);
          if (splitNode?.kind === 'Split') {
            walk(splitNode.input);
            walk(splitNode.index);
          }
          return;
        }
        if (node.kind === 'CallPart') {
          const callNode = this.values.get(node.call);
          if (callNode?.kind === 'UserCall') {
            for (const a of callNode.args) walk(a);
          }
          return;
        }
        for (const opId of getNodeOperands(node)) {
          walk(opId);
        }
      };
      for (const id of liveOut) {
        walk(id);
      }
    };

    const futureRefsFrom = (startIdx: number): Set<ValueId> => {
      const refs = new Set<ValueId>();
      addLiveOutRefs(refs);
      for (let j = startIdx; j < n; j += 1) {
        this.collectStmtAllRefs(stmts[j], refs);
      }
      return refs;
    };

    const futureUnconditionalRefsFrom = (startIdx: number): Set<ValueId> => {
      const refs = new Set<ValueId>();
      addLiveOutRefs(refs);
      for (let j = startIdx; j < n; j += 1) {
        const s = stmts[j];
        if (s.kind === 'Require') this.collectExprAllRefs(s.condition, refs);
        else if (s.kind === 'TimeCheck') this.collectExprAllRefs(s.value, refs);
        else if (s.kind === 'ParamSizeCheck') refs.add(s.param);
        else if (s.kind === 'Check') this.collectExprAllRefs(s.value, refs);
        else if (s.kind === 'UserCallStmt') {
          for (const a of s.args) this.collectExprAllRefs(a, refs);
        } else if (s.kind === 'Return') {
          for (const v of s.values) this.collectExprAllRefs(v, refs);
        } else if (s.kind === 'Branch') {
          this.collectExprAllRefs(s.condition, refs);
          if (s.elseBlock) {
            const t = this.collectBlockUnconditionalRefs(s.thenBlock);
            const e = this.collectBlockUnconditionalRefs(s.elseBlock);
            for (const id of t) if (e.has(id)) refs.add(id);
          }
        }
      }
      return refs;
    };

    // Every value in a log has to be on the stack, also when another value in the same log is calculated from it

    const addPreMatDeps = (
      id: ValueId,
      target: ValueId[],
      futureRefs: Set<ValueId>,
      futureUnconditionalRefs: Set<ValueId>,
      stmtExprCounts: Map<ValueId, number>,
      isForced: boolean,
      visited: Set<ValueId>,
    ): void => {
      if (avail.has(id) || visited.has(id)) return;
      visited.add(id);
      const node = this.values.get(id);
      if (!node || node.kind === 'Param' || node.kind === 'Phi') return;

      if (node.kind === 'SplitPart') {
        const pair = this.splitParts.get(node.split);
        const sibling = pair ? (node.part === 0 ? pair.part1 : pair.part0) : undefined;
        const siblingNeeded =
          sibling !== undefined &&
          !avail.has(sibling) &&
          ((stmtExprCounts.get(sibling) ?? 0) > 0 || futureRefs.has(sibling));
        const selfMultiUse = isForced || (this.matSet.has(id) && ((stmtExprCounts.get(id) ?? 0) >= 2 || futureRefs.has(id)));

        if (siblingNeeded || selfMultiUse) {
          const splitNode = this.values.get(node.split);
          if (splitNode?.kind === 'Split') {
            addPreMatDeps(splitNode.input, target, futureRefs, futureUnconditionalRefs, stmtExprCounts, false, visited);
            addPreMatDeps(splitNode.index, target, futureRefs, futureUnconditionalRefs, stmtExprCounts, false, visited);
          }
          // Split-chain affinity inside `splitNode.input` may already have scheduled this Split!
          if (avail.has(id)) return;
          target.push(id);
          avail.add(id);
          if (siblingNeeded && sibling !== undefined) {
            avail.add(sibling);
          }
          return;
        }

        const splitNode = this.values.get(node.split);
        if (splitNode?.kind === 'Split') {
          addPreMatDeps(splitNode.input, target, futureRefs, futureUnconditionalRefs, stmtExprCounts, false, visited);
          addPreMatDeps(splitNode.index, target, futureRefs, futureUnconditionalRefs, stmtExprCounts, false, visited);
        }
        return;
      }

      if (node.kind === 'CallPart') {
        const callNode = this.values.get(node.call);
        if (callNode?.kind === 'UserCall') {
          for (const a of callNode.args) {
            addPreMatDeps(a, target, futureRefs, futureUnconditionalRefs, stmtExprCounts, false, visited);
          }
          target.push(id);
          const partMap = this.callParts.get(node.call);
          if (partMap) {
            for (const pId of partMap.values()) avail.add(pId);
          } else {
            avail.add(id);
          }
        }
        return;
      }

      for (const opId of getNodeOperands(node)) {
        addPreMatDeps(opId, target, futureRefs, futureUnconditionalRefs, stmtExprCounts, false, visited);
      }

      const shouldMat = isForced || (this.matSet.has(id) && ((stmtExprCounts.get(id) ?? 0) >= 2 || futureRefs.has(id)));
      if (shouldMat) {
        target.push(id);
        avail.add(id);
      }
    };

    for (let i = 0; i < n; i += 1) {
      availableBefore[i] = new Set(avail);
      const stmt = stmts[i];
      const futureRefs = futureRefsFrom(i + 1);
      const futureUnconditionalRefs = futureUnconditionalRefsFrom(i + 1);

      const stmtCounts = new Map<ValueId, number>();
      const countRoot = (rootId: ValueId): void => {
        const walked = new Set<ValueId>();
        const walk = (id: ValueId): void => {
          stmtCounts.set(id, (stmtCounts.get(id) ?? 0) + 1);
          if (avail.has(id) || walked.has(id)) return;
          walked.add(id);
          const node = this.values.get(id);
          if (!node) return;
          for (const opId of getNodeOperands(node)) walk(opId);
        };
        walk(rootId);
      };

      const visited = new Set<ValueId>();
      if (stmt.kind === 'Require') {
        countRoot(stmt.condition);
        addPreMatDeps(stmt.condition, preMat[i], futureRefs, futureUnconditionalRefs, stmtCounts, false, visited);
      } else if (stmt.kind === 'TimeCheck') {
        countRoot(stmt.value);
        addPreMatDeps(stmt.value, preMat[i], futureRefs, futureUnconditionalRefs, stmtCounts, false, visited);
      } else if (stmt.kind === 'Check') {
        countRoot(stmt.value);
        addPreMatDeps(
          stmt.value,
          preMat[i],
          futureRefs,
          futureUnconditionalRefs,
          stmtCounts,
          futureRefs.has(stmt.value),
          visited,
        );
      } else if (stmt.kind === 'UserCallStmt') {
        for (const a of stmt.args) countRoot(a);
        for (const a of stmt.args)
          addPreMatDeps(a, preMat[i], futureRefs, futureUnconditionalRefs, stmtCounts, false, visited);
      } else if (stmt.kind === 'Return') {
        for (const v of stmt.values) countRoot(v);
        for (const v of stmt.values)
          addPreMatDeps(v, preMat[i], futureRefs, futureUnconditionalRefs, stmtCounts, false, visited);
      } else if (stmt.kind === 'Branch') {
        countRoot(stmt.condition);
        const branchAndAfterRefs = new Set<ValueId>(futureRefs);
        this.collectBlockAllRefs(stmt.thenBlock, branchAndAfterRefs);
        if (stmt.elseBlock) {
          this.collectBlockAllRefs(stmt.elseBlock, branchAndAfterRefs);
        }
        for (const phi of stmt.phis) {
          if (!futureRefs.has(phi.id)) continue;
          this.collectExprAllRefs(phi.thenVal, branchAndAfterRefs);
          this.collectExprAllRefs(phi.elseVal, branchAndAfterRefs);
        }
        addPreMatDeps(stmt.condition, preMat[i], branchAndAfterRefs, futureUnconditionalRefs, stmtCounts, false, visited);

        // For one-sided `if`, live phi.elseVal expressions must be materialized BEFORE `OP_IF`!
        if (!stmt.elseBlock) {
          for (const phi of stmt.phis) {
            if (!futureRefs.has(phi.id)) continue;
            countRoot(phi.elseVal);
            addPreMatDeps(phi.elseVal, preMat[i], branchAndAfterRefs, futureUnconditionalRefs, stmtCounts, false, visited);
          }
        }

        // Cross-branch hoisting: if a matSet value (cost >= 3) is unconditionally needed
        // in BOTH thenBlock AND elseBlock, hoist it right before the Branch!
        if (stmt.elseBlock) {
          const thenUnconditional = this.collectBlockUnconditionalRefs(stmt.thenBlock);
          const elseUnconditional = this.collectBlockUnconditionalRefs(stmt.elseBlock);
          for (const phi of stmt.phis) {
            if (!futureRefs.has(phi.id)) continue;
            this.collectExprAllRefs(phi.thenVal, thenUnconditional);
            this.collectExprAllRefs(phi.elseVal, elseUnconditional);
          }
          const sharedCandidates = [...thenUnconditional]
            .filter(
              (id) =>
                elseUnconditional.has(id) &&
                !avail.has(id) &&
                this.matSet.has(id) &&
                estimateRecomputeCost(id, this.values) >= 3 &&
                isDeeplyTotal(this.values, id),
            )
            .sort((a, b) => a - b);

          for (const id of sharedCandidates) {
            addPreMatDeps(id, preMat[i], branchAndAfterRefs, futureUnconditionalRefs, stmtCounts, true, visited);
          }
        }

        // After Branch, its live phi IDs become available on the stack
        for (const phi of stmt.phis) {
          avail.add(phi.id);
        }
      } else if (stmt.kind === 'Loop') {
        // Loop hoisted invariants + phi initVals are evaluated before OP_BEGIN.
        // Only force-materialize hoisted values actually referenced by the loop (not shielded by already-available consumers).
        const loopAndAfterRefs = new Set<ValueId>(futureRefs);
        for (const phi of stmt.phis) {
          this.collectExprAllRefs(phi.initVal, loopAndAfterRefs);
          this.collectExprAllRefs(phi.nextVal, loopAndAfterRefs);
        }
        this.collectExprAllRefs(stmt.condition, loopAndAfterRefs);
        this.collectBlockAllRefs(stmt.body, loopAndAfterRefs);

        for (const phi of stmt.phis) countRoot(phi.initVal);
        for (const phi of stmt.phis) {
          addPreMatDeps(phi.initVal, preMat[i], loopAndAfterRefs, futureUnconditionalRefs, stmtCounts, false, visited);
        }
        // After Loop, its LCSSA exitIds become available on the stack
        for (const phi of stmt.phis) {
          avail.add(phi.exitId);
        }
      }
    }

    // Backward liveness pass knowing exact `availableBefore[i]` AND `preMat[i]`!
    // Resolve `liveOut` against end-of-block `avail` so values already materialized inside the block
    // do not force their consumed operands (like old loop phis) to stay artificially live!
    const liveAfter: Set<ValueId>[] = new Array(n);
    const liveBefore: Set<ValueId>[] = new Array(n);
    let live = new Set<ValueId>();
    for (const id of liveOut) {
      this.collectExprExternalRefs(id, avail, live);
    }

    for (let i = n - 1; i >= 0; i -= 1) {
      liveAfter[i] = new Set(live);
      const stmt = stmts[i];
      const availBefore = availableBefore[i];
      const availAfterPre = new Set<ValueId>(availBefore);
      this.addPreMatToAvail(preMat[i], availAfterPre);

      const needAfterPre = new Set<ValueId>();
      for (const id of live) {
        if (availAfterPre.has(id)) needAfterPre.add(id);
      }

      if (stmt.kind === 'Require') {
        this.collectExprExternalRefs(stmt.condition, availAfterPre, needAfterPre);
      } else if (stmt.kind === 'TimeCheck') {
        this.collectExprExternalRefs(stmt.value, availAfterPre, needAfterPre);
      } else if (stmt.kind === 'ParamSizeCheck') {
        needAfterPre.add(stmt.param);
      } else if (stmt.kind === 'Check') {
        if (!availAfterPre.has(stmt.value)) {
          this.collectExprExternalRefs(stmt.value, availAfterPre, needAfterPre);
        }
      } else if (stmt.kind === 'UserCallStmt') {
        for (const a of stmt.args) this.collectExprExternalRefs(a, availAfterPre, needAfterPre);
      } else if (stmt.kind === 'Return') {
        for (const v of stmt.values) this.collectExprExternalRefs(v, availAfterPre, needAfterPre);
      } else if (stmt.kind === 'Branch') {
        this.collectExprExternalRefs(stmt.condition, availAfterPre, needAfterPre);
        this.collectBlockExternalRefs(stmt.thenBlock, availAfterPre, needAfterPre);
        if (stmt.elseBlock) {
          this.collectBlockExternalRefs(stmt.elseBlock, availAfterPre, needAfterPre);
        }
        for (const phi of stmt.phis) {
          if (live.has(phi.id)) {
            this.collectExprExternalRefs(phi.thenVal, availAfterPre, needAfterPre);
            this.collectExprExternalRefs(phi.elseVal, availAfterPre, needAfterPre);
          }
        }
      } else if (stmt.kind === 'Loop') {
        for (const phi of stmt.phis) {
          this.collectExprExternalRefs(phi.initVal, availAfterPre, needAfterPre);
        }
        const insideAvail = new Set<ValueId>(availAfterPre);
        for (const phi of stmt.phis) insideAvail.add(phi.id);
        const loopInternalNeed = new Set<ValueId>();
        this.collectExprExternalRefs(stmt.condition, insideAvail, loopInternalNeed);
        this.collectBlockExternalRefs(stmt.body, insideAvail, loopInternalNeed);
        for (const phi of stmt.phis) {
          this.collectExprExternalRefs(phi.nextVal, insideAvail, loopInternalNeed);
        }
        for (const id of loopInternalNeed) {
          if (availAfterPre.has(id)) needAfterPre.add(id);
        }
      }

      const before = new Set<ValueId>();
      for (const id of needAfterPre) {
        if (availBefore.has(id)) before.add(id);
      }
      for (const mId of preMat[i]) {
        const mNode = this.values.get(mId);
        if (!mNode) continue;
        if (mNode.kind === 'SplitPart') {
          const splitNode = this.values.get(mNode.split);
          if (splitNode?.kind === 'Split') {
            this.collectExprExternalRefs(splitNode.input, availBefore, before);
            this.collectExprExternalRefs(splitNode.index, availBefore, before);
          }
        } else if (mNode.kind === 'CallPart') {
          const callNode = this.values.get(mNode.call);
          if (callNode?.kind === 'UserCall') {
            for (const a of callNode.args) this.collectExprExternalRefs(a, availBefore, before);
          }
        } else {
          for (const opId of getNodeOperands(mNode)) {
            this.collectExprExternalRefs(opId, availBefore, before);
          }
        }
      }

      liveBefore[i] = before;
      live = before;
    }

    return { preMat, liveAfter, liveBefore };
  }

  private addPreMatToAvail(ids: ValueId[], avail: Set<ValueId>): void {
    for (const mId of ids) {
      avail.add(mId);
      const mNode = this.values.get(mId);
      if (mNode?.kind === 'SplitPart') {
        const pair = this.splitParts.get(mNode.split);
        if (pair?.part0 !== undefined) avail.add(pair.part0);
        if (pair?.part1 !== undefined) avail.add(pair.part1);
      } else if (mNode?.kind === 'CallPart') {
        const map = this.callParts.get(mNode.call);
        if (map) {
          for (const pId of map.values()) avail.add(pId);
        }
      }
    }
  }

  private scheduleBlock(block: IRBlock, liveOut: Set<ValueId>, isTail: boolean, deferExitCleanup = false): void {
    const stmts = block.statements;
    if (stmts.length === 0) {
      this.queueLogs(block, undefined);
      if (isTail) {
        this.dropAllDead(new Set());
        this.pushOp(Op.OP_1, ANON);
      } else if (!deferExitCleanup) {
        const availNow = this.currentAvailableSet();
        const resolvedLiveOut = new Set<ValueId>();
        for (const id of liveOut) {
          this.collectExprExternalRefs(id, availNow, resolvedLiveOut);
        }
        this.dropAllDead(resolvedLiveOut);
      }
      return;
    }

    const { preMat, liveAfter, liveBefore } = this.planBlockMaterializations(stmts, liveOut, this.currentAvailableSet());
    const evaluatedInBlock = this.currentAvailableSet();

    // Per-arm dead constructor-param & shallow dead item elimination at block entry
    this.dropDeadAtBlockEntry(liveBefore[0], stmts);

    for (let i = 0; i < stmts.length; i += 1) {
      const stmt = stmts[i];
      const isLastStmt = i === stmts.length - 1;
      const afterSet = liveAfter[i];

      this.queueLogs(block, stmt);
      this.dropTopDeadItems(liveBefore[i]);

      if (preMat[i].length > 0) {
        const preMatAvail = new Set<ValueId>(evaluatedInBlock);
        this.addPreMatToAvail(preMat[i], preMatAvail);
        this.emitPreMaterializations(preMat[i], stmt, afterSet, preMatAvail);
        this.addPreMatToAvail(preMat[i], evaluatedInBlock);
      }

      const stmtLive = this.computeStmtAndAfterLive(stmt, afterSet, evaluatedInBlock);
      this.dropTopDeadItems(stmtLive);
      this.observeStack();

      if (stmt.kind === 'Require') {
        if (isTail && isLastStmt) {
          this.scheduleTailRequire(stmt);
        } else {
          this.withLocation(stmt.location, () => {
            this.evalStatementExpr(stmt.condition, afterSet);
            this.emitOp(Op.OP_VERIFY, 1, 0);
            this.requires.push({
              ip: this.lastIp,
              line: stmt.location?.location.start.line ?? 1,
              message: stmt.message,
            });
          });
        }
        continue;
      }

      if (stmt.kind === 'TimeCheck') {
        const emitTimeCheck = (): void => {
          this.withLocation(stmt.location, () => {
            this.evalStatementExpr(stmt.value, afterSet);
            const ops = compileTimeOp(stmt.timeOp);
            for (const op of ops) {
              if (op === Op.OP_DROP) this.emitOp(op, 1, 0);
              else this.appendRaw(op);
            }
            this.requires.push({
              // Subtract 1 from lastIp so the error matches OP_CHECK{LOCKTIME|SEQUENCE}VERIFY rather than OP_DROP
              ip: this.lastIp - 1,
              line: stmt.location?.location.start.line ?? 1,
              message: stmt.message,
            });
          });
        };
        if (stmt.isGuard) {
          this.tagged(SourceTagKind.LOCKTIME_GUARD, emitTimeCheck);
        } else {
          emitTimeCheck();
        }
        if (isTail && isLastStmt) {
          this.withLocation(this.fn.endLocation, () => {
            this.dropAllDead(new Set());
            this.pushOp(Op.OP_1, ANON);
          });
        }
        continue;
      }

      if (stmt.kind === 'ParamSizeCheck') {
        this.withLocation(stmt.location, () => {
          this.emitParamSizeCheckStandalone(stmt.param, stmt.bound, afterSet);
        });
        if (isTail && isLastStmt) {
          this.withLocation(this.fn.endLocation, () => {
            this.dropAllDead(new Set());
            this.pushOp(Op.OP_1, ANON);
          });
        }
        continue;
      }

      if (stmt.kind === 'Check') {
        if (!evaluatedInBlock.has(stmt.value) && !this.isOnMainStack(stmt.value)) {
          this.withLocation(stmt.location, () => {
            this.evalStatementExpr(stmt.value, afterSet);
            if (afterSet.has(stmt.value) && !this.isOnMainStack(stmt.value)) {
              this.mainStack[0] = stmt.value;
            } else {
              this.emitOp(Op.OP_DROP, 1, 0);
            }
          });
          evaluatedInBlock.add(stmt.value);
        }
        if (isTail && isLastStmt) {
          this.withLocation(this.fn.endLocation, () => {
            this.dropAllDead(new Set());
            this.pushOp(Op.OP_1, ANON);
          });
        }
        continue;
      }

      if (stmt.kind === 'UserCallStmt') {
        this.withLocation(stmt.location, () => {
          const reads = new Map<ValueId, number>();
          for (const a of stmt.args) this.mergeCounts(reads, this.countExprReads(a));
          for (let aIdx = 0; aIdx < stmt.args.length; aIdx += 1) {
            if (
              aIdx + 1 < stmt.args.length &&
              this.tryEvalValuePair(stmt.args[aIdx], stmt.args[aIdx + 1], reads, afterSet)
            ) {
              aIdx += 1;
            } else {
              this.evalValue(stmt.args[aIdx], reads, afterSet);
            }
          }
          this.emitGlobalCall(stmt.fnName, stmt.args.length, 0, stmt.location);
        });
        if (isTail && isLastStmt) {
          this.withLocation(this.fn.endLocation, () => {
            this.dropAllDead(new Set());
            this.pushOp(Op.OP_1, ANON);
          });
        }
        continue;
      }

      if (stmt.kind === 'Return') {
        this.withLocation(stmt.location, () => {
          this.scheduleReturn(stmt.values);
        });
        continue;
      }

      if (stmt.kind === 'Branch') {
        this.scheduleBranch(stmt, afterSet, isTail && isLastStmt);
        for (const phi of stmt.phis) evaluatedInBlock.add(phi.id);
        continue;
      }

      if (stmt.kind === 'Loop') {
        this.scheduleLoop(stmt, afterSet, isTail && isLastStmt);
        for (const phi of stmt.phis) evaluatedInBlock.add(phi.exitId);
        continue;
      }
    }

    this.queueLogs(block, undefined);

    if (!isTail) {
      if (!deferExitCleanup && (!this.fn.isGlobal || (this.fn.returnCount ?? 0) === 0 || liveOut.size > 0)) {
        const availNow = this.currentAvailableSet();
        const resolvedLiveOut = new Set<ValueId>();
        for (const id of liveOut) {
          this.collectExprExternalRefs(id, availNow, resolvedLiveOut);
        }
        this.dropAllDead(resolvedLiveOut);
      }
    }
  }

  // ---- Logs ----
  // A log is emitted at the first instruction where all its values have been evaluated. It only observes the stack, so
  // it does not change which instructions are generated.

  private queueLogs(block: IRBlock, before: IRStatement | undefined): void {
    this.observeStack();
    for (const { log } of (block.logs ?? []).filter((entry) => entry.before === before)) {
      const line = log.location?.location.start.line ?? 1;
      this.logScope.pending.push({ ip: this.nextIp, line, args: log.args.map((arg) => this.resolveLogArg(arg)) });
    }
    this.emitResolvedLogs();
  }

  private resolveLogArg(arg: IRLogArg): IRLogArg | LogData {
    if (arg.kind === 'literal') return arg.text;
    const node = this.values.get(arg.value);
    if (node?.kind === 'Const') return formatConstForLog(node.value, arg.type);
    const seen = this.logScope.lastSeen.get(arg.value);
    return seen ? { ...seen, type: arg.type } : arg;
  }

  private observeStack(): void {
    if (this.loggedValues.size === 0) return;
    // From bottom to top, so that the copy closest to the top is used
    for (let index = this.mainStack.length - 1; index >= 0; index -= 1) {
      this.observeValue(this.mainStack[index], index);
    }
  }

  private observeValue(id: ValueId, stackIndex: number): void {
    if (!this.loggedValues.has(id)) return;
    this.logScope.lastSeen.set(id, { stackIndex, ip: this.nextIp });
    this.emitResolvedLogs();
  }

  private emitResolvedLogs(): void {
    const { pending } = this.logScope;
    for (const log of pending) log.args = log.args.map((arg) => (isResolved(arg) ? arg : this.resolveLogArg(arg)));
    this.logScope.pending = pending.filter((log) => !log.args.every(isResolved));
    for (const { line, args } of pending) {
      if (args.every(isResolved)) this.logs.push({ ip: this.nextIp, line, data: args });
    }
  }

  private emitUnresolvedLogs(): void {
    for (const { ip, line, args } of this.logScope.pending) {
      this.logs.push({ ip, line, data: args.map((arg) => (isResolved(arg) ? arg : '<optimised out>')) });
    }
    this.logScope.pending = [];
  }

  // Instructions inside a branch or loop do not always run, so logs outside of it can't use what was observed inside
  private withLogScope(body: () => void): void {
    const outerScope = this.logScope;
    this.logScope = nestedLogScope(outerScope);
    try {
      body();
      this.emitUnresolvedLogs();
    } finally {
      this.logScope = outerScope;
    }
  }

  private scheduleReturn(returnVals: ValueId[]): void {
    const k = returnVals.length;
    if (k === 0) {
      this.dropAllDead(new Set());
      return;
    }

    // Target top-to-bottom stack order: [returnVals[k-1], ..., returnVals[0]]
    // Evaluate each return value in source order (0..k-1) so returnVals[k-1] lands on top!
    const reads = new Map<ValueId, number>();
    for (const v of returnVals) this.mergeCounts(reads, this.countExprReads(v));

    for (let i = 0; i < returnVals.length; i += 1) {
      if (i + 1 < returnVals.length && this.tryEvalValuePair(returnVals[i], returnVals[i + 1], reads, new Set())) {
        i += 1;
      } else {
        this.evalValue(returnVals[i], reads, new Set());
      }
    }

    // Drop any dead items remaining below the `k` return values
    const extraDead = this.mainStack.length - k;
    if (extraDead > 0) {
      const isDead = this.mainStack.map((_, idx) => idx >= k);
      this.dropDeadMask(isDead);
    }
  }

  private scheduleBranch(stmt: IRBranchStmt, afterSet: Set<ValueId>, isTailLast: boolean): void {
    if (this.pendingSizeChecks.size > 0) {
      const branchInnerRefs = new Set<ValueId>();
      this.collectBlockAllRefs(stmt.thenBlock, branchInnerRefs);
      if (stmt.elseBlock) this.collectBlockAllRefs(stmt.elseBlock, branchInnerRefs);
      for (const phi of stmt.phis) {
        this.collectExprAllRefs(phi.thenVal, branchInnerRefs);
        this.collectExprAllRefs(phi.elseVal, branchInnerRefs);
      }
      const condDirectRefs = new Set<ValueId>();
      this.collectExprExternalRefs(stmt.condition, this.currentAvailableSet(), condDirectRefs);
      this.flushPendingSizeChecks(branchInnerRefs, condDirectRefs);
    }

    const hasElse = stmt.elseBlock !== undefined;
    const tailBranch = isTailLast && hasElse;
    const livePhis = tailBranch ? [] : stmt.phis.filter((p) => afterSet.has(p.id));

    if (!hasElse) {
      // One-sided `if (cond) { thenBlock }`:
      // Ensure every live phi has a dedicated slot holding `phi.elseVal` BEFORE `OP_IF`!
      const phiSlotTokens = new Map<ValueId, ValueId>();
      const claimedSlots = new Set<number>();

      // First check which phis can reuse an existing mainStack slot holding `phi.elseVal`
      // (safe iff `phi.elseVal` is not needed as its original value after the branch)
      const needPushPhis: typeof livePhis = [];
      for (const phi of livePhis) {
        const existingIdx = this.mainStack.indexOf(phi.elseVal);
        if (existingIdx !== -1 && !claimedSlots.has(existingIdx) && !afterSet.has(phi.elseVal)) {
          claimedSlots.add(existingIdx);
        } else {
          needPushPhis.push(phi);
        }
      }

      // Compute what must survive through `cond`, `thenBlock`, `phis`, and `afterSet`
      const availNow = this.currentAvailableSet();
      const liveAfterCond = new Set<ValueId>(afterSet);
      this.collectBlockExternalRefs(stmt.thenBlock, availNow, liveAfterCond);
      for (const phi of livePhis) {
        this.collectExprExternalRefs(phi.thenVal, availNow, liveAfterCond);
        this.collectExprExternalRefs(phi.elseVal, availNow, liveAfterCond);
      }

      // Push dedicated slots for phis whose elseVal wasn't reusable in place
      if (needPushPhis.length > 0) {
        const pushReads = new Map<ValueId, number>();
        for (const phi of needPushPhis) this.mergeCounts(pushReads, this.countExprReads(phi.elseVal));
        const liveWhilePushing = new Set<ValueId>(liveAfterCond);
        this.collectExprExternalRefs(stmt.condition, availNow, liveWhilePushing);
        for (const phi of needPushPhis) {
          this.evalValue(phi.elseVal, pushReads, liveWhilePushing);
          const token = PHI_SLOT_BASE - phi.id;
          this.mainStack[0] = token;
          phiSlotTokens.set(phi.id, token);
        }
      }

      // Drop any dead items not needed in cond / then / after / phi slots BEFORE OP_IF
      const keepBeforeCond = new Set<ValueId>(liveAfterCond);
      const availWithTokens = this.currentAvailableSet();
      this.collectExprExternalRefs(stmt.condition, availWithTokens, keepBeforeCond);
      for (const tok of phiSlotTokens.values()) keepBeforeCond.add(tok);
      // Track reused phi slots by ValueId cleanly:
      const reusedElseValByPhi = new Map<ValueId, ValueId>();
      for (const phi of livePhis) {
        if (!phiSlotTokens.has(phi.id)) {
          reusedElseValByPhi.set(phi.id, phi.elseVal);
          keepBeforeCond.add(phi.elseVal);
        }
      }
      this.dropTopDeadItems(keepBeforeCond);
      // Drop any deeper ANON slots before OP_IF so both fallthrough and thenBlock have identical stack heights
      this.dropAllAnon();

      // Keep all surviving items needed on fallthrough (thenBlock + afterSet + phi slots)
      // intact while evaluating `stmt.condition` — do NOT force condition-only operands to stay live!
      const condLiveAfter = new Set<ValueId>(liveAfterCond);
      for (const tok of phiSlotTokens.values()) condLiveAfter.add(tok);
      for (const valId of reusedElseValByPhi.values()) condLiveAfter.add(valId);
      this.evalStatementExpr(stmt.condition, condLiveAfter);
      this.withLocation(stmt.ifLocation ?? stmt.location, () => {
        this.emitOp(Op.OP_IF, 1, 0);
      });

      const savedMain = [...this.mainStack];
      if (savedMain.includes(ANON)) {
        throw new Error('CashIR internal error: ANON slot remained on stack entering one-sided branch');
      }

      // Build exact target values & labels at end of `thenBlock` matching `savedMain` 1-to-1!
      const targetThenValues: ValueId[] = [];
      const targetExitLabels: ValueId[] = [];
      const claimedForExit = new Set<ValueId>();

      for (const slotVal of savedMain) {
        let matchedPhi: (typeof livePhis)[number] | undefined;
        for (const phi of livePhis) {
          if (claimedForExit.has(phi.id)) continue;
          const tok = phiSlotTokens.get(phi.id);
          if (tok !== undefined && slotVal === tok) {
            matchedPhi = phi;
            break;
          }
          if (tok === undefined && reusedElseValByPhi.get(phi.id) === slotVal) {
            matchedPhi = phi;
            break;
          }
        }
        if (matchedPhi) {
          claimedForExit.add(matchedPhi.id);
          targetThenValues.push(matchedPhi.thenVal);
          targetExitLabels.push(matchedPhi.id);
        } else {
          targetThenValues.push(slotVal);
          targetExitLabels.push(slotVal);
        }
      }

      const thenLiveOut = new Set<ValueId>(targetThenValues.filter((v) => v !== ANON));
      for (const phi of livePhis) {
        thenLiveOut.add(phi.thenVal);
      }

      this.controlFlowDepth += 1;
      try {
        this.withLogScope(() => {
          this.scheduleBlock(stmt.thenBlock, thenLiveOut, false, true);
          this.normalizeToValueList(targetThenValues, targetExitLabels);
        });
      } finally {
        this.controlFlowDepth -= 1;
      }

      this.appendRaw(Op.OP_ENDIF, stmt.endLocation ?? stmt.location);
      this.mainStack = [...targetExitLabels];

      if (isTailLast) {
        this.withLocation(this.fn.endLocation, () => {
          this.dropAllDead(new Set());
          this.pushOp(Op.OP_1, ANON);
        });
      }
      return;
    }

    // Two-sided `if (cond) { thenBlock } else { elseBlock }`
    const avail = this.currentAvailableSet();
    const liveAfterCond = new Set<ValueId>(afterSet);
    this.collectBlockExternalRefs(stmt.thenBlock, avail, liveAfterCond);
    this.collectBlockExternalRefs(stmt.elseBlock!, avail, liveAfterCond);
    for (const phi of livePhis) {
      this.collectExprExternalRefs(phi.thenVal, avail, liveAfterCond);
      this.collectExprExternalRefs(phi.elseVal, avail, liveAfterCond);
    }

    // Evict items dead in condition, both arms, phis, and afterSet ONCE before OP_IF
    // when doing so is strictly cheaper than dropping them separately in both arms!
    if (!tailBranch) {
      const liveBeforeCond = new Set<ValueId>(liveAfterCond);
      this.collectExprExternalRefs(stmt.condition, avail, liveBeforeCond);
      const deadMask = this.mainStack.map((id) => !liveBeforeCond.has(id));
      if (deadMask.some(Boolean)) {
        const prePlan = this.planDeadMask(deadMask);
        const minArmMask: boolean[] = [];
        for (let idx = 0; idx < this.mainStack.length; idx += 1) {
          const id = this.mainStack[idx];
          if (deadMask[idx]) {
            minArmMask.push(true);
          } else if (id !== ANON && afterSet.has(id)) {
            minArmMask.push(false);
          }
        }
        const minArmPlan = this.planDeadMask(minArmMask);
        if (prePlan.bytes < 2 * minArmPlan.bytes) {
          this.dropDeadMask(deadMask);
        }
      }
    }

    this.evalStatementExpr(stmt.condition, liveAfterCond);
    this.withLocation(stmt.ifLocation ?? stmt.location, () => {
      this.emitOp(Op.OP_IF, 1, 0);
    });

    const savedMain = [...this.mainStack];

    if (tailBranch) {
      this.controlFlowDepth += 1;
      try {
        this.withLogScope(() => this.scheduleBlock(stmt.thenBlock, new Set<ValueId>(), true));
        if (this.mainStack.length !== 1) {
          throw new Error(`CashIR internal error: tail branch then-arm exited with stack depth ${this.mainStack.length}`);
        }
        this.appendRaw(Op.OP_ELSE, stmt.elseLocation ?? stmt.location);
        this.mainStack = [...savedMain];
        this.withLogScope(() => this.scheduleBlock(stmt.elseBlock!, new Set<ValueId>(), true));
        if (this.mainStack.length !== 1) {
          throw new Error(`CashIR internal error: tail branch else-arm exited with stack depth ${this.mainStack.length}`);
        }
      } finally {
        this.controlFlowDepth -= 1;
      }
      this.appendRaw(Op.OP_ENDIF, stmt.endLocation ?? stmt.location);
      this.mainStack = [ANON];
      return;
    }

    const survivingOuter = savedMain.filter((id) => id !== ANON && afterSet.has(id));
    const exitLabels: ValueId[] = [...livePhis.map((p) => p.id), ...survivingOuter];
    const thenValues: ValueId[] = [...livePhis.map((p) => p.thenVal), ...survivingOuter];
    const elseValues: ValueId[] = [...livePhis.map((p) => p.elseVal), ...survivingOuter];

    const outerLogScope = this.logScope;
    const thenLogScope = nestedLogScope(outerLogScope);
    this.controlFlowDepth += 1;
    try {
      this.logScope = thenLogScope;
      const thenLiveOut = new Set<ValueId>(survivingOuter);
      for (const phi of livePhis) {
        thenLiveOut.add(phi.thenVal);
      }
      this.scheduleBlock(stmt.thenBlock, thenLiveOut, false, true);

      const thenNormInsertIdx = this.script.length;
      const thenExitMain = [...this.mainStack];
      const reqMark = this.requires.length;
      const logMark = this.logs.length;
      const tagMark = this.sourceTags.length;
      const inlineMark = this.inlineRanges.length;

      this.appendRaw(Op.OP_ELSE, stmt.elseLocation ?? stmt.location);
      this.mainStack = [...savedMain];
      this.logScope = nestedLogScope(outerLogScope);

      const elseLiveOut = new Set<ValueId>(survivingOuter);
      for (const phi of livePhis) {
        elseLiveOut.add(phi.elseVal);
      }
      this.scheduleBlock(stmt.elseBlock!, elseLiveOut, false, true);

      this.normalizeToValueList(elseValues, exitLabels);
      this.emitUnresolvedLogs();

      // Emit `then`-arm normalization temporarily at tail, then splice into `thenNormInsertIdx`
      const endOfElseScriptIdx = this.script.length;
      const endOfElseReq = this.requires.length;
      const endOfElseLog = this.logs.length;
      const endOfElseTag = this.sourceTags.length;
      const endOfElseInline = this.inlineRanges.length;

      this.mainStack = [...thenExitMain];
      this.logScope = thenLogScope;
      this.normalizeToValueList(thenValues, exitLabels);
      this.emitUnresolvedLogs();

      const thenNormLen = this.script.length - endOfElseScriptIdx;
      if (thenNormLen > 0) {
        const elseTotalLen = endOfElseScriptIdx - thenNormInsertIdx;
        const thenNormOps = this.script.splice(endOfElseScriptIdx, thenNormLen);
        const thenNormLocs = this.locationData.splice(endOfElseScriptIdx, thenNormLen);
        this.script.splice(thenNormInsertIdx, 0, ...thenNormOps);
        this.locationData.splice(thenNormInsertIdx, 0, ...thenNormLocs);

        // Shift else-block metadata by +thenNormLen and then-norm metadata by -elseTotalLen
        for (let idx = reqMark; idx < endOfElseReq; idx += 1) this.requires[idx].ip += thenNormLen;
        const thenNormRequires = this.requires.splice(endOfElseReq);
        for (const r of thenNormRequires) r.ip -= elseTotalLen;
        if (thenNormRequires.length > 0) this.requires.splice(reqMark, 0, ...thenNormRequires);

        // Logs can refer to instructions from before the `else` block, or from the part of the `then` block before the
        // normalization, and those do not move
        const insertIp = this.baseIp + thenNormInsertIdx;
        const endOfElseIp = this.baseIp + endOfElseScriptIdx;
        const moveElseIp = (ip: number): number => (ip > insertIp ? ip + thenNormLen : ip);
        const moveThenNormIp = (ip: number): number => (ip >= endOfElseIp ? ip - elseTotalLen : ip);

        const elseLogs = this.logs.slice(logMark, endOfElseLog).map((log) => mapLogIps(log, moveElseIp));
        this.logs.splice(logMark, elseLogs.length, ...elseLogs);
        const thenNormLogs = this.logs.splice(endOfElseLog).map((log) => mapLogIps(log, moveThenNormIp));
        if (thenNormLogs.length > 0) this.logs.splice(logMark, 0, ...thenNormLogs);

        for (let idx = tagMark; idx < endOfElseTag; idx += 1) {
          this.sourceTags[idx].startIndex += thenNormLen;
          this.sourceTags[idx].endIndex += thenNormLen;
        }
        const thenNormTags = this.sourceTags.splice(endOfElseTag);
        for (const t of thenNormTags) {
          t.startIndex -= elseTotalLen;
          t.endIndex -= elseTotalLen;
        }
        if (thenNormTags.length > 0) this.sourceTags.splice(tagMark, 0, ...thenNormTags);

        for (let idx = inlineMark; idx < endOfElseInline; idx += 1) {
          this.inlineRanges[idx].startIp += thenNormLen;
          this.inlineRanges[idx].endIp += thenNormLen;
        }
        const thenNormInlines = this.inlineRanges.splice(endOfElseInline);
        for (const ir of thenNormInlines) {
          ir.startIp -= elseTotalLen;
          ir.endIp -= elseTotalLen;
        }
        if (thenNormInlines.length > 0) this.inlineRanges.splice(inlineMark, 0, ...thenNormInlines);
      }
    } finally {
      this.controlFlowDepth -= 1;
      this.logScope = outerLogScope;
    }

    this.appendRaw(Op.OP_ENDIF, stmt.endLocation ?? stmt.location);
    this.mainStack = [...exitLabels];
  }

  private scheduleLoop(stmt: IRLoopStmt, afterSet: Set<ValueId>, isTailLast: boolean): void {
    if (this.pendingSizeChecks.size > 0) {
      const loopRefs = new Set<ValueId>();
      this.collectStmtAllRefs(stmt, loopRefs);
      this.flushPendingSizeChecks(loopRefs);
    }

    // Order loop phis so the phi referenced in `stmt.condition` (e.g. loop counter `i`/`k`)
    // is placed at index 0 (TOP of stack) for cheap OP_DUP / OP_1ADD!
    const condRefs = new Set<ValueId>();
    this.collectExprAllRefs(stmt.condition, condRefs);
    const orderedPhis = [...stmt.phis].sort((a, b) => {
      const aInCond = condRefs.has(a.id) || condRefs.has(a.nextVal) ? 1 : 0;
      const bInCond = condRefs.has(b.id) || condRefs.has(b.nextVal) ? 1 : 0;
      if (aInCond !== bInCond) return bInCond - aInCond;
      return a.id - b.id;
    });

    // Determine which current mainStack items must stay live across the loop (outer invariants + afterSet)
    const availBefore = this.currentAvailableSet();
    const insideAvail = new Set<ValueId>(availBefore);
    for (const p of orderedPhis) insideAvail.add(p.id);

    const loopOuterNeed = new Set<ValueId>();
    this.collectExprExternalRefs(stmt.condition, insideAvail, loopOuterNeed);
    this.collectBlockExternalRefs(stmt.body, insideAvail, loopOuterNeed);
    for (const p of orderedPhis) {
      this.collectExprExternalRefs(p.nextVal, insideAvail, loopOuterNeed);
    }

    const outerLive: ValueId[] = [];
    for (const id of this.mainStack) {
      if (id === ANON) continue;
      if (loopOuterNeed.has(id) || afterSet.has(id)) {
        outerLive.push(id);
      }
    }

    this.scheduleLoopWithLayout(stmt, orderedPhis, outerLive, afterSet, isTailLast);
  }

  // The condition of a do..while loop is evaluated after the loop variables are updated. If it uses values from before
  // the update (or values that only exist in the loop body), it has to be evaluated together with the updated values.
  private doWhileConditionNeedsOldValues(stmt: IRLoopStmt, outerLive: ValueId[]): boolean {
    if (stmt.loopKind !== 'doWhile') return false;
    const availableAfterUpdate = new Set<ValueId>([...stmt.phis.map((phi) => phi.nextVal), ...outerLive]);
    const conditionRefs = new Set<ValueId>();
    this.collectExprExternalRefs(stmt.condition, availableAfterUpdate, conditionRefs);
    return [...conditionRefs].some((id) => !availableAfterUpdate.has(id));
  }

  private scheduleLoopWithLayout(
    stmt: IRLoopStmt,
    phis: IRLoopPhi[],
    outerLive: ValueId[],
    afterSet: Set<ValueId>,
    isTailLast: boolean,
  ): void {
    // Normalize the stack right before OP_BEGIN
    const entryValues = [...phis.map((phi) => phi.initVal), ...outerLive];
    const headerLabels = [...phis.map((phi) => phi.id), ...outerLive];
    this.normalizeToValueList(entryValues, headerLabels);

    const loopHeaderStack = [...this.mainStack];
    const loopHeaderSet = new Set<ValueId>(loopHeaderStack.filter((id) => id !== ANON));

    const carriesCondition = this.doWhileConditionNeedsOldValues(stmt, outerLive);

    this.appendRaw(Op.OP_BEGIN, stmt.location);

    this.controlFlowDepth += 1;
    try {
      const updateLoopPhis = (forDoWhile: boolean): void => {
        const carriedValues = carriesCondition ? [stmt.condition] : [];
        const nextValues = [...carriedValues, ...phis.map((phi) => phi.nextVal), ...outerLive];
        const nextLabels = forDoWhile ? nextValues : loopHeaderStack;
        this.normalizeToValueList(nextValues, nextLabels);
      };

      const bodyLiveOut = new Set<ValueId>(outerLive);
      for (const p of phis) {
        bodyLiveOut.add(p.nextVal);
      }
      if (carriesCondition) bodyLiveOut.add(stmt.condition);

      const scheduleLoopBodyAndUpdate = (forDoWhile: boolean): void => {
        this.scheduleBlock(stmt.body, bodyLiveOut, false);
        updateLoopPhis(forDoWhile);
      };

      this.withLogScope(() => {
        if (stmt.loopKind === 'while') {
          // Evaluate loop condition while keeping ALL loopHeaderStack items intact!
          this.evalStatementExpr(stmt.condition, loopHeaderSet);

          this.withLocation(stmt.bodyLocation ?? stmt.location, () => {
            this.emitOp(Op.OP_IF, 1, 0);
          });

          scheduleLoopBodyAndUpdate(false);

          const condEndLoc = stmt.bodyEndLocation ?? stmt.endLocation ?? stmt.location;
          this.tagged(SourceTagKind.LOOP_CONDITION, () => {
            this.withLocation(condEndLoc, () => {
              this.pushOp(Op.OP_0, ANON);
              this.appendRaw(Op.OP_ELSE, condEndLoc);
              this.mainStack = [...loopHeaderStack];
              this.pushOp(Op.OP_1, ANON);
              this.appendRaw(Op.OP_ENDIF, condEndLoc);
            });
            this.withLocation(stmt.endLocation ?? stmt.location, () => {
              this.emitOp(Op.OP_UNTIL, 1, 0);
            });
          });
        } else {
          // do..while loop: body runs first, updates phi slots to nextVal, then condition runs!
          scheduleLoopBodyAndUpdate(true);

          if (!carriesCondition) {
            const keepForLoop = new Set<ValueId>(this.mainStack.filter((id) => id !== ANON));
            this.evalStatementExpr(stmt.condition, keepForLoop);
          }
          this.withLocation(stmt.endLocation ?? stmt.location, () => {
            this.emitOp(Op.OP_NOT, 1, 1);
            this.emitOp(Op.OP_UNTIL, 1, 0);
          });
        }
      });
    } finally {
      this.controlFlowDepth -= 1;
    }

    // Zero-cost LCSSA slot rename on loop exit: phi.id -> phi.exitId
    this.mainStack = [...phis.map((p) => p.exitId), ...outerLive];
    if (!isTailLast) this.dropAllDead(afterSet);

    if (isTailLast) {
      this.dropAllDead(new Set());
      this.pushOp(Op.OP_1, ANON);
    }
  }

  /**
   * Transforms `this.mainStack` so that it has EXACTLY length `targetValues.length`,
   * slot `i` holds the runtime value of `targetValues[i]`, and labels it `targetLabels[i]`.
   * Preserves matching bottom suffixes with zero stack ops!
   */
  private normalizeToValueList(targetValues: ValueId[], targetLabels: ValueId[]): void {
    // Pre-materialize any multi-output CallParts / SplitParts / shared matSet subexpressions
    // referenced by `targetValues` ONCE before evaluating individual slots!
    this.preMaterializeForRoots(targetValues);

    const m = targetValues.length;

    // 1. Count required copies of each ValueId
    const reqCounts = new Map<ValueId, number>();
    for (const v of targetValues) {
      reqCounts.set(v, (reqCounts.get(v) ?? 0) + 1);
    }

    // 2. Count current copies on mainStack
    const haveCounts = new Map<ValueId, number>();
    for (const v of this.mainStack) {
      haveCounts.set(v, (haveCounts.get(v) ?? 0) + 1);
    }

    // 3. Evaluate any targetValue that has fewer copies on mainStack than required
    // (Evaluate in reverse target order so newly created values are closer to their target positions!)
    const neededEval: ValueId[] = [];
    const plannedHave = new Map(haveCounts);
    for (let i = m - 1; i >= 0; i -= 1) {
      const v = targetValues[i];
      const cur = plannedHave.get(v) ?? 0;
      if (cur < (reqCounts.get(v) ?? 0)) {
        neededEval.push(v);
        plannedHave.set(v, cur + 1);
      }
    }

    if (neededEval.length > 0) {
      // Evict dead items BEFORE pushing `neededEval` when doing so either shrinks
      // shallow indices (0..2 -> 1-byte ops) or avoids burying dead items under new pushes.
      // Defer deep dead items (idx >= 3, within 1-byte push range) that sit below eval-only
      // values which `neededEval` itself will consume via ROLL, so they float up for free!
      const availNow = this.currentAvailableSet();
      const targetSet = new Set<ValueId>(targetValues);
      const needForEval = new Set<ValueId>(targetValues);
      for (const v of neededEval) {
        if (!this.mainStack.includes(v)) {
          this.collectExprExternalRefs(v, availNow, needForEval);
        }
      }
      const preDropMask = new Array<boolean>(this.mainStack.length).fill(false);
      let seenEvalOnly = false;
      let keptAbove = 0;
      const smallStack = this.mainStack.length <= 16;
      for (let idx = 0; idx < this.mainStack.length; idx += 1) {
        const id = this.mainStack[idx];
        if (!needForEval.has(id)) {
          if (!seenEvalOnly || keptAbove <= 2 || !smallStack) {
            preDropMask[idx] = true;
          }
        } else {
          if (!targetSet.has(id)) seenEvalOnly = true;
          keptAbove += 1;
        }
      }
      this.dropDeadMask(preDropMask);

      const evalReads = new Map<ValueId, number>();
      for (const v of neededEval) this.mergeCounts(evalReads, this.countExprReads(v));
      const keepSet = new Set<ValueId>(targetValues);

      for (const v of neededEval) {
        // Compute remaining values we still need to keep
        const curLive = new Set<ValueId>(keepSet);
        const alreadyOnStack = this.mainStack.indexOf(v);
        if (alreadyOnStack !== -1) {
          // Need an extra copy of an item already on mainStack
          this.pickIndex(alreadyOnStack);
          this.mainStack[0] = v;
        } else {
          this.evalValue(v, evalReads, curLive);
          this.mainStack[0] = v;
        }
      }
    }

    // 4. Drop dead or surplus items from mainStack, preferring to keep copies near the bottom
    //    when they already match the bottom of `targetValues`!
    if (this.mainStack.length > m) {
      const remainingReq = new Map(reqCounts);
      const isDead = new Array<boolean>(this.mainStack.length).fill(true);
      for (let idx = this.mainStack.length - 1; idx >= 0; idx -= 1) {
        const v = this.mainStack[idx];
        const rem = remainingReq.get(v) ?? 0;
        if (rem > 0) {
          isDead[idx] = false;
          remainingReq.set(v, rem - 1);
        }
      }
      this.dropDeadMask(isDead);
    }

    if (this.mainStack.length !== m) {
      throw new Error(
        `CashIR internal error: normalizeToValueList stack length mismatch (expected ${m}, got ${this.mainStack.length})`,
      );
    }

    // 5. Permute mainStack to match `targetValues`, skipping any already-aligned bottom suffix!
    let bottomMatch = 0;
    while (bottomMatch < m && this.mainStack[m - 1 - bottomMatch] === targetValues[m - 1 - bottomMatch]) {
      bottomMatch += 1;
    }

    const prefixLen = m - bottomMatch;
    if (prefixLen === 2 && this.mainStack[0] === targetValues[1] && this.mainStack[1] === targetValues[0]) {
      this.emitSwap();
    } else if (prefixLen === 3) {
      const [s0, s1, s2] = this.mainStack;
      const [t0, t1, t2] = targetValues;
      if (s1 === t0 && s0 === t1 && s2 === t2) {
        this.emitSwap();
      } else if (s2 === t0 && s0 === t1 && s1 === t2) {
        this.rollIndex(2);
      } else if (s0 === t0 && s2 === t1 && s1 === t2) {
        this.rollIndex(2);
        this.emitSwap();
      } else if (s2 === t0 && s1 === t1 && s0 === t2) {
        this.emitSwap();
        this.rollIndex(2);
      } else if (s1 === t0 && s2 === t1 && s0 === t2) {
        this.rollIndex(2);
        this.rollIndex(2);
      }
    } else if (prefixLen > 3) {
      // Minimal-roll permutation: pin the longest suffix of `targetValues[0..prefixLen-1]`
      // that already appears as a subsequence of `mainStack[0..prefixLen-1]`, and only roll
      // the remaining elements to the top in reverse target order!
      const pinned = new Array<boolean>(prefixLen).fill(false);
      let stackCursor = prefixLen - 1;
      let suffixStart = prefixLen;
      for (let ti = prefixLen - 1; ti >= 0; ti -= 1) {
        const want = targetValues[ti];
        let matchIdx = -1;
        for (let si = stackCursor; si >= 0; si -= 1) {
          if (this.mainStack[si] === want) {
            matchIdx = si;
            break;
          }
        }
        if (matchIdx === -1) break;
        pinned[matchIdx] = true;
        stackCursor = matchIdx - 1;
        suffixStart = ti;
      }

      for (let ti = suffixStart - 1; ti >= 0; ti -= 1) {
        const want = targetValues[ti];
        let foundIdx = -1;
        for (let k = 0; k < prefixLen; k += 1) {
          if (!pinned[k] && this.mainStack[k] === want) {
            foundIdx = k;
            break;
          }
        }
        if (foundIdx === -1) {
          throw new Error(`CashIR internal error: value ${want} missing during stack normalization`);
        }
        if (foundIdx > 0) {
          this.rollIndex(foundIdx);
          pinned.splice(foundIdx, 1);
          pinned.unshift(true);
        } else {
          pinned[0] = true;
        }
      }
    }

    // 6. Relabel to targetLabels
    this.mainStack = [...targetLabels];
  }

  private preMaterializeForRoots(roots: ValueId[]): void {
    const avail = this.currentAvailableSet();
    const counts = new Map<ValueId, number>();
    const countWalk = (id: ValueId, seen = new Set<ValueId>()): void => {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      if (avail.has(id) || seen.has(id)) return;
      seen.add(id);
      const node = this.values.get(id);
      if (!node) return;
      for (const opId of getNodeOperands(node)) countWalk(opId, seen);
    };
    for (const r of roots) countWalk(r);

    const toMat: ValueId[] = [];
    const visited = new Set<ValueId>();
    const collect = (id: ValueId): void => {
      if (avail.has(id) || visited.has(id)) return;
      visited.add(id);
      const node = this.values.get(id);
      if (!node || node.kind === 'Param' || node.kind === 'Phi') return;

      if (node.kind === 'CallPart') {
        const callNode = this.values.get(node.call);
        if (callNode?.kind === 'UserCall') {
          for (const a of callNode.args) collect(a);
          toMat.push(id);
          const partMap = this.callParts.get(node.call);
          if (partMap) {
            for (const pId of partMap.values()) avail.add(pId);
          } else {
            avail.add(id);
          }
        }
        return;
      }

      if (node.kind === 'SplitPart') {
        const pair = this.splitParts.get(node.split);
        const sibling = pair ? (node.part === 0 ? pair.part1 : pair.part0) : undefined;
        const siblingNeeded = sibling !== undefined && !avail.has(sibling) && (counts.get(sibling) ?? 0) > 0;
        const selfMulti = this.matSet.has(id) && (counts.get(id) ?? 0) >= 2;
        const splitNode = this.values.get(node.split);
        if (splitNode?.kind === 'Split') {
          collect(splitNode.input);
          collect(splitNode.index);
        }
        if (siblingNeeded || selfMulti) {
          toMat.push(id);
          avail.add(id);
          if (sibling !== undefined && siblingNeeded) avail.add(sibling);
        }
        return;
      }

      for (const opId of getNodeOperands(node)) collect(opId);
      if (this.matSet.has(id) && (counts.get(id) ?? 0) >= 2) {
        toMat.push(id);
        avail.add(id);
      }
    };

    for (const r of roots) collect(r);
    if (toMat.length === 0) return;

    const syntheticReturn: IRStatement = { kind: 'Return', values: roots };
    this.emitPreMaterializations(toMat, syntheticReturn, new Set(roots));
  }

  private emitPreMaterializations(
    ids: ValueId[],
    stmt: IRStatement,
    afterSet: Set<ValueId>,
    evaluatedAfterPre?: Set<ValueId>,
  ): void {
    const n = ids.length;
    const availAfter = this.currentAvailableSet();
    this.addPreMatToAvail(ids, availAfter);

    const liveAfterPre: Set<ValueId>[] = new Array(n);
    let live = this.computeStmtAndAfterLiveWithAvail(stmt, afterSet, availAfter, evaluatedAfterPre ?? availAfter);

    for (let k = n - 1; k >= 0; k -= 1) {
      liveAfterPre[k] = new Set(live);
      const mId = ids[k];
      const mNode = this.values.get(mId);
      if (!mNode) continue;

      const availBeforeK = this.currentAvailableSet();
      this.addPreMatToAvail(ids.slice(0, k), availBeforeK);

      const nextLive = new Set<ValueId>();
      for (const id of live) {
        if (availBeforeK.has(id)) nextLive.add(id);
      }
      if (mNode.kind === 'SplitPart') {
        const splitNode = this.values.get(mNode.split);
        if (splitNode?.kind === 'Split') {
          this.collectExprExternalRefs(splitNode.input, availBeforeK, nextLive);
          this.collectExprExternalRefs(splitNode.index, availBeforeK, nextLive);
        }
      } else if (mNode.kind === 'CallPart') {
        const callNode = this.values.get(mNode.call);
        if (callNode?.kind === 'UserCall') {
          for (const a of callNode.args) this.collectExprExternalRefs(a, availBeforeK, nextLive);
        }
      } else {
        for (const opId of getNodeOperands(mNode)) {
          this.collectExprExternalRefs(opId, availBeforeK, nextLive);
        }
      }
      live = nextLive;
    }

    for (let k = 0; k < n; k += 1) {
      const id = ids[k];
      if (this.isOnMainStack(id)) continue;
      const node = this.values.get(id);
      if (!node) continue;

      if (node.kind === 'SplitPart') {
        const splitNode = this.values.get(node.split);
        if (!splitNode || splitNode.kind !== 'Split') continue;
        const pair = this.splitParts.get(node.split);
        const leftId = pair?.part0;
        const rightId = pair?.part1;
        const leftNeeded = leftId !== undefined && liveAfterPre[k].has(leftId);
        const rightNeeded = rightId !== undefined && liveAfterPre[k].has(rightId);

        const reads = this.countExprReads(splitNode.input);
        this.mergeCounts(reads, this.countExprReads(splitNode.index));
        this.evalValuePair(splitNode.input, splitNode.index, reads, liveAfterPre[k]);
        this.withLocation(splitNode.location, () => this.emitOp(Op.OP_SPLIT, 2, 2));
        this.mainStack[0] = rightId ?? ANON;
        this.mainStack[1] = leftId ?? ANON;

        if (!rightNeeded && leftNeeded) {
          this.emitOp(Op.OP_DROP, 1, 0);
        } else if (!leftNeeded && rightNeeded) {
          this.emitNip();
        } else if (!leftNeeded && !rightNeeded) {
          this.emitOp(Op.OP_2DROP, 2, 0);
        }
        continue;
      }

      if (node.kind === 'CallPart') {
        const callNode = this.values.get(node.call);
        if (!callNode || callNode.kind !== 'UserCall') continue;
        const retCount = callNode.returnTypes.length;
        const partMap = this.callParts.get(node.call);

        const reads = new Map<ValueId, number>();
        for (const a of callNode.args) this.mergeCounts(reads, this.countExprReads(a));
        for (let aIdx = 0; aIdx < callNode.args.length; aIdx += 1) {
          if (
            aIdx + 1 < callNode.args.length &&
            this.tryEvalValuePair(callNode.args[aIdx], callNode.args[aIdx + 1], reads, liveAfterPre[k])
          ) {
            aIdx += 1;
          } else {
            this.evalValue(callNode.args[aIdx], reads, liveAfterPre[k]);
          }
        }
        this.emitGlobalCall(callNode.fnName, callNode.args.length, retCount, callNode.location);

        // Label the `retCount` pushed items: index 0 is part (retCount - 1), index (retCount - 1) is part 0
        for (let p = 0; p < retCount; p += 1) {
          const stackPos = retCount - 1 - p;
          const pId = partMap?.get(p);
          this.mainStack[stackPos] = pId !== undefined && liveAfterPre[k].has(pId) ? pId : ANON;
        }
        // Immediately clean any dead return values at the top of stack!
        this.dropTopDeadItems(liveAfterPre[k]);
        continue;
      }

      const reads = this.countNodeOperandReads(node);
      this.emitNodeComputation(node, reads, liveAfterPre[k]);
      this.mainStack[0] = id;
    }
  }

  private tryScheduleInlinedExprCall(
    node: IRUserCallNode,
    stmtReads: Map<ValueId, number>,
    liveAfterStmt: Set<ValueId>,
  ): boolean {
    const info = this.compiledGlobals.get(node.fnName);
    const inlineInfo = info?.inlineExprFn;
    if (!inlineInfo || node.returnTypes.length !== 1) return false;

    const { fn: calleeFn, returnVal, paramUseCounts } = inlineInfo;
    if (calleeFn.entryStack.length !== node.args.length) return false;

    // entryStack is top-to-bottom: [param[n-1], ..., param[0]]
    const paramToArg = new Map<ValueId, ValueId>();
    const argCount = node.args.length;
    for (let i = 0; i < argCount; i += 1) {
      const paramId = calleeFn.entryStack[argCount - 1 - i];
      const argId = node.args[i];
      paramToArg.set(paramId, argId);

      const uses = paramUseCounts.get(paramId) ?? 0;
      if (uses > 1) {
        const onMain = this.isOnMainStack(argId) && !this.pendingSizeChecks.has(argId);
        if (!onMain && !isCheapRecompute(argId, this.values)) {
          return false;
        }
      }
    }

    // Account for any extra reads of on-stack args used > 1 time inside the inlined expression
    for (const [paramId, uses] of paramUseCounts) {
      if (uses <= 1) continue;
      const argId = paramToArg.get(paramId)!;
      if (this.isOnMainStack(argId)) {
        stmtReads.set(argId, (stmtReads.get(argId) ?? 1) + (uses - 1));
      }
    }

    const callLoc = node.location ?? this.currentLoc;
    const instantiatedRoot = this.instantiateInlineExpr(calleeFn, returnVal, paramToArg, callLoc);

    this.withLocation(node.location, () => {
      const startIp = this.nextIp;
      this.evalValue(instantiatedRoot, stmtReads, liveAfterStmt);
      if (info.debugFrame && this.lastIp >= startIp) {
        this.inlineRanges.push({
          startIp,
          endIp: this.lastIp,
          frame: info.debugFrame,
          line: callLoc.location.start.line,
        });
      }
    });
    return true;
  }

  private instantiateInlineExpr(
    calleeFn: IRFunction,
    exprId: ValueId,
    paramToArg: Map<ValueId, ValueId>,
    callLoc: SingleLocationData,
  ): ValueId {
    const calleeNode = calleeFn.values.get(exprId);
    if (!calleeNode) {
      throw new Error(`CashIR internal error: missing node #${exprId} in inlined fn '${calleeFn.name}'`);
    }
    if (calleeNode.kind === 'Param') {
      return paramToArg.get(exprId)!;
    }
    const newId = this.nextTempId;
    this.nextTempId += 1;
    const mapped = replaceNodeOperands(calleeNode, (opId) =>
      this.instantiateInlineExpr(calleeFn, opId, paramToArg, callLoc),
    );
    this.values.set(newId, { ...mapped, id: newId, location: callLoc });
    return newId;
  }

  private emitGlobalCall(fnName: string, argCount: number, retCount: number, callLocation?: SingleLocationData): void {
    const info = this.compiledGlobals.get(fnName);
    if (!info) {
      throw new Error(`CashIR internal error: missing compiled global function '${fnName}'`);
    }
    this.withLocation(callLocation, () => {
      const startIp = this.nextIp;
      if (info.inlinedScript !== undefined) {
        this.emitOpSequence(info.inlinedScript, argCount, retCount);
        if (info.debugFrame) {
          this.inlineRanges.push({
            startIp,
            endIp: this.lastIp,
            frame: info.debugFrame,
            line: (callLocation ?? this.currentLoc).location.start.line,
          });
        }
      } else if (info.functionId !== undefined) {
        this.emitOpSequence([encodeInt(BigInt(info.functionId)), Op.OP_INVOKE], argCount, retCount);
      } else {
        throw new Error(`CashIR internal error: global function '${fnName}' has neither inlined script nor functionId`);
      }
    });
  }

  private computeStmtAndAfterLive(stmt: IRStatement, afterSet: Set<ValueId>, evaluated?: Set<ValueId>): Set<ValueId> {
    const avail = this.currentAvailableSet();
    return this.computeStmtAndAfterLiveWithAvail(stmt, afterSet, avail, evaluated ?? avail);
  }

  private computeStmtAndAfterLiveWithAvail(
    stmt: IRStatement,
    afterSet: Set<ValueId>,
    avail: Set<ValueId>,
    evaluated: Set<ValueId> = avail,
  ): Set<ValueId> {
    const out = new Set<ValueId>(afterSet);
    if (stmt.kind === 'Require') this.collectExprExternalRefs(stmt.condition, avail, out);
    else if (stmt.kind === 'TimeCheck') this.collectExprExternalRefs(stmt.value, avail, out);
    else if (stmt.kind === 'ParamSizeCheck') out.add(stmt.param);
    else if (stmt.kind === 'Check') {
      if (!evaluated.has(stmt.value)) {
        this.collectExprExternalRefs(stmt.value, avail, out);
      }
    } else if (stmt.kind === 'UserCallStmt') {
      for (const a of stmt.args) this.collectExprExternalRefs(a, avail, out);
    } else if (stmt.kind === 'Return') {
      for (const v of stmt.values) this.collectExprExternalRefs(v, avail, out);
    } else if (stmt.kind === 'Branch') {
      this.collectExprExternalRefs(stmt.condition, avail, out);
      this.collectBlockExternalRefs(stmt.thenBlock, avail, out);
      if (stmt.elseBlock) this.collectBlockExternalRefs(stmt.elseBlock, avail, out);
      for (const phi of stmt.phis) {
        if (afterSet.has(phi.id)) {
          this.collectExprExternalRefs(phi.thenVal, avail, out);
          this.collectExprExternalRefs(phi.elseVal, avail, out);
        }
      }
    } else if (stmt.kind === 'Loop') {
      for (const p of stmt.phis) this.collectExprExternalRefs(p.initVal, avail, out);
      const insideAvail = new Set<ValueId>(avail);
      for (const p of stmt.phis) insideAvail.add(p.id);
      const loopNeed = new Set<ValueId>();
      this.collectExprExternalRefs(stmt.condition, insideAvail, loopNeed);
      this.collectBlockExternalRefs(stmt.body, insideAvail, loopNeed);
      for (const p of stmt.phis) this.collectExprExternalRefs(p.nextVal, insideAvail, loopNeed);
      for (const id of loopNeed) {
        if (avail.has(id)) out.add(id);
      }
    }
    return out;
  }

  private scheduleTailRequire(stmt: IRRequireStmt): void {
    this.withLocation(stmt.location, () => {
      const startIdx = this.script.length;
      this.evalStatementExpr(stmt.condition, new Set<ValueId>());

      const remainingDead = this.mainStack.length - 1;
      const lastConditionIdx = this.lastIndexBeforeCleanup();
      // The SDK finds the failed `require` through the last instruction before the cleanup. If the condition was already
      // evaluated earlier, that instruction belongs to another statement, so then the check has to be explicit.
      const hasOwnInstruction = lastConditionIdx >= startIdx;
      if (remainingDead <= 3 && hasOwnInstruction) {
        this.locationData[lastConditionIdx] = this.currentLoc;
        this.requires.push({
          ip: this.baseIp + lastConditionIdx + 1,
          line: stmt.location?.location.start.line ?? 1,
          message: stmt.message,
        });
        for (let i = 0; i < remainingDead; i += 1) {
          this.emitNip();
        }
        return;
      }

      this.emitOp(Op.OP_VERIFY, 1, 0);
      this.requires.push({
        ip: this.lastIp,
        line: stmt.location?.location.start.line ?? 1,
        message: stmt.message,
      });
      this.dropAllDead(new Set());
      this.pushOp(Op.OP_1, ANON);
    });
  }

  private lastIndexBeforeCleanup(): number {
    let index = this.script.length - 1;
    while (index >= 0 && CLEANUP_OPCODES.includes(this.script[index] as Op)) index -= 1;
    return index;
  }

  private flushPendingSizeChecks(refs: Set<ValueId>, skip?: Set<ValueId>): void {
    for (const [paramId, bound] of [...this.pendingSizeChecks]) {
      if (!refs.has(paramId)) continue;
      if (skip?.has(paramId)) continue;
      this.pendingSizeChecks.delete(paramId);
      const idx = this.mainStack.indexOf(paramId);
      if (idx === -1) continue;
      const paramLoc = this.values.get(paramId)?.location ?? this.currentLoc;
      this.withLocation(paramLoc, () => {
        this.tagged(SourceTagKind.PARAMETER_VALIDATION, () => {
          if (idx > 0) this.rollIndex(idx);
          this.appendRaw(Op.OP_SIZE);
          this.appendRaw(encodeInt(BigInt(bound)));
          this.appendRaw(Op.OP_EQUALVERIFY);
        });
      });
    }
  }

  private emitParamSizeCheckStandalone(paramId: ValueId, bound: number, afterSet: Set<ValueId>): void {
    const idx = this.mainStack.indexOf(paramId);
    if (idx === -1) return;
    this.tagged(SourceTagKind.PARAMETER_VALIDATION, () => {
      if (idx > 0) this.rollIndex(idx);
      this.appendRaw(Op.OP_SIZE);
      this.appendRaw(encodeInt(BigInt(bound)));
      this.appendRaw(Op.OP_EQUALVERIFY);
      if (!afterSet.has(paramId)) {
        this.emitOp(Op.OP_DROP, 1, 0);
      }
    });
  }

  private evalStatementExpr(rootId: ValueId, liveAfterStmt: Set<ValueId>): void {
    const stmtReads = this.countExprReads(rootId);
    this.evalValue(rootId, stmtReads, liveAfterStmt);
  }

  private countExprReads(rootId: ValueId): Map<ValueId, number> {
    const counts = new Map<ValueId, number>();
    const avail = this.currentAvailableSet();
    const memo = new Map<ValueId, Map<ValueId, number>>();

    const walk = (id: ValueId): Map<ValueId, number> => {
      const cached = memo.get(id);
      if (cached) return cached;
      const res = new Map<ValueId, number>();
      if (avail.has(id)) {
        res.set(id, 1);
        memo.set(id, res);
        return res;
      }
      const node = this.values.get(id);
      if (!node) {
        memo.set(id, res);
        return res;
      }
      if (node.kind === 'SplitPart') {
        const splitNode = this.values.get(node.split);
        if (splitNode?.kind === 'Split') {
          this.mergeCounts(res, walk(splitNode.input));
          this.mergeCounts(res, walk(splitNode.index));
        }
        memo.set(id, res);
        return res;
      }
      if (node.kind === 'CallPart') {
        const callNode = this.values.get(node.call);
        if (callNode?.kind === 'UserCall') {
          for (const a of callNode.args) this.mergeCounts(res, walk(a));
        }
        memo.set(id, res);
        return res;
      }
      for (const opId of getNodeOperands(node)) {
        this.mergeCounts(res, walk(opId));
      }
      memo.set(id, res);
      return res;
    };

    this.mergeCounts(counts, walk(rootId));
    return counts;
  }

  private countNodeOperandReads(node: IRNode): Map<ValueId, number> {
    const counts = new Map<ValueId, number>();
    for (const opId of getNodeOperands(node)) {
      this.mergeCounts(counts, this.countExprReads(opId));
    }
    return counts;
  }

  private mergeCounts(target: Map<ValueId, number>, source: Map<ValueId, number>): void {
    for (const [k, v] of source) {
      target.set(k, (target.get(k) ?? 0) + v);
    }
  }

  private evalValuePair(a: ValueId, b: ValueId, stmtReads: Map<ValueId, number>, liveAfterStmt: Set<ValueId>): void {
    if (this.tryEvalValuePair(a, b, stmtReads, liveAfterStmt)) return;
    this.evalValue(a, stmtReads, liveAfterStmt);
    this.evalValue(b, stmtReads, liveAfterStmt);
  }

  /**
   * Emits a compact multi-stack fetch/shuffle op (`OP_2DUP`, `OP_2OVER`, `OP_2SWAP`,
   * `OP_2ROT`, `OP_TUCK`) when two adjacent operands `a` and `b` are already on `mainStack`
   * in a matching layout.
   */
  private tryEvalValuePair(a: ValueId, b: ValueId, stmtReads: Map<ValueId, number>, liveAfterStmt: Set<ValueId>): boolean {
    if (a === b) return false;
    const idxA = this.mainStack.indexOf(a);
    const idxB = this.mainStack.indexOf(b);
    if (idxA === -1 || idxB === -1) return false;
    if (this.pendingSizeChecks.has(a) || this.pendingSizeChecks.has(b)) return false;

    const remA = (stmtReads.get(a) ?? 1) - 1;
    const remB = (stmtReads.get(b) ?? 1) - 1;
    const keepA = remA > 0 || liveAfterStmt.has(a);
    const keepB = remB > 0 || liveAfterStmt.has(b);

    const consumeCounts = (): void => {
      stmtReads.set(a, Math.max(0, remA));
      stmtReads.set(b, Math.max(0, remB));
    };

    // Already aligned at [b, a, ...] as final-use rolls -> 0 ops!
    if (idxA === 1 && idxB === 0 && !keepA && !keepB) {
      consumeCounts();
      this.mainStack[0] = ANON;
      this.mainStack[1] = ANON;
      return true;
    }

    // Both kept
    if (keepA && keepB) {
      if (idxA === 1 && idxB === 0) {
        consumeCounts();
        this.appendRaw(Op.OP_2DUP);
        this.mainStack.unshift(ANON, ANON);
        return true;
      }
      if (idxA === 0 && idxB === 1) {
        consumeCounts();
        this.appendRaw(Op.OP_2DUP);
        this.appendRaw(Op.OP_SWAP);
        this.mainStack.unshift(ANON, ANON);
        return true;
      }
      if (idxA === 3 && idxB === 2) {
        consumeCounts();
        this.appendRaw(Op.OP_2OVER);
        this.mainStack.unshift(ANON, ANON);
        return true;
      }
      if (idxA === 2 && idxB === 3) {
        consumeCounts();
        this.appendRaw(Op.OP_2OVER);
        this.appendRaw(Op.OP_SWAP);
        this.mainStack.unshift(ANON, ANON);
        return true;
      }
    }

    // Both consumed
    if (!keepA && !keepB) {
      if (idxA === 3 && idxB === 2) {
        consumeCounts();
        this.appendRaw(Op.OP_2SWAP);
        const [s0, s1] = [this.mainStack[0], this.mainStack[1]];
        this.mainStack.splice(0, 4, ANON, ANON, s0, s1);
        return true;
      }
      if (idxA === 2 && idxB === 3) {
        consumeCounts();
        this.appendRaw(Op.OP_2SWAP);
        this.appendRaw(Op.OP_SWAP);
        const [s0, s1] = [this.mainStack[0], this.mainStack[1]];
        this.mainStack.splice(0, 4, ANON, ANON, s0, s1);
        return true;
      }
      if (idxA === 5 && idxB === 4) {
        consumeCounts();
        this.appendRaw(Op.OP_2ROT);
        const [s0, s1, s2, s3] = [this.mainStack[0], this.mainStack[1], this.mainStack[2], this.mainStack[3]];
        this.mainStack.splice(0, 6, ANON, ANON, s0, s1, s2, s3);
        return true;
      }
      if (idxA === 4 && idxB === 5) {
        consumeCounts();
        this.appendRaw(Op.OP_2ROT);
        this.appendRaw(Op.OP_SWAP);
        const [s0, s1, s2, s3] = [this.mainStack[0], this.mainStack[1], this.mainStack[2], this.mainStack[3]];
        this.mainStack.splice(0, 6, ANON, ANON, s0, s1, s2, s3);
        return true;
      }
    }

    return false;
  }

  private evalValue(id: ValueId, stmtReads: Map<ValueId, number>, liveAfterStmt: Set<ValueId>): void {
    this.moveOrComputeValue(id, stmtReads, liveAfterStmt);
    this.observeValue(id, 0);
  }

  private moveOrComputeValue(id: ValueId, stmtReads: Map<ValueId, number>, liveAfterStmt: Set<ValueId>): void {
    // 1. Already on mainStack?
    const mainIdx = this.mainStack.indexOf(id);
    if (mainIdx !== -1) {
      const rem = (stmtReads.get(id) ?? 1) - 1;
      stmtReads.set(id, Math.max(0, rem));
      const keepCopy = rem > 0 || liveAfterStmt.has(id);

      const pendingBound = this.pendingSizeChecks.get(id);
      if (pendingBound !== undefined) {
        if (this.controlFlowDepth > 0) {
          throw new Error(`CashIR internal error: pendingSizeCheck for value #${id} reached inside control flow`);
        }
        this.pendingSizeChecks.delete(id);
        const paramLoc = this.values.get(id)?.location ?? this.currentLoc;
        if (keepCopy) {
          this.pickIndex(mainIdx);
          this.tagged(SourceTagKind.PARAMETER_VALIDATION, () => {
            this.appendRaw(Op.OP_SIZE, paramLoc);
            this.appendRaw(encodeInt(BigInt(pendingBound)), paramLoc);
            this.appendRaw(Op.OP_EQUALVERIFY, paramLoc);
          });
        } else {
          if (mainIdx > 0) this.rollIndex(mainIdx);
          this.tagged(SourceTagKind.PARAMETER_VALIDATION, () => {
            this.appendRaw(Op.OP_SIZE, paramLoc);
            this.appendRaw(encodeInt(BigInt(pendingBound)), paramLoc);
            this.appendRaw(Op.OP_EQUALVERIFY, paramLoc);
          });
          this.mainStack[0] = ANON;
        }
        return;
      }

      if (keepCopy) {
        this.pickIndex(mainIdx);
      } else {
        this.rollIndex(mainIdx);
        this.mainStack[0] = ANON;
      }
      return;
    }

    // 2. Compute inline
    const node = this.values.get(id);
    if (!node) {
      throw new Error(`CashIR internal error: missing IR node ${id}`);
    }

    if (node.kind === 'SplitPart') {
      const splitNode = this.values.get(node.split);
      if (!splitNode || splitNode.kind !== 'Split') {
        throw new Error(`CashIR internal error: SplitPart ${id} references non-Split ${node.split}`);
      }
      this.evalValuePair(splitNode.input, splitNode.index, stmtReads, liveAfterStmt);
      this.withLocation(splitNode.location, () => this.emitOp(Op.OP_SPLIT, 2, 2));
      if (node.part === 0) {
        this.emitOp(Op.OP_DROP, 1, 0);
      } else {
        this.emitNip();
      }
      this.mainStack[0] = ANON;
      return;
    }

    if (node.kind === 'CallPart') {
      const callNode = this.values.get(node.call);
      if (!callNode || callNode.kind !== 'UserCall') {
        throw new Error(`CashIR internal error: CallPart ${id} references non-UserCall ${node.call}`);
      }
      for (const a of callNode.args) {
        this.evalValue(a, stmtReads, liveAfterStmt);
      }
      const retCount = callNode.returnTypes.length;
      this.emitGlobalCall(callNode.fnName, callNode.args.length, retCount, callNode.location);
      // Extract only `node.part` (at stack index retCount - 1 - node.part) and drop the other retCount - 1 items
      const targetPos = retCount - 1 - node.part;
      for (let d = 0; d < targetPos; d += 1) {
        this.emitOp(Op.OP_DROP, 1, 0);
      }
      for (let d = 0; d < node.part; d += 1) {
        this.emitNip();
      }
      this.mainStack[0] = ANON;
      return;
    }

    this.emitNodeComputation(node, stmtReads, liveAfterStmt);
  }

  private emitNodeComputation(node: IRNode, stmtReads: Map<ValueId, number>, liveAfterStmt: Set<ValueId>): void {
    this.withLocation(node.location, () => {
      this.emitNodeComputationInner(node, stmtReads, liveAfterStmt);
    });
  }

  private emitNodeComputationInner(node: IRNode, stmtReads: Map<ValueId, number>, liveAfterStmt: Set<ValueId>): void {
    switch (node.kind) {
      case 'Param':
        throw new Error(`CashIR internal error: Param ${node.paramName} not found on stack`);
      case 'Phi':
        throw new Error(`CashIR internal error: Phi ${node.varName} (#${node.id}) not found on stack`);

      case 'Const':
        this.pushOp(encodeConstValue(node.value), ANON);
        return;

      case 'Introspect': {
        if (isNullaryIntrospection(node.op)) {
          for (const op of compileNullaryOp(node.op)) {
            this.pushOp(op, ANON);
          }
          return;
        }
        this.evalValue(node.index!, stmtReads, liveAfterStmt);
        const ops = compileUnaryOp(node.op);
        this.emitOpSequence(ops, 1, 1);
        return;
      }

      case 'Unary': {
        this.evalValue(node.operand, stmtReads, liveAfterStmt);
        const ops = compileUnaryOp(node.op);
        this.emitOpSequence(ops, 1, 1);
        return;
      }

      case 'Cast': {
        this.evalValue(node.operand, stmtReads, liveAfterStmt);
        const ops = compileCast(node.from, node.to, node.isUnsafe);
        if (ops.length > 0) {
          this.emitOpSequence(ops, 1, 1);
        }
        return;
      }

      case 'Binary': {
        this.emitBinaryNode(node, stmtReads, liveAfterStmt);
        return;
      }

      case 'BuiltinCall': {
        if ((node.fn === GlobalFunction.MIN || node.fn === GlobalFunction.MAX) && node.args.length === 2) {
          const [a, b] = node.args;
          if (this.shouldFlipOperands(a, b, stmtReads, liveAfterStmt)) {
            this.evalValuePair(b, a, stmtReads, liveAfterStmt);
          } else {
            this.evalValuePair(a, b, stmtReads, liveAfterStmt);
          }
        } else {
          for (let aIdx = 0; aIdx < node.args.length; aIdx += 1) {
            if (
              aIdx + 1 < node.args.length &&
              this.tryEvalValuePair(node.args[aIdx], node.args[aIdx + 1], stmtReads, liveAfterStmt)
            ) {
              aIdx += 1;
            } else {
              this.evalValue(node.args[aIdx], stmtReads, liveAfterStmt);
            }
          }
        }
        const op = BUILTIN_OPS[node.fn];
        if (op === undefined) {
          throw new Error(`CashIR internal error: unsupported builtin ${node.fn}`);
        }
        this.emitOp(op, node.args.length, 1);
        return;
      }

      case 'MultiSig': {
        this.pushOp(encodeBool(false), ANON);
        for (const sigId of node.sigs) {
          this.evalValue(sigId, stmtReads, liveAfterStmt);
        }
        this.pushOp(encodeInt(BigInt(node.sigs.length)), ANON);
        for (const pkId of node.pubkeys) {
          this.evalValue(pkId, stmtReads, liveAfterStmt);
        }
        this.pushOp(encodeInt(BigInt(node.pubkeys.length)), ANON);
        this.emitOp(Op.OP_CHECKMULTISIG, node.sigs.length + node.pubkeys.length + 3, 1);
        return;
      }

      case 'UserCall': {
        if (this.tryScheduleInlinedExprCall(node, stmtReads, liveAfterStmt)) {
          return;
        }
        for (let aIdx = 0; aIdx < node.args.length; aIdx += 1) {
          if (
            aIdx + 1 < node.args.length &&
            this.tryEvalValuePair(node.args[aIdx], node.args[aIdx + 1], stmtReads, liveAfterStmt)
          ) {
            aIdx += 1;
          } else {
            this.evalValue(node.args[aIdx], stmtReads, liveAfterStmt);
          }
        }
        this.emitGlobalCall(node.fnName, node.args.length, node.returnTypes.length, node.location);
        return;
      }

      case 'LockingBytecode': {
        this.emitLockingBytecode(node, stmtReads, liveAfterStmt);
        return;
      }

      case 'Split':
      case 'SplitPart':
      case 'CallPart':
        throw new Error(`CashIR internal error: unexpected ${node.kind} in emitNodeComputation`);
    }
  }

  private emitBinaryNode(node: IRBinaryNode, stmtReads: Map<ValueId, number>, liveAfterStmt: Set<ValueId>): void {
    const canCommute = isCommutativeBinaryOp(node);
    const flippedOp = flippedComparisonOp(node.op);

    // Zero-op fast path: both operands of a commutative op are already at stack top [0, 1] as final-use rolls!
    if (
      canCommute &&
      node.left !== node.right &&
      this.mainStack.length >= 2 &&
      ((this.mainStack[0] === node.right && this.mainStack[1] === node.left) ||
        (this.mainStack[0] === node.left && this.mainStack[1] === node.right)) &&
      !this.pendingSizeChecks.has(node.left) &&
      !this.pendingSizeChecks.has(node.right) &&
      (stmtReads.get(node.left) ?? 1) === 1 &&
      !liveAfterStmt.has(node.left) &&
      (stmtReads.get(node.right) ?? 1) === 1 &&
      !liveAfterStmt.has(node.right)
    ) {
      stmtReads.set(node.left, 0);
      stmtReads.set(node.right, 0);
      const ops = compileBinaryOp(node.op, node.numeric);
      this.emitOpSequence(ops, 2, 1);
      return;
    }

    // Altstack-park fast path for non-commutative `left op right` (e.g. `a * b / c` on `[c, b, a]`):
    // When `right` sits at stack[0] as a final-use roll and `left` is a sub-expression reading
    // deeper items (without calling user functions or reading altstack items), parking `right` via
    // `OP_TOALTSTACK ... OP_FROMALTSTACK` avoids both the +1 depth tax across `left` AND the trailing `OP_SWAP`!
    if (
      !canCommute &&
      flippedOp === undefined &&
      this.mainStack.length >= 2 &&
      this.mainStack[0] === node.right &&
      !this.pendingSizeChecks.has(node.right) &&
      (stmtReads.get(node.right) ?? 1) === 1 &&
      !liveAfterStmt.has(node.right) &&
      this.mainStack.indexOf(node.left) === -1 &&
      this.shouldParkTopRightOnAlt(node.left, node.right, stmtReads, liveAfterStmt)
    ) {
      stmtReads.set(node.right, 0);
      this.pushToAlt();
      this.evalValue(node.left, stmtReads, liveAfterStmt);
      this.popFromAlt();
      const ops = compileBinaryOp(node.op, node.numeric);
      this.emitOpSequence(ops, 2, 1);
      return;
    }

    if (
      (canCommute || flippedOp !== undefined) &&
      this.shouldFlipOperands(node.left, node.right, stmtReads, liveAfterStmt)
    ) {
      this.evalValuePair(node.right, node.left, stmtReads, liveAfterStmt);
      const effectiveOp = canCommute ? node.op : flippedOp!;
      const ops = compileBinaryOp(effectiveOp, node.numeric);
      this.emitOpSequence(ops, 2, 1);
      return;
    }

    this.evalValuePair(node.left, node.right, stmtReads, liveAfterStmt);
    const ops = compileBinaryOp(node.op, node.numeric);
    this.emitOpSequence(ops, 2, 1);
  }

  private shouldParkTopRightOnAlt(
    leftId: ValueId,
    rightId: ValueId,
    stmtReads: Map<ValueId, number>,
    liveAfterStmt: Set<ValueId>,
  ): boolean {
    const leftReads = this.countExprReads(leftId);
    if (leftReads.size === 0 || leftReads.has(rightId)) return false;
    if (this.exprContainsUserCall(leftId)) return false;

    // Special case: `left` is a binary op whose two direct operands are mainStack[1] and mainStack[2]
    // as final-use rolls (e.g. `(a * b) / c` on `[c, b, a]` -> `OP_TOALTSTACK OP_MUL OP_FROMALTSTACK OP_DIV`).
    const leftNode = this.values.get(leftId);
    if (
      leftNode?.kind === 'Binary' &&
      this.mainStack.length >= 3 &&
      leftNode.left !== leftNode.right &&
      (stmtReads.get(leftNode.left) ?? 1) === 1 &&
      !liveAfterStmt.has(leftNode.left) &&
      (stmtReads.get(leftNode.right) ?? 1) === 1 &&
      !liveAfterStmt.has(leftNode.right)
    ) {
      const topTwo =
        (this.mainStack[1] === leftNode.right && this.mainStack[2] === leftNode.left) ||
        (isCommutativeBinaryOp(leftNode) && this.mainStack[1] === leftNode.left && this.mainStack[2] === leftNode.right);
      if (topTwo) return true;
    }

    let costWithoutPark = 1; // trailing OP_SWAP to bring `right` above `left`'s result
    let costWithPark = 2; // OP_TOALTSTACK + OP_FROMALTSTACK
    for (const [vid, cnt] of leftReads) {
      const idx = this.mainStack.indexOf(vid);
      if (idx <= 0) continue;
      const totalAfter = (stmtReads.get(vid) ?? cnt) - cnt;
      const lastRoll = totalAfter <= 0 && !liveAfterStmt.has(vid);
      const beforeCost =
        cnt > 1 ? (cnt - 1) * accessCost(idx, false) + accessCost(idx, lastRoll) : accessCost(idx, lastRoll);
      const afterCost =
        cnt > 1 ? (cnt - 1) * accessCost(idx - 1, false) + accessCost(idx - 1, lastRoll) : accessCost(idx - 1, lastRoll);
      costWithoutPark += beforeCost;
      costWithPark += afterCost;
    }
    return costWithPark < costWithoutPark;
  }

  private exprContainsUserCall(rootId: ValueId, visited = new Set<ValueId>()): boolean {
    if (visited.has(rootId)) return false;
    visited.add(rootId);
    const node = this.values.get(rootId);
    if (!node) return false;
    if (node.kind === 'UserCall' || node.kind === 'CallPart') return true;
    for (const opId of getNodeOperands(node)) {
      if (this.exprContainsUserCall(opId, visited)) return true;
    }
    return false;
  }

  /**
   * Sethi-Ullman / stack-depth-aware operand ordering for commutative & flippable binary ops:
   * - Simulates exact stack access cost for both direct stack operands AND complex subtrees.
   * - Prefers evaluating the operand that reads/consumes stack items FIRST so a pure leaf
   *   (like `tx.outputs[1].nftCommitment` or a constant) does not sit on the stack and add +1
   *   depth tax to every roll/pick inside the other operand!
   */
  private shouldFlipOperands(
    leftId: ValueId,
    rightId: ValueId,
    stmtReads: Map<ValueId, number>,
    liveAfterStmt: Set<ValueId>,
  ): boolean {
    const leftReads = this.countExprReads(leftId);
    const rightReads = this.countExprReads(rightId);

    const simulateOrder = (
      firstId: ValueId,
      secondId: ValueId,
      firstMap: Map<ValueId, number>,
      secondMap: Map<ValueId, number>,
    ): number => {
      // Estimate stack fetch cost of `first` at depth +0, and `second` after `first` completes
      let cost = 0;
      let netDepthChange = 1; // pushing first's result adds +1 unless rolls remove items

      const firstIdx = this.mainStack.indexOf(firstId);
      if (firstIdx !== -1) {
        const isRoll = (stmtReads.get(firstId) ?? 1) <= 1 && !liveAfterStmt.has(firstId);
        cost += accessCost(firstIdx, isRoll);
        if (isRoll) netDepthChange = 0;
      } else {
        for (const [vid, cnt] of firstMap) {
          const idx = this.mainStack.indexOf(vid);
          if (idx === -1) continue;
          const totalAfterFirst = (stmtReads.get(vid) ?? cnt) - cnt;
          const lastRoll = totalAfterFirst <= 0 && !liveAfterStmt.has(vid);
          cost += cnt > 1 ? (cnt - 1) * accessCost(idx, false) + accessCost(idx, lastRoll) : accessCost(idx, lastRoll);
          if (lastRoll) netDepthChange -= 1;
        }
      }

      // Now score `second` at shifted depth `idx + netDepthChange`
      const secondIdx = this.mainStack.indexOf(secondId);
      if (secondIdx !== -1) {
        let adjIdx = secondIdx + netDepthChange;
        if (firstIdx !== -1 && netDepthChange === 0 && secondIdx < firstIdx) {
          adjIdx = secondIdx + 1;
        }
        adjIdx = Math.max(0, adjIdx);
        const isRoll = firstId !== secondId && (stmtReads.get(secondId) ?? 1) <= 1 && !liveAfterStmt.has(secondId);
        cost += accessCost(adjIdx, isRoll);
        // Multi-stack fetch/shuffle bonuses matching `tryEvalValuePair`:
        if (firstId !== secondId) {
          // OP_2DUP: (1, 0) both kept -> 1B instead of 2B
          if (firstIdx === 1 && secondIdx === 0 && netDepthChange === 1 && !isRoll) {
            cost -= 1;
          }
          // OP_TUCK: (1, 0) first rolled, second kept -> 1B instead of 2B
          if (firstIdx === 1 && secondIdx === 0 && netDepthChange === 0 && !isRoll) {
            cost -= 1;
          }
          // OP_2OVER: (3, 2) both kept -> 1B instead of 4B
          if (firstIdx === 3 && secondIdx === 2 && netDepthChange === 1 && !isRoll) {
            cost -= 3;
          }
          // OP_2SWAP: (3, 2) both rolled -> 1B instead of 4B
          if (firstIdx === 3 && secondIdx === 2 && netDepthChange === 0 && isRoll) {
            cost -= 3;
          }
          // OP_2ROT: (5, 4) both rolled -> 1B instead of 4B
          if (firstIdx === 5 && secondIdx === 4 && netDepthChange === 0 && isRoll) {
            cost -= 3;
          }
        }
      } else {
        // Account for internal +1 depth of `second.left`'s pushed result when `second` is a Binary op
        // and `first` already added `netDepthChange > 0`: a kept item at stack[0] read in `second.right`
        // gets pushed from depth 1 (OP_OVER, 1B) to depth 2 (OP_2 OP_PICK, 2B)!
        const secondNode = this.values.get(secondId);
        let rightSubReads: Map<ValueId, number> | undefined;
        let leftSubNetDelta = 0;
        if (netDepthChange > 0 && secondNode?.kind === 'Binary') {
          const leftSubReads = this.countExprReads(secondNode.left);
          leftSubNetDelta = 1;
          for (const [subLeftId, leftCount] of leftSubReads) {
            if (this.mainStack.indexOf(subLeftId) === -1) continue;
            const remAfterLeft = (stmtReads.get(subLeftId) ?? leftCount) - (firstMap.get(subLeftId) ?? 0) - leftCount;
            if (remAfterLeft <= 0 && !liveAfterStmt.has(subLeftId)) leftSubNetDelta -= 1;
          }
          if (leftSubNetDelta >= 0) {
            rightSubReads = this.countExprReads(secondNode.right);
          }
        }

        for (const [vid, cnt] of secondMap) {
          const idx = this.mainStack.indexOf(vid);
          if (idx === -1) continue;
          const extraBinDepth = rightSubReads?.has(vid) ? 1 : 0;
          const adjIdx = Math.max(0, idx + netDepthChange + extraBinDepth);
          const remaining = (stmtReads.get(vid) ?? cnt) - (firstMap.get(vid) ?? 0) - cnt;
          const lastRoll = remaining <= 0 && !liveAfterStmt.has(vid);
          cost +=
            cnt > 1 ? (cnt - 1) * accessCost(adjIdx, false) + accessCost(adjIdx, lastRoll) : accessCost(adjIdx, lastRoll);
        }
        // Bonus for OP_2OVER pattern: when `first` is at 0 (OP_DUP, +1 depth) and `second` is a
        // binary op reading indices 1 and 2 (both kept -> OP_3 OP_PICK OP_3 OP_PICK => OP_2OVER = 1B!)
        if (firstIdx === 0 && netDepthChange === 1 && secondMap.size === 2) {
          const indexes = [...secondMap.keys()].map((v) => this.mainStack.indexOf(v)).sort((a, b) => a - b);
          if (indexes[0] === 1 && indexes[1] === 2) {
            cost -= 3;
          }
        }
      }

      // Tie-breaker: if `first` reads 0 stack items (leaf) and `second` reads >= 1 stack items,
      // prefer evaluating `second` first so the leaf doesn't add +1 stack depth during `second`!
      const firstStackRefs = firstIdx !== -1 ? 1 : firstMap.size;
      const secondStackRefs = secondIdx !== -1 ? 1 : secondMap.size;
      if (firstStackRefs === 0 && secondStackRefs > 0) {
        cost += 0.5;
      }

      return cost;
    };

    const keepCost = simulateOrder(leftId, rightId, leftReads, rightReads);
    const flipCost = simulateOrder(rightId, leftId, rightReads, leftReads);
    return flipCost < keepCost;
  }

  private emitLockingBytecode(
    node: IRLockingBytecodeNode,
    stmtReads: Map<ValueId, number>,
    liveAfterStmt: Set<ValueId>,
  ): void {
    const template = LOCKING_BYTECODE_TEMPLATES[node.className];
    if (template && node.arg !== undefined) {
      this.pushOp(template.prefix, ANON);
      this.evalValue(node.arg, stmtReads, liveAfterStmt);
      this.emitOp(Op.OP_CAT, 2, 1);
      this.pushOp(template.suffix, ANON);
      this.emitOp(Op.OP_CAT, 2, 1);
      return;
    }

    if (node.className === Class.LOCKING_BYTECODE_NULLDATA && node.chunks !== undefined) {
      // Fuse leading compile-time constant chunks (< 256 bytes each, total fused script <= 10,000 bytes)
      // right into the initial OP_RETURN (0x6a) push; >= 256-byte chunks fall through to the runtime check.
      const leadingConsts: Uint8Array[] = [];
      let leadingBytes = 1; // 0x6a OP_RETURN byte
      let startIdx = 0;
      while (startIdx < node.chunks.length) {
        const chunkNode = this.values.get(node.chunks[startIdx]);
        if (chunkNode?.kind === 'Const') {
          const raw = encodeConstValue(chunkNode.value);
          if (raw.byteLength < 256) {
            const encodedLen = encodeNullDataScript([raw]).byteLength;
            if (leadingBytes + encodedLen <= 10_000) {
              leadingConsts.push(raw);
              leadingBytes += encodedLen;
              startIdx += 1;
              continue;
            }
          }
        }
        break;
      }
      if (leadingConsts.length > 0) {
        this.pushOp(encodeNullDataScript([0x6a, ...leadingConsts]), ANON);
      } else {
        this.pushOp(hexToBin('6a'), ANON);
      }

      for (let idx = startIdx; idx < node.chunks.length; idx += 1) {
        const chunkId = node.chunks[idx];
        const chunkNode = this.values.get(chunkId);
        const constBytes = chunkNode?.kind === 'Const' ? encodeConstValue(chunkNode.value) : undefined;
        if (constBytes !== undefined && constBytes.byteLength < 256) {
          const encoded = encodeNullDataScript([constBytes]);
          this.pushOp(encoded, ANON);
          this.emitOp(Op.OP_CAT, 2, 1);
        } else if (
          chunkNode &&
          chunkNode.type instanceof BytesType &&
          chunkNode.type.bound !== undefined &&
          chunkNode.type.bound < 256
        ) {
          this.pushOp(encodeNullDataPushOpcode(chunkNode.type.bound), ANON);
          this.evalValue(chunkId, stmtReads, liveAfterStmt);
          this.emitOp(Op.OP_CAT, 2, 1);
          this.emitOp(Op.OP_CAT, 2, 1);
        } else {
          this.evalValue(chunkId, stmtReads, liveAfterStmt);
          const dynamicOps: OpOrData[] = [
            Op.OP_SIZE,
            Op.OP_DUP,
            encodeInt(1n),
            encodeInt(76n),
            Op.OP_WITHIN,
            Op.OP_NOTIF,
            encodeInt(2n),
            Op.OP_NUM2BIN,
            encodeInt(1n),
            Op.OP_SPLIT,
            hexToBin('00'),
            Op.OP_EQUALVERIFY,
            hexToBin('4c'),
            Op.OP_SWAP,
            Op.OP_CAT,
            Op.OP_ENDIF,
            Op.OP_SWAP,
            Op.OP_CAT,
            Op.OP_CAT,
          ];
          this.emitOpSequence(dynamicOps, 2, 1);
        }
      }
      return;
    }

    throw new Error(`CashIR internal error: unsupported LockingBytecode ${node.className}`);
  }

  private collectExprAllRefs(id: ValueId, out: Set<ValueId>): void {
    if (out.has(id)) return;
    out.add(id);
    const node = this.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) this.collectExprAllRefs(opId, out);
  }

  private collectStmtAllRefs(stmt: IRStatement, out: Set<ValueId>): void {
    if (stmt.kind === 'Require') this.collectExprAllRefs(stmt.condition, out);
    else if (stmt.kind === 'TimeCheck') this.collectExprAllRefs(stmt.value, out);
    else if (stmt.kind === 'ParamSizeCheck') this.collectExprAllRefs(stmt.param, out);
    else if (stmt.kind === 'Check') this.collectExprAllRefs(stmt.value, out);
    else if (stmt.kind === 'UserCallStmt') {
      for (const a of stmt.args) this.collectExprAllRefs(a, out);
    } else if (stmt.kind === 'Return') {
      for (const v of stmt.values) this.collectExprAllRefs(v, out);
    } else if (stmt.kind === 'Branch') {
      this.collectExprAllRefs(stmt.condition, out);
      this.collectBlockAllRefs(stmt.thenBlock, out);
      if (stmt.elseBlock) this.collectBlockAllRefs(stmt.elseBlock, out);
      for (const phi of stmt.phis) {
        this.collectExprAllRefs(phi.thenVal, out);
        this.collectExprAllRefs(phi.elseVal, out);
      }
    } else if (stmt.kind === 'Loop') {
      for (const phi of stmt.phis) {
        this.collectExprAllRefs(phi.initVal, out);
        this.collectExprAllRefs(phi.nextVal, out);
      }
      this.collectExprAllRefs(stmt.condition, out);
      this.collectBlockAllRefs(stmt.body, out);
    }
  }

  private collectBlockAllRefs(block: IRBlock, out: Set<ValueId>): void {
    for (const s of block.statements) {
      this.collectStmtAllRefs(s, out);
    }
  }

  private collectBlockUnconditionalRefs(block: IRBlock): Set<ValueId> {
    const out = new Set<ValueId>();
    for (const s of block.statements) {
      if (s.kind === 'Require') this.collectExprAllRefs(s.condition, out);
      else if (s.kind === 'TimeCheck') this.collectExprAllRefs(s.value, out);
      else if (s.kind === 'ParamSizeCheck') this.collectExprAllRefs(s.param, out);
      else if (s.kind === 'Check') this.collectExprAllRefs(s.value, out);
      else if (s.kind === 'UserCallStmt') {
        for (const a of s.args) this.collectExprAllRefs(a, out);
      } else if (s.kind === 'Return') {
        for (const v of s.values) this.collectExprAllRefs(v, out);
      } else if (s.kind === 'Branch') {
        this.collectExprAllRefs(s.condition, out);
        if (s.elseBlock) {
          const t = this.collectBlockUnconditionalRefs(s.thenBlock);
          const e = this.collectBlockUnconditionalRefs(s.elseBlock);
          for (const id of t) {
            if (e.has(id)) out.add(id);
          }
        }
      } else if (s.kind === 'Loop') {
        for (const p of s.phis) this.collectExprAllRefs(p.initVal, out);
        this.collectExprAllRefs(s.condition, out);
      }
    }
    return out;
  }

  private collectExprExternalRefs(
    id: ValueId,
    available: Set<ValueId>,
    out: Set<ValueId>,
    visited = new Set<ValueId>(),
  ): void {
    if (available.has(id)) {
      out.add(id);
      return;
    }
    if (visited.has(id)) return;
    visited.add(id);

    const node = this.values.get(id);
    if (!node) return;
    if (node.kind === 'Phi') {
      out.add(id);
      return;
    }
    if (node.kind === 'SplitPart') {
      const splitNode = this.values.get(node.split);
      if (splitNode?.kind === 'Split') {
        this.collectExprExternalRefs(splitNode.input, available, out, visited);
        this.collectExprExternalRefs(splitNode.index, available, out, visited);
      }
      return;
    }
    if (node.kind === 'CallPart') {
      const callNode = this.values.get(node.call);
      if (callNode?.kind === 'UserCall') {
        for (const a of callNode.args) this.collectExprExternalRefs(a, available, out, visited);
      }
      return;
    }
    for (const opId of getNodeOperands(node)) {
      this.collectExprExternalRefs(opId, available, out, visited);
    }
  }

  private collectStmtExternalRefs(stmt: IRStatement, available: Set<ValueId>, out: Set<ValueId>): void {
    if (stmt.kind === 'Require') this.collectExprExternalRefs(stmt.condition, available, out);
    else if (stmt.kind === 'TimeCheck') this.collectExprExternalRefs(stmt.value, available, out);
    else if (stmt.kind === 'ParamSizeCheck') {
      if (available.has(stmt.param)) out.add(stmt.param);
    } else if (stmt.kind === 'Check') this.collectExprExternalRefs(stmt.value, available, out);
    else if (stmt.kind === 'UserCallStmt') {
      for (const a of stmt.args) this.collectExprExternalRefs(a, available, out);
    } else if (stmt.kind === 'Return') {
      for (const v of stmt.values) this.collectExprExternalRefs(v, available, out);
    } else if (stmt.kind === 'Branch') {
      this.collectExprExternalRefs(stmt.condition, available, out);
      this.collectBlockExternalRefs(stmt.thenBlock, available, out);
      if (stmt.elseBlock) this.collectBlockExternalRefs(stmt.elseBlock, available, out);
      for (const phi of stmt.phis) {
        this.collectExprExternalRefs(phi.thenVal, available, out);
        this.collectExprExternalRefs(phi.elseVal, available, out);
      }
    } else if (stmt.kind === 'Loop') {
      for (const p of stmt.phis) this.collectExprExternalRefs(p.initVal, available, out);
      const insideAvail = new Set<ValueId>(available);
      for (const p of stmt.phis) insideAvail.add(p.id);
      const loopNeed = new Set<ValueId>();
      this.collectExprExternalRefs(stmt.condition, insideAvail, loopNeed);
      this.collectBlockExternalRefs(stmt.body, insideAvail, loopNeed);
      for (const p of stmt.phis) this.collectExprExternalRefs(p.nextVal, insideAvail, loopNeed);
      for (const id of loopNeed) {
        if (available.has(id)) out.add(id);
      }
    }
  }

  private collectBlockExternalRefs(block: IRBlock, available: Set<ValueId>, out: Set<ValueId>): void {
    for (const stmt of block.statements) {
      this.collectStmtExternalRefs(stmt, available, out);
    }
  }

  private currentAvailableSet(): Set<ValueId> {
    const s = new Set<ValueId>();
    for (const id of this.mainStack) {
      if (id !== ANON) s.add(id);
    }
    return s;
  }

  private isOnMainStack(id: ValueId): boolean {
    return this.mainStack.includes(id);
  }

  private dropTopDeadItems(live: Set<ValueId>): void {
    while (this.mainStack.length > 0 && !live.has(this.mainStack[0])) {
      if (this.mainStack.length >= 2 && !live.has(this.mainStack[1])) {
        this.emitOp(Op.OP_2DROP, 2, 0);
      } else {
        this.emitOp(Op.OP_DROP, 1, 0);
      }
    }
  }

  /**
   * Per-arm dead constructor-param & shallow dead item elimination (#217):
   * Drops dead items at index 0 (`OP_2DROP`/`OP_DROP`) and index 1 (`OP_NIP`)
   * immediately at block entry when live items exist below them OR when the top
   * live item survives into a loop/branch (preventing deep `OP_N OP_ROLL OP_DROP`
   * once loop/branch preamble values pile on top).
   */
  private dropDeadAtBlockEntry(live: Set<ValueId>, stmts: IRStatement[]): void {
    const hasControlFlow = stmts.some((s) => s.kind === 'Loop' || s.kind === 'Branch');
    let changed = true;
    while (changed) {
      changed = false;
      this.dropTopDeadItems(live);
      if (this.mainStack.length >= 2 && live.has(this.mainStack[0]) && !live.has(this.mainStack[1])) {
        const hasLiveBelow = this.mainStack.slice(2).some((id) => live.has(id));
        if (hasLiveBelow || (hasControlFlow && this.mainStack.length === 2)) {
          this.emitNip();
          changed = true;
        }
      }
    }
  }

  private dropAllAnon(): void {
    if (!this.mainStack.includes(ANON)) return;
    this.dropDeadMask(this.mainStack.map((id) => id === ANON));
  }

  private dropAllDead(live: Set<ValueId>): void {
    const isDead = this.mainStack.map((id) => !live.has(id));
    this.dropDeadMask(isDead);
  }

  /**
   * Exact byte- & opCost-optimal eviction of dead slots marked in `isDead` while strictly
   * preserving the relative order of all kept slots. Combines `OP_2DROP`, `OP_DROP`, `OP_NIP`,
   * `OP_2SWAP OP_2DROP`, `OP_ROT OP_DROP`, `OP_2ROT OP_2DROP`, `OP_ROLL OP_DROP`, and
   * temporary altstack parking (`OP_TOALTSTACK`/`OP_FROMALTSTACK`) via dynamic programming.
   */
  private planDeadMask(isDead: boolean[]): {
    bytes: number;
    lastDead: number;
    memoAct: Map<number, string>;
    stride: number;
    parkStride: number;
  } {
    let lastDead = -1;
    for (let i = isDead.length - 1; i >= 0; i -= 1) {
      if (isDead[i]) {
        lastDead = i;
        break;
      }
    }
    const memoAct = new Map<number, string>();
    if (lastDead === -1) return { bytes: 0, lastDead: -1, memoAct, stride: 1, parkStride: 1 };

    const m = lastDead + 1;
    const maxPark = 1;
    const memoCost = new Map<number, number>();
    const stride = m + 1;
    const parkStride = (m + 1) * stride;

    const score = (bytes: number, opCost: number): number => bytes * 10_000 + opCost;

    const solve = (k: number, pos: number, parked: number): number => {
      if (pos >= m) return 0;
      const key = parked * parkStride + k * stride + pos;
      const cached = memoCost.get(key);
      if (cached !== undefined) return cached;

      let bestCost = Number.POSITIVE_INFINITY;
      let bestAct = 'done';

      const tryMove = (
        act: string,
        moveBytes: number,
        moveOpCost: number,
        nextK: number,
        nextPos: number,
        nextParked: number,
      ): void => {
        const total = score(moveBytes, moveOpCost) + solve(nextK, nextPos, nextParked);
        if (total < bestCost) {
          bestCost = total;
          bestAct = act;
        }
      };

      if (k > 0 && parked < maxPark) {
        // Park at most 1 kept item onto altstack (2B: OP_TOALTSTACK + OP_FROMALTSTACK) to keep
        // BCH-2026 altstack byte-copy opCost bounded while unlocking OP_2SWAP OP_2DROP at k=3!
        tryMove('park', 2, 250, k - 1, pos, parked + 1);
      }

      if (!isDead[pos]) {
        tryMove('keep', 0, 0, k + 1, pos + 1, parked);
      } else if (k === 0) {
        if (pos + 1 < m && isDead[pos + 1]) {
          tryMove('drop2', 1, 100, 0, pos + 2, parked);
        }
        tryMove('drop1', 1, 100, 0, pos + 1, parked);
      } else if (k === 1) {
        tryMove('nip', 1, 100, 1, pos + 1, parked);
      } else if (k === 2) {
        if (pos + 1 < m && isDead[pos + 1]) {
          tryMove('swap2_drop2', 2, 200, 2, pos + 2, parked);
        }
        tryMove('rot_drop', 2, 202, 2, pos + 1, parked);
      } else if (k === 4) {
        if (pos + 1 < m && isDead[pos + 1]) {
          tryMove('rot2_drop2', 2, 202, 4, pos + 2, parked);
        }
        tryMove('roll_drop', 3, 304, 4, pos + 1, parked);
      } else {
        const pushBytes = k <= 16 ? 1 : 2;
        tryMove('roll_drop', pushBytes + 2, 300 + k, k, pos + 1, parked);
      }

      memoCost.set(key, bestCost);
      memoAct.set(key, bestAct);
      return bestCost;
    };

    const totalScore = solve(0, 0, 0);
    return { bytes: Math.floor(totalScore / 10_000), lastDead, memoAct, stride, parkStride };
  }

  private dropDeadMask(isDead: boolean[]): void {
    const { lastDead, memoAct, stride, parkStride } = this.planDeadMask(isDead);
    if (lastDead === -1) return;
    const m = lastDead + 1;

    let k = 0;
    let pos = 0;
    let parked = 0;
    while (pos < m) {
      const act = memoAct.get(parked * parkStride + k * stride + pos) ?? 'done';
      if (act === 'done') break;
      if (act === 'keep') {
        k += 1;
        pos += 1;
      } else if (act === 'park') {
        this.pushToAlt();
        parked += 1;
        k -= 1;
      } else if (act === 'drop2') {
        this.emitOp(Op.OP_2DROP, 2, 0);
        pos += 2;
      } else if (act === 'drop1') {
        this.emitOp(Op.OP_DROP, 1, 0);
        pos += 1;
      } else if (act === 'nip') {
        this.emitNip();
        pos += 1;
      } else if (act === 'swap2_drop2') {
        this.emit2Swap();
        this.emitOp(Op.OP_2DROP, 2, 0);
        pos += 2;
      } else if (act === 'rot_drop') {
        this.rollIndex(2);
        this.emitOp(Op.OP_DROP, 1, 0);
        pos += 1;
      } else if (act === 'rot2_drop2') {
        this.emit2Rot();
        this.emitOp(Op.OP_2DROP, 2, 0);
        pos += 2;
      } else if (act === 'roll_drop') {
        this.rollIndex(k);
        this.emitOp(Op.OP_DROP, 1, 0);
        pos += 1;
      }
    }

    for (let p = 0; p < parked; p += 1) {
      this.popFromAlt();
    }
  }

  // ---- Low-level stack emission helpers ----

  private pushOp(op: OpOrData, id: ValueId): void {
    this.appendRaw(op);
    this.mainStack.unshift(id);
  }

  private emitOp(op: OpOrData, pops: number, pushes: number): void {
    this.appendRaw(op);
    for (let i = 0; i < pops; i += 1) {
      if (this.mainStack.length === 0) {
        throw new Error(`CashIR internal error: stack underflow on op ${String(op)}`);
      }
      this.mainStack.shift();
    }
    for (let i = 0; i < pushes; i += 1) {
      this.mainStack.unshift(ANON);
    }
  }

  private emitOpSequence(ops: OpOrData[], pops: number, pushes: number): void {
    for (const op of ops) this.appendRaw(op);
    for (let i = 0; i < pops; i += 1) {
      if (this.mainStack.length === 0) {
        throw new Error('CashIR internal error: stack underflow in op sequence');
      }
      this.mainStack.shift();
    }
    for (let i = 0; i < pushes; i += 1) {
      this.mainStack.unshift(ANON);
    }
  }

  private emitSwap(): void {
    this.appendRaw(Op.OP_SWAP);
    [this.mainStack[0], this.mainStack[1]] = [this.mainStack[1], this.mainStack[0]];
  }

  private emit2Swap(): void {
    this.appendRaw(Op.OP_2SWAP);
    const [s0, s1, s2, s3] = this.mainStack;
    this.mainStack[0] = s2;
    this.mainStack[1] = s3;
    this.mainStack[2] = s0;
    this.mainStack[3] = s1;
  }

  private emit2Rot(): void {
    this.appendRaw(Op.OP_2ROT);
    const [s0, s1, s2, s3, s4, s5] = this.mainStack;
    this.mainStack[0] = s4;
    this.mainStack[1] = s5;
    this.mainStack[2] = s0;
    this.mainStack[3] = s1;
    this.mainStack[4] = s2;
    this.mainStack[5] = s3;
  }

  private emitNip(): void {
    this.appendRaw(Op.OP_NIP);
    this.mainStack.splice(1, 1);
  }

  private pickIndex(index: number): void {
    if (index === 0) {
      this.appendRaw(Op.OP_DUP);
    } else if (index === 1) {
      this.appendRaw(Op.OP_OVER);
    } else {
      this.appendRaw(encodeInt(BigInt(index)));
      this.appendRaw(Op.OP_PICK);
    }
    this.mainStack.unshift(ANON);
  }

  private rollIndex(index: number): void {
    if (index === 0) return;
    if (index === 1) {
      this.emitSwap();
      return;
    }
    if (index === 2) {
      this.appendRaw(Op.OP_ROT);
    } else {
      this.appendRaw(encodeInt(BigInt(index)));
      this.appendRaw(Op.OP_ROLL);
    }
    const [item] = this.mainStack.splice(index, 1);
    this.mainStack.unshift(item);
  }

  private pushToAlt(): void {
    const item = this.mainStack.shift()!;
    this.altStack.unshift(item);
    this.appendRaw(Op.OP_TOALTSTACK);
  }

  private popFromAlt(): void {
    const item = this.altStack.shift()!;
    this.mainStack.unshift(item);
    this.appendRaw(Op.OP_FROMALTSTACK);
  }
}

function accessCost(index: number, isRoll: boolean): number {
  if (isRoll) {
    if (index === 0) return 0;
    if (index === 1 || index === 2) return 1;
    return 2;
  }
  if (index === 0 || index === 1) return 1;
  return 2;
}

function emitRoll(script: Script, locs: FullLocationData, index: number, loc: SingleLocationData): void {
  if (index === 0) return;
  if (index === 1) {
    script.push(Op.OP_SWAP);
    locs.push(loc);
  } else if (index === 2) {
    script.push(Op.OP_ROT);
    locs.push(loc);
  } else {
    script.push(encodeInt(BigInt(index)), Op.OP_ROLL);
    locs.push(loc, loc);
  }
}

function emitRollAndDrop(script: Script, locs: FullLocationData, index: number, loc: SingleLocationData): void {
  if (index === 0) {
    script.push(Op.OP_DROP);
    locs.push(loc);
  } else if (index === 1) {
    script.push(Op.OP_NIP);
    locs.push(loc);
  } else {
    emitRoll(script, locs, index, loc);
    script.push(Op.OP_DROP);
    locs.push(loc);
  }
}

function nestedLogScope(outer: LogScope): LogScope {
  return { pending: [], lastSeen: new Map(outer.lastSeen) };
}

function isResolved(arg: IRLogArg | LogData): arg is LogData {
  return typeof arg === 'string' || 'ip' in arg;
}

function mapLogIps(log: LogEntry, mapIp: (ip: number) => number): LogEntry {
  const data = log.data.map((item) => (typeof item === 'string' ? item : { ...item, ip: mapIp(item.ip) }));
  return { ...log, ip: mapIp(log.ip), data };
}

function collectLoggedValues(block: IRBlock): Set<ValueId> {
  const own = (block.logs ?? []).flatMap(({ log }) => log.args.flatMap((arg) => (arg.kind === 'value' ? [arg.value] : [])));
  const nested = block.statements.flatMap((stmt) => {
    if (stmt.kind === 'Branch') return [stmt.thenBlock, ...(stmt.elseBlock ? [stmt.elseBlock] : [])];
    return stmt.kind === 'Loop' ? [stmt.body] : [];
  });
  return new Set([...own, ...nested.flatMap((inner) => [...collectLoggedValues(inner)])]);
}

function formatConstForLog(value: ConstValue, type: string): string {
  if (value.kind === 'int') return value.value.toString();
  if (value.kind === 'bool') return value.value.toString();
  if (type === PrimitiveType.STRING) return decodeString(value.value);
  return `0x${binToHex(value.value)}`;
}

function extractInlineExprFn(
  fn: IRFunction,
  optResult: OptimiseBytecodeResult,
): CompiledGlobalFunction['inlineExprFn'] | undefined {
  if (fn.isRecursive) return undefined;
  if (fn.body.statements.length !== 1) return undefined;
  const stmt = fn.body.statements[0];
  if (stmt.kind !== 'Return' || stmt.values.length !== 1) return undefined;
  if (optResult.requires.length > 0 || optResult.logs.length > 0 || optResult.sourceTags.length > 0) {
    return undefined;
  }

  const returnVal = stmt.values[0];
  const paramUseCounts = new Map<ValueId, number>();
  const internalSeen = new Set<ValueId>();

  const validate = (id: ValueId): boolean => {
    const node = fn.values.get(id);
    if (!node) return false;
    if (node.kind === 'Param') {
      paramUseCounts.set(id, (paramUseCounts.get(id) ?? 0) + 1);
      return true;
    }
    if (
      node.kind === 'Phi' ||
      node.kind === 'Split' ||
      node.kind === 'SplitPart' ||
      node.kind === 'CallPart' ||
      node.kind === 'MultiSig'
    ) {
      return false;
    }
    if (node.kind === 'UserCall' && node.returnTypes.length !== 1) return false;
    if (node.kind !== 'Const') {
      if (internalSeen.has(id)) return false;
      internalSeen.add(id);
    }
    for (const opId of getNodeOperands(node)) {
      if (!validate(opId)) return false;
    }
    return true;
  };

  if (!validate(returnVal)) return undefined;

  // Never drop an argument that might trap: every parameter must be referenced at least once
  for (const pId of fn.entryStack) {
    if ((paramUseCounts.get(pId) ?? 0) < 1) return undefined;
  }

  return { fn, returnVal, paramUseCounts };
}

function buildIRDebugFrame(fn: IRFunction, optimised: OptimiseBytecodeResult, functionId?: number): DebugFrame {
  return {
    id: functionId,
    name: fn.name,
    kind: fn.isConstant ? ('constant' as const) : undefined,
    inputs: fn.parameters ?? [],
    bytecode: binToHex(scriptToBytecode(optimised.script)),
    sourceMap: generateSourceMap(optimised.locationData),
    sourceTags: generateSourceTags(optimised.sourceTags) || undefined,
    sourceFile: fn.sourceFile,
    logs: optimised.logs,
    requires: optimised.requires,
    inlineRanges: generateInlineRanges(optimised.inlineRanges) || undefined,
  };
}

function mergeInlinedDebugInfo(
  inlineRanges: IRInlineRange[],
  requires: RequireStatement[],
  logs: LogEntry[],
  sourceTags: SourceTagEntry[],
  ipOffset: number,
): void {
  for (const { startIp, frame, line } of inlineRanges) {
    requires.push(
      ...frame.requires.map((entry) => ({
        ...entry,
        ip: entry.ip + startIp,
        line,
      })),
    );
    logs.push(
      ...frame.logs.map((entry) => ({
        ...entry,
        ip: entry.ip + startIp,
        data: entry.data.map((item) => (typeof item === 'string' ? item : { ...item, ip: item.ip + startIp })),
        line,
      })),
    );
    const startIndex = startIp - ipOffset;
    sourceTags.push(
      ...parseSourceTags(frame.sourceTags ?? '').map((entry) => ({
        ...entry,
        startIndex: entry.startIndex + startIndex,
        endIndex: entry.endIndex + startIndex,
      })),
    );
  }

  requires.sort((a, b) => a.ip - b.ip);
  logs.sort((a, b) => a.ip - b.ip);
  sourceTags.sort((a, b) => a.startIndex - b.startIndex);
}

function collectAllReferencedIds(fn: IRFunction): Set<ValueId> {
  const out = new Set<ValueId>();
  const visitExpr = (id: ValueId): void => {
    if (out.has(id)) return;
    out.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) {
      visitExpr(opId);
    }
  };
  const visitBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Require') visitExpr(stmt.condition);
      else if (stmt.kind === 'TimeCheck') visitExpr(stmt.value);
      else if (stmt.kind === 'ParamSizeCheck') visitExpr(stmt.param);
      else if (stmt.kind === 'Check') visitExpr(stmt.value);
      else if (stmt.kind === 'UserCallStmt') {
        for (const a of stmt.args) visitExpr(a);
      } else if (stmt.kind === 'Return') {
        for (const v of stmt.values) visitExpr(v);
      } else if (stmt.kind === 'Branch') {
        visitExpr(stmt.condition);
        visitBlock(stmt.thenBlock);
        if (stmt.elseBlock) visitBlock(stmt.elseBlock);
        for (const phi of stmt.phis) {
          visitExpr(phi.thenVal);
          visitExpr(phi.elseVal);
        }
      } else if (stmt.kind === 'Loop') {
        for (const phi of stmt.phis) {
          visitExpr(phi.initVal);
          visitExpr(phi.nextVal);
        }
        visitExpr(stmt.condition);
        visitBlock(stmt.body);
      }
    }
  };
  visitBlock(fn.body);
  return out;
}
