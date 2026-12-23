import {
  encodeDataPush,
  hexToBin,
  isHex,
  disassembleBytecodeBch,
  flattenBinArray,
  encodeAuthenticationInstructions,
  decodeAuthenticationInstructions,
  OpcodesBch,
  AuthenticationInstruction,
} from '@bitauth/libauth';
import { optimisationReplacements } from './optimisations.js';
import { range } from './data.js';
import { FullLocationData, PositionHint, SingleLocationData, SourceTagEntry, SourceTagKind } from './types.js';
import { InlineRange, LogEntry, ProofObligation, RequireStatement } from './artifact.js';

export const Op = OpcodesBch;
export type Op = number;
export type OpOrData = Op | Uint8Array;
export type Script = OpOrData[];

export function scriptToAsm(script: Script): string {
  return bytecodeToAsm(scriptToBytecode(script));
}

export function scriptToBitAuthAsm(script: Script): string {
  return bytecodeToBitAuthAsm(scriptToBytecode(script));
}

export function asmToScript(asm: string): Script {
  return bytecodeToScript(asmToBytecode(asm));
}

// asmToBytecode also works for BitAuth ASM
export function bitAuthAsmToScript(asm: string): Script {
  return asmToScript(asm);
}

export function scriptToBytecode(script: Script): Uint8Array {
  // Convert the script elements to AuthenticationInstructions
  const instructions = script.map((opOrData) => {
    if (typeof opOrData === 'number') {
      return { opcode: opOrData };
    }

    return decodeAuthenticationInstructions(encodeDataPush(opOrData))[0];
  });

  // Convert the AuthenticationInstructions to bytecode
  return encodeAuthenticationInstructions(instructions);
}

export function bytecodeToScript(bytecode: Uint8Array): Script {
  // Convert the bytecode to AuthenticationInstructions
  const instructions = decodeAuthenticationInstructions(bytecode);

  // Convert the AuthenticationInstructions to script elements
  const script = instructions.map((instruction) => ('data' in instruction ? instruction.data : instruction.opcode));

  return script;
}

export function asmToBytecode(asm: string): Uint8Array {
  // Remove any duplicate whitespace
  asm = asm.replace(/\s+/g, ' ').trim();

  if (asm === '') return new Uint8Array();

  // Convert the ASM tokens to AuthenticationInstructions
  const instructions = asm.split(' ').map((token) => {
    if (token.startsWith('OP_')) {
      const opcode = Op[token as keyof typeof Op];
      if (typeof opcode !== 'number') {
        throw new Error(`Unknown opcode '${token}' in ASM`);
      }

      return { opcode } as AuthenticationInstruction;
    }

    const data = token.replace(/<|>/g, '').replace(/^0x/, '');
    if (!isHex(data)) {
      throw new Error(`Invalid data '${token}' in ASM, expected a hex string with an even number of digits`);
    }

    return decodeAuthenticationInstructions(encodeDataPush(hexToBin(data)))[0];
  });

  // Convert the AuthenticationInstructions to bytecode
  return encodeAuthenticationInstructions(instructions);
}

export function bytecodeToAsm(bytecode: Uint8Array): string {
  // Convert the bytecode to libauth's ASM format
  let asm = disassembleBytecodeBch(bytecode);

  // COnvert libauth's ASM format to BITBOX's
  asm = asm.replace(/OP_PUSHBYTES_[^\s]+/g, '');
  asm = asm.replace(/OP_PUSHDATA[^\s]+ [^\s]+/g, '');
  asm = asm.replace(/(^|\s)0x/g, ' ');

  // Remove any duplicate whitespace
  asm = asm.replace(/\s+/g, ' ').trim();

  return asm;
}

// TODO: If we decide to change the ASM / artifact format, we can remove this function and merge it with bytecodeToAsm
export function bytecodeToBitAuthAsm(bytecode: Uint8Array): string {
  // Convert the bytecode to libauth's ASM format
  let asm = disassembleBytecodeBch(bytecode);

  // COnvert libauth's ASM format to BitAuth Script ASM
  asm = asm.replace(/OP_PUSHBYTES_[^\s]+/g, '');
  asm = asm.replace(/OP_PUSHDATA[^\s]+ [^\s]+/g, '');
  asm = asm.replace(/(^|\s)(0x\w*)/g, ' \<$2\>');

  // Remove any duplicate whitespace
  asm = asm.replace(/\s+/g, ' ').trim();

  return asm;
}

export function countOpcodes(script: Script): number {
  return script.filter((opOrData) => typeof opOrData === 'number').filter((op) => (op as number) > Op.OP_16).length;
}

export function calculateBytesize(script: Script): number {
  return scriptToBytecode(script).byteLength;
}

// For encoding OP_RETURN data (doesn't require BIP62.3 / MINIMALDATA)
export function encodeNullDataScript(chunks: OpOrData[]): Uint8Array {
  return flattenBinArray(
    chunks.map((chunk) => {
      if (typeof chunk === 'number') {
        return new Uint8Array([chunk]);
      }

      const pushdataOpcode = encodeNullDataPushOpcode(chunk.byteLength);
      return new Uint8Array([...pushdataOpcode, ...chunk]);
    }),
  );
}

export function encodeNullDataPushOpcode(byteLength: number): Uint8Array {
  if (byteLength === 0) return Uint8Array.from([0x4c, 0x00]);
  if (byteLength < 76) return Uint8Array.from([byteLength]);
  if (byteLength < 256) return Uint8Array.from([0x4c, byteLength]);
  throw Error('Pushdata too large');
}

export function generateContractBytecodeScript(baseScript: Script, encodedConstructorArgs: Script): Script {
  return [...encodedConstructorArgs.slice().reverse(), ...baseScript];
}

export interface OptimiseBytecodeResult {
  script: Script;
  locationData: FullLocationData;
  logs: LogEntry[];
  requires: RequireStatement[];
  sourceTags: SourceTagEntry[];
  inlineRanges: InlineRange[];
  proofObligations: ProofObligation[];
}

export function optimiseBytecode(
  script: Script,
  locationData: FullLocationData,
  logs: LogEntry[],
  requires: RequireStatement[],
  sourceTags: SourceTagEntry[],
  inlineRanges: InlineRange[],
  constructorParamLength: number,
  runs: number = 1000,
  proofObligations: ProofObligation[] = [],
): OptimiseBytecodeResult {
  for (let i = 0; i < runs; i += 1) {
    const fixedResult = replaceOps(
      script,
      locationData,
      logs,
      requires,
      sourceTags,
      inlineRanges,
      proofObligations,
      constructorParamLength,
      optimisationReplacements,
    );

    ({ script, locationData, logs, requires, sourceTags, inlineRanges, proofObligations } = fixedResult);

    const paramResult = applyParametricOptimisations(
      script,
      locationData,
      logs,
      requires,
      sourceTags,
      inlineRanges,
      proofObligations,
      constructorParamLength,
    );

    ({ script, locationData, logs, requires, sourceTags, inlineRanges, proofObligations } = paramResult);

    // Only run branch/structural passes once local fixed + parametric rules have converged
    if (!fixedResult.changed && !paramResult.changed) {
      const branchResult = applyBranchTailMerging(
        script,
        locationData,
        logs,
        requires,
        sourceTags,
        inlineRanges,
        proofObligations,
        constructorParamLength,
      );

      if (branchResult.changed) {
        ({ script, locationData, logs, requires, sourceTags, inlineRanges, proofObligations } = branchResult);
        continue;
      }

      const loopResult = applyWhileLoopAltstackElimination(
        script,
        locationData,
        logs,
        requires,
        sourceTags,
        inlineRanges,
        proofObligations,
        constructorParamLength,
      );

      if (loopResult.changed) {
        ({ script, locationData, logs, requires, sourceTags, inlineRanges, proofObligations } = loopResult);
        continue;
      }

      const condDefaultResult = applyConditionalDefaultFold(
        script,
        locationData,
        logs,
        requires,
        sourceTags,
        inlineRanges,
        proofObligations,
        constructorParamLength,
      );

      if (!condDefaultResult.changed) break;

      ({ script, locationData, logs, requires, sourceTags, inlineRanges, proofObligations } = condDefaultResult);
    }
  }

  return {
    script,
    locationData,
    logs,
    requires,
    sourceTags: reconcileScopeCleanupTags(script, sourceTags),
    inlineRanges,
    proofObligations,
  };
}

