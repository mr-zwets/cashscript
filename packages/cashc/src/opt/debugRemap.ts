import { binToHex } from '@bitauth/libauth';
import {
  type Artifact,
  bytecodeToScript,
  type DebugFrame,
  type DebugInformation,
  encodeInt,
  type FullLocationData,
  generateSourceMap,
  generateSourceTags,
  type LogData,
  type LogEntry,
  Op,
  parseSourceTags,
  PositionHint,
  type ProofObligation,
  type RequireStatement,
  type Script,
  scriptToAsm,
  scriptToBytecode,
  type SingleLocationData,
  type SourceTagEntry,
  sourceMapToLocationData,
} from '@cashscript/utils';
import { splitLeadingDefines } from './outliner.js';
import type { ScriptSplice } from './types.js';

const DEFAULT_LOC: SingleLocationData = {
  location: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
  positionHint: PositionHint.START,
};

const VERIFY_OPS = new Set<number>([
  Op.OP_VERIFY,
  Op.OP_EQUALVERIFY,
  Op.OP_NUMEQUALVERIFY,
  Op.OP_CHECKSIGVERIFY,
  Op.OP_CHECKMULTISIGVERIFY,
  Op.OP_CHECKDATASIGVERIFY,
  Op.OP_CHECKLOCKTIMEVERIFY,
  Op.OP_CHECKSEQUENCEVERIFY,
]);

const CLEANUP_OPS = new Set<number>([Op.OP_NIP, Op.OP_DROP, Op.OP_2DROP, Op.OP_ELSE, Op.OP_ENDIF]);

interface RawInlineRange {
  startIp: number;
  endIp: number;
  frameName: string;
}

interface MutableDebugFrameState {
  locs: FullLocationData;
  requires: RequireStatement[];
  logs: LogEntry[];
  sourceTags: SourceTagEntry[];
  inlineRanges: RawInlineRange[];
  proofObligations: ProofObligation[];
}

function decodeSourceMapSafe(sourceMap: string): FullLocationData {
  if (sourceMap.length === 0) return [];
  return sourceMapToLocationData(sourceMap);
}

function encodeSourceMapSafe(locs: FullLocationData): string {
  if (locs.length === 0) return '';
  return generateSourceMap(locs);
}

function parseRawInlineRanges(inlineRanges?: string): RawInlineRange[] {
  if (!inlineRanges) return [];
  return inlineRanges.split(';').map((segment) => {
    const [startStr, endStr, frameName] = segment.split(':');
    return { startIp: Number(startStr), endIp: Number(endStr), frameName };
  });
}

function encodeRawInlineRanges(ranges: RawInlineRange[]): string | undefined {
  const valid = ranges.filter((r) => r.endIp >= r.startIp);
  if (valid.length === 0) return undefined;
  return valid.map((r) => `${r.startIp}:${r.endIp}:${r.frameName}`).join(';');
}

function getLowestStartLocation(locations: SingleLocationData[]): SingleLocationData {
  return locations.reduce((lowest, current) => {
    if (current.location.start.line < lowest.location.start.line) return current;
    if (current.location.start.line === lowest.location.start.line) {
      if (current.location.start.column < lowest.location.start.column) return current;
    }
    return lowest;
  }, locations[0]);
}

function getHighestEndLocation(locations: SingleLocationData[]): SingleLocationData {
  return locations.reduce((highest, current) => {
    if (current.location.end.line > highest.location.end.line) return current;
    if (current.location.end.line === highest.location.end.line) {
      if (current.location.end.column > highest.location.end.column) return current;
    }
    return highest;
  }, locations[0]);
}

function mergeLocations(patternLocs: SingleLocationData[], fallback: SingleLocationData): SingleLocationData {
  if (patternLocs.length === 0) return fallback;
  const lowestStart = getLowestStartLocation(patternLocs);
  const highestEnd = getHighestEndLocation(patternLocs);
  const positionHint = patternLocs.at(-1)?.positionHint ?? PositionHint.START;
  return {
    location: {
      start: lowestStart.location.start,
      end: highestEnd.location.end,
    },
    positionHint,
  };
}

