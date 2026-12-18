// Decoding helpers around @cashscript/utils: opcode names, script numbers, and the OP_DEFINE / OP_INVOKE inlining pass.

import { asmToScript, bytecodeToScript, Op, type ProofObligation, type Script } from '@cashscript/utils';
import { numToBytes } from './value.js';

export { asmToScript, Op };
export type { ProofObligation, Script };

const NAMES = new Map<number, string>(Object.entries(Op).map(([name, opcode]) => [opcode as number, name]));

/** Opcode name for diagnostics. */
export function opName(op: number): string {
  return NAMES.get(op) ?? `OP_UNKNOWN_${op}`;
}

/** A byte string as a little-endian sign-magnitude script number (exact for at most 6 bytes). */
export function bytesToNum(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i += 1) value += bytes[i] * 2 ** (8 * i);
  if ((bytes[bytes.length - 1] & 0x80) !== 0) value = -(value - 2 ** (8 * bytes.length - 1));
  return value === 0 ? 0 : value;
}

/** A byte string as a script number of any length (the model's commitment reading). */
export function bytesToBigNum(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]);
  const signBit = 1n << BigInt(8 * bytes.length - 1);
  return (value & signBit) !== 0n ? -(value - signBit) : value;
}

/** BCH CastToBool: false iff empty or all zero bytes (allowing a trailing 0x80 negative-zero sign byte). */
export function isTruthyBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) {
      if (i === bytes.length - 1 && bytes[i] === 0x80) return false;
      return true;
    }
  }
  return false;
}

/** OP_1..OP_16 push 1..16; OP_1NEGATE pushes -1. */
export function smallIntPush(op: number): number | undefined {
  if (op === Op.OP_1NEGATE) return -1;
  if (op >= Op.OP_1 && op <= Op.OP_16) return op - Op.OP_1 + 1;
  return undefined;
}

/** One proof-obligation check site remapped onto an `OP_DEFINE`/`OP_INVOKE`-inlined flat script. */
export interface InlinedObligation {
  /** Stable per-contract obligation check ID (distinguishing distinct call sites of a shared helper). */
  id: string;
  /** Inlined instruction pointer (`0 .. script.length` inclusive; sampled BEFORE executing `script[ip]`). */
  ip: number;
  /** Original compiler-emitted proof obligation metadata. */
  obligation: ProofObligation;
  /** Helper function name when this obligation originated inside an `OP_DEFINE` frame. */
  helperName?: string;
  /** 0-based invocation ordinal when a helper frame is invoked at one or more call sites. */
  callSite?: number;
}

export interface InlineObligationsResult {
  script: Script;
  obligations: InlinedObligation[];
}

export interface ProofObligationFrame {
  id?: number;
  name: string;
  proofObligations?: readonly ProofObligation[];
}

/**
 * Inline `OP_DEFINE` / `OP_INVOKE` bodies like {@link inlineFunctions}, while remapping both main-script
 * `proofObligations` (offset by `ipOffset = constructorInputs.length`) and frame-local `OP_DEFINE` helper
 * `proofObligations` (0-based within each helper body) onto the resulting flat script's instruction pointers.
 *
 * A helper invoked at multiple call sites produces one remapped check site per invocation, enabling calling-context
 * sensitive verification.
 */
