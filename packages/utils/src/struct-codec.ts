import { binToHex, hexToBin, isHex } from '@bitauth/libauth';
import { ArtifactStruct, ArtifactStructField } from './artifact.js';
import { decodeIntFromFixedBytes, decodeUintFromFixedBytes, encodeIntAsFixedBytes, encodeUintAsFixedBytes } from './data.js';

export class StructCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StructCodecError';
  }
}

export interface StructCodecOptions {
  /**
   * When `true`, reject `0x`-prefixed hex strings in `encode`/`decode`, accepting only raw
   * hexadecimal strings or `Uint8Array` instances. Defaults to `false`.
   */
  strictHex?: boolean;
}

export type StructFieldInput = Uint8Array | string | bigint | StructInputRecord;
export type StructFieldOutput = Uint8Array | bigint | StructOutputRecord;
export interface StructInputRecord {
  [fieldName: string]: StructFieldInput;
}
export interface StructOutputRecord {
  [fieldName: string]: StructFieldOutput;
}

export interface StructCodec<
  TInput extends StructInputRecord = StructInputRecord,
  TOutput extends StructOutputRecord = StructOutputRecord,
> {
  readonly schema: ArtifactStruct;
  encode(fields: TInput, options?: StructCodecOptions): Uint8Array;
  encodeHex(fields: TInput, options?: StructCodecOptions): string;
  decode(data: Uint8Array | string, options?: StructCodecOptions): TOutput;
}

type Prettify<T> = { [K in keyof T]: T[K] } & {};
type BytesInput = Uint8Array | string;
type FixedWidthIntType = 'int8' | 'int16' | 'int24' | 'int32' | 'int40' | 'int48' | 'int56' | 'int64';
type FixedWidthUintType = 'uint8' | 'uint16' | 'uint24' | 'uint32' | 'uint40' | 'uint48' | 'uint56' | 'uint64';
type FixedWidthNumericType = FixedWidthIntType | FixedWidthUintType;

type StructElement<TStructs> = NonNullable<TStructs> extends readonly (infer E)[] ? E : never;

export type IsWidenedStructArray<TStructs> = unknown extends TStructs
  ? true
  : [StructElement<TStructs>] extends [never]
    ? false
    : StructElement<TStructs> extends { readonly name: infer N }
      ? string extends N
        ? true
        : false
      : true;

export type FindStructSchema<TStructs, SName extends string> = Extract<StructElement<TStructs>, { readonly name: SName }>;

type InferredStructFieldInput<F, TStructs = readonly [], TVisited extends string = never> = F extends {
  readonly type: FixedWidthNumericType;
}
  ? bigint
  : F extends { readonly struct: infer SName extends string }
    ? string extends SName
      ? BytesInput
      : SName extends TVisited
        ? BytesInput
        : IsWidenedStructArray<TStructs> extends true
          ? BytesInput | StructInputRecord
          : [FindStructSchema<TStructs, SName>] extends [never]
            ? BytesInput
            : BytesInput | InferredStructInput<FindStructSchema<TStructs, SName>, TStructs, TVisited | SName>
    : BytesInput;

type InferredStructFieldOutput<F, TStructs = readonly [], TVisited extends string = never> = F extends {
  readonly type: FixedWidthNumericType;
}
  ? bigint
  : F extends { readonly struct: infer SName extends string }
    ? string extends SName
      ? Uint8Array
      : SName extends TVisited
        ? Uint8Array
        : IsWidenedStructArray<TStructs> extends true
          ? Uint8Array | StructOutputRecord
          : [FindStructSchema<TStructs, SName>] extends [never]
            ? Uint8Array
            : | (undefined extends TStructs ? Uint8Array : never)
              | InferredStructOutput<FindStructSchema<TStructs, SName>, TStructs, TVisited | SName>
    : Uint8Array;

export type InferredStructInput<S, TStructs = readonly [], TVisited extends string = never> = S extends {
  readonly fields: readonly [any, ...any[]];
}
  ? string extends S['fields'][number]['name']
    ? StructInputRecord
    : Prettify<{
        [
          K in S['fields'][number] as K extends { readonly name: infer N extends string } ? N : never
        ]: InferredStructFieldInput<K, TStructs, TVisited>;
      }>
  : StructInputRecord;