const SCOPE_CLEANUP_OPCODES = [Op.OP_DROP, Op.OP_NIP, Op.OP_2DROP];

// Make sure that scope cleanup tags are only displayed if they did not merge with other tags or drift
// due to compiler optimisations.
function reconcileScopeCleanupTags(script: Script, sourceTags: SourceTagEntry[]): SourceTagEntry[] {
  const otherTags = sourceTags.filter((tag) => tag.kind !== SourceTagKind.SCOPE_CLEANUP);

  const cleanupTags = sourceTags.filter((tag) => {
    if (tag.kind !== SourceTagKind.SCOPE_CLEANUP) return false;

    const isOnlyCleanupOpcodes = range(tag.startIndex, tag.endIndex).every((index) =>
      SCOPE_CLEANUP_OPCODES.includes(script[index] as Op),
    );
    if (!isOnlyCleanupOpcodes) return false;

    const overlapsOtherTag = otherTags.some((other) => tagsOverlap(tag, other));
    return !overlapsOtherTag;
  });

  const mergedCleanupTags = mergeOverlappingTags(cleanupTags);
  const allTags = [...otherTags, ...mergedCleanupTags];
  return allTags.sort((a, b) => a.startIndex - b.startIndex);
}

function mergeOverlappingTags(tags: SourceTagEntry[]): SourceTagEntry[] {
  const sortedTags = [...tags].sort((a, b) => a.startIndex - b.startIndex);

  return sortedTags.reduce<SourceTagEntry[]>((mergedTags, tag) => {
    const previousTag = mergedTags.at(-1);
    if (!previousTag || !tagsOverlap(previousTag, tag)) return [...mergedTags, tag];

    const mergedTag = { ...previousTag, endIndex: Math.max(previousTag.endIndex, tag.endIndex) };
    return [...mergedTags.slice(0, -1), mergedTag];
  }, []);
}

function tagsOverlap(a: SourceTagEntry, b: SourceTagEntry): boolean {
  return a.startIndex <= b.endIndex && b.startIndex <= a.endIndex;
}

interface ReplaceOpsResult extends OptimiseBytecodeResult {
  changed: boolean;
}

interface OptimisationMetadataState {
  locationData: FullLocationData;
  logs: LogEntry[];
  requires: RequireStatement[];
  sourceTags: SourceTagEntry[];
  inlineRanges: InlineRange[];
  proofObligations: ProofObligation[];
}

function adjustMetadataForRewrite(
  state: OptimisationMetadataState,
  scriptIndex: number,
  patternTokens: readonly string[],
  replacementLength: number,
  constructorParamLength: number,
): void {
  const patternLength = patternTokens.length;
  const lengthDiff = patternLength - replacementLength;

  // We get the locationData entries for every opcode in the pattern
  const patternLocations = state.locationData.slice(scriptIndex, scriptIndex + patternLength);

  // We get the lowest start location and highest end location of the pattern
  const lowestStart = getLowestStartLocation(patternLocations);
  const highestEnd = getHighestEndLocation(patternLocations);

  // Initially we set the position hint to END if any of the pattern locations have a position hint of END
  // It turned out that this was not the correct approach in the case of OP_NOT OP_IF => OP_NOTIF,
  // because OP_IF and OP_NOTIF are START opcodes, and OP_NOT is an END opcode.
  // After reviewing the entire list of optimisations, we set the position hint to the last location's position hint
  // which we believe to be the correct approach, but it is hard to reason about.
  // We've also consulted with AI (o3-max) to help us reason about this, and it seems to be the correct approach.
  const positionHint = patternLocations.at(-1)?.positionHint ?? PositionHint.START;

  // We merge the lowest start and highest end locations into a single location data entry
  const mergedLocation = {
    location: {
      start: lowestStart.location.start,
      end: highestEnd.location.end,
    },
    positionHint,
  };

  // We replace the pattern locations with the merged location
  // (note that every opcode in the replacement has the same location)
  const replacementLocations = new Array<SingleLocationData>(replacementLength).fill(mergedLocation);
  state.locationData.splice(scriptIndex, patternLength, ...replacementLocations);

  // The IP of an opcode in the script is its index within the script + the constructor parameters, because
  // the constructor parameters still have to get added to the front of the script when a new Contract is created.
  const scriptIp = scriptIndex + constructorParamLength;

  // Positions after the replaced pattern shift back by the length difference; positions inside
  // the replaced pattern clamp to the pattern's start. (Positions inside a pattern are impossible
  // for the current set of optimisations, but the clamp future-proofs the code.)
  const adjustPosition = (position: number, patternStart: number): number =>
    position >= patternStart ? Math.max(patternStart, position - lengthDiff) : position;

  state.requires = state.requires.map((require) => ({
    ...require,
    ip: adjustPosition(require.ip, scriptIp),
  }));

  state.logs = state.logs.map((log) => {
    return {
      ip: adjustPosition(log.ip, scriptIp),
      line: log.line,
      data: log.data.map((data) => {
        if (typeof data === 'string') return data;

        // If the log is completely before the pattern, we don't need to change anything
        if (data.ip <= scriptIp) return data;

        // If the log is completely after the pattern, we just need to offset the ip by the length diff
        if (data.ip >= scriptIp + patternLength) {
          const newCalculatedDataIp = data.ip - lengthDiff;
          return { ...data, ip: newCalculatedDataIp };
        }

        const addedTransformationsCount = data.ip - scriptIp;
        const addedTransformations = patternTokens.slice(0, addedTransformationsCount).join(' ');
        const newTransformations = data.transformations
          ? `${addedTransformations} ${data.transformations}`
          : addedTransformations;

        return {
          ...data,
          ip: scriptIp,
          transformations: newTransformations,
        };
      }),
    };
  });

  // Source tags use raw script indices (no constructor offset), so they adjust against scriptIndex
  state.sourceTags = state.sourceTags.map((tag) => ({
    ...tag,
    startIndex: adjustPosition(tag.startIndex, scriptIndex),
    endIndex: adjustPosition(tag.endIndex, scriptIndex),
  }));

  // Inline ranges use ip coordinates (like requires), so both bounds adjust against scriptIp
  state.inlineRanges = state.inlineRanges.map((inlineRange) => ({
    ...inlineRange,
    startIp: adjustPosition(inlineRange.startIp, scriptIp),
    endIp: adjustPosition(inlineRange.endIp, scriptIp),
  }));

  // Proof obligations sit at the IP immediately after pushing the cast value (initially stackIndex = 0).
  // Patterns starting at or after `obligation.ip` leave it untouched; patterns strictly before shift by `-lengthDiff`.
  // If a pattern strictly straddles `obligation.ip` (`scriptIp < obligation.ip < scriptIp + patternLength`):
  // step `stackIndex` backwards across the pure stack-manipulation prefix `patternTokens[0 .. obligation.ip - scriptIp)`
  // to `scriptIp` (where the pre-pattern stack is identical before and after the rewrite). If any opcode in that
  // prefix is not a pure stack permutation/copy/drop (e.g. arithmetic or altstack), fail closed with `stackIndex = -1`
  // so downstream verifiers treat the obligation as UNKNOWN instead of checking the wrong stack item, while keeping
  // compiled bytecode 100% unchanged.
  state.proofObligations = state.proofObligations.map((obligation) => {
    if (obligation.ip <= scriptIp) return obligation;
    if (obligation.ip >= scriptIp + patternLength) {
      return { ...obligation, ip: obligation.ip - lengthDiff };
    }
    const prefix = patternTokens.slice(0, obligation.ip - scriptIp);
    const mappedStackIndex = invertStackIndexAcrossPrefix(prefix, obligation.stackIndex);
    return { ...obligation, ip: scriptIp, stackIndex: mappedStackIndex };
  });
}

