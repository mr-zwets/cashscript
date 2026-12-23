import { decodeInt, Op, OpOrData, Script } from '@cashscript/utils';
import { FunctionDefinitionNode } from '../ast/AST.js';
import { CashScriptError } from '../Errors.js';

export interface AsmStackAnalysis {
  mainDepth: number;
  minMainDepth: number;
  altDepth: number;
  minAltDepth: number;
}

export class AsmStackError extends CashScriptError {}

interface StaticOpEffect {
  required: number;
  delta: number;
}

interface BranchFrame {
  kind: 'branch';
  entryMainDepth: number;
  entryAltDepth: number;
  hasElse: boolean;
  thenMainDepth?: number;
  thenAltDepth?: number;
}

interface LoopFrame {
  kind: 'loop';
  entryMainDepth: number;
  entryAltDepth: number;
}

type ControlFrame = BranchFrame | LoopFrame;

const mapEffects = (ops: Op[], effect: StaticOpEffect): Array<[Op, StaticOpEffect]> => ops.map((op) => [op, effect]);

const STATIC_OP_EFFECTS = new Map<Op, StaticOpEffect>([
  // 0 -> 0 (no-ops)
  [Op.OP_NOP, { required: 0, delta: 0 }],

  // 0 -> +1 (nullary pushes & introspection)
  ...mapEffects(
    [Op.OP_DEPTH, Op.OP_INPUTINDEX, Op.OP_TXVERSION, Op.OP_TXINPUTCOUNT, Op.OP_TXOUTPUTCOUNT, Op.OP_TXLOCKTIME],
    { required: 0, delta: 1 },
  ),

  // 1 -> 0 (unary consumers)
  ...mapEffects([Op.OP_DROP, Op.OP_VERIFY], { required: 1, delta: -1 }),

  // 1 -> 1 (unary transforms, peeks, hashes, unary introspection)
  ...mapEffects(
    [
      Op.OP_BIN2NUM,
      Op.OP_INVERT,
      Op.OP_1ADD,
      Op.OP_1SUB,
      Op.OP_NEGATE,
      Op.OP_ABS,
      Op.OP_NOT,
      Op.OP_0NOTEQUAL,
      Op.OP_RIPEMD160,
      Op.OP_SHA1,
      Op.OP_SHA256,
      Op.OP_HASH160,
      Op.OP_HASH256,
      Op.OP_CHECKLOCKTIMEVERIFY,
      Op.OP_CHECKSEQUENCEVERIFY,
      Op.OP_REVERSEBYTES,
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
    ],
    { required: 1, delta: 0 },
  ),

  // 1 -> 2 (unary duplicators / size peek)
  ...mapEffects([Op.OP_DUP, Op.OP_SIZE], { required: 1, delta: 1 }),

  // 2 -> 0 (binary verify / 2drop)
  ...mapEffects([Op.OP_2DROP, Op.OP_EQUALVERIFY, Op.OP_NUMEQUALVERIFY], {
    required: 2,
    delta: -2,
  }),

  // 2 -> 1 (binary ops, shifts, comparisons, nip)
  ...mapEffects(
    [
      Op.OP_NIP,
      Op.OP_CAT,
      Op.OP_NUM2BIN,
      Op.OP_AND,
      Op.OP_OR,
      Op.OP_XOR,
      Op.OP_EQUAL,
      Op.OP_LSHIFTNUM,
      Op.OP_RSHIFTNUM,
      Op.OP_ADD,
      Op.OP_SUB,
      Op.OP_MUL,
      Op.OP_DIV,
      Op.OP_MOD,
      Op.OP_LSHIFTBIN,
      Op.OP_RSHIFTBIN,
      Op.OP_BOOLAND,
      Op.OP_BOOLOR,
      Op.OP_NUMEQUAL,
      Op.OP_NUMNOTEQUAL,
      Op.OP_LESSTHAN,
      Op.OP_GREATERTHAN,
      Op.OP_LESSTHANOREQUAL,
      Op.OP_GREATERTHANOREQUAL,
      Op.OP_MIN,
      Op.OP_MAX,
    ],
    { required: 2, delta: -1 },
  ),

  // 2 -> 2 (swap, split)
  ...mapEffects([Op.OP_SWAP, Op.OP_SPLIT], { required: 2, delta: 0 }),

  // 2 -> 3 (over, tuck)
  ...mapEffects([Op.OP_OVER, Op.OP_TUCK], { required: 2, delta: 1 }),

  // 2 -> 4 (2dup)
  [Op.OP_2DUP, { required: 2, delta: 2 }],

  // 3 -> 0 (checkdatasigverify)
  [Op.OP_CHECKDATASIGVERIFY, { required: 3, delta: -3 }],

  // 3 -> 1 (within, checkdatasig)
  ...mapEffects([Op.OP_WITHIN, Op.OP_CHECKDATASIG], { required: 3, delta: -2 }),

  // 3 -> 3 (rot)
  [Op.OP_ROT, { required: 3, delta: 0 }],

  // 3 -> 6 (3dup)
  [Op.OP_3DUP, { required: 3, delta: 3 }],

  // 4 -> 4 (2swap)
  [Op.OP_2SWAP, { required: 4, delta: 0 }],

  // 4 -> 6 (2over)
  [Op.OP_2OVER, { required: 4, delta: 2 }],

  // 6 -> 6 (2rot)
  [Op.OP_2ROT, { required: 6, delta: 0 }],
]);

