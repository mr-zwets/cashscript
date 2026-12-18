import { Op, type OpOrData, type Script, scriptToAsm, scriptToBytecode } from '@cashscript/utils';
import type { ScriptSplice } from './types.js';
import type { VerificationGate } from './verifyGate.js';

export type StackOpName =
  | 'OP_DUP'
  | 'OP_2DUP'
  | 'OP_3DUP'
  | 'OP_OVER'
  | 'OP_2OVER'
  | 'OP_SWAP'
  | 'OP_2SWAP'
  | 'OP_ROT'
  | 'OP_2ROT'
  | 'OP_TUCK'
  | 'OP_NIP'
  | 'OP_DROP'
  | 'OP_2DROP'
  | 'OP_TOALTSTACK'
  | 'OP_FROMALTSTACK'
  | 'OP_PICK'
  | 'OP_ROLL';

export interface StackInstr {
  op: StackOpName;
  index?: number; // for OP_PICK / OP_ROLL
  bytes: number;
  scriptOps: OpOrData[];
}

const PURE_SINGLE_STACK_OPS = new Map<number, StackOpName>([
  [Op.OP_DUP, 'OP_DUP'],
  [Op.OP_2DUP, 'OP_2DUP'],
  [Op.OP_3DUP, 'OP_3DUP'],
  [Op.OP_OVER, 'OP_OVER'],
  [Op.OP_2OVER, 'OP_2OVER'],
  [Op.OP_SWAP, 'OP_SWAP'],
  [Op.OP_2SWAP, 'OP_2SWAP'],
  [Op.OP_ROT, 'OP_ROT'],
  [Op.OP_2ROT, 'OP_2ROT'],
  [Op.OP_TUCK, 'OP_TUCK'],
  [Op.OP_NIP, 'OP_NIP'],
  [Op.OP_DROP, 'OP_DROP'],
  [Op.OP_2DROP, 'OP_2DROP'],
  [Op.OP_TOALTSTACK, 'OP_TOALTSTACK'],
  [Op.OP_FROMALTSTACK, 'OP_FROMALTSTACK'],
]);

const NAME_TO_OPCODE: Record<Exclude<StackOpName, 'OP_PICK' | 'OP_ROLL'>, number> = {
  OP_DUP: Op.OP_DUP,
  OP_2DUP: Op.OP_2DUP,
  OP_3DUP: Op.OP_3DUP,
  OP_OVER: Op.OP_OVER,
  OP_2OVER: Op.OP_2OVER,
  OP_SWAP: Op.OP_SWAP,
  OP_2SWAP: Op.OP_2SWAP,
  OP_ROT: Op.OP_ROT,
  OP_2ROT: Op.OP_2ROT,
  OP_TUCK: Op.OP_TUCK,
  OP_NIP: Op.OP_NIP,
  OP_DROP: Op.OP_DROP,
  OP_2DROP: Op.OP_2DROP,
  OP_TOALTSTACK: Op.OP_TOALTSTACK,
  OP_FROMALTSTACK: Op.OP_FROMALTSTACK,
};

export function decodeSmallNonNegInt(op: OpOrData): number | undefined {
  if (typeof op === 'number') {
    if (op === Op.OP_0) return 0;
    if (op >= Op.OP_1 && op <= Op.OP_16) return op - Op.OP_1 + 1;
    return undefined;
  }
  if (op.length === 1 && op[0] > 16 && op[0] < 128) return op[0];
  return undefined;
}

export function encodeSmallNonNegIntOp(n: number): OpOrData {
  if (n === 0) return Op.OP_0;
  if (n >= 1 && n <= 16) return Op.OP_1 + n - 1;
  if (n >= 17 && n <= 127) return Uint8Array.of(n);
  throw new Error(`Unsupported stack index ${n}`);
}

function pushDataLenForSmallInt(n: number): number {
  return n === 0 ? 0 : 1;
}

function encodedBytesForSmallInt(n: number): number {
  return n <= 16 ? 1 : 2;
}

export function makeSingleStackInstr(op: Exclude<StackOpName, 'OP_PICK' | 'OP_ROLL'>): StackInstr {
  return { op, bytes: 1, scriptOps: [NAME_TO_OPCODE[op]] };
}

export function makeIndexedStackInstr(op: 'OP_PICK' | 'OP_ROLL', index: number): StackInstr {
  const pushOp = encodeSmallNonNegIntOp(index);
  const bytes = encodedBytesForSmallInt(index) + 1;
  return { op, index, bytes, scriptOps: [pushOp, op === 'OP_PICK' ? Op.OP_PICK : Op.OP_ROLL] };
}

export interface StackWindow {
  startScriptIdx: number;
  endScriptIdx: number; // exclusive
  instrs: StackInstr[];
  scriptOffsets: number[]; // start script index of each instr
}

export function extractStackWindows(script: Script): StackWindow[] {
  const windows: StackWindow[] = [];
  let i = 0;
  while (i < script.length) {
    const start = i;
    const instrs: StackInstr[] = [];
    const offsets: number[] = [];
    while (i < script.length) {
      const op = script[i];
      if (typeof op === 'number') {
        const name = PURE_SINGLE_STACK_OPS.get(op);
        if (name) {
          offsets.push(i);
          instrs.push({ op: name, bytes: 1, scriptOps: [op] });
          i += 1;
          continue;
        }
      }
      if (i + 1 < script.length) {
        const idx = decodeSmallNonNegInt(op);
        const next = script[i + 1];
        if (idx !== undefined && (next === Op.OP_PICK || next === Op.OP_ROLL)) {
          offsets.push(i);
          instrs.push({
            op: next === Op.OP_PICK ? 'OP_PICK' : 'OP_ROLL',
            index: idx,
            bytes: encodedBytesForSmallInt(idx) + 1,
            scriptOps: [op, next],
          });
          i += 2;
          continue;
        }
      }
      break;
    }
    if (instrs.length >= 2) {
      windows.push({ startScriptIdx: start, endScriptIdx: i, instrs, scriptOffsets: offsets });
    } else if (i === start) {
      i += 1;
    }
  }
  return windows;
}

