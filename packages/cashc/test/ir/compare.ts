import { createVirtualMachineBch2026, hash256, type AuthenticationProgramCommon, type Output } from '@bitauth/libauth';
import { asmToBytecode, encodeBool, encodeInt, Op, scriptToBytecode } from '@cashscript/utils';
import { compileString } from '../../src/index.js';

export type Argument = bigint | boolean | Uint8Array;

export interface Difference {
  args: string;
  current: boolean;
  ir: boolean;
}

const vm = createVirtualMachineBch2026(true);

/**
 * Compile a contract with the current backend and with CashIR, spend it with every list of arguments, and return the
 * spends that only one of them accepts.
 */
export function findDifferences(source: string, argumentLists: Argument[][], functionIndex?: number): Difference[] {
  const compile = (ir: boolean): Uint8Array => {
    const options = { ir, warningListener: () => {} };
    return asmToBytecode(compileString(source, options).bytecode);
  };
  const [currentBytecode, irBytecode] = [compile(false), compile(true)];

  return argumentLists
    .map((args) => ({
      args: args.map(String).join(', '),
      current: accepts(currentBytecode, args, functionIndex),
      ir: accepts(irBytecode, args, functionIndex),
    }))
    .filter(({ current, ir }) => current !== ir);
}

/** Every combination of one value from each list */
export function combinations<T>(...lists: T[][]): T[][] {
  return lists.reduce<T[][]>((rows, list) => rows.flatMap((row) => list.map((value) => [...row, value])), [[]]);
}

function accepts(redeemScript: Uint8Array, args: Argument[], functionIndex?: number): boolean {
  const selector = functionIndex === undefined ? [] : [encodeInt(BigInt(functionIndex))];
  const unlockingBytecode = scriptToBytecode([...args.map(encodeArgument).reverse(), ...selector, redeemScript]);
  const lockingBytecode = scriptToBytecode([Op.OP_HASH256, hash256(redeemScript), Op.OP_EQUAL]);

  return vm.stateSuccess(vm.evaluate(createProgram(lockingBytecode, unlockingBytecode))) === true;
}

function encodeArgument(argument: Argument): Uint8Array {
  if (typeof argument === 'bigint') return encodeInt(argument);
  if (typeof argument === 'boolean') return encodeBool(argument);
  return argument;
}

function createProgram(lockingBytecode: Uint8Array, unlockingBytecode: Uint8Array): AuthenticationProgramCommon {
  const output: Output = { lockingBytecode, valueSatoshis: 10_000n };
  return {
    inputIndex: 0,
    sourceOutputs: [output],
    transaction: {
      version: 2,
      locktime: 0,
      inputs: [
        { outpointIndex: 0, outpointTransactionHash: new Uint8Array(32).fill(7), sequenceNumber: 0, unlockingBytecode },
      ],
      outputs: [output],
    },
  };
}
