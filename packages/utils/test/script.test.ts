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

    it('applies newly mined Z3-verified fixed peephole rules accurately', () => {
      // Multi-drop & deep-roll collapses
      expect(runOpt('OP_ROT OP_DROP OP_ROT')).toBe('OP_2SWAP OP_DROP');
      expect(runOpt('OP_ROT OP_DROP OP_ROT OP_DROP')).toBe('OP_2SWAP OP_2DROP');
      expect(runOpt('OP_DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP')).toBe('OP_2ROT OP_NIP OP_2DROP');
      expect(runOpt('OP_2DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP')).toBe('OP_DROP OP_2ROT OP_NIP OP_2DROP');
      expect(runOpt('OP_DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL')).toBe('OP_2ROT OP_ROT OP_2DROP');
      expect(runOpt('OP_2DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL')).toBe('OP_DROP OP_2ROT OP_ROT OP_2DROP');
      expect(runOpt('OP_DROP OP_4 OP_ROLL OP_4 OP_ROLL')).toBe('OP_2ROT OP_ROT OP_DROP');
      expect(runOpt('OP_2DROP OP_4 OP_ROLL OP_4 OP_ROLL')).toBe('OP_DROP OP_2ROT OP_ROT OP_DROP');
      expect(runOpt('OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP')).toBe(
        'OP_3 OP_ROLL OP_2ROT OP_NIP OP_2DROP',
      );
      expect(runOpt('OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL')).toBe('OP_2ROT OP_5 OP_ROLL OP_2DROP');
      expect(runOpt('OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP OP_4 OP_ROLL')).toBe('OP_6 OP_ROLL OP_2ROT OP_2DROP');
      expect(runOpt('OP_4 OP_ROLL OP_4 OP_ROLL OP_4 OP_ROLL')).toBe('OP_2SWAP OP_4 OP_ROLL OP_ROT OP_ROT');

      // Pure-stack, altstack, empty-branch, dead-result, unary/binop, and arithmetic rules
      expect(runOpt('OP_DUP OP_ROT OP_SWAP')).toBe('OP_TUCK');
      expect(runOpt('OP_2DUP OP_SWAP OP_ROT')).toBe('OP_2DUP');
      expect(runOpt('OP_2DUP OP_ROT OP_ROT')).toBe('OP_2DUP OP_SWAP');
      expect(runOpt('OP_2DUP OP_2SWAP')).toBe('OP_2DUP');
      expect(runOpt('OP_DUP OP_2 OP_PICK')).toBe('OP_2DUP OP_SWAP');
      expect(runOpt('OP_OVER OP_2 OP_PICK')).toBe('OP_OVER OP_DUP');
      expect(runOpt('OP_SWAP OP_ROT OP_OVER')).toBe('OP_OVER OP_2SWAP');
      expect(runOpt('OP_SWAP OP_ROT OP_SWAP')).toBe('OP_ROT OP_ROT');
      expect(runOpt('OP_TOALTSTACK OP_SWAP OP_FROMALTSTACK')).toBe('OP_ROT OP_SWAP');
      expect(runOpt('OP_TOALTSTACK OP_DUP OP_FROMALTSTACK')).toBe('OP_OVER OP_SWAP');
      expect(runOpt('OP_TOALTSTACK OP_2DROP OP_DROP OP_FROMALTSTACK')).toBe('OP_NIP OP_NIP OP_NIP');
      expect(runOpt('OP_TOALTSTACK OP_NIP OP_NIP OP_FROMALTSTACK')).toBe('OP_2SWAP OP_2DROP');
      expect(runOpt('OP_TOALTSTACK OP_DROP OP_NIP OP_FROMALTSTACK')).toBe('OP_NIP OP_ROT OP_DROP');
      expect(runOpt('OP_IF OP_1 OP_ELSE OP_ENDIF')).toBe('OP_IF OP_1 OP_ENDIF');
      expect(runOpt('OP_IF OP_ENDIF')).toBe('OP_DROP');
      expect(runOpt('OP_NOTIF OP_ENDIF')).toBe('OP_DROP');
      expect(runOpt('OP_BIN2NUM OP_DROP')).toBe('OP_DROP');
      expect(runOpt('OP_EQUAL OP_DROP')).toBe('OP_2DROP');
      expect(runOpt('OP_REVERSEBYTES OP_DROP')).toBe('OP_DROP');
      expect(runOpt('OP_SWAP OP_1ADD OP_NIP')).toBe('OP_DROP OP_1ADD');
      expect(runOpt('OP_ROT OP_1ADD OP_ROT OP_DROP')).toBe('OP_NIP OP_SWAP OP_1ADD');
      expect(runOpt('OP_ROT OP_EQUAL OP_NIP')).toBe('OP_NIP OP_EQUAL');
      expect(runOpt('OP_ROT OP_NUMEQUAL OP_NIP')).toBe('OP_NIP OP_NUMEQUAL');
      expect(runOpt('OP_DUP OP_ROT OP_GREATERTHANOREQUAL')).toBe('OP_TUCK OP_LESSTHANOREQUAL');
      expect(runOpt('OP_ROT OP_SWAP OP_BIN2NUM OP_ADD')).toBe('OP_BIN2NUM OP_ROT OP_ADD');
      expect(runOpt('OP_ROT OP_SWAP OP_BIN2NUM OP_SWAP')).toBe('OP_BIN2NUM OP_ROT');
      expect(runOpt('OP_EQUAL OP_0 OP_NUMEQUAL')).toBe('OP_EQUAL OP_NOT');
      expect(runOpt('OP_NUMEQUAL OP_0 OP_NUMEQUAL')).toBe('OP_NUMNOTEQUAL');
      expect(runOpt('OP_NUMNOTEQUAL OP_NOT')).toBe('OP_NUMEQUAL');
      expect(runOpt('OP_0NOTEQUAL OP_NOT')).toBe('OP_NOT');
      expect(runOpt('OP_NEGATE OP_ABS')).toBe('OP_ABS');
      expect(runOpt('OP_ABS OP_ABS')).toBe('OP_ABS');
      expect(runOpt('OP_BIN2NUM OP_BIN2NUM')).toBe('OP_BIN2NUM');
      expect(runOpt('OP_SWAP OP_SUB OP_NEGATE')).toBe('OP_SUB');
    });

    it('applies parametric stack rules and preserves sourceMap, requires, logs, and proofObligations', () => {
      // 1. OP_N OP_ROLL OP_DROP OP_M OP_ROLL OP_DROP => OP_N OP_ROLL OP_(M+1) OP_ROLL OP_2DROP
      expect(runOpt('OP_7 OP_ROLL OP_DROP OP_7 OP_ROLL OP_DROP')).toBe('OP_7 OP_ROLL OP_8 OP_ROLL OP_2DROP');
      expect(runOpt('OP_16 OP_ROLL OP_DROP OP_15 OP_ROLL OP_DROP')).toBe('OP_16 OP_ROLL OP_16 OP_ROLL OP_2DROP');
      // Out of 1-byte OP_N range (M=16 -> M+1=17 would be 2 bytes): must not rewrite
      expect(runOpt('OP_4 OP_ROLL OP_DROP OP_16 OP_ROLL OP_DROP')).toBe('OP_4 OP_ROLL OP_DROP OP_16 OP_ROLL OP_DROP');

      // 2. OP_N OP_PICK OP_OVER OP_SWAP => OP_DUP OP_(N+1) OP_PICK
      expect(runOpt('OP_2 OP_PICK OP_OVER OP_SWAP')).toBe('OP_DUP OP_3 OP_PICK');
      expect(runOpt('OP_8 OP_PICK OP_OVER OP_SWAP')).toBe('OP_DUP OP_9 OP_PICK');
      expect(runOpt('OP_15 OP_PICK OP_OVER OP_SWAP')).toBe('OP_DUP OP_16 OP_PICK');
      expect(runOpt('OP_16 OP_PICK OP_OVER OP_SWAP')).toBe('OP_16 OP_PICK OP_OVER OP_SWAP');

      // 3. OP_DUP OP_N OP_PICK OP_ROT => OP_(N-1) OP_PICK OP_OVER
      expect(runOpt('OP_DUP OP_3 OP_PICK OP_ROT')).toBe('OP_2 OP_PICK OP_OVER');
      expect(runOpt('OP_DUP OP_8 OP_PICK OP_ROT')).toBe('OP_7 OP_PICK OP_OVER');
      expect(runOpt('OP_DUP OP_16 OP_PICK OP_ROT')).toBe('OP_15 OP_PICK OP_OVER');

      // Metadata & proofObligations preservation across parametric rewrites (including straddling IP!)
      // Script: OP_5 (0) OP_ROLL (1) OP_DROP (2) OP_6 (3) OP_ROLL (4) OP_DROP (5) OP_EQUALVERIFY (6)
      // Rewritten: OP_5 (0) OP_ROLL (1) OP_7 (2) OP_ROLL (3) OP_2DROP (4) OP_EQUALVERIFY (5)
      // An obligation at ip=3, stackIndex=0 (after OP_5 OP_ROLL OP_DROP) refers to original stackIndex=0!
      // Wait: OP_5 OP_ROLL moves s5 to top (s0->s1), OP_DROP drops s5 (s0->s0), so inverse of [OP_5, OP_ROLL, OP_DROP] on 0 is 0!
      const rollPairScript = asmToScript('OP_5 OP_ROLL OP_DROP OP_6 OP_ROLL OP_DROP OP_EQUALVERIFY');
      const rollPairRes = optimiseBytecode(
        rollPairScript,
        makeLocations(rollPairScript.length),
        [],
        [{ ip: 6, line: 12, message: 'eq' }],
        [],
        [],
        0,
        1000,
        [
          { ip: 3, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 10, column: 4 },
          { ip: 6, stackIndex: 1, struct: 'S', kind: 'exactLength', bytes: 8, line: 11, column: 4 },
        ],
      );
      expect(scriptToAsm(rollPairRes.script)).toBe('OP_5 OP_ROLL OP_7 OP_ROLL OP_2DROP OP_EQUALVERIFY');
      expect(rollPairRes.locationData).toHaveLength(rollPairRes.script.length);
      expect(rollPairRes.requires).toEqual([{ ip: 5, line: 12, message: 'eq' }]);
      expect(rollPairRes.proofObligations).toEqual([
        { ip: 0, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 10, column: 4 },
        { ip: 5, stackIndex: 1, struct: 'S', kind: 'exactLength', bytes: 8, line: 11, column: 4 },
      ]);

      // Straddling proofObligation across OP_2DROP prefix (newly supported in invertStackIndexAcrossPrefix):
      // OP_2DROP (0) OP_3 (1) OP_ROLL (2) OP_DROP (3) OP_3 (4) OP_ROLL (5) OP_DROP (6)
      // -> OP_DROP (0) OP_2ROT (1) OP_NIP (2) OP_2DROP (3)
      // At ip=1, stackIndex=0 (after OP_2DROP), original stackIndex is 2!
      const drop2Script = asmToScript('OP_2DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP');
      const drop2Res = optimiseBytecode(drop2Script, makeLocations(drop2Script.length), [], [], [], [], 0, 1000, [
        { ip: 1, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 15, column: 4 },
      ]);
      expect(scriptToAsm(drop2Res.script)).toBe('OP_DROP OP_2ROT OP_NIP OP_2DROP');
      expect(drop2Res.proofObligations).toEqual([
        { ip: 0, stackIndex: 2, struct: 'S', kind: 'exactLength', bytes: 4, line: 15, column: 4 },
      ]);
    });

    it('applies exact branch tail-merging and empty-then inversion while preserving metadata guards', () => {
      // Common suffix sunk after OP_ENDIF
      expect(runOpt('OP_IF OP_2 OP_ADD OP_ELSE OP_3 OP_ADD OP_ENDIF')).toBe('OP_IF OP_2 OP_ELSE OP_3 OP_ENDIF OP_ADD');

      // Empty else-arm after sinking -> OP_ELSE eliminated
      expect(runOpt('OP_IF OP_1 OP_DROP OP_ELSE OP_DROP OP_ENDIF')).toBe('OP_IF OP_1 OP_ENDIF OP_DROP');

      // Empty then-arm after sinking -> OP_IF inverted to OP_NOTIF and OP_ELSE eliminated
      expect(runOpt('OP_IF OP_DROP OP_ELSE OP_1 OP_DROP OP_ENDIF')).toBe('OP_NOTIF OP_1 OP_ENDIF OP_DROP');
      expect(runOpt('OP_NOTIF OP_DROP OP_ELSE OP_1 OP_DROP OP_ENDIF')).toBe('OP_IF OP_1 OP_ENDIF OP_DROP');

      // Both arms identical -> collapses all the way through OP_IF OP_ENDIF => OP_DROP!
      expect(runOpt('OP_IF OP_2DROP OP_0 OP_ELSE OP_2DROP OP_0 OP_ENDIF')).toBe('OP_DROP OP_2DROP OP_0');

      // Nested dispatch cascade: common trailing OP_CHECKSIG sinks across multiple levels
      expect(
        runOpt('OP_IF OP_1 OP_CHECKSIG OP_ELSE OP_IF OP_2 OP_CHECKSIG OP_ELSE OP_3 OP_CHECKSIG OP_ENDIF OP_ENDIF'),
      ).toBe('OP_IF OP_1 OP_ELSE OP_IF OP_2 OP_ELSE OP_3 OP_ENDIF OP_ENDIF OP_CHECKSIG');

      // Metadata guard: distinct require entries at branch tails must NOT be collapsed together!
      const guardedScript = asmToScript('OP_IF OP_1 OP_NUMEQUALVERIFY OP_ELSE OP_2 OP_NUMEQUALVERIFY OP_ENDIF');
      const guardedRes = optimiseBytecode(
        guardedScript,
        makeLocations(guardedScript.length),
        [],
        [
          { ip: 2, line: 10, message: 'branch A' },
          { ip: 5, line: 20, message: 'branch B' },
        ],
        [],
        [],
        0,
      );
      expect(scriptToAsm(guardedRes.script)).toBe('OP_IF OP_1 OP_NUMEQUALVERIFY OP_ELSE OP_2 OP_NUMEQUALVERIFY OP_ENDIF');
      expect(guardedRes.requires).toEqual([
        { ip: 2, line: 10, message: 'branch A' },
        { ip: 5, line: 20, message: 'branch B' },
      ]);

      // Metadata guard: tail requires whose IP lands on OP_ELSE (elseIp) / OP_ENDIF (endifIp) must NOT be tail-merged!
      // Indices: OP_IF(0) OP_2(1) OP_1(2) OP_NUMEQUAL(3) OP_ELSE(4) OP_3(5) OP_1(6) OP_NUMEQUAL(7) OP_ENDIF(8)
      const tailRequireScript = asmToScript('OP_IF OP_2 OP_1 OP_NUMEQUAL OP_ELSE OP_3 OP_1 OP_NUMEQUAL OP_ENDIF');
      const tailRequireRes = optimiseBytecode(
        tailRequireScript,
        makeLocations(tailRequireScript.length),
        [],
        [
          { ip: 4, line: 11, message: 'then failed' },
          { ip: 8, line: 22, message: 'else failed' },
        ],
        [],
        [],
        0,
      );
      expect(scriptToAsm(tailRequireRes.script)).toBe('OP_IF OP_2 OP_1 OP_NUMEQUAL OP_ELSE OP_3 OP_1 OP_NUMEQUAL OP_ENDIF');
      expect(tailRequireRes.requires).toEqual([
        { ip: 4, line: 11, message: 'then failed' },
        { ip: 8, line: 22, message: 'else failed' },
      ]);

      // Metadata guard: console.log whose IP lands on OP_ELSE / OP_ENDIF must also block tail-merging
      const tailLogScript = asmToScript('OP_IF OP_2 OP_ADD OP_ELSE OP_3 OP_ADD OP_ENDIF');
      const tailLogRes = optimiseBytecode(
        tailLogScript,
        makeLocations(tailLogScript.length),
        [
          { ip: 3, line: 12, data: ['then log'] },
          { ip: 6, line: 23, data: ['else log'] },
        ],
        [],
        [],
        [],
        0,
      );
      expect(scriptToAsm(tailLogRes.script)).toBe('OP_IF OP_2 OP_ADD OP_ELSE OP_3 OP_ADD OP_ENDIF');
      expect(tailLogRes.logs).toEqual([
        { ip: 3, line: 12, data: ['then log'] },
        { ip: 6, line: 23, data: ['else log'] },
      ]);

      // Metadata remapping: require & proofObligation AFTER OP_ENDIF shift accurately by -k
      // OP_IF (0) OP_2 (1) OP_ADD (2) OP_ELSE (3) OP_3 (4) OP_ADD (5) OP_ENDIF (6) OP_EQUALVERIFY (7)
      // -> OP_IF (0) OP_2 (1) OP_ELSE (2) OP_3 (3) OP_ENDIF (4) OP_ADD (5) OP_EQUALVERIFY (6)
      const tailMetaScript = asmToScript('OP_IF OP_2 OP_ADD OP_ELSE OP_3 OP_ADD OP_ENDIF OP_EQUALVERIFY');
      const tailMetaRes = optimiseBytecode(
        tailMetaScript,
        makeLocations(tailMetaScript.length),
        [],
        [{ ip: 7, line: 30, message: 'after' }],
        [],
        [],
        0,
        1000,
        [{ ip: 7, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 29, column: 2 }],
      );
      expect(scriptToAsm(tailMetaRes.script)).toBe('OP_IF OP_2 OP_ELSE OP_3 OP_ENDIF OP_ADD OP_EQUALVERIFY');
      expect(tailMetaRes.locationData).toHaveLength(tailMetaRes.script.length);
      expect(tailMetaRes.requires).toEqual([{ ip: 6, line: 30, message: 'after' }]);
      expect(tailMetaRes.proofObligations).toEqual([
        { ip: 6, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 29, column: 2 },
      ]);
    });

    it('applies round-2 Z3-verified fixed, parametric, and structural peephole rules while preserving metadata', () => {
      // Fixed rules
      expect(runOpt('OP_DUP OP_DUP OP_DUP')).toBe('OP_DUP OP_2DUP');
      expect(runOpt('OP_DUP OP_1ADD OP_OVER OP_SWAP')).toBe('OP_DUP OP_DUP OP_1ADD');
      expect(runOpt('OP_DUP OP_1SUB OP_OVER OP_SWAP')).toBe('OP_DUP OP_DUP OP_1SUB');
      expect(runOpt('OP_DUP OP_BIN2NUM OP_OVER OP_SWAP')).toBe('OP_DUP OP_DUP OP_BIN2NUM');
      expect(runOpt('OP_DUP OP_NEGATE OP_OVER OP_SWAP')).toBe('OP_DUP OP_DUP OP_NEGATE');
      expect(runOpt('OP_DUP OP_ABS OP_OVER OP_SWAP')).toBe('OP_DUP OP_DUP OP_ABS');
      expect(runOpt('OP_DUP OP_NOT OP_OVER OP_SWAP')).toBe('OP_DUP OP_DUP OP_NOT');
      expect(runOpt('OP_DUP OP_0NOTEQUAL OP_OVER OP_SWAP')).toBe('OP_DUP OP_DUP OP_0NOTEQUAL');
      expect(runOpt('OP_VERIFY OP_3 OP_ROLL OP_4 OP_ROLL OP_3 OP_ROLL')).toBe(
        'OP_VERIFY OP_SWAP OP_TOALTSTACK OP_2SWAP OP_SWAP OP_FROMALTSTACK',
      );
      expect(runOpt('OP_SUB OP_0 OP_NUMEQUAL')).toBe('OP_SUB OP_NOT');
      expect(runOpt('OP_ADD OP_0 OP_NUMEQUAL')).toBe('OP_ADD OP_NOT');
      expect(runOpt('OP_MUL OP_0 OP_NUMEQUAL')).toBe('OP_MUL OP_NOT');
      expect(runOpt('OP_DIV OP_0 OP_NUMEQUAL')).toBe('OP_DIV OP_NOT');
      expect(runOpt('OP_MOD OP_0 OP_NUMEQUAL')).toBe('OP_MOD OP_NOT');
      expect(runOpt('OP_NOT OP_NOT OP_NOT')).toBe('OP_NOT');
      expect(runOpt('OP_NOT OP_0NOTEQUAL')).toBe('OP_NOT');
      expect(runOpt('OP_0NOTEQUAL OP_0NOTEQUAL')).toBe('OP_0NOTEQUAL');
      expect(runOpt('OP_NOT OP_ABS')).toBe('OP_NOT');
      expect(runOpt('OP_0NOTEQUAL OP_ABS')).toBe('OP_0NOTEQUAL');

      // Parametric rules
      // OP_DUP OP_N OP_PICK OP_SWAP => OP_(N-1) OP_PICK OP_OVER
      expect(runOpt('OP_DUP OP_3 OP_PICK OP_SWAP')).toBe('OP_2 OP_PICK OP_OVER');
      expect(runOpt('OP_DUP OP_16 OP_PICK OP_SWAP')).toBe('OP_15 OP_PICK OP_OVER');

      // OP_N OP_ROLL OP_M OP_ROLL OP_SWAP
      expect(runOpt('OP_9 OP_ROLL OP_10 OP_ROLL OP_SWAP')).toBe('OP_10 OP_ROLL OP_10 OP_ROLL');
      expect(runOpt('OP_3 OP_ROLL OP_5 OP_ROLL OP_SWAP')).toBe('OP_5 OP_ROLL OP_4 OP_ROLL');
      expect(runOpt('OP_4 OP_ROLL OP_4 OP_ROLL OP_SWAP')).toBe('OP_3 OP_ROLL OP_4 OP_ROLL');
      expect(runOpt('OP_4 OP_ROLL OP_3 OP_ROLL OP_SWAP')).toBe('OP_ROT OP_4 OP_ROLL');
      expect(runOpt('OP_8 OP_ROLL OP_5 OP_ROLL OP_SWAP')).toBe('OP_4 OP_ROLL OP_8 OP_ROLL');

      // OP_N OP_ROLL OP_3 OP_ROLL => OP_ROT OP_N OP_ROLL OP_SWAP (and cascade with commutative/flippable binary op)
      expect(runOpt('OP_10 OP_ROLL OP_3 OP_ROLL OP_MUL')).toBe('OP_ROT OP_10 OP_ROLL OP_MUL');
      expect(runOpt('OP_9 OP_ROLL OP_10 OP_ROLL OP_SWAP OP_3 OP_ROLL OP_MUL')).toBe(
        'OP_10 OP_ROLL OP_ROT OP_10 OP_ROLL OP_MUL',
      );
      expect(runOpt('OP_6 OP_ROLL OP_3 OP_ROLL OP_LESSTHAN')).toBe('OP_ROT OP_6 OP_ROLL OP_GREATERTHAN');

      // OP_N OP_PICK OP_M OP_PICK OP_SWAP
      expect(runOpt('OP_2 OP_PICK OP_2 OP_PICK OP_SWAP')).toBe('OP_OVER OP_3 OP_PICK');
      expect(runOpt('OP_4 OP_PICK OP_6 OP_PICK OP_SWAP')).toBe('OP_5 OP_PICK OP_5 OP_PICK');

      // OP_N OP_ROLL/PICK OP_ROT OP_SWAP => OP_SWAP OP_N OP_ROLL/PICK
      expect(runOpt('OP_3 OP_ROLL OP_ROT OP_SWAP')).toBe('OP_SWAP OP_3 OP_ROLL');
      expect(runOpt('OP_2 OP_PICK OP_ROT OP_SWAP')).toBe('OP_SWAP OP_2 OP_PICK');

      // OP_N OP_PICK OP_2 OP_PICK <COMM_OR_FLIP> => OP_OVER OP_(N+1) OP_PICK <FLIPPED>
      expect(runOpt('OP_2 OP_PICK OP_2 OP_PICK OP_ADD')).toBe('OP_OVER OP_3 OP_PICK OP_ADD');
      expect(runOpt('OP_8 OP_PICK OP_2 OP_PICK OP_LESSTHAN')).toBe('OP_OVER OP_9 OP_PICK OP_GREATERTHAN');
      expect(runOpt('OP_16 OP_PICK OP_2 OP_PICK OP_ADD')).toBe('OP_16 OP_PICK OP_2 OP_PICK OP_ADD');

      // OP_A OP_SPLIT OP_NIP OP_B OP_SPLIT OP_NIP => OP_(A+B) OP_SPLIT OP_NIP
      expect(runOpt('OP_1 OP_SPLIT OP_NIP OP_4 OP_SPLIT OP_NIP')).toBe('OP_5 OP_SPLIT OP_NIP');
      expect(runOpt('OP_8 OP_SPLIT OP_NIP OP_8 OP_SPLIT OP_NIP')).toBe('OP_16 OP_SPLIT OP_NIP');
      expect(runOpt('OP_9 OP_SPLIT OP_NIP OP_8 OP_SPLIT OP_NIP')).toBe('OP_9 OP_SPLIT OP_NIP OP_8 OP_SPLIT OP_NIP');

      // <NET_POP_1> <PURE_PUSH> OP_DROP => <NET_POP_1>
      expect(runOpt('OP_DROP 64 OP_DROP')).toBe('OP_DROP');
      expect(runOpt('OP_VERIFY OP_0 OP_DROP')).toBe('OP_VERIFY');

      // Structural: common leading OP_DROP hoisting
      expect(runOpt('OP_IF OP_DROP OP_1 OP_ELSE OP_DROP OP_2 OP_ENDIF')).toBe('OP_NIP OP_IF OP_1 OP_ELSE OP_2 OP_ENDIF');

      // Structural: while-loop altstack elimination (flat body peak <= 1)
      expect(runOpt('OP_LESSTHAN OP_DUP OP_TOALTSTACK OP_IF OP_1ADD OP_ENDIF OP_FROMALTSTACK OP_NOT')).toBe(
        'OP_LESSTHAN OP_IF OP_1ADD OP_0 OP_ELSE OP_1 OP_ENDIF',
      );
      expect(runOpt('OP_EQUAL OP_NOT OP_DUP OP_TOALTSTACK OP_IF OP_1SUB OP_ENDIF OP_FROMALTSTACK OP_NOT')).toBe(
        'OP_EQUAL OP_NOTIF OP_1SUB OP_0 OP_ELSE OP_1 OP_ENDIF',
      );
      // Body with peak > 1 must NOT be rewritten (preserves 0-assumption stack-depth equivalence)
      expect(
        runOpt(
          'OP_LESSTHAN OP_DUP OP_TOALTSTACK OP_IF OP_DUP OP_10 OP_LESSTHAN OP_VERIFY OP_1ADD OP_ENDIF OP_FROMALTSTACK OP_NOT',
        ),
      ).toBe(
        'OP_LESSTHAN OP_DUP OP_TOALTSTACK OP_IF OP_DUP OP_10 OP_LESSTHAN OP_VERIFY OP_1ADD OP_ENDIF OP_FROMALTSTACK OP_NOT',
      );

      // Structural: conditional default-push folding (with headroom >= 1)
      expect(runOpt('OP_VERIFY OP_5 OP_SWAP OP_IF OP_DROP OP_7 OP_ENDIF')).toBe(
        'OP_VERIFY OP_IF OP_7 OP_ELSE OP_5 OP_ENDIF',
      );
      // Without net-popping prefix, must NOT rewrite (preserves 0-assumption peak depth)
      expect(runOpt('OP_5 OP_SWAP OP_IF OP_DROP OP_7 OP_ENDIF')).toBe('OP_5 OP_SWAP OP_IF OP_DROP OP_7 OP_ENDIF');

      // Metadata remapping across while-loop altstack elimination & conditional default-push folding
      // OP_LESSTHAN(0) OP_DUP(1) OP_TOALTSTACK(2) OP_IF(3) OP_1ADD(4) OP_ENDIF(5) OP_FROMALTSTACK(6) OP_NOT(7) OP_UNTIL(8) OP_EQUALVERIFY(9)
      // => OP_LESSTHAN(0) OP_IF(1) OP_1ADD(2) OP_0(3) OP_ELSE(4) OP_1(5) OP_ENDIF(6) OP_UNTIL(7) OP_EQUALVERIFY(8)
      const loopScript = asmToScript(
        'OP_LESSTHAN OP_DUP OP_TOALTSTACK OP_IF OP_1ADD OP_ENDIF OP_FROMALTSTACK OP_NOT OP_UNTIL OP_EQUALVERIFY',
      );
      const loopRes = optimiseBytecode(
        loopScript,
        makeLocations(loopScript.length),
        [{ ip: 9, line: 10, data: [{ stackIndex: 0, type: 'int', ip: 9 }] }],
        [{ ip: 9, line: 11, message: 'eq' }],
        [],
        [],
        0,
        1000,
        [{ ip: 9, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 11, column: 2 }],
      );
      expect(scriptToAsm(loopRes.script)).toBe(
        'OP_LESSTHAN OP_IF OP_1ADD OP_0 OP_ELSE OP_1 OP_ENDIF OP_UNTIL OP_EQUALVERIFY',
      );
      expect(loopRes.locationData).toHaveLength(loopRes.script.length);
      expect(loopRes.requires).toEqual([{ ip: 8, line: 11, message: 'eq' }]);
      expect(loopRes.logs).toEqual([{ ip: 8, line: 10, data: [{ stackIndex: 0, type: 'int', ip: 8 }] }]);
      expect(loopRes.proofObligations).toEqual([
        { ip: 8, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 11, column: 2 },
      ]);

      // Conditional default-push metadata remapping:
      // OP_VERIFY(0) OP_5(1) OP_SWAP(2) OP_IF(3) OP_DROP(4) OP_7(5) OP_ENDIF(6) OP_EQUALVERIFY(7)
      // => OP_VERIFY(0) OP_IF(1) OP_7(2) OP_ELSE(3) OP_5(4) OP_ENDIF(5) OP_EQUALVERIFY(6)
      const condScript = asmToScript('OP_VERIFY OP_5 OP_SWAP OP_IF OP_DROP OP_7 OP_ENDIF OP_EQUALVERIFY');
      const condRes = optimiseBytecode(
        condScript,
        makeLocations(condScript.length),
        [],
        [{ ip: 7, line: 20, message: 'eq' }],
        [],
        [],
        0,
        1000,
        [{ ip: 7, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 20, column: 2 }],
      );
      expect(scriptToAsm(condRes.script)).toBe('OP_VERIFY OP_IF OP_7 OP_ELSE OP_5 OP_ENDIF OP_EQUALVERIFY');
      expect(condRes.locationData).toHaveLength(condRes.script.length);
      expect(condRes.requires).toEqual([{ ip: 6, line: 20, message: 'eq' }]);
      expect(condRes.proofObligations).toEqual([
        { ip: 6, stackIndex: 0, struct: 'S', kind: 'exactLength', bytes: 4, line: 20, column: 2 },
      ]);
    });
  });
});
