import { flattenBinArray } from '@bitauth/libauth';
import { Op, type OpOrData, type Script, scriptToAsm, scriptToBytecode } from '@cashscript/utils';
import { decodeSmallNonNegInt, encodeSmallNonNegIntOp } from './stackSynth.js';
import type { ScriptSplice } from './types.js';
import { fingerprintFragment, matchesFingerprint, type VerificationGate } from './verifyGate.js';

const BLOCK_BARRIERS = new Set<number>([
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

// Unary 1-in -> 1-out CashVM opcodes (pure or failing, no stack-depth change)
const UNARY_1_TO_1_OPS = new Set<number>([
  Op.OP_1ADD,
  Op.OP_1SUB,
  Op.OP_NEGATE,
  Op.OP_ABS,
  Op.OP_NOT,
  Op.OP_0NOTEQUAL,
  Op.OP_BIN2NUM,
  Op.OP_REVERSEBYTES,
  Op.OP_RIPEMD160,
  Op.OP_SHA1,
  Op.OP_SHA256,
  Op.OP_HASH160,
  Op.OP_HASH256,
  Op.OP_UTXOVALUE,
  Op.OP_UTXOBYTECODE,
  Op.OP_OUTPOINTTXHASH,
  Op.OP_OUTPOINTINDEX,
  Op.OP_INPUTBYTECODE,
  Op.OP_INPUTSEQUENCENUMBER,
  Op.OP_OUTPUTVALUE,
  Op.OP_OUTPUTBYTECODE,
  Op.OP_UTXOTOKENCATEGORY,
  Op.OP_UTXOTOKENCOMMITMENT,
  Op.OP_UTXOTOKENAMOUNT,
  Op.OP_OUTPUTTOKENCATEGORY,
  Op.OP_OUTPUTTOKENCOMMITMENT,
  Op.OP_OUTPUTTOKENAMOUNT,
]);

// Commutative binary ops (2-in -> 1-out or 2-in -> 0-out verify)
const COMMUTATIVE_OPS = new Set<number>([
  Op.OP_ADD,
  Op.OP_MUL,
  Op.OP_EQUAL,
  Op.OP_EQUALVERIFY,
  Op.OP_NUMEQUAL,
  Op.OP_NUMEQUALVERIFY,
  Op.OP_NUMNOTEQUAL,
  Op.OP_BOOLAND,
  Op.OP_BOOLOR,
  Op.OP_MIN,
  Op.OP_MAX,
  Op.OP_AND,
  Op.OP_OR,
  Op.OP_XOR,
]);

const FLIP_INEQUALITY = new Map<number, number>([
  [Op.OP_LESSTHAN, Op.OP_GREATERTHAN],
  [Op.OP_GREATERTHAN, Op.OP_LESSTHAN],
  [Op.OP_LESSTHANOREQUAL, Op.OP_GREATERTHANOREQUAL],
  [Op.OP_GREATERTHANOREQUAL, Op.OP_LESSTHANOREQUAL],
]);

const NEGATE_INEQUALITY = new Map<number, number>([
  [Op.OP_LESSTHAN, Op.OP_GREATERTHANOREQUAL],
  [Op.OP_GREATERTHAN, Op.OP_LESSTHANOREQUAL],
  [Op.OP_LESSTHANOREQUAL, Op.OP_GREATERTHAN],
  [Op.OP_GREATERTHANOREQUAL, Op.OP_LESSTHAN],
]);

const VERIFY_FUSION = new Map<number, number>([
  [Op.OP_EQUAL, Op.OP_EQUALVERIFY],
  [Op.OP_NUMEQUAL, Op.OP_NUMEQUALVERIFY],
  [Op.OP_CHECKSIG, Op.OP_CHECKSIGVERIFY],
  [Op.OP_CHECKDATASIG, Op.OP_CHECKDATASIGVERIFY],
  [Op.OP_CHECKMULTISIG, Op.OP_CHECKMULTISIGVERIFY],
]);

const BOOLEAN_PRODUCER_OPS = new Set<number>([
  Op.OP_NOT,
  Op.OP_0NOTEQUAL,
  Op.OP_EQUAL,
  Op.OP_NUMEQUAL,
  Op.OP_NUMNOTEQUAL,
  Op.OP_LESSTHAN,
  Op.OP_GREATERTHAN,
  Op.OP_LESSTHANOREQUAL,
  Op.OP_GREATERTHANOREQUAL,
  Op.OP_BOOLAND,
  Op.OP_BOOLOR,
  Op.OP_WITHIN,
]);

const MINIMAL_NUM_PRODUCER_OPS = new Set<number>([
  Op.OP_SIZE,
  Op.OP_1ADD,
  Op.OP_1SUB,
  Op.OP_NEGATE,
  Op.OP_ABS,
  Op.OP_NOT,
  Op.OP_0NOTEQUAL,
  Op.OP_ADD,
  Op.OP_SUB,
  Op.OP_MUL,
  Op.OP_DIV,
  Op.OP_MOD,
  Op.OP_MIN,
  Op.OP_MAX,
  Op.OP_BIN2NUM,
]);

// Opcodes eligible for bounded enumerative superoptimization search
const ENUM_ELIGIBLE_OPS = new Set<number>([
  Op.OP_DUP,
  Op.OP_2DUP,
  Op.OP_OVER,
  Op.OP_SWAP,
  Op.OP_2SWAP,
  Op.OP_ROT,
  Op.OP_TUCK,
  Op.OP_NIP,
  Op.OP_DROP,
  Op.OP_2DROP,
  Op.OP_TOALTSTACK,
  Op.OP_FROMALTSTACK,
  Op.OP_ADD,
  Op.OP_SUB,
  Op.OP_1ADD,
  Op.OP_1SUB,
  Op.OP_NEGATE,
  Op.OP_ABS,
  Op.OP_NOT,
  Op.OP_0NOTEQUAL,
  Op.OP_EQUAL,
  Op.OP_EQUALVERIFY,
  Op.OP_NUMEQUAL,
  Op.OP_NUMEQUALVERIFY,
  Op.OP_NUMNOTEQUAL,
  Op.OP_LESSTHAN,
  Op.OP_GREATERTHAN,
  Op.OP_LESSTHANOREQUAL,
  Op.OP_GREATERTHANOREQUAL,
  Op.OP_VERIFY,
  Op.OP_BOOLAND,
  Op.OP_BOOLOR,
  Op.OP_MIN,
  Op.OP_MAX,
  Op.OP_SPLIT,
  Op.OP_CAT,
  Op.OP_SIZE,
  Op.OP_BIN2NUM,
  Op.OP_NUM2BIN,
  Op.OP_AND,
  Op.OP_OR,
  Op.OP_XOR,
  Op.OP_0,
  Op.OP_1,
  Op.OP_2,
  Op.OP_1NEGATE,
]);

function opOrDataToBytes(op: OpOrData): Uint8Array | undefined {
  if (op instanceof Uint8Array) return op;
  if (op === Op.OP_0) return new Uint8Array();
  if (op >= Op.OP_1 && op <= Op.OP_16) return Uint8Array.of(op - Op.OP_1 + 1);
  if (op === Op.OP_1NEGATE) return Uint8Array.of(0x81);
  return undefined;
}

function sameOpOrData(a: OpOrData, b: OpOrData): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

export interface BasicBlockSpan {
  start: number;
  end: number; // exclusive
}

export function splitBasicBlocks(script: Script): BasicBlockSpan[] {
  const blocks: BasicBlockSpan[] = [];
  let start = 0;
  for (let i = 0; i < script.length; i += 1) {
    const op = script[i];
    if (typeof op === 'number' && BLOCK_BARRIERS.has(op)) {
      // If op is OP_DEFINE, exclude its preceding `<bodyBytes> <fnId>` pushes from basic block
      const blockEnd = op === Op.OP_DEFINE && i >= 2 ? i - 2 : i;
      if (blockEnd > start) {
        blocks.push({ start, end: blockEnd });
      }
      start = i + 1;
    }
  }
  if (script.length > start) {
    blocks.push({ start, end: script.length });
  }
  return blocks;
}

/**
 * Generates targeted algebraic, stack-fusion, verify-fusion, and splice-fusion candidates
 * for a straight-line basic-block window `win`. Every candidate is still gated by Stage 1
 * libauth differential testing + Stage 2 Z3 `cashproof-ts` verification!
 */
export function generateTemplateCandidates(win: Script): Script[] {
  const cands: Script[] = [];
  const len = win.length;

  // --- Length 2 templates ---
  if (len === 2) {
    const [a, b] = win;
    // Commutative / inequality swap folding
    if (a === Op.OP_SWAP && typeof b === 'number') {
      if (COMMUTATIVE_OPS.has(b)) cands.push([b]);
      const flipped = FLIP_INEQUALITY.get(b);
      if (flipped !== undefined) cands.push([flipped]);
      if (b === Op.OP_DROP) cands.push([Op.OP_NIP]);
      if (b === Op.OP_NIP) cands.push([Op.OP_DROP]);
      if (b === Op.OP_2DROP) cands.push([Op.OP_2DROP]);
    }
    // Verify fusion
    if (typeof a === 'number' && b === Op.OP_VERIFY) {
      const fused = VERIFY_FUSION.get(a);
      if (fused !== undefined) cands.push([fused]);
    }
    // Arithmetic & comparison folding
    if (a === Op.OP_1 && b === Op.OP_ADD) cands.push([Op.OP_1ADD]);
    if (a === Op.OP_1 && b === Op.OP_SUB) cands.push([Op.OP_1SUB]);
    if (a === Op.OP_1NEGATE && b === Op.OP_ADD) cands.push([Op.OP_1SUB]);
    if (a === Op.OP_1NEGATE && b === Op.OP_SUB) cands.push([Op.OP_1ADD]);
    if (a === Op.OP_NEGATE && b === Op.OP_ADD) cands.push([Op.OP_SUB]);
    if (a === Op.OP_NEGATE && b === Op.OP_SUB) cands.push([Op.OP_ADD]);
    if (a === Op.OP_0 && b === Op.OP_NUMNOTEQUAL) cands.push([Op.OP_0NOTEQUAL]);
    if (a === Op.OP_0 && b === Op.OP_NUMEQUAL) cands.push([Op.OP_NOT]);
    if (a === Op.OP_NUMEQUAL && b === Op.OP_NOT) cands.push([Op.OP_NUMNOTEQUAL]);
    if (a === Op.OP_NUMNOTEQUAL && b === Op.OP_NOT) cands.push([Op.OP_NUMEQUAL]);
    if (typeof a === 'number' && b === Op.OP_NOT) {
      const negIneq = NEGATE_INEQUALITY.get(a);
      if (negIneq !== undefined) cands.push([negIneq]);
    }
    if (a === Op.OP_SHA256 && b === Op.OP_SHA256) cands.push([Op.OP_HASH256]);
    if (a === Op.OP_SHA256 && b === Op.OP_RIPEMD160) cands.push([Op.OP_HASH160]);
    // Idempotent boolean / minimal-number / abs normalizations
    if (typeof a === 'number' && BOOLEAN_PRODUCER_OPS.has(a) && b === Op.OP_0NOTEQUAL) {
      cands.push([a]);
    }
    if (typeof a === 'number' && MINIMAL_NUM_PRODUCER_OPS.has(a) && b === Op.OP_BIN2NUM) {
      cands.push([a]);
    }
    if (a === Op.OP_ABS && b === Op.OP_ABS) cands.push([Op.OP_ABS]);
    if (a === Op.OP_DUP && (b === Op.OP_BOOLAND || b === Op.OP_BOOLOR)) {
      cands.push([Op.OP_0NOTEQUAL]);
    }
    if (a === Op.OP_DUP && (b === Op.OP_AND || b === Op.OP_OR)) {
      cands.push([]);
    }
  }

  // --- Length 3 templates ---
  if (len === 3) {
    const [a, b, c] = win;
    // OP_SWAP <U> OP_NIP -> OP_DROP <U>
    if (a === Op.OP_SWAP && typeof b === 'number' && UNARY_1_TO_1_OPS.has(b) && c === Op.OP_NIP) {
      cands.push([Op.OP_DROP, b]);
    }
    // OP_DUP <U> OP_NIP -> <U>
    if (a === Op.OP_DUP && typeof b === 'number' && UNARY_1_TO_1_OPS.has(b) && c === Op.OP_NIP) {
      cands.push([b]);
    }
    // OP_DUP OP_SIZE OP_NIP -> OP_SIZE
    if (a === Op.OP_DUP && b === Op.OP_SIZE && c === Op.OP_NIP) {
      cands.push([Op.OP_SIZE]);
    }
    // OP_DUP OP_ROT <COMM|INEQ> -> OP_TUCK <COMM|FLIP(INEQ)>
    if (a === Op.OP_DUP && b === Op.OP_ROT && typeof c === 'number') {
      if (COMMUTATIVE_OPS.has(c)) cands.push([Op.OP_TUCK, c]);
      const flipped = FLIP_INEQUALITY.get(c);
      if (flipped !== undefined) cands.push([Op.OP_TUCK, flipped]);
    }
    // OP_ROT <COMM|INEQ> OP_NIP -> OP_NIP <COMM|FLIP(INEQ)> (discovered by enumerative search!)
    if (a === Op.OP_ROT && typeof b === 'number' && c === Op.OP_NIP) {
      if (COMMUTATIVE_OPS.has(b) && b !== Op.OP_EQUALVERIFY && b !== Op.OP_NUMEQUALVERIFY) {
        cands.push([Op.OP_NIP, b]);
      }
      const flipped = FLIP_INEQUALITY.get(b);
      if (flipped !== undefined) cands.push([Op.OP_NIP, flipped]);
    }
    // OP_TOALTSTACK OP_DROP/OP_2DROP/OP_NIP OP_FROMALTSTACK
    if (a === Op.OP_TOALTSTACK && c === Op.OP_FROMALTSTACK) {
      if (b === Op.OP_DROP) cands.push([Op.OP_NIP]);
      if (b === Op.OP_2DROP) cands.push([Op.OP_NIP, Op.OP_NIP]);
      if (b === Op.OP_NIP) cands.push([Op.OP_ROT, Op.OP_DROP]);
    }
    // OP_0 OP_NUMEQUAL OP_NOT -> OP_0NOTEQUAL
    if (a === Op.OP_0 && b === Op.OP_NUMEQUAL && c === Op.OP_NOT) {
      cands.push([Op.OP_0NOTEQUAL]);
    }
    // OP_NOT OP_NOT OP_VERIFY -> OP_VERIFY
    if (a === Op.OP_NOT && b === Op.OP_NOT && c === Op.OP_VERIFY) {
      cands.push([Op.OP_VERIFY]);
    }
    // Constant OP_CAT folding: <litA> <litB> OP_CAT -> <concat(litA, litB)>
    if (c === Op.OP_CAT) {
      const ba = opOrDataToBytes(a);
      const bb = opOrDataToBytes(b);
      if (ba && bb && ba.length + bb.length <= 520) {
        const merged = flattenBinArray([ba, bb]);
        const mergedOp: OpOrData = merged.length === 0 ? Op.OP_0 : merged;
        if (scriptToBytecode([mergedOp]).length < scriptToBytecode(win).length) {
          cands.push([mergedOp]);
        }
      }
    }
  }

  // --- Length 4 templates ---
  if (len === 4) {
    const [a, b, c, d] = win;
    // OP_OVER <U> OP_ROT OP_DROP -> OP_SWAP <U>
    if (a === Op.OP_OVER && typeof b === 'number' && UNARY_1_TO_1_OPS.has(b) && c === Op.OP_ROT && d === Op.OP_DROP) {
      cands.push([Op.OP_SWAP, b]);
    }
    // OP_DUP OP_ROT <INEQ> OP_VERIFY -> OP_TUCK <FLIP(INEQ)> OP_VERIFY
    if (a === Op.OP_DUP && b === Op.OP_ROT && typeof c === 'number' && d === Op.OP_VERIFY) {
      const flipped = FLIP_INEQUALITY.get(c);
      if (flipped !== undefined) cands.push([Op.OP_TUCK, flipped, Op.OP_VERIFY]);
    }
    // <k> OP_PICK OP_SWAP OP_DROP -> OP_DROP <k-1> OP_PICK? (handled by stackSynth)
    // OP_SWAP OP_ROT OP_ROT <op> (handled by stackSynth)
  }

  // --- Length 5 templates ---
  if (len === 5) {
    const [a, b, c, d, e] = win;
    // OP_DUP OP_SIZE <k> OP_EQUALVERIFY OP_DROP -> OP_SIZE <k> OP_EQUALVERIFY
    if (a === Op.OP_DUP && b === Op.OP_SIZE && (d === Op.OP_EQUALVERIFY || d === Op.OP_NUMEQUALVERIFY) && e === Op.OP_DROP) {
      cands.push([Op.OP_SIZE, c, d]);
    }
  }

  // --- Length 6 templates ---
  if (len === 6) {
    const [a, b, c, d, e, f] = win;
    // <k> OP_PICK <U> <k+1> OP_ROLL OP_DROP -> <k> OP_ROLL <U> (or OP_ROT <U> when k=2)
    const kPick = decodeSmallNonNegInt(a);
    const kRoll = decodeSmallNonNegInt(d);
    if (
      kPick !== undefined &&
      kPick >= 2 &&
      b === Op.OP_PICK &&
      typeof c === 'number' &&
      UNARY_1_TO_1_OPS.has(c) &&
      kRoll === kPick + 1 &&
      e === Op.OP_ROLL &&
      f === Op.OP_DROP
    ) {
      if (kPick === 2) {
        cands.push([Op.OP_ROT, c]);
      } else {
        cands.push([encodeSmallNonNegIntOp(kPick), Op.OP_ROLL, c]);
      }
    }
  }

  // --- Length 7 templates ---
  if (len === 7) {
    const [a, b, c, d, e, f, g] = win;
    // Redundant size-verify emitted by CashScript bytesN parameter checks:
    // OP_SIZE <k> OP_EQUALVERIFY OP_SIZE OP_NIP <k> OP_NUMEQUALVERIFY -> OP_SIZE <k> OP_EQUALVERIFY OP_DROP
    if (
      a === Op.OP_SIZE &&
      (c === Op.OP_EQUALVERIFY || c === Op.OP_NUMEQUALVERIFY) &&
      d === Op.OP_SIZE &&
      e === Op.OP_NIP &&
      sameOpOrData(b, f) &&
      (g === Op.OP_EQUALVERIFY || g === Op.OP_NUMEQUALVERIFY)
    ) {
      // Preserves exact +2 peak stack depth (`OP_SIZE` +1, `<k>` +2) for 0-assumption Z3 `exact`!
      cands.push([Op.OP_SIZE, b, c, Op.OP_DROP]);
      cands.push([Op.OP_SIZE, Op.OP_NIP, b, c]);
    }
  }

  return cands;
}

const ENUM_CORE_STACK_OPS: OpOrData[] = [
  Op.OP_SWAP,
  Op.OP_DROP,
  Op.OP_NIP,
  Op.OP_DUP,
  Op.OP_OVER,
  Op.OP_ROT,
  Op.OP_TUCK,
  Op.OP_2DROP,
];

function buildWindowEnumAlphabet(win: Script): OpOrData[] {
  const ops: OpOrData[] = [];
  const add = (op: OpOrData): void => {
    if (!ops.some((x) => sameOpOrData(x, op))) ops.push(op);
  };

  for (const op of win) {
    add(op);
    if (typeof op === 'number') {
      const flipped = FLIP_INEQUALITY.get(op);
      if (flipped !== undefined) add(flipped);
      const negIneq = NEGATE_INEQUALITY.get(op);
      if (negIneq !== undefined) add(negIneq);
      const fused = VERIFY_FUSION.get(op);
      if (fused !== undefined) add(fused);
      if (op === Op.OP_ADD) {
        add(Op.OP_SUB);
        add(Op.OP_1ADD);
      } else if (op === Op.OP_SUB) {
        add(Op.OP_ADD);
        add(Op.OP_1SUB);
      } else if (op === Op.OP_NUMEQUAL) {
        add(Op.OP_NUMNOTEQUAL);
        add(Op.OP_NOT);
      } else if (op === Op.OP_NUMNOTEQUAL) {
        add(Op.OP_NUMEQUAL);
        add(Op.OP_0NOTEQUAL);
      }
    }
  }
  for (const s of ENUM_CORE_STACK_OPS) add(s);
  return ops.slice(0, 14);
}

const PURE_STACK_ONLY_OPS = new Set<number>([
  Op.OP_DUP,
  Op.OP_2DUP,
  Op.OP_3DUP,
  Op.OP_OVER,
  Op.OP_2OVER,
  Op.OP_SWAP,
  Op.OP_2SWAP,
  Op.OP_ROT,
  Op.OP_2ROT,
  Op.OP_TUCK,
  Op.OP_NIP,
  Op.OP_DROP,
  Op.OP_2DROP,
  Op.OP_TOALTSTACK,
  Op.OP_FROMALTSTACK,
]);

/**
 * Bounded enumerative superoptimizer search on short mixed windows (`2..4` ops).
 * Uses Stage 1 BCH-2026 libauth adversarial fingerprinting to reject >99.9% of
 * non-equivalent candidates in microseconds before calling Z3.
 */
export function enumerateShortMixedCandidates(
  win: Script,
  options: { maxCandidates?: number; functions?: Record<string, string> } = {},
): Script[] {
  if (win.length < 2 || win.length > 4) return [];
  if (!win.every((op) => typeof op === 'number' && ENUM_ELIGIBLE_OPS.has(op))) return [];
  // Pure stack windows are already handled symbolically by Engine A (`stackSynth.ts`)
  if (win.every((op) => typeof op === 'number' && PURE_STACK_ONLY_OPS.has(op))) return [];

  const origBytes = scriptToBytecode(win).length;
  if (origBytes <= 1) return [];

  const origAsm = scriptToAsm(win);
  const expected = fingerprintFragment(origAsm, options.functions);
  const alphabet = buildWindowEnumAlphabet(win);
  const maxCandLen = Math.min(origBytes - 1, 2);
  const maxCandidates = options.maxCandidates ?? 250;

  const survivors: Script[] = [];
  let tested = 0;

  // Test empty sequence first (len 0)
  if (matchesFingerprint(expected, '', { requireNonRegressingCost: true, functions: options.functions })) {
    survivors.push([]);
  }

  // Test length 1
  for (const op1 of alphabet) {
    if (tested >= maxCandidates) break;
    const cand: Script = [op1];
    if (scriptToBytecode(cand).length >= origBytes) continue;
    tested += 1;
    if (matchesFingerprint(expected, scriptToAsm(cand), { requireNonRegressingCost: true, functions: options.functions })) {
      survivors.push(cand);
    }
  }

  // Test length 2 when origBytes >= 3
  if (maxCandLen >= 2 && survivors.length === 0) {
    for (const op1 of alphabet) {
      if (tested >= maxCandidates) break;
      for (const op2 of alphabet) {
        if (tested >= maxCandidates) break;
        const cand: Script = [op1, op2];
        if (scriptToBytecode(cand).length >= origBytes) continue;
        tested += 1;
        if (
          matchesFingerprint(expected, scriptToAsm(cand), {
            requireNonRegressingCost: true,
            functions: options.functions,
          })
        ) {
          survivors.push(cand);
          if (survivors.length >= 2) break;
        }
      }
      if (survivors.length >= 2) break;
    }
  }

  return survivors;
}

export interface PeepholePassResult {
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
 * Engine B pass: scans straight-line basic blocks (`2..7` ops) with both parametric
 * templates and bounded enumerative search, verifying every candidate through Stage 1
 * (`libauth` BCH_2026_05) + Stage 2 (`cashproof-ts` Z3 `exact` + `cost.higher === 'no'`).
 */
export async function runPeepholeSearchPass(
  script: Script,
  gate: VerificationGate,
  options: {
    maxWindowOps?: number;
    enableEnumSearch?: boolean;
    functions?: Record<string, string>;
    searchedEnumWindows?: Set<string>;
  } = {},
): Promise<PeepholePassResult> {
  const maxWindowOps = options.maxWindowOps ?? 7;
  const enableEnumSearch = options.enableEnumSearch ?? true;
  const searchedEnum = options.searchedEnumWindows ?? new Set<string>();

  const outScript: Script = [...script];
  const applied: PeepholePassResult['rewrites'] = [];
  const splices: ScriptSplice[] = [];
  let changed = false;

  const blocks = splitBasicBlocks(outScript);

  // Process blocks right-to-left so splices don't invalidate earlier blocks
  for (let bIdx = blocks.length - 1; bIdx >= 0; bIdx -= 1) {
    const block = blocks[bIdx];
    let blockEnd = block.end;

    // Scan windows inside block from longest (maxWindowOps) down to 2
    for (let winLen = Math.min(maxWindowOps, blockEnd - block.start); winLen >= 2; winLen -= 1) {
      let pos = block.start;
      while (pos + winLen <= blockEnd) {
        const win = outScript.slice(pos, pos + winLen);
        const origBytes = scriptToBytecode(win).length;
        const origAsm = scriptToAsm(win);

        const candidates = generateTemplateCandidates(win);
        if (candidates.length === 0 && enableEnumSearch && winLen <= 4 && gate.hasOracle() && !searchedEnum.has(origAsm)) {
          searchedEnum.add(origAsm);
          candidates.push(...enumerateShortMixedCandidates(win, { functions: options.functions }));
        }

        let matched = false;
        for (const cand of candidates) {
          const candBytes = cand.length === 0 ? 0 : scriptToBytecode(cand).length;
          if (candBytes >= origBytes) continue;

          const attempts: Array<{ s: number; e: number; repl: Script }> = [{ s: pos, e: pos + winLen, repl: cand }];
          // Only try 1-op right anchor if it pushes/grows stack (can cover a +1 peak-depth deficit)
          if (pos + winLen < blockEnd) {
            const nextOp = outScript[pos + winLen];
            const isGrowingRight =
              (nextOp instanceof Uint8Array && nextOp.length <= 4) ||
              (typeof nextOp === 'number' &&
                ((nextOp >= Op.OP_0 && nextOp <= Op.OP_16) ||
                  nextOp === Op.OP_1NEGATE ||
                  nextOp === Op.OP_DUP ||
                  nextOp === Op.OP_OVER ||
                  nextOp === Op.OP_TUCK ||
                  nextOp === Op.OP_2DUP ||
                  nextOp === Op.OP_SIZE));
            if (isGrowingRight) {
              attempts.push({ s: pos, e: pos + winLen + 1, repl: [...cand, nextOp] });
            }
          }
          // Only try 1-op left anchor if it shrinks stack (can cover a +1 peak-depth deficit)
          if (pos > block.start) {
            const prevOp = outScript[pos - 1];
            const isShrinkingLeft =
              typeof prevOp === 'number' &&
              (prevOp === Op.OP_DROP ||
                prevOp === Op.OP_2DROP ||
                prevOp === Op.OP_NIP ||
                prevOp === Op.OP_VERIFY ||
                prevOp === Op.OP_EQUALVERIFY ||
                prevOp === Op.OP_NUMEQUALVERIFY ||
                prevOp === Op.OP_ADD ||
                prevOp === Op.OP_SUB);
            if (isShrinkingLeft) {
              attempts.push({ s: pos - 1, e: pos + winLen, repl: [prevOp, ...cand] });
            }
          }

          for (const att of attempts) {
            const beforeSlice = outScript.slice(att.s, att.e);
            const beforeAsm = scriptToAsm(beforeSlice);
            const afterAsm = att.repl.length === 0 ? '' : scriptToAsm(att.repl);
            const bytesBefore = scriptToBytecode(beforeSlice).length;
            const bytesAfter = att.repl.length === 0 ? 0 : scriptToBytecode(att.repl).length;
            if (bytesAfter >= bytesBefore) continue;

            const proof = await gate.verify(beforeAsm, afterAsm, {
              requireNonRegressingCost: true,
              functions: options.functions,
            });
            if (proof.accepted) {
              const deltaOps = att.repl.length - (att.e - att.s);
              outScript.splice(att.s, att.e - att.s, ...att.repl);
              splices.push({
                scope: { kind: 'main' },
                start: att.s,
                deleteCount: att.e - att.s,
                insertCount: att.repl.length,
                beforeOps: beforeSlice,
                afterOps: [...att.repl],
              });
              blockEnd += deltaOps;
              applied.push({
                beforeAsm,
                afterAsm,
                bytesBefore,
                bytesAfter,
                costMinDelta: proof.costMinDelta,
                costMaxDelta: proof.costMaxDelta,
              });
              changed = true;
              matched = true;
              pos = Math.max(block.start, att.s);
              break;
            }
          }
          if (matched) break;
        }
        if (!matched) {
          pos += 1;
        }
      }
    }
  }

  return { script: outScript, changed, rewrites: applied, splices };
}