const REJECTED_DYNAMIC_OPS = new Map<Op, string>([
  [Op.OP_IFDUP, 'OP_IFDUP has a data-dependent stack delta'],
  [Op.OP_CHECKMULTISIG, 'OP_CHECKMULTISIG has a dynamic stack pop count'],
  [Op.OP_CHECKMULTISIGVERIFY, 'OP_CHECKMULTISIGVERIFY has a dynamic stack pop count'],
  [Op.OP_DEFINE, 'OP_DEFINE is not permitted inside an asm function'],
  [Op.OP_INVOKE, 'OP_INVOKE has an opaque stack effect inside an asm function'],
  [Op.OP_VER, 'OP_VER / OP_EVAL is not permitted inside an asm function'],
  [Op.OP_RETURN, 'OP_RETURN unconditionally aborts and is not permitted inside an asm function'],
  [Op.OP_RESERVED, 'OP_RESERVED is not permitted inside an asm function'],
  [
    Op.OP_ACTIVEBYTECODE,
    'OP_ACTIVEBYTECODE is not permitted inside an asm function because OP_DEFINE vs inlining changes the active bytecode',
  ],
  [
    Op.OP_CHECKSIG,
    'OP_CHECKSIG is not permitted inside an asm function because OP_DEFINE vs inlining changes the signing covered bytecode',
  ],
  [
    Op.OP_CHECKSIGVERIFY,
    'OP_CHECKSIGVERIFY is not permitted inside an asm function because OP_DEFINE vs inlining changes the signing covered bytecode',
  ],
  [
    Op.OP_CODESEPARATOR,
    'OP_CODESEPARATOR is not permitted inside an asm function because OP_DEFINE vs inlining changes the signing covered bytecode',
  ],
]);

/**
 * Verifies that a typed inline `asm function` body obeys its declared parameter and return counts:
 * 1. Never underflows the input stack (`-minMainDepth <= paramCount`) or altstack (`minAltDepth >= 0`).
 * 2. Leaves the altstack balanced (`altDepth === 0`) on exit.
 * 3. Leaves exactly `returnCount` items on the main stack (`paramCount + mainDepth === returnCount`).
 */