export function inlineFunctionsWithObligations(
  script: Script,
  options: {
    contractName: string;
    ipOffset: number;
    proofObligations?: readonly ProofObligation[];
    frames?: readonly ProofObligationFrame[];
  },
): InlineObligationsResult {
  const mainObs: Array<{ rawIp: number; obligation: ProofObligation }> = [];
  for (const ob of options.proofObligations ?? []) {
    const rawIp = ob.ip - options.ipOffset;
    if (rawIp < 0 || rawIp > script.length) {
      throw new Error(
        `${options.contractName}: proof obligation ip ${ob.ip} (offset ${options.ipOffset}) out of script range 0..${script.length}`,
      );
    }
    mainObs.push({ rawIp, obligation: ob });
  }

  // Only frames with an explicit numeric `id` correspond to `OP_DEFINE`/`OP_INVOKE` bodies; frames without `id`
  // were already inlined by `cashc` and their obligations are already merged into `options.proofObligations`.
  const frameMetaById = new Map<string, { name: string; obligations: readonly ProofObligation[] }>();
  for (const frame of options.frames ?? []) {
    if (frame.id === undefined) continue;
    const key = [...numToBytes(frame.id)].map((b) => b.toString(16).padStart(2, '0')).join('');
    frameMetaById.set(key, { name: frame.name, obligations: frame.proofObligations ?? [] });
  }

  type BodyEntry = {
    script: Script;
    obligations: Array<{ ip: number; obligation: ProofObligation; helperName?: string; callSite?: number }>;
    helperName?: string;
  };
  const bodies = new Map<string, BodyEntry>();
  const callCounters = new Map<string, number>();
  const invokedIds = new Set<string>();

  const inlineInner = (
    curScript: Script,
    curObs: ReadonlyArray<{ rawIp: number; obligation: ProofObligation }>,
    inBody: boolean,
    helperName?: string,
  ): {
    script: Script;
    obligations: Array<{ ip: number; obligation: ProofObligation; helperName?: string; callSite?: number }>;
  } => {
    const obsByIp = new Map<number, ProofObligation[]>();
    for (const entry of curObs) {
      const list = obsByIp.get(entry.rawIp) ?? [];
      list.push(entry.obligation);
      obsByIp.set(entry.rawIp, list);
    }
    const out: Script = [];
    const outObs: Array<{ ip: number; obligation: ProofObligation; helperName?: string; callSite?: number }> = [];
    const emitAt = (rawIp: number, failClosed = false): void => {
      const due = obsByIp.get(rawIp);
      if (!due) return;
      for (const ob of due) {
        outObs.push({
          ip: out.length,
          obligation: failClosed ? { ...ob, stackIndex: -1 } : ob,
          ...(helperName !== undefined ? { helperName } : {}),
        });
      }
    };

    for (let i = 0; i < curScript.length; i += 1) {
      const instruction = curScript[i];
      if (instruction === Op.OP_DEFINE) {
        if (inBody) throw new Error('OP_DEFINE inside a function body is not modelled');
        const id = literalIdentifier(out.pop(), 'DEFINE');
        if (bodies.has(id)) throw new Error(`OP_DEFINE redefines function 0x${id}`);
        const bodyBytes = literalBodyBytes(out.pop());
        // If an obligation rawIp points directly at OP_DEFINE itself, fail closed after popping DEFINE's operands.
        emitAt(i, true);
        const bodyScript = bytecodeToScript(bodyBytes);
        const meta = frameMetaById.get(id);
        const frameObs = (meta?.obligations ?? []).map((ob) => {
          if (ob.ip < 0 || ob.ip > bodyScript.length) {
            throw new Error(
              `${options.contractName}: helper ${meta?.name ?? `0x${id}`} obligation ip ${ob.ip} out of range 0..${bodyScript.length}`,
            );
          }
          return { rawIp: ob.ip, obligation: ob };
        });
        const inlined = inlineInner(bodyScript, frameObs, true, meta?.name);
        bodies.set(id, {
          script: inlined.script,
          obligations: inlined.obligations,
          ...(meta?.name !== undefined ? { helperName: meta.name } : {}),
        });
        continue;
      }
      if (instruction === Op.OP_INVOKE) {
        const id = literalIdentifier(out.pop(), 'INVOKE');
        const body = bodies.get(id);
        if (!body) throw new Error(`OP_INVOKE of undefined function 0x${id}`);
        // If an obligation rawIp points directly at OP_INVOKE itself, fail closed at baseIp after popping the id.
        emitAt(i, true);
        invokedIds.add(id);
        const callSite = callCounters.get(id) ?? 0;
        callCounters.set(id, callSite + 1);
        const baseIp = out.length;
        out.push(...body.script);
        for (const bodyOb of body.obligations) {
          outObs.push({
            ip: baseIp + bodyOb.ip,
            obligation: bodyOb.obligation,
            ...(bodyOb.helperName !== undefined
              ? { helperName: bodyOb.helperName }
              : body.helperName !== undefined
                ? { helperName: body.helperName }
                : {}),
            callSite: bodyOb.callSite ?? callSite,
          });
        }
        continue;
      }
      emitAt(i);
      out.push(instruction);
    }
    emitAt(curScript.length);
    return { script: out, obligations: outObs };
  };

  const inlined = inlineInner(script, mainObs, false);

  // Preserve obligations from defined (or declared) helper frames that were never invoked so they fail closed as
  // unreachable (`UNKNOWN`) instead of being silently dropped.
  const allObsEntries = [...inlined.obligations];
  for (const [id, meta] of frameMetaById) {
    if (invokedIds.has(id)) continue;
    const body = bodies.get(id);
    if (body !== undefined) {
      for (const bodyOb of body.obligations) {
        allObsEntries.push({
          ip: -1,
          obligation: bodyOb.obligation,
          ...(bodyOb.helperName !== undefined ? { helperName: bodyOb.helperName } : { helperName: meta.name }),
        });
      }
    } else {
      for (const ob of meta.obligations) {
        allObsEntries.push({ ip: -1, obligation: ob, helperName: meta.name });
      }
    }
  }

  const idCounts = new Map<string, number>();
  const obligations: InlinedObligation[] = allObsEntries.map((entry) => {
    const ob = entry.obligation;
    const helperTag =
      entry.helperName !== undefined
        ? `[${entry.helperName}${entry.callSite !== undefined ? `#${entry.callSite}` : ''}]`
        : '';
    const baseId = `${options.contractName}:${ob.struct}@L${ob.line}:${ob.column}${helperTag}`;
    const seen = idCounts.get(baseId) ?? 0;
    idCounts.set(baseId, seen + 1);
    const id = seen === 0 ? baseId : `${baseId}#${seen}`;
    return {
      id,
      ip: entry.ip,
      obligation: ob,
      ...(entry.helperName !== undefined ? { helperName: entry.helperName } : {}),
      ...(entry.callSite !== undefined ? { callSite: entry.callSite } : {}),
    };
  });

  return { script: inlined.script, obligations };
}

