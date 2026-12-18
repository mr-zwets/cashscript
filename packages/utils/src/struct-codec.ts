import { binToHex, hexToBin, isHex } from '@bitauth/libauth';
import { ArtifactStruct, ArtifactStructField } from './artifact.js';

export type StructFieldInput = Uint8Array | string;
export type StructFieldOutput = Uint8Array;
export type StructInputRecord = Record<string, StructFieldInput>;
export type StructOutputRecord = Record<string, StructFieldOutput>;

export interface StructCodec<
  TInput extends StructInputRecord = StructInputRecord,
  TOutput extends StructOutputRecord = StructOutputRecord,
> {
  readonly schema: ArtifactStruct;
  encode(fields: TInput): Uint8Array;
  encodeHex(fields: TInput): string;
  decode(data: Uint8Array | string): TOutput;
}

/**
 * Create a typed binary codec for a packed CashScript struct schema from `artifact.structs`.
 *
 * Encodes a field record into its exact concatenated byte representation and decodes packed bytes
 * back into per-field `Uint8Array` copies, validating field presence, unexpected keys, hex syntax,
 * and fixed/dynamic byte lengths.
 */
export function createStructCodec<
  TInput extends StructInputRecord = StructInputRecord,
  TOutput extends StructOutputRecord = StructOutputRecord,
>(schema: ArtifactStruct): StructCodec<TInput, TOutput> {
  validateStructSchema(schema);

  const fieldNames = new Set(schema.fields.map((field) => field.name));

  const encode = (fields: TInput): Uint8Array => {
    if (!isPlainRecord(fields)) {
      throw new Error(`Expected an object of fields for struct '${schema.name}'`);
    }

    for (const key of Object.keys(fields)) {
      if (!fieldNames.has(key)) {
        throw new Error(`Unexpected field '${key}' for struct '${schema.name}'`);
      }
    }

    const chunks: Uint8Array[] = [];
    let totalLength = 0;

    for (const field of schema.fields) {
      if (!Object.prototype.hasOwnProperty.call(fields, field.name) || fields[field.name] === undefined) {
        throw new Error(`Missing required field '${field.name}' for struct '${schema.name}'`);
      }

      const chunk = encodeFieldValue(schema.name, field, fields[field.name]);
      chunks.push(chunk);
      totalLength += chunk.byteLength;
    }

    return concatBytes(chunks, totalLength);
  };

  const encodeHex = (fields: TInput): string => binToHex(encode(fields));

  const decode = (data: Uint8Array | string): TOutput => {
    const bytes = parseBytesInput(data, `struct '${schema.name}'`);
    validateDecodedLength(schema, bytes.byteLength);

    const output: StructOutputRecord = {};
    for (const field of schema.fields) {
      const value =
        field.size === undefined ? bytes.slice(field.offset) : bytes.slice(field.offset, field.offset + field.size);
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

function validateStructSchema(schema: ArtifactStruct): void {
  if (!schema || typeof schema !== 'object') {
    throw new Error('Invalid struct schema: expected an object');
  }

  if (typeof schema.name !== 'string' || schema.name.length === 0) {
    throw new Error('Invalid struct schema: struct name must be a non-empty string');
  }

  if (!Array.isArray(schema.fields) || schema.fields.length === 0) {
    throw new Error(`Invalid struct schema '${schema.name}': fields must be a non-empty array`);
  }

  if (!Number.isInteger(schema.fixedSize) || schema.fixedSize < 0) {
    throw new Error(`Invalid struct schema '${schema.name}': fixedSize must be a non-negative integer`);
  }

  if (typeof schema.hasDynamicTail !== 'boolean') {
    throw new Error(`Invalid struct schema '${schema.name}': hasDynamicTail must be a boolean`);
  }

  const seenNames = new Set<string>();
  let expectedOffset = 0;

  for (let i = 0; i < schema.fields.length; i += 1) {
    const field = schema.fields[i];
    const isLast = i === schema.fields.length - 1;

    if (!field || typeof field !== 'object') {
      throw new Error(`Invalid struct schema '${schema.name}': field at index ${i} must be an object`);
    }

    if (typeof field.name !== 'string' || field.name.length === 0) {
      throw new Error(`Invalid struct schema '${schema.name}': field at index ${i} must have a non-empty name`);
    }

    if (seenNames.has(field.name)) {
      throw new Error(`Invalid struct schema '${schema.name}': duplicate field '${field.name}'`);
    }
    seenNames.add(field.name);

    if (field.offset !== expectedOffset) {
      throw new Error(
        `Invalid struct schema '${schema.name}': field '${field.name}' has offset ${field.offset}, expected ${expectedOffset}`,
      );
    }

    if (field.size === undefined) {
      if (!isLast || !schema.hasDynamicTail) {
        throw new Error(
          `Invalid struct schema '${schema.name}': field '${field.name}' omits size, which is only allowed for the last field when hasDynamicTail is true`,
        );
      }
      continue;
    }

    if (isLast && schema.hasDynamicTail) {
      throw new Error(
        `Invalid struct schema '${schema.name}': last field '${field.name}' must omit size when hasDynamicTail is true`,
      );
    }

    if (!Number.isInteger(field.size) || field.size <= 0) {
      throw new Error(
        `Invalid struct schema '${schema.name}': field '${field.name}' size must be a positive integer, got ${field.size}`,
      );
    }

    expectedOffset += field.size;
  }

  if (expectedOffset !== schema.fixedSize) {
    throw new Error(
      `Invalid struct schema '${schema.name}': fixedSize is ${schema.fixedSize}, but fixed fields total ${expectedOffset} bytes`,
    );
  }
}

function encodeFieldValue(structName: string, field: ArtifactStructField, value: StructFieldInput): Uint8Array {
  const bytes = parseBytesInput(value, `field '${field.name}' of struct '${structName}'`);

  if (field.size !== undefined && bytes.byteLength !== field.size) {
    throw new Error(
      `Field '${field.name}' of struct '${structName}' requires exactly ${field.size} bytes, got ${bytes.byteLength}`,
    );
  }

  return bytes;
}

function validateDecodedLength(schema: ArtifactStruct, actualLength: number): void {
  if (schema.hasDynamicTail) {
    if (actualLength < schema.fixedSize) {
      throw new Error(`Struct '${schema.name}' requires at least ${schema.fixedSize} bytes, got ${actualLength}`);
    }
    return;
  }

  if (actualLength !== schema.fixedSize) {
    throw new Error(`Struct '${schema.name}' requires exactly ${schema.fixedSize} bytes, got ${actualLength}`);
  }
}

function parseBytesInput(value: Uint8Array | string, context: string): Uint8Array {
  if (value instanceof Uint8Array) return value;

  if (typeof value === 'string') {
    const hex = value.startsWith('0x') ? value.slice(2) : value;
    if (!isHex(hex)) {
      throw new Error(`Invalid hex string for ${context}: '${value}' (expected even-length hexadecimal digits)`);
    }
    return hexToBin(hex);
  }

  throw new Error(`Invalid value for ${context}: expected Uint8Array or hex string`);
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