export function verifyAsmFunctionStack(node: FunctionDefinitionNode): AsmStackAnalysis {
  if (!node.asmBody) {
    throw new AsmStackError(node, `Internal error: verifyAsmFunctionStack called on non-asm function '${node.name}'`);
  }

  let analysis: AsmStackAnalysis;
  try {
    analysis = analyzeAsmStack(node.asmBody, node.name);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AsmStackError(node, message);
  }

  const paramCount = node.parameters.length;
  const returnCount = node.returnTypes?.length ?? 0;

  if (-analysis.minMainDepth > paramCount) {
    throw new AsmStackError(
      node,
      `asm function '${node.name}' underflows the stack: requires at least ${-analysis.minMainDepth} stack item(s), ` +
        `but only ${paramCount} parameter(s) are declared`,
    );
  }

  if (analysis.minAltDepth < 0) {
    throw new AsmStackError(node, `asm function '${node.name}' underflows the altstack`);
  }

  if (analysis.altDepth !== 0) {
    throw new AsmStackError(
      node,
      `asm function '${node.name}' leaks ${analysis.altDepth} item(s) on the altstack; altstack must be balanced on exit`,
    );
  }

  const finalDepth = paramCount + analysis.mainDepth;
  const expectedDelta = returnCount - paramCount;
  if (finalDepth !== returnCount) {
    throw new AsmStackError(
      node,
      `asm function '${node.name}' stack delta mismatch: expected net delta ${formatSigned(expectedDelta)} ` +
        `(${paramCount} param(s) -> ${returnCount} return value(s)), but body has net delta ` +
        `${formatSigned(analysis.mainDepth)} (leaves ${finalDepth} item(s) on stack)`,
    );
  }

  return analysis;
}

/**
 * Symbolically analyzes the stack and altstack depth deltas and minimum required depths
 * of a CashAssembly `Script` across straight-line ops, balanced `OP_IF`/`OP_ELSE`/`OP_ENDIF`
 * branches, and balanced `OP_BEGIN`/`OP_UNTIL` loops.
 */