function adjustRangeStart(pos: number, start: number, deleteCount: number, insertCount: number): number {
  const end = start + deleteCount;
  if (pos < start) return pos;
  if (pos >= end) return pos + (insertCount - deleteCount);
  return start;
}

function adjustRangeEnd(pos: number, start: number, deleteCount: number, insertCount: number): number {
  const end = start + deleteCount;
  if (pos < start) return pos;
  if (pos >= end) return pos + (insertCount - deleteCount);
  if (insertCount === 0) return start - 1;
  return Math.max(start, Math.min(pos, start + insertCount - 1));
}

function remapRequireIp(
  ip: number,
  scriptIp: number,
  deleteCount: number,
  insertCount: number,
  beforeOps: Script,
  afterOps: Script,
): number {
  const endIp = scriptIp + deleteCount;
  if (ip < scriptIp) return ip;
  if (ip >= endIp) return ip + (insertCount - deleteCount);

  const localIdx = ip - scriptIp;
  const origOp = beforeOps[localIdx];

  if (typeof origOp === 'number' && VERIFY_OPS.has(origOp)) {
    let rank = 0;
    for (let i = 0; i < localIdx; i += 1) {
      const op = beforeOps[i];
      if (typeof op === 'number' && VERIFY_OPS.has(op)) rank += 1;
    }
    const afterVerifyIdxs: number[] = [];
    for (let i = 0; i < afterOps.length; i += 1) {
      const op = afterOps[i];
      if (typeof op === 'number' && VERIFY_OPS.has(op)) afterVerifyIdxs.push(i);
    }
    if (afterVerifyIdxs.length > 0) {
      return scriptIp + afterVerifyIdxs[Math.min(rank, afterVerifyIdxs.length - 1)];
    }
    return scriptIp;
  }

  // Implicit final verify (pointing right after the last non-cleanup op before OP_NIP/OP_DROP/OP_2DROP)
  let lastNonCleanup = afterOps.length - 1;
  while (lastNonCleanup >= 0) {
    const op = afterOps[lastNonCleanup];
    if (typeof op === 'number' && CLEANUP_OPS.has(op)) {
      lastNonCleanup -= 1;
    } else {
      break;
    }
  }
  return scriptIp + lastNonCleanup + 1;
}

function hasVerifyOpInPrefix(beforeOps: Script, count: number): boolean {
  for (let i = 0; i < count && i < beforeOps.length; i += 1) {
    const op = beforeOps[i];
    if (typeof op === 'number' && VERIFY_OPS.has(op)) return true;
  }
  return false;
}