export type InferredStructOutput<S, TStructs = readonly [], TVisited extends string = never> = S extends {
  readonly fields: readonly [any, ...any[]];
}
  ? string extends S['fields'][number]['name']
    ? StructOutputRecord
    : Prettify<{
        [
          K in S['fields'][number] as K extends { readonly name: infer N extends string } ? N : never
        ]: InferredStructFieldOutput<K, TStructs, TVisited>;
      }>
  : StructOutputRecord;

const FIXED_NUMERIC_TYPE_REGEX = /^(u?)int(8|16|24|32|40|48|56|64)$/;

interface FixedNumericSpec {
  unsigned: boolean;
  width: number;
}

/**
 * Create a typed binary codec for a packed CashScript struct schema from `artifact.structs`.
 *
 * Encodes a field record into its exact concatenated byte representation and decodes packed bytes
 * back into per-field values (`Uint8Array` copies for bytes fields, `bigint` for `int8`..`int64` and
 * `uint8`..`uint64` fields, and recursively decoded records for nested struct fields when `structs`
 * is provided), validating field presence, unexpected keys, hex syntax, integer bounds, and
 * fixed/dynamic byte lengths.
 *
 * When passed an `as const` schema (and optional `as const` `structs` array), exact field names and
 * value types are inferred automatically.
 */
export function createStructCodec<TSchema extends ArtifactStruct>(
  schema: TSchema,
): StructCodec<InferredStructInput<TSchema, undefined>, InferredStructOutput<TSchema, undefined>>;
export function createStructCodec<TSchema extends ArtifactStruct, TStructs extends readonly ArtifactStruct[] | undefined>(
  schema: TSchema,
  structs: TStructs,
  options?: StructCodecOptions,
): StructCodec<InferredStructInput<TSchema, TStructs>, InferredStructOutput<TSchema, TStructs>>;
export function createStructCodec<
  TInput extends StructInputRecord = StructInputRecord,
  TOutput extends StructOutputRecord = StructOutputRecord,
>(schema: ArtifactStruct, structs?: readonly ArtifactStruct[], options?: StructCodecOptions): StructCodec<TInput, TOutput>;
export function createStructCodec(
  schema: ArtifactStruct,
  structs?: readonly ArtifactStruct[],
  options?: StructCodecOptions,
): StructCodec {
  return buildStructCodec(schema, structs, new Set(), options);
}

function buildStructCodec<
  TInput extends StructInputRecord = StructInputRecord,
  TOutput extends StructOutputRecord = StructOutputRecord,
