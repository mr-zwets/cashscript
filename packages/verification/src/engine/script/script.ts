// Decoding helpers around @cashscript/utils: opcode names, script numbers, and the OP_DEFINE / OP_INVOKE inlining pass.

import { asmToScript, bytecodeToScript, Op, type Script } from '@cashscript/utils';

export { asmToScript, Op };
export type { Script };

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
