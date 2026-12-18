import {
  authenticationInstructionsAreMalformed,
  binToHex,
  decodeAuthenticationInstructions,
  encodeDataPush,
} from '@bitauth/libauth';
import { bytecodeToScript, Op, type OpOrData, type Script, scriptToAsm, scriptToBytecode } from '@cashscript/utils';
import { splitBasicBlocks } from './peepholeSearch.js';
import type { OutlinedSubroutineInfo, ProofVerdict, ScriptSplice } from './types.js';
import type { VerificationGate } from './verifyGate.js';

export interface ParsedDefinedFunction {
  bodyBytes: Uint8Array;
  bodyHex: string;
  bodyScript: Script;
  idOp: OpOrData;
  idBytes: Uint8Array;
  idHex: string;
}

export interface SplitDefinedHeader {
  defines: ParsedDefinedFunction[];
  mainBody: Script;
}

/**
 * Strictly extracts the pushed byte payload of a literal push operation.
 * Returns `undefined` for any non-push opcode (e.g. `OP_DUP`, `OP_ENDIF`, etc.).
 */
export function pushOpToBytes(op: OpOrData): Uint8Array | undefined {
  if (op instanceof Uint8Array) return op;
  if (op === Op.OP_0) return new Uint8Array(0);
  if (op === Op.OP_1NEGATE) return Uint8Array.of(0x81);
  if (op >= Op.OP_1 && op <= Op.OP_16) return Uint8Array.of(op - Op.OP_1 + 1);
  return undefined;
}

/**
 * Encodes raw bytes as their canonical CashScript `OpOrData` push representation:
 * - empty bytes -> `Op.OP_0` (never a raw 0-length `Uint8Array`)
 * - `0x81` -> `Op.OP_1NEGATE`
 * - `0x01..0x10` -> `Op.OP_1..Op.OP_16`
 * - all other payloads -> `Uint8Array`
 */
export function bytesToPushOp(bytes: Uint8Array): OpOrData {
  if (bytes.length === 0) return Op.OP_0;
  if (bytes.length === 1) {
    if (bytes[0] === 0x81) return Op.OP_1NEGATE;
    if (bytes[0] >= 1 && bytes[0] <= 16) return Op.OP_1 + bytes[0] - 1;
  }
  return bytes;
}

function makeFreshFunctionIdOp(usedIds: Set<string>): { idOp: OpOrData; idBytes: Uint8Array; idHex: string; idNum: number } {
  // Prefer 1-byte minimal pushes: OP_0..OP_16, then 2-byte minimal pushes 0x11..0x7f
  for (let n = 0; n <= 127; n += 1) {
    const idOp: OpOrData = n === 0 ? Op.OP_0 : n <= 16 ? Op.OP_1 + n - 1 : Uint8Array.of(n);
    const idBytes = pushOpToBytes(idOp)!;
    const idHex = binToHex(idBytes);
    if (!usedIds.has(idHex)) {
      return { idOp, idBytes, idHex, idNum: n };
    }
  }
  throw new Error('Exhausted fresh OP_DEFINE function identifiers');
}

/**
 * Splits a script into its leading `<bodyBytes> <fnId> OP_DEFINE` declarations and remaining body.
 * Stops immediately if either operand is not a strict literal push or if `bodyBytes` fails decoding.
 */
export function splitLeadingDefines(script: Script): SplitDefinedHeader {
  const defines: ParsedDefinedFunction[] = [];
  let i = 0;
  while (i + 2 < script.length && script[i + 2] === Op.OP_DEFINE) {
    const bodyOp = script[i];
    const idOp = script[i + 1];
    const bodyBytes = pushOpToBytes(bodyOp);
    const idBytes = pushOpToBytes(idOp);
    if (bodyBytes === undefined || idBytes === undefined) break;
    const decoded = decodeAuthenticationInstructions(bodyBytes);
    if (authenticationInstructionsAreMalformed(decoded)) break;
    defines.push({
      bodyBytes,
      bodyHex: binToHex(bodyBytes),
      bodyScript: bytecodeToScript(bodyBytes),
      idOp,
      idBytes,
      idHex: binToHex(idBytes),
    });
    i += 3;
  }
  return { defines, mainBody: script.slice(i) };
}

export function rebuildWithDefines(defines: ParsedDefinedFunction[], mainBody: Script): Script {
  const out: Script = [];
  for (const fn of defines) {
    out.push(bytesToPushOp(fn.bodyBytes), fn.idOp, Op.OP_DEFINE);
  }
  out.push(...mainBody);
  return out;
}