export interface SymbolicStackEffect {
  mainDepth: number; // reference initial main depth (items m0..m_{mainDepth-1}, m0 bottom)
  altDepth: number; // reference initial alt depth (items a0..a_{altDepth-1}, a0 bottom)
  minMainDepth: number; // minimum initial main depth required to avoid underflow
  minAltDepth: number; // minimum initial alt depth required to avoid underflow
  maxTotalDelta: number; // peak (main.length + alt.length - initialTotal), including temporary <k> pushes
  mainOut: string[];
  altOut: string[];
  byteCharges: Record<string, number>; // exact BCH-2026 per-symbol byte-push multiplier
  baseCost: number; // exact BCH-2026 fixed opCost (independent of item lengths)
  totalBytes: number;
}

/**
 * Exact symbolic execution of pure CashVM stack/altstack instructions.
 * Matches BCH-2026 VM Limits CHIP per-item byte-push charges and fixed opCost exactly.
 */
export function simulateStackInstrs(
  instrs: StackInstr[],
  fixedMainDepth?: number,
  fixedAltDepth?: number,
): SymbolicStackEffect | undefined {
  let mainDepth = fixedMainDepth ?? 0;
  let altDepth = fixedAltDepth ?? 0;
  const main: string[] = Array.from({ length: mainDepth }, (_, i) => `m${i}`);
  const alt: string[] = Array.from({ length: altDepth }, (_, i) => `a${i}`);
  let minMainDepth = 0;
  let minAltDepth = 0;
  let maxTotalDelta = 0;
  const byteCharges: Record<string, number> = {};
  let baseCost = 0;
  let totalBytes = 0;

  const ensureMain = (need: number): boolean => {
    if (main.length >= need) return true;
    const deficit = need - main.length;
    if (fixedMainDepth !== undefined) return false;
    // Prepend fresh bottom items: shift existing labels conceptually by creating negative-indexed placeholders
    // We'll canonicalize indices at the end so bottom is m0.
    for (let k = 0; k < deficit; k += 1) {
      mainDepth += 1;
      main.unshift(`m_${mainDepth}`);
    }
    return true;
  };

  const ensureAlt = (need: number): boolean => {
    if (alt.length >= need) return true;
    const deficit = need - alt.length;
    if (fixedAltDepth !== undefined) return false;
    for (let k = 0; k < deficit; k += 1) {
      altDepth += 1;
      alt.unshift(`a_${altDepth}`);
    }
    return true;
  };

  const charge = (sym: string): void => {
    byteCharges[sym] = (byteCharges[sym] ?? 0) + 1;
  };

  const recordDepths = (extraTempPush: number = 0): void => {
    const curTotalDelta = main.length + alt.length + extraTempPush - (mainDepth + altDepth);
    if (curTotalDelta > maxTotalDelta) maxTotalDelta = curTotalDelta;
    // Track minimum initial depth touched so far
    // Since mainDepth grows only when we needed a deeper initial item, when fixedMainDepth is undefined
    // mainDepth IS minMainDepth. When fixedMainDepth is provided, track lowest initial index touched.
  };

  // Track deepest initial slot index touched when fixed depths are supplied
  let lowestMainIdxTouched = fixedMainDepth ?? 0;
  let lowestAltIdxTouched = fixedAltDepth ?? 0;
  const touchSym = (sym: string): void => {
    if (fixedMainDepth !== undefined && sym.startsWith('m') && !sym.startsWith('m_')) {
      const idx = Number(sym.slice(1));
      if (idx < lowestMainIdxTouched) lowestMainIdxTouched = idx;
    }
    if (fixedAltDepth !== undefined && sym.startsWith('a') && !sym.startsWith('a_')) {
      const idx = Number(sym.slice(1));
      if (idx < lowestAltIdxTouched) lowestAltIdxTouched = idx;
    }
  };

  for (const instr of instrs) {
    totalBytes += instr.bytes;
    switch (instr.op) {
      case 'OP_DROP': {
        if (!ensureMain(1)) return undefined;
        touchSym(main.pop()!);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_2DROP': {
        if (!ensureMain(2)) return undefined;
        touchSym(main.pop()!);
        touchSym(main.pop()!);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_NIP': {
        if (!ensureMain(2)) return undefined;
        const b = main.pop()!;
        const a = main.pop()!;
        touchSym(b);
        touchSym(a);
        main.push(b);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_DUP': {
        if (!ensureMain(1)) return undefined;
        const a = main[main.length - 1];
        touchSym(a);
        main.push(a);
        charge(a);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_OVER': {
        if (!ensureMain(2)) return undefined;
        const a = main[main.length - 2];
        touchSym(a);
        main.push(a);
        charge(a);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_2DUP': {
        if (!ensureMain(2)) return undefined;
        const a = main[main.length - 2];
        const b = main[main.length - 1];
        touchSym(a);
        touchSym(b);
        main.push(a, b);
        charge(a);
        charge(b);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_3DUP': {
        if (!ensureMain(3)) return undefined;
        const a = main[main.length - 3];
        const b = main[main.length - 2];
        const c = main[main.length - 1];
        touchSym(a);
        touchSym(b);
        touchSym(c);
        main.push(a, b, c);
        charge(a);
        charge(b);
        charge(c);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_2OVER': {
        if (!ensureMain(4)) return undefined;
        const a = main[main.length - 4];
        const b = main[main.length - 3];
        touchSym(a);
        touchSym(b);
        main.push(a, b);
        charge(a);
        charge(b);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_TUCK': {
        if (!ensureMain(2)) return undefined;
        const b = main.pop()!;
        const a = main.pop()!;
        touchSym(b);
        touchSym(a);
        main.push(b, a, b);
        charge(b);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_SWAP': {
        if (!ensureMain(2)) return undefined;
        const b = main.pop()!;
        const a = main.pop()!;
        touchSym(b);
        touchSym(a);
        main.push(b, a);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_ROT': {
        if (!ensureMain(3)) return undefined;
        const c = main.pop()!;
        const b = main.pop()!;
        const a = main.pop()!;
        touchSym(c);
        touchSym(b);
        touchSym(a);
        main.push(b, c, a);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_2SWAP': {
        if (!ensureMain(4)) return undefined;
        const d = main.pop()!;
        const c = main.pop()!;
        const b = main.pop()!;
        const a = main.pop()!;
        touchSym(d);
        touchSym(c);
        touchSym(b);
        touchSym(a);
        main.push(c, d, a, b);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_2ROT': {
        if (!ensureMain(6)) return undefined;
        const f = main.pop()!;
        const e = main.pop()!;
        const d = main.pop()!;
        const c = main.pop()!;
        const b = main.pop()!;
        const a = main.pop()!;
        touchSym(f);
        touchSym(e);
        touchSym(d);
        touchSym(c);
        touchSym(b);
        touchSym(a);
        main.push(c, d, e, f, a, b);
        charge(a);
        charge(b);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_TOALTSTACK': {
        if (!ensureMain(1)) return undefined;
        const a = main.pop()!;
        touchSym(a);
        alt.push(a);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_FROMALTSTACK': {
        if (!ensureAlt(1)) return undefined;
        const a = alt.pop()!;
        touchSym(a);
        main.push(a);
        charge(a);
        baseCost += 100;
        recordDepths();
        break;
      }
      case 'OP_PICK': {
        const k = instr.index!;
        // Pushing <k> raises stack height by +1 before OP_PICK pops <k> and pushes item
        recordDepths(1);
        if (!ensureMain(k + 1)) return undefined;
        const item = main[main.length - 1 - k];
        touchSym(item);
        main.push(item);
        charge(item);
        baseCost += 200 + pushDataLenForSmallInt(k);
        recordDepths();
        break;
      }
      case 'OP_ROLL': {
        const k = instr.index!;
        // Pushing <k> raises stack height by +1 before OP_ROLL pops <k> and moves item
        recordDepths(1);
        if (!ensureMain(k + 1)) return undefined;
        const pos = main.length - 1 - k;
        const [item] = main.splice(pos, 1);
        touchSym(item);
        main.push(item);
        charge(item);
        baseCost += 200 + pushDataLenForSmallInt(k) + k;
        recordDepths();
        break;
      }
    }
  }

  if (fixedMainDepth === undefined) {
    minMainDepth = mainDepth;
    minAltDepth = altDepth;
    // Canonicalize lazy labels `m_1..m_D` -> `m0..m_{D-1}` (bottom to top)
    const remap = (sym: string): string => {
      if (sym.startsWith('m_')) {
        const k = Number(sym.slice(2));
        return `m${mainDepth - k}`;
      }
      if (sym.startsWith('a_')) {
        const k = Number(sym.slice(2));
        return `a${altDepth - k}`;
      }
      return sym;
    };
    const remappedCharges: Record<string, number> = {};
    for (const [k, v] of Object.entries(byteCharges)) {
      const rk = remap(k);
      remappedCharges[rk] = (remappedCharges[rk] ?? 0) + v;
    }
    return {
      mainDepth,
      altDepth,
      minMainDepth,
      minAltDepth,
      maxTotalDelta,
      mainOut: main.map(remap),
      altOut: alt.map(remap),
      byteCharges: remappedCharges,
      baseCost,
      totalBytes,
    };
  }

  const resolvedAltDepth = fixedAltDepth ?? altDepth;
  minMainDepth = fixedMainDepth - lowestMainIdxTouched;
  minAltDepth = resolvedAltDepth - lowestAltIdxTouched;
  return {
    mainDepth: fixedMainDepth,
    altDepth: resolvedAltDepth,
    minMainDepth,
    minAltDepth,
    maxTotalDelta,
    mainOut: main,
    altOut: alt,
    byteCharges,
    baseCost,
    totalBytes,
  };
}

