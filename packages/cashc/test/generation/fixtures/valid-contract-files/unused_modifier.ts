import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'UnusedModifier',
      constructorInputs: [{ name: 'salt', type: 'int' }],
      abi: [
        {
          name: 'spend',
          inputs: [{ name: 'a', type: 'int' }, { name: 'b', type: 'int' }, { name: 'zeroPadding', type: 'bytes' }],
        },
      ],
      bytecode:
        // contract UnusedModifier(int unused salt) {
        'OP_DROP '
        // function spend(int a, int b, bytes unused zeroPadding) {
        + 'OP_ROT OP_DROP '
        // int unused scratch = a + b;
        + 'OP_2DUP OP_ADD OP_DROP '
        // int constant unused magic = 42; (elided: OP_DROP <push> OP_DROP => OP_DROP)
        // require(pad(a, 100) + b == 5);
        + 'OP_ADD OP_5 OP_NUMEQUAL',
      fingerprint: '91a7860219221e4348bd8b9cde3787f08d7a57f948656cc1a4f77cde6ab9cace',
      debug: {
        bytecode: '757b756e937593559c',
        sourceMap: '5:24:5:39;6:33:6:57;;7:29:7:34;::::1;:8:9:27;9:16::31;:35::36:0;:8::38:1',
        logs: [],
        requires: [{ ip: 10, line: 9 }],
        functions: [
          {
            name: 'pad',
            inputs: [{ name: 'value', type: 'int' }, { name: 'padding', type: 'int' }],
            bytecode: '75',
            sourceMap: '1:24:1:42',
            logs: [],
            requires: [],
          },
        ],
        inlineRanges: '6:6:pad',
      },
    },
  },
  {
    // The `unused` modifier — unused parameters keep their slot in constructorInputs / abi / frame
    // inputs, but are dropped from the stack: constructor and contract function parameters in the
    // contract prologue (rolled up first if buried), locals right after their initialiser, and
    // global-function parameters in the function-body prologue.
    compilerOptions: { disableInlining: true },
    artifact: {
      contractName: 'UnusedModifier',
      constructorInputs: [{ name: 'salt', type: 'int' }],
      abi: [{
        name: 'spend',
        inputs: [{ name: 'a', type: 'int' }, { name: 'b', type: 'int' }, { name: 'zeroPadding', type: 'bytes' }],
      }],
      bytecode:
        // OP_DEFINE pad (id 0): drop unused param `padding`, leaving `value` as the return value
        '75 OP_0 OP_DEFINE '
        // drop unused constructor param `salt` (top of stack)
        + 'OP_DROP '
        // roll up and drop unused function param `zeroPadding`
        + 'OP_ROT OP_DROP '
        // int unused scratch = a + b — initialiser is evaluated, then dropped
        + 'OP_2DUP OP_ADD OP_DROP '
        // int constant unused magic = 42 — elided (OP_DROP <push> OP_DROP => OP_DROP)
        // require(pad(a, 100) + b == 5)
        + '64 OP_0 OP_INVOKE OP_ADD OP_5 OP_NUMEQUAL',
      debug: {
        bytecode: '01750089757b756e93750164008a93559c',
        logs: [],
        requires: [
          { ip: 16, line: 9 },
        ],
        sourceMap: '1::3:1;;::::1;5:24:5:39:0;6:33:6:57;;7:29:7:34;::::1;:8:8:39;9:23:9:26:0;:16::27:1;;:::31;:35::36:0;:8::38:1',
        functions: [
          {
            id: 0,
            name: 'pad',
            inputs: [{ name: 'value', type: 'int' }, { name: 'padding', type: 'int' }],
            bytecode: '75',
            sourceMap: '1:24:1:42',
            logs: [],
            requires: [],
          },
        ],
      },
      fingerprint: '1bf31edbe867811dead9d403df3ef812a49e9ce4a84b234c45fc441721e2aad2',
    },
  },
];