export function collectAllDefinedIdHexes(script: Script): Set<string> {
  const used = new Set<string>();
  const walk = (s: Script): void => {
    for (let i = 2; i < s.length; i += 1) {
      if (s[i] === Op.OP_DEFINE) {
        const idBytes = pushOpToBytes(s[i - 1]);
        if (idBytes !== undefined) {
          used.add(binToHex(idBytes));
        }
        const bodyBytes = pushOpToBytes(s[i - 2]);
        if (bodyBytes !== undefined) {
          const decoded = decodeAuthenticationInstructions(bodyBytes);
          if (!authenticationInstructionsAreMalformed(decoded)) {
            walk(bytecodeToScript(bodyBytes));
          }
        }
      }
    }
  };
  walk(script);
  return used;
}

function containsDefine(script: Script): boolean {
  return script.some((op) => op === Op.OP_DEFINE);
}

function allInvokesHaveLiteralPushId(script: Script): boolean {
  for (let i = 0; i < script.length; i += 1) {
    if (script[i] === Op.OP_INVOKE) {
      if (i === 0 || pushOpToBytes(script[i - 1]) === undefined) {
        return false;
      }
    }
  }
  return true;
}

function rewriteInvokeIds(script: Script, idMap: Map<string, OpOrData>): Script {
  const out: Script = [...script];
  for (let i = 1; i < out.length; i += 1) {
    if (out[i] === Op.OP_INVOKE) {
      const idBytes = pushOpToBytes(out[i - 1]);
      if (idBytes === undefined) continue;
      const idHex = binToHex(idBytes);
      const replacement = idMap.get(idHex);
      if (replacement !== undefined) {
        out[i - 1] = replacement;
      }
    }
  }
  return out;
}

/**
 * Pass C1 (size-first outline track):
 * Deduplicates byte-identical leading `OP_DEFINE` bodies and rewrites all `OP_INVOKE` sites.
 *
 * Soundness guards (aborts cleanly unless ALL hold):
 *   1. All leading `defines` have distinct `idHex` (duplicate IDs are a BCH-2026 consensus error!)
 *      and every `idBytes.length <= 7` (BCH-2026 maximum function identifier length).
 *   2. No `Op.OP_DEFINE` appears anywhere in `mainBody` or inside any decoded function body.
 *   3. Every `Op.OP_INVOKE` in `mainBody` and inside every function body is immediately preceded
 *      by a strict literal push (`pushOpToBytes(prev) !== undefined`).
 *
 * Note: Because removing a defined function alters the BCH-2026 function table and 1,000 memory-slot
 * limit, `runOutlinerPass` only runs this pass when `allowOutlineCostOverhead === true` (size-first
 * `--superopt-outline` track), never in strict bidirectional failure-equivalent mode.
 */
