// Classification of verified `asm function` bodies (`FunctionDefinitionNode.asmBody`).
//
// `cashc` has already verified stack balance, altstack balance, and forbidden opcodes (`verifyAsmStack`).
// Here we inspect the opcode stream with an explicit allowlist of context-free pure computation ops so the
// interpreter can model pure `asm function` calls as symbolic function applications instead of tainting the
// caller with `notAnalysed`, while still accounting honestly for any verification, timelock, or introspection op.
import { utils } from 'cashc';
import type { FunctionDefinitionNode } from 'cashc/dist/frontend.js';
import type { IoKind } from './values.js';

const { Op, scriptToAsm } = utils;

type Script = NonNullable<FunctionDefinitionNode['asmBody']>;

export interface AsmBodyInfo {
  // True iff every opcode is context-free w.r.t. transaction and caller stack state (no introspection,
  // no OP_DEPTH, no timelock opcodes). May still have `hasChecks === true` when using OP_VERIFY*.
  isPure: boolean;
  // True iff the body executes any verification or timelock opcode that can enforce a spend condition.
  hasChecks: boolean;
  // Deduplicated names of verification/timelock opcodes in the body.
  checkOps: string[];
  // Deduplicated names of context-dependent/impure opcodes in the body.
  impureOps: string[];
  // Transaction fields read directly by introspection opcodes in the body (at indices not statically known).
  introspectionReads: Array<{ io: IoKind; field: string }>;
}

const VERIFY_OPS = new Set<number>([Op.OP_VERIFY, Op.OP_EQUALVERIFY, Op.OP_NUMEQUALVERIFY, Op.OP_CHECKDATASIGVERIFY]);

// Timelock, abort, signature-verify, and dynamic-dispatch opcodes are both checks and context-dependent/impure.
// Several are already rejected by `verifyAsmStack`, but classifying them here provides defense-in-depth if any
// future compiler change relaxes asm restrictions.
const IMPURE_CHECK_OPS = new Set<number>([
  Op.OP_CHECKLOCKTIMEVERIFY,
  Op.OP_CHECKSEQUENCEVERIFY,
  Op.OP_RETURN,
  Op.OP_CHECKSIGVERIFY,
  Op.OP_CHECKMULTISIGVERIFY,
  Op.OP_INVOKE,
  Op.OP_DEFINE,
  Op.OP_VER,
  Op.OP_RESERVED,
]);

// Explicit allowlist of context-free pure computation opcodes (excludes OP_DEPTH, all introspection,
// all timelock ops, and all verification ops). Any unknown/future opcode falls outside this set and is
// conservatively treated as impure.
const PURE_COMPUTATION_OPS = new Set<number>([
  // Small integer literal pushes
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
  // No-op & stack/altstack manipulation (OP_DEPTH excluded: depends on caller stack depth)
  Op.OP_NOP,
  Op.OP_TOALTSTACK,
  Op.OP_FROMALTSTACK,
  Op.OP_DROP,
  Op.OP_2DROP,
  Op.OP_DUP,
  Op.OP_2DUP,
  Op.OP_3DUP,
  Op.OP_NIP,
  Op.OP_OVER,
  Op.OP_2OVER,
  Op.OP_PICK,
  Op.OP_ROLL,
  Op.OP_ROT,
  Op.OP_2ROT,
  Op.OP_SWAP,
  Op.OP_2SWAP,
  Op.OP_TUCK,
  // Splice & byte operations
  Op.OP_CAT,
  Op.OP_SPLIT,
  Op.OP_NUM2BIN,
  Op.OP_BIN2NUM,
  Op.OP_SIZE,
  Op.OP_REVERSEBYTES,
  // Bitwise & shift operations
  Op.OP_INVERT,
  Op.OP_AND,
  Op.OP_OR,
  Op.OP_XOR,
  Op.OP_LSHIFTNUM,
  Op.OP_RSHIFTNUM,
  Op.OP_LSHIFTBIN,
  Op.OP_RSHIFTBIN,
  // Equality, comparisons & arithmetic
  Op.OP_EQUAL,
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
  Op.OP_WITHIN,
  // Context-free cryptographic hashes & data signature check (non-verifying)
  Op.OP_RIPEMD160,
  Op.OP_SHA1,
  Op.OP_SHA256,
  Op.OP_HASH160,
  Op.OP_HASH256,
  Op.OP_CHECKDATASIG,
  // Structured control flow
  Op.OP_IF,
  Op.OP_NOTIF,
  Op.OP_ELSE,
  Op.OP_ENDIF,
  Op.OP_BEGIN,
  Op.OP_UNTIL,
]);

