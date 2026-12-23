import { binToHex, hexToBin, secp256k1, sha256 } from '@bitauth/libauth';
import { ArtifactStruct, Op, Script, encodeInt, scriptToBytecode } from '@cashscript/utils';
import { compilePureLibraryString, compileString } from 'cashc';
import {
  Contract,
  MockNetworkProvider,
  PureFunctionEvaluationError,
  PureFunctionSource,
  SignatureTemplate,
  StructCodecError,
  TransactionBuilder,
  TypeError as CashScriptTypeError,
  createPureEvaluator,
  createStructCodecs,
  evalPureFunction,
  getPureFunctionOperationCost,
  randomUtxo,
} from '../src/index.js';
import { alicePriv, alicePub } from './fixture/vars.js';

/** Build a self-contained pure-function bytecode: `<body_i> <id_i> OP_DEFINE ... <targetId> OP_INVOKE`. */
function buildDefinedProgram(frames: Array<{ id: number; body: Script }>, targetId: number): string {
  const script: Script = [];
  for (const frame of frames) {
    script.push(scriptToBytecode(frame.body), encodeInt(BigInt(frame.id)), Op.OP_DEFINE);
  }
  script.push(encodeInt(BigInt(targetId)), Op.OP_INVOKE);
  return binToHex(scriptToBytecode(script));
}

// Hand-crafted BCH-2026 OP_DEFINE / OP_INVOKE pure library fixture (no Contract needed)
const mathAndStructLibrary = {
  structs: [
    {
      name: 'LoanState',
      fields: [
        { name: 'id', type: 'byte', size: 1, offset: 0 },
        { name: 'debt', type: 'bytes6', size: 6, offset: 1 },
        { name: 'redeemed', type: 'byte', size: 1, offset: 7 },
      ],
      fixedSize: 8,
      hasDynamicTail: false,
    },
  ],
  pureFunctions: [
    {
      // sub(a, b) -> a - b (inputs[0]=a deepest, inputs[1]=b on top -> OP_SUB computes a - b)
      name: 'sub',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_SUB] }], 0),
    },
    {
      // isPositive(x) -> x > 0
      name: 'isPositive',
      inputs: [{ name: 'x', type: 'int' }],
      returns: [{ type: 'bool' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(0n), Op.OP_GREATERTHAN] }], 0),
    },
    {
      // concatStrings(a, b) -> a + b (tests empty string "" and UTF-8 round-trip)
      name: 'concatStrings',
      inputs: [
        { name: 'a', type: 'string' },
        { name: 'b', type: 'string' },
      ],
      returns: [{ type: 'string' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_CAT] }], 0),
    },
    {
      // echoBytes(data) -> data (tests empty Uint8Array and arbitrary bytes)
      name: 'echoBytes',
      inputs: [{ name: 'data', type: 'bytes' }],
      returns: [{ type: 'bytes' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_NOP] }], 0),
    },
    {
      // assertPositive(x) -> void (requires x > 0, leaves 0 items on stack)
      // Body: [0] 0 (ip 0), OP_GREATERTHAN (ip 1), OP_VERIFY (ip 2)
      name: 'assertPositive',
      inputs: [{ name: 'x', type: 'int' }],
      returns: [],
      bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(0n), Op.OP_GREATERTHAN, Op.OP_VERIFY] }], 0),
      frames: [
        {
          id: 0,
          name: 'assertPositive',
          requires: [{ ip: 2, line: 12, message: 'Value must be positive' }],
        },
      ],
    },
    {
      // divmod(a, b) -> (a / b, a % b)
      // Stack starts: [a, b]. OP_2DUP -> [a, b, a, b]. OP_DIV -> [a, b, q].
      // OP_ROT -> [b, q, a]. OP_ROT -> [q, a, b]. OP_MOD -> [q, r] (returns[0]=q deepest, returns[1]=r top).
      name: 'divmod',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }, { type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_2DUP, Op.OP_DIV, Op.OP_ROT, Op.OP_ROT, Op.OP_MOD] }], 0),
    },
    {
      // markRedeemed(LoanState loan) -> LoanState (replaces final byte with 0x01)
      // Stack starts: [loan (8 bytes)]. Push 7, OP_SPLIT -> [head7, oldRedeemed], OP_DROP, push 0x01, OP_CAT -> [updated]
      name: 'markRedeemed',
      inputs: [{ name: 'loan', type: 'bytes8', struct: 'LoanState' }],
      returns: [{ type: 'bytes8', struct: 'LoanState' }],
      bytecode: buildDefinedProgram(
        [{ id: 0, body: [encodeInt(7n), Op.OP_SPLIT, Op.OP_DROP, hexToBin('01'), Op.OP_CAT] }],
        0,
      ),
    },
    {
      // outerCheck(x) calls innerGuard(x) where innerGuard fails a require at ip 2
      // innerGuard (id 0): [10 (ip 0), OP_GREATERTHANOREQUAL (ip 1), OP_VERIFY (ip 2)] -> leaves empty stack
      // outerCheck (id 1): [OP_DUP, 0, OP_INVOKE] -> returns x after guard passes
      name: 'outerCheck',
      inputs: [{ name: 'x', type: 'int' }],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram(
        [
          { id: 0, body: [encodeInt(10n), Op.OP_GREATERTHANOREQUAL, Op.OP_VERIFY] },
          { id: 1, body: [Op.OP_DUP, encodeInt(0n), Op.OP_INVOKE] },
        ],
        1,
      ),
      frames: [
        {
          id: 0,
          name: 'innerGuard',
          requires: [{ ip: 2, line: 4, message: 'inner guard: x must be >= 10' }],
        },
        {
          id: 1,
          name: 'outerCheck',
          requires: [],
        },
      ],
    },
    {
      // safeDivide(a, b) -> a / b (no require guards; triggers VM division-by-zero when b == 0)
      name: 'safeDivide',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_DIV] }], 0),
    },
    {
      // constantAnswer() -> 42 (0-arg function for testing optional args on evalPureFunction)
      name: 'constantAnswer',
      inputs: [],
      returns: [{ type: 'int' }],
      bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(42n)] }], 0),
    },
  ],
} as const;