export function deduplicateDefinedFunctions(script: Script): {
  script: Script;
  changed: boolean;
  deduped: OutlinedSubroutineInfo[];
  splices: ScriptSplice[];
} {
  const { defines, mainBody } = splitLeadingDefines(script);
  if (defines.length < 2) {
    return { script, changed: false, deduped: [], splices: [] };
  }

  // Guard 1: distinct function IDs & valid BCH-2026 identifier length (<= 7 bytes)
  const seenIds = new Set<string>();
  for (const fn of defines) {
    if (fn.idBytes.length > 7 || seenIds.has(fn.idHex)) {
      return { script, changed: false, deduped: [], splices: [] };
    }
    seenIds.add(fn.idHex);
  }

  // Guard 2: no inline/nested OP_DEFINE anywhere in mainBody or decoded function bodies
  if (containsDefine(mainBody) || defines.some((fn) => containsDefine(fn.bodyScript))) {
    return { script, changed: false, deduped: [], splices: [] };
  }

  // Guard 3: every OP_INVOKE in mainBody and every function body is immediately preceded by a literal push
  if (!allInvokesHaveLiteralPushId(mainBody) || defines.some((fn) => !allInvokesHaveLiteralPushId(fn.bodyScript))) {
    return { script, changed: false, deduped: [], splices: [] };
  }

  const canonicalByBody = new Map<string, ParsedDefinedFunction>();
  const kept: ParsedDefinedFunction[] = [];
  const remap = new Map<string, OpOrData>();
  const deduped: OutlinedSubroutineInfo[] = [];
  const removedDefs: Array<{ idx: number; fn: ParsedDefinedFunction; keptIdHex: string }> = [];

  for (let idx = 0; idx < defines.length; idx += 1) {
    const fn = defines[idx];
    const existing = canonicalByBody.get(fn.bodyHex);
    if (existing) {
      remap.set(fn.idHex, existing.idOp);
      removedDefs.push({ idx, fn, keptIdHex: existing.idHex });
      const removedDefBytes = encodeDataPush(fn.bodyBytes).length + encodeDataPush(fn.idBytes).length + 1;
      deduped.push({
        functionIdHex: existing.idHex,
        bodyAsm: scriptToAsm(fn.bodyScript),
        bodyBytes: fn.bodyBytes.length,
        occurrences: 2,
        netBytesSaved: removedDefBytes,
        staticOpCostOverhead: -(300 + 2 * fn.bodyBytes.length + fn.idBytes.length),
        kind: 'dedup',
        verdict: 'exact',
      });
    } else {
      canonicalByBody.set(fn.bodyHex, fn);
      kept.push(fn);
    }
  }

  if (remap.size === 0) {
    return { script, changed: false, deduped: [], splices: [] };
  }

  // Record header deletion splices right-to-left so indices stay exact
  const splices: ScriptSplice[] = [...removedDefs]
    .sort((a, b) => b.idx - a.idx)
    .map(({ idx, fn, keptIdHex }) => ({
      scope: { kind: 'main' as const },
      start: idx * 3,
      deleteCount: 3,
      insertCount: 0,
      beforeOps: [bytesToPushOp(fn.bodyBytes), fn.idOp, Op.OP_DEFINE],
      afterOps: [],
      outlineMeta: {
        kind: 'dedup' as const,
        removedIdHex: fn.idHex,
        keptIdHex,
      },
    }));

  // Rewrite invoke sites inside remaining defined functions and main body
  const updatedDefines = kept.map((fn) => {
    const updatedBody = rewriteInvokeIds(fn.bodyScript, remap);
    const bodyBytes = scriptToBytecode(updatedBody);
    return {
      ...fn,
      bodyBytes,
      bodyHex: binToHex(bodyBytes),
      bodyScript: updatedBody,
    };
  });
  const updatedMain = rewriteInvokeIds(mainBody, remap);
  return {
    script: rebuildWithDefines(updatedDefines, updatedMain),
    changed: true,
    deduped,
    splices,
  };
}

// Opcodes forbidden inside an outlined chunk (control flow, nested definition, or frame-sensitive sighash/introspection)
const OUTLINE_FORBIDDEN_OPS = new Set<number>([
  Op.OP_IF,
  Op.OP_NOTIF,
  Op.OP_ELSE,
  Op.OP_ENDIF,
  Op.OP_BEGIN,
  Op.OP_UNTIL,
  Op.OP_DEFINE,
  Op.OP_RETURN,
  Op.OP_VERIF,
  Op.OP_VERNOTIF,
  Op.OP_CODESEPARATOR,
  Op.OP_ACTIVEBYTECODE,
  Op.OP_CHECKSIG,
  Op.OP_CHECKSIGVERIFY,
  Op.OP_CHECKMULTISIG,
  Op.OP_CHECKMULTISIGVERIFY,
]);

const MAX_OUTLINED_FUNCTIONS = 64; // conservative cap well under BCH-2026 1,000-slot limit
const MAX_OUTLINE_CHUNK_OPS = 24;
const MAX_OUTLINE_CANDIDATES_PER_ROUND = 16;

interface ChunkCandidate {
  chunkScript: Script;
  chunkBytes: Uint8Array;
  chunkHex: string;
  chunkAsm: string;
  occurrences: Array<{ blockIdx: number; start: number; end: number }>;
  netBytesSaved: number;
  staticOpCostOverhead: number;
}