export interface SynthCandidate {
  instrs: StackInstr[];
  script: Script;
  asm: string;
  bytes: number;
  baseCost: number;
  exactDepthAndPeak: boolean;
  needsMainDepth: number;
  needsAltDepth: number;
  needsPeakDelta: number;
}

const SINGLE_OP_ALPHABET: StackInstr[] = [
  makeSingleStackInstr('OP_SWAP'),
  makeSingleStackInstr('OP_ROT'),
  makeSingleStackInstr('OP_2SWAP'),
  makeSingleStackInstr('OP_NIP'),
  makeSingleStackInstr('OP_DROP'),
  makeSingleStackInstr('OP_2DROP'),
  makeSingleStackInstr('OP_DUP'),
  makeSingleStackInstr('OP_OVER'),
  makeSingleStackInstr('OP_TUCK'),
  makeSingleStackInstr('OP_2DUP'),
  makeSingleStackInstr('OP_2OVER'),
  makeSingleStackInstr('OP_2ROT'),
  makeSingleStackInstr('OP_3DUP'),
  makeSingleStackInstr('OP_TOALTSTACK'),
  makeSingleStackInstr('OP_FROMALTSTACK'),
];

interface SearchNode {
  main: string[];
  alt: string[];
  minMainDepth: number;
  minAltDepth: number;
  maxTotalDelta: number;
  byteCharges: Record<string, number>;
  baseCost: number;
  bytes: number;
  instrs: StackInstr[];
}