function replaceOps(
  script: Script,
  locationData: FullLocationData,
  logs: LogEntry[],
  requires: RequireStatement[],
  sourceTags: SourceTagEntry[],
  inlineRanges: InlineRange[],
  proofObligations: ProofObligation[],
  constructorParamLength: number,
  optimisations: [string, string][],
): ReplaceOpsResult {
  const originalAsm = scriptToAsm(script);
  let asm = originalAsm;
  const state: OptimisationMetadataState = {
    locationData: [...locationData],
    logs: [...logs],
    requires: [...requires],
    sourceTags: [...sourceTags],
    inlineRanges: [...inlineRanges],
    proofObligations: [...proofObligations],
  };

  optimisations.forEach(([pattern, replacement]) => {
    const patternTokens = pattern.split(/\s+/);
    const replacementLength = replacement === '' ? 0 : replacement.split(/\s+/).length;

    // (?<!\S) and (?!\S) require the pattern to start and end at a token boundary (no partial matches)
    // without consuming the separators
    const regex = new RegExp(`(?<!\\S)${pattern}(?!\\S)`, 'g');

    // Most rules match nothing on any given script, and must leave the ASM untouched.
    const allMatches = [...asm.matchAll(regex)];
    if (allMatches.length === 0) return;

    // Make a mapping *once* that maps the character offset of every opcode/token to its script index
    const scriptIndexAtCharacterOffset = new Map<number, number>();
    asm.split(' ').reduce((characterOffset, token, scriptIndex) => {
      scriptIndexAtCharacterOffset.set(characterOffset, scriptIndex);
      return characterOffset + token.length + 1;
    }, 0);

    const controlFlowIndex = patternTokens.findIndex((token) => CONTROL_FLOW_TOKENS.has(token));
    const matches = allMatches.filter((match) => {
      if (controlFlowIndex === -1) return true;
      const scriptIndex = scriptIndexAtCharacterOffset.get(match.index)!;
      const firstBranchIndex = scriptIndex + controlFlowIndex + 1;
      const lastBranchIndex = scriptIndex + patternTokens.length - 1;
      return !hasLogInRange(firstBranchIndex, lastBranchIndex, constructorParamLength, state.logs);
    });
    if (matches.length === 0) return;

    // Process the matches right to left: replacing a pattern only shifts the metadata positions
    // that come after it, so the indices of the remaining (earlier) matches stay valid as-is.
    for (const match of [...matches].reverse()) {
      const scriptIndex = scriptIndexAtCharacterOffset.get(match.index)!;
      adjustMetadataForRewrite(state, scriptIndex, patternTokens, replacementLength, constructorParamLength);
    }

    const replacedOffsets = new Set(matches.map((match) => match.index));
    asm = asm
      .replace(regex, (match: string, offset: number) => (replacedOffsets.has(offset) ? replacement : match))
      .replace(/\s+/g, ' ')
      .trim();
  });

  return {
    script: asmToScript(asm),
    changed: asm !== originalAsm,
    ...state,
  };
}

// Logs inside a branch are only printed if that branch is executed, so a rewrite that removes the branch
// (or moves code out of it) must not be applied when there is a log in the branch
const CONTROL_FLOW_TOKENS = new Set(['OP_IF', 'OP_NOTIF', 'OP_ELSE', 'OP_ENDIF', 'OP_BEGIN', 'OP_UNTIL']);

function hasLogInRange(
  startIndex: number,
  endIndex: number,
  constructorParamLength: number,
  logs: readonly LogEntry[],
): boolean {
  const isInRange = (ip: number): boolean =>
    ip >= startIndex + constructorParamLength && ip <= endIndex + constructorParamLength;

  return logs.some((log) => isInRange(log.ip) || log.data.some((data) => typeof data !== 'string' && isInRange(data.ip)));
}

interface ParametricMatch {
  scriptIndex: number;
  patternTokens: string[];
  replacementTokens: string[];
}

const NET_POP_1_OPCODES = new Set([
  'OP_DROP',
  'OP_NIP',
  'OP_VERIFY',
  'OP_2DROP',
  'OP_EQUALVERIFY',
  'OP_NUMEQUALVERIFY',
  'OP_CHECKSIGVERIFY',
  'OP_ADD',
  'OP_SUB',
  'OP_MUL',
  'OP_DIV',
  'OP_MOD',
  'OP_CAT',
  'OP_EQUAL',
  'OP_NUMEQUAL',
  'OP_NUMNOTEQUAL',
  'OP_LESSTHAN',
  'OP_GREATERTHAN',
  'OP_LESSTHANOREQUAL',
  'OP_GREATERTHANOREQUAL',
  'OP_AND',
  'OP_OR',
  'OP_XOR',
  'OP_BOOLAND',
  'OP_BOOLOR',
  'OP_MIN',
  'OP_MAX',
]);

function isPureDataPushToken(token: string): boolean {
  return token === 'OP_1NEGATE' || parseSmallPushInt(token) !== undefined || (!token.startsWith('OP_') && isHex(token));
}

const COMM_OR_FLIP_BINARY_OP = new Map<string, string>([
  ['OP_ADD', 'OP_ADD'],
  ['OP_MUL', 'OP_MUL'],
  ['OP_EQUAL', 'OP_EQUAL'],
  ['OP_EQUALVERIFY', 'OP_EQUALVERIFY'],
  ['OP_NUMEQUAL', 'OP_NUMEQUAL'],
  ['OP_NUMEQUALVERIFY', 'OP_NUMEQUALVERIFY'],
  ['OP_NUMNOTEQUAL', 'OP_NUMNOTEQUAL'],
  ['OP_AND', 'OP_AND'],
  ['OP_OR', 'OP_OR'],
  ['OP_XOR', 'OP_XOR'],
  ['OP_BOOLAND', 'OP_BOOLAND'],
  ['OP_BOOLOR', 'OP_BOOLOR'],
  ['OP_MIN', 'OP_MIN'],
  ['OP_MAX', 'OP_MAX'],
  ['OP_LESSTHAN', 'OP_GREATERTHAN'],
  ['OP_GREATERTHAN', 'OP_LESSTHAN'],
  ['OP_LESSTHANOREQUAL', 'OP_GREATERTHANOREQUAL'],
  ['OP_GREATERTHANOREQUAL', 'OP_LESSTHANOREQUAL'],
]);