function findRankedOutlineCandidates(
  mainBody: Script,
  minOutlineBytes: number,
  freshIdBytesLen: number,
  freshIdPushBytesLen: number,
  rejectedChunkHexes: Set<string>,
): ChunkCandidate[] {
  const blocks = splitBasicBlocks(mainBody);
  const byHex = new Map<
    string,
    {
      chunkScript: Script;
      chunkBytes: Uint8Array;
      occurrences: Array<{ blockIdx: number; start: number; end: number }>;
    }
  >();

  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const { start, end } = blocks[bIdx];
    const blockLen = end - start;
    if (blockLen < 2) continue;

    for (let i = start; i < end; i += 1) {
      const maxLen = Math.min(MAX_OUTLINE_CHUNK_OPS, end - i);
      for (let len = 2; len <= maxLen; len += 1) {
        const slice = mainBody.slice(i, i + len);
        if (slice.some((op) => typeof op === 'number' && OUTLINE_FORBIDDEN_OPS.has(op))) break;
        const bytes = scriptToBytecode(slice);
        if (bytes.length < minOutlineBytes) continue;
        // Avoid chunks that only contain a single giant data push + 1 op if not profitable
        const hex = binToHex(bytes);
        if (rejectedChunkHexes.has(hex)) continue;
        let entry = byHex.get(hex);
        if (!entry) {
          entry = { chunkScript: slice, chunkBytes: bytes, occurrences: [] };
          byHex.set(hex, entry);
        }
        // Only record non-overlapping occurrence in the same block
        const prev = entry.occurrences.at(-1);
        if (!prev || prev.blockIdx !== bIdx || i >= prev.end) {
          entry.occurrences.push({ blockIdx: bIdx, start: i, end: i + len });
        }
      }
    }
  }

  const ranked: ChunkCandidate[] = [];
  for (const [hex, entry] of byHex) {
    const count = entry.occurrences.length;
    if (count < 2) continue;

    const bodyLen = entry.chunkBytes.length;
    const defBytes = encodeDataPush(entry.chunkBytes).length + freshIdPushBytesLen + 1; // <body> <id> OP_DEFINE
    const callBytes = freshIdPushBytesLen + 1; // <id> OP_INVOKE
    const netBytesSaved = count * bodyLen - (defBytes + count * callBytes);
    if (netBytesSaved <= 0) continue;

    // BCH-2026 exact static opCost overhead:
    // OP_DEFINE: push body (100+L) + push id (100+idLen) + OP_DEFINE (100+L) = 300 + 2L + idLen
    // Each OP_INVOKE: push id (100+idLen) + OP_INVOKE (100) = 200 + idLen
    const staticOpCostOverhead = 300 + 2 * bodyLen + freshIdBytesLen + count * (200 + freshIdBytesLen);

    ranked.push({
      chunkScript: entry.chunkScript,
      chunkBytes: entry.chunkBytes,
      chunkHex: hex,
      chunkAsm: scriptToAsm(entry.chunkScript),
      occurrences: entry.occurrences,
      netBytesSaved,
      staticOpCostOverhead,
    });
  }

  ranked.sort((a, b) => b.netBytesSaved - a.netBytesSaved || a.staticOpCostOverhead - b.staticOpCostOverhead);
  return ranked.slice(0, MAX_OUTLINE_CANDIDATES_PER_ROUND);
}

/**
 * Result of the size-first Engine C (`--superopt-outline`) pass.
 *
 * Note: `--superopt-outline` is the explicit size-first track:
 * - Chunk outlining adds 1 function-table slot (toward the 1,000-slot limit), +2 entry peak stack
 *   depth for the leading `<bodyBytes> <fnId> OP_DEFINE` prologue, and positive BCH-2026 `opCost`
 *   overhead (including the `OP_DEFINE` body-push charge).
 * - Function deduplication removes 1 function-table slot, altering the 1,000-slot limit and final
 *   function table.
 * Strict mode (`allowOutlineCostOverhead: false`) skips both so every rewrite remains strictly
 * bidirectional failure-equivalent with `opCost(after) <= opCost(before)`.
 */
export interface OutlinerPassResult {
  script: Script;
  changed: boolean;
  subroutines: OutlinedSubroutineInfo[];
  splices: ScriptSplice[];
}

/**
 * Engine C pass (size-first `--superopt-outline` track, enabled only when `allowOutlineCostOverhead: true`):
 * 1. Deduplicates identical leading `OP_DEFINE` bodies when all syntactic safety guards hold.
 * 2. Scans straight-line basic blocks for repeated chunks (`>= minOutlineBytes`, `>= 2` occurrences),
 *    skips scripts containing inline/nested `OP_DEFINE`, iterates ranked candidates until one is
 *    proved `<chunk> === <fnId> OP_INVOKE` (`verdict === 'exact'`, 0 assumptions) by `VerificationGate`,
 *    and enforces BCH-2026 VM limits.
 */
