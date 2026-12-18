import { hexToBin, utf8ToBin } from '@bitauth/libauth';
import {
  asmToBytecode,
  asmToScript,
  bytecodeToAsm,
  bytecodeToScript,
  calculateBytesize,
  countOpcodes,
  encodeNullDataScript,
  FullLocationData,
  generateContractBytecodeScript,
  Op,
  optimiseBytecode,
  PositionHint,
  scriptToAsm,
  scriptToBytecode,
} from '../src/index.js';
import { fixtures } from './script.fixture.js';

describe('script utils', () => {
  describe('scriptToAsm()', () => {
    fixtures.forEach(({ name, script, asm }) => {
      it(`should convert script to asm for "${name}"`, () => {
        expect(scriptToAsm(script)).toEqual(asm);
      });
    });
  });

  describe('asmToScript()', () => {
    fixtures.forEach(({ name, script, asm }) => {
      it(`should convert asm to script for "${name}"`, () => {
        expect(asmToScript(asm)).toEqual(script);
      });
    });
  });

  describe('scriptToBytecode()', () => {
    fixtures.forEach(({ name, script, bytecode }) => {
      it(`should convert script to bytecode for "${name}"`, () => {
        expect(scriptToBytecode(script)).toEqual(bytecode);
      });
    });
  });

  describe('bytecodeToScript()', () => {
    fixtures.forEach(({ name, script, bytecode }) => {
      it(`should convert bytecode to script for "${name}"`, () => {
        expect(bytecodeToScript(bytecode)).toEqual(script);
      });
    });
  });

  describe('asmToBytecode()', () => {
    fixtures.forEach(({ name, asm, bytecode }) => {
      it(`should convert asm to bytecode for "${name}"`, () => {
        expect(asmToBytecode(asm)).toEqual(bytecode);
      });
    });

    it('should throw on an unknown opcode instead of encoding it as OP_0', () => {
      expect(() => asmToBytecode('OP_1 OP_NOT_AN_OPCODE')).toThrow("Unknown opcode 'OP_NOT_AN_OPCODE' in ASM");
      expect(() => asmToBytecode('OP_toString')).toThrow("Unknown opcode 'OP_toString' in ASM");
    });

    it('should throw on data that is not hex or has an odd number of digits', () => {
      expect(() => asmToBytecode('OP_1 zz')).toThrow("Invalid data 'zz' in ASM");
      expect(() => asmToBytecode('abc')).toThrow("Invalid data 'abc' in ASM");
      expect(() => asmToBytecode('<0xabc>')).toThrow("Invalid data '<0xabc>' in ASM");
    });

    it('should encode every opcode name that bytecodeToAsm produces', () => {
      for (let opcode = Op.OP_1NEGATE; opcode <= 0xff; opcode += 1) {
        const bytecode = Uint8Array.of(opcode);
        expect(asmToBytecode(bytecodeToAsm(bytecode))).toEqual(bytecode);
      }
    });
  });

  describe('bytecodeToAsm()', () => {
    fixtures.forEach(({ name, asm, bytecode }) => {
      it(`should convert bytecode to asm for "${name}"`, () => {
        expect(bytecodeToAsm(bytecode)).toEqual(asm);
      });
    });
  });

  describe('countOpcodes()', () => {
    fixtures.forEach(({ name, script, opcount }) => {
      it(`should count opcodes for "${name}"`, () => {
        expect(countOpcodes(script)).toEqual(opcount);
      });
    });
  });

  describe('calculateBytesize()', () => {
    fixtures.forEach(({ name, script, bytesize }) => {
      it(`should count opcodes for "${name}"`, () => {
        expect(calculateBytesize(script)).toEqual(bytesize);
      });
    });
  });

  describe('encodeNullDataScript()', () => {
    it('should encode an SLP genesis', () => {
      const input = [
        hexToBin('534c5000'),
        hexToBin('01'),
        utf8ToBin('GENESIS'),
        utf8ToBin('CSS'),
        utf8ToBin('CashScriptSLP'),
        utf8ToBin('https://cashscript.org/'),
        utf8ToBin(''),
        hexToBin('08'),
        hexToBin('02'),
        hexToBin('0000000000000001'),
      ];

      const output = hexToBin(
        '04534c500001010747454e45534953034353530d43617368536372697074534c501768747470733a2f2f636173687363726970742e6f72672f4c0001080102080000000000000001',
      );

      expect(encodeNullDataScript(input)).toEqual(output);
    });
  });

  describe('generateContractBytecodeScript()', () => {
    it('should add the constructor arguments in reverse order before the base script', () => {
      const baseScript = [Op.OP_HASH160, Op.OP_EQUALVERIFY, Op.OP_CHECKSIG];
      const encodedConstructorArgs = [hexToBin('01'), hexToBin('02')];

      expect(generateContractBytecodeScript(baseScript, encodedConstructorArgs)).toEqual([
        hexToBin('02'),
        hexToBin('01'),
        ...baseScript,
      ]);
    });

    it('should not change the passed constructor arguments', () => {
      const encodedConstructorArgs = [hexToBin('01'), hexToBin('02')];

      generateContractBytecodeScript([Op.OP_CHECKSIG], encodedConstructorArgs);

      expect(encodedConstructorArgs).toEqual([hexToBin('01'), hexToBin('02')]);
    });
  });

  describe('optimiseBytecode()', () => {
    const makeLocations = (count: number): FullLocationData =>
      Array.from({ length: count }, (_, i) => ({
        location: { start: { line: 1, column: i }, end: { line: 1, column: i + 1 } },
        positionHint: PositionHint.START,
      }));

    const runOpt = (asm: string): string => {
      const script = asmToScript(asm);
      const result = optimiseBytecode(script, makeLocations(script.length), [], [], [], [], 0);
      expect(result.locationData).toHaveLength(result.script.length);
      return scriptToAsm(result.script);
    };

    it('applies formally verified peephole rules folded into optimisationReplacements', () => {
      expect(runOpt('OP_SWAP OP_ROT OP_ROT')).toBe('OP_ROT OP_SWAP');
      expect(runOpt('OP_ROT OP_ROT OP_SWAP')).toBe('OP_SWAP OP_ROT');
      expect(runOpt('OP_TOALTSTACK OP_DROP OP_FROMALTSTACK')).toBe('OP_NIP');
      expect(runOpt('OP_TOALTSTACK OP_2DROP OP_FROMALTSTACK')).toBe('OP_NIP OP_NIP');
      expect(runOpt('OP_SWAP OP_BIN2NUM OP_NIP')).toBe('OP_DROP OP_BIN2NUM');
      expect(runOpt('OP_NEGATE OP_ADD')).toBe('OP_SUB');
      expect(runOpt('OP_NEGATE OP_SUB')).toBe('OP_ADD');
      expect(runOpt('OP_DUP OP_ROT OP_EQUALVERIFY')).toBe('OP_TUCK OP_EQUALVERIFY');
      expect(runOpt('OP_DUP OP_ROT OP_LESSTHAN')).toBe('OP_TUCK OP_GREATERTHAN');
      expect(runOpt('OP_ROT OP_LESSTHAN OP_NIP')).toBe('OP_NIP OP_GREATERTHAN');
      expect(runOpt('OP_ROT OP_GREATERTHAN OP_NIP')).toBe('OP_NIP OP_LESSTHAN');
      expect(runOpt('OP_ROT OP_LESSTHANOREQUAL OP_NIP')).toBe('OP_NIP OP_GREATERTHANOREQUAL');
      expect(runOpt('OP_ROT OP_GREATERTHANOREQUAL OP_NIP')).toBe('OP_NIP OP_LESSTHANOREQUAL');
      expect(runOpt('OP_ROT OP_ADD OP_NIP')).toBe('OP_NIP OP_ADD');
      expect(runOpt('OP_ROT OP_MUL OP_NIP')).toBe('OP_NIP OP_MUL');
      expect(runOpt('OP_ROT OP_SWAP OP_ROT OP_CHECKDATASIG')).toBe('OP_SWAP OP_CHECKDATASIG');
    });

    it('adjusts require instruction pointers accurately when verified rules shorten bytecode', () => {
      // OP_TOALTSTACK (0) OP_DROP (1) OP_FROMALTSTACK (2) OP_EQUALVERIFY (3) -> OP_NIP (0) OP_EQUALVERIFY (1)
      const script = asmToScript('OP_TOALTSTACK OP_DROP OP_FROMALTSTACK OP_EQUALVERIFY');
      const result = optimiseBytecode(
        script,
        makeLocations(script.length),
        [],
        [{ ip: 3, line: 10, message: 'eq failed' }],
        [],
        [],
        0,
      );
      expect(scriptToAsm(result.script)).toBe('OP_NIP OP_EQUALVERIFY');
      expect(result.locationData).toHaveLength(2);
      expect(result.requires).toEqual([{ ip: 1, line: 10, message: 'eq failed' }]);
    });

    it('updates proofObligations accurately across OP_SWAP elision and fails closed on other straddling rewrites', () => {
      // Exact leading OP_SWAP elision: OP_SWAP (0) OP_EQUAL (1) -> OP_EQUAL (0) flips stackIndex 0 -> 1
      const swapScript = asmToScript('OP_SWAP OP_EQUAL');
      const swapResult = optimiseBytecode(swapScript, makeLocations(swapScript.length), [], [], [], [], 0, 1000, [
        { ip: 1, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 5, column: 10 },
      ]);
      expect(scriptToAsm(swapResult.script)).toBe('OP_EQUAL');
      expect(swapResult.proofObligations).toEqual([
        { ip: 0, stackIndex: 1, struct: 'S', kind: 'exactLength', bytes: 4, line: 5, column: 10 },
      ]);

      // Pure stack multi-op combine: OP_3 OP_ROLL (0..1) OP_3 OP_ROLL (2..3) -> OP_2SWAP (0) maps ip=2,stack=0 -> ip=0,stack=3
      const roll2SwapScript = asmToScript('OP_3 OP_ROLL OP_3 OP_ROLL');
      const roll2SwapResult = optimiseBytecode(
        roll2SwapScript,
        makeLocations(roll2SwapScript.length),
        [],
        [],
        [],
        [],
        0,
        1000,
        [{ ip: 2, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 6, column: 10 }],
      );
      expect(scriptToAsm(roll2SwapResult.script)).toBe('OP_2SWAP');
      expect(roll2SwapResult.proofObligations).toEqual([
        { ip: 0, stackIndex: 3, struct: 'S', kind: 'exactLength', bytes: 4, line: 6, column: 10 },
      ]);

      // Non-stack straddling rewrite (OP_NEGATE OP_ADD -> OP_SUB) fails closed with stackIndex = -1 while preserving bytecode
      const arithScript = asmToScript('OP_NEGATE OP_ADD');
      const arithResult = optimiseBytecode(arithScript, makeLocations(arithScript.length), [], [], [], [], 0, 1000, [
        { ip: 1, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 7, column: 10 },
      ]);
      expect(scriptToAsm(arithResult.script)).toBe('OP_SUB');
      expect(arithResult.proofObligations).toEqual([
        { ip: 0, stackIndex: -1, struct: 'S', kind: 'exactLength', bytes: 4, line: 7, column: 10 },
      ]);
    });
  });
});