const ASM_INTROSPECTION_FIELDS = new Map<number, [IoKind, string]>([
  [Op.OP_UTXOVALUE, ['in', 'value']],
  [Op.OP_UTXOBYTECODE, ['in', 'lockingBytecode']],
  [Op.OP_OUTPOINTTXHASH, ['in', 'outpointTransactionHash']],
  [Op.OP_OUTPOINTINDEX, ['in', 'outpointIndex']],
  [Op.OP_INPUTBYTECODE, ['in', 'unlockingBytecode']],
  [Op.OP_INPUTSEQUENCENUMBER, ['in', 'sequenceNumber']],
  [Op.OP_UTXOTOKENCATEGORY, ['in', 'tokenCategory']],
  [Op.OP_UTXOTOKENCOMMITMENT, ['in', 'nftCommitment']],
  [Op.OP_UTXOTOKENAMOUNT, ['in', 'tokenAmount']],
  [Op.OP_OUTPUTVALUE, ['out', 'value']],
  [Op.OP_OUTPUTBYTECODE, ['out', 'lockingBytecode']],
  [Op.OP_OUTPUTTOKENCATEGORY, ['out', 'tokenCategory']],
  [Op.OP_OUTPUTTOKENCOMMITMENT, ['out', 'nftCommitment']],
  [Op.OP_OUTPUTTOKENAMOUNT, ['out', 'tokenAmount']],
]);

export function analyzeAsmBody(script: Script): AsmBodyInfo {
  const checkOps = new Set<string>();
  const impureOps = new Set<string>();
  const reads = new Map<string, { io: IoKind; field: string }>();

  for (const op of script) {
    if (op instanceof Uint8Array) continue;
    if (VERIFY_OPS.has(op)) {
      checkOps.add(opName(op));
      continue;
    }
    if (IMPURE_CHECK_OPS.has(op)) {
      const name = opName(op);
      checkOps.add(name);
      impureOps.add(name);
      continue;
    }
    if (PURE_COMPUTATION_OPS.has(op)) continue;

    impureOps.add(opName(op));
    const field = ASM_INTROSPECTION_FIELDS.get(op);
    if (field) reads.set(`${field[0]}.${field[1]}`, { io: field[0], field: field[1] });
  }

  return {
    isPure: impureOps.size === 0,
    hasChecks: checkOps.size > 0,
    checkOps: [...checkOps],
    impureOps: [...impureOps],
    introspectionReads: [...reads.values()],
  };
}

export function asmHasChecks(definition: FunctionDefinitionNode): boolean {
  return definition.asmBody !== undefined && analyzeAsmBody(definition.asmBody).hasChecks;
}

export function asmNotAnalysedReason(name: string, info: AsmBodyInfo): string {
  if (info.hasChecks && !info.isPure) {
    const ops = [...new Set([...info.impureOps, ...info.checkOps])].join(', ');
    return `asm function '${name}' uses ${ops} which is not analysed`;
  }
  if (info.hasChecks) {
    return `asm function '${name}' executes ${info.checkOps.join(', ')} which is not analysed`;
  }
  return `asm function '${name}' uses ${info.impureOps.join(', ')}`;
}

function opName(op: number): string {
  return scriptToAsm([op]) || `0x${op.toString(16).padStart(2, '0')}`;
}
