import { binToHex, hexToBin } from '@bitauth/libauth';
import { ArtifactStruct, createStructCodec } from '../src/index.js';

const loanStateSchema: ArtifactStruct = {
  name: 'LoanState',
  fields: [
    { name: 'id', type: 'byte', size: 1, offset: 0 },
    { name: 'debt', type: 'bytes6', size: 6, offset: 1 },
    { name: 'redeemed', type: 'byte', size: 1, offset: 7 },
  ],
  fixedSize: 8,
  hasDynamicTail: false,
};

const memoPacketSchema: ArtifactStruct = {
  name: 'MemoPacket',
  fields: [
    { name: 'tag', type: 'byte', size: 1, offset: 0 },
    { name: 'nonce', type: 'bytes2', size: 2, offset: 1 },
    { name: 'memo', type: 'bytes', offset: 3 },
  ],
  fixedSize: 3,
  hasDynamicTail: true,
};

const cryptoBundleSchema: ArtifactStruct = {
  name: 'CryptoBundle',
  fields: [
    { name: 'pk', type: 'pubkey', size: 33, offset: 0 },
    { name: 'ds', type: 'datasig', size: 64, offset: 33 },
    { name: 's', type: 'sig', size: 65, offset: 97 },
  ],
  fixedSize: 162,
  hasDynamicTail: false,
};