export function analyzeAsmStack(script: Script, fnName: string = '<asm>'): AsmStackAnalysis {
  let mainDepth = 0;
  let minMainDepth = 0;
  let altDepth = 0;
  let minAltDepth = 0;
  let prevLiteralInt: number | undefined;
  const controlStack: ControlFrame[] = [];

  const applyMain = (required: number, delta: number): void => {
    minMainDepth = Math.min(minMainDepth, mainDepth - required);
    mainDepth += delta;
  };

  for (const op of script) {
    // 1. Data pushes & small integer literal pushes
    if (op instanceof Uint8Array || isSmallIntPush(op)) {
      prevLiteralInt = decodePushLiteralInt(op);
      applyMain(0, 1);
      continue;
    }

    // 2. Dynamic-index stack ops: OP_PICK / OP_ROLL (require immediate constant non-negative int push)
    if (op === Op.OP_PICK || op === Op.OP_ROLL) {
      const opName = op === Op.OP_PICK ? 'OP_PICK' : 'OP_ROLL';
      if (prevLiteralInt === undefined) {
        throw new Error(
          `asm function '${fnName}' uses ${opName} with a non-constant index; ` +
            `${opName} must be immediately preceded by a constant non-negative integer literal`,
        );
      }
      if (prevLiteralInt < 0) {
        throw new Error(`asm function '${fnName}' uses ${opName} with negative index ${prevLiteralInt}`);
      }
      // Index itself is at depth 0, plus (prevLiteralInt + 1) items below it => (prevLiteralInt + 2) total
      const requiredBeforeOp = prevLiteralInt + 2;
      const opDelta = op === Op.OP_PICK ? 0 : -1;
      applyMain(requiredBeforeOp, opDelta);
      prevLiteralInt = undefined;
      continue;
    }

    // Any non-push op clears the immediately-preceding literal tracker
    prevLiteralInt = undefined;

    // 3. Altstack movement
    if (op === Op.OP_TOALTSTACK) {
      applyMain(1, -1);
      altDepth += 1;
      continue;
    }
    if (op === Op.OP_FROMALTSTACK) {
      minAltDepth = Math.min(minAltDepth, altDepth - 1);
      altDepth -= 1;
      applyMain(0, 1);
      continue;
    }

    // 4. Structured control flow: OP_IF / OP_NOTIF / OP_ELSE / OP_ENDIF
    if (op === Op.OP_IF || op === Op.OP_NOTIF) {
      applyMain(1, -1);
      controlStack.push({
        kind: 'branch',
        entryMainDepth: mainDepth,
        entryAltDepth: altDepth,
        hasElse: false,
      });
      continue;
    }
    if (op === Op.OP_ELSE) {
      const top = controlStack.at(-1);
      if (!top || top.kind !== 'branch') {
        throw new Error(`asm function '${fnName}' has OP_ELSE without a matching OP_IF/OP_NOTIF`);
      }
      if (top.hasElse) {
        throw new Error(`asm function '${fnName}' has duplicate OP_ELSE in the same conditional block`);
      }
      top.hasElse = true;
      top.thenMainDepth = mainDepth;
      top.thenAltDepth = altDepth;
      mainDepth = top.entryMainDepth;
      altDepth = top.entryAltDepth;
      continue;
    }
    if (op === Op.OP_ENDIF) {
      const top = controlStack.pop();
      if (!top || top.kind !== 'branch') {
        throw new Error(`asm function '${fnName}' has OP_ENDIF without a matching OP_IF/OP_NOTIF`);
      }
      const expectedMain = top.hasElse ? top.thenMainDepth! : top.entryMainDepth;
      const expectedAlt = top.hasElse ? top.thenAltDepth! : top.entryAltDepth;
      if (mainDepth !== expectedMain || altDepth !== expectedAlt) {
        const kindDesc = top.hasElse ? 'OP_IF/OP_ELSE branches' : 'one-sided OP_IF branch';
        throw new Error(
          `asm function '${fnName}' has unbalanced ${kindDesc}: ` +
            `expected stack/altstack depth (${expectedMain}/${expectedAlt}), got (${mainDepth}/${altDepth})`,
        );
      }
      continue;
    }

    // 5. Structured loops: OP_BEGIN / OP_UNTIL
    if (op === Op.OP_BEGIN) {
      controlStack.push({
        kind: 'loop',
        entryMainDepth: mainDepth,
        entryAltDepth: altDepth,
      });
      continue;
    }
    if (op === Op.OP_UNTIL) {
      applyMain(1, -1);
      const top = controlStack.pop();
      if (!top || top.kind !== 'loop') {
        throw new Error(`asm function '${fnName}' has OP_UNTIL without a matching OP_BEGIN`);
      }
      if (mainDepth !== top.entryMainDepth || altDepth !== top.entryAltDepth) {
        throw new Error(
          `asm function '${fnName}' has unbalanced OP_BEGIN/OP_UNTIL loop body: ` +
            `expected stack/altstack depth (${top.entryMainDepth}/${top.entryAltDepth}), got (${mainDepth}/${altDepth})`,
        );
      }
      continue;
    }

    // 6. Explicitly rejected dynamic/unsafe/disabled opcodes
    const rejectedReason = REJECTED_DYNAMIC_OPS.get(op);
    if (rejectedReason !== undefined) {
      throw new Error(`asm function '${fnName}': ${rejectedReason}`);
    }

    // 7. Standard static BCH-2026 opcodes
    const effect = STATIC_OP_EFFECTS.get(op);
    if (!effect) {
      throw new Error(
        `asm function '${fnName}' uses unsupported or non-static opcode 0x${op.toString(16).padStart(2, '0')}`,
      );
    }
    applyMain(effect.required, effect.delta);
  }

  if (controlStack.length > 0) {
    const unclosed = controlStack.at(-1)!;
    const opName = unclosed.kind === 'branch' ? 'OP_IF/OP_NOTIF' : 'OP_BEGIN';
    throw new Error(`asm function '${fnName}' has unclosed ${opName} block`);
  }

  return { mainDepth, minMainDepth, altDepth, minAltDepth };
}

function isSmallIntPush(op: Op): boolean {
  return op === Op.OP_0 || op === Op.OP_1NEGATE || (op >= Op.OP_1 && op <= Op.OP_16);
}

function decodePushLiteralInt(op: OpOrData): number | undefined {
  if (op instanceof Uint8Array) {
    if (op.byteLength === 0) return 0;
    if (op.byteLength > 8) return undefined;
    try {
      const value = decodeInt(op);
      if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number(value);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (op === Op.OP_0) return 0;
  if (op === Op.OP_1NEGATE) return -1;
  if (op >= Op.OP_1 && op <= Op.OP_16) return op - Op.OP_1 + 1;
  return undefined;
}

function formatSigned(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}
