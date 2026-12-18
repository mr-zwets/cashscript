/* eslint-disable */
import {
  Artifact,
  ArtifactStruct,
  Contract,
  MockNetworkProvider,
  SignatureTemplate,
  StructInputRecord,
  StructOutputRecord,
  createPureEvaluator,
  createStructCodecs,
  evalPureFunction,
} from 'cashscript';
import type { StructInputFromSchema, StructOutputFromSchema } from '../../src/types/type-inference.js';
import p2pkhArtifact from '../fixture/p2pkh.artifact';
import p2pkhArtifactJsonNotConst from '../fixture/p2pkh.json' with { type: 'json' };
import announcementArtifact from '../fixture/announcement.artifact';
import hodlVaultArtifact from '../fixture/hodl_vault.artifact';
import transferWithTimeoutArtifact from '../fixture/transfer_with_timeout.artifact';
import { alicePkh, alicePriv, alicePub, bobPub, oraclePub } from '../fixture/vars';
import { binToHex } from '@bitauth/libauth';

interface ManualArtifactType extends Artifact {
  constructorInputs: [
    {
      name: 'pkh';
      type: 'bytes20';
    },
  ];
  abi: [
    {
      name: 'spend';
      inputs: [
        {
          name: 'pk';
          type: 'pubkey';
        },
        {
          name: 's';
          type: 'sig';
        },
      ];
    },
  ];
}

// Create a MockNetworkProvider for the tests
const provider = new MockNetworkProvider();

// describe('P2PKH contract | single constructor input | single function (2 args)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(p2pkhArtifact, [alicePkh], { provider });
    new Contract(p2pkhArtifact, [binToHex(alicePkh)], { provider });

    // it('should give type errors when using empty constructor inputs')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [], { provider });

    // it('should give type errors when using incorrect constructor input type')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [1000n], { provider });

    // it('should give type errors when using incorrect constructor input length')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [alicePkh, 1000n], { provider });

    // it('should not perform type checking when cast to any')
    new Contract(p2pkhArtifact as any, [alicePkh, 1000n], { provider });

    // it('should not perform type checking when cannot infer type')
    // Note: would be very nice if it *could* infer the type from static json
    new Contract(p2pkhArtifactJsonNotConst, [alicePkh, 1000n], { provider });

    // it('should perform type checking when manually specifying a type
    // @ts-expect-error
    new Contract<ManualArtifactType>(p2pkhArtifactJsonNotConst as any, [alicePkh, 1000n], { provider });

    // it('requires a provider to be passed')
    // @ts-expect-error
    new Contract(p2pkhArtifact, [alicePkh]);
  }

  // describe('Contract unlockers')
  {
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv));

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input types')
    // @ts-expect-error
    contract.unlock.spend(1000n, true);

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv), 100n);
    // @ts-expect-error
    contract.unlock.spend(alicePub);

    // it('should not perform type checking when cast to any')
    const contractAsAny = new Contract(p2pkhArtifact as any, [alicePkh, 1000n], { provider });
    contractAsAny.unlock.notAFunction();
    contractAsAny.unlock.spend();
    contractAsAny.unlock.spend(1000n, true);

    // it('should not perform type checking when cannot infer type')
    // Note: would be very nice if it *could* infer the type from static json
    const contractFromUnknown = new Contract(p2pkhArtifactJsonNotConst, [alicePkh, 1000n], { provider });
    contractFromUnknown.unlock.notAFunction();
    contractFromUnknown.unlock.spend();
    contractFromUnknown.unlock.spend(1000n, true);

    // it('should give type errors when calling methods that do not exist on the returned object')
    // @ts-expect-error
    contract.unlock.spend().notAFunction();
    // @ts-expect-error
    contractAsAny.unlock.spend().notAFunction();
    // @ts-expect-error
    contractFromUnknown.unlock.spend().notAFunction();
  }

  // describe('Contract unlockers')
  {
    const contract = new Contract(p2pkhArtifact, [alicePkh], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv)).generateUnlockingBytecode;

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input types')
    // @ts-expect-error
    contract.unlock.spend(1000n, true);

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.spend(alicePub, new SignatureTemplate(alicePriv), 100n);
    // @ts-expect-error
    contract.unlock.spend(alicePub);

    // it('should not perform type checking when cast to any')
    const contractAsAny = new Contract(p2pkhArtifact as any, [alicePkh, 1000n], { provider });
    contractAsAny.unlock.notAFunction().generateUnlockingBytecode;
    contractAsAny.unlock.spend();
    contractAsAny.unlock.spend(1000n, true);

    // it('should not perform type checking when cannot infer type')
    // Note: would be very nice if it *could* infer the type from static json
    const contractFromUnknown = new Contract(p2pkhArtifactJsonNotConst, [alicePkh, 1000n], { provider });
    contractFromUnknown.unlock.notAFunction().generateUnlockingBytecode;
    contractFromUnknown.unlock.spend();
    contractFromUnknown.unlock.spend(1000n, true);

    // it('should give type errors when calling methods that do not exist on the returned object')
    // @ts-expect-error
    contract.unlock.spend().notAFunction();
    // @ts-expect-error
    contractAsAny.unlock.spend().notAFunction();
    // @ts-expect-error
    contractFromUnknown.unlock.spend().notAFunction();
  }
}

