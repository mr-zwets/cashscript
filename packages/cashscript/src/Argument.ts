import { hexToBin, isHex } from '@bitauth/libauth';
import {
  AbiFunction,
  AbiInput,
  Artifact,
  ArtifactStruct,
  BytesType,
  StructCodec,
  StructInputRecord,
  createStructCodec,
  encodeBool,
  encodeInt,
  encodeString,
  parseType,
  PrimitiveType,
} from '@cashscript/utils';
import { TypeError } from './Errors.js';
import SignatureTemplate from './SignatureTemplate.js';

export type ConstructorArgument = bigint | boolean | string | Uint8Array | StructInputRecord;
export type FunctionArgument = ConstructorArgument | SignatureTemplate;

export type EncodedConstructorArgument = Uint8Array;
export type EncodedFunctionArgument = Uint8Array | SignatureTemplate;

export type EncodeFunction = (arg: FunctionArgument, typeStr: string) => EncodedFunctionArgument;

/**
 * Encode a single CashScript function argument to its on-stack byte representation.
 *
 * The encoding is chosen based on `typeStr`:
 * - `bool`, `int`, `string` → encoded via their CashScript primitive encoders.
 * - `sig` passed as a `SignatureTemplate` → returned as-is so the transaction builder can
 *   produce the signature at build time.
 * - `sig` / `datasig` / `pubkey` / `bytes[N]` passed as a `Uint8Array` or hex string → byte-checked and
 *   returned as bytes.
 *
 * @param argument - The runtime argument value provided by the caller.
 * @param typeStr - The CashScript type string from the contract ABI (e.g. `int`, `bytes20`, `sig`).
 * @returns The encoded argument, ready for inclusion in an unlocking script.
 * @throws A `TypeError` when the JS type does not match the expected CashScript type, or when a
 *   bounded bytes type receives a value of the wrong length. An `Error` when a hex string is not valid hex.
 */
export function encodeFunctionArgument(argument: FunctionArgument, typeStr: string): EncodedFunctionArgument {
  let type = parseType(typeStr);

  if (type === PrimitiveType.BOOL) {
    if (typeof argument !== 'boolean') {
      throw new TypeError(typeof argument, type);
    }
    return encodeBool(argument);
  }

  if (type === PrimitiveType.INT) {
    if (typeof argument !== 'bigint') {
      throw new TypeError(typeof argument, type);
    }
    return encodeInt(argument);
  }

  if (type === PrimitiveType.STRING) {
    if (typeof argument !== 'string') {
      throw new TypeError(typeof argument, type);
    }
    return encodeString(argument);
  }

  if (type === PrimitiveType.SIG && argument instanceof SignatureTemplate) return argument;

  // Convert hex string to Uint8Array
  if (typeof argument === 'string') {
    const hex = argument.startsWith('0x') ? argument.slice(2) : argument;

    if (!isHex(hex)) {
      throw Error(`Value for type ${type} should be a valid hex string with an even number of digits, found '${argument}'`);
    }

    argument = hexToBin(hex);
  }

  if (!(argument instanceof Uint8Array)) {
    throw Error(`Value for type ${type} should be a Uint8Array or hex string`);
  }

  // Redefine SIG as a bytes65 (Schnorr) or bytes71, bytes72, bytes73 (ECDSA) or bytes0 (for NULLFAIL)
  if (type === PrimitiveType.SIG) {
    if (![0, 65, 71, 72, 73].includes(argument.byteLength)) {
      throw new TypeError(`bytes${argument.byteLength}`, type);
    }
    type = new BytesType(argument.byteLength);
  }

  // Redefine PUBKEY as a bytes33 (compressed) or bytes65 (uncompressed)
  if (type === PrimitiveType.PUBKEY) {
    if (![33, 65].includes(argument.byteLength)) {
      throw new TypeError(`bytes${argument.byteLength}`, type);
    }
    type = new BytesType(argument.byteLength);
  }

  // Redefine DATASIG as a bytes64 (Schnorr) or bytes70, bytes71, bytes72 (ECDSA) or bytes0 (for NULLFAIL)
  if (type === PrimitiveType.DATASIG) {
    if (![0, 64, 70, 71, 72].includes(argument.byteLength)) {
      throw new TypeError(`bytes${argument.byteLength}`, type);
    }
    type = new BytesType(argument.byteLength);
  }

  // Bounded bytes types require a correctly sized argument
  if (type instanceof BytesType && type.bound && argument.byteLength !== type.bound) {
    throw new TypeError(`bytes${argument.byteLength}`, type);
  }

  return argument;
}

