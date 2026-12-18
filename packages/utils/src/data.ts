import {
  bigIntToVmNumber,
  binToHex,
  binToUtf8,
  hexToBin,
  isHex,
  isVmNumberError,
  padMinimallyEncodedVmNumber,
  utf8ToBin,
  vmNumberToBigInt,
} from '@bitauth/libauth';

export function encodeBool(bool: boolean): Uint8Array {
  return bool ? encodeInt(1n) : encodeInt(0n);
}

export function decodeBool(encodedBool: Uint8Array): boolean {
  // Any encoding of 0 is false, else true
  for (let i = 0; i < encodedBool.byteLength; i += 1) {
    if (encodedBool[i] !== 0) {
      // Can be negative zero
      if (i === encodedBool.byteLength - 1 && encodedBool[i] === 0x80) return false;
      return true;
    }
  }
  return false;
}

export function encodeInt(int: bigint): Uint8Array {
  return bigIntToVmNumber(int);
}

export function encodeIntAsFixedBytes(int: bigint, byteLength: number): Uint8Array {
  if (!Number.isSafeInteger(byteLength) || byteLength < 1) {
    throw new Error(`byteLength must be a positive safe integer, got ${byteLength}`);
  }
  const minimal = encodeInt(int);
  if (minimal.length > byteLength) throw new Error('value exceeds the requested byteLength');
  return padMinimallyEncodedVmNumber(minimal, byteLength);
}

export function decodeInt(encodedInt: Uint8Array, maxLength: number = Infinity): bigint {
  const options = { maximumVmNumberByteLength: maxLength };
  const result = vmNumberToBigInt(encodedInt, options);

  if (isVmNumberError(result)) {
    throw new Error(result);
  }

  return result;
}

export function decodeIntFromFixedBytes(encodedInt: Uint8Array, byteLength?: number): bigint {
  if (byteLength !== undefined && encodedInt.length !== byteLength) {
    throw new Error(`Expected ${byteLength} bytes, got ${encodedInt.length}`);
  }

  const result = vmNumberToBigInt(encodedInt, {
    requireMinimalEncoding: false,
    maximumVmNumberByteLength: Infinity,
  });

  if (isVmNumberError(result)) {
    throw new Error(result);
  }

  return result;
}

export function encodeString(str: string): Uint8Array {
  return utf8ToBin(str);
}

export function decodeString(encodedString: Uint8Array): string {
  return binToUtf8(encodedString);
}

export function placeholder(size: number): Uint8Array {
  return new Uint8Array(size).fill(0);
}

export function range(start: number, end: number): number[] {
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
}

/**
 * Reverse the byte order of a hex-encoded string (e.g. converting a display-order txid or token
 * category to/from internal Bitcoin Cash VM byte order).
 *
 * @param hex - Even-length hexadecimal string (without `0x` prefix).
 * @returns The byte-reversed lowercase hexadecimal string.
 * @throws If `hex` is not a valid even-length hexadecimal string.
 */
export function reverseHex(hex: string): string {
  if (typeof hex !== 'string' || !isHex(hex)) {
    throw new Error(`Invalid hex string: '${hex}' (expected even-length hexadecimal digits)`);
  }

  return binToHex(hexToBin(hex).reverse());
}