function totalByteCharges(charges: Record<string, number>): number {
  let sum = 0;
  for (const v of Object.values(charges)) sum += v;
  return sum;
}

function chargesDominated(cand: Record<string, number>, limit: Record<string, number>): boolean {
  for (const [k, v] of Object.entries(cand)) {
    if (v > (limit[k] ?? 0)) return false;
  }
  return true;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildStateKey(node: SearchNode): string {
  const chargeKeys = Object.keys(node.byteCharges).sort();
  const cPart = chargeKeys.map((k) => `${k}:${node.byteCharges[k]}`).join(',');
  return `${node.main.join(',')}|${node.alt.join(',')}|${node.minMainDepth}|${node.minAltDepth}|${node.maxTotalDelta}|${cPart}`;
}

function stepSearchNode(
  node: SearchNode,
  instr: StackInstr,
  refMainDepth: number,
  refAltDepth: number,
): SearchNode | undefined {
  const main = [...node.main];
  const alt = [...node.alt];
  const charges: Record<string, number> = { ...node.byteCharges };
  let minMainDepth = node.minMainDepth;
  let minAltDepth = node.minAltDepth;
  let maxTotalDelta = node.maxTotalDelta;
  let baseCost = node.baseCost;

  const touch = (sym: string): void => {
    if (sym.startsWith('m')) {
      const need = refMainDepth - Number(sym.slice(1));
      if (need > minMainDepth) minMainDepth = need;
    } else if (sym.startsWith('a')) {
      const need = refAltDepth - Number(sym.slice(1));
      if (need > minAltDepth) minAltDepth = need;
    }
  };
  const charge = (sym: string): void => {
    charges[sym] = (charges[sym] ?? 0) + 1;
  };
  const recordPeak = (extra: number = 0): void => {
    const delta = main.length + alt.length + extra - (refMainDepth + refAltDepth);
    if (delta > maxTotalDelta) maxTotalDelta = delta;
  };

  switch (instr.op) {
    case 'OP_DROP':
      if (main.length < 1) return undefined;
      touch(main.pop()!);
      baseCost += 100;
      break;
    case 'OP_2DROP':
      if (main.length < 2) return undefined;
      touch(main.pop()!);
      touch(main.pop()!);
      baseCost += 100;
      break;
    case 'OP_NIP': {
      if (main.length < 2) return undefined;
      const b = main.pop()!;
      const a = main.pop()!;
      touch(b);
      touch(a);
      main.push(b);
      baseCost += 100;
      break;
    }
    case 'OP_DUP': {
      if (main.length < 1) return undefined;
      const a = main[main.length - 1];
      touch(a);
      main.push(a);
      charge(a);
      baseCost += 100;
      break;
    }
    case 'OP_OVER': {
      if (main.length < 2) return undefined;
      const a = main[main.length - 2];
      touch(a);
      main.push(a);
      charge(a);
      baseCost += 100;
      break;
    }
    case 'OP_2DUP': {
      if (main.length < 2) return undefined;
      const a = main[main.length - 2];
      const b = main[main.length - 1];
      touch(a);
      touch(b);
      main.push(a, b);
      charge(a);
      charge(b);
      baseCost += 100;
      break;
    }
    case 'OP_3DUP': {
      if (main.length < 3) return undefined;
      const a = main[main.length - 3];
      const b = main[main.length - 2];
      const c = main[main.length - 1];
      touch(a);
      touch(b);
      touch(c);
      main.push(a, b, c);
      charge(a);
      charge(b);
      charge(c);
      baseCost += 100;
      break;
    }
    case 'OP_2OVER': {
      if (main.length < 4) return undefined;
      const a = main[main.length - 4];
      const b = main[main.length - 3];
      touch(a);
      touch(b);
      main.push(a, b);
      charge(a);
      charge(b);
      baseCost += 100;
      break;
    }
    case 'OP_TUCK': {
      if (main.length < 2) return undefined;
      const b = main.pop()!;
      const a = main.pop()!;
      touch(b);
      touch(a);
      main.push(b, a, b);
      charge(b);
      baseCost += 100;
      break;
    }
    case 'OP_SWAP': {
      if (main.length < 2) return undefined;
      const b = main.pop()!;
      const a = main.pop()!;
      touch(b);
      touch(a);
      main.push(b, a);
      baseCost += 100;
      break;
    }
    case 'OP_ROT': {
      if (main.length < 3) return undefined;
      const c = main.pop()!;
      const b = main.pop()!;
      const a = main.pop()!;
      touch(c);
      touch(b);
      touch(a);
      main.push(b, c, a);
      baseCost += 100;
      break;
    }
    case 'OP_2SWAP': {
      if (main.length < 4) return undefined;
      const d = main.pop()!;
      const c = main.pop()!;
      const b = main.pop()!;
      const a = main.pop()!;
      touch(d);
      touch(c);
      touch(b);
      touch(a);
      main.push(c, d, a, b);
      baseCost += 100;
      break;
    }
    case 'OP_2ROT': {
      if (main.length < 6) return undefined;
      const f = main.pop()!;
      const e = main.pop()!;
      const d = main.pop()!;
      const c = main.pop()!;
      const b = main.pop()!;
      const a = main.pop()!;
      touch(f);
      touch(e);
      touch(d);
      touch(c);
      touch(b);
      touch(a);
      main.push(c, d, e, f, a, b);
      charge(a);
      charge(b);
      baseCost += 100;
      break;
    }
    case 'OP_TOALTSTACK': {
      if (main.length < 1) return undefined;
      const a = main.pop()!;
      touch(a);
      alt.push(a);
      baseCost += 100;
      break;
    }
    case 'OP_FROMALTSTACK': {
      if (alt.length < 1) return undefined;
      const a = alt.pop()!;
      touch(a);
      main.push(a);
      charge(a);
      baseCost += 100;
      break;
    }
    case 'OP_PICK': {
      const k = instr.index!;
      recordPeak(1);
      if (main.length < k + 1) return undefined;
      const item = main[main.length - 1 - k];
      touch(item);
      main.push(item);
      charge(item);
      baseCost += 200 + pushDataLenForSmallInt(k);
      break;
    }
    case 'OP_ROLL': {
      const k = instr.index!;
      recordPeak(1);
      if (main.length < k + 1) return undefined;
      const [item] = main.splice(main.length - 1 - k, 1);
      touch(item);
      main.push(item);
      charge(item);
      baseCost += 200 + pushDataLenForSmallInt(k) + k;
      break;
    }
  }
  recordPeak();
  return {
    main,
    alt,
    minMainDepth,
    minAltDepth,
    maxTotalDelta,
    byteCharges: charges,
    baseCost,
    bytes: node.bytes + instr.bytes,
    instrs: [...node.instrs, instr],
  };
}

/**
 * Bounded byte-cost-ordered BFS optimal synthesizer for pure stack-shuffle windows.
 * Returns exact-matching optimal candidates AND (if strictly shorter) depth/peak-relaxed
 * candidates that can be anchored with an adjacent instruction for 0-assumption Z3 exactness.
 */
export function synthesizeOptimalStack(
  origInstrs: StackInstr[],
  options: { maxSearchBytes?: number; maxExpansions?: number } = {},
): SynthCandidate[] {
  const target = simulateStackInstrs(origInstrs);
  if (!target) return [];

  const origBytes = target.totalBytes;
  if (origBytes <= 1) return [];

  const maxSearchBytes = Math.min(options.maxSearchBytes ?? 6, origBytes);
  const maxExpansions = options.maxExpansions ?? 20_000;
  const origTotalCharges = totalByteCharges(target.byteCharges);

  // Required output symbol counts for fast dead-branch pruning
  const requiredOutCounts = new Map<string, number>();
  for (const sym of [...target.mainOut, ...target.altOut]) {
    requiredOutCounts.set(sym, (requiredOutCounts.get(sym) ?? 0) + 1);
  }

  // Build dynamic alphabet tailored to this window's depth & copy budget
  const alphabet: StackInstr[] = [...SINGLE_OP_ALPHABET];
  const maxIdx = Math.min(target.mainDepth + Math.max(0, target.maxTotalDelta) - 1, 16);
  const hasAnyCharges = origTotalCharges > 0;
  if (hasAnyCharges) {
    for (let k = 2; k <= maxIdx; k += 1) {
      alphabet.push(makeIndexedStackInstr('OP_PICK', k));
    }
    for (let k = 3; k <= maxIdx; k += 1) {
      alphabet.push(makeIndexedStackInstr('OP_ROLL', k));
    }
  }

  const initMain = Array.from({ length: target.mainDepth }, (_, i) => `m${i}`);
  const initAlt = Array.from({ length: target.altDepth }, (_, i) => `a${i}`);
  const root: SearchNode = {
    main: initMain,
    alt: initAlt,
    minMainDepth: 0,
    minAltDepth: 0,
    maxTotalDelta: 0,
    byteCharges: {},
    baseCost: 0,
    bytes: 0,
    instrs: [],
  };

  // Bucketed priority queue ordered strictly by byte cost (0..maxSearchBytes)
  const buckets: SearchNode[][] = Array.from({ length: maxSearchBytes + 1 }, () => []);
  buckets[0].push(root);

  const visited = new Map<string, number>(); // stateKey -> best baseCost seen at <= bytes
  const results: SynthCandidate[] = [];
  const seenAsm = new Set<string>();
  let expansions = 0;
  let foundExactBytes: number | undefined;

  for (let costBytes = 0; costBytes <= maxSearchBytes; costBytes += 1) {
    if (foundExactBytes !== undefined && costBytes > foundExactBytes) break;
    const queue = buckets[costBytes];
    for (let qi = 0; qi < queue.length; qi += 1) {
      if (expansions >= maxExpansions) break;
      const node = queue[qi];

      // Check if current node matches target output
      if (arraysEqual(node.main, target.mainOut) && arraysEqual(node.alt, target.altOut)) {
        const isStrictlyBetter =
          node.bytes < origBytes || (node.bytes === origBytes && totalByteCharges(node.byteCharges) < origTotalCharges);
        if (isStrictlyBetter) {
          const script: Script = node.instrs.flatMap((x) => x.scriptOps);
          const asm = script.length === 0 ? '' : scriptToAsm(script);
          if (!seenAsm.has(asm)) {
            seenAsm.add(asm);
            const exactDepthAndPeak =
              node.minMainDepth === target.minMainDepth &&
              node.minAltDepth === target.minAltDepth &&
              node.maxTotalDelta === target.maxTotalDelta;
            results.push({
              instrs: node.instrs,
              script,
              asm,
              bytes: node.bytes,
              baseCost: node.baseCost,
              exactDepthAndPeak,
              needsMainDepth: target.minMainDepth,
              needsAltDepth: target.minAltDepth,
              needsPeakDelta: target.maxTotalDelta,
            });
            if (exactDepthAndPeak && foundExactBytes === undefined) {
              foundExactBytes = node.bytes;
            }
          }
        }
        // Do not expand past a goal state at the same byte budget
        continue;
      }

      if (costBytes >= maxSearchBytes) continue;
      if (foundExactBytes !== undefined && costBytes >= foundExactBytes) continue;

      expansions += 1;

      for (const instr of alphabet) {
        const nextBytes = node.bytes + instr.bytes;
        if (nextBytes > maxSearchBytes) continue;
        if (foundExactBytes !== undefined && nextBytes > foundExactBytes) continue;

        const next = stepSearchNode(node, instr, target.mainDepth, target.altDepth);
        if (!next) continue;

        // Sound pruning conditions:
        if (next.baseCost > target.baseCost) continue;
        if (next.maxTotalDelta > target.maxTotalDelta) continue;
        if (next.minMainDepth > target.minMainDepth) continue;
        if (next.minAltDepth > target.minAltDepth) continue;
        if (!chargesDominated(next.byteCharges, target.byteCharges)) continue;

        // Cannot resurrect a required symbol once dropped from both stacks, nor satisfy count if copy budget exhausted
        let feasible = true;
        if (requiredOutCounts.size > 0) {
          const presentCounts = new Map<string, number>();
          for (const s of next.main) presentCounts.set(s, (presentCounts.get(s) ?? 0) + 1);
          for (const s of next.alt) presentCounts.set(s, (presentCounts.get(s) ?? 0) + 1);
          for (const [sym, need] of requiredOutCounts) {
            const have = presentCounts.get(sym) ?? 0;
            if (have === 0) {
              feasible = false;
              break;
            }
            const remainingCopies = (target.byteCharges[sym] ?? 0) - (next.byteCharges[sym] ?? 0);
            if (have + remainingCopies < need) {
              feasible = false;
              break;
            }
          }
        }
        if (!feasible) continue;

        // Allow empty sequence only at root; bound excess stack growth
        if (next.main.length + next.alt.length > target.mainDepth + target.altDepth + target.maxTotalDelta) continue;

        const key = buildStateKey(next);
        const prevBestCost = visited.get(key);
        if (prevBestCost !== undefined && prevBestCost <= next.baseCost) continue;
        visited.set(key, next.baseCost);

        buckets[nextBytes].push(next);
      }
    }
  }

  // Sort: exact matches first, then shortest bytes, then lowest baseCost
  results.sort((a, b) => {
    if (a.exactDepthAndPeak !== b.exactDepthAndPeak) return a.exactDepthAndPeak ? -1 : 1;
    if (a.bytes !== b.bytes) return a.bytes - b.bytes;
    return a.baseCost - b.baseCost;
  });
  return results;
}

/**
 * Algebraic cycle & multi-roll reductions for long stack runs (e.g. `OP_11 OP_ROLL` x 12
 * followed by a deeper op, or `OP_5 OP_ROLL` x 2 -> `OP_2ROT`, `OP_3 OP_ROLL` x 2 -> `OP_2SWAP`,
 * `OP_3 OP_ROLL` x 3 -> `OP_SWAP OP_2SWAP OP_ROT`).
 */
export function generateAlgebraicStackCandidates(
  instrs: StackInstr[],
): Array<{ startIdx: number; endIdx: number; replacement: StackInstr[] }> {
  const candidates: Array<{ startIdx: number; endIdx: number; replacement: StackInstr[] }> = [];

  let i = 0;
  while (i < instrs.length) {
    if (instrs[i].op === 'OP_ROLL' && instrs[i].index !== undefined) {
      const k = instrs[i].index!;
      let j = i + 1;
      while (j < instrs.length && instrs[j].op === 'OP_ROLL' && instrs[j].index === k) {
        j += 1;
      }
      const runLen = j - i;
      const period = k + 1;

      // 1. Full identity cycle removal: `m >= k + 1` consecutive `<k> OP_ROLL`
      if (runLen >= period) {
        const remainder = runLen % period;
        const reducedRun = Array.from({ length: remainder }, () => makeIndexedStackInstr('OP_ROLL', k));
        if (remainder > 0) {
          candidates.push({ startIdx: i, endIdx: j, replacement: reducedRun });
        } else {
          // Remainder is 0 (full identity): try anchoring with adjacent stack op or following op outside window
          if (j < instrs.length) {
            candidates.push({ startIdx: i, endIdx: j + 1, replacement: [instrs[j]] });
          }
          if (i > 0) {
            candidates.push({ startIdx: i - 1, endIdx: j, replacement: [instrs[i - 1]] });
          }
          candidates.push({ startIdx: i, endIdx: j, replacement: [] });
        }
      }

      // 2. Specialized 1-byte multi-slot roll compressions (exact same or lower BCH-2026 byte charges!)
      if (k === 5 && runLen >= 2) {
        const pairs = Math.floor(runLen / 2);
        const rem = runLen % 2;
        const repl: StackInstr[] = [
          ...Array.from({ length: pairs }, () => makeSingleStackInstr('OP_2ROT')),
          ...(rem === 1 ? [makeIndexedStackInstr('OP_ROLL', 5)] : []),
        ];
        candidates.push({ startIdx: i, endIdx: j, replacement: repl });
      } else if (k === 3 && runLen >= 2) {
        if (runLen === 2) {
          candidates.push({ startIdx: i, endIdx: j, replacement: [makeSingleStackInstr('OP_2SWAP')] });
        } else if (runLen === 3) {
          candidates.push({
            startIdx: i,
            endIdx: j,
            replacement: [makeSingleStackInstr('OP_SWAP'), makeSingleStackInstr('OP_2SWAP'), makeSingleStackInstr('OP_ROT')],
          });
        }
      }

      i = j;
      continue;
    }
    i += 1;
  }

  return candidates;
}

const CONTROL_FLOW_OPS = new Set<number>([
  Op.OP_IF,
  Op.OP_NOTIF,
  Op.OP_ELSE,
  Op.OP_ENDIF,
  Op.OP_BEGIN,
  Op.OP_UNTIL,
  Op.OP_DEFINE,
  Op.OP_INVOKE,
  Op.OP_RETURN,
  Op.OP_VERIF,
  Op.OP_VERNOTIF,
  Op.OP_CODESEPARATOR,
]);

// Ops that strictly increase stack height by >= 1 (can cover a +1 peak-depth deficit as a right anchor)
const STACK_GROWING_OPS = new Set<number>([
  Op.OP_0,
  Op.OP_1NEGATE,
  Op.OP_1,
  Op.OP_2,
  Op.OP_3,
  Op.OP_4,
  Op.OP_5,
  Op.OP_6,
  Op.OP_7,
  Op.OP_8,
  Op.OP_9,
  Op.OP_10,
  Op.OP_11,
  Op.OP_12,
  Op.OP_13,
  Op.OP_14,
  Op.OP_15,
  Op.OP_16,
  Op.OP_DUP,
  Op.OP_OVER,
  Op.OP_TUCK,
  Op.OP_2DUP,
  Op.OP_3DUP,
  Op.OP_2OVER,
  Op.OP_SIZE,
  Op.OP_DEPTH,
  Op.OP_TXVERSION,
  Op.OP_TXINPUTCOUNT,
  Op.OP_TXOUTPUTCOUNT,
  Op.OP_TXLOCKTIME,
  Op.OP_INPUTINDEX,
  Op.OP_ACTIVEBYTECODE,
]);

// Ops that strictly decrease stack height by >= 1 (can cover a +1 peak-depth deficit as a left anchor)
const STACK_SHRINKING_OPS = new Set<number>([
  Op.OP_DROP,
  Op.OP_2DROP,
  Op.OP_NIP,
  Op.OP_VERIFY,
  Op.OP_ADD,
  Op.OP_SUB,
  Op.OP_MUL,
  Op.OP_DIV,
  Op.OP_MOD,
  Op.OP_CAT,
  Op.OP_AND,
  Op.OP_OR,
  Op.OP_XOR,
  Op.OP_BOOLAND,
  Op.OP_BOOLOR,
  Op.OP_MIN,
  Op.OP_MAX,
  Op.OP_EQUAL,
  Op.OP_EQUALVERIFY,
  Op.OP_NUMEQUAL,
  Op.OP_NUMEQUALVERIFY,
  Op.OP_NUMNOTEQUAL,
  Op.OP_LESSTHAN,
  Op.OP_GREATERTHAN,
  Op.OP_LESSTHANOREQUAL,
  Op.OP_GREATERTHANOREQUAL,
  Op.OP_CHECKSIG,
  Op.OP_CHECKSIGVERIFY,
  Op.OP_CHECKDATASIG,
  Op.OP_CHECKDATASIGVERIFY,
]);

// Ops that require >= 3 stack items (can cover a minMainDepth=3 deficit as a right anchor)
const DEEP_CONSUMER_OPS = new Set<number>([
  Op.OP_ROT,
  Op.OP_2SWAP,
  Op.OP_2OVER,
  Op.OP_2ROT,
  Op.OP_3DUP,
  Op.OP_WITHIN,
  Op.OP_CHECKDATASIG,
  Op.OP_CHECKDATASIGVERIFY,
]);

function isAnchorableOp(op: OpOrData): boolean {
  if (op instanceof Uint8Array) return op.length <= 4;
  return !CONTROL_FLOW_OPS.has(op);
}

function isGoodRightAnchor(op: OpOrData): boolean {
  if (op instanceof Uint8Array) return op.length <= 4;
  return STACK_GROWING_OPS.has(op) || DEEP_CONSUMER_OPS.has(op);
}

function isGoodLeftAnchor(op: OpOrData): boolean {
  return typeof op === 'number' && STACK_SHRINKING_OPS.has(op);
}

export interface StackSynthPassResult {
  script: Script;
  changed: boolean;
  rewrites: Array<{
    beforeAsm: string;
    afterAsm: string;
    bytesBefore: number;
    bytesAfter: number;
    costMinDelta?: number;
    costMaxDelta?: number;
  }>;
  splices: ScriptSplice[];
}

/**
 * Engine A pass: extracts pure stack windows, runs algebraic cycle reduction +
 * bounded byte-cost-ordered BFS synthesis (with context-aware depth/peak anchoring),
 * and commits ONLY rewrites verified `exact` + non-regressing `opCost` by `VerificationGate`.
 */
export async function runStackSynthPass(
  script: Script,
  gate: VerificationGate,
  options: {
    maxStackSearchBytes?: number;
    maxStackWindowOps?: number;
    functions?: Record<string, string>;
  } = {},
): Promise<StackSynthPassResult> {
  const maxSearchBytes = options.maxStackSearchBytes ?? 6;
  const maxWindowOps = options.maxStackWindowOps ?? 10;
  const windows = extractStackWindows(script);
  if (windows.length === 0) {
    return { script, changed: false, rewrites: [], splices: [] };
  }

  const outScript: Script = [...script];
  const applied: StackSynthPassResult['rewrites'] = [];
  const splices: ScriptSplice[] = [];
  let changed = false;

  // Process windows right-to-left so earlier script offsets stay valid when splicing
  for (let wIdx = windows.length - 1; wIdx >= 0; wIdx -= 1) {
    const win = windows[wIdx];
    let windowModified = false;

    // 1. Try algebraic cycle / multi-roll reductions first (handles arbitrarily long runs like miller.cash!)
    const algCandidates = generateAlgebraicStackCandidates(win.instrs);
    for (const alg of algCandidates) {
      const sliceStart = win.scriptOffsets[alg.startIdx];
      const sliceEnd = alg.endIdx < win.instrs.length ? win.scriptOffsets[alg.endIdx] : win.endScriptIdx;
      const origSlice = outScript.slice(sliceStart, sliceEnd);
      const replSlice: Script = alg.replacement.flatMap((x) => x.scriptOps);
      const origBytes = scriptToBytecode(origSlice).length;
      const replBytes = replSlice.length === 0 ? 0 : scriptToBytecode(replSlice).length;
      if (replBytes >= origBytes) continue;

      const accepted = await tryVerifyWithAnchors(
        outScript,
        sliceStart,
        sliceEnd,
        replSlice,
        gate,
        options.functions,
        'both',
      );
      if (accepted) {
        const beforeOps = outScript.slice(accepted.start, accepted.end);
        outScript.splice(accepted.start, accepted.end - accepted.start, ...accepted.replScript);
        splices.push({
          scope: { kind: 'main' },
          start: accepted.start,
          deleteCount: accepted.end - accepted.start,
          insertCount: accepted.replScript.length,
          beforeOps,
          afterOps: [...accepted.replScript],
        });
        applied.push(accepted.record);
        changed = true;
        windowModified = true;
        break;
      }
    }
    if (windowModified) continue;

    // 2. Bounded BFS synthesis over full window (if <= maxWindowOps) and sliding subwindows (len 2..min(6, len))
    const subRanges: Array<[number, number]> = [];
    if (win.instrs.length <= maxWindowOps) {
      subRanges.push([0, win.instrs.length]);
    }
    const maxSubLen = Math.min(6, win.instrs.length);
    for (let len = maxSubLen; len >= 2; len -= 1) {
      for (let s = 0; s + len <= win.instrs.length; s += 1) {
        if (s === 0 && len === win.instrs.length && win.instrs.length <= maxWindowOps) continue;
        subRanges.push([s, s + len]);
      }
    }

    for (const [subStart, subEnd] of subRanges) {
      const subInstrs = win.instrs.slice(subStart, subEnd);
      const origSubBytes = subInstrs.reduce((acc, x) => acc + x.bytes, 0);
      if (origSubBytes <= 1 || origSubBytes > 12) continue;

      const candidates = synthesizeOptimalStack(subInstrs, {
        maxSearchBytes: Math.min(maxSearchBytes, origSubBytes),
      });
      if (candidates.length === 0) continue;

      const sliceStart = win.scriptOffsets[subStart];
      const sliceEnd = subEnd < win.instrs.length ? win.scriptOffsets[subEnd] : win.endScriptIdx;

      for (const cand of candidates.slice(0, 2)) {
        const origBytes = scriptToBytecode(outScript.slice(sliceStart, sliceEnd)).length;
        if (cand.bytes > origBytes) continue;

        const accepted = await tryVerifyWithAnchors(
          outScript,
          sliceStart,
          sliceEnd,
          cand.script,
          gate,
          options.functions,
          cand.exactDepthAndPeak ? 'exact-only' : 'anchored-only',
        );
        if (accepted) {
          const beforeOps = outScript.slice(accepted.start, accepted.end);
          outScript.splice(accepted.start, accepted.end - accepted.start, ...accepted.replScript);
          splices.push({
            scope: { kind: 'main' },
            start: accepted.start,
            deleteCount: accepted.end - accepted.start,
            insertCount: accepted.replScript.length,
            beforeOps,
            afterOps: [...accepted.replScript],
          });
          applied.push(accepted.record);
          changed = true;
          windowModified = true;
          break;
        }
      }
      if (windowModified) break;
    }
  }

  return { script: outScript, changed, rewrites: applied, splices };
}

async function tryVerifyWithAnchors(
  script: Script,
  start: number,
  end: number,
  replSlice: Script,
  gate: VerificationGate,
  functions?: Record<string, string>,
  mode: 'exact-only' | 'anchored-only' | 'both' = 'both',
): Promise<
  | {
      start: number;
      end: number;
      replScript: Script;
      record: StackSynthPassResult['rewrites'][number];
    }
  | undefined
> {
  const attempts: Array<{ s: number; e: number; repl: Script }> = [];
  if (mode === 'exact-only' || mode === 'both') {
    attempts.push({ s: start, e: end, repl: replSlice });
  }
  if (mode === 'anchored-only' || mode === 'both') {
    // Only try anchors that can actually cover peak-depth or underflow deficits!
    if (end < script.length && isGoodRightAnchor(script[end])) {
      attempts.push({ s: start, e: end + 1, repl: [...replSlice, script[end]] });
    }
    if (start > 0 && isGoodLeftAnchor(script[start - 1])) {
      attempts.push({ s: start - 1, e: end, repl: [script[start - 1], ...replSlice] });
    }
    // 2-op right anchor for `<k> OP_PICK` / `<k> OP_ROLL` (covers both depth >= k+1 AND peak +1!)
    if (
      end + 1 < script.length &&
      isAnchorableOp(script[end]) &&
      (script[end + 1] === Op.OP_PICK || script[end + 1] === Op.OP_ROLL)
    ) {
      attempts.push({ s: start, e: end + 2, repl: [...replSlice, script[end], script[end + 1]] });
    }
  }

  for (const att of attempts) {
    const origSlice = script.slice(att.s, att.e);
    const beforeAsm = scriptToAsm(origSlice);
    const afterAsm = att.repl.length === 0 ? '' : scriptToAsm(att.repl);
    if (beforeAsm === afterAsm) continue;
    const bytesBefore = scriptToBytecode(origSlice).length;
    const bytesAfter = att.repl.length === 0 ? 0 : scriptToBytecode(att.repl).length;
    if (bytesAfter > bytesBefore) continue;

    const proof = await gate.verify(beforeAsm, afterAsm, {
      requireNonRegressingCost: true,
      functions,
    });
    if (proof.accepted) {
      return {
        start: att.s,
        end: att.e,
        replScript: att.repl,
        record: {
          beforeAsm,
          afterAsm,
          bytesBefore,
          bytesAfter,
          costMinDelta: proof.costMinDelta,
          costMaxDelta: proof.costMaxDelta,
        },
      };
    }
  }
  return undefined;
}