describe('Local CashVM Pure Function Runner (#546)', () => {
  it('evaluates int arithmetic including falsy 0n and negative results with exact argument order', () => {
    expect(evalPureFunction(mathAndStructLibrary, 'sub', [10n, 3n])).toBe(7n);
    expect(evalPureFunction(mathAndStructLibrary, 'sub', [3n, 10n])).toBe(-7n);
    // 0n is falsy in Bitcoin Script — must succeed without failing cleanstack/truthiness
    expect(evalPureFunction(mathAndStructLibrary, 'sub', [42n, 42n])).toBe(0n);
    expect(evalPureFunction(mathAndStructLibrary, 'sub', [0n, 1n])).toBe(-1n);
  });

  it('evaluates bool, string, bytes, and void returns including falsy/empty values', () => {
    const lib = createPureEvaluator(mathAndStructLibrary);

    const isPosFalse: boolean = lib.isPositive(0n);
    const isPosNeg: boolean = lib.isPositive(-5n);
    const isPosTrue: boolean = lib.isPositive(9n);
    expect(isPosFalse).toBe(false);
    expect(isPosNeg).toBe(false);
    expect(isPosTrue).toBe(true);

    const emptyStr: string = lib.concatStrings('', '');
    const helloStr: string = lib.concatStrings('hi', '!');
    expect(emptyStr).toBe('');
    expect(helloStr).toBe('hi!');

    const emptyBytes: Uint8Array = lib.echoBytes(new Uint8Array());
    const sampleBytes: Uint8Array = lib.echoBytes('0xdeadbeef');
    expect(emptyBytes).toEqual(new Uint8Array());
    expect(sampleBytes).toEqual(hexToBin('deadbeef'));

    // void function leaves 0 items on stack and returns undefined
    const voidResult: void = lib.assertPositive(1n);
    expect(voidResult).toBeUndefined();
  });

  it('evaluates multi-return tuples in exact stack order (returns[0] deepest, returns[M-1] top)', () => {
    const lib = createPureEvaluator(mathAndStructLibrary);

    const [quotient, remainder]: [bigint, bigint] = lib.divmod(17n, 5n);
    expect(quotient).toBe(3n);
    expect(remainder).toBe(2n);

    expect(lib.divmod(10n, 5n)).toEqual([2n, 0n]);
  });

  it('accepts typed struct objects or raw bytes as input and decodes struct return values', () => {
    const lib = createPureEvaluator(mathAndStructLibrary);

    const fromObject = lib.markRedeemed({
      id: '01',
      debt: 'e80300000000',
      redeemed: '00',
    });
    expect(fromObject).toEqual({
      id: hexToBin('01'),
      debt: hexToBin('e80300000000'),
      redeemed: hexToBin('01'),
    });

    const fromRaw = lib.markRedeemed('0x0200000000000000');
    expect(fromRaw).toEqual({
      id: hexToBin('02'),
      debt: hexToBin('000000000000'),
      redeemed: hexToBin('01'),
    });
  });

  it('attributes require() failures to frame-local require messages and line numbers', () => {
    const lib = createPureEvaluator(mathAndStructLibrary);

    try {
      lib.assertPositive(0n);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.functionName).toBe('assertPositive');
      expect(evalErr.frameName).toBe('assertPositive');
      expect(evalErr.requireMessage).toBe('Value must be positive');
      expect(evalErr.line).toBe(12);
      expect(evalErr.message).toContain('Value must be positive');
      expect(evalErr.message).toContain('line 12');
    }

    // Nested OP_INVOKE frame attribution (outerCheck -> innerGuard)
    expect(lib.outerCheck(10n)).toBe(10n);
    try {
      lib.outerCheck(9n);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.functionName).toBe('outerCheck');
      expect(evalErr.frameName).toBe('innerGuard');
      expect(evalErr.requireMessage).toBe('inner guard: x must be >= 10');
      expect(evalErr.line).toBe(4);
      expect(evalErr.message).toContain('inner guard: x must be >= 10');
      expect(evalErr.message).toContain('innerGuard');
    }
  });

  it('throws PureFunctionEvaluationError on raw VM errors like division by zero', () => {
    const lib = createPureEvaluator(mathAndStructLibrary);

    expect(lib.safeDivide(10n, 2n)).toBe(5n);

    try {
      lib.safeDivide(10n, 0n);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.functionName).toBe('safeDivide');
      expect(evalErr.requireMessage).toBeUndefined();
      expect(evalErr.vmError).toMatch(/divide.*zero/i);
    }
  });

  it('validates argument counts, types, SignatureTemplate rejection, and missing functions', () => {
    const lib = createPureEvaluator(mathAndStructLibrary);

    expect(() => evalPureFunction(mathAndStructLibrary, 'sub', [1n] as unknown as [bigint, bigint])).toThrow(
      /Incorrect number of arguments/,
    );
    expect(() => evalPureFunction(mathAndStructLibrary, 'sub', [1n, 'bad'] as unknown as [bigint, bigint])).toThrow(
      /Found type 'string' where type 'int' was expected/,
    );
    expect(() =>
      evalPureFunction(mathAndStructLibrary, 'echoBytes', [new SignatureTemplate(alicePriv)] as unknown as [Uint8Array]),
    ).toThrow(/Cannot use SignatureTemplate/);
    expect(() => evalPureFunction(mathAndStructLibrary as PureFunctionSource, 'nonExistent', [])).toThrow(
      /Pure function 'nonExistent' not found/,
    );
    expect(() => evalPureFunction({} as PureFunctionSource, 'anything', [])).toThrow(/exportPureFunctions: true/);

    // Non-plain objects like Date must be rejected with CashScript's TypeError (not treated as struct records)
    expect(() => evalPureFunction(mathAndStructLibrary, 'sub', [new Date() as unknown as bigint, 1n])).toThrow(
      CashScriptTypeError,
    );
    expect(() => evalPureFunction(mathAndStructLibrary, 'sub', [new Date() as unknown as bigint, 1n])).toThrow(
      /Found type 'object' where type 'int' was expected/,
    );

    // 0-arg pure function allows omitting args
    expect(evalPureFunction(mathAndStructLibrary, 'constantAnswer')).toBe(42n);
    expect(evalPureFunction(mathAndStructLibrary, 'constantAnswer', [])).toBe(42n);

    // Negative type checks via @ts-expect-error
    if (false as boolean) {
      // @ts-expect-error wrong arg type
      lib.sub(1n, '2');
      // @ts-expect-error wrong arg count
      lib.sub(1n);
      // @ts-expect-error unknown struct field
      lib.markRedeemed({ id: '01', debtt: '000000000000', redeemed: '00' });
      // @ts-expect-error required args cannot be omitted for non-nullary pure function
      evalPureFunction(mathAndStructLibrary, 'sub');
      // @ts-expect-error unknown function name on const library
      evalPureFunction(mathAndStructLibrary, 'nonExistent', []);
    }
  });

  it('does not falsely attribute require() failures across identical-body frames and propagates sourceFile', () => {
    // rawAssertEqual (id 0) has NO requires and is absent from `frames`, while requireEqual (id 1) has the
    // exact same bytecode body `[OP_EQUALVERIFY]` and IS listed in `frames`. Failing inside id 0 MUST NOT
    // misattribute id 1's require message!
    const identicalBodySource: PureFunctionSource = {
      pureFunctions: [
        {
          name: 'rawAssertEqual',
          inputs: [
            { name: 'a', type: 'int' },
            { name: 'b', type: 'int' },
          ],
          returns: [],
          bytecode: buildDefinedProgram(
            [
              { id: 0, body: [Op.OP_EQUALVERIFY] },
              { id: 1, body: [Op.OP_EQUALVERIFY] },
            ],
            0,
          ),
          frames: [
            {
              id: 1,
              name: 'requireEqual',
              sourceFile: 'guards.cash',
              requires: [{ ip: 0, line: 9, message: 'WRONG ATTRIBUTION: from requireEqual' }],
            },
          ],
        },
        {
          name: 'importedGuard',
          inputs: [{ name: 'x', type: 'int' }],
          returns: [],
          bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(0n), Op.OP_GREATERTHAN, Op.OP_VERIFY] }], 0),
          frames: [
            {
              id: 0,
              name: 'importedGuard',
              sourceFile: 'lib/math.cash',
              requires: [{ ip: 2, line: 17, message: 'x must be > 0' }],
            },
          ],
        },
      ],
    };

    try {
      evalPureFunction(identicalBodySource, 'rawAssertEqual', [1n, 2n]);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.requireMessage).toBeUndefined();
      expect(evalErr.frameName).toBeUndefined();
      expect(evalErr.message).not.toContain('WRONG ATTRIBUTION');
    }

    try {
      evalPureFunction(identicalBodySource, 'importedGuard', [0n]);
      expect.unreachable('Expected PureFunctionEvaluationError');
    } catch (error) {
      expect(error).toBeInstanceOf(PureFunctionEvaluationError);
      const evalErr = error as PureFunctionEvaluationError;
      expect(evalErr.requireMessage).toBe('x must be > 0');
      expect(evalErr.sourceFile).toBe('lib/math.cash');
      expect(evalErr.line).toBe(17);
      expect(evalErr.message).toContain('lib/math.cash:17');
    }
  });

  it('uses null-prototype maps for createPureEvaluator and contract.structs and handles __proto__ safely', () => {
    const protoSource: PureFunctionSource = {
      pureFunctions: [
        {
          name: '__proto__',
          inputs: [],
          returns: [{ type: 'int' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [encodeInt(7n)] }], 0),
        },
      ],
    };

    const evaluator = createPureEvaluator(protoSource);
    expect(Object.getPrototypeOf(evaluator)).toBeNull();
    expect('toString' in evaluator).toBe(false);
    const protoKey = '__proto__';
    expect(Object.prototype.hasOwnProperty.call(evaluator, protoKey)).toBe(true);
    expect(evaluator[protoKey]()).toBe(7n);

    const provider = new MockNetworkProvider();
    const contract = new Contract(
      {
        contractName: 'NullProtoDemo',
        constructorInputs: [],
        abi: [{ name: 'noop', inputs: [] }],
        structs: mathAndStructLibrary.structs,
        pureFunctions: mathAndStructLibrary.pureFunctions,
        bytecode: 'OP_1',
        source: '',
        compiler: { name: 'cashc', version: '0.14.0' },
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
      [],
      { provider },
    );

    expect(Object.getPrototypeOf(contract.structs)).toBeNull();
    expect('toString' in contract.structs).toBe(false);
    expect(Object.getPrototypeOf(contract.eval)).toBeNull();
    expect('toString' in contract.eval).toBe(false);
  });

  it('wraps runtime decode errors and malformed return sizes/bytecode in PureFunctionEvaluationError', () => {
    const badReturnSource: PureFunctionSource = {
      structs: mathAndStructLibrary.structs,
      pureFunctions: [
        {
          // Pushes non-minimal negative zero 0x80 for an int return
          name: 'nonMinimalInt',
          inputs: [],
          returns: [{ type: 'int' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [hexToBin('80')] }], 0),
        },
        {
          // Pushes 2 bytes for a bytes4 return
          name: 'shortBytes4',
          inputs: [],
          returns: [{ type: 'bytes4' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [hexToBin('aabb')] }], 0),
        },
        {
          // Pushes 3 bytes for an 8-byte LoanState struct return
          name: 'shortStruct',
          inputs: [],
          returns: [{ type: 'bytes8', struct: 'LoanState' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [hexToBin('010203')] }], 0),
        },
        {
          name: 'nonStringBytecode',
          inputs: [],
          returns: [],
          bytecode: undefined as unknown as string,
        },
      ],
    };

    expect(() => evalPureFunction(badReturnSource, 'nonMinimalInt', [])).toThrow(PureFunctionEvaluationError);
    expect(() => evalPureFunction(badReturnSource, 'nonMinimalInt', [])).toThrow(/Failed to decode int return value/);

    expect(() => evalPureFunction(badReturnSource, 'shortBytes4', [])).toThrow(PureFunctionEvaluationError);
    expect(() => evalPureFunction(badReturnSource, 'shortBytes4', [])).toThrow(
      /Return value for type 'bytes4' requires exactly 4 bytes, got 2/,
    );

    expect(() => evalPureFunction(badReturnSource, 'shortStruct', [])).toThrow(PureFunctionEvaluationError);
    expect(() => evalPureFunction(badReturnSource, 'shortStruct', [])).toThrow(/Failed to decode struct return 'LoanState'/);

    expect(() => evalPureFunction(badReturnSource, 'nonStringBytecode', [])).toThrow(PureFunctionEvaluationError);
  });

  it('exposes contract.eval and contract.structs on Contract instances with full static typing', () => {
    const constArtifact = {
      contractName: 'LoanDemo',
      constructorInputs: [{ name: 'initial', type: 'bytes8', struct: 'LoanState' }],
      abi: [
        {
          name: 'noop',
          inputs: [{ name: 'next', type: 'bytes8', struct: 'LoanState' }],
        },
      ],
      structs: mathAndStructLibrary.structs,
      pureFunctions: mathAndStructLibrary.pureFunctions,
      bytecode: 'OP_EQUAL',
      source: '',
      compiler: { name: 'cashc', version: '0.14.0' },
      updatedAt: '2026-12-18T00:00:00.000Z',
    } as const;

    const provider = new MockNetworkProvider();
    const contract = new Contract(constArtifact, [{ id: '01', debt: 'e80300000000', redeemed: '00' }], { provider });

    const encodedHex = contract.structs.LoanState.encodeHex({ id: '01', debt: 'e80300000000', redeemed: '00' });
    expect(encodedHex).toBe('01e8030000000000');

    const diff: bigint = contract.eval.sub(25n, 10n);
    expect(diff).toBe(15n);

    const redeemed = contract.eval.markRedeemed({ id: '01', debt: 'e80300000000', redeemed: '00' });
    expect(binToHex(redeemed.redeemed)).toBe('01');

    // Both struct object and raw bytes are accepted by contract.unlock.noop
    expect(() => contract.unlock.noop({ id: '01', debt: 'e80300000000', redeemed: '01' })).not.toThrow();
    expect(() => contract.unlock.noop('01e8030000000001')).not.toThrow();
  });
});