function matchParametricRule(tokens: readonly string[], index: number): ParametricMatch | undefined {
  // 1. OP_N OP_ROLL OP_DROP OP_M OP_ROLL OP_DROP => OP_N OP_ROLL OP_(M+1) OP_ROLL OP_2DROP
  //    Valid for 3 <= N <= 16, 3 <= M <= 15 (exact peak depth +1, saves 1 byte & 99 opCost).
  if (
    index + 5 < tokens.length &&
    tokens[index + 1] === 'OP_ROLL' &&
    tokens[index + 2] === 'OP_DROP' &&
    tokens[index + 4] === 'OP_ROLL' &&
    tokens[index + 5] === 'OP_DROP'
  ) {
    const n = parseSmallPushInt(tokens[index]);
    const m = parseSmallPushInt(tokens[index + 3]);
    if (n !== undefined && m !== undefined && n >= 3 && n <= 16 && m >= 3 && m <= 15) {
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 6),
        replacementTokens: [`OP_${n}`, 'OP_ROLL', `OP_${m + 1}`, 'OP_ROLL', 'OP_2DROP'],
      };
    }
  }

  // 2. OP_N OP_PICK OP_OVER OP_SWAP => OP_DUP OP_(N+1) OP_PICK
  //    Valid for 2 <= N <= 15 (exact peak depth +2, saves 1 byte & 100 opCost).
  if (
    index + 3 < tokens.length &&
    tokens[index + 1] === 'OP_PICK' &&
    tokens[index + 2] === 'OP_OVER' &&
    tokens[index + 3] === 'OP_SWAP'
  ) {
    const n = parseSmallPushInt(tokens[index]);
    if (n !== undefined && n >= 2 && n <= 15) {
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 4),
        replacementTokens: ['OP_DUP', `OP_${n + 1}`, 'OP_PICK'],
      };
    }
  }

  // 3. OP_DUP OP_N OP_PICK (OP_ROT | OP_SWAP) => OP_(N-1) OP_PICK OP_OVER
  //    Valid for 3 <= N <= 16 (exact peak depth +2, saves 1 byte & 100 opCost).
  if (
    index + 3 < tokens.length &&
    tokens[index] === 'OP_DUP' &&
    tokens[index + 2] === 'OP_PICK' &&
    (tokens[index + 3] === 'OP_ROT' || tokens[index + 3] === 'OP_SWAP')
  ) {
    const n = parseSmallPushInt(tokens[index + 1]);
    if (n !== undefined && n >= 3 && n <= 16) {
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 4),
        replacementTokens: [`OP_${n - 1}`, 'OP_PICK', 'OP_OVER'],
      };
    }
  }

  // 4. OP_N OP_ROLL OP_M OP_ROLL OP_SWAP =>
  //      M > N:  OP_M OP_ROLL OP_(N+1) OP_ROLL       (saves 1 byte & 99 opCost)
  //      M <= N: OP_(M-1) OP_ROLL OP_N OP_ROLL       (with M=3 => OP_ROT; saves 1-2 bytes & 101-204 opCost)
  //    Valid for 3 <= N <= 16, 3 <= M <= 16 (exact peak depth +1).
  if (
    index + 4 < tokens.length &&
    tokens[index + 1] === 'OP_ROLL' &&
    tokens[index + 3] === 'OP_ROLL' &&
    tokens[index + 4] === 'OP_SWAP'
  ) {
    const n = parseSmallPushInt(tokens[index]);
    const m = parseSmallPushInt(tokens[index + 2]);
    if (n !== undefined && m !== undefined && n >= 3 && n <= 16 && m >= 3 && m <= 16) {
      if (m > n) {
        return {
          scriptIndex: index,
          patternTokens: tokens.slice(index, index + 5),
          replacementTokens: [`OP_${m}`, 'OP_ROLL', `OP_${n + 1}`, 'OP_ROLL'],
        };
      }
      if (m === 3) {
        return {
          scriptIndex: index,
          patternTokens: tokens.slice(index, index + 5),
          replacementTokens: ['OP_ROT', `OP_${n}`, 'OP_ROLL'],
        };
      }
      if (!(n === 5 && m === 5)) {
        return {
          scriptIndex: index,
          patternTokens: tokens.slice(index, index + 5),
          replacementTokens: [`OP_${m - 1}`, 'OP_ROLL', `OP_${n}`, 'OP_ROLL'],
        };
      }
    }
  }

  // 5. OP_N OP_PICK OP_M OP_PICK OP_SWAP => OP_(M-1) OP_PICK OP_(N+1) OP_PICK
  //    (with M=2 => OP_OVER; valid for 2 <= N <= 15, 2 <= M <= 16; exact peak depth +2, saves 1-2 bytes & 100-201 opCost).
  if (
    index + 4 < tokens.length &&
    tokens[index + 1] === 'OP_PICK' &&
    tokens[index + 3] === 'OP_PICK' &&
    tokens[index + 4] === 'OP_SWAP'
  ) {
    const n = parseSmallPushInt(tokens[index]);
    const m = parseSmallPushInt(tokens[index + 2]);
    if (n !== undefined && m !== undefined && n >= 2 && n <= 15 && m >= 2 && m <= 16) {
      const firstOp = m === 2 ? ['OP_OVER'] : [`OP_${m - 1}`, 'OP_PICK'];
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 5),
        replacementTokens: [...firstOp, `OP_${n + 1}`, 'OP_PICK'],
      };
    }
  }

  // 6. OP_N OP_ROLL OP_ROT OP_SWAP => OP_SWAP OP_N OP_ROLL (3 <= N <= 16, exact peak +1, saves 1 byte & 100 opCost)
  //    OP_N OP_PICK OP_ROT OP_SWAP => OP_SWAP OP_N OP_PICK (2 <= N <= 16, exact peak +1, saves 1 byte & 100 opCost)
  if (
    index + 3 < tokens.length &&
    (tokens[index + 1] === 'OP_ROLL' || tokens[index + 1] === 'OP_PICK') &&
    tokens[index + 2] === 'OP_ROT' &&
    tokens[index + 3] === 'OP_SWAP'
  ) {
    const n = parseSmallPushInt(tokens[index]);
    const minN = tokens[index + 1] === 'OP_ROLL' ? 3 : 2;
    if (n !== undefined && n >= minN && n <= 16) {
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 4),
        replacementTokens: ['OP_SWAP', `OP_${n}`, tokens[index + 1]],
      };
    }
  }

  // 7. OP_N OP_ROLL OP_3 OP_ROLL => OP_ROT OP_N OP_ROLL OP_SWAP
  //    Valid for 4 <= N <= 16 (exact peak depth +1, same bytes, -4 opCost, exposes OP_SWAP to downstream ops/drops).
  if (
    index + 3 < tokens.length &&
    tokens[index + 1] === 'OP_ROLL' &&
    tokens[index + 2] === 'OP_3' &&
    tokens[index + 3] === 'OP_ROLL'
  ) {
    const n = parseSmallPushInt(tokens[index]);
    if (n !== undefined && n >= 4 && n <= 16) {
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 4),
        replacementTokens: ['OP_ROT', `OP_${n}`, 'OP_ROLL', 'OP_SWAP'],
      };
    }
  }

  // 8. OP_N OP_PICK OP_2 OP_PICK <COMM_OR_FLIP> => OP_OVER OP_(N+1) OP_PICK <FLIPPED>
  //    Valid for 2 <= N <= 15 (exact peak depth +2, saves 1 byte & 100 opCost).
  if (
    index + 4 < tokens.length &&
    tokens[index + 1] === 'OP_PICK' &&
    tokens[index + 2] === 'OP_2' &&
    tokens[index + 3] === 'OP_PICK'
  ) {
    const n = parseSmallPushInt(tokens[index]);
    const flipped = COMM_OR_FLIP_BINARY_OP.get(tokens[index + 4]);
    if (n !== undefined && n >= 2 && n <= 15 && flipped) {
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 5),
        replacementTokens: ['OP_OVER', `OP_${n + 1}`, 'OP_PICK', flipped],
      };
    }
  }

  // 9. OP_A OP_SPLIT OP_NIP OP_B OP_SPLIT OP_NIP => OP_(A+B) OP_SPLIT OP_NIP
  //    Valid for 1 <= A, B <= 15 and A + B <= 16 (exact peak depth +1, saves 3 bytes & 200+ opCost).
  if (
    index + 5 < tokens.length &&
    tokens[index + 1] === 'OP_SPLIT' &&
    tokens[index + 2] === 'OP_NIP' &&
    tokens[index + 4] === 'OP_SPLIT' &&
    tokens[index + 5] === 'OP_NIP'
  ) {
    const a = parseSmallPushInt(tokens[index]);
    const b = parseSmallPushInt(tokens[index + 3]);
    if (a !== undefined && b !== undefined && a >= 1 && b >= 1 && a + b <= 16) {
      return {
        scriptIndex: index,
        patternTokens: tokens.slice(index, index + 6),
        replacementTokens: [`OP_${a + b}`, 'OP_SPLIT', 'OP_NIP'],
      };
    }
  }

  // 10. <NET_POP_1> <PURE_PUSH> OP_DROP => <NET_POP_1>
  //     Valid because <NET_POP_1> reduces depth by >= 1, so <PURE_PUSH> never exceeds entry depth (exact peak, saves 2+ bytes & 200+ opCost).
  if (
    index + 2 < tokens.length &&
    NET_POP_1_OPCODES.has(tokens[index]) &&
    isPureDataPushToken(tokens[index + 1]) &&
    tokens[index + 2] === 'OP_DROP'
  ) {
    return {
      scriptIndex: index,
      patternTokens: tokens.slice(index, index + 3),
      replacementTokens: [tokens[index]],
    };
  }

  return undefined;
}

function applyParametricOptimisations(
  script: Script,
  locationData: FullLocationData,
  logs: LogEntry[],
  requires: RequireStatement[],
  sourceTags: SourceTagEntry[],
  inlineRanges: InlineRange[],
  proofObligations: ProofObligation[],
  constructorParamLength: number,
): ReplaceOpsResult {
  const originalAsm = scriptToAsm(script);
  const tokens = originalAsm === '' ? [] : originalAsm.split(' ');
  const matches: ParametricMatch[] = [];

  for (let i = 0; i < tokens.length;) {
    const match = matchParametricRule(tokens, i);
    if (match) {
      matches.push(match);
      i += match.patternTokens.length;
    } else {
      i += 1;
    }
  }

  if (matches.length === 0) {
    return {
      script,
      changed: false,
      locationData,
      logs,
      requires,
      sourceTags,
      inlineRanges,
      proofObligations,
    };
  }

  const state: OptimisationMetadataState = {
    locationData: [...locationData],
    logs: [...logs],
    requires: [...requires],
    sourceTags: [...sourceTags],
    inlineRanges: [...inlineRanges],
    proofObligations: [...proofObligations],
  };

  for (const match of matches.reverse()) {
    adjustMetadataForRewrite(
      state,
      match.scriptIndex,
      match.patternTokens,
      match.replacementTokens.length,
      constructorParamLength,
    );
    tokens.splice(match.scriptIndex, match.patternTokens.length, ...match.replacementTokens);
  }

  return {
    script: asmToScript(tokens.join(' ')),
    changed: true,
    ...state,
  };
}