export async function runOutlinerPass(
  script: Script,
  gate: VerificationGate,
  options: {
    allowOutlineCostOverhead?: boolean;
    minOutlineBytes?: number;
    maxNewSubroutines?: number;
  } = {},
): Promise<OutlinerPassResult> {
  const allowCostOverhead = options.allowOutlineCostOverhead ?? false;
  const minOutlineBytes = options.minOutlineBytes ?? 6;
  const maxNewSubroutines = options.maxNewSubroutines ?? 6;

  // Strict bidirectional failure-equivalent mode: skip both deduplication (alters 1,000-slot limit)
  // and chunk outlining (adds 1 function slot, +2 entry peak stack, and positive opCost overhead).
  if (!allowCostOverhead) {
    return { script, changed: false, subroutines: [], splices: [] };
  }

  const subroutines: OutlinedSubroutineInfo[] = [];
  const splices: ScriptSplice[] = [];
  let changed = false;

  // Step 1: Deduplicate identical leading OP_DEFINE bodies under strict syntactic guards
  const dedupRes = deduplicateDefinedFunctions(script);
  let curScript = dedupRes.script;
  if (dedupRes.changed) {
    changed = true;
    subroutines.push(...dedupRes.deduped);
    splices.push(...dedupRes.splices);
  }

  // Step 2: Repeated-chunk OP_DEFINE / OP_INVOKE outlining
  const rejectedChunkHexes = new Set<string>();

  for (let round = 0; round < maxNewSubroutines; round += 1) {
    const { defines, mainBody } = splitLeadingDefines(curScript);
    if (defines.length >= MAX_OUTLINED_FUNCTIONS) break;

    // Never outline chunks when inline/nested OP_DEFINE exists in mainBody or any defined function body
    if (containsDefine(mainBody) || defines.some((fn) => containsDefine(fn.bodyScript))) {
      break;
    }

    const usedIds = collectAllDefinedIdHexes(curScript);
    const fresh = makeFreshFunctionIdOp(usedIds);
    const freshPushBytesLen = scriptToBytecode([fresh.idOp]).length;

    const candidates = findRankedOutlineCandidates(
      mainBody,
      minOutlineBytes,
      fresh.idBytes.length,
      freshPushBytesLen,
      rejectedChunkHexes,
    );
    if (candidates.length === 0) break;

    const existingFnTable: Record<string, string> = {};
    for (const d of defines) {
      existingFnTable[d.idHex] = d.bodyHex;
    }

    const invokeScript: Script = [fresh.idOp, Op.OP_INVOKE];
    const invokeAsm = scriptToAsm(invokeScript);

    let accepted: { cand: ChunkCandidate; verdict: ProofVerdict } | undefined;
    for (const cand of candidates) {
      const fnTableWithNew: Record<string, string> = {
        ...existingFnTable,
        [fresh.idHex]: cand.chunkHex,
      };
      // Verify `<chunk> === <freshId> OP_INVOKE` (verdict === 'exact', 0 assumptions)
      const proof = await gate.verify(cand.chunkAsm, invokeAsm, {
        requireNonRegressingCost: false,
        functions: fnTableWithNew,
      });
      if (proof.accepted) {
        accepted = { cand, verdict: proof.verdict };
        break;
      }
      rejectedChunkHexes.add(cand.chunkHex);
    }

    if (!accepted) break;

    const best = accepted.cand;
    const headerLen = defines.length * 3;

    // Record atomic chunk-outline splice in full-script coordinates BEFORE mutation
    const sortedAscOccs = [...best.occurrences]
      .sort((a, b) => a.start - b.start)
      .map((occ) => ({ start: occ.start + headerLen, end: occ.end + headerLen }));
    splices.push({
      scope: { kind: 'main' },
      start: headerLen,
      deleteCount: 0,
      insertCount: 3,
      beforeOps: [...best.chunkScript],
      afterOps: [fresh.idOp, Op.OP_INVOKE],
      outlineMeta: {
        kind: 'chunk-outline',
        functionIdHex: fresh.idHex,
        functionIdNum: fresh.idNum,
        bodyScript: [...best.chunkScript],
        defineInsertAt: headerLen,
        occurrences: sortedAscOccs,
      },
    });

    // Replace all non-overlapping occurrences right-to-left
    const updatedMain: Script = [...mainBody];
    const sortedOccs = [...best.occurrences].sort((a, b) => b.start - a.start);
    for (const occ of sortedOccs) {
      updatedMain.splice(occ.start, occ.end - occ.start, fresh.idOp, Op.OP_INVOKE);
    }

    const newDefine: ParsedDefinedFunction = {
      bodyBytes: best.chunkBytes,
      bodyHex: best.chunkHex,
      bodyScript: best.chunkScript,
      idOp: fresh.idOp,
      idBytes: fresh.idBytes,
      idHex: fresh.idHex,
    };

    curScript = rebuildWithDefines([...defines, newDefine], updatedMain);
    changed = true;
    subroutines.push({
      functionIdHex: fresh.idHex,
      bodyAsm: best.chunkAsm,
      bodyBytes: best.chunkBytes.length,
      occurrences: best.occurrences.length,
      netBytesSaved: best.netBytesSaved,
      staticOpCostOverhead: best.staticOpCostOverhead,
      kind: 'chunk-outline',
      verdict: accepted.verdict,
    });
  }

  return { script: curScript, changed, subroutines, splices };
}
