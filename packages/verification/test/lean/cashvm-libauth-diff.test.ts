// Bit-for-Bit Differential Test Suite: `CashVmKernel.lean` vs. `@bitauth/libauth` (`BCH_2026_05`).
//
// Executes 140+ diverse concrete BCH_2026_05 test cases — ScriptNum/truthiness edge cases,
// all stack/arithmetic/logic/comparison/splice/verify opcodes, control flow & OP_BEGIN..OP_UNTIL
// loops, native introspection & CashTokens CHIP-2022-02 category/amount encoding, and all 4 live
// `cashc`-compiled vault-protocol contracts (Vault, Proof, Minter, MintGuard) — through BOTH:
//   1. `CashVmKernel.execFuel` + `acceptsStack` via `CashVmDiffMain.lean` (Lean 4.20.0)
//   2. `@bitauth/libauth` `createVirtualMachineBch2026(true)` on real constructed BCH transactions
// asserting 0 verdict disagreements and identical final stacks on every accepting execution.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createVirtualMachineBch2026,
  encodeDataPush,
  type Output as LibauthOutput,
  type Transaction,
} from '@bitauth/libauth';
import { compileFile } from 'cashc';
import { Op, asmToScript, inlineFunctions, opName } from '../../src/engine/script/script.js';
import type { Artifact } from '../../src/engine/script/wholeSystem.js';
import { compileLeanModules, isLeanAvailable, resolveLeanBin, resolveLeanSourceDir } from '../../src/lean/leanRunner.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEAN_SRC_DIR = resolveLeanSourceDir('CashVmKernel.lean');
const PROTOCOL_DIR = path.resolve(HERE, '../../examples/vault-protocol');
const LEAN_BIN = resolveLeanBin();
const HAS_LEAN = isLeanAvailable(LEAN_BIN);

const vm = createVirtualMachineBch2026(true);

type ScriptSlot = 0 | 1 | 2 | 3 | 4; // 0=mintGuard, 1=minter, 2=vault, 3=proof, 4=external
type CapKind = 'none' | 'imm' | 'mut' | 'mint';

interface DiffToken {
  catIdx: number;
  ftAmount: bigint;
  cap: CapKind;
  commitment?: Uint8Array;
}

interface DiffUtxo {
  scriptSlot: ScriptSlot;
  value: bigint;
  token?: DiffToken;
  /** 32-byte outpoint txid in script/display byte order (reversed for libauth wire order). */
  outpointTxid?: Uint8Array;
  outpointVout?: number;
  sequence?: number;
}

type OpToken = string; // e.g. 'OP_1', 'OP_ADD', 'PUSH:0x80'

interface DiffCase {
  id: string;
  group: string;
  activeIdx: number;
  /** Optional custom lockingBytecodes per ScriptSlot (overridden at activeIdx with P2SH32 of scriptOps). */
  scripts?: Partial<Record<ScriptSlot, Uint8Array>>;
  /** 32-byte category IDs in script/display byte order (reversed for libauth wire order). */
  categories?: Uint8Array[];
  inputs: DiffUtxo[];
  outputs: DiffUtxo[];
  version?: number;
  locktime?: number;
  /** Bottom-to-top initial stack items (natural BCH push order; reversed for Lean head=top). */
  initStack?: Uint8Array[];
  /** Optional constructor args pushed inside redeemScript (bottom-to-top, AFTER initStack). */
  constructorArgs?: Uint8Array[];
  scriptOps: OpToken[];
  /** Optional sanity expectation so we verify we actually test both ACCEPT and REJECT paths. */
  expectAccept?: boolean;
}

interface EvalOutcome {
  accepted: boolean;
  /** Bottom-to-top final stack (only meaningful when accepted or non-error). */
  stackHex: string[];
  /** Per-input redeem-script body opCost (with BCHN OP_DEFINE body-push patch). */
  opCost: number;
  detail: string;
}

const OP_BY_NAME = new Map<string, number>();
for (const [key, val] of Object.entries(Op)) {
  if (typeof val === 'number') {
    OP_BY_NAME.set(key, val);
  }
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length === 0) return new Uint8Array();
  if (clean.length % 2 !== 0) throw new Error(`Odd hex length: ${hex}`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((acc, p) => acc + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function hash256(data: Uint8Array): Uint8Array {
  const h1 = createHash('sha256').update(data).digest();
  return new Uint8Array(createHash('sha256').update(h1).digest());
}

function makeP2sh32Lock(redeemScript: Uint8Array): Uint8Array {
  return Uint8Array.from([0xaa, 0x20, ...hash256(redeemScript), 0x87]);
}

function makeDummyP2sh32(tag: number): Uint8Array {
  return makeP2sh32Lock(Uint8Array.from([0x51, 0x6a, tag]));
}

function makeCat32(fillByte: number): Uint8Array {
  const cat = new Uint8Array(32).fill(fillByte);
  cat[0] = fillByte;
  cat[31] = (fillByte ^ 0x5a) & 0xff;
  return cat;
}

function encodeBchInt(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array();
  const neg = n < 0n;
  let mag = neg ? -n : n;
  const bytes: number[] = [];
  while (mag > 0n) {
    bytes.push(Number(mag & 0xffn));
    mag >>= 8n;
  }
  if ((bytes[bytes.length - 1] & 0x80) !== 0) {
    bytes.push(neg ? 0x80 : 0x00);
  } else if (neg) {
    bytes[bytes.length - 1] |= 0x80;
  }
  return Uint8Array.from(bytes);
}

function serializeOpTokens(ops: OpToken[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const tok of ops) {
    if (tok.startsWith('PUSH:')) {
      const data = hexToBytes(tok.slice(5));
      parts.push(encodeDataPush(data));
    } else {
      const code = OP_BY_NAME.get(tok);
      if (code === undefined) throw new Error(`Unknown opcode token: ${tok}`);
      parts.push(Uint8Array.of(code));
    }
  }
  return concatBytes(parts);
}

function artifactToOpTokens(bytecode: string): OpToken[] {
  const script = inlineFunctions(asmToScript(bytecode));
  return script.map((item) => {
    if (item instanceof Uint8Array) {
      if (item.length === 0) return 'OP_0';
      return `PUSH:${bytesToHex(item)}`;
    }
    return opName(item);
  });
}

function resolveScriptsForCase(c: DiffCase): {
  scripts: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  redeemScript: Uint8Array;
} {
  const ctorPushes = (c.constructorArgs ?? []).map((arg) => encodeDataPush(arg));
  const bodyBytes = serializeOpTokens(c.scriptOps);
  const redeemScript = concatBytes([...ctorPushes, bodyBytes]);
  const activeLock = makeP2sh32Lock(redeemScript);

  const scripts: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array] = [
    c.scripts?.[0] ?? makeDummyP2sh32(0x10),
    c.scripts?.[1] ?? makeDummyP2sh32(0x20),
    c.scripts?.[2] ?? makeDummyP2sh32(0x30),
    c.scripts?.[3] ?? makeDummyP2sh32(0x40),
    c.scripts?.[4] ?? makeDummyP2sh32(0x50),
  ];
  const activeSlot = c.inputs[c.activeIdx]?.scriptSlot ?? 0;
  scripts[activeSlot] = activeLock;

  return { scripts, redeemScript };
}

function toLibauthOutput(
  utxo: DiffUtxo,
  scripts: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array],
  categories: Uint8Array[],
): LibauthOutput {
  const out: LibauthOutput = {
    lockingBytecode: scripts[utxo.scriptSlot],
    valueSatoshis: utxo.value,
  };
  if (utxo.token) {
    const catDisplay = categories[utxo.token.catIdx];
    if (!catDisplay) throw new Error(`Missing category index ${utxo.token.catIdx}`);
    const capMap: Record<Exclude<CapKind, 'none'>, 'none' | 'mutable' | 'minting'> = {
      imm: 'none',
      mut: 'mutable',
      mint: 'minting',
    };
    out.token = {
      amount: utxo.token.ftAmount,
      // libauth stores category in wire byte order and reverses it on OP_UTXOTOKENCATEGORY / OP_OUTPUTTOKENCATEGORY.
      category: catDisplay.slice().reverse(),
      ...(utxo.token.cap !== 'none'
        ? { nft: { capability: capMap[utxo.token.cap], commitment: utxo.token.commitment ?? new Uint8Array() } }
        : {}),
    };
  }
  return out;
}

function defaultOutpointTxidDisplay(idx: number): Uint8Array {
  return new Uint8Array(32).fill((idx + 1) & 0xff);
}

function evalCaseInLibauth(c: DiffCase): EvalOutcome {
  const { scripts, redeemScript } = resolveScriptsForCase(c);
  const categories = c.categories ?? [makeCat32(0xaa), makeCat32(0xbb)];
  const sourceOutputs = c.inputs.map((u) => toLibauthOutput(u, scripts, categories));
  const outputs = c.outputs.map((u) => toLibauthOutput(u, scripts, categories));

  const initItems = c.initStack ?? [];
  const ctorItems = c.constructorArgs ?? [];
  const unlockingPushes = [...initItems, redeemScript].map((item) => encodeDataPush(item));
  const unlockingBytecode = concatBytes(unlockingPushes);

  const transaction: Transaction = {
    version: c.version === undefined ? 2 : c.version >>> 0,
    locktime: c.locktime ?? 0,
    inputs: c.inputs.map((u, idx) => ({
      outpointIndex: u.outpointVout ?? idx,
      // libauth reverses outpointTransactionHash on OP_OUTPOINTTXHASH, so wire order is reversed display order.
      outpointTransactionHash: (u.outpointTxid ?? defaultOutpointTxidDisplay(idx)).slice().reverse(),
      sequenceNumber: u.sequence ?? 0xffffffff,
      unlockingBytecode: idx === c.activeIdx ? unlockingBytecode : new Uint8Array(),
    })),
    outputs,
  };

  const state = vm.evaluate({ inputIndex: c.activeIdx, sourceOutputs, transaction });
  const verdict = vm.stateSuccess(state);

  // Subtract deterministic unlocking + P2SH32 locking + constructor-push opCost to isolate redeem-body opCost,
  // and add the BCHN May 2026 OP_DEFINE body-push cost patch (`sum(body.length)` over defined functions).
  const unlockingOpCost =
    (initItems.length + 1) * 100 + initItems.reduce((acc, item) => acc + item.length, 0) + redeemScript.length;
  const hashIters = 1 + (1 + Math.floor((redeemScript.length + 8) / 64));
  const p2sh32LockOpCost = 300 + 32 + 32 + 1 + hashIters * 192;
  const ctorOpCost = ctorItems.length * 100 + ctorItems.reduce((acc, item) => acc + item.length, 0);
  const bchnDefineBodyCostPatch = Object.values(state.functionTable).reduce((acc, body) => acc + body.length, 0);
  const redeemBodyOpCost =
    verdict === true
      ? state.metrics.operationCost - unlockingOpCost - p2sh32LockOpCost - ctorOpCost + bchnDefineBodyCostPatch
      : 0;

  return {
    accepted: verdict === true,
    stackHex: state.stack.map(bytesToHex),
    opCost: redeemBodyOpCost,
    detail: verdict === true ? 'ACCEPT' : verdict,
  };
}

function formatUtxoForLean(u: DiffUtxo, idx: number, isInput: boolean): string {
  const tok = u.token
    ? u.token.commitment && u.token.commitment.length > 0
      ? `${u.token.catIdx};${u.token.ftAmount.toString()};${u.token.cap};${bytesToHex(u.token.commitment)}`
      : `${u.token.catIdx};${u.token.ftAmount.toString()};${u.token.cap}`
    : 'none';
  if (!isInput) {
    return `${u.scriptSlot}:${u.value.toString()}:${tok}`;
  }
  const txid = bytesToHex(u.outpointTxid ?? defaultOutpointTxidDisplay(idx));
  const vout = u.outpointVout ?? idx;
  const seq = u.sequence ?? 0xffffffff;
  return `${u.scriptSlot}:${u.value.toString()}:${tok}:${txid}:${vout}:${seq}`;
}

function formatCaseForLean(c: DiffCase): string {
  const { scripts } = resolveScriptsForCase(c);
  const categories = c.categories ?? [makeCat32(0xaa), makeCat32(0xbb)];
  const scriptsCsv = scripts.map(bytesToHex).join(',');
  const catsCsv = categories.map(bytesToHex).join(',');
  const insCsv = c.inputs.length > 0 ? c.inputs.map((u, idx) => formatUtxoForLean(u, idx, true)).join(',') : '-';
  const outsCsv = c.outputs.length > 0 ? c.outputs.map((u, idx) => formatUtxoForLean(u, idx, false)).join(',') : '-';
  // Combine initStack + constructorArgs in push order (bottom-to-top), then reverse for Lean (head=top).
  const fullPushOrder = [...(c.initStack ?? []), ...(c.constructorArgs ?? [])];
  const leanStackCsv = fullPushOrder.length > 0 ? fullPushOrder.slice().reverse().map(bytesToHex).join(',') : '-';
  const opsStr = c.scriptOps.length > 0 ? c.scriptOps.join(' ') : '-';
  const ver = c.version ?? 2;
  const lock = c.locktime ?? 0;
  return [
    c.id,
    String(c.activeIdx),
    scriptsCsv,
    catsCsv,
    insCsv,
    outsCsv,
    leanStackCsv,
    opsStr,
    String(ver),
    String(lock),
  ].join('|');
}