const NON_SINKABLE_BRANCH_OPCODES = new Set([
  'OP_IF',
  'OP_NOTIF',
  'OP_ELSE',
  'OP_ENDIF',
  'OP_BEGIN',
  'OP_UNTIL',
  'OP_VERIF',
  'OP_VERNOTIF',
  'OP_ACTIVEBYTECODE',
  'OP_CODESEPARATOR',
  'OP_DEFINE',
]);

interface BranchFrame {
  ifIdx: number;
  elseIndices: number[];
  op: 'OP_IF' | 'OP_NOTIF';
}

function isTokenPairSinkable(
  a: number,
  c: number,
  elseIdx: number,
  endifIdx: number,
  constructorParamLength: number,
  logs: readonly LogEntry[],
  requires: readonly RequireStatement[],
  sourceTags: readonly SourceTagEntry[],
  inlineRanges: readonly InlineRange[],
  proofObligations: readonly ProofObligation[],
): boolean {
  const aIp = a + constructorParamLength;
  const cIp = c + constructorParamLength;
  const elseIp = elseIdx + constructorParamLength;
  const endifIp = endifIdx + constructorParamLength;

  if (requires.some((r) => (r.ip >= aIp && r.ip <= elseIp) || (r.ip >= cIp && r.ip <= endifIp))) return false;

  for (const log of logs) {
    if ((log.ip >= aIp && log.ip <= elseIp) || (log.ip >= cIp && log.ip <= endifIp)) return false;
    for (const data of log.data) {
      if (typeof data === 'string') continue;
      if ((data.ip >= aIp && data.ip <= elseIp) || (data.ip >= cIp && data.ip <= endifIp)) {
        return false;
      }
    }
  }

  for (const obligation of proofObligations) {
    if ((obligation.ip >= aIp && obligation.ip <= elseIp) || (obligation.ip >= cIp && obligation.ip <= endifIp)) {
      return false;
    }
  }

  for (const r of inlineRanges) {
    if (
      (r.startIp >= aIp && r.startIp <= elseIp) ||
      (r.endIp >= aIp && r.endIp <= elseIp) ||
      (r.startIp >= cIp && r.startIp <= endifIp) ||
      (r.endIp >= cIp && r.endIp <= endifIp)
    ) {
      return false;
    }
  }

  for (const tag of sourceTags) {
    if (tag.kind === SourceTagKind.SCOPE_CLEANUP) continue;
    const overlapsThen = tag.startIndex <= elseIdx - 1 && tag.endIndex >= a;
    const overlapsElse = tag.startIndex <= endifIdx - 1 && tag.endIndex >= c;
    if (overlapsThen || overlapsElse) return false;
  }

  return true;
}

/**
 * Exact branch tail-merging and empty-then inversion on balanced single-OP_ELSE blocks:
 *   - `OP_IF OP_ELSE <B> OP_ENDIF` => `OP_NOTIF <B> OP_ENDIF` (and symmetric `OP_NOTIF`)
 *   - `OP_IF <A> <X> OP_ELSE <B> <X> OP_ENDIF` => `OP_IF <A> OP_ELSE <B> OP_ENDIF <X>`
 * Applies one innermost transform per call so the outer fixed-point loop handles nesting & cascades cleanly.
 */
function applyBranchTailMerging(
  script: Script,
  locationData: FullLocationData,
  logs: LogEntry[],
  requires: RequireStatement[],
  sourceTags: SourceTagEntry[],
  inlineRanges: InlineRange[],
  proofObligations: ProofObligation[],
  constructorParamLength: number,
): ReplaceOpsResult {
  const originalAsm = scriptToAsm(script);
  const tokens = originalAsm === '' ? [] : originalAsm.split(' ');
  const stack: BranchFrame[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === 'OP_IF' || tok === 'OP_NOTIF') {
      stack.push({ ifIdx: i, elseIndices: [], op: tok });
    } else if (tok === 'OP_ELSE') {
      const top = stack.at(-1);
      if (top) top.elseIndices.push(i);
    } else if (tok === 'OP_ENDIF') {
      const frame = stack.pop();
      if (!frame || frame.elseIndices.length !== 1) continue;

      const { ifIdx, op } = frame;
      const elseIdx = frame.elseIndices[0];
      const endifIdx = i;

      // Case 1: Empty then-branch in a single-OP_ELSE block: flip OP_IF/OP_NOTIF and drop OP_ELSE
      if (elseIdx === ifIdx + 1 && !hasLogInRange(elseIdx, elseIdx, constructorParamLength, logs)) {
        const state: OptimisationMetadataState = {
          locationData: [...locationData],
          logs: [...logs],
          requires: [...requires],
          sourceTags: [...sourceTags],
          inlineRanges: [...inlineRanges],
          proofObligations: [...proofObligations],
        };
        const invertedOp = op === 'OP_IF' ? 'OP_NOTIF' : 'OP_IF';
        adjustMetadataForRewrite(state, ifIdx, [op, 'OP_ELSE'], 1, constructorParamLength);
        tokens.splice(ifIdx, 2, invertedOp);
        return { script: asmToScript(tokens.join(' ')), changed: true, ...state };
      }

      // Case 1b: Common leading OP_DROP in both arms: OP_IF OP_DROP <A> OP_ELSE OP_DROP <B> OP_ENDIF
      //          => OP_NIP OP_IF <A> OP_ELSE <B> OP_ENDIF (saves 1 byte, exact peak depth & opCost).
      if (
        ifIdx + 1 < elseIdx &&
        elseIdx + 1 < endifIdx &&
        tokens[ifIdx + 1] === 'OP_DROP' &&
        tokens[elseIdx + 1] === 'OP_DROP' &&
        !hasMetadataInRange(
          ifIdx,
          ifIdx + 1,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
        ) &&
        !hasMetadataInRange(
          elseIdx,
          elseIdx + 1,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
        )
      ) {
        const newTokens = [
          ...tokens.slice(0, ifIdx),
          'OP_NIP',
          tokens[ifIdx],
          ...tokens.slice(ifIdx + 2, elseIdx),
          tokens[elseIdx],
          ...tokens.slice(elseIdx + 2),
        ];
        const newLocationData = [
          ...locationData.slice(0, ifIdx),
          locationData[ifIdx + 1],
          locationData[ifIdx],
          ...locationData.slice(ifIdx + 2, elseIdx),
          locationData[elseIdx],
          ...locationData.slice(elseIdx + 2),
        ];
        const remapIndex = (idx: number, offset: number): number => (idx > elseIdx + offset ? idx - 1 : idx);
        const remapped = remapMetadata(
          remapIndex,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
          (tag) =>
            !(tag.startIndex <= ifIdx + 1 && tag.endIndex >= ifIdx) &&
            !(tag.startIndex <= elseIdx + 1 && tag.endIndex >= elseIdx),
        );
        return {
          script: asmToScript(newTokens.join(' ')),
          changed: true,
          locationData: newLocationData,
          ...remapped,
        };
      }

      // Case 2: Common non-control-flow suffix at the end of both arms
      let k = 0;
      let a = elseIdx - 1;
      let c = endifIdx - 1;
      while (
        a > ifIdx &&
        c > elseIdx &&
        tokens[a] === tokens[c] &&
        !NON_SINKABLE_BRANCH_OPCODES.has(tokens[a]) &&
        isTokenPairSinkable(
          a,
          c,
          elseIdx,
          endifIdx,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
        )
      ) {
        k += 1;
        a -= 1;
        c -= 1;
      }

      if (k === 0) continue;

      const suffix = tokens.slice(endifIdx - k, endifIdx);
      const newTokens = [
        ...tokens.slice(0, elseIdx - k),
        tokens[elseIdx],
        ...tokens.slice(elseIdx + 1, endifIdx - k),
        tokens[endifIdx],
        ...suffix,
        ...tokens.slice(endifIdx + 1),
      ];

      const newLocationData = [
        ...locationData.slice(0, elseIdx - k),
        locationData[elseIdx],
        ...locationData.slice(elseIdx + 1, endifIdx - k),
        locationData[endifIdx],
        ...locationData.slice(endifIdx - k, endifIdx),
        ...locationData.slice(endifIdx + 1),
      ];

      const remapIndex = (idx: number, offset: number): number => {
        const eStart = elseIdx - k + offset;
        const fStart = endifIdx - k + offset;
        const fIdx = endifIdx + offset;
        if (idx < eStart) return idx;
        if (idx < fStart) return idx - k;
        if (idx === fIdx) return idx - 2 * k;
        if (idx > fIdx) return idx - k;
        return fIdx - 2 * k + 1 + (idx - fStart);
      };

      const newRequires = requires.map((r) => ({ ...r, ip: remapIndex(r.ip, constructorParamLength) }));
      const newLogs = logs.map((log) => ({
        ip: remapIndex(log.ip, constructorParamLength),
        line: log.line,
        data: log.data.map((data) =>
          typeof data === 'string' ? data : { ...data, ip: remapIndex(data.ip, constructorParamLength) },
        ),
      }));
      const newInlineRanges = inlineRanges.map((r) => ({
        ...r,
        startIp: remapIndex(r.startIp, constructorParamLength),
        endIp: remapIndex(r.endIp, constructorParamLength),
      }));
      const newProofObligations = proofObligations.map((o) => ({
        ...o,
        ip: remapIndex(o.ip, constructorParamLength),
      }));
      const newSourceTags = sourceTags
        .filter((tag) => {
          if (tag.kind !== SourceTagKind.SCOPE_CLEANUP) return true;
          const overlapsThen = tag.startIndex <= elseIdx - 1 && tag.endIndex >= elseIdx - k;
          const overlapsElse = tag.startIndex <= endifIdx - 1 && tag.endIndex >= endifIdx - k;
          return !overlapsThen && !overlapsElse;
        })
        .map((tag) => ({
          ...tag,
          startIndex: remapIndex(tag.startIndex, 0),
          endIndex: remapIndex(tag.endIndex, 0),
        }));

      return {
        script: asmToScript(newTokens.join(' ')),
        changed: true,
        locationData: newLocationData,
        logs: newLogs,
        requires: newRequires,
        sourceTags: newSourceTags,
        inlineRanges: newInlineRanges,
        proofObligations: newProofObligations,
      };
    }
  }

  return {
    script,
    changed: false,
    locationData,
    logs,
    requires,
    sourceTags,
    inlineRanges,
    proofObligations,
  };
}