/**
 * Rewrite a script without OP_DEFINE / OP_INVOKE by inlining each defined body at its call sites. OP_INVOKE runs the
 * body in the caller's frame, so splicing its opcodes in has the same stack effects. Only the shape the compiler emits
 * is accepted (a literal body and identifier); anything else throws instead of being guessed at.
 */
export function inlineFunctions(script: Script): Script {
  return inlineWith(script, new Map(), false);
}

// The definitions in scope are threaded through, so a body may invoke an earlier definition. Identifiers are global
// in the VM and keyed by exact byte vector (so 0x and 0x00 are distinct).
function inlineWith(script: Script, bodies: Map<string, Script>, inBody: boolean): Script {
  if (!script.includes(Op.OP_DEFINE) && !script.includes(Op.OP_INVOKE)) return script;
  const out: Script = [];
  for (const instruction of script) {
    if (instruction === Op.OP_DEFINE) {
      // The VM defines a nested function only when the outer one runs and rejects a redefinition: neither is modelled
      if (inBody) throw new Error('OP_DEFINE inside a function body is not modelled');
      const id = literalIdentifier(out.pop(), 'DEFINE');
      if (bodies.has(id)) throw new Error(`OP_DEFINE redefines function 0x${id}`);
      const bodyBytes = literalBodyBytes(out.pop());
      bodies.set(id, inlineWith(bytecodeToScript(bodyBytes), bodies, true));
      continue;
    }
    if (instruction === Op.OP_INVOKE) {
      const id = literalIdentifier(out.pop(), 'INVOKE');
      const body = bodies.get(id);
      if (!body) throw new Error(`OP_INVOKE of undefined function 0x${id}`);
      out.push(...body);
      continue;
    }
    out.push(instruction);
  }
  return out;
}

function literalBodyBytes(value: Script[number] | undefined): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value === Op.OP_0) return new Uint8Array();
  const small = typeof value === 'number' ? smallIntPush(value) : undefined;
  if (small !== undefined) return Uint8Array.of(small === -1 ? 0x81 : small);
  throw new Error('OP_DEFINE needs a literal function body');
}

function literalIdentifier(value: Script[number] | undefined, what: string): string {
  if (value instanceof Uint8Array) return [...value].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (value === Op.OP_0) return '';
  const small = typeof value === 'number' ? smallIntPush(value) : undefined;
  if (small !== undefined) return (small === -1 ? 0x81 : small).toString(16).padStart(2, '0');
  throw new Error(`OP_${what} needs a literal function identifier`);
}
