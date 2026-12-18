import { binToHex, hexToBin } from '@bitauth/libauth';
import { ArtifactStruct, StructCodecError, createStructCodec } from '../src/index.js';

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
      (decoded.debt as Uint8Array)[0] = 0xaa;

      expect(binToHex(decoded.id as Uint8Array)).toBe('01');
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

  describe('fixed-width signed integer fields (int8..int64)', () => {
    const intWidthsSchema: ArtifactStruct = {
      name: 'SignedRecord',
      fields: [
        { name: 'tag', type: 'bytes1', size: 1, offset: 0 },
        { name: 'i1', type: 'int8', size: 1, offset: 1 },
        { name: 'i2', type: 'int16', size: 2, offset: 2 },
        { name: 'i4', type: 'int32', size: 4, offset: 4 },
        { name: 'i6', type: 'int48', size: 6, offset: 8 },
        { name: 'i8', type: 'int64', size: 8, offset: 14 },
      ],
      fixedSize: 22,
      hasDynamicTail: false,
    };

    const codec = createStructCodec(intWidthsSchema);

    it('round-trips zero, positive, negative, and boundary CashVM sign-magnitude values', () => {
      const max8 = (1n << 63n) - 1n;
      const min8 = -max8;

      const packed = codec.encode({
        tag: '01',
        i1: -127n,
        i2: 32767n,
        i4: 0n,
        i6: -1000n,
        i8: max8,
      });

      expect(packed).toHaveLength(22);
      // i1 = -127 -> ff; i2 = 32767 -> ff7f; i4 = 0 -> 00000000; i6 = -1000 -> e80300000080; i8 = 2^63-1 -> ffffffffffffff7f
      expect(binToHex(packed)).toBe('01ffff7f00000000e80300000080ffffffffffffff7f');
      expect(codec.decode(packed)).toEqual({
        tag: hexToBin('01'),
        i1: -127n,
        i2: 32767n,
        i4: 0n,
        i6: -1000n,
        i8: max8,
      });

      const packedMin = codec.encode({
        tag: '02',
        i1: 127n,
        i2: -32767n,
        i4: -1n,
        i6: 1000n,
        i8: min8,
      });
      expect(codec.decode(packedMin)).toEqual({
        tag: hexToBin('02'),
        i1: 127n,
        i2: -32767n,
        i4: -1n,
        i6: 1000n,
        i8: min8,
      });

      // Negative zero (int8: 0x80, int32: 0x00000080) decodes cleanly to 0n (matching OP_BIN2NUM)
      const negZeroPacked = hexToBin('01800000000000800000000000000000000000000000');
      const decodedNegZero = codec.decode(negZeroPacked);
      expect(decodedNegZero.i1).toBe(0n);
      expect(decodedNegZero.i4).toBe(0n);
    });

    it('rejects overflow values and non-bigint inputs clearly', () => {
      const base = { tag: '01', i1: 0n, i2: 0n, i4: 0n, i6: 0n, i8: 0n };
      expect(() => codec.encode({ ...base, i1: 128n })).toThrow(/overflows 'int8'/);
      expect(() => codec.encode({ ...base, i1: -128n })).toThrow(/overflows 'int8'/);
      expect(() => codec.encode({ ...base, i2: 32768n })).toThrow(/overflows 'int16'/);
      expect(() => codec.encode({ ...base, i8: 1n << 63n })).toThrow(/overflows 'int64'/);
      expect(() => codec.encode({ ...base, i8: -(1n << 63n) })).toThrow(/overflows 'int64'/);
      expect(() => codec.encode({ ...base, i4: '00000000' })).toThrow(/expected bigint for 'int32'/);
    });

    it('validates intN schema size matches type width', () => {
      expect(() =>
        createStructCodec({
          name: 'BadIntWidth',
          fields: [{ name: 'n', type: 'int32', size: 8, offset: 0 }],
          fixedSize: 8,
          hasDynamicTail: false,
        }),
      ).toThrow(/type 'int32' must have size 4, got 8/);
    });
  });

  describe('nested struct fields', () => {
    const innerSchema: ArtifactStruct = {
      name: 'RateCfg',
      fields: [
        { name: 'minRate', type: 'int16', size: 2, offset: 0 },
        { name: 'maxRate', type: 'int16', size: 2, offset: 2 },
        { name: 'flag', type: 'bytes1', size: 1, offset: 4 },
      ],
      fixedSize: 5,
      hasDynamicTail: false,
    };

    const outerSchema: ArtifactStruct = {
      name: 'VaultHeader',
      fields: [
        { name: 'cfg', type: 'bytes5', struct: 'RateCfg', size: 5, offset: 0 },
        { name: 'debt', type: 'int48', size: 6, offset: 5 },
      ],
      fixedSize: 11,
      hasDynamicTail: false,
    };

    const dynamicInnerSchema: ArtifactStruct = {
      name: 'TaggedBody',
      fields: [
        { name: 'kind', type: 'bytes1', size: 1, offset: 0 },
        { name: 'payload', type: 'bytes', offset: 1 },
      ],
      fixedSize: 1,
      hasDynamicTail: true,
    };

    const dynamicOuterSchema: ArtifactStruct = {
      name: 'Envelope',
      fields: [
        { name: 'seq', type: 'int32', size: 4, offset: 0 },
        { name: 'body', type: 'bytes', struct: 'TaggedBody', offset: 4 },
      ],
      fixedSize: 5,
      hasDynamicTail: true,
    };

    it('supports standalone createStructCodec(schema) with raw bytes for nested struct fields', () => {
      const standalone = createStructCodec(outerSchema);
      const packed = standalone.encode({ cfg: '05000a0001', debt: 500n });
      expect(binToHex(packed)).toBe('05000a0001f40100000000');
      expect(standalone.decode(packed)).toEqual({
        cfg: hexToBin('05000a0001'),
        debt: 500n,
      });

      expect(() => standalone.encode({ cfg: { minRate: 5n, maxRate: 10n, flag: '01' }, debt: 500n })).toThrow(
        /supply 'structs' schemas/,
      );
    });

    it('recursively encodes and decodes nested structs when structs schemas are supplied', () => {
      const structs = [innerSchema, outerSchema];
      const codec = createStructCodec(outerSchema, structs);

      const packedFromObj = codec.encode({
        cfg: { minRate: 5n, maxRate: 10n, flag: '01' },
        debt: 500n,
      });
      const packedFromRaw = codec.encode({
        cfg: '05000a0001',
        debt: 500n,
      });
      expect(packedFromObj).toEqual(packedFromRaw);
      expect(codec.decode(packedFromObj)).toEqual({
        cfg: { minRate: 5n, maxRate: 10n, flag: hexToBin('01') },
        debt: 500n,
      });
    });

    it('handles dynamic-tail nested struct fields in both standalone and recursive modes', () => {
      const standalone = createStructCodec(dynamicOuterSchema);
      const packedRaw = standalone.encode({ seq: 7n, body: 'aa112233' });
      expect(binToHex(packedRaw)).toBe('07000000aa112233');
      expect(standalone.decode(packedRaw)).toEqual({ seq: 7n, body: hexToBin('aa112233') });
      expect(() => standalone.encode({ seq: 7n, body: '' })).toThrow(/requires at least 1 bytes/);
      expect(() => standalone.decode('07000000')).toThrow(/requires at least 5 bytes/);

      const recursive = createStructCodec(dynamicOuterSchema, [dynamicInnerSchema, dynamicOuterSchema]);
      const packedNested = recursive.encode({ seq: 7n, body: { kind: 'aa', payload: '112233' } });
      expect(packedNested).toEqual(packedRaw);
      expect(recursive.decode(packedNested)).toEqual({
        seq: 7n,
        body: { kind: hexToBin('aa'), payload: hexToBin('112233') },
      });
    });

    it('rejects circular nested struct schemas', () => {
      const cycA: ArtifactStruct = {
        name: 'CycA',
        fields: [{ name: 'b', type: 'bytes1', struct: 'CycB', size: 1, offset: 0 }],
        fixedSize: 1,
        hasDynamicTail: false,
      };
      const cycB: ArtifactStruct = {
        name: 'CycB',
        fields: [{ name: 'a', type: 'bytes1', struct: 'CycA', size: 1, offset: 0 }],
        fixedSize: 1,
        hasDynamicTail: false,
      };

      expect(() => createStructCodec(cycA, [cycA, cycB])).toThrow(/circular struct reference/);
    });

    it('rejects dynamic tail referencing fixed-size inner struct and fixed field referencing dynamic inner struct', () => {
      const dynamicTailFixedInner: ArtifactStruct = {
        name: 'BadDynamicTail',
        fields: [
          { name: 'seq', type: 'int32', size: 4, offset: 0 },
          { name: 'cfg', type: 'bytes', struct: 'RateCfg', offset: 4 },
        ],
        fixedSize: 9,
        hasDynamicTail: true,
      };
      expect(() => createStructCodec(dynamicTailFixedInner, [innerSchema, dynamicTailFixedInner])).toThrow(
        /dynamic tail field 'cfg' references fixed-size struct 'RateCfg' and must specify size 5/,
      );

      const fixedFieldDynamicInner: ArtifactStruct = {
        name: 'BadFixedField',
        fields: [
          { name: 'body', type: 'bytes1', struct: 'TaggedBody', size: 1, offset: 0 },
          { name: 'seq', type: 'int32', size: 4, offset: 1 },
        ],
        fixedSize: 5,
        hasDynamicTail: false,
      };
      expect(() => createStructCodec(fixedFieldDynamicInner, [dynamicInnerSchema, fixedFieldDynamicInner])).toThrow(
        /fixed-size field 'body' cannot reference dynamic-tail struct 'TaggedBody' with size 1/,
      );
    });
  });

  describe('const-inferred static typing', () => {
    it('infers exact field names and value types for as-const flat, non-const array, widened, and optional schemas', () => {
      const rateSchema = {
        name: 'RateCfg',
        fields: [
          { name: 'minRate', type: 'int16', size: 2, offset: 0 },
          { name: 'maxRate', type: 'int16', size: 2, offset: 2 },
          { name: 'flag', type: 'bytes1', size: 1, offset: 4 },
        ],
        fixedSize: 5,
        hasDynamicTail: false,
      } as const;

      const vaultSchema = {
        name: 'VaultHeader',
        fields: [
          { name: 'cfg', type: 'bytes5', struct: 'RateCfg', size: 5, offset: 0 },
          { name: 'debt', type: 'int48', size: 6, offset: 5 },
        ],
        fixedSize: 11,
        hasDynamicTail: false,
      } as const;

      const rateCodec = createStructCodec(rateSchema);
      const encodedRate = rateCodec.encode({ minRate: 5n, maxRate: 10n, flag: '01' });
      const decodedRate = rateCodec.decode(encodedRate);
      const minRate: bigint = decodedRate.minRate;
      const flag: Uint8Array = decodedRate.flag;
      expect(minRate).toBe(5n);
      expect(binToHex(flag)).toBe('01');

      // as-const tuple structs array
      const schemas = [rateSchema, vaultSchema] as const;
      const vaultCodec = createStructCodec(vaultSchema, schemas);
      const encodedVault = vaultCodec.encode({ cfg: { minRate: 5n, maxRate: 10n, flag: '01' }, debt: 500n });
      const encodedVaultRaw = vaultCodec.encode({ cfg: encodedRate, debt: 500n });
      expect(encodedVault).toEqual(encodedVaultRaw);

      const decodedVault = vaultCodec.decode(encodedVault);
      const nestedMinRate: bigint = decodedVault.cfg.minRate;
      const nestedFlag: Uint8Array = decodedVault.cfg.flag;
      const debt: bigint = decodedVault.debt;
      expect(nestedMinRate).toBe(5n);
      expect(binToHex(nestedFlag)).toBe('01');
      expect(debt).toBe(500n);

      // Non-const array literal `[rateSchema, vaultSchema]` also infers exact nested types
      const nonConstArrayCodec = createStructCodec(vaultSchema, [rateSchema, vaultSchema]);
      const encodedFromNonConst = nonConstArrayCodec.encode({
        cfg: { minRate: 7n, maxRate: 12n, flag: '02' },
        debt: 600n,
      });
      const decodedFromNonConst = nonConstArrayCodec.decode(encodedFromNonConst);
      const nonConstMinRate: bigint = decodedFromNonConst.cfg.minRate;
      expect(nonConstMinRate).toBe(7n);
      expect(decodedFromNonConst.debt).toBe(600n);

      // Widened `readonly ArtifactStruct[]` soundly widens nested field input/output (never mis-infers Uint8Array)
      const widenedStructs: readonly ArtifactStruct[] = [rateSchema, vaultSchema];
      const widenedVaultCodec = createStructCodec(vaultSchema, widenedStructs);
      const encodedWidened = widenedVaultCodec.encode({
        cfg: { minRate: 5n, maxRate: 10n, flag: '01' },
        debt: 500n,
      });
      const decodedWidened = widenedVaultCodec.decode(encodedWidened);
      expect(decodedWidened.debt).toBe(500n);
      expect(decodedWidened.cfg).toEqual({ minRate: 5n, maxRate: 10n, flag: hexToBin('01') });

      // Optional `typeof schemas | undefined` soundly unions nested output with Uint8Array
      const optionalStructs = schemas as typeof schemas | undefined;
      const optionalVaultCodec = createStructCodec(vaultSchema, optionalStructs);
      const decodedOptional = optionalVaultCodec.decode(encodedVault);
      expect(decodedOptional.cfg).toEqual({ minRate: 5n, maxRate: 10n, flag: hexToBin('01') });

      // Explicit generic parameters remain supported on widened ArtifactStruct schemas
      type CustomInput = { id: Uint8Array | string; debt: Uint8Array | string; redeemed: Uint8Array | string };
      type CustomOutput = { id: Uint8Array; debt: Uint8Array; redeemed: Uint8Array };
      const explicitCodec = createStructCodec<CustomInput, CustomOutput>(loanStateSchema);
      const decodedExplicit = explicitCodec.decode(explicitCodec.encode({ id: '01', debt: '000000000000', redeemed: '00' }));
      const explicitId: Uint8Array = decodedExplicit.id;
      expect(binToHex(explicitId)).toBe('01');

      if (false as boolean) {
        // @ts-expect-error int16 field requires bigint, not string
        rateCodec.encode({ minRate: '0500', maxRate: 10n, flag: '01' });
        // @ts-expect-error missing required field
        rateCodec.encode({ minRate: 5n, maxRate: 10n });
        // @ts-expect-error unknown property on decoded struct
        void decodedRate.nonExistent;
        // @ts-expect-error wrong nested field type
        vaultCodec.encode({ cfg: { minRate: '0500', maxRate: 10n, flag: '01' }, debt: 500n });
        // @ts-expect-error unknown property on decoded nested struct
        void decodedVault.cfg.nonExistent;
        // @ts-expect-error wrong nested field type with non-const array literal
        nonConstArrayCodec.encode({ cfg: { minRate: '0700', maxRate: 12n, flag: '02' }, debt: 600n });
        // @ts-expect-error widened structs output may be StructOutputRecord, not narrowed Uint8Array
        const badWidenedBytes: Uint8Array = decodedWidened.cfg;
        void badWidenedBytes;
        // @ts-expect-error optional structs output may be Uint8Array, not guaranteed decoded object
        void decodedOptional.cfg.minRate;
      }
    });
  });

  describe('unsigned fixed-width integer fields (uint8..uint64), StructCodecError, and strictHex', () => {
    const uintSchema = {
      name: 'TimestampHeader',
      fields: [
        { name: 'version', type: 'uint8', size: 1, offset: 0 },
        { name: 'timestamp', type: 'uint32', size: 4, offset: 1 },
        { name: 'nonce', type: 'uint64', size: 8, offset: 5 },
      ],
      fixedSize: 13,
      hasDynamicTail: false,
    } as const;

    it('round-trips uint8..uint64 values including Y2038 timestamp 0xffffffffn and uint64 max with static bigint inference', () => {
      const codec = createStructCodec(uintSchema);
      const packed = codec.encode({
        version: 0x80n,
        timestamp: 0xffffffffn,
        nonce: 0xffffffffffffffffn,
      });

      expect(binToHex(packed)).toBe('80ffffffffffffffffffffffff');
      const decoded = codec.decode(packed);
      const version: bigint = decoded.version;
      const timestamp: bigint = decoded.timestamp;
      const nonce: bigint = decoded.nonce;
      expect(version).toBe(128n);
      expect(timestamp).toBe(0xffffffffn);
      expect(nonce).toBe(0xffffffffffffffffn);

      const zeroPacked = codec.encode({ version: 0n, timestamp: 0n, nonce: 0n });
      expect(codec.decode(zeroPacked)).toEqual({ version: 0n, timestamp: 0n, nonce: 0n });

      if (false as boolean) {
        // @ts-expect-error uint32 field requires bigint, not hex string
        codec.encode({ version: 1n, timestamp: 'ffffffff', nonce: 0n });
      }
    });

    it('throws StructCodecError on negative/overflow uint values, invalid schemas, and validation failures', () => {
      const codec = createStructCodec(uintSchema);
      expect(() => codec.encode({ version: -1n, timestamp: 0n, nonce: 0n })).toThrow(StructCodecError);
      expect(() => codec.encode({ version: 256n, timestamp: 0n, nonce: 0n })).toThrow(StructCodecError);
      expect(() => codec.encode({ version: 0n, timestamp: 1n << 32n, nonce: 0n })).toThrow(StructCodecError);
      expect(() => codec.encode({ version: 0n, timestamp: 0n, nonce: 1n << 64n })).toThrow(StructCodecError);
      expect(() => codec.decode('00')).toThrow(StructCodecError);
      expect(() => codec.decode('zz')).toThrow(StructCodecError);

      try {
        codec.encode({ version: -1n, timestamp: 0n, nonce: 0n });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(StructCodecError);
        expect((err as Error).name).toBe('StructCodecError');
      }

      expect(() =>
        createStructCodec({
          name: 'BadUintWidth',
          fields: [{ name: 'ts', type: 'uint32', size: 8, offset: 0 }],
          fixedSize: 8,
          hasDynamicTail: false,
        }),
      ).toThrow(StructCodecError);
    });

    it('rejects 0x-prefixed hex strings with StructCodecError when strictHex is enabled', () => {
      const strictCodec = createStructCodec(loanStateSchema, undefined, { strictHex: true });
      const lenientCodec = createStructCodec(loanStateSchema);

      const rawHex = '01e8030000000000';
      const prefixedHex = `0x${rawHex}`;
      const upperPrefixedHex = `0X${rawHex}`;

      // Codec-level strictHex: true rejects 0x/0X on decode and encode
      expect(strictCodec.decode(rawHex)).toEqual(lenientCodec.decode(rawHex));
      expect(() => strictCodec.decode(prefixedHex)).toThrow(StructCodecError);
      expect(() => strictCodec.decode(upperPrefixedHex)).toThrow(StructCodecError);
      expect(() => strictCodec.encode({ id: '0x01', debt: 'e80300000000', redeemed: '00' })).toThrow(StructCodecError);

      // Call-level { strictHex: true } on default codec rejects 0x-prefixed strings
      expect(lenientCodec.decode(prefixedHex)).toEqual(lenientCodec.decode(rawHex));
      expect(() => lenientCodec.decode(prefixedHex, { strictHex: true })).toThrow(StructCodecError);
      expect(() => lenientCodec.encode({ id: '0x01', debt: 'e80300000000', redeemed: '00' }, { strictHex: true })).toThrow(
        StructCodecError,
      );

      // Call-level { strictHex: false } overrides codec-level { strictHex: true }
      expect(strictCodec.decode(prefixedHex, { strictHex: false })).toEqual(lenientCodec.decode(rawHex));
    });
  });
});