function hasMetadataInRange(
  startIdx: number,
  endIdx: number,
  constructorParamLength: number,
  logs: readonly LogEntry[],
  requires: readonly RequireStatement[],
  sourceTags: readonly SourceTagEntry[],
  inlineRanges: readonly InlineRange[],
  proofObligations: readonly ProofObligation[],
  ignoredTagKinds: readonly SourceTagKind[] = [SourceTagKind.SCOPE_CLEANUP],
): boolean {
  const startIp = startIdx + constructorParamLength;
  const endIp = endIdx + constructorParamLength;

  if (requires.some((r) => r.ip >= startIp && r.ip <= endIp)) return true;

  for (const log of logs) {
    if (log.ip >= startIp && log.ip <= endIp) return true;
    for (const data of log.data) {
      if (typeof data !== 'string' && data.ip >= startIp && data.ip <= endIp) return true;
    }
  }

  if (proofObligations.some((o) => o.ip >= startIp && o.ip <= endIp)) return true;

  if (inlineRanges.some((r) => (r.startIp >= startIp && r.startIp <= endIp) || (r.endIp >= startIp && r.endIp <= endIp))) {
    return true;
  }

  for (const tag of sourceTags) {
    if (ignoredTagKinds.includes(tag.kind)) continue;
    if (tag.startIndex <= endIdx && tag.endIndex >= startIdx) return true;
  }

  return false;
}

const BOOL_PRODUCING_BINARY_OPS = new Set([
  'OP_LESSTHAN',
  'OP_GREATERTHAN',
  'OP_LESSTHANOREQUAL',
  'OP_GREATERTHANOREQUAL',
  'OP_NUMEQUAL',
  'OP_NUMNOTEQUAL',
  'OP_EQUAL',
  'OP_BOOLAND',
  'OP_BOOLOR',
]);

const FLAT_BODY_UNARY_OPS = new Set([
  'OP_1ADD',
  'OP_1SUB',
  'OP_NEGATE',
  'OP_ABS',
  'OP_NOT',
  'OP_0NOTEQUAL',
  'OP_BIN2NUM',
  'OP_SHA256',
  'OP_HASH256',
  'OP_HASH160',
  'OP_RIPEMD160',
  'OP_SHA1',
  'OP_REVERSEBYTES',
  'OP_UTXOVALUE',
  'OP_UTXOBYTECODE',
  'OP_UTXOTOKENCATEGORY',
  'OP_UTXOTOKENCOMMITMENT',
  'OP_UTXOTOKENAMOUNT',
  'OP_OUTPUTVALUE',
  'OP_OUTPUTBYTECODE',
  'OP_OUTPUTTOKENCATEGORY',
  'OP_OUTPUTTOKENCOMMITMENT',
  'OP_OUTPUTTOKENAMOUNT',
  'OP_INPUTBYTECODE',
  'OP_OUTPOINTINDEX',
  'OP_OUTPOINTTXHASH',
  'OP_INPUTSEQUENCENUMBER',
]);

const FLAT_BODY_BINARY_OPS = new Set([
  'OP_ADD',
  'OP_SUB',
  'OP_MUL',
  'OP_DIV',
  'OP_MOD',
  'OP_CAT',
  'OP_NUM2BIN',
  'OP_EQUAL',
  'OP_NUMEQUAL',
  'OP_NUMNOTEQUAL',
  'OP_LESSTHAN',
  'OP_GREATERTHAN',
  'OP_LESSTHANOREQUAL',
  'OP_GREATERTHANOREQUAL',
  'OP_AND',
  'OP_OR',
  'OP_XOR',
  'OP_BOOLAND',
  'OP_BOOLOR',
  'OP_MIN',
  'OP_MAX',
]);

const FLAT_BODY_ZERO_TO_ONE_OPS = new Set([
  'OP_1NEGATE',
  'OP_INPUTINDEX',
  'OP_TXINPUTCOUNT',
  'OP_TXOUTPUTCOUNT',
  'OP_TXVERSION',
  'OP_TXLOCKTIME',
]);

function analyzeFlatBodyStackPeak(body: readonly string[]): { maxPeak: number; netDelta: number } | undefined {
  let cur = 0;
  let maxPeak = 0;

  for (const tok of body) {
    let delta: number;
    let stepPeak: number;

    if (tok === 'OP_SWAP' || tok === 'OP_ROT' || tok === 'OP_2SWAP' || tok === 'OP_2ROT' || tok === 'OP_SPLIT') {
      delta = 0;
      stepPeak = 0;
    } else if (tok === 'OP_DUP' || tok === 'OP_OVER' || tok === 'OP_TUCK' || tok === 'OP_SIZE') {
      delta = 1;
      stepPeak = 1;
    } else if (tok === 'OP_2DUP' || tok === 'OP_2OVER') {
      delta = 2;
      stepPeak = 2;
    } else if (tok === 'OP_DROP' || tok === 'OP_NIP' || tok === 'OP_VERIFY') {
      delta = -1;
      stepPeak = 0;
    } else if (tok === 'OP_2DROP' || tok === 'OP_EQUALVERIFY' || tok === 'OP_NUMEQUALVERIFY') {
      delta = -2;
      stepPeak = 0;
    } else if (FLAT_BODY_UNARY_OPS.has(tok)) {
      delta = 0;
      stepPeak = 0;
    } else if (FLAT_BODY_BINARY_OPS.has(tok)) {
      delta = -1;
      stepPeak = 0;
    } else if (
      parseSmallPushInt(tok) !== undefined ||
      FLAT_BODY_ZERO_TO_ONE_OPS.has(tok) ||
      (!tok.startsWith('OP_') && isHex(tok))
    ) {
      delta = 1;
      stepPeak = 1;
    } else {
      return undefined;
    }

    maxPeak = Math.max(maxPeak, cur + stepPeak);
    cur += delta;
  }

  return { maxPeak, netDelta: cur };
}