interface ScopedStructCodecEntry {
  snapshot: readonly ArtifactStruct[];
  codecs: WeakMap<ArtifactStruct, StructCodec>;
}

const standaloneStructCodecCache = new WeakMap<ArtifactStruct, StructCodec>();
const scopedStructCodecCache = new WeakMap<readonly ArtifactStruct[], ScopedStructCodecEntry>();

function isSameStructSnapshot(snapshot: readonly ArtifactStruct[], current: readonly ArtifactStruct[]): boolean {
  if (snapshot.length !== current.length) return false;
  for (let i = 0; i < snapshot.length; i += 1) {
    if (snapshot[i] !== current[i]) return false;
  }
  return true;
}

export const getCachedStructCodec = (schema: ArtifactStruct, structs?: readonly ArtifactStruct[]): StructCodec => {
  if (!structs) {
    let codec = standaloneStructCodecCache.get(schema);
    if (!codec) {
      codec = createStructCodec(schema);
      standaloneStructCodecCache.set(schema, codec);
    }
    return codec;
  }

  let entry = scopedStructCodecCache.get(structs);
  if (!entry || !isSameStructSnapshot(entry.snapshot, structs)) {
    entry = {
      snapshot: [...structs],
      codecs: new WeakMap<ArtifactStruct, StructCodec>(),
    };
    scopedStructCodecCache.set(structs, entry);
  }

  let codec = entry.codecs.get(schema);
  if (!codec) {
    codec = createStructCodec(schema, structs);
    entry.codecs.set(schema, codec);
  }
  return codec;
};

export const isStructInputRecord = (arg: unknown): arg is StructInputRecord => {
  if (typeof arg !== 'object' || arg === null) return false;
  const proto = Object.getPrototypeOf(arg);
  return proto === Object.prototype || proto === null;
};

// The exact length of a struct without a dynamic tail is part of its ABI type (e.g. `bytes8`), so that is already checked
const assertStructLength = (
  encoded: EncodedFunctionArgument,
  input: AbiInput,
  structs?: readonly ArtifactStruct[],
): void => {
  const schema = structs?.find((struct) => struct.name === input.struct);
  if (!schema || !(encoded instanceof Uint8Array) || encoded.byteLength >= schema.fixedSize) return;

  throw new Error(
    `Parameter '${input.name}' of struct '${schema.name}' needs at least ${schema.fixedSize} bytes but got ${encoded.byteLength}`,
  );
};

export const encodeAbiInputArgument = (
  argument: FunctionArgument,
  input: AbiInput,
  structs?: readonly ArtifactStruct[],
  encodeFunction: EncodeFunction = encodeFunctionArgument,
): EncodedFunctionArgument => {
  if (!isStructInputRecord(argument)) {
    const encoded = encodeFunction(argument, input.type);
    assertStructLength(encoded, input, structs);
    return encoded;
  }

  if (!input.struct) {
    throw new Error(
      `Parameter '${input.name}' of type '${input.type}' is not a struct and cannot accept an object argument`,
    );
  }

  const schema = structs?.find((struct) => struct.name === input.struct);
  if (!schema) {
    throw new Error(`Struct schema '${input.struct}' for parameter '${input.name}' was not found in artifact.structs`);
  }

  const encodedStruct = getCachedStructCodec(schema, structs).encode(argument);
  return encodeFunction(encodedStruct, input.type);
};

export const encodeConstructorArguments = (
  artifact: Artifact,
  constructorArgs: ConstructorArgument[],
  encodeFunction: EncodeFunction = encodeFunctionArgument,
): Uint8Array[] => {
  // Check there's no signature templates in the constructor
  if (constructorArgs.some((arg) => arg instanceof SignatureTemplate)) {
    throw new Error('Cannot use signatures in constructor');
  }

  const encodedArgs = constructorArgs.map((arg, i) =>
    encodeAbiInputArgument(arg, artifact.constructorInputs[i], artifact.structs, encodeFunction),
  );

  return encodedArgs as Uint8Array[];
};

export const encodeFunctionArguments = (
  abiFunction: AbiFunction,
  functionArgs: FunctionArgument[],
  structs?: readonly ArtifactStruct[],
  encodeFunction: EncodeFunction = encodeFunctionArgument,
): EncodedFunctionArgument[] => {
  const encodedArgs = functionArgs.map((arg, i) =>
    encodeAbiInputArgument(arg, abiFunction.inputs[i], structs, encodeFunction),
  );

  return encodedArgs;
};