function applyWindowSplice(
  state: MutableDebugFrameState,
  start: number,
  deleteCount: number,
  insertCount: number,
  beforeOps: Script,
  afterOps: Script,
  ipOffset: number,
  fallbackLoc?: SingleLocationData,
): boolean {
  const scriptIp = start + ipOffset;
  const endIp = scriptIp + deleteCount;
  const delta = insertCount - deleteCount;

  // Reject cleanly if any log or stack-item snapshot sits strictly inside `(scriptIp, endIp)`
  // AFTER a verify op in `beforeOps` (clamping it back to `scriptIp` would fire before the verify!).
  if (deleteCount > 0) {
    for (const log of state.logs) {
      if (log.ip > scriptIp && log.ip < endIp && hasVerifyOpInPrefix(beforeOps, log.ip - scriptIp)) {
        return false;
      }
      for (const item of log.data) {
        if (
          typeof item !== 'string' &&
          item.ip > scriptIp &&
          item.ip < endIp &&
          hasVerifyOpInPrefix(beforeOps, item.ip - scriptIp)
        ) {
          return false;
        }
      }
    }
  }

  const patternLocs = state.locs.slice(start, start + deleteCount);
  const defaultLoc = fallbackLoc ?? state.locs[Math.min(start, Math.max(0, state.locs.length - 1))] ?? DEFAULT_LOC;
  const mergedLoc = mergeLocations(patternLocs, defaultLoc);
  const replacementLocs = new Array<SingleLocationData>(insertCount).fill(mergedLoc);
  state.locs.splice(start, deleteCount, ...replacementLocs);

  state.requires = state.requires.map((req) => ({
    ...req,
    ip: remapRequireIp(req.ip, scriptIp, deleteCount, insertCount, beforeOps, afterOps),
  }));

  state.logs = state.logs.map((log) => ({
    ip: log.ip < scriptIp ? log.ip : log.ip >= endIp ? log.ip + delta : scriptIp,
    line: log.line,
    data: log.data.map((item): LogData => {
      if (typeof item === 'string') return item;
      if (deleteCount === 0 ? item.ip < scriptIp : item.ip <= scriptIp) return item;
      if (item.ip >= endIp) return { ...item, ip: item.ip + delta };

      const prefixAsm = scriptToAsm(beforeOps.slice(0, item.ip - scriptIp));
      const newTransformations = item.transformations
        ? prefixAsm.length > 0
          ? `${prefixAsm} ${item.transformations}`
          : item.transformations
        : prefixAsm;
      return {
        ...item,
        ip: scriptIp,
        ...(newTransformations.length > 0 ? { transformations: newTransformations } : {}),
      };
    }),
  }));

  state.sourceTags = state.sourceTags
    .map((tag) => ({
      ...tag,
      startIndex: adjustRangeStart(tag.startIndex, start, deleteCount, insertCount),
      endIndex: adjustRangeEnd(tag.endIndex, start, deleteCount, insertCount),
    }))
    .filter((tag) => tag.endIndex >= tag.startIndex);

  state.inlineRanges = state.inlineRanges
    .map((range) => ({
      ...range,
      startIp: adjustRangeStart(range.startIp, scriptIp, deleteCount, insertCount),
      endIp: adjustRangeEnd(range.endIp, scriptIp, deleteCount, insertCount),
    }))
    .filter((range) => range.endIp >= range.startIp);

  if (deleteCount > 0) {
    for (const ob of state.proofObligations) {
      if (ob.ip > scriptIp && ob.ip < endIp) return false;
    }
  }

  state.proofObligations = state.proofObligations.map((ob) => ({
    ...ob,
    ip: deleteCount === 0 ? (ob.ip < scriptIp ? ob.ip : ob.ip + delta) : ob.ip <= scriptIp ? ob.ip : ob.ip + delta,
  }));

  return true;
}

function frameIdToHex(id: number): string {
  return binToHex(encodeInt(BigInt(id)));
}

/**
 * Remaps `artifact.debug` across the exact ordered sequence of bytecode splices recorded by
 * `superoptimizeScript` (covering seed rules, Engine A `stackSynth`, Engine B `peepholeSearch`,
 * and Engine C `outliner`).
 *
 * Returns `undefined` if `artifact.debug` is absent or if an outline transformation cannot be
 * represented unambiguously in `DebugInformation` (e.g. an outlined chunk containing `console.log`
 * or occurrences with conflicting `require` error messages).
 */