// describe('Announcement contract | no constructor inputs | single function (no args)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(announcementArtifact, [], { provider });

    // it('should give type errors when using incorrect constructor input length')
    // @ts-expect-error
    new Contract(announcementArtifact, [1000n], { provider });

    // it('should give type errors when passing in completely incorrect type')
    // @ts-expect-error
    new Contract(announcementArtifact, 'hello', { provider });
  }

  // describe('Contract unlockers')
  {
    // it('should not give type errors when using correct function inputs')
    const contract = new Contract(announcementArtifact, [], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.announce();

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.announce('hello world');
  }
}

// describe('HodlVault contract | 4 constructor inputs | single function (3 args)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub), 1000n, 1000n], { provider });

    // it('should give type errors when using too few constructor inputs')
    // @ts-expect-error
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub)], { provider });

    // it('should give type errors when using incorrect constructor input type')
    // @ts-expect-error
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub), 1000n, 'hello'], { provider });
    // @ts-expect-error
    new Contract(hodlVaultArtifact, [alicePub, binToHex(oraclePub), true, 1000n], { provider });
  }
}

// describe('TransferWithTimeout contract | 3 constructor inputs | two functions (1 arg each)')
{
  // describe('Constructor arguments')
  {
    // it('should not give type errors when using correct constructor inputs')
    new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], { provider });
  }

  // describe('Contract unlockers')
  {
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], { provider });

    // it('should not give type errors when using correct function inputs')
    contract.unlock.transfer(new SignatureTemplate(alicePriv));
    contract.unlock.timeout(new SignatureTemplate(alicePriv));

    // it('should give type errors when calling a function that does not exist')
    // @ts-expect-error
    contract.unlock.notAFunction();

    // it('should give type errors when using incorrect function input types')
    // @ts-expect-error
    contract.unlock.transfer(1000n);
    // @ts-expect-error
    contract.unlock.timeout(true);

    // it('should give type errors when using incorrect function input length')
    // @ts-expect-error
    contract.unlock.transfer(new SignatureTemplate(alicePub), 100n);
    // @ts-expect-error
    contract.unlock.timeout();
  }
}

// describe('P2S contract')
{
  // describe('with inline contractType')
  {
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], {
      provider,
      contractType: 'p2s',
    });

    // it('should give type errors when accessing address, tokenAddress, and scriptHash')
    // @ts-expect-error
    console.log(contract.address);
    // @ts-expect-error
    console.log(contract.tokenAddress);
    // @ts-expect-error
    console.log(contract.scriptHash);

    // it('should give type errors when trying to compare contractType to p2sh32)
    // @ts-expect-error
    console.log(contract.contractType == 'p2sh32');
  }

  // describe('with options object')
  {
    const options = { provider, contractType: 'p2s' } as const;
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], options);

    // it('should give type errors when accessing address, tokenAddress, and scriptHash')
    // @ts-expect-error
    console.log(contract.address);
    // @ts-expect-error
    console.log(contract.tokenAddress);
    // @ts-expect-error
    console.log(contract.scriptHash);

    // it('should give type errors when trying to compare contractType to p2sh32)
    // @ts-expect-error
    console.log(contract.contractType == 'p2sh32');
  }

  // describe('without passed contractType')
  {
    const contract = new Contract(transferWithTimeoutArtifact, [alicePub, bobPub, 100_000n], { provider });

    // it('should NOT give type errors when accessing address, tokenAddress, and scriptHash (default contractType is p2sh32)')
    console.log(contract.address);
    console.log(contract.tokenAddress);
    const scriptHash: string = contract.scriptHash;
    console.log(scriptHash);

    // it('should NOT give type errors when trying to compare contractType to p2sh32)
    console.log(contract.contractType == 'p2sh32');

    // it('should give type errors when trying to compare contractType to p2s)
    // @ts-expect-error
    console.log(contract.contractType == 'p2s');
  }
}