>(
  schema: ArtifactStruct,
  structs: readonly ArtifactStruct[] | undefined,
  visiting: Set<string>,
  defaultOptions?: StructCodecOptions,
): StructCodec<TInput, TOutput> {
  validateStructSchema(schema);

  if (visiting.has(schema.name)) {
    throw new StructCodecError(`Invalid struct schema '${schema.name}': circular struct reference detected`);
  }

  visiting.add(schema.name);
  const nestedCodecs = new Map<string, StructCodec>();
  try {
    if (structs) {
      for (const field of schema.fields) {
        if (!field.struct || nestedCodecs.has(field.struct)) continue;
        const innerSchema = structs.find((candidate) => candidate.name === field.struct);
        if (!innerSchema) continue;
        nestedCodecs.set(field.struct, buildStructCodec(innerSchema, structs, visiting, defaultOptions));
      }
    }
  } finally {
    visiting.delete(schema.name);
  }

  validateNestedStructFieldSizes(schema, nestedCodecs);

  const fieldNames = new Set(schema.fields.map((field) => field.name));

  const encode = (fields: TInput, callOptions?: StructCodecOptions): Uint8Array => {
    const strictHex = callOptions?.strictHex ?? defaultOptions?.strictHex ?? false;

    if (!isPlainRecord(fields)) {
      throw new StructCodecError(`Expected an object of fields for struct '${schema.name}'`);
    }

    for (const key of Object.keys(fields)) {
      if (!fieldNames.has(key)) {
        throw new StructCodecError(`Unexpected field '${key}' for struct '${schema.name}'`);
      }
    }

    const chunks: Uint8Array[] = [];
    let totalLength = 0;

    for (const field of schema.fields) {
      if (!Object.prototype.hasOwnProperty.call(fields, field.name) || fields[field.name] === undefined) {
        throw new StructCodecError(`Missing required field '${field.name}' for struct '${schema.name}'`);
      }

      const chunk = encodeFieldValue(schema, field, fields[field.name], nestedCodecs, strictHex);
      chunks.push(chunk);
      totalLength += chunk.byteLength;
    }

    return concatBytes(chunks, totalLength);
  };

  const encodeHex = (fields: TInput, callOptions?: StructCodecOptions): string => binToHex(encode(fields, callOptions));

  const decode = (data: Uint8Array | string, callOptions?: StructCodecOptions): TOutput => {
    const strictHex = callOptions?.strictHex ?? defaultOptions?.strictHex ?? false;
    const bytes = parseBytesInput(data, `struct '${schema.name}'`, strictHex);
    validateDecodedLength(schema, bytes.byteLength);

    const output: StructOutputRecord = {};
    for (const field of schema.fields) {
      const raw =
        field.size === undefined ? bytes.slice(field.offset) : bytes.slice(field.offset, field.offset + field.size);
      const value = decodeFieldValue(field, raw, nestedCodecs, strictHex);
      Object.defineProperty(output, field.name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return output as TOutput;
  };

  return { schema, encode, encodeHex, decode };
}

function parseFixedNumericType(typeStr: string): FixedNumericSpec | undefined {
  const match = FIXED_NUMERIC_TYPE_REGEX.exec(typeStr);
  if (!match) return undefined;
  return { unsigned: match[1] === 'u', width: Number(match[2]) / 8 };
}

function validateStructSchema(schema: ArtifactStruct): void {
  if (!schema || typeof schema !== 'object') {
    throw new StructCodecError('Invalid struct schema: expected an object');
  }

  if (typeof schema.name !== 'string' || schema.name.length === 0) {
    throw new StructCodecError('Invalid struct schema: struct name must be a non-empty string');
  }

  if (!Array.isArray(schema.fields) || schema.fields.length === 0) {
    throw new StructCodecError(`Invalid struct schema '${schema.name}': fields must be a non-empty array`);
  }

  if (!Number.isInteger(schema.fixedSize) || schema.fixedSize < 0) {
    throw new StructCodecError(`Invalid struct schema '${schema.name}': fixedSize must be a non-negative integer`);
  }

  if (typeof schema.hasDynamicTail !== 'boolean') {
    throw new StructCodecError(`Invalid struct schema '${schema.name}': hasDynamicTail must be a boolean`);
  }

  const seenNames = new Set<string>();
  let expectedOffset = 0;

  for (let i = 0; i < schema.fields.length; i += 1) {
    const field = schema.fields[i];
    const isLast = i === schema.fields.length - 1;

    if (!field || typeof field !== 'object') {
      throw new StructCodecError(`Invalid struct schema '${schema.name}': field at index ${i} must be an object`);
    }

    if (typeof field.name !== 'string' || field.name.length === 0) {
      throw new StructCodecError(`Invalid struct schema '${schema.name}': field at index ${i} must have a non-empty name`);
    }

    if (seenNames.has(field.name)) {
      throw new StructCodecError(`Invalid struct schema '${schema.name}': duplicate field '${field.name}'`);
    }
    seenNames.add(field.name);

    if (field.offset !== expectedOffset) {
      throw new StructCodecError(
        `Invalid struct schema '${schema.name}': field '${field.name}' has offset ${field.offset}, expected ${expectedOffset}`,
      );
    }

    const numericSpec = parseFixedNumericType(field.type);

    if (field.size === undefined) {
      if (!isLast || !schema.hasDynamicTail) {
        throw new StructCodecError(
          `Invalid struct schema '${schema.name}': field '${field.name}' omits size, which is only allowed for the last field when hasDynamicTail is true`,
        );
      }
      if (numericSpec !== undefined) {
        throw new StructCodecError(
          `Invalid struct schema '${schema.name}': fixed-width integer field '${field.name}' of type '${field.type}' must specify size ${numericSpec.width}`,
        );
      }
      continue;
    }

    if (isLast && schema.hasDynamicTail) {
      throw new StructCodecError(
        `Invalid struct schema '${schema.name}': last field '${field.name}' must omit size when hasDynamicTail is true`,
      );
    }

    if (!Number.isInteger(field.size) || field.size <= 0) {
      throw new StructCodecError(
        `Invalid struct schema '${schema.name}': field '${field.name}' size must be a positive integer, got ${field.size}`,
      );
    }

    if (numericSpec !== undefined && field.size !== numericSpec.width) {
      throw new StructCodecError(
        `Invalid struct schema '${schema.name}': field '${field.name}' of type '${field.type}' must have size ${numericSpec.width}, got ${field.size}`,
      );
    }

    expectedOffset += field.size;
  }

  const lastField = schema.fields[schema.fields.length - 1];
  const hasDynamicNestedStructTail = schema.hasDynamicTail && lastField.struct !== undefined;

  if (hasDynamicNestedStructTail) {
    if (schema.fixedSize < expectedOffset) {
      throw new StructCodecError(
        `Invalid struct schema '${schema.name}': fixedSize is ${schema.fixedSize}, which is smaller than fixed prefix total ${expectedOffset} bytes`,
      );
    }
  } else if (expectedOffset !== schema.fixedSize) {
    throw new StructCodecError(
      `Invalid struct schema '${schema.name}': fixedSize is ${schema.fixedSize}, but fixed fields total ${expectedOffset} bytes`,
    );
  }
}

function validateNestedStructFieldSizes(schema: ArtifactStruct, nestedCodecs: Map<string, StructCodec>): void {
  for (const field of schema.fields) {
    if (!field.struct) continue;
    const inner = nestedCodecs.get(field.struct)?.schema;
    if (!inner) continue;

    if (field.size === undefined) {
      if (!inner.hasDynamicTail) {
        throw new StructCodecError(
          `Invalid struct schema '${schema.name}': dynamic tail field '${field.name}' references fixed-size struct '${inner.name}' and must specify size ${inner.fixedSize}`,
        );
      }
      const expectedFixedSize = field.offset + inner.fixedSize;
      if (schema.fixedSize !== expectedFixedSize) {
        throw new StructCodecError(
          `Invalid struct schema '${schema.name}': fixedSize is ${schema.fixedSize}, expected ${expectedFixedSize} for dynamic nested struct field '${field.name}' ('${inner.name}')`,
        );
      }
    } else if (inner.hasDynamicTail) {
      throw new StructCodecError(
        `Invalid struct schema '${schema.name}': fixed-size field '${field.name}' cannot reference dynamic-tail struct '${inner.name}' with size ${field.size}`,
      );
    } else if (inner.fixedSize !== field.size) {
      throw new StructCodecError(
        `Invalid struct schema '${schema.name}': nested struct field '${field.name}' ('${inner.name}') has size ${field.size}, expected ${inner.fixedSize}`,
      );
    }
  }
}

function encodeFieldValue(
  schema: ArtifactStruct,
  field: ArtifactStructField,
  value: StructFieldInput,
  nestedCodecs: Map<string, StructCodec>,
  strictHex: boolean,
): Uint8Array {
  const numericSpec = parseFixedNumericType(field.type);
  if (numericSpec !== undefined) {
    return encodeFixedNumericField(schema.name, field, value, numericSpec);
  }

  if (field.struct && isPlainRecord(value)) {
    const innerCodec = nestedCodecs.get(field.struct);
    if (!innerCodec) {
      throw new StructCodecError(
        `Field '${field.name}' of struct '${schema.name}' is nested struct '${field.struct}'; pass raw bytes or supply 'structs' schemas to createStructCodec`,
      );
    }
    return innerCodec.encode(value, { strictHex });
  }

  const bytes = parseBytesInput(value, `field '${field.name}' of struct '${schema.name}'`, strictHex);

  if (field.size !== undefined) {
    if (bytes.byteLength !== field.size) {
      throw new StructCodecError(
        `Field '${field.name}' of struct '${schema.name}' requires exactly ${field.size} bytes, got ${bytes.byteLength}`,
      );
    }
  } else if (field.struct) {
    const minTailLength = schema.fixedSize - field.offset;
    if (bytes.byteLength < minTailLength) {
      throw new StructCodecError(
        `Field '${field.name}' of struct '${schema.name}' requires at least ${minTailLength} bytes, got ${bytes.byteLength}`,
      );
    }
  }

  return bytes;
}

function encodeFixedNumericField(
  structName: string,
  field: ArtifactStructField,
  value: StructFieldInput,
  spec: FixedNumericSpec,
): Uint8Array {
  if (typeof value !== 'bigint') {
    throw new StructCodecError(
      `Invalid value for field '${field.name}' of struct '${structName}': expected bigint for '${field.type}'`,
    );
  }

  if (spec.unsigned) {
    const maxValue = (1n << BigInt(spec.width * 8)) - 1n;
    if (value < 0n || value > maxValue) {
      throw new StructCodecError(
        `Value ${value} for field '${field.name}' of struct '${structName}' overflows '${field.type}' (allowed range: [0, ${maxValue}])`,
      );
    }
    return encodeUintAsFixedBytes(value, spec.width);
  }

  const maxValue = (1n << BigInt(spec.width * 8 - 1)) - 1n;
  const minValue = -maxValue;
  if (value < minValue || value > maxValue) {
    throw new StructCodecError(
      `Value ${value} for field '${field.name}' of struct '${structName}' overflows '${field.type}' (allowed range: [${minValue}, ${maxValue}])`,
    );
  }

  return encodeIntAsFixedBytes(value, spec.width);
}

function decodeFieldValue(
  field: ArtifactStructField,
  raw: Uint8Array,
  nestedCodecs: Map<string, StructCodec>,
  strictHex: boolean,
): StructFieldOutput {
  const numericSpec = parseFixedNumericType(field.type);
  if (numericSpec !== undefined) {
    return numericSpec.unsigned
      ? decodeUintFromFixedBytes(raw, numericSpec.width)
      : decodeIntFromFixedBytes(raw, numericSpec.width);
  }

  if (field.struct) {
    const innerCodec = nestedCodecs.get(field.struct);
    if (innerCodec) {
      return innerCodec.decode(raw, { strictHex });
    }
  }

  return raw;
}

function validateDecodedLength(schema: ArtifactStruct, actualLength: number): void {
  if (schema.hasDynamicTail) {
    if (actualLength < schema.fixedSize) {
      throw new StructCodecError(`Struct '${schema.name}' requires at least ${schema.fixedSize} bytes, got ${actualLength}`);
    }
    return;
  }

  if (actualLength !== schema.fixedSize) {
    throw new StructCodecError(`Struct '${schema.name}' requires exactly ${schema.fixedSize} bytes, got ${actualLength}`);
  }
}

function parseBytesInput(value: unknown, context: string, strictHex: boolean): Uint8Array {
  if (value instanceof Uint8Array) return value;

  if (typeof value === 'string') {
    if (strictHex && (value.startsWith('0x') || value.startsWith('0X'))) {
      throw new StructCodecError(
        `Invalid hex string for ${context}: '${value}' ('0x' prefix is not allowed when strictHex is enabled)`,
      );
    }
    const hex = !strictHex && value.startsWith('0x') ? value.slice(2) : value;
    if (!isHex(hex)) {
      throw new StructCodecError(`Invalid hex string for ${context}: '${value}' (expected even-length hexadecimal digits)`);
    }
    return hexToBin(hex);
  }

  throw new StructCodecError(`Invalid value for ${context}: expected Uint8Array or hex string`);
}

function isPlainRecord(value: unknown): value is StructInputRecord {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function concatBytes(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