/**
 * Exact while-loop altstack elimination:
 *   `<BOOL_BINARY_OP> [OP_NOT]? OP_DUP OP_TOALTSTACK OP_IF <BODY> OP_ENDIF OP_FROMALTSTACK OP_NOT`
 *     => `<BOOL_BINARY_OP> [OP_NOT]? OP_IF <BODY> OP_0 OP_ELSE OP_1 OP_ENDIF`
 * Valid with 0 assumptions and strictly lower opCost whenever `<BODY>` is flat and has `maxPeak <= 1`
 * and `netDelta <= 1` (the preceding 2-in-1-out `<BOOL_BINARY_OP>` guarantees a minimal boolean and absorbs
 * peak depth +1).
 */
function applyWhileLoopAltstackElimination(
  script: Script,
  locationData: FullLocationData,
  logs: LogEntry[],
  requires: RequireStatement[],
  sourceTags: SourceTagEntry[],
  inlineRanges: InlineRange[],
  proofObligations: ProofObligation[],
  constructorParamLength: number,
): ReplaceOpsResult {
  const originalAsm = scriptToAsm(script);
  const tokens = originalAsm === '' ? [] : originalAsm.split(' ');
  const stack: BranchFrame[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === 'OP_IF' || tok === 'OP_NOTIF') {
      stack.push({ ifIdx: i, elseIndices: [], op: tok });
    } else if (tok === 'OP_ELSE') {
      const top = stack.at(-1);
      if (top) top.elseIndices.push(i);
    } else if (tok === 'OP_ENDIF') {
      const frame = stack.pop();
      if (!frame || frame.op !== 'OP_IF' || frame.elseIndices.length !== 0) continue;

      const ifIdx = frame.ifIdx;
      const endifIdx = i;
      const dupIdx = ifIdx - 2;
      if (dupIdx < 1 || endifIdx + 2 >= tokens.length) continue;
      if (tokens[dupIdx] !== 'OP_DUP' || tokens[dupIdx + 1] !== 'OP_TOALTSTACK') continue;
      if (tokens[endifIdx + 1] !== 'OP_FROMALTSTACK' || tokens[endifIdx + 2] !== 'OP_NOT') continue;

      const hasBoolBinaryOpPrefix =
        BOOL_PRODUCING_BINARY_OPS.has(tokens[dupIdx - 1]) ||
        (dupIdx >= 2 && tokens[dupIdx - 1] === 'OP_NOT' && BOOL_PRODUCING_BINARY_OPS.has(tokens[dupIdx - 2]));
      if (!hasBoolBinaryOpPrefix) continue;

      const body = tokens.slice(ifIdx + 1, endifIdx);
      if (body.length === 0) continue;

      const peakInfo = analyzeFlatBodyStackPeak(body);
      if (!peakInfo || peakInfo.maxPeak > 1 || peakInfo.netDelta > 1) continue;

      if (
        hasMetadataInRange(
          dupIdx,
          ifIdx,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
          [SourceTagKind.SCOPE_CLEANUP, SourceTagKind.LOOP_CONDITION],
        ) ||
        hasMetadataInRange(
          endifIdx,
          endifIdx + 2,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
          [SourceTagKind.SCOPE_CLEANUP, SourceTagKind.LOOP_CONDITION],
        )
      ) {
        continue;
      }

      const newTokens = [
        ...tokens.slice(0, dupIdx),
        'OP_IF',
        ...body,
        'OP_0',
        'OP_ELSE',
        'OP_1',
        'OP_ENDIF',
        ...tokens.slice(endifIdx + 3),
      ];

      const newLocationData = [
        ...locationData.slice(0, dupIdx),
        locationData[ifIdx],
        ...locationData.slice(ifIdx + 1, endifIdx),
        locationData[endifIdx],
        locationData[endifIdx],
        locationData[endifIdx],
        locationData[endifIdx],
        ...locationData.slice(endifIdx + 3),
      ];

      const remapIndex = (idx: number, offset: number): number => {
        if (idx < dupIdx + offset) return idx;
        if (idx <= endifIdx + offset) return idx - 2;
        return idx - 1;
      };

      const newRequires = requires.map((r) => ({ ...r, ip: remapIndex(r.ip, constructorParamLength) }));
      const newLogs = logs.map((log) => ({
        ip: remapIndex(log.ip, constructorParamLength),
        line: log.line,
        data: log.data.map((data) =>
          typeof data === 'string' ? data : { ...data, ip: remapIndex(data.ip, constructorParamLength) },
        ),
      }));
      const newInlineRanges = inlineRanges.map((r) => ({
        ...r,
        startIp: remapIndex(r.startIp, constructorParamLength),
        endIp: remapIndex(r.endIp, constructorParamLength),
      }));
      const newProofObligations = proofObligations.map((o) => ({
        ...o,
        ip: remapIndex(o.ip, constructorParamLength),
      }));
      const newSourceTags = sourceTags
        .filter((tag) => {
          if (tag.kind !== SourceTagKind.SCOPE_CLEANUP) return true;
          const overlapsStart = tag.startIndex <= ifIdx && tag.endIndex >= dupIdx;
          const overlapsEnd = tag.startIndex <= endifIdx + 2 && tag.endIndex >= endifIdx;
          return !overlapsStart && !overlapsEnd;
        })
        .map((tag) => ({
          ...tag,
          startIndex: remapIndex(tag.startIndex, 0),
          endIndex: remapIndex(tag.endIndex, 0),
        }));

      return {
        script: asmToScript(newTokens.join(' ')),
        changed: true,
        locationData: newLocationData,
        logs: newLogs,
        requires: newRequires,
        sourceTags: newSourceTags,
        inlineRanges: newInlineRanges,
        proofObligations: newProofObligations,
      };
    }
  }

  return {
    script,
    changed: false,
    locationData,
    logs,
    requires,
    sourceTags,
    inlineRanges,
    proofObligations,
  };
}

function remapMetadata(
  remapIndex: (idx: number, offset: number) => number,
  constructorParamLength: number,
  logs: readonly LogEntry[],
  requires: readonly RequireStatement[],
  sourceTags: readonly SourceTagEntry[],
  inlineRanges: readonly InlineRange[],
  proofObligations: readonly ProofObligation[],
  keepCleanupTag: (tag: SourceTagEntry) => boolean,
): Omit<OptimisationMetadataState, 'locationData'> {
  return {
    requires: requires.map((r) => ({ ...r, ip: remapIndex(r.ip, constructorParamLength) })),
    logs: logs.map((log) => ({
      ip: remapIndex(log.ip, constructorParamLength),
      line: log.line,
      data: log.data.map((data) =>
        typeof data === 'string' ? data : { ...data, ip: remapIndex(data.ip, constructorParamLength) },
      ),
    })),
    inlineRanges: inlineRanges.map((r) => ({
      ...r,
      startIp: remapIndex(r.startIp, constructorParamLength),
      endIp: remapIndex(r.endIp, constructorParamLength),
    })),
    proofObligations: proofObligations.map((o) => ({
      ...o,
      ip: remapIndex(o.ip, constructorParamLength),
    })),
    sourceTags: sourceTags
      .filter((tag) => (tag.kind !== SourceTagKind.SCOPE_CLEANUP ? true : keepCleanupTag(tag)))
      .map((tag) => ({
        ...tag,
        startIndex: remapIndex(tag.startIndex, 0),
        endIndex: remapIndex(tag.endIndex, 0),
      })),
  };
}

/**
 * Exact conditional default-push folding:
 *   `<NET_POP_1> <PURE_PUSH> OP_SWAP (OP_IF | OP_NOTIF) OP_DROP <BODY> OP_ENDIF`
 *     => `<NET_POP_1> (OP_IF | OP_NOTIF) <BODY> OP_ELSE <PURE_PUSH> OP_ENDIF`
 * Valid with 0 assumptions and <= opCost because `<NET_POP_1>` reduces depth by >= 1 before `<PURE_PUSH>`,
 * so both sides share exact entry peak depth `d` on the false branch and `max(d, d - 2 + bodyPeak)` on the true branch.
 */