// describe('Structs (#544) and Pure Function Evaluation (#546) type inference')
{
  const structAndPureArtifact = {
    contractName: 'TypedLoanVault',
    constructorInputs: [{ name: 'initial', type: 'bytes8', struct: 'LoanState' }],
    abi: [
      {
        name: 'update',
        inputs: [
          { name: 'next', type: 'bytes8', struct: 'LoanState' },
          { name: 'payment', type: 'int' },
        ],
      },
    ],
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
        name: 'calcDebt',
        inputs: [
          { name: 'loan', type: 'bytes8', struct: 'LoanState' },
          { name: 'payment', type: 'int' },
        ],
        returns: [{ type: 'bytes8', struct: 'LoanState' }],
        bytecode: '',
      },
      {
        name: 'divmod',
        inputs: [
          { name: 'a', type: 'int' },
          { name: 'b', type: 'int' },
        ],
        returns: [{ type: 'int' }, { type: 'int' }],
        bytecode: '',
      },
      {
        name: 'checkNonZero',
        inputs: [{ name: 'x', type: 'int' }],
        returns: [],
        bytecode: '',
      },
      {
        name: 'zeroArgConst',
        inputs: [],
        returns: [{ type: 'int' }],
        bytecode: '',
      },
    ],
    bytecode: 'OP_1',
    source: '',
    compiler: { name: 'cashc', version: '0.14.0' },
    updatedAt: '2026-12-18T00:00:00.000Z',
  } as const;

  // Constructor accepts both typed struct objects and raw bytes/hex
  const contract = new Contract(structAndPureArtifact, [{ id: '01', debt: '000000000000', redeemed: '00' }], { provider });
  new Contract(structAndPureArtifact, ['0100000000000000'], { provider });
  new Contract(structAndPureArtifact, [new Uint8Array(8)], { provider });

  // @ts-expect-error missing struct field in constructor arg
  new Contract(structAndPureArtifact, [{ id: '01', debt: '000000000000' }], { provider });
  // @ts-expect-error unknown struct field in constructor arg
  new Contract(structAndPureArtifact, [{ id: '01', debtt: '000000000000', redeemed: '00' }], { provider });
  // @ts-expect-error wrong primitive type for struct constructor arg
  new Contract(structAndPureArtifact, [123n], { provider });

  // contract.structs codecs are strongly typed
  const encodedLoan: Uint8Array = contract.structs.LoanState.encode({ id: '01', debt: '000000000000', redeemed: '00' });
  const encodedLoanHex: string = contract.structs.LoanState.encodeHex({ id: '01', debt: '000000000000', redeemed: '00' });
  const decodedLoan = contract.structs.LoanState.decode(encodedLoan);
  const decodedId: Uint8Array = decodedLoan.id;
  const decodedDebt: Uint8Array = decodedLoan.debt;
  console.log(encodedLoanHex, decodedId, decodedDebt);

  // @ts-expect-error unknown struct name on contract.structs
  contract.structs.UnknownStruct;
  // @ts-expect-error wrong field value type in codec.encode
  contract.structs.LoanState.encode({ id: 1n, debt: '000000000000', redeemed: '00' });
  // @ts-expect-error unknown property on decoded struct
  decodedLoan.nonExistent;

  // contract.unlock accepts both struct objects and raw bytes
  contract.unlock.update({ id: '01', debt: '000000000000', redeemed: '01' }, 100n);
  contract.unlock.update('0100000000000001', 100n);
  // @ts-expect-error missing field in struct unlock arg
  contract.unlock.update({ id: '01', debt: '000000000000' }, 100n);

  // contract.eval strongly infers parameter types and return types (struct, tuple, void, 0-arg)
  const nextLoan: { id: Uint8Array; debt: Uint8Array; redeemed: Uint8Array } = contract.eval.calcDebt(
    { id: '01', debt: 'e80300000000', redeemed: '00' },
    400n,
  );
  const nextLoanFromHex: { id: Uint8Array; debt: Uint8Array; redeemed: Uint8Array } = contract.eval.calcDebt(
    '01e8030000000000',
    400n,
  );
  const [quotient, remainder]: [bigint, bigint] = contract.eval.divmod(17n, 5n);
  const voidRes: void = contract.eval.checkNonZero(1n);
  const answer: bigint = contract.eval.zeroArgConst();
  console.log(nextLoan, nextLoanFromHex, quotient, remainder, voidRes, answer);

  // @ts-expect-error unknown pure function name on contract.eval
  contract.eval.unknownFn();
  // @ts-expect-error wrong arg type on contract.eval
  contract.eval.divmod(17n, '5');
  // @ts-expect-error wrong return type assignment from contract.eval
  const badReturn: string = contract.eval.zeroArgConst();
  console.log(badReturn);

  // Standalone createPureEvaluator & evalPureFunction typing + required-args soundness
  const standalone = createPureEvaluator(structAndPureArtifact);
  const standaloneDiff: [bigint, bigint] = standalone.divmod(10n, 3n);
  const evalDirect: [bigint, bigint] = evalPureFunction(structAndPureArtifact, 'divmod', [10n, 3n]);
  const evalZeroArgOmitted: bigint = evalPureFunction(structAndPureArtifact, 'zeroArgConst');
  const evalZeroArgEmpty: bigint = evalPureFunction(structAndPureArtifact, 'zeroArgConst', []);
  console.log(standaloneDiff, evalDirect, evalZeroArgOmitted, evalZeroArgEmpty);

  // @ts-expect-error omitting required args on non-nullary pure function
  evalPureFunction(structAndPureArtifact, 'divmod');
  // @ts-expect-error wrong tuple arg types on evalPureFunction
  evalPureFunction(structAndPureArtifact, 'divmod', [10n, '3']);
  // @ts-expect-error unknown function name on evalPureFunction
  evalPureFunction(structAndPureArtifact, 'notDefined', []);

  // Artifacts without structs / pureFunctions have empty structs & eval maps
  const p2pkhContract = new Contract(p2pkhArtifact, [alicePkh], { provider });
  // @ts-expect-error p2pkhArtifact has no structs
  p2pkhContract.structs.LoanState;
  // @ts-expect-error p2pkhArtifact has no pureFunctions
  p2pkhContract.eval.anything();

  // Widened Artifact allows dynamic access to structs, eval, and evalPureFunction
  const widenedArtifact = structAndPureArtifact as unknown as Artifact;
  const widenedContract = new Contract(widenedArtifact, ['0100000000000000'], { provider });
  widenedContract.structs.LoanState.encode({ id: '01', debt: '000000000000', redeemed: '00' });
  widenedContract.eval.divmod(10n, 3n);
  evalPureFunction(widenedArtifact, 'divmod', [10n, 3n]);
  evalPureFunction(widenedArtifact, 'zeroArgConst');

  // Standalone createStructCodecs and nested struct type inference
  const nestedArtifact = {
    contractName: 'NestedTypedVault',
    constructorInputs: [{ name: 'initial', type: 'bytes10', struct: 'Outer' }],
    abi: [{ name: 'step', inputs: [{ name: 'next', type: 'bytes10', struct: 'Outer' }] }],
    structs: [
      {
        name: 'Inner',
        fields: [
          { name: 'minRate', type: 'int16', size: 2, offset: 0 },
          { name: 'maxRate', type: 'int16', size: 2, offset: 2 },
        ],
        fixedSize: 4,
        hasDynamicTail: false,
      },
      {
        name: 'Outer',
        fields: [
          { name: 'cfg', type: 'bytes4', struct: 'Inner', size: 4, offset: 0 },
          { name: 'balance', type: 'int48', size: 6, offset: 4 },
        ],
        fixedSize: 10,
        hasDynamicTail: false,
      },
    ],
    pureFunctions: [
      {
        name: 'bump',
        inputs: [{ name: 'state', type: 'bytes10', struct: 'Outer' }],
        returns: [{ type: 'bytes10', struct: 'Outer' }],
        bytecode: '',
      },
    ],
    bytecode: 'OP_1',
    source: '',
    compiler: { name: 'cashc', version: '0.14.0' },
    updatedAt: '2026-12-18T00:00:00.000Z',
  } as const;

  const standaloneCodecs = createStructCodecs(nestedArtifact);
  const encodedNested: Uint8Array = standaloneCodecs.Outer.encode({
    cfg: { minRate: 5n, maxRate: 10n },
    balance: 100n,
  });
  standaloneCodecs.Outer.encode({ cfg: '05000a00', balance: 100n });
  const decodedNested = standaloneCodecs.Outer.decode(encodedNested);
  const decodedMinRate: bigint = decodedNested.cfg.minRate;
  const decodedBalance: bigint = decodedNested.balance;
  console.log(decodedMinRate, decodedBalance);

  // @ts-expect-error wrong nested field type in createStructCodecs
  standaloneCodecs.Outer.encode({ cfg: { minRate: '0500', maxRate: 10n }, balance: 100n });
  // @ts-expect-error unknown struct in createStructCodecs
  standaloneCodecs.Missing;

  const nestedContract = new Contract(nestedArtifact, [{ cfg: { minRate: 5n, maxRate: 10n }, balance: 100n }], {
    provider,
  });
  nestedContract.unlock.step({ cfg: { minRate: 6n, maxRate: 10n }, balance: 100n });
  const evalNested: { cfg: { minRate: bigint; maxRate: bigint }; balance: bigint } = nestedContract.eval.bump({
    cfg: { minRate: 5n, maxRate: 10n },
    balance: 100n,
  });
  console.log(evalNested.cfg.maxRate);

  // @ts-expect-error missing nested field in contract.unlock
  nestedContract.unlock.step({ cfg: { minRate: 6n }, balance: 100n });
  // @ts-expect-error wrong nested field type in contract.eval
  nestedContract.eval.bump({ cfg: { minRate: '0500', maxRate: 10n }, balance: 100n });

  // Guard 1: Widened ArtifactStruct falls back to StructInputRecord / StructOutputRecord (accepts bigint & nested objects)
  const widenedInput: StructInputFromSchema<ArtifactStruct> = {
    amount: 42n,
    nested: { inner: 1n },
    raw: 'aabb',
  };
  const widenedOutput: StructOutputFromSchema<ArtifactStruct> = {
    amount: 42n,
    nested: { inner: 1n },
    raw: new Uint8Array(2),
  };
  const widenedInputCheck: StructInputRecord = widenedInput;
  const widenedOutputCheck: StructOutputRecord = widenedOutput;
  console.log(widenedInputCheck, widenedOutputCheck);

  // Guard 2: Widened TStructs (readonly ArtifactStruct[]) soundly widens nested struct fields instead of collapsing to Uint8Array
  type MixedStructsTuple = readonly [(typeof nestedArtifact)['structs'][1], ArtifactStruct];
  type MixedOuterInput = StructInputFromSchema<(typeof nestedArtifact)['structs'][1], MixedStructsTuple>;
  type MixedOuterOutput = StructOutputFromSchema<(typeof nestedArtifact)['structs'][1], MixedStructsTuple>;
  const mixedInputNested: MixedOuterInput = { cfg: { minRate: 1n, maxRate: 2n }, balance: 10n };
  const mixedOutputFromNested: MixedOuterOutput = { cfg: { minRate: 1n, maxRate: 2n }, balance: 10n };
  const mixedOutputFromBytes: MixedOuterOutput = { cfg: new Uint8Array(4), balance: 10n };
  console.log(mixedInputNested, mixedOutputFromNested, mixedOutputFromBytes);
  // @ts-expect-error widened TStructs output may be StructOutputRecord, not strictly Uint8Array
  const badMixedBytes: Uint8Array = mixedOutputFromNested.cfg;
  console.log(badMixedBytes);

  // Guard 3: Optional `structs?: readonly [...]` tuple unwraps NonNullable<TStructs> across codecs, eval, and Contract
  type OptionalStructsArtifact = Omit<typeof nestedArtifact, 'structs'> & {
    readonly structs?: (typeof nestedArtifact)['structs'];
  };
  const optionalStructsArtifact = nestedArtifact as OptionalStructsArtifact;
  const optionalCodecs = createStructCodecs(optionalStructsArtifact);
  const optionalOuterCodec = optionalCodecs.Outer;
  // @ts-expect-error optional structs tuple yields optional codec entries
  optionalOuterCodec.encode({ cfg: { minRate: 5n, maxRate: 10n }, balance: 100n });
  if (optionalOuterCodec) {
    const decodedOpt = optionalOuterCodec.decode(
      optionalOuterCodec.encode({ cfg: { minRate: 5n, maxRate: 10n }, balance: 100n }),
    );
    const optMinRate: bigint = decodedOpt.cfg.minRate;
    console.log(optMinRate);
  }
  const optionalEval = createPureEvaluator(optionalStructsArtifact);
  const optionalEvalResult: { cfg: { minRate: bigint; maxRate: bigint }; balance: bigint } = optionalEval.bump({
    cfg: { minRate: 5n, maxRate: 10n },
    balance: 100n,
  });
  console.log(optionalEvalResult.cfg.minRate);
  // @ts-expect-error wrong nested field type still caught with optional structs tuple
  optionalEval.bump({ cfg: { minRate: '0500', maxRate: 10n }, balance: 100n });

  const optionalContract = new Contract(optionalStructsArtifact, [{ cfg: { minRate: 5n, maxRate: 10n }, balance: 100n }], {
    provider,
  });
  optionalContract.unlock.step({ cfg: { minRate: 6n, maxRate: 10n }, balance: 100n });
  // @ts-expect-error wrong nested field type still caught in Contract.unlock with optional structs tuple
  optionalContract.unlock.step({ cfg: { minRate: '0600', maxRate: 10n }, balance: 100n });
}