export function remapArtifactDebug(
  artifact: Artifact,
  splices: readonly ScriptSplice[],
  newScript: Script,
): DebugInformation | undefined {
  const origDebug = artifact.debug;
  if (!origDebug) return undefined;

  const ipOffset = artifact.constructorInputs.length;

  const mainState: MutableDebugFrameState = {
    locs: decodeSourceMapSafe(origDebug.sourceMap),
    requires: origDebug.requires.map((r) => ({ ...r })),
    logs: origDebug.logs.map((l) => ({
      ...l,
      data: l.data.map((d) => (typeof d === 'string' ? d : { ...d })),
    })),
    sourceTags: parseSourceTags(origDebug.sourceTags ?? ''),
    inlineRanges: parseRawInlineRanges(origDebug.inlineRanges),
    proofObligations: (origDebug.proofObligations ?? []).map((ob) => ({ ...ob })),
  };

  // Prepare mutable copies of existing DebugFrames (defined frames indexed by idHex)
  interface MutableFrameRecord {
    frame: DebugFrame;
    idHex?: string;
    state?: MutableDebugFrameState;
    removed?: boolean;
  }

  const frameRecords: MutableFrameRecord[] = (origDebug.functions ?? []).map((frame) => {
    const cloned: DebugFrame = {
      ...frame,
      requires: frame.requires.map((r) => ({ ...r })),
      logs: frame.logs.map((l) => ({
        ...l,
        data: l.data.map((d) => (typeof d === 'string' ? d : { ...d })),
      })),
    };
    if (frame.id !== undefined) {
      return {
        frame: cloned,
        idHex: frameIdToHex(frame.id),
        state: {
          locs: decodeSourceMapSafe(frame.sourceMap),
          requires: cloned.requires as RequireStatement[],
          logs: cloned.logs as LogEntry[],
          sourceTags: parseSourceTags(frame.sourceTags ?? ''),
          inlineRanges: parseRawInlineRanges(frame.inlineRanges),
          proofObligations: (frame.proofObligations ?? []).map((ob) => ({ ...ob })),
        },
      };
    }
    return { frame: cloned };
  });

  const findDefineFrame = (idHex: string): MutableFrameRecord | undefined =>
    frameRecords.find((r) => !r.removed && r.idHex === idHex);

  // Replay every splice in exact chronological order
  for (const splice of splices) {
    if (splice.scope.kind === 'define') {
      const rec = findDefineFrame(splice.scope.idHex);
      if (rec?.state) {
        if (
          !applyWindowSplice(
            rec.state,
            splice.start,
            splice.deleteCount,
            splice.insertCount,
            splice.beforeOps,
            splice.afterOps,
            0,
          )
        ) {
          return undefined;
        }
      }
      continue;
    }

    if (splice.outlineMeta?.kind === 'dedup') {
      const removedRec = findDefineFrame(splice.outlineMeta.removedIdHex);
      const keptRec = findDefineFrame(splice.outlineMeta.keptIdHex);
      if (removedRec || keptRec) {
        const remLogs = removedRec ? (removedRec.state?.logs ?? removedRec.frame.logs) : [];
        const keptLogs = keptRec ? (keptRec.state?.logs ?? keptRec.frame.logs) : [];
        if (remLogs.length > 0 || keptLogs.length > 0) return undefined;

        const remReqs = [...(removedRec ? (removedRec.state?.requires ?? removedRec.frame.requires) : [])].sort(
          (a, b) => a.ip - b.ip,
        );
        const keptReqs = [...(keptRec ? (keptRec.state?.requires ?? keptRec.frame.requires) : [])].sort(
          (a, b) => a.ip - b.ip,
        );
        if (remReqs.length !== keptReqs.length) return undefined;
        for (let k = 0; k < remReqs.length; k += 1) {
          if (remReqs[k].ip !== keptReqs[k].ip || remReqs[k].message !== keptReqs[k].message) {
            return undefined;
          }
        }
        const remObs = removedRec ? (removedRec.state?.proofObligations ?? removedRec.frame.proofObligations ?? []) : [];
        const keptObs = keptRec ? (keptRec.state?.proofObligations ?? keptRec.frame.proofObligations ?? []) : [];
        if (remObs.length > 0 || keptObs.length > 0) return undefined;
      }

      if (
        !applyWindowSplice(
          mainState,
          splice.start,
          splice.deleteCount,
          splice.insertCount,
          splice.beforeOps,
          splice.afterOps,
          ipOffset,
        )
      ) {
        return undefined;
      }
      if (removedRec) removedRec.removed = true;
      continue;
    }

    if (splice.outlineMeta?.kind === 'chunk-outline') {
      const meta = splice.outlineMeta;
      const occs = meta.occurrences;
      if (occs.length === 0) continue;

      // Abort cleanly if any log entry or stack-item snapshot falls inside an outlined chunk
      for (const occ of occs) {
        const occStartIp = occ.start + ipOffset;
        const occEndIp = occ.end + ipOffset;
        for (const ob of mainState.proofObligations) {
          if (ob.ip > occStartIp && ob.ip < occEndIp) return undefined;
        }
        for (const log of mainState.logs) {
          if (log.ip >= occStartIp && log.ip < occEndIp) return undefined;
          for (const d of log.data) {
            if (typeof d !== 'string' && d.ip >= occStartIp && d.ip < occEndIp) return undefined;
          }
        }
        // Abort cleanly on ANY overlap between an inline range and an outlined chunk
        // (including inline ranges that strictly enclose `[occStartIp, occEndIp)`)
        for (const ir of mainState.inlineRanges) {
          if (ir.startIp < occEndIp && ir.endIp >= occStartIp) return undefined;
        }
      }

      // Check requires inside each occurrence: all occurrences must share identical relative offsets & messages
      const perOccReqs: RequireStatement[][] = occs.map((occ) => {
        const occStartIp = occ.start + ipOffset;
        const occEndIp = occ.end + ipOffset;
        return mainState.requires.filter((r) => r.ip >= occStartIp && r.ip < occEndIp).sort((a, b) => a.ip - b.ip);
      });

      const refOcc = occs[0];
      const refReqs = perOccReqs[0];
      for (let i = 1; i < occs.length; i += 1) {
        const curReqs = perOccReqs[i];
        if (curReqs.length !== refReqs.length) return undefined;
        for (let k = 0; k < refReqs.length; k += 1) {
          const refRel = refReqs[k].ip - (refOcc.start + ipOffset);
          const curRel = curReqs[k].ip - (occs[i].start + ipOffset);
          if (refRel !== curRel || refReqs[k].message !== curReqs[k].message) {
            return undefined;
          }
        }
      }

      // Build new DebugFrame for the outlined chunk from the first occurrence
      const chunkLocs = mainState.locs.slice(refOcc.start, refOcc.end);
      const frameRequires: RequireStatement[] = refReqs.map((r) => ({
        ip: r.ip - (refOcc.start + ipOffset),
        line: r.line,
        ...(r.message !== undefined ? { message: r.message } : {}),
      }));
      const newFrame: DebugFrame = {
        id: meta.functionIdNum,
        name: `__superopt_outline_${meta.functionIdHex || '00'}`,
        inputs: [],
        bytecode: binToHex(scriptToBytecode(meta.bodyScript)),
        sourceMap: encodeSourceMapSafe(chunkLocs),
        logs: [],
        requires: frameRequires,
      };

      // Remove moved requires from outer mainState before splicing occurrences
      const movedSet = new Set<RequireStatement>(perOccReqs.flat());
      if (movedSet.size > 0) {
        mainState.requires = mainState.requires.filter((r) => !movedSet.has(r));
      }

      // Replace occurrences right-to-left (`[occ.start, occ.end)` -> `[freshId, OP_INVOKE]`)
      const occsDesc = [...occs].sort((a, b) => b.start - a.start);
      for (const occ of occsDesc) {
        if (!applyWindowSplice(mainState, occ.start, occ.end - occ.start, 2, meta.bodyScript, splice.afterOps, ipOffset)) {
          return undefined;
        }
      }

      // Insert `<bodyPush> <idPush> OP_DEFINE` at `defineInsertAt`
      if (
        !applyWindowSplice(
          mainState,
          meta.defineInsertAt,
          0,
          3,
          [],
          [Op.OP_0, Op.OP_0, Op.OP_DEFINE],
          ipOffset,
          chunkLocs[0] ?? DEFAULT_LOC,
        )
      ) {
        return undefined;
      }

      // Insert new defined frame right after existing defined frames (before inlined frames)
      const firstInlinedIdx = frameRecords.findIndex((r) => !r.removed && r.frame.id === undefined);
      const record: MutableFrameRecord = { frame: newFrame, idHex: meta.functionIdHex };
      if (firstInlinedIdx === -1) {
        frameRecords.push(record);
      } else {
        frameRecords.splice(firstInlinedIdx, 0, record);
      }
      continue;
    }

    // Standard Engine A / Engine B / seed splice on main script
    if (
      !applyWindowSplice(
        mainState,
        splice.start,
        splice.deleteCount,
        splice.insertCount,
        splice.beforeOps,
        splice.afterOps,
        ipOffset,
      )
    ) {
      return undefined;
    }
  }

  // Finalize updated DebugFrames (update bytecode from leading OP_DEFINEs in newScript)
  const { defines: finalDefines } = splitLeadingDefines(newScript);
  const defineHexById = new Map<string, string>(finalDefines.map((d) => [d.idHex, d.bodyHex]));

  const updatedFrames: DebugFrame[] = [];
  for (const rec of frameRecords) {
    if (rec.removed) continue;
    if (rec.state && rec.idHex !== undefined) {
      const updatedBodyHex = defineHexById.get(rec.idHex);
      if (updatedBodyHex === undefined) {
        // Defined function disappeared unexpectedly — bail out safely
        return undefined;
      }
      const expectedBodyLen = bytecodeToScript(finalDefines.find((d) => d.idHex === rec.idHex)!.bodyBytes).length;
      if (rec.state.locs.length !== expectedBodyLen) {
        return undefined;
      }
      const nextSourceTags = generateSourceTags(rec.state.sourceTags) || undefined;
      const nextInlineRanges = encodeRawInlineRanges(rec.state.inlineRanges);
      updatedFrames.push({
        ...rec.frame,
        bytecode: updatedBodyHex,
        sourceMap: encodeSourceMapSafe(rec.state.locs),
        sourceTags: nextSourceTags,
        logs: rec.state.logs,
        requires: rec.state.requires,
        inlineRanges: nextInlineRanges,
        ...(rec.state.proofObligations.length > 0 ? { proofObligations: rec.state.proofObligations } : {}),
      });
    } else {
      updatedFrames.push(rec.frame);
    }
  }

  // Final 1:1 integrity guard: sourceMap entry count must equal final script element count
  if (mainState.locs.length !== newScript.length) {
    return undefined;
  }

  const nextSourceTags = generateSourceTags(mainState.sourceTags) || undefined;
  const nextInlineRanges = encodeRawInlineRanges(mainState.inlineRanges);

  const remapped: DebugInformation = {
    ...origDebug,
    bytecode: binToHex(scriptToBytecode(newScript)),
    sourceMap: encodeSourceMapSafe(mainState.locs),
    logs: mainState.logs,
    requires: mainState.requires,
    ...(nextSourceTags !== undefined ? { sourceTags: nextSourceTags } : { sourceTags: undefined }),
    ...(updatedFrames.length > 0 ? { functions: updatedFrames } : { functions: origDebug.functions }),
    ...(nextInlineRanges !== undefined ? { inlineRanges: nextInlineRanges } : { inlineRanges: undefined }),
    ...(mainState.proofObligations.length > 0
      ? { proofObligations: mainState.proofObligations }
      : { proofObligations: undefined }),
  };

  if (remapped.sourceTags === undefined) delete remapped.sourceTags;
  if (remapped.inlineRanges === undefined) delete remapped.inlineRanges;
  if (remapped.functions === undefined) delete remapped.functions;
  if (remapped.proofObligations === undefined) delete remapped.proofObligations;

  return remapped;
}