function applyConditionalDefaultFold(
  script: Script,
  locationData: FullLocationData,
  logs: LogEntry[],
  requires: RequireStatement[],
  sourceTags: SourceTagEntry[],
  inlineRanges: InlineRange[],
  proofObligations: ProofObligation[],
  constructorParamLength: number,
): ReplaceOpsResult {
  const originalAsm = scriptToAsm(script);
  const tokens = originalAsm === '' ? [] : originalAsm.split(' ');
  const stack: BranchFrame[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === 'OP_IF' || tok === 'OP_NOTIF') {
      stack.push({ ifIdx: i, elseIndices: [], op: tok });
    } else if (tok === 'OP_ELSE') {
      const top = stack.at(-1);
      if (top) top.elseIndices.push(i);
    } else if (tok === 'OP_ENDIF') {
      const frame = stack.pop();
      if (!frame || frame.elseIndices.length !== 0) continue;

      const ifIdx = frame.ifIdx;
      const endifIdx = i;
      const pushIdx = ifIdx - 2;
      if (pushIdx < 1 || ifIdx + 2 >= endifIdx) continue;
      if (!NET_POP_1_OPCODES.has(tokens[pushIdx - 1])) continue;
      if (!isPureDataPushToken(tokens[pushIdx])) continue;
      if (tokens[pushIdx + 1] !== 'OP_SWAP' || tokens[ifIdx + 1] !== 'OP_DROP') continue;

      if (
        hasMetadataInRange(
          pushIdx,
          ifIdx + 1,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
        ) ||
        hasMetadataInRange(
          endifIdx,
          endifIdx,
          constructorParamLength,
          logs,
          requires,
          sourceTags,
          inlineRanges,
          proofObligations,
        )
      ) {
        continue;
      }

      const newTokens = [
        ...tokens.slice(0, pushIdx),
        frame.op,
        ...tokens.slice(ifIdx + 2, endifIdx),
        'OP_ELSE',
        tokens[pushIdx],
        'OP_ENDIF',
        ...tokens.slice(endifIdx + 1),
      ];

      const newLocationData = [
        ...locationData.slice(0, pushIdx),
        locationData[ifIdx],
        ...locationData.slice(ifIdx + 2, endifIdx),
        locationData[endifIdx],
        locationData[pushIdx],
        locationData[endifIdx],
        ...locationData.slice(endifIdx + 1),
      ];

      const remapIndex = (idx: number, offset: number): number => {
        if (idx < pushIdx + offset) return idx;
        if (idx < endifIdx + offset) return idx - 3;
        return idx - 1;
      };

      const remapped = remapMetadata(
        remapIndex,
        constructorParamLength,
        logs,
        requires,
        sourceTags,
        inlineRanges,
        proofObligations,
        (tag) =>
          !(tag.startIndex <= ifIdx + 1 && tag.endIndex >= pushIdx) &&
          !(tag.startIndex <= endifIdx && tag.endIndex >= endifIdx),
      );

      return {
        script: asmToScript(newTokens.join(' ')),
        changed: true,
        locationData: newLocationData,
        ...remapped,
      };
    }
  }

  return {
    script,
    changed: false,
    locationData,
    logs,
    requires,
    sourceTags,
    inlineRanges,
    proofObligations,
  };
}

function parseSmallPushInt(token: string): number | undefined {
  if (token === 'OP_0') return 0;
  const m = /^OP_(\d+)$/.exec(token);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n >= 1 && n <= 16 ? n : undefined;
}

/**
 * Given a prefix of tokens executed between `scriptIp` and `obligation.ip` in the pre-optimisation
 * script, maps a stack index at `obligation.ip` backwards to the equivalent stack index at `scriptIp`.
 * Returns `-1` (fail closed) if `stackIndex < 0` or if any token in `prefix` is not a pure stack op.
 */
function invertStackIndexAcrossPrefix(prefix: readonly string[], stackIndex: number): number {
  if (stackIndex < 0) return -1;

  // Parse prefix left-to-right into discrete stack ops so 2-token `OP_N OP_PICK` / `OP_N OP_ROLL`
  // pairs stay atomic, then invert from right to left.
  type StackOp =
    | {
        kind:
          | 'swap'
          | 'rot'
          | 'dup'
          | 'over'
          | 'tuck'
          | 'drop'
          | 'nip'
          | '2dup'
          | '2drop'
          | '2swap'
          | '2over'
          | '2rot'
          | '3dup';
      }
    | { kind: 'pick' | 'roll'; n: number };

  const ops: StackOp[] = [];
  for (let i = 0; i < prefix.length; i += 1) {
    const tok = prefix[i];
    if (tok === 'OP_SWAP') ops.push({ kind: 'swap' });
    else if (tok === 'OP_ROT') ops.push({ kind: 'rot' });
    else if (tok === 'OP_DUP') ops.push({ kind: 'dup' });
    else if (tok === 'OP_OVER') ops.push({ kind: 'over' });
    else if (tok === 'OP_TUCK') ops.push({ kind: 'tuck' });
    else if (tok === 'OP_DROP') ops.push({ kind: 'drop' });
    else if (tok === 'OP_NIP') ops.push({ kind: 'nip' });
    else if (tok === 'OP_2DUP') ops.push({ kind: '2dup' });
    else if (tok === 'OP_2DROP') ops.push({ kind: '2drop' });
    else if (tok === 'OP_2SWAP') ops.push({ kind: '2swap' });
    else if (tok === 'OP_2OVER') ops.push({ kind: '2over' });
    else if (tok === 'OP_2ROT') ops.push({ kind: '2rot' });
    else if (tok === 'OP_3DUP') ops.push({ kind: '3dup' });
    else {
      const n = parseSmallPushInt(tok);
      const next = prefix[i + 1];
      if (n !== undefined && (next === 'OP_PICK' || next === 'OP_ROLL')) {
        ops.push({ kind: next === 'OP_PICK' ? 'pick' : 'roll', n });
        i += 1;
      } else {
        return -1;
      }
    }
  }

  let idx = stackIndex;
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    const op = ops[i];
    switch (op.kind) {
      case 'swap':
        idx = idx === 0 ? 1 : idx === 1 ? 0 : idx;
        break;
      case 'rot':
        idx = idx === 0 ? 2 : idx <= 2 ? idx - 1 : idx;
        break;
      case 'dup':
        idx = idx === 0 ? 0 : idx - 1;
        break;
      case 'over':
        idx = idx === 0 ? 1 : idx - 1;
        break;
      case 'tuck':
        idx = idx === 0 ? 0 : idx === 1 ? 1 : idx === 2 ? 0 : idx - 1;
        break;
      case 'drop':
        idx += 1;
        break;
      case 'nip':
        idx = idx === 0 ? 0 : idx + 1;
        break;
      case '2dup':
        idx = idx <= 1 ? idx : idx - 2;
        break;
      case '2drop':
        idx += 2;
        break;
      case '2swap':
        idx = idx <= 1 ? idx + 2 : idx <= 3 ? idx - 2 : idx;
        break;
      case '2over':
        idx = idx <= 1 ? idx + 2 : idx - 2;
        break;
      case '2rot':
        idx = idx <= 1 ? idx + 4 : idx <= 5 ? idx - 2 : idx;
        break;
      case '3dup':
        idx = idx <= 2 ? idx : idx - 3;
        break;
      case 'pick':
        idx = idx === 0 ? op.n : idx - 1;
        break;
      case 'roll':
        idx = idx === 0 ? op.n : idx <= op.n ? idx - 1 : idx;
        break;
    }
  }
  return idx;
}

const getHighestEndLocation = (locations: SingleLocationData[]): SingleLocationData => {
  return locations.reduce((highest, current) => {
    if (current.location.end.line > highest.location.end.line) {
      return current;
    }

    if (highest.location.end.line === current.location.end.line) {
      if (current.location.end.column > highest.location.end.column) {
        return current;
      }
    }

    return highest;
  }, locations[0]);
};

const getLowestStartLocation = (locations: SingleLocationData[]): SingleLocationData => {
  return locations.reduce((lowest, current) => {
    if (current.location.start.line < lowest.location.start.line) {
      return current;
    }

    if (lowest.location.start.line === current.location.start.line) {
      if (current.location.start.column < lowest.location.start.column) {
        return current;
      }
    }

    return lowest;
  }, locations[0]);
};