describe('End-to-end cashc -> cashscript #544 + #546 integration', () => {
  const protocolSource = `
    pragma cashscript ^0.14.0;

    struct LoanState {
      byte version;
      bytes6 debt;
      byte status;
    }

    int constant BASE_BPS = 10000;

    function applyBps(int amount, int bps) returns (int) {
      require(bps >= 0, "negative bps");
      return (amount * bps) / BASE_BPS;
    }

    function calcBorrowAndFee(int collateralSats, int price, int feeBps) returns (int, int) {
      require(collateralSats > 0, "zero collateral");
      int maxBorrow = (collateralSats * price) / 110;
      int fee = applyBps(maxBorrow, feeBps);
      return maxBorrow, fee;
    }

    function updateLoanDebt(LoanState loan, int newDebt) returns (LoanState) {
      require(newDebt >= 0, "negative debt");
      return loan.with({ debt: toPaddedBytes(newDebt, 6), status: 0x01 });
    }

    function verifyOracleMsg(datasig s, bytes msg, pubkey pk) returns (bool) {
      return checkDataSig(s, msg, pk);
    }

    function checkNonZero(int x) {
      require(x != 0, "must be non-zero");
    }

    function readsTxContext() returns (int) {
      return tx.inputs.length;
    }

    contract LoanVault(LoanState initial) {
      function update(LoanState next, int expectedFee) {
        int maxBorrow, int fee = calcBorrowAndFee(11000, 100, 50);
        require(fee == expectedFee);
        require(next == updateLoanDebt(initial, maxBorrow));
      }
    }
  `;

  it('evaluates pure helpers + structs off-chain, and spends via MockNetworkProvider', async () => {
    const fullArtifact = compileString(protocolSource, { exportPureFunctions: 'all' });
    const strippedArtifact = { ...fullArtifact, debug: undefined };

    for (const artifact of [fullArtifact, strippedArtifact]) {
      // Context-dependent global function MUST be excluded
      expect(artifact.pureFunctions?.map((f) => f.name)).not.toContain('readsTxContext');

      const provider = new MockNetworkProvider();
      const initialObj = { version: '01', debt: '000000000000', status: '00' };
      const contract = new Contract(artifact, [initialObj], { provider });

      // 1. Transitive pure math (with global constant + tuple return)
      const [maxBorrow, fee] = contract.eval.calcBorrowAndFee(11000n, 100n, 50n) as [bigint, bigint];
      expect(maxBorrow).toBe(10000n);
      expect(fee).toBe(50n);

      // 2. Pure struct input -> struct output
      const updated = contract.eval.updateLoanDebt(initialObj, maxBorrow) as {
        version: Uint8Array;
        debt: Uint8Array;
        status: Uint8Array;
      };
      expect(binToHex(updated.version)).toBe('01');
      expect(binToHex(updated.debt)).toBe('102700000000'); // 10000 little-endian 6 bytes
      expect(binToHex(updated.status)).toBe('01');

      // Round-trip via contract.structs codec
      const packed = contract.structs.LoanState.encode(updated);
      expect(packed.length).toBe(8);
      expect(binToHex(contract.structs.LoanState.decode(packed).debt as Uint8Array)).toBe('102700000000');

      // 3. checkDataSig pure oracle helper
      const msg = new TextEncoder().encode('price=100');
      const sig = secp256k1.signMessageHashSchnorr(alicePriv, sha256.hash(msg));
      expect(typeof sig).not.toBe('string');
      expect(contract.eval.verifyOracleMsg(sig as Uint8Array, msg, alicePub)).toBe(true);
      // On BCH, OP_CHECKDATASIG with a non-empty invalid signature triggers NULLFAIL
      expect(() =>
        contract.eval.verifyOracleMsg(sig as Uint8Array, new TextEncoder().encode('price=101'), alicePub),
      ).toThrow(/NULLFAIL/);

      // 4. void return + require message attribution (direct & nested callee)
      expect(contract.eval.checkNonZero(7n)).toBeUndefined();
      expect(() => contract.eval.checkNonZero(0n)).toThrow(/must be non-zero/);
      expect(() => contract.eval.calcBorrowAndFee(0n, 100n, 50n)).toThrow(/zero collateral/);
      expect(() => contract.eval.calcBorrowAndFee(11000n, 100n, -1n)).toThrow(/negative bps/);

      // 5. Spend contract live in MockNetworkProvider using the evaluated struct object directly!
      provider.addUtxo(contract.address, randomUtxo({ satoshis: 10_000n }));
      const [utxo] = await contract.getUtxos();
      const tx = await new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.update(updated, fee))
        .addOutput({ to: contract.address, amount: 9_000n })
        .send();
      expect(tx.txid).toHaveLength(64);
    }
  });

  it('compiles and evaluates a standalone contract-less pure library (.cash -> createPureEvaluator)', () => {
    const libSource = `
      pragma cashscript ^0.14.0;

      struct Rate {
        bytes2 bps;
        byte flag;
      }

      function sumUpTo(int n) returns (int) {
        int acc = 0;
        int i = 1;
        while (i <= n) {
          acc = acc + i;
          i = i + 1;
        }
        return acc;
      }

      function zeroRate() returns (Rate) {
        return Rate({ bps: 0x0000, flag: 0x00 });
      }

      function falsyValues() returns (int, bool, string) {
        return 0, false, "";
      }
    `;

    const libArtifact = compilePureLibraryString(libSource);
    const evaluator = createPureEvaluator(libArtifact);

    expect(evaluator.sumUpTo(10n)).toBe(55n);
    expect(evaluator.sumUpTo(0n)).toBe(0n);

    const rate = evaluator.zeroRate() as { bps: Uint8Array; flag: Uint8Array };
    expect(binToHex(rate.bps)).toBe('0000');
    expect(binToHex(rate.flag)).toBe('00');

    expect(evaluator.falsyValues()).toEqual([0n, false, '']);
  });

  it('infers bigint for int8..int64 struct fields and evaluates intN + nested structs + StructName.unsafe end-to-end', async () => {
    const source = `
      pragma cashscript ^0.14.0;

      struct RateCfg {
        int16 minRate;
        int16 maxRate;
      }

      struct AccountState {
        RateCfg cfg;
        int48 balance;
        int8 delta;
      }

      function applyStep(AccountState state, int step) returns (AccountState, int) {
        int nextBal = state.balance + step + state.delta;
        AccountState updated = state.with({
          cfg: state.cfg.with({ minRate: state.cfg.minRate + 1 }),
          balance: nextBal,
        });
        return updated, nextBal;
      }

      function unusedHelper(int x) returns (int) {
        return x * 9;
      }

      contract AccountVault(AccountState initial) {
        function step(int amount) {
          AccountState current = AccountState.unsafe(tx.inputs[this.activeInputIndex].nftCommitment);
          require(current.cfg == initial.cfg);
          AccountState next, int nextBal = applyStep(current, amount);
          require(nextBal >= -1000);
          require(tx.outputs[0].nftCommitment == next);
        }
      }
    `;

    // Default exportPureFunctions: true only exports reachable `applyStep` (omitting `unusedHelper`)
    const artifact = compileString(source, { exportPureFunctions: true });
    expect(artifact.pureFunctions?.map((f) => f.name)).toEqual(['applyStep']);

    const provider = new MockNetworkProvider();
    const standaloneCodecs = createStructCodecs(artifact);
    expect(Object.getPrototypeOf(standaloneCodecs)).toBeNull();

    const initialObj = { cfg: { minRate: 5n, maxRate: 100n }, balance: -500n, delta: -2n };
    const cfgBytes = standaloneCodecs.RateCfg.encode({ minRate: 5n, maxRate: 100n });
    expect(standaloneCodecs.AccountState.encode(initialObj)).toEqual(
      standaloneCodecs.AccountState.encode({ cfg: cfgBytes, balance: -500n, delta: -2n }),
    );

    const contract = new Contract(artifact, [initialObj], { provider });

    // Evaluate pure function off-chain with int8..int64 bigint fields and nested struct input/output
    const [nextState, nextBal] = contract.eval.applyStep(initialObj, 150n) as [
      { cfg: { minRate: bigint; maxRate: bigint }; balance: bigint; delta: bigint },
      bigint,
    ];
    expect(nextBal).toBe(-352n);
    expect(nextState).toEqual({
      cfg: { minRate: 6n, maxRate: 100n },
      balance: -352n,
      delta: -2n,
    });

    // Also accepts raw bytes for the nested struct field
    const [nextStateFromRaw, nextBalFromRaw] = contract.eval.applyStep(
      { cfg: cfgBytes, balance: -500n, delta: -2n },
      150n,
    ) as [{ cfg: { minRate: bigint; maxRate: bigint }; balance: bigint; delta: bigint }, bigint];
    expect(nextBalFromRaw).toBe(-352n);
    expect(nextStateFromRaw).toEqual(nextState);

    // Spend live via MockNetworkProvider using encoded commitment (both contract.structs and standaloneCodecs)
    const inputCommitment = contract.structs.AccountState.encodeHex(initialObj);
    const outputCommitment = contract.structs.AccountState.encodeHex(nextState);
    expect(standaloneCodecs.AccountState.decode(outputCommitment)).toEqual(nextState);
    const category = '11'.repeat(32);

    provider.addUtxo(
      contract.tokenAddress,
      randomUtxo({
        satoshis: 100_000n,
        token: { category, amount: 0n, nft: { capability: 'mutable', commitment: inputCommitment } },
      }),
    );
    const [utxo] = await contract.getUtxos();

    const tx = await new TransactionBuilder({ provider })
      .addInput(utxo, contract.unlock.step(150n))
      .addOutput({
        to: contract.tokenAddress,
        amount: 99_000n,
        token: { category, amount: 0n, nft: { capability: 'mutable', commitment: outputCommitment } },
      })
      .send();
    expect(tx.txid).toHaveLength(64);

    // Static type inference check for int8..int64 fields on const artifacts
    const constIntArtifact = {
      contractName: 'TypedIntStruct',
      constructorInputs: [{ name: 's', type: 'bytes7', struct: 'SignedBox' }],
      abi: [{ name: 'noop', inputs: [] }],
      structs: [
        {
          name: 'SignedBox',
          fields: [
            { name: 'flag', type: 'bytes1', size: 1, offset: 0 },
            { name: 'amount', type: 'int48', size: 6, offset: 1 },
          ],
          fixedSize: 7,
          hasDynamicTail: false,
        },
      ],
      pureFunctions: [],
      bytecode: 'OP_1',
      source: '',
      compiler: { name: 'cashc', version: '0.14.0' },
      updatedAt: '2026-12-18T00:00:00.000Z',
    } as const;

    const typedContract = new Contract(constIntArtifact, [{ flag: '01', amount: -42n }], { provider });
    const encodedBox = typedContract.structs.SignedBox.encode({ flag: '01', amount: -42n });
    const decodedBox = typedContract.structs.SignedBox.decode(encodedBox);
    const typedFlag: Uint8Array = decodedBox.flag;
    const typedAmount: bigint = decodedBox.amount;
    expect(binToHex(typedFlag)).toBe('01');
    expect(typedAmount).toBe(-42n);

    if (false as boolean) {
      // @ts-expect-error int48 field must be bigint, not hex string
      typedContract.structs.SignedBox.encode({ flag: '01', amount: '000000000000' });
    }
  });

  it('memoizes decoded pure-function instructions per ArtifactPureFunction and invalidates when bytecode is mutated', () => {
    const addBytecode = buildDefinedProgram([{ id: 0, body: [Op.OP_ADD] }], 0);
    const subBytecode = buildDefinedProgram([{ id: 0, body: [Op.OP_SUB] }], 0);

    const mutableFn = {
      name: 'op',
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      returns: [{ type: 'int' }],
      bytecode: addBytecode,
    };

    const source: PureFunctionSource = { pureFunctions: [mutableFn] };
    const evaluator = createPureEvaluator(source);

    // Repeated calls hit the WeakMap cache and return consistent results
    expect(evaluator.op(10n, 3n)).toBe(13n);
    expect(evaluator.op(20n, 5n)).toBe(25n);
    expect(evalPureFunction(source, 'op', [7n, 2n])).toBe(9n);

    // Mutating bytecode in place invalidates the cache and re-decodes new bytecode
    mutableFn.bytecode = subBytecode;
    expect(evaluator.op(10n, 3n)).toBe(7n);
    expect(evaluator.op(20n, 5n)).toBe(15n);

    // Mutating bytecode to invalid hex invalidates the cache and throws cleanly
    mutableFn.bytecode = 'zzzz';
    expect(() => evaluator.op(10n, 3n)).toThrow(PureFunctionEvaluationError);

    // Restoring valid bytecode works again
    mutableFn.bytecode = addBytecode;
    expect(evaluator.op(4n, 6n)).toBe(10n);
  });

  it('createStructCodecs creates null-prototype standalone codec maps including empty/missing structs', () => {
    const emptyCodecs = createStructCodecs({});
    expect(Object.getPrototypeOf(emptyCodecs)).toBeNull();
    expect(Object.keys(emptyCodecs)).toEqual([]);

    const codecs = createStructCodecs(mathAndStructLibrary);
    expect(Object.getPrototypeOf(codecs)).toBeNull();
    expect(Object.keys(codecs)).toEqual(['LoanState']);
    const hex = codecs.LoanState.encodeHex({ id: '01', debt: 'e80300000000', redeemed: '00' });
    expect(hex).toBe('01e8030000000000');
    expect(codecs.LoanState.decode(hex)).toEqual({
      id: hexToBin('01'),
      debt: hexToBin('e80300000000'),
      redeemed: hexToBin('00'),
    });

    // Forward strictHex default option through createStructCodecs
    const strictCodecs = createStructCodecs(mathAndStructLibrary, { strictHex: true });
    expect(() => strictCodecs.LoanState.decode(`0x${hex}`)).toThrow(StructCodecError);
    expect(strictCodecs.LoanState.decode(hex)).toEqual(codecs.LoanState.decode(hex));
  });

  it('invalidates cached struct codecs if a caller mutates source.structs in place', () => {
    const inner = {
      name: 'Inner',
      fields: [{ name: 'val', type: 'int16', size: 2, offset: 0 }],
      fixedSize: 2,
      hasDynamicTail: false,
    };
    const outer = {
      name: 'Outer',
      fields: [{ name: 'inner', type: 'bytes2', struct: 'Inner', size: 2, offset: 0 }],
      fixedSize: 2,
      hasDynamicTail: false,
    };

    const structs: ArtifactStruct[] = [outer];
    const source: PureFunctionSource = {
      structs,
      pureFunctions: [
        {
          name: 'echoOuter',
          inputs: [{ name: 'o', type: 'bytes2', struct: 'Outer' }],
          returns: [{ type: 'bytes2', struct: 'Outer' }],
          bytecode: buildDefinedProgram([{ id: 0, body: [Op.OP_NOP] }], 0),
        },
      ],
    };

    // Initially Inner is absent from structs -> decoded inner field stays raw Uint8Array
    expect(evalPureFunction(source, 'echoOuter', [{ inner: '0500' }])).toEqual({ inner: hexToBin('0500') });

    // Mutate structs array in place to add Inner -> snapshot detects mutation and rebuilds recursive codec
    structs.push(inner);
    expect(evalPureFunction(source, 'echoOuter', [{ inner: { val: 5n } }])).toEqual({ inner: { val: 5n } });
  });
});