function evalBatchInLean(cases: DiffCase[], oleanDir: string): Map<string, EvalOutcome> {
  const casesFile = path.join(oleanDir, 'batch-cases.txt');
  fs.writeFileSync(casesFile, `${cases.map(formatCaseForLean).join('\n')}\n`, 'utf8');
  const out = execFileSync(LEAN_BIN, ['--run', path.join(LEAN_SRC_DIR, 'CashVmDiffMain.lean'), casesFile], {
    cwd: LEAN_SRC_DIR,
    env: { ...process.env, LEAN_PATH: oleanDir },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  const results = new Map<string, EvalOutcome>();
  for (const raw of out.trim().split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|');
    const id = parts[0];
    const verdict = parts[1];
    if (verdict === 'ACCEPT') {
      const stkCsv = parts[2];
      const opCost = Number(parts[3] ?? '0');
      // Lean prints top-to-bottom; reverse to match libauth bottom-to-top stack order.
      const stackHex = stkCsv === '-' ? [] : stkCsv.split(',').reverse();
      results.set(id, { accepted: true, stackHex, opCost, detail: 'ACCEPT' });
    } else if (verdict === 'REJECT') {
      const reason = parts[2];
      const stkCsv = parts[3] ?? '-';
      const opCost = Number(parts[4] ?? '0');
      const stackHex = stkCsv === '-' ? [] : stkCsv.split(',').reverse();
      results.set(id, { accepted: false, stackHex, opCost, detail: reason });
    } else {
      throw new Error(`Lean runner error on line: ${line}`);
    }
  }
  return results;
}

function simpleCase(
  id: string,
  group: string,
  scriptOps: OpToken[],
  opts?: { initStack?: Uint8Array[]; expectAccept?: boolean },
): DiffCase {
  return {
    id,
    group,
    activeIdx: 0,
    inputs: [{ scriptSlot: 0, value: 10_000n }],
    outputs: [{ scriptSlot: 4, value: 9_000n }],
    initStack: opts?.initStack,
    scriptOps,
    expectAccept: opts?.expectAccept,
  };
}

function buildAllDiffCases(): DiffCase[] {
  const cases: DiffCase[] = [];
  const catSys = makeCat32(0xaa);
  const catProof = makeCat32(0xbb);
  const catOther = makeCat32(0xcc);

  // =========================================================================
  // 1. ScriptNum & Truthiness Edge Cases
  // =========================================================================
  const pushBytes = (hex: string): OpToken => `PUSH:${hex}`;
  const pushInt = (n: bigint): OpToken => `PUSH:${bytesToHex(encodeBchInt(n))}`;

  cases.push(
    simpleCase('truth_empty_false', 'scriptnum-truthiness', ['OP_0'], { expectAccept: false }),
    simpleCase('truth_0x00_false', 'scriptnum-truthiness', [pushBytes('0x00')], { expectAccept: false }),
    simpleCase('truth_negzero_0x80_false', 'scriptnum-truthiness', [pushBytes('0x80')], { expectAccept: false }),
    simpleCase('truth_0x0000_false', 'scriptnum-truthiness', [pushBytes('0x0000')], { expectAccept: false }),
    simpleCase('truth_0x0080_false', 'scriptnum-truthiness', [pushBytes('0x0080')], { expectAccept: false }),
    simpleCase('truth_0x000080_false', 'scriptnum-truthiness', [pushBytes('0x000080')], { expectAccept: false }),
    simpleCase('truth_0x01_true', 'scriptnum-truthiness', ['OP_1'], { expectAccept: true }),
    simpleCase('truth_0x81_neg1_true', 'scriptnum-truthiness', ['OP_1NEGATE'], { expectAccept: true }),
    simpleCase('truth_0x02_true', 'scriptnum-truthiness', ['OP_2'], { expectAccept: true }),
    simpleCase('truth_0x8000_128_true', 'scriptnum-truthiness', [pushBytes('0x8000')], { expectAccept: true }),
    simpleCase('truth_0x0001_256_true', 'scriptnum-truthiness', [pushBytes('0x0001')], { expectAccept: true }),
    simpleCase('cleanstack_empty_reject', 'scriptnum-truthiness', ['OP_1', 'OP_DROP'], { expectAccept: false }),
    simpleCase('cleanstack_two_true_reject', 'scriptnum-truthiness', ['OP_1', 'OP_1'], { expectAccept: false }),
    simpleCase('cleanstack_false_then_true_reject', 'scriptnum-truthiness', ['OP_0', 'OP_1'], { expectAccept: false }),
    // Boundary ScriptNum arithmetic & exact byte representations
    simpleCase('num_0_plus_0_is_empty', 'scriptnum-truthiness', ['OP_0', 'OP_0', 'OP_ADD', 'OP_0', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase('num_1_plus_neg1_is_empty', 'scriptnum-truthiness', ['OP_1', 'OP_1NEGATE', 'OP_ADD', 'OP_0', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'num_127_plus_1_eq_0x8000',
      'scriptnum-truthiness',
      [pushInt(127n), 'OP_1ADD', pushBytes('0x8000'), 'OP_EQUAL'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'num_128_minus_1_eq_0x7f',
      'scriptnum-truthiness',
      [pushInt(128n), 'OP_1SUB', pushBytes('0x7f'), 'OP_EQUAL'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'num_neg127_minus_1_eq_0x8080',
      'scriptnum-truthiness',
      [pushInt(-127n), 'OP_1SUB', pushBytes('0x8080'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'num_neg128_plus_1_eq_0xff',
      'scriptnum-truthiness',
      [pushInt(-128n), 'OP_1ADD', pushBytes('0xff'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'num_32767_plus_1_eq_0x008000',
      'scriptnum-truthiness',
      [pushInt(32767n), 'OP_1ADD', pushBytes('0x008000'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'num_neg32768_minus_1_eq_0x018080',
      'scriptnum-truthiness',
      [pushInt(-32768n), 'OP_1SUB', pushBytes('0x018080'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'num_bigint_2pow63_plus_1',
      'scriptnum-truthiness',
      [pushInt(1n << 63n), 'OP_1ADD', pushInt((1n << 63n) + 1n), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'num_bigint_neg_2pow100_add',
      'scriptnum-truthiness',
      [pushInt(-(1n << 100n)), pushInt(-(1n << 100n)), 'OP_ADD', pushInt(-(1n << 101n)), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    // Non-minimal ScriptNum rejections
    simpleCase('nonmin_0x00_1add_reject', 'scriptnum-truthiness', [pushBytes('0x00'), 'OP_1ADD'], { expectAccept: false }),
    simpleCase('nonmin_0x80_1add_reject', 'scriptnum-truthiness', [pushBytes('0x80'), 'OP_1ADD'], { expectAccept: false }),
    simpleCase('nonmin_0x0080_not_reject', 'scriptnum-truthiness', [pushBytes('0x0080'), 'OP_NOT'], { expectAccept: false }),
    simpleCase('nonmin_0x0100_1add_reject', 'scriptnum-truthiness', [pushBytes('0x0100'), 'OP_1ADD'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_0x0180_negate_reject', 'scriptnum-truthiness', [pushBytes('0x0180'), 'OP_NEGATE'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_0x7f00_0notequal_reject', 'scriptnum-truthiness', [pushBytes('0x7f00'), 'OP_0NOTEQUAL'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_0x7f80_1add_reject', 'scriptnum-truthiness', [pushBytes('0x7f80'), 'OP_1ADD'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_0x800080_1add_reject', 'scriptnum-truthiness', [pushBytes('0x800080'), 'OP_1ADD'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_0x800000_1sub_reject', 'scriptnum-truthiness', [pushBytes('0x800000'), 'OP_1SUB'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_second_arg_add_reject', 'scriptnum-truthiness', [pushBytes('0x00'), 'OP_1', 'OP_ADD'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_top_arg_add_reject', 'scriptnum-truthiness', ['OP_1', pushBytes('0x00'), 'OP_ADD'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_booland_no_shortcircuit_reject', 'scriptnum-truthiness', ['OP_0', pushBytes('0x80'), 'OP_BOOLAND'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_boolor_no_shortcircuit_reject', 'scriptnum-truthiness', ['OP_1', pushBytes('0x80'), 'OP_BOOLOR'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_numequal_reject', 'scriptnum-truthiness', [pushBytes('0x80'), 'OP_0', 'OP_NUMEQUAL'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_lessthan_reject', 'scriptnum-truthiness', ['OP_0', pushBytes('0x80'), 'OP_LESSTHAN'], {
      expectAccept: false,
    }),
    simpleCase('nonmin_split_pos_reject', 'scriptnum-truthiness', [pushBytes('0x1122'), pushBytes('0x00'), 'OP_SPLIT'], {
      expectAccept: false,
    }),
  );

  // =========================================================================
  // 2. Stack, Arithmetic, Comparison, Logic, Splice, Verify Opcodes
  // =========================================================================
  cases.push(
    // Small push opcodes OP_1..OP_16
    simpleCase(
      'op_push_small_1_to_16',
      'opcodes-stack',
      [
        'OP_1',
        'OP_2',
        'OP_ADD',
        'OP_3',
        'OP_NUMEQUALVERIFY',
        'OP_4',
        'OP_5',
        'OP_ADD',
        'OP_9',
        'OP_NUMEQUALVERIFY',
        'OP_6',
        'OP_7',
        'OP_ADD',
        'OP_13',
        'OP_NUMEQUALVERIFY',
        'OP_8',
        'OP_10',
        'OP_ADD',
        'OP_16',
        'OP_SUB',
        'OP_2',
        'OP_NUMEQUALVERIFY',
        'OP_11',
        'OP_12',
        'OP_ADD',
        'OP_14',
        'OP_SUB',
        'OP_9',
        'OP_NUMEQUALVERIFY',
        'OP_15',
        'OP_16',
        'OP_SUB',
        'OP_1NEGATE',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    // Stack ops
    simpleCase('op_dup_ok', 'opcodes-stack', ['OP_5', 'OP_DUP', 'OP_NUMEQUAL'], { expectAccept: true }),
    simpleCase('op_dup_empty_reject', 'opcodes-stack', ['OP_DUP'], { expectAccept: false }),
    simpleCase('op_drop_ok', 'opcodes-stack', ['OP_1', 'OP_2', 'OP_DROP'], { expectAccept: true }),
    simpleCase('op_drop_empty_reject', 'opcodes-stack', ['OP_DROP'], { expectAccept: false }),
    simpleCase('op_2drop_ok', 'opcodes-stack', ['OP_1', 'OP_2', 'OP_3', 'OP_2DROP'], { expectAccept: true }),
    simpleCase('op_2drop_underflow_reject', 'opcodes-stack', ['OP_1', 'OP_2DROP'], { expectAccept: false }),
    simpleCase('op_swap_ok', 'opcodes-stack', ['OP_1', 'OP_2', 'OP_SWAP', 'OP_SUB', 'OP_1', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('op_over_ok', 'opcodes-stack', ['OP_3', 'OP_7', 'OP_OVER', 'OP_3', 'OP_NUMEQUALVERIFY', 'OP_2DROP', 'OP_1'], {
      expectAccept: true,
    }),
    simpleCase(
      'op_rot_order',
      'opcodes-stack',
      ['OP_1', 'OP_2', 'OP_3', 'OP_ROT', 'OP_1', 'OP_NUMEQUALVERIFY', 'OP_3', 'OP_NUMEQUALVERIFY', 'OP_2', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase('op_rot_underflow_reject', 'opcodes-stack', ['OP_1', 'OP_2', 'OP_ROT'], { expectAccept: false }),
    simpleCase('op_nip_order', 'opcodes-stack', ['OP_1', 'OP_9', 'OP_NIP', 'OP_9', 'OP_NUMEQUAL'], { expectAccept: true }),
    simpleCase(
      'op_tuck_order',
      'opcodes-stack',
      ['OP_1', 'OP_2', 'OP_TUCK', 'OP_2', 'OP_NUMEQUALVERIFY', 'OP_1', 'OP_NUMEQUALVERIFY', 'OP_2', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'op_pick_0_and_2',
      'opcodes-stack',
      [
        'OP_10',
        'OP_11',
        'OP_12',
        'OP_2',
        'OP_PICK',
        'OP_10',
        'OP_NUMEQUALVERIFY',
        'OP_0',
        'OP_PICK',
        'OP_12',
        'OP_NUMEQUALVERIFY',
        'OP_2DROP',
        'OP_DROP',
        'OP_1',
      ],
      { expectAccept: true },
    ),
    simpleCase('op_pick_neg_reject', 'opcodes-stack', ['OP_1', 'OP_1NEGATE', 'OP_PICK'], { expectAccept: false }),
    simpleCase('op_pick_oob_reject', 'opcodes-stack', ['OP_1', 'OP_2', 'OP_PICK'], { expectAccept: false }),
    simpleCase('op_pick_nonmin_reject', 'opcodes-stack', ['OP_1', pushBytes('0x00'), 'OP_PICK'], { expectAccept: false }),
    simpleCase(
      'op_roll_order',
      'opcodes-stack',
      [
        'OP_10',
        'OP_11',
        'OP_12',
        'OP_2',
        'OP_ROLL',
        'OP_10',
        'OP_NUMEQUALVERIFY',
        'OP_0',
        'OP_ROLL',
        'OP_12',
        'OP_NUMEQUALVERIFY',
        'OP_11',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('op_roll_neg_reject', 'opcodes-stack', ['OP_1', 'OP_1NEGATE', 'OP_ROLL'], { expectAccept: false }),
    simpleCase('op_roll_oob_reject', 'opcodes-stack', ['OP_1', 'OP_1', 'OP_ROLL'], { expectAccept: false }),
    simpleCase(
      'op_depth_ok',
      'opcodes-stack',
      ['OP_1', 'OP_2', 'OP_3', 'OP_DEPTH', 'OP_3', 'OP_NUMEQUALVERIFY', 'OP_2DROP', 'OP_DROP', 'OP_1'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'op_altstack_roundtrip',
      'opcodes-stack',
      ['OP_7', 'OP_TOALTSTACK', 'OP_3', 'OP_FROMALTSTACK', 'OP_ADD', 'OP_10', 'OP_NUMEQUAL'],
      {
        expectAccept: true,
      },
    ),
    simpleCase('op_altstack_leftover_accept', 'opcodes-stack', ['OP_7', 'OP_TOALTSTACK', 'OP_1'], { expectAccept: true }),
    simpleCase('op_fromaltstack_empty_reject', 'opcodes-stack', ['OP_FROMALTSTACK'], { expectAccept: false }),

    // Arithmetic & logic
    simpleCase(
      'op_negate_pos_neg_zero',
      'opcodes-arith',
      [
        'OP_5',
        'OP_NEGATE',
        pushInt(-5n),
        'OP_EQUALVERIFY',
        pushInt(-128n),
        'OP_NEGATE',
        pushInt(128n),
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_NEGATE',
        'OP_0',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('op_sub_neg_result', 'opcodes-arith', ['OP_3', 'OP_10', 'OP_SUB', pushInt(-7n), 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'op_not_cases',
      'opcodes-logic',
      [
        'OP_0',
        'OP_NOT',
        'OP_1',
        'OP_EQUALVERIFY',
        'OP_1',
        'OP_NOT',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_5',
        'OP_NOT',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_1NEGATE',
        'OP_NOT',
        'OP_0',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_0notequal_cases',
      'opcodes-logic',
      [
        'OP_0',
        'OP_0NOTEQUAL',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_1NEGATE',
        'OP_0NOTEQUAL',
        'OP_1',
        'OP_EQUALVERIFY',
        'OP_16',
        'OP_0NOTEQUAL',
        'OP_1',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_booland_matrix',
      'opcodes-logic',
      [
        'OP_0',
        'OP_0',
        'OP_BOOLAND',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_1',
        'OP_BOOLAND',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_1',
        'OP_0',
        'OP_BOOLAND',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_1NEGATE',
        'OP_2',
        'OP_BOOLAND',
        'OP_1',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_boolor_matrix',
      'opcodes-logic',
      [
        'OP_0',
        'OP_0',
        'OP_BOOLOR',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_1NEGATE',
        'OP_BOOLOR',
        'OP_1',
        'OP_EQUALVERIFY',
        'OP_5',
        'OP_0',
        'OP_BOOLOR',
        'OP_1',
        'OP_EQUALVERIFY',
        'OP_2',
        'OP_3',
        'OP_BOOLOR',
        'OP_1',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),

    // Comparisons & verify
    simpleCase(
      'op_equal_bytes_exact',
      'opcodes-cmp',
      [
        pushBytes('0x00'),
        'OP_0',
        'OP_EQUAL',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0x80'),
        'OP_0',
        'OP_EQUAL',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0xdeadbeef'),
        pushBytes('0xdeadbeef'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('op_equalverify_fail', 'opcodes-cmp', [pushBytes('0x01'), pushBytes('0x02'), 'OP_EQUALVERIFY', 'OP_1'], {
      expectAccept: false,
    }),
    simpleCase(
      'op_numequal_and_neq',
      'opcodes-cmp',
      [
        'OP_5',
        'OP_5',
        'OP_NUMEQUALVERIFY',
        'OP_5',
        'OP_6',
        'OP_NUMEQUAL',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_5',
        'OP_6',
        'OP_NUMNOTEQUAL',
        'OP_1',
        'OP_EQUALVERIFY',
        'OP_5',
        'OP_5',
        'OP_NUMNOTEQUAL',
        'OP_0',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('op_numequalverify_fail', 'opcodes-cmp', ['OP_1', 'OP_2', 'OP_NUMEQUALVERIFY', 'OP_1'], {
      expectAccept: false,
    }),
    simpleCase(
      'op_order_comparisons',
      'opcodes-cmp',
      [
        'OP_1NEGATE',
        'OP_0',
        'OP_LESSTHAN',
        'OP_VERIFY',
        'OP_0',
        'OP_0',
        'OP_LESSTHAN',
        'OP_NOT',
        'OP_VERIFY',
        'OP_2',
        'OP_1',
        'OP_GREATERTHAN',
        'OP_VERIFY',
        'OP_1',
        'OP_1',
        'OP_GREATERTHAN',
        'OP_NOT',
        'OP_VERIFY',
        'OP_1',
        'OP_1',
        'OP_LESSTHANOREQUAL',
        'OP_VERIFY',
        'OP_2',
        'OP_1',
        'OP_LESSTHANOREQUAL',
        'OP_NOT',
        'OP_VERIFY',
        'OP_1',
        'OP_1',
        'OP_GREATERTHANOREQUAL',
        'OP_VERIFY',
        'OP_1NEGATE',
        'OP_0',
        'OP_GREATERTHANOREQUAL',
        'OP_NOT',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_verify_truthy_noncanonical',
      'opcodes-cmp',
      [pushBytes('0x81'), 'OP_VERIFY', pushBytes('0x02'), 'OP_VERIFY', 'OP_1'],
      {
        expectAccept: true,
      },
    ),
    simpleCase('op_verify_0x80_reject', 'opcodes-cmp', [pushBytes('0x80'), 'OP_VERIFY', 'OP_1'], { expectAccept: false }),
    simpleCase('op_verify_0x0080_reject', 'opcodes-cmp', [pushBytes('0x0080'), 'OP_VERIFY', 'OP_1'], {
      expectAccept: false,
    }),

    // Splice & BIN2NUM / NUM2BIN
    simpleCase(
      'op_cat_order',
      'opcodes-splice',
      [
        pushBytes('0xaa11'),
        pushBytes('0xbb22'),
        'OP_CAT',
        pushBytes('0xaa11bb22'),
        'OP_EQUALVERIFY',
        'OP_0',
        pushBytes('0xff'),
        'OP_CAT',
        pushBytes('0xff'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    // BCH_2026_05 maxStackItemSize = 10,000 bytes enforcement on OP_CAT / OP_NUM2BIN / OP_ADD
    simpleCase(
      'op_cat_10000_exact_accept',
      'opcodes-splice',
      ['OP_1', pushInt(5000n), 'OP_NUM2BIN', 'OP_DUP', 'OP_CAT', 'OP_SIZE', pushInt(10000n), 'OP_NUMEQUAL', 'OP_NIP'],
      { expectAccept: true },
    ),
    simpleCase(
      'op_cat_10001_overflow_reject',
      'opcodes-splice',
      ['OP_1', pushInt(5000n), 'OP_NUM2BIN', 'OP_1', pushInt(5001n), 'OP_NUM2BIN', 'OP_CAT'],
      { expectAccept: false },
    ),
    simpleCase(
      'op_cat_doubling_overflow_reject',
      'opcodes-splice',
      ['OP_1', pushInt(1000n), 'OP_NUM2BIN', 'OP_DUP', 'OP_CAT', 'OP_DUP', 'OP_CAT', 'OP_DUP', 'OP_CAT', 'OP_DUP', 'OP_CAT'],
      { expectAccept: false },
    ),
    simpleCase(
      'op_num2bin_10000_exact_accept',
      'opcodes-splice',
      ['OP_1', pushInt(10000n), 'OP_NUM2BIN', 'OP_SIZE', pushInt(10000n), 'OP_NUMEQUAL', 'OP_NIP'],
      { expectAccept: true },
    ),
    simpleCase('op_num2bin_10001_overflow_reject', 'opcodes-splice', ['OP_1', pushInt(10001n), 'OP_NUM2BIN'], {
      expectAccept: false,
    }),
    simpleCase(
      'op_add_10000_exact_accept',
      'opcodes-arith',
      [
        'OP_DROP',
        'OP_0',
        pushInt(9999n),
        'OP_NUM2BIN',
        pushBytes('0x3f'),
        'OP_CAT',
        'OP_DUP',
        'OP_ADD',
        'OP_SIZE',
        pushInt(10000n),
        'OP_NUMEQUAL',
        'OP_NIP',
      ],
      {
        initStack: [new Uint8Array(64)],
        expectAccept: true,
      },
    ),
    simpleCase(
      'op_add_10000_overflow_reject',
      'opcodes-arith',
      ['OP_DROP', 'OP_0', pushInt(9999n), 'OP_NUM2BIN', pushBytes('0x7f'), 'OP_CAT', 'OP_DUP', 'OP_ADD'],
      {
        initStack: [new Uint8Array(64)],
        expectAccept: false,
      },
    ),
    simpleCase(
      'op_split_order_and_bounds',
      'opcodes-splice',
      [
        pushBytes('0x11223344'),
        'OP_2',
        'OP_SPLIT',
        pushBytes('0x3344'),
        'OP_EQUALVERIFY',
        pushBytes('0x1122'),
        'OP_EQUALVERIFY',
        pushBytes('0xabcd'),
        'OP_0',
        'OP_SPLIT',
        pushBytes('0xabcd'),
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0xabcd'),
        'OP_2',
        'OP_SPLIT',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0xabcd'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('op_split_neg_reject', 'opcodes-splice', [pushBytes('0x1122'), 'OP_1NEGATE', 'OP_SPLIT'], {
      expectAccept: false,
    }),
    simpleCase('op_split_oob_reject', 'opcodes-splice', [pushBytes('0x1122'), 'OP_3', 'OP_SPLIT'], { expectAccept: false }),
    simpleCase(
      'op_size_leaves_item',
      'opcodes-splice',
      [
        pushBytes('0x112233'),
        'OP_SIZE',
        'OP_3',
        'OP_NUMEQUALVERIFY',
        pushBytes('0x112233'),
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_SIZE',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_0',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_bin2num_zeros_and_signs',
      'opcodes-splice',
      [
        'OP_0',
        'OP_BIN2NUM',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0x00'),
        'OP_BIN2NUM',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0x80'),
        'OP_BIN2NUM',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0x0080'),
        'OP_BIN2NUM',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0x0100'),
        'OP_BIN2NUM',
        'OP_1',
        'OP_EQUALVERIFY',
        pushBytes('0x0180'),
        'OP_BIN2NUM',
        'OP_1NEGATE',
        'OP_EQUALVERIFY',
        pushBytes('0x800000'),
        'OP_BIN2NUM',
        pushBytes('0x8000'),
        'OP_EQUALVERIFY',
        pushBytes('0x800080'),
        'OP_BIN2NUM',
        pushBytes('0x8080'),
        'OP_EQUALVERIFY',
        pushBytes('0x000180'),
        'OP_BIN2NUM',
        pushBytes('0x0081'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_num2bin_valid_padding',
      'opcodes-splice',
      [
        'OP_0',
        'OP_0',
        'OP_NUM2BIN',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_4',
        'OP_NUM2BIN',
        pushBytes('0x00000000'),
        'OP_EQUALVERIFY',
        'OP_1',
        'OP_4',
        'OP_NUM2BIN',
        pushBytes('0x01000000'),
        'OP_EQUALVERIFY',
        'OP_1NEGATE',
        'OP_4',
        'OP_NUM2BIN',
        pushBytes('0x01000080'),
        'OP_EQUALVERIFY',
        pushInt(128n),
        'OP_4',
        'OP_NUM2BIN',
        pushBytes('0x80000000'),
        'OP_EQUALVERIFY',
        pushInt(-128n),
        'OP_4',
        'OP_NUM2BIN',
        pushBytes('0x80000080'),
        'OP_EQUALVERIFY',
        pushBytes('0x010000'),
        'OP_1',
        'OP_NUM2BIN',
        'OP_1',
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_num2bin_negzero_to_2bytes',
      'opcodes-splice',
      [pushBytes('0x80'), 'OP_2', 'OP_NUM2BIN', pushBytes('0x0000'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'op_num2bin_shrink_nonmin_neg128',
      'opcodes-splice',
      [pushBytes('0x80000080'), 'OP_2', 'OP_NUM2BIN', pushBytes('0x8080'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'op_num2bin_pad_128_to_3bytes',
      'opcodes-splice',
      [
        pushInt(128n),
        'OP_3',
        'OP_NUM2BIN',
        pushBytes('0x800000'),
        'OP_EQUALVERIFY',
        pushInt(-128n),
        'OP_3',
        'OP_NUM2BIN',
        pushBytes('0x800080'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'op_num2bin_max_10000_bytes_ok',
      'opcodes-splice',
      ['OP_0', pushInt(10000n), 'OP_NUM2BIN', 'OP_SIZE', pushInt(10000n), 'OP_NUMEQUALVERIFY', 'OP_DROP', 'OP_1'],
      { expectAccept: true },
    ),
    simpleCase('op_num2bin_10001_bytes_reject', 'opcodes-splice', ['OP_0', pushInt(10001n), 'OP_NUM2BIN'], {
      expectAccept: false,
    }),
    simpleCase('op_num2bin_overflow_reject', 'opcodes-splice', [pushInt(128n), 'OP_1', 'OP_NUM2BIN'], {
      expectAccept: false,
    }),
    simpleCase('op_num2bin_negsize_reject', 'opcodes-splice', ['OP_1', 'OP_1NEGATE', 'OP_NUM2BIN'], {
      expectAccept: false,
    }),
    simpleCase('op_num2bin_nonmin_size_reject', 'opcodes-splice', ['OP_1', pushBytes('0x0100'), 'OP_NUM2BIN'], {
      expectAccept: false,
    }),
  );

  // =========================================================================
  // 3. Control Flow & Loops (OP_IF / OP_NOTIF / OP_BEGIN..OP_UNTIL)
  // =========================================================================
  cases.push(
    simpleCase(
      'if_true_else',
      'control-flow',
      ['OP_1', 'OP_IF', 'OP_5', 'OP_ELSE', 'OP_9', 'OP_ENDIF', 'OP_5', 'OP_NUMEQUAL'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'if_false_else',
      'control-flow',
      ['OP_0', 'OP_IF', 'OP_5', 'OP_ELSE', 'OP_9', 'OP_ENDIF', 'OP_9', 'OP_NUMEQUAL'],
      {
        expectAccept: true,
      },
    ),
    // BCH non-MINIMALIF consensus: truthy non-0x01 values take THEN; falsy non-empty values take ELSE!
    simpleCase(
      'if_nonminimal_0x81_then',
      'control-flow',
      [pushBytes('0x81'), 'OP_IF', 'OP_1', 'OP_ELSE', 'OP_0', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'if_nonminimal_0x02_then',
      'control-flow',
      [pushBytes('0x02'), 'OP_IF', 'OP_1', 'OP_ELSE', 'OP_0', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'if_nonminimal_0x8000_then',
      'control-flow',
      [pushBytes('0x8000'), 'OP_IF', 'OP_1', 'OP_ELSE', 'OP_0', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'if_nonminimal_0x00_else',
      'control-flow',
      [pushBytes('0x00'), 'OP_IF', 'OP_0', 'OP_ELSE', 'OP_1', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'if_nonminimal_0x80_else',
      'control-flow',
      [pushBytes('0x80'), 'OP_IF', 'OP_0', 'OP_ELSE', 'OP_1', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'if_nonminimal_0x0080_else',
      'control-flow',
      [pushBytes('0x0080'), 'OP_IF', 'OP_0', 'OP_ELSE', 'OP_1', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'notif_0x80_takes_then',
      'control-flow',
      [pushBytes('0x80'), 'OP_NOTIF', 'OP_1', 'OP_ELSE', 'OP_0', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'notif_0x81_takes_else',
      'control-flow',
      [pushBytes('0x81'), 'OP_NOTIF', 'OP_0', 'OP_ELSE', 'OP_1', 'OP_ENDIF'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'if_nested_untaken_bad_op_skipped',
      'control-flow',
      [
        'OP_0',
        'OP_IF',
        'OP_0',
        'OP_VERIFY',
        'OP_1',
        'OP_IF',
        'OP_0',
        'OP_VERIFY',
        'OP_ENDIF',
        'OP_ELSE',
        'OP_2',
        'OP_IF',
        'OP_7',
        'OP_ELSE',
        'OP_0',
        'OP_VERIFY',
        'OP_ENDIF',
        'OP_ENDIF',
        'OP_7',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('if_no_else_untaken', 'control-flow', ['OP_1', 'OP_0', 'OP_IF', 'OP_DROP', 'OP_0', 'OP_ENDIF'], {
      expectAccept: true,
    }),
    simpleCase('if_empty_stack_reject', 'control-flow', ['OP_IF', 'OP_1', 'OP_ENDIF'], { expectAccept: false }),
    simpleCase('if_unclosed_reject', 'control-flow', ['OP_1', 'OP_IF', 'OP_1'], { expectAccept: false }),
    simpleCase('if_stray_else_reject', 'control-flow', ['OP_1', 'OP_ELSE', 'OP_ENDIF'], { expectAccept: false }),
    simpleCase('if_stray_endif_reject', 'control-flow', ['OP_1', 'OP_ENDIF'], { expectAccept: false }),
    // OP_BEGIN .. OP_UNTIL loops
    simpleCase('loop_1_iter', 'control-flow', ['OP_0', 'OP_BEGIN', 'OP_1ADD', 'OP_1', 'OP_UNTIL', 'OP_1', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'loop_sum_0_to_4_eq_10',
      'control-flow',
      [
        'OP_0', // sum
        'OP_0', // i
        'OP_BEGIN',
        'OP_DUP',
        'OP_ROT',
        'OP_ADD',
        'OP_SWAP',
        'OP_1ADD',
        'OP_DUP',
        'OP_5',
        'OP_GREATERTHANOREQUAL',
        'OP_UNTIL',
        'OP_DROP',
        'OP_10',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'loop_noncanonical_until_cond',
      'control-flow',
      [
        'OP_0',
        'OP_BEGIN',
        'OP_1ADD',
        'OP_DUP',
        'OP_2',
        'OP_NUMEQUAL',
        'OP_IF',
        pushBytes('0x81'),
        'OP_ELSE',
        pushBytes('0x80'),
        'OP_ENDIF',
        'OP_UNTIL',
        'OP_2',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'loop_nested_if_skip_odd',
      'control-flow',
      [
        'OP_0', // acc
        'OP_0', // i
        'OP_BEGIN',
        'OP_DUP',
        'OP_2',
        'OP_NUMEQUAL',
        'OP_IF',
        'OP_SWAP',
        'OP_10',
        'OP_ADD',
        'OP_SWAP',
        'OP_ENDIF',
        'OP_1ADD',
        'OP_DUP',
        'OP_4',
        'OP_NUMEQUAL',
        'OP_UNTIL',
        'OP_DROP',
        'OP_10',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'loop_early_verify_fail',
      'control-flow',
      [
        'OP_0',
        'OP_BEGIN',
        'OP_1ADD',
        'OP_DUP',
        'OP_3',
        'OP_LESSTHAN',
        'OP_VERIFY',
        'OP_DUP',
        'OP_5',
        'OP_NUMEQUAL',
        'OP_UNTIL',
      ],
      { expectAccept: false },
    ),
    simpleCase(
      'loop_nested_2x3_eq_6',
      'control-flow',
      [
        'OP_0', // total
        'OP_0', // outer
        'OP_BEGIN',
        'OP_0', // inner
        'OP_BEGIN',
        'OP_ROT',
        'OP_1ADD',
        'OP_ROT',
        'OP_ROT',
        'OP_1ADD',
        'OP_DUP',
        'OP_3',
        'OP_NUMEQUAL',
        'OP_UNTIL',
        'OP_DROP',
        'OP_1ADD',
        'OP_DUP',
        'OP_2',
        'OP_NUMEQUAL',
        'OP_UNTIL',
        'OP_DROP',
        'OP_6',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('loop_unclosed_begin_reject', 'control-flow', ['OP_BEGIN', 'OP_1'], { expectAccept: false }),
    simpleCase('loop_stray_until_reject', 'control-flow', ['OP_1', 'OP_UNTIL'], { expectAccept: false }),
    simpleCase('loop_empty_stack_at_until_reject', 'control-flow', ['OP_BEGIN', 'OP_UNTIL'], { expectAccept: false }),
    simpleCase(
      'loop_inside_untaken_if_ok',
      'control-flow',
      ['OP_0', 'OP_IF', 'OP_BEGIN', 'OP_0', 'OP_VERIFY', 'OP_UNTIL', 'OP_ENDIF', 'OP_1'],
      {
        expectAccept: true,
      },
    ),
    simpleCase('loop_unclosed_inside_untaken_if_reject', 'control-flow', ['OP_0', 'OP_IF', 'OP_BEGIN', 'OP_ENDIF', 'OP_1'], {
      expectAccept: false,
    }),
    simpleCase(
      'loop_else_inside_begin_untaken_if_reject',
      'control-flow',
      ['OP_0', 'OP_IF', 'OP_BEGIN', 'OP_ELSE', 'OP_UNTIL', 'OP_ENDIF', 'OP_1'],
      { expectAccept: false },
    ),
    simpleCase(
      'loop_interleaved_begin_if_until_endif_reject',
      'control-flow',
      ['OP_BEGIN', 'OP_0', 'OP_IF', 'OP_UNTIL', 'OP_ENDIF', 'OP_1'],
      { expectAccept: false },
    ),
    simpleCase(
      'if_double_else_taken_toggles',
      'control-flow',
      ['OP_1', 'OP_IF', 'OP_1', 'OP_ELSE', 'OP_2', 'OP_ELSE', 'OP_3', 'OP_ADD', 'OP_ENDIF', 'OP_4', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'if_double_else_taken_cleanstack_reject',
      'control-flow',
      ['OP_1', 'OP_IF', 'OP_1', 'OP_ELSE', 'OP_2', 'OP_ELSE', 'OP_3', 'OP_ENDIF'],
      { expectAccept: false },
    ),
    simpleCase(
      'if_double_else_untaken_toggles',
      'control-flow',
      ['OP_0', 'OP_IF', 'OP_1', 'OP_ELSE', 'OP_2', 'OP_ELSE', 'OP_3', 'OP_ENDIF', 'OP_2', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'loop_altstack_persistence',
      'control-flow',
      [
        'OP_0',
        'OP_BEGIN',
        'OP_1ADD',
        'OP_DUP',
        'OP_TOALTSTACK',
        'OP_DUP',
        'OP_3',
        'OP_NUMEQUAL',
        'OP_UNTIL',
        'OP_DROP',
        'OP_FROMALTSTACK',
        'OP_3',
        'OP_NUMEQUALVERIFY',
        'OP_FROMALTSTACK',
        'OP_2',
        'OP_NUMEQUALVERIFY',
        'OP_FROMALTSTACK',
        'OP_1',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
  );

  // =========================================================================
  // 4. Native Introspection & CashTokens (CHIP-2021-02 + CHIP-2022-02)
  // =========================================================================
  const richInputs: DiffUtxo[] = [
    { scriptSlot: 0, value: 546n }, // no token
    { scriptSlot: 1, value: 12_345n, token: { catIdx: 0, ftAmount: 1_000_000n, cap: 'none' } }, // FT only
    { scriptSlot: 2, value: 50_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'imm' } }, // immutable NFT
    { scriptSlot: 3, value: 100_000n, token: { catIdx: 1, ftAmount: 42_000n, cap: 'mut' } }, // mutable NFT + FT
    { scriptSlot: 4, value: 999_999n, token: { catIdx: 2, ftAmount: 9_000_000_000_000n, cap: 'mint' } }, // minting NFT + big FT
  ];
  const richOutputs: DiffUtxo[] = [
    { scriptSlot: 0, value: 1_000n },
    { scriptSlot: 1, value: 2_000n, token: { catIdx: 0, ftAmount: 500n, cap: 'none' } },
    { scriptSlot: 2, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'imm' } },
    { scriptSlot: 3, value: 4_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'mut' } },
    { scriptSlot: 4, value: 5_000n, token: { catIdx: 2, ftAmount: 777n, cap: 'mint' } },
  ];
  const richCase = (id: string, activeIdx: number, scriptOps: OpToken[], expectAccept: boolean): DiffCase => ({
    id,
    group: 'introspection-cashtokens',
    activeIdx,
    categories: [catSys, catProof, catOther],
    inputs: richInputs,
    outputs: richOutputs,
    scriptOps,
    expectAccept,
  });

  cases.push(
    richCase('intro_active_idx_0', 0, ['OP_INPUTINDEX', 'OP_0', 'OP_NUMEQUAL'], true),
    richCase('intro_active_idx_2', 2, ['OP_INPUTINDEX', 'OP_2', 'OP_NUMEQUAL'], true),
    richCase('intro_active_idx_4', 4, ['OP_INPUTINDEX', 'OP_4', 'OP_NUMEQUAL'], true),
    richCase(
      'intro_tx_counts',
      0,
      ['OP_TXINPUTCOUNT', 'OP_5', 'OP_NUMEQUALVERIFY', 'OP_TXOUTPUTCOUNT', 'OP_5', 'OP_NUMEQUAL'],
      true,
    ),
    richCase('intro_utxo_out_bytecode_match', 0, ['OP_0', 'OP_UTXOBYTECODE', 'OP_0', 'OP_OUTPUTBYTECODE', 'OP_EQUAL'], true),
    richCase(
      'intro_utxo_out_bytecode_mismatch',
      0,
      ['OP_0', 'OP_UTXOBYTECODE', 'OP_1', 'OP_OUTPUTBYTECODE', 'OP_EQUAL'],
      false,
    ),
    richCase('intro_utxo_bytecode_oob_reject', 0, ['OP_5', 'OP_UTXOBYTECODE'], false),
    richCase('intro_utxo_bytecode_neg_reject', 0, ['OP_1NEGATE', 'OP_UTXOBYTECODE'], false),
    richCase('intro_output_bytecode_oob_reject', 0, ['OP_5', 'OP_OUTPUTBYTECODE'], false),
    richCase('intro_output_bytecode_neg_reject', 0, ['OP_1NEGATE', 'OP_OUTPUTBYTECODE'], false),
    // Token categories: none (0B), FT-only (32B), immutable (32B), mutable (33B + 0x01), minting (33B + 0x02)
    richCase('tok_utxo_cat_none_empty', 0, ['OP_0', 'OP_UTXOTOKENCATEGORY', 'OP_0', 'OP_EQUAL'], true),
    richCase(
      'tok_utxo_cat_ft_32bytes',
      0,
      [
        'OP_1',
        'OP_UTXOTOKENCATEGORY',
        'OP_SIZE',
        pushInt(32n),
        'OP_NUMEQUALVERIFY',
        pushBytes(bytesToHex(catSys)),
        'OP_EQUAL',
      ],
      true,
    ),
    richCase(
      'tok_utxo_cat_imm_32bytes',
      0,
      [
        'OP_2',
        'OP_UTXOTOKENCATEGORY',
        'OP_SIZE',
        pushInt(32n),
        'OP_NUMEQUALVERIFY',
        pushBytes(bytesToHex(catSys)),
        'OP_EQUAL',
      ],
      true,
    ),
    richCase(
      'tok_utxo_cat_mut_33bytes_0x01',
      0,
      [
        'OP_3',
        'OP_UTXOTOKENCATEGORY',
        'OP_SIZE',
        pushInt(33n),
        'OP_NUMEQUALVERIFY',
        pushBytes(bytesToHex(catProof)),
        'OP_1',
        'OP_CAT',
        'OP_EQUAL',
      ],
      true,
    ),
    richCase(
      'tok_utxo_cat_mint_33bytes_0x02',
      0,
      [
        'OP_4',
        'OP_UTXOTOKENCATEGORY',
        'OP_SIZE',
        pushInt(33n),
        'OP_NUMEQUALVERIFY',
        pushBytes(bytesToHex(catOther)),
        'OP_2',
        'OP_CAT',
        'OP_EQUAL',
      ],
      true,
    ),
    richCase(
      'tok_out_cat_all_5_variants',
      0,
      [
        'OP_0',
        'OP_OUTPUTTOKENCATEGORY',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_1',
        'OP_OUTPUTTOKENCATEGORY',
        pushBytes(bytesToHex(catSys)),
        'OP_EQUALVERIFY',
        'OP_2',
        'OP_OUTPUTTOKENCATEGORY',
        pushBytes(bytesToHex(catSys)),
        'OP_EQUALVERIFY',
        'OP_3',
        'OP_OUTPUTTOKENCATEGORY',
        pushBytes(bytesToHex(catProof)),
        'OP_1',
        'OP_CAT',
        'OP_EQUALVERIFY',
        'OP_4',
        'OP_OUTPUTTOKENCATEGORY',
        pushBytes(bytesToHex(catOther)),
        'OP_2',
        'OP_CAT',
        'OP_EQUAL',
      ],
      true,
    ),
    richCase('tok_utxo_cat_oob_reject', 0, ['OP_5', 'OP_UTXOTOKENCATEGORY'], false),
    richCase('tok_out_cat_oob_reject', 0, ['OP_5', 'OP_OUTPUTTOKENCATEGORY'], false),
    // Values
    richCase(
      'intro_utxo_values',
      0,
      [
        'OP_0',
        'OP_UTXOVALUE',
        pushInt(546n),
        'OP_NUMEQUALVERIFY',
        'OP_1',
        'OP_UTXOVALUE',
        pushInt(12_345n),
        'OP_NUMEQUALVERIFY',
        'OP_4',
        'OP_UTXOVALUE',
        pushInt(999_999n),
        'OP_NUMEQUAL',
      ],
      true,
    ),
    richCase(
      'intro_output_values',
      0,
      [
        'OP_0',
        'OP_OUTPUTVALUE',
        pushInt(1_000n),
        'OP_NUMEQUALVERIFY',
        'OP_4',
        'OP_OUTPUTVALUE',
        pushInt(5_000n),
        'OP_NUMEQUAL',
      ],
      true,
    ),
    richCase('intro_utxo_value_oob_reject', 0, ['OP_5', 'OP_UTXOVALUE'], false),
    richCase('intro_output_value_oob_reject', 0, ['OP_5', 'OP_OUTPUTVALUE'], false),
    // Token amounts
    richCase(
      'tok_utxo_amounts_all_variants',
      0,
      [
        'OP_0',
        'OP_UTXOTOKENAMOUNT',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_1',
        'OP_UTXOTOKENAMOUNT',
        pushInt(1_000_000n),
        'OP_NUMEQUALVERIFY',
        'OP_2',
        'OP_UTXOTOKENAMOUNT',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_3',
        'OP_UTXOTOKENAMOUNT',
        pushInt(42_000n),
        'OP_NUMEQUALVERIFY',
        'OP_4',
        'OP_UTXOTOKENAMOUNT',
        pushInt(9_000_000_000_000n),
        'OP_NUMEQUAL',
      ],
      true,
    ),
    richCase(
      'tok_output_amounts_all_variants',
      0,
      [
        'OP_0',
        'OP_OUTPUTTOKENAMOUNT',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_1',
        'OP_OUTPUTTOKENAMOUNT',
        pushInt(500n),
        'OP_NUMEQUALVERIFY',
        'OP_2',
        'OP_OUTPUTTOKENAMOUNT',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_3',
        'OP_OUTPUTTOKENAMOUNT',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_4',
        'OP_OUTPUTTOKENAMOUNT',
        pushInt(777n),
        'OP_NUMEQUAL',
      ],
      true,
    ),
    richCase('tok_utxo_amount_oob_reject', 0, ['OP_5', 'OP_UTXOTOKENAMOUNT'], false),
    richCase('tok_output_amount_neg_reject', 0, ['OP_1NEGATE', 'OP_OUTPUTTOKENAMOUNT'], false),
    richCase('intro_utxo_bytecode_nonmin_idx_reject', 0, [pushBytes('0x00'), 'OP_UTXOBYTECODE'], false),
    richCase('intro_utxo_tokencat_nonmin_idx_reject', 0, [pushBytes('0x00'), 'OP_UTXOTOKENCATEGORY'], false),
    richCase('intro_output_value_nonmin_idx_reject', 0, [pushBytes('0x00'), 'OP_OUTPUTVALUE'], false),
    richCase('intro_output_tokenamt_nonmin_idx_reject', 0, [pushBytes('0x00'), 'OP_OUTPUTTOKENAMOUNT'], false),
  );

  // =========================================================================
  // 5. All 4 Live `cashc`-Compiled Vault-Protocol Contracts
  // =========================================================================
  const vaultArtifact = compileFile(path.join(PROTOCOL_DIR, 'Vault.cash')) as Artifact;
  const proofArtifact = compileFile(path.join(PROTOCOL_DIR, 'Proof.cash')) as Artifact;
  const minterArtifact = compileFile(path.join(PROTOCOL_DIR, 'Minter.cash')) as Artifact;
  const mintGuardArtifact = compileFile(path.join(PROTOCOL_DIR, 'MintGuard.cash')) as Artifact;

  const vaultOps = artifactToOpTokens(vaultArtifact.bytecode);
  const proofOps = artifactToOpTokens(proofArtifact.bytecode);
  const minterOps = artifactToOpTokens(minterArtifact.bytecode);
  const mintGuardOps = artifactToOpTokens(mintGuardArtifact.bytecode);

  // Concrete real P2SH32 locking bytecodes for the contracts
  const vaultRedeem = concatBytes([encodeDataPush(catSys), serializeOpTokens(vaultOps)]);
  const vaultLock = makeP2sh32Lock(vaultRedeem);
  const proofRedeem = concatBytes([encodeDataPush(catProof), serializeOpTokens(proofOps)]);
  const proofLock = makeP2sh32Lock(proofRedeem);
  const attackerLock = makeDummyP2sh32(0xee);
  const mintGuardRefLock = makeDummyP2sh32(0x11);
  const minterRefLock = makeDummyP2sh32(0x22);

  // --- Vault.cash (constructor: bytes32 sysCat) ---
  cases.push(
    {
      id: 'vault_valid_idx0_1out',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 2, value: 10_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 2, value: 9_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      constructorArgs: [catSys],
      scriptOps: vaultOps,
      expectAccept: true,
    },
    {
      id: 'vault_valid_idx2_4outs',
      group: 'vault-protocol',
      activeIdx: 2,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n },
        { scriptSlot: 1, value: 5_000n },
        { scriptSlot: 2, value: 10_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 4_000n },
        { scriptSlot: 1, value: 4_000n },
        { scriptSlot: 2, value: 9_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 1_000n },
      ],
      constructorArgs: [catSys],
      scriptOps: vaultOps,
      expectAccept: true,
    },
    {
      id: 'vault_attack_theft_to_external',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 2, value: 10_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 4, value: 9_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      constructorArgs: [catSys],
      scriptOps: vaultOps,
      expectAccept: false,
    },
    {
      id: 'vault_attack_cap_upgrade_to_mint',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 2, value: 10_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 2, value: 9_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } }],
      constructorArgs: [catSys],
      scriptOps: vaultOps,
      expectAccept: false,
    },
    {
      id: 'vault_attack_token_stripped',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 2, value: 10_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 2, value: 9_000n }],
      constructorArgs: [catSys],
      scriptOps: vaultOps,
      expectAccept: false,
    },
    {
      id: 'vault_attack_oob_output_slot',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 4, value: 5_000n },
        { scriptSlot: 2, value: 10_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      outputs: [{ scriptSlot: 2, value: 9_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      constructorArgs: [catSys],
      scriptOps: vaultOps,
      expectAccept: false,
    },
  );

  // --- Proof.cash (constructor: bytes32 proofCat) ---
  cases.push(
    {
      id: 'proof_valid_burn_1out',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 3: proofLock, 4: attackerLock },
      inputs: [{ scriptSlot: 3, value: 5_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'imm' } }],
      outputs: [{ scriptSlot: 4, value: 4_000n }],
      constructorArgs: [catProof],
      scriptOps: proofOps,
      expectAccept: true,
    },
    {
      id: 'proof_valid_burn_3outs_with_sys',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 1: minterRefLock, 2: vaultLock, 3: proofLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 3, value: 5_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'imm' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      constructorArgs: [catProof],
      scriptOps: proofOps,
      expectAccept: true,
    },
    {
      id: 'proof_valid_burn_5outs_mixed',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 1: minterRefLock, 2: vaultLock, 3: proofLock, 4: attackerLock },
      inputs: [{ scriptSlot: 3, value: 10_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'mut' } }],
      outputs: [
        { scriptSlot: 0, value: 1_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 1_000n, token: { catIdx: 0, ftAmount: 50n, cap: 'none' } },
        { scriptSlot: 2, value: 1_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'imm' } },
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      constructorArgs: [catProof],
      scriptOps: proofOps,
      expectAccept: true,
    },
    {
      id: 'proof_attack_leak_out0_imm',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 3: proofLock, 4: attackerLock },
      inputs: [{ scriptSlot: 3, value: 5_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'imm' } }],
      outputs: [{ scriptSlot: 4, value: 4_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'imm' } }],
      constructorArgs: [catProof],
      scriptOps: proofOps,
      expectAccept: false,
    },
    {
      id: 'proof_attack_trailing_leak_out4_mut',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 3: proofLock, 4: attackerLock },
      inputs: [{ scriptSlot: 3, value: 10_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'imm' } }],
      outputs: [
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'mut' } },
      ],
      constructorArgs: [catProof],
      scriptOps: proofOps,
      expectAccept: false,
    },
    {
      id: 'proof_attack_leak_ft_only_out2',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 3: proofLock, 4: attackerLock },
      inputs: [{ scriptSlot: 3, value: 10_000n, token: { catIdx: 1, ftAmount: 100n, cap: 'imm' } }],
      outputs: [
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n, token: { catIdx: 1, ftAmount: 100n, cap: 'none' } },
      ],
      constructorArgs: [catProof],
      scriptOps: proofOps,
      expectAccept: false,
    },
    {
      id: 'proof_attack_wrong_input_category',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 3: proofLock, 4: attackerLock },
      inputs: [{ scriptSlot: 3, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'imm' } }],
      outputs: [{ scriptSlot: 4, value: 4_000n }],
      constructorArgs: [catProof],
      scriptOps: proofOps,
      expectAccept: false,
    },
  );

  // --- Minter.cash (constructor: bytes32 sysCat, bytes mintGuardLock, bytes vaultLock) ---
  // Constructor push order (bottom-to-top): [vaultLock, mintGuardLock, sysCat] -> Lean top-to-bottom: [sysCat, mintGuardLock, vaultLock]
  const minterCtorArgs = [vaultLock, mintGuardRefLock, catSys];
  cases.push(
    {
      id: 'minter_valid_3outs',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: true,
    },
    {
      id: 'minter_valid_4outs_clean_tail',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 2_000n },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: true,
    },
    {
      id: 'minter_valid_5outs_clean_tail',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 1_500n },
        { scriptSlot: 4, value: 1_500n },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: true,
    },
    {
      id: 'minter_attack_missing_guard_in0',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 4, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: false,
    },
    {
      id: 'minter_attack_trailing_mint_out3',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: false,
    },
    {
      id: 'minter_attack_trailing_mint_out4',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 1_500n },
        { scriptSlot: 4, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'imm' } },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: false,
    },
    {
      id: 'minter_attack_divert_vault_out2',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 4, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: false,
    },
    {
      id: 'minter_attack_only_2_outputs',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 0: mintGuardRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      constructorArgs: minterCtorArgs,
      scriptOps: minterOps,
      expectAccept: false,
    },
  );

  // --- MintGuard.cash (constructor: bytes32 sysCat, bytes minterLock, bytes vaultLock) ---
  // Constructor push order (bottom-to-top): [vaultLock, minterRefLock, catSys]; unlocking pushes [selector].
  // Combined push order: [selector, vaultLock, minterRefLock, catSys] -> Lean top-to-bottom: [catSys, minterRefLock, vaultLock, selector].
  const guardCtorArgs = [vaultLock, minterRefLock, catSys];
  const selModeA = encodeBchInt(0n); // authorizeMint()
  const selModeB = encodeBchInt(1n); // preserve()

  cases.push(
    {
      id: 'guard_modeA_valid_3outs',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      initStack: [selModeA],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: true,
    },
    {
      id: 'guard_modeA_valid_4outs_clean_tail',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 2_000n },
      ],
      initStack: [selModeA],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: true,
    },
    {
      id: 'guard_modeA_valid_5outs_clean_tail',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 1_500n },
        { scriptSlot: 4, value: 1_500n },
      ],
      initStack: [selModeA],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: true,
    },
    {
      id: 'guard_modeA_attack_wrong_input_idx1',
      group: 'vault-protocol',
      activeIdx: 1,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 4, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 3_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      initStack: [selModeA],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: false,
    },
    {
      id: 'guard_modeA_attack_trailing_proof_out3',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
      ],
      outputs: [
        { scriptSlot: 0, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 2, value: 2_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 4, value: 2_000n, token: { catIdx: 1, ftAmount: 0n, cap: 'imm' } },
      ],
      initStack: [selModeA],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: false,
    },
    {
      id: 'guard_modeA_attack_out1_not_minting',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [
        { scriptSlot: 0, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 2, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      initStack: [selModeA],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: false,
    },
    {
      id: 'guard_modeA_attack_divert_out2',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [
        { scriptSlot: 0, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
        { scriptSlot: 1, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint' } },
        { scriptSlot: 4, value: 1_500n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      initStack: [selModeA],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: false,
    },
    {
      id: 'guard_modeB_valid_idx0_1out',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 0, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      initStack: [selModeB],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: true,
    },
    {
      id: 'guard_modeB_valid_idx2_3outs',
      group: 'vault-protocol',
      activeIdx: 2,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      outputs: [
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 4, value: 1_000n },
        { scriptSlot: 0, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } },
      ],
      initStack: [selModeB],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: true,
    },
    {
      id: 'guard_modeB_attack_theft_to_external',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 4, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      initStack: [selModeB],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: false,
    },
    {
      id: 'guard_attack_wrong_selector_2',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 0, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      initStack: [encodeBchInt(2n)],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: false,
    },
    {
      id: 'guard_attack_wrong_selector_neg1',
      group: 'vault-protocol',
      activeIdx: 0,
      categories: [catSys, catProof],
      scripts: { 1: minterRefLock, 2: vaultLock, 4: attackerLock },
      inputs: [{ scriptSlot: 0, value: 5_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      outputs: [{ scriptSlot: 0, value: 4_000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut' } }],
      initStack: [encodeBchInt(-1n)],
      constructorArgs: guardCtorArgs,
      scriptOps: mintGuardOps,
      expectAccept: false,
    },
  );

  // =========================================================================
  // 10. BCH-2026 Functions (`OP_DEFINE` & `OP_INVOKE`, limits, BCHN opCost)
  // =========================================================================
  const pushScript = (ops: OpToken[]): OpToken => `PUSH:${bytesToHex(serializeOpTokens(ops))}`;
  const fnAddDouble = pushScript(['OP_DUP', 'OP_ADD']);
  const fnSquare = pushScript(['OP_DUP', 'OP_MUL']);
  const fnQuadViaCall0 = pushScript(['OP_0', 'OP_INVOKE', 'OP_0', 'OP_INVOKE']);
  const fnTripleChain = pushScript(['OP_1', 'OP_INVOKE', 'OP_1ADD']);
  // Recursive countdown: stack `<n>` -> if n > 0: n - 1, recurse on fn 0
  const fnRecCountdown = pushScript([
    'OP_DUP',
    'OP_0',
    'OP_GREATERTHAN',
    'OP_IF',
    'OP_1SUB',
    'OP_0',
    'OP_INVOKE',
    'OP_ENDIF',
  ]);
  // Recursive sum: stack `<acc> <n>` -> if n > 0: <acc+n> <n-1> recurse else drop 0
  const fnRecSum = pushScript([
    'OP_DUP',
    'OP_0',
    'OP_GREATERTHAN',
    'OP_IF',
    'OP_SWAP',
    'OP_OVER',
    'OP_ADD',
    'OP_SWAP',
    'OP_1SUB',
    'OP_0',
    'OP_INVOKE',
    'OP_ENDIF',
  ]);
  // Nested OP_DEFINE inside an invoked function: fn 0 defines fn 1 = [OP_1ADD]
  const fnDefinesFn1 = pushScript([pushScript(['OP_1ADD']), 'OP_1', 'OP_DEFINE']);
  // Loop inside invoked function: sums 1..n using OP_BEGIN..OP_UNTIL
  const fnLoopSum = pushScript([
    'OP_0',
    'OP_SWAP',
    'OP_BEGIN',
    'OP_SWAP',
    'OP_OVER',
    'OP_ADD',
    'OP_SWAP',
    'OP_1SUB',
    'OP_DUP',
    'OP_0',
    'OP_LESSTHANOREQUAL',
    'OP_UNTIL',
    'OP_DROP',
  ]);
  // Helper that drops N items from the main stack (leaving top counter below dropped items)
  const dropNLoop = (n: number): OpToken[] => [
    pushInt(BigInt(n)),
    'OP_BEGIN',
    'OP_NIP',
    'OP_1SUB',
    'OP_DUP',
    'OP_0',
    'OP_NUMEQUAL',
    'OP_UNTIL',
    'OP_DROP',
  ];

  cases.push(
    simpleCase(
      'fn_define_invoke_empty_id',
      'functions-define-invoke',
      [fnAddDouble, 'OP_0', 'OP_DEFINE', 'OP_7', 'OP_0', 'OP_INVOKE', 'OP_14', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_define_invoke_1byte_id',
      'functions-define-invoke',
      [fnSquare, 'OP_1', 'OP_DEFINE', 'OP_9', 'OP_1', 'OP_INVOKE', pushInt(81n), 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_define_invoke_max_7byte_id',
      'functions-define-invoke',
      [
        fnAddDouble,
        pushBytes('0x01020304050607'),
        'OP_DEFINE',
        'OP_6',
        pushBytes('0x01020304050607'),
        'OP_INVOKE',
        'OP_12',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_define_excessive_8byte_id_reject',
      'functions-define-invoke',
      [fnAddDouble, pushBytes('0x0102030405060708'), 'OP_DEFINE', 'OP_1'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_define_duplicate_id_reject',
      'functions-define-invoke',
      [fnAddDouble, 'OP_0', 'OP_DEFINE', fnSquare, 'OP_0', 'OP_DEFINE', 'OP_1'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_define_distinct_empty_vs_0x00_id',
      'functions-define-invoke',
      [
        fnAddDouble,
        'OP_0',
        'OP_DEFINE',
        fnSquare,
        pushBytes('0x00'),
        'OP_DEFINE',
        'OP_5',
        'OP_0',
        'OP_INVOKE',
        pushBytes('0x00'),
        'OP_INVOKE',
        pushInt(100n),
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('fn_invoke_undefined_id_reject', 'functions-define-invoke', ['OP_0', 'OP_INVOKE', 'OP_1'], {
      expectAccept: false,
    }),
    simpleCase(
      'fn_invoke_wrong_id_reject',
      'functions-define-invoke',
      [fnAddDouble, 'OP_0', 'OP_DEFINE', 'OP_1', 'OP_INVOKE', 'OP_1'],
      { expectAccept: false },
    ),
    simpleCase('fn_define_empty_stack_reject', 'functions-define-invoke', ['OP_DEFINE'], { expectAccept: false }),
    simpleCase('fn_define_one_item_reject', 'functions-define-invoke', ['OP_0', 'OP_DEFINE'], { expectAccept: false }),
    simpleCase('fn_invoke_empty_stack_reject', 'functions-define-invoke', ['OP_INVOKE'], { expectAccept: false }),
    simpleCase(
      'fn_define_empty_body_noop',
      'functions-define-invoke',
      ['OP_0', 'OP_0', 'OP_DEFINE', 'OP_5', 'OP_0', 'OP_INVOKE', 'OP_5', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_define_in_untaken_if_not_registered',
      'functions-define-invoke',
      ['OP_0', 'OP_IF', fnAddDouble, 'OP_0', 'OP_DEFINE', 'OP_ENDIF', 'OP_0', 'OP_INVOKE'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_define_in_untaken_if_allows_later_define',
      'functions-define-invoke',
      [
        'OP_0',
        'OP_IF',
        fnAddDouble,
        'OP_0',
        'OP_DEFINE',
        'OP_ENDIF',
        fnSquare,
        'OP_0',
        'OP_DEFINE',
        'OP_4',
        'OP_0',
        'OP_INVOKE',
        'OP_16',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_define_malformed_body_uninvoked_accept',
      'functions-define-invoke',
      [pushBytes('0x02aa'), 'OP_0', 'OP_DEFINE', 'OP_1'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_invoke_malformed_truncated_push_reject',
      'functions-define-invoke',
      [pushBytes('0x02aa'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE', 'OP_1'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_invoke_malformed_nonminimal_push_reject',
      'functions-define-invoke',
      [pushBytes('0x0101'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_invoke_unknown_opcode_reject',
      'functions-define-invoke',
      [pushBytes('0xff'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE', 'OP_1'],
      { expectAccept: false },
    ),
    // Untaken-branch BCH-2026 decode parity: non-minimal pushes & unsupported/OP_RETURN opcodes
    // are skipped in untaken IF branches (+100 opCost each) and rejected when the branch is taken!
    simpleCase(
      'fn_invoke_untaken_nonminimal_direct_push_accept',
      'functions-define-invoke',
      [pushBytes('0x006301016851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_invoke_taken_nonminimal_direct_push_reject',
      'functions-define-invoke',
      [pushBytes('0x516301016851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_invoke_untaken_nonminimal_pushdata1_accept',
      'functions-define-invoke',
      [pushBytes('0x00634c01aa6851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_invoke_taken_nonminimal_pushdata1_reject',
      'functions-define-invoke',
      [pushBytes('0x51634c01aa6851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_invoke_untaken_op_return_accept',
      'functions-define-invoke',
      [pushBytes('0x00636a6851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_invoke_taken_op_return_reject',
      'functions-define-invoke',
      [pushBytes('0x51636a6851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_invoke_untaken_unknown_0xff_accept',
      'functions-define-invoke',
      [pushBytes('0x0063ff6851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_invoke_taken_unknown_0xff_reject',
      'functions-define-invoke',
      [pushBytes('0x5163ff6851'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_invoke_unmatched_if_in_body_reject',
      'functions-define-invoke',
      [pushBytes('0x516351'), 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE'],
      { expectAccept: false },
    ),
    simpleCase(
      'fn_invoke_multiple_calls_same_fn',
      'functions-define-invoke',
      [
        fnAddDouble,
        'OP_0',
        'OP_DEFINE',
        'OP_3',
        'OP_0',
        'OP_INVOKE',
        'OP_0',
        'OP_INVOKE',
        'OP_0',
        'OP_INVOKE',
        pushInt(24n),
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_nested_3_levels',
      'functions-define-invoke',
      [
        fnAddDouble,
        'OP_0',
        'OP_DEFINE',
        fnQuadViaCall0,
        'OP_1',
        'OP_DEFINE',
        fnTripleChain,
        'OP_2',
        'OP_DEFINE',
        'OP_5',
        'OP_2',
        'OP_INVOKE',
        pushInt(21n),
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_recursive_sum_1_to_10',
      'functions-define-invoke',
      [fnRecSum, 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_10', 'OP_0', 'OP_INVOKE', 'OP_DROP', pushInt(55n), 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    // Exact control/call-stack depth limit tests (`maxControlStackDepth = 100`)
    // Each recursive call enters OP_INVOKE (+1) and OP_IF (+1), so k recursive calls reach max depth 2*k+2.
    // Let's also test a pure linear chain of 100 nested OP_INVOKE frames (depth=100 accept, depth=101 reject)!
    simpleCase(
      'fn_recursive_countdown_depth_ok',
      'functions-define-invoke',
      [fnRecCountdown, 'OP_0', 'OP_DEFINE', pushInt(48n), 'OP_0', 'OP_INVOKE', 'OP_0', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_recursive_countdown_depth_overflow_reject',
      'functions-define-invoke',
      [fnRecCountdown, 'OP_0', 'OP_DEFINE', pushInt(50n), 'OP_0', 'OP_INVOKE', 'OP_0', 'OP_NUMEQUAL'],
      { expectAccept: false },
    ),
    (() => {
      // Exact call-stack boundary: chain of 100 nested OP_INVOKEs (f99 -> f98 -> ... -> f0 = OP_1ADD)
      const ops: OpToken[] = [pushScript(['OP_1ADD']), 'OP_0', 'OP_DEFINE'];
      for (let k = 1; k < 100; k += 1) {
        ops.push(pushScript([pushInt(BigInt(k - 1)), 'OP_INVOKE']), pushInt(BigInt(k)), 'OP_DEFINE');
      }
      ops.push('OP_5', pushInt(99n), 'OP_INVOKE', 'OP_6', 'OP_NUMEQUAL');
      return simpleCase('fn_exact_100_callstack_depth_accept', 'functions-define-invoke', ops, { expectAccept: true });
    })(),
    (() => {
      // Exact call-stack overflow: chain of 101 nested OP_INVOKEs -> exceeds maxControlStackDepth (100)!
      const ops: OpToken[] = [pushScript(['OP_1ADD']), 'OP_0', 'OP_DEFINE'];
      for (let k = 1; k <= 100; k += 1) {
        ops.push(pushScript([pushInt(BigInt(k - 1)), 'OP_INVOKE']), pushInt(BigInt(k)), 'OP_DEFINE');
      }
      ops.push('OP_5', pushInt(100n), 'OP_INVOKE', 'OP_6', 'OP_NUMEQUAL');
      return simpleCase('fn_exact_101_callstack_depth_reject', 'functions-define-invoke', ops, { expectAccept: false });
    })(),
    // Combined memory-slot limit (`stack + altstack + fnTable ≤ 1000`)
    // Seed 997 items in `initStack`: after `fnAddDouble OP_0 OP_DEFINE`, state has 997 stack + 1 fn = 998 slots.
    // Pushing 2 items hits exact 1000 slots (ACCEPT); pushing 3 items hits 1001 slots (REJECT).
    simpleCase(
      'fn_memory_slots_999_stack_plus_1_fn_accept',
      'functions-define-invoke',
      [fnAddDouble, 'OP_0', 'OP_DEFINE', 'OP_1', 'OP_1', 'OP_2DROP', 'OP_2DROP', ...dropNLoop(995), 'OP_1'],
      { initStack: Array.from({ length: 997 }, () => new Uint8Array()), expectAccept: true },
    ),
    simpleCase(
      'fn_memory_slots_1000_stack_plus_1_fn_reject',
      'functions-define-invoke',
      [fnAddDouble, 'OP_0', 'OP_DEFINE', 'OP_1', 'OP_1', 'OP_1'],
      { initStack: Array.from({ length: 997 }, () => new Uint8Array()), expectAccept: false },
    ),
    simpleCase(
      'fn_memory_slots_altstack_plus_fn_1000_accept',
      'functions-define-invoke',
      [
        fnAddDouble,
        'OP_0',
        'OP_DEFINE',
        'OP_TOALTSTACK',
        'OP_TOALTSTACK',
        'OP_TOALTSTACK',
        'OP_1',
        'OP_1',
        'OP_2DROP',
        'OP_2DROP',
        ...dropNLoop(992),
        'OP_1',
      ],
      { initStack: Array.from({ length: 997 }, () => new Uint8Array()), expectAccept: true },
    ),
    simpleCase(
      'fn_memory_slots_altstack_plus_fn_1001_reject',
      'functions-define-invoke',
      [fnAddDouble, 'OP_0', 'OP_DEFINE', 'OP_TOALTSTACK', 'OP_TOALTSTACK', 'OP_TOALTSTACK', 'OP_1', 'OP_1', 'OP_1'],
      { initStack: Array.from({ length: 997 }, () => new Uint8Array()), expectAccept: false },
    ),
    simpleCase(
      'fn_define_inside_invoked_function',
      'functions-define-invoke',
      [fnDefinesFn1, 'OP_0', 'OP_DEFINE', 'OP_0', 'OP_INVOKE', 'OP_9', 'OP_1', 'OP_INVOKE', 'OP_10', 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_loop_inside_invoked_function',
      'functions-define-invoke',
      [fnLoopSum, 'OP_0', 'OP_DEFINE', 'OP_10', 'OP_0', 'OP_INVOKE', pushInt(55n), 'OP_NUMEQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_opcost_large_body_define_and_invoke',
      'functions-define-invoke',
      [
        pushScript([
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
          'OP_1ADD',
        ]),
        'OP_0',
        'OP_DEFINE',
        'OP_5',
        'OP_0',
        'OP_INVOKE',
        'OP_15',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase(
      'fn_invoked_fn_modifies_altstack',
      'functions-define-invoke',
      [
        pushScript(['OP_TOALTSTACK']),
        'OP_0',
        'OP_DEFINE',
        pushScript(['OP_FROMALTSTACK']),
        'OP_1',
        'OP_DEFINE',
        'OP_7',
        'OP_0',
        'OP_INVOKE',
        'OP_1',
        'OP_INVOKE',
        'OP_7',
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
  );

  // =========================================================================
  // 11. Extended Arithmetic (`OP_MUL`, `OP_DIV`, `OP_MOD`, `OP_ABS`, `OP_MIN`, `OP_MAX`, `OP_WITHIN`)
  // =========================================================================
  cases.push(
    simpleCase('mul_pos_pos', 'opcodes-arith-ext', ['OP_6', 'OP_7', 'OP_MUL', pushInt(42n), 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('mul_neg_pos', 'opcodes-arith-ext', [pushInt(-6n), 'OP_7', 'OP_MUL', pushInt(-42n), 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('mul_neg_neg', 'opcodes-arith-ext', [pushInt(-6n), pushInt(-7n), 'OP_MUL', pushInt(42n), 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('mul_by_zero', 'opcodes-arith-ext', [pushInt(1n << 200n), 'OP_0', 'OP_MUL', 'OP_0', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'mul_bigint_128bit',
      'opcodes-arith-ext',
      [pushInt(1n << 64n), pushInt(1n << 64n), 'OP_MUL', pushInt(1n << 128n), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase('mul_overflow_10kb_reject', 'opcodes-arith-ext', [pushInt(1n << 40000n), pushInt(1n << 40000n), 'OP_MUL'], {
      expectAccept: false,
    }),
    simpleCase('mul_nonmin_reject', 'opcodes-arith-ext', [pushBytes('0x00'), 'OP_2', 'OP_MUL'], { expectAccept: false }),
    simpleCase('mul_underflow_reject', 'opcodes-arith-ext', ['OP_2', 'OP_MUL'], { expectAccept: false }),

    simpleCase('div_exact', 'opcodes-arith-ext', [pushInt(42n), 'OP_6', 'OP_DIV', 'OP_7', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('div_trunc_pos', 'opcodes-arith-ext', ['OP_7', 'OP_2', 'OP_DIV', 'OP_3', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'div_trunc_neg_dividend',
      'opcodes-arith-ext',
      [pushInt(-7n), 'OP_2', 'OP_DIV', pushInt(-3n), 'OP_NUMEQUAL'],
      {
        expectAccept: true,
      },
    ),
    simpleCase('div_trunc_neg_divisor', 'opcodes-arith-ext', ['OP_7', pushInt(-2n), 'OP_DIV', pushInt(-3n), 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('div_trunc_both_neg', 'opcodes-arith-ext', [pushInt(-7n), pushInt(-2n), 'OP_DIV', 'OP_3', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('div_by_zero_reject', 'opcodes-arith-ext', ['OP_5', 'OP_0', 'OP_DIV'], { expectAccept: false }),
    simpleCase('div_zero_by_zero_reject', 'opcodes-arith-ext', ['OP_0', 'OP_0', 'OP_DIV'], { expectAccept: false }),
    simpleCase(
      'div_bigint_200bit',
      'opcodes-arith-ext',
      [pushInt((1n << 200n) + 7n), pushInt(1n << 100n), 'OP_DIV', pushInt(1n << 100n), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase('div_nonmin_reject', 'opcodes-arith-ext', ['OP_5', pushBytes('0x0100'), 'OP_DIV'], { expectAccept: false }),

    simpleCase('mod_pos', 'opcodes-arith-ext', ['OP_7', 'OP_2', 'OP_MOD', 'OP_1', 'OP_NUMEQUAL'], { expectAccept: true }),
    simpleCase('mod_neg_dividend', 'opcodes-arith-ext', [pushInt(-7n), 'OP_2', 'OP_MOD', 'OP_1NEGATE', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('mod_neg_divisor', 'opcodes-arith-ext', ['OP_7', pushInt(-2n), 'OP_MOD', 'OP_1', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('mod_both_neg', 'opcodes-arith-ext', [pushInt(-7n), pushInt(-2n), 'OP_MOD', 'OP_1NEGATE', 'OP_NUMEQUAL'], {
      expectAccept: true,
    }),
    simpleCase('mod_exact_zero', 'opcodes-arith-ext', [pushInt(-9n), 'OP_3', 'OP_MOD', 'OP_0', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase('mod_by_zero_reject', 'opcodes-arith-ext', ['OP_7', 'OP_0', 'OP_MOD'], { expectAccept: false }),
    simpleCase(
      'mod_bigint',
      'opcodes-arith-ext',
      [pushInt((1n << 150n) + 12345n), pushInt(1n << 100n), 'OP_MOD', pushInt(12345n), 'OP_EQUAL'],
      { expectAccept: true },
    ),

    simpleCase(
      'abs_pos_neg_zero_boundary',
      'opcodes-arith-ext',
      [
        'OP_5',
        'OP_ABS',
        'OP_5',
        'OP_EQUALVERIFY',
        pushInt(-5n),
        'OP_ABS',
        'OP_5',
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_ABS',
        'OP_0',
        'OP_EQUALVERIFY',
        pushInt(-128n),
        'OP_ABS',
        pushBytes('0x8000'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('abs_nonmin_reject', 'opcodes-arith-ext', [pushBytes('0x80'), 'OP_ABS'], { expectAccept: false }),
    simpleCase('abs_underflow_reject', 'opcodes-arith-ext', ['OP_ABS'], { expectAccept: false }),

    simpleCase(
      'min_max_matrix',
      'opcodes-arith-ext',
      [
        'OP_3',
        'OP_9',
        'OP_MIN',
        'OP_3',
        'OP_NUMEQUALVERIFY',
        pushInt(-10n),
        'OP_2',
        'OP_MIN',
        pushInt(-10n),
        'OP_NUMEQUALVERIFY',
        'OP_3',
        'OP_9',
        'OP_MAX',
        'OP_9',
        'OP_NUMEQUALVERIFY',
        pushInt(-10n),
        pushInt(-2n),
        'OP_MAX',
        pushInt(-2n),
        'OP_NUMEQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('min_nonmin_reject', 'opcodes-arith-ext', [pushBytes('0x00'), 'OP_1', 'OP_MIN'], { expectAccept: false }),
    simpleCase('max_underflow_reject', 'opcodes-arith-ext', ['OP_1', 'OP_MAX'], { expectAccept: false }),

    simpleCase('within_strictly_inside', 'opcodes-arith-ext', ['OP_5', 'OP_1', 'OP_10', 'OP_WITHIN'], {
      expectAccept: true,
    }),
    simpleCase('within_at_lower_bound', 'opcodes-arith-ext', ['OP_1', 'OP_1', 'OP_10', 'OP_WITHIN'], { expectAccept: true }),
    simpleCase('within_at_upper_bound_false', 'opcodes-arith-ext', ['OP_10', 'OP_1', 'OP_10', 'OP_WITHIN', 'OP_NOT'], {
      expectAccept: true,
    }),
    simpleCase('within_below_lower_false', 'opcodes-arith-ext', ['OP_0', 'OP_1', 'OP_10', 'OP_WITHIN', 'OP_NOT'], {
      expectAccept: true,
    }),
    simpleCase('within_neg_range', 'opcodes-arith-ext', [pushInt(-5n), pushInt(-10n), 'OP_0', 'OP_WITHIN'], {
      expectAccept: true,
    }),
    simpleCase('within_inverted_range_false', 'opcodes-arith-ext', ['OP_5', 'OP_10', 'OP_1', 'OP_WITHIN', 'OP_NOT'], {
      expectAccept: true,
    }),
    simpleCase('within_underflow_reject', 'opcodes-arith-ext', ['OP_1', 'OP_2', 'OP_WITHIN'], { expectAccept: false }),
  );

  // =========================================================================
  // 12. Bitwise, Byte Reversal & BCH-2026 Shifts
  // =========================================================================
  cases.push(
    simpleCase(
      'bitwise_and_or_xor_4byte',
      'opcodes-bitwise-shifts',
      [
        pushBytes('0xf00faa55'),
        pushBytes('0x0ff055aa'),
        'OP_AND',
        pushBytes('0x00000000'),
        'OP_EQUALVERIFY',
        pushBytes('0xf00faa55'),
        pushBytes('0x0ff055aa'),
        'OP_OR',
        pushBytes('0xffffffff'),
        'OP_EQUALVERIFY',
        pushBytes('0x12345678'),
        pushBytes('0xff00ff00'),
        'OP_XOR',
        pushBytes('0xed34a978'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('bitwise_empty_and_or_xor', 'opcodes-bitwise-shifts', ['OP_0', 'OP_0', 'OP_XOR', 'OP_0', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'bitwise_and_mismatch_len_reject',
      'opcodes-bitwise-shifts',
      [pushBytes('0x01'), pushBytes('0x0102'), 'OP_AND'],
      {
        expectAccept: false,
      },
    ),
    simpleCase(
      'bitwise_or_mismatch_len_reject',
      'opcodes-bitwise-shifts',
      [pushBytes('0x0102'), pushBytes('0x01'), 'OP_OR'],
      {
        expectAccept: false,
      },
    ),
    simpleCase('bitwise_xor_mismatch_len_reject', 'opcodes-bitwise-shifts', ['OP_0', pushBytes('0x01'), 'OP_XOR'], {
      expectAccept: false,
    }),
    simpleCase('bitwise_and_underflow_reject', 'opcodes-bitwise-shifts', ['OP_1', 'OP_AND'], { expectAccept: false }),

    simpleCase(
      'invert_empty_and_bytes',
      'opcodes-bitwise-shifts',
      [
        'OP_0',
        'OP_INVERT',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0x00ffaa55'),
        'OP_INVERT',
        pushBytes('0xff0055aa'),
        'OP_EQUALVERIFY',
        pushBytes('0xdeadbeef'),
        'OP_INVERT',
        'OP_INVERT',
        pushBytes('0xdeadbeef'),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('invert_underflow_reject', 'opcodes-bitwise-shifts', ['OP_INVERT'], { expectAccept: false }),

    simpleCase(
      'reversebytes_cases',
      'opcodes-bitwise-shifts',
      [
        'OP_0',
        'OP_REVERSEBYTES',
        'OP_0',
        'OP_EQUALVERIFY',
        pushBytes('0xab'),
        'OP_REVERSEBYTES',
        pushBytes('0xab'),
        'OP_EQUALVERIFY',
        pushBytes('0x01020304'),
        'OP_REVERSEBYTES',
        pushBytes('0x04030201'),
        'OP_EQUALVERIFY',
        pushBytes(bytesToHex(catSys)),
        'OP_REVERSEBYTES',
        'OP_REVERSEBYTES',
        pushBytes(bytesToHex(catSys)),
        'OP_EQUAL',
      ],
      { expectAccept: true },
    ),
    simpleCase('reversebytes_underflow_reject', 'opcodes-bitwise-shifts', ['OP_REVERSEBYTES'], { expectAccept: false }),

    // OP_LSHIFTNUM
    simpleCase('lshiftnum_zero_shift', 'opcodes-bitwise-shifts', ['OP_5', 'OP_0', 'OP_LSHIFTNUM', 'OP_5', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'lshiftnum_pos_shifts',
      'opcodes-bitwise-shifts',
      ['OP_1', 'OP_8', 'OP_LSHIFTNUM', pushInt(256n), 'OP_EQUAL'],
      {
        expectAccept: true,
      },
    ),
    simpleCase(
      'lshiftnum_neg_value',
      'opcodes-bitwise-shifts',
      [pushInt(-5n), 'OP_2', 'OP_LSHIFTNUM', pushInt(-20n), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'lshiftnum_zero_val_huge_shift_accept',
      'opcodes-bitwise-shifts',
      ['OP_0', pushInt(100_000n), 'OP_LSHIFTNUM', 'OP_0', 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'lshiftnum_max_10kb_boundary_accept',
      'opcodes-bitwise-shifts',
      ['OP_1', pushInt(79_998n), 'OP_LSHIFTNUM', 'OP_SIZE', pushInt(10_000n), 'OP_NUMEQUALVERIFY', 'OP_DROP', 'OP_1'],
      { expectAccept: true },
    ),
    simpleCase('lshiftnum_overflow_10kb_reject', 'opcodes-bitwise-shifts', ['OP_1', pushInt(79_999n), 'OP_LSHIFTNUM'], {
      expectAccept: false,
    }),
    simpleCase('lshiftnum_excessive_shift_reject', 'opcodes-bitwise-shifts', ['OP_1', pushInt(80_001n), 'OP_LSHIFTNUM'], {
      expectAccept: false,
    }),
    simpleCase('lshiftnum_neg_shift_reject', 'opcodes-bitwise-shifts', ['OP_1', 'OP_1NEGATE', 'OP_LSHIFTNUM'], {
      expectAccept: false,
    }),
    simpleCase('lshiftnum_nonmin_val_reject', 'opcodes-bitwise-shifts', [pushBytes('0x00'), 'OP_1', 'OP_LSHIFTNUM'], {
      expectAccept: false,
    }),

    // OP_RSHIFTNUM (arithmetic floor shift matching JS BigInt >> and BCH-2026 spec!)
    simpleCase('rshiftnum_zero_shift', 'opcodes-bitwise-shifts', ['OP_9', 'OP_0', 'OP_RSHIFTNUM', 'OP_9', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'rshiftnum_pos_shifts',
      'opcodes-bitwise-shifts',
      [pushInt(100n), 'OP_2', 'OP_RSHIFTNUM', pushInt(25n), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftnum_neg1_floor',
      'opcodes-bitwise-shifts',
      ['OP_1NEGATE', 'OP_1', 'OP_RSHIFTNUM', 'OP_1NEGATE', 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftnum_neg5_floor',
      'opcodes-bitwise-shifts',
      [pushInt(-5n), 'OP_1', 'OP_RSHIFTNUM', pushInt(-3n), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftnum_neg4_exact',
      'opcodes-bitwise-shifts',
      [pushInt(-4n), 'OP_1', 'OP_RSHIFTNUM', pushInt(-2n), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftnum_neg_huge_shift_to_neg1',
      'opcodes-bitwise-shifts',
      [pushInt(-100n), pushInt(1000n), 'OP_RSHIFTNUM', 'OP_1NEGATE', 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftnum_pos_huge_shift_to_zero',
      'opcodes-bitwise-shifts',
      [pushInt(42n), pushInt(1000n), 'OP_RSHIFTNUM', 'OP_0', 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftnum_zero_huge_shift',
      'opcodes-bitwise-shifts',
      ['OP_0', pushInt(100_000n), 'OP_RSHIFTNUM', 'OP_0', 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase('rshiftnum_neg_shift_reject', 'opcodes-bitwise-shifts', ['OP_5', 'OP_1NEGATE', 'OP_RSHIFTNUM'], {
      expectAccept: false,
    }),

    // OP_LSHIFTBIN & OP_RSHIFTBIN
    simpleCase('lshiftbin_empty', 'opcodes-bitwise-shifts', ['OP_0', 'OP_5', 'OP_LSHIFTBIN', 'OP_0', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'lshiftbin_zero_shift',
      'opcodes-bitwise-shifts',
      [pushBytes('0x1234'), 'OP_0', 'OP_LSHIFTBIN', pushBytes('0x1234'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'lshiftbin_4bit_cross_byte',
      'opcodes-bitwise-shifts',
      [pushBytes('0x1234'), 'OP_4', 'OP_LSHIFTBIN', pushBytes('0x2340'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'lshiftbin_8bit_whole_byte',
      'opcodes-bitwise-shifts',
      [pushBytes('0x123456'), 'OP_8', 'OP_LSHIFTBIN', pushBytes('0x345600'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'lshiftbin_13bit_mixed',
      'opcodes-bitwise-shifts',
      [pushBytes('0x123456'), 'OP_13', 'OP_LSHIFTBIN', pushBytes('0x8ac000'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'lshiftbin_all_bits_shifted_out',
      'opcodes-bitwise-shifts',
      [pushBytes('0xffff'), 'OP_16', 'OP_LSHIFTBIN', pushBytes('0x0000'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase('lshiftbin_neg_shift_reject', 'opcodes-bitwise-shifts', [pushBytes('0x1234'), 'OP_1NEGATE', 'OP_LSHIFTBIN'], {
      expectAccept: false,
    }),

    simpleCase('rshiftbin_empty', 'opcodes-bitwise-shifts', ['OP_0', 'OP_5', 'OP_RSHIFTBIN', 'OP_0', 'OP_EQUAL'], {
      expectAccept: true,
    }),
    simpleCase(
      'rshiftbin_zero_shift',
      'opcodes-bitwise-shifts',
      [pushBytes('0x1234'), 'OP_0', 'OP_RSHIFTBIN', pushBytes('0x1234'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftbin_4bit_cross_byte',
      'opcodes-bitwise-shifts',
      [pushBytes('0x1234'), 'OP_4', 'OP_RSHIFTBIN', pushBytes('0x0123'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftbin_8bit_whole_byte',
      'opcodes-bitwise-shifts',
      [pushBytes('0x123456'), 'OP_8', 'OP_RSHIFTBIN', pushBytes('0x001234'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftbin_13bit_mixed',
      'opcodes-bitwise-shifts',
      [pushBytes('0x123456'), 'OP_13', 'OP_RSHIFTBIN', pushBytes('0x000091'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase(
      'rshiftbin_all_bits_shifted_out',
      'opcodes-bitwise-shifts',
      [pushBytes('0xffff'), pushInt(100n), 'OP_RSHIFTBIN', pushBytes('0x0000'), 'OP_EQUAL'],
      { expectAccept: true },
    ),
    simpleCase('rshiftbin_neg_shift_reject', 'opcodes-bitwise-shifts', [pushBytes('0x1234'), 'OP_1NEGATE', 'OP_RSHIFTBIN'], {
      expectAccept: false,
    }),
  );

  // =========================================================================
  // 13. Extended Introspection (Commitments, Outpoints, Sequence, Version, Locktime)
  // =========================================================================
  const txidA = new Uint8Array(32).map((_, idx) => (0x10 + idx) & 0xff);
  const txidB = new Uint8Array(32).map((_, idx) => (0xe0 - idx) & 0xff);
  const commit4 = hexToBytes('0xdeadbeef');
  const commit40 = new Uint8Array(40).map((_, idx) => (idx * 7 + 3) & 0xff);
  const commit128 = new Uint8Array(128).map((_, idx) => (idx * 13 + 5) & 0xff);

  cases.push(
    {
      id: 'intro_utxo_commitment_none_token',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_0', 'OP_UTXOTOKENCOMMITMENT', 'OP_0', 'OP_EQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_utxo_commitment_ft_only_empty',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 1000n, token: { catIdx: 0, ftAmount: 500n, cap: 'none' } }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_0', 'OP_UTXOTOKENCOMMITMENT', 'OP_0', 'OP_EQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_utxo_commitment_imm_4byte',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 1000n, token: { catIdx: 0, ftAmount: 0n, cap: 'imm', commitment: commit4 } }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_0', 'OP_UTXOTOKENCOMMITMENT', pushBytes(bytesToHex(commit4)), 'OP_EQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_utxo_commitment_mut_40byte',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 1000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut', commitment: commit40 } }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_0', 'OP_UTXOTOKENCOMMITMENT', pushBytes(bytesToHex(commit40)), 'OP_EQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_utxo_commitment_mint_128byte',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 1000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mint', commitment: commit128 } }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_0', 'OP_UTXOTOKENCOMMITMENT', pushBytes(bytesToHex(commit128)), 'OP_EQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_utxo_commitment_oob_reject',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_1', 'OP_UTXOTOKENCOMMITMENT'],
      expectAccept: false,
    },
    {
      id: 'intro_output_commitment_matrix',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 5000n, token: { catIdx: 0, ftAmount: 100n, cap: 'mint', commitment: commit4 } }],
      outputs: [
        { scriptSlot: 4, value: 1000n },
        { scriptSlot: 4, value: 1000n, token: { catIdx: 0, ftAmount: 50n, cap: 'none' } },
        { scriptSlot: 4, value: 1000n, token: { catIdx: 0, ftAmount: 0n, cap: 'imm', commitment: commit4 } },
        { scriptSlot: 4, value: 1000n, token: { catIdx: 0, ftAmount: 0n, cap: 'mut', commitment: commit40 } },
      ],
      scriptOps: [
        'OP_0',
        'OP_OUTPUTTOKENCOMMITMENT',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_1',
        'OP_OUTPUTTOKENCOMMITMENT',
        'OP_0',
        'OP_EQUALVERIFY',
        'OP_2',
        'OP_OUTPUTTOKENCOMMITMENT',
        pushBytes(bytesToHex(commit4)),
        'OP_EQUALVERIFY',
        'OP_3',
        'OP_OUTPUTTOKENCOMMITMENT',
        pushBytes(bytesToHex(commit40)),
        'OP_EQUAL',
      ],
      expectAccept: true,
    },
    {
      id: 'intro_output_commitment_neg_idx_reject',
      group: 'introspection-ext',
      activeIdx: 0,
      categories: [catSys],
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_1NEGATE', 'OP_OUTPUTTOKENCOMMITMENT'],
      expectAccept: false,
    },
    {
      id: 'intro_outpoint_txhash_and_index_multi',
      group: 'introspection-ext',
      activeIdx: 0,
      inputs: [
        { scriptSlot: 0, value: 2000n, outpointTxid: txidA, outpointVout: 0, sequence: 0xffffffff },
        { scriptSlot: 4, value: 2000n, outpointTxid: txidB, outpointVout: 42, sequence: 144 },
      ],
      outputs: [{ scriptSlot: 4, value: 3000n }],
      scriptOps: [
        'OP_0',
        'OP_OUTPOINTTXHASH',
        pushBytes(bytesToHex(txidA)),
        'OP_EQUALVERIFY',
        'OP_1',
        'OP_OUTPOINTTXHASH',
        pushBytes(bytesToHex(txidB)),
        'OP_EQUALVERIFY',
        'OP_0',
        'OP_OUTPOINTINDEX',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_1',
        'OP_OUTPOINTINDEX',
        pushInt(42n),
        'OP_NUMEQUAL',
      ],
      expectAccept: true,
    },
    {
      id: 'intro_outpoint_txhash_oob_reject',
      group: 'introspection-ext',
      activeIdx: 0,
      inputs: [{ scriptSlot: 0, value: 1000n, outpointTxid: txidA, outpointVout: 0 }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_2', 'OP_OUTPOINTTXHASH'],
      expectAccept: false,
    },
    {
      id: 'intro_outpoint_index_max_u32',
      group: 'introspection-ext',
      activeIdx: 0,
      inputs: [{ scriptSlot: 0, value: 1000n, outpointTxid: txidA, outpointVout: 0xffffffff }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_0', 'OP_OUTPOINTINDEX', pushInt(0xffffffffn), 'OP_NUMEQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_outpoint_index_neg_idx_reject',
      group: 'introspection-ext',
      activeIdx: 0,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_1NEGATE', 'OP_OUTPOINTINDEX'],
      expectAccept: false,
    },
    {
      id: 'intro_input_sequence_multi',
      group: 'introspection-ext',
      activeIdx: 0,
      inputs: [
        { scriptSlot: 0, value: 1000n, sequence: 0xffffffff },
        { scriptSlot: 4, value: 1000n, sequence: 0xfffffffe },
        { scriptSlot: 4, value: 1000n, sequence: 0 },
        { scriptSlot: 4, value: 1000n, sequence: 144 },
      ],
      outputs: [{ scriptSlot: 4, value: 3000n }],
      scriptOps: [
        'OP_0',
        'OP_INPUTSEQUENCENUMBER',
        pushInt(0xffffffffn),
        'OP_NUMEQUALVERIFY',
        'OP_1',
        'OP_INPUTSEQUENCENUMBER',
        pushInt(0xfffffffen),
        'OP_NUMEQUALVERIFY',
        'OP_2',
        'OP_INPUTSEQUENCENUMBER',
        'OP_0',
        'OP_NUMEQUALVERIFY',
        'OP_3',
        'OP_INPUTSEQUENCENUMBER',
        pushInt(144n),
        'OP_NUMEQUAL',
      ],
      expectAccept: true,
    },
    {
      id: 'intro_input_sequence_oob_reject',
      group: 'introspection-ext',
      activeIdx: 0,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_1', 'OP_INPUTSEQUENCENUMBER'],
      expectAccept: false,
    },
    {
      id: 'intro_txversion_1',
      group: 'introspection-ext',
      activeIdx: 0,
      version: 1,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_TXVERSION', 'OP_1', 'OP_NUMEQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_txversion_2',
      group: 'introspection-ext',
      activeIdx: 0,
      version: 2,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_TXVERSION', 'OP_2', 'OP_NUMEQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_txversion_signed_neg1',
      group: 'introspection-ext',
      activeIdx: 0,
      version: -1,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_TXVERSION', 'OP_1NEGATE', 'OP_NUMEQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_txlocktime_zero',
      group: 'introspection-ext',
      activeIdx: 0,
      locktime: 0,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_TXLOCKTIME', 'OP_0', 'OP_NUMEQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_txlocktime_block_height',
      group: 'introspection-ext',
      activeIdx: 0,
      locktime: 850_000,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_TXLOCKTIME', pushInt(850_000n), 'OP_NUMEQUAL'],
      expectAccept: true,
    },
    {
      id: 'intro_txlocktime_max_u32',
      group: 'introspection-ext',
      activeIdx: 0,
      locktime: 0xffffffff,
      inputs: [{ scriptSlot: 0, value: 1000n }],
      outputs: [{ scriptSlot: 4, value: 900n }],
      scriptOps: ['OP_TXLOCKTIME', pushInt(0xffffffffn), 'OP_NUMEQUAL'],
      expectAccept: true,
    },
  );

  return cases;
}

describe.skipIf(!HAS_LEAN)('Bit-for-Bit Differential Parity: CashVmKernel.lean vs. @bitauth/libauth (BCH_2026_05)', () => {
  let oleanDir = '';
  let allCases: DiffCase[] = [];
  let leanResults: Map<string, EvalOutcome> = new Map();
  let libauthResults: Map<string, EvalOutcome> = new Map();
  let leanBatchMs = 0;

  beforeAll(() => {
    oleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cashvm-lean-diff-'));
    compileLeanModules(['CashTokensModel', 'CashVmKernel'], {
      leanBin: LEAN_BIN,
      srcDir: LEAN_SRC_DIR,
      outDir: oleanDir,
    });

    allCases = buildAllDiffCases();
    const t0 = Date.now();
    leanResults = evalBatchInLean(allCases, oleanDir);
    leanBatchMs = Date.now() - t0;

    libauthResults = new Map(allCases.map((c) => [c.id, evalCaseInLibauth(c)]));
  }, 60_000);

  afterAll(() => {
    if (oleanDir) {
      fs.rmSync(oleanDir, { recursive: true, force: true });
    }
  });

  it('runs 280+ diverse differential cases in a single fast Lean batch (< 10 s)', () => {
    expect(allCases.length).toBeGreaterThanOrEqual(280);
    expect(leanResults.size).toBe(allCases.length);
    expect(libauthResults.size).toBe(allCases.length);
    expect(leanBatchMs).toBeLessThan(10_000);

    // Ensure unique test IDs
    const ids = new Set(allCases.map((c) => c.id));
    expect(ids.size).toBe(allCases.length);
  });

  const groups = [
    'scriptnum-truthiness',
    'opcodes-stack',
    'opcodes-arith',
    'opcodes-logic',
    'opcodes-cmp',
    'opcodes-splice',
    'control-flow',
    'introspection-cashtokens',
    'vault-protocol',
    'functions-define-invoke',
    'opcodes-arith-ext',
    'opcodes-bitwise-shifts',
    'introspection-ext',
  ] as const;

  it.each(groups)('achieves 100% verdict, final-stack, and BCHN opCost parity on group "%s"', (group) => {
    const groupCases = allCases.filter((c) => c.group === group);
    expect(groupCases.length).toBeGreaterThan(0);

    const mismatches: string[] = [];
    for (const c of groupCases) {
      const lean = leanResults.get(c.id);
      const libauth = libauthResults.get(c.id);
      if (!lean || !libauth) {
        mismatches.push(`${c.id}: missing result`);
        continue;
      }
      if (lean.accepted !== libauth.accepted) {
        mismatches.push(
          `${c.id}: VERDICT MISMATCH lean=${lean.accepted ? 'ACCEPT' : `REJECT(${lean.detail})`} vs libauth=${libauth.accepted ? 'ACCEPT' : `REJECT(${libauth.detail})`}`,
        );
        continue;
      }
      if (c.expectAccept !== undefined && libauth.accepted !== c.expectAccept) {
        mismatches.push(
          `${c.id}: EXPECTATION MISMATCH expected=${c.expectAccept} got=${libauth.accepted} (${libauth.detail})`,
        );
        continue;
      }
      if (lean.accepted && JSON.stringify(lean.stackHex) !== JSON.stringify(libauth.stackHex)) {
        mismatches.push(
          `${c.id}: STACK MISMATCH lean=${JSON.stringify(lean.stackHex)} vs libauth=${JSON.stringify(libauth.stackHex)}`,
        );
      }
      if (lean.accepted && lean.opCost !== libauth.opCost) {
        mismatches.push(`${c.id}: OPCOST MISMATCH lean=${lean.opCost} vs libauth+bchnPatch=${libauth.opCost}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