describe('createStructCodec', () => {
  describe('fixed-size structs', () => {
    const codec = createStructCodec(loanStateSchema);

    it('exposes the underlying schema', () => {
      expect(codec.schema).toBe(loanStateSchema);
    });

    it('encodes and decodes with Uint8Array, raw hex, and 0x-prefixed hex inputs', () => {
      const encoded = codec.encode({
        id: hexToBin('01'),
        debt: 'e80300000000',
        redeemed: '0x00',
      });

      expect(encoded).toEqual(hexToBin('01e8030000000000'));
      expect(codec.encodeHex({ id: '01', debt: '0xe80300000000', redeemed: new Uint8Array([0]) })).toBe('01e8030000000000');

      const decodedFromBytes = codec.decode(encoded);
      expect(decodedFromBytes).toEqual({
        id: hexToBin('01'),
        debt: hexToBin('e80300000000'),
        redeemed: hexToBin('00'),
      });

      expect(codec.decode('01e8030000000000')).toEqual(decodedFromBytes);
      expect(codec.decode('0x01e8030000000000')).toEqual(decodedFromBytes);
    });

    it('returns independent Uint8Array copies on decode', () => {
      const raw = hexToBin('01e8030000000000');
      const decoded = codec.decode(raw);

      raw[0] = 0xff;
      decoded.debt[0] = 0xaa;

      expect(binToHex(decoded.id)).toBe('01');
      expect(raw[1]).toBe(0xe8);
    });

    it('enforces exact byte lengths for pubkey, datasig, and sig fields', () => {
      const cryptoCodec = createStructCodec(cryptoBundleSchema);
      const pk = new Uint8Array(33).fill(0x02);
      const ds = new Uint8Array(64).fill(0x11);
      const s = new Uint8Array(65).fill(0x22);

      const packed = cryptoCodec.encode({ pk, ds, s });
      expect(packed).toHaveLength(162);
      expect(cryptoCodec.decode(packed)).toEqual({ pk, ds, s });

      expect(() => cryptoCodec.encode({ pk: new Uint8Array(32), ds, s })).toThrow(/requires exactly 33 bytes/);
      expect(() => cryptoCodec.encode({ pk, ds: new Uint8Array(63), s })).toThrow(/requires exactly 64 bytes/);
      expect(() => cryptoCodec.encode({ pk, ds, s: new Uint8Array(64) })).toThrow(/requires exactly 65 bytes/);
    });

    it('rejects wrong byte lengths on encode and decode', () => {
      expect(() => codec.encode({ id: '0102', debt: '000000000000', redeemed: '00' })).toThrow(
        /Field 'id' of struct 'LoanState' requires exactly 1 bytes, got 2/,
      );
      expect(() => codec.encode({ id: '01', debt: 'e803', redeemed: '00' })).toThrow(
        /Field 'debt' of struct 'LoanState' requires exactly 6 bytes, got 2/,
      );

      expect(() => codec.decode('01e80300000000')).toThrow(/Struct 'LoanState' requires exactly 8 bytes, got 7/);
      expect(() => codec.decode('01e8030000000000ff')).toThrow(/Struct 'LoanState' requires exactly 8 bytes, got 9/);
    });
  });

  describe('dynamic-tail structs', () => {
    const codec = createStructCodec(memoPacketSchema);

    it('round-trips arbitrary dynamic tail lengths including empty tail', () => {
      const withTail = codec.encode({ tag: 'aa', nonce: '0500', memo: '1122334455667788' });
      expect(binToHex(withTail)).toBe('aa05001122334455667788');
      expect(codec.decode(withTail)).toEqual({
        tag: hexToBin('aa'),
        nonce: hexToBin('0500'),
        memo: hexToBin('1122334455667788'),
      });

      const emptyTailFromBytes = codec.encode({ tag: 'aa', nonce: '0000', memo: new Uint8Array() });
      const emptyTailFromRawHex = codec.encode({ tag: 'aa', nonce: '0000', memo: '' });
      const emptyTailFromPrefixedHex = codec.encode({ tag: 'aa', nonce: '0000', memo: '0x' });

      expect(binToHex(emptyTailFromBytes)).toBe('aa0000');
      expect(emptyTailFromRawHex).toEqual(emptyTailFromBytes);
      expect(emptyTailFromPrefixedHex).toEqual(emptyTailFromBytes);
      expect(codec.decode(emptyTailFromBytes)).toEqual({
        tag: hexToBin('aa'),
        nonce: hexToBin('0000'),
        memo: new Uint8Array(),
      });
    });

    it('rejects data shorter than fixedSize on decode', () => {
      expect(() => codec.decode('aa05')).toThrow(/Struct 'MemoPacket' requires at least 3 bytes, got 2/);
      expect(() => codec.decode(new Uint8Array())).toThrow(/Struct 'MemoPacket' requires at least 3 bytes, got 0/);
    });
  });

  describe('input validation', () => {
    const codec = createStructCodec(loanStateSchema);

    it('rejects missing fields and undefined values', () => {
      expect(() => codec.encode({ id: '01', debt: '000000000000' })).toThrow(
        /Missing required field 'redeemed' for struct 'LoanState'/,
      );
      expect(() => codec.encode({ id: '01', debt: '000000000000', redeemed: undefined as unknown as string })).toThrow(
        /Missing required field 'redeemed' for struct 'LoanState'/,
      );
    });

    it('rejects unexpected extra keys (e.g. typos)', () => {
      expect(() => codec.encode({ id: '01', debtt: '000000000000', debt: '000000000000', redeemed: '00' })).toThrow(
        /Unexpected field 'debtt' for struct 'LoanState'/,
      );
    });

    it('rejects invalid hex strings and non-bytes inputs', () => {
      expect(() => codec.encode({ id: '0', debt: '000000000000', redeemed: '00' })).toThrow(/Invalid hex string/);
      expect(() => codec.encode({ id: 'zz', debt: '000000000000', redeemed: '00' })).toThrow(/Invalid hex string/);
      expect(() => codec.encode({ id: '0x1', debt: '000000000000', redeemed: '00' })).toThrow(/Invalid hex string/);
      expect(() => codec.encode({ id: 1 as unknown as string, debt: '000000000000', redeemed: '00' })).toThrow(
        /expected Uint8Array or hex string/,
      );
      expect(() => codec.encode(null as unknown as Record<string, string>)).toThrow(/Expected an object/);
      expect(() => codec.encode(new Uint8Array(8) as unknown as Record<string, string>)).toThrow(/Expected an object/);
      expect(() => codec.encode(new Date() as unknown as Record<string, string>)).toThrow(/Expected an object/);
      expect(() => codec.encode(new Map() as unknown as Record<string, string>)).toThrow(/Expected an object/);
      expect(() => codec.encode(new Set() as unknown as Record<string, string>)).toThrow(/Expected an object/);
      expect(() => codec.encode(new Int8Array(8) as unknown as Record<string, string>)).toThrow(/Expected an object/);

      expect(() => codec.decode('01e803000000000')).toThrow(/Invalid hex string/);
      expect(() => codec.decode('0xzzzzzzzzzzzzzzzz')).toThrow(/Invalid hex string/);
      expect(() => codec.decode(123n as unknown as string)).toThrow(/expected Uint8Array or hex string/);
    });

    it('decodes a field named __proto__ as an own property without mutating the prototype', () => {
      const protoCodec = createStructCodec({
        name: 'ProtoBox',
        fields: [
          { name: '__proto__', type: 'byte', size: 1, offset: 0 },
          { name: 'tag', type: 'byte', size: 1, offset: 1 },
        ],
        fixedSize: 2,
        hasDynamicTail: false,
      });

      const input = Object.create(null) as Record<string, string>;
      input.__proto__ = 'aa';
      input.tag = 'bb';

      const encoded = protoCodec.encode(input);
      expect(binToHex(encoded)).toBe('aabb');

      const decoded = protoCodec.decode(encoded);
      expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(true);
      expect(Object.getOwnPropertyDescriptor(decoded, '__proto__')?.value).toEqual(hexToBin('aa'));
      expect(decoded.tag).toEqual(hexToBin('bb'));
    });
  });

  describe('schema validation', () => {
    it('rejects empty fields, empty name, or null/primitive field entries', () => {
      expect(() =>
        createStructCodec({ name: '', fields: loanStateSchema.fields, fixedSize: 8, hasDynamicTail: false }),
      ).toThrow(/non-empty string/);
      expect(() => createStructCodec({ name: 'Empty', fields: [], fixedSize: 0, hasDynamicTail: false })).toThrow(
        /non-empty array/,
      );
      expect(() =>
        createStructCodec({
          name: 'NullField',
          fields: [null as unknown as ArtifactStruct['fields'][number]],
          fixedSize: 0,
          hasDynamicTail: false,
        }),
      ).toThrow(/field at index 0 must be an object/);
      expect(() =>
        createStructCodec({
          name: 'PrimitiveField',
          fields: ['bad' as unknown as ArtifactStruct['fields'][number]],
          fixedSize: 0,
          hasDynamicTail: false,
        }),
      ).toThrow(/field at index 0 must be an object/);
    });

    it('rejects non-contiguous offsets', () => {
      expect(() =>
        createStructCodec({
          name: 'BadOffset',
          fields: [
            { name: 'a', type: 'byte', size: 1, offset: 0 },
            { name: 'b', type: 'byte', size: 1, offset: 2 },
          ],
          fixedSize: 2,
          hasDynamicTail: false,
        }),
      ).toThrow(/has offset 2, expected 1/);
    });

    it('rejects invalid dynamic tail declarations', () => {
      // Missing size on non-last field
      expect(() =>
        createStructCodec({
          name: 'MidDynamic',
          fields: [
            { name: 'a', type: 'bytes', offset: 0 },
            { name: 'b', type: 'byte', size: 1, offset: 0 },
          ],
          fixedSize: 1,
          hasDynamicTail: true,
        }),
      ).toThrow(/only allowed for the last field/);

      // Missing size when hasDynamicTail is false
      expect(() =>
        createStructCodec({
          name: 'FlagMismatch',
          fields: [{ name: 'a', type: 'bytes', offset: 0 }],
          fixedSize: 0,
          hasDynamicTail: false,
        }),
      ).toThrow(/hasDynamicTail is true/);

      // Last field has size when hasDynamicTail is true
      expect(() =>
        createStructCodec({
          name: 'DynamicWithFixedLast',
          fields: [{ name: 'a', type: 'byte', size: 1, offset: 0 }],
          fixedSize: 1,
          hasDynamicTail: true,
        }),
      ).toThrow(/must omit size when hasDynamicTail is true/);
    });

    it('rejects fixedSize mismatch and duplicate field names', () => {
      expect(() =>
        createStructCodec({
          ...loanStateSchema,
          fixedSize: 9,
        }),
      ).toThrow(/fixedSize is 9, but fixed fields total 8/);

      expect(() =>
        createStructCodec({
          name: 'DupField',
          fields: [
            { name: 'a', type: 'byte', size: 1, offset: 0 },
            { name: 'a', type: 'byte', size: 1, offset: 1 },
          ],
          fixedSize: 2,
          hasDynamicTail: false,
        }),
      ).toThrow(/duplicate field 'a'/);
    });
  });
});