describe('operation cost of pure functions', () => {
  const artifact = compileString(
    `
    function sumTo(int n) returns (int) {
      int sum = 0;
      for (int i = 0; i < n; i++) { sum += i; }
      return sum;
    }
    contract Test() { function spend(int n, int total) { require(sumTo(n) == total); } }`,
    { exportPureFunctions: true },
  );

  const spend = (n: bigint): (() => unknown) => {
    const provider = new MockNetworkProvider();
    const contract = new Contract(artifact, [], { provider });
    const utxo = provider.addUtxo(contract.address, randomUtxo({ satoshis: 100_000_000n }));
    return () =>
      new TransactionBuilder({ provider })
        .addInput(utxo, contract.unlock.spend(n, (n * (n - 1n)) / 2n))
        .addOutput({ to: contract.address, amount: 1000n })
        .debug();
  };

  it('grows with the work that a function does', () => {
    const cost = getPureFunctionOperationCost(artifact, 'sumTo', [5n]);
    expect(cost).toBeGreaterThan(5 * 100);
    expect(getPureFunctionOperationCost(artifact, 'sumTo', [10n])).toBeGreaterThan(cost + 5 * 100);
  });

  it('shows that a call which works off-chain is too expensive on-chain', () => {
    // An input gets a budget of 800 for every byte of its unlocking script (under 100 here), plus 41 bytes
    const budget = 800 * (100 + 41);

    expect(evalPureFunction(artifact, 'sumTo', [200n])).toBe(19_900n);
    expect(getPureFunctionOperationCost(artifact, 'sumTo', [200n])).toBeGreaterThan(budget);
    expect(spend(200n)).toThrow(/operation cost/i);
    expect(spend(5n)).not.toThrow();
  });
});
