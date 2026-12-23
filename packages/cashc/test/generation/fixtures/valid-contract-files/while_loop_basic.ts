import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'WhileLoopBasic',
      constructorInputs: [],
      abi: [{ name: 'spend', inputs: [] }],
      bytecode: 'OP_0 OP_BEGIN OP_DUP OP_3 OP_LESSTHAN OP_IF OP_1ADD OP_0 OP_ELSE OP_1 OP_ENDIF OP_UNTIL OP_3 OP_NUMEQUAL',
      debug: {
        bytecode: '006576539f638b0067516866539c',
        sourceMap: '3:16:3:17;5:8:7:9;:15:5:16;:19::20;:15:::1;:22:7:9:0;6:12:6:22:1;5:22:7:9;;;;:8;9:21:9:22:0;:8::24:1',
        logs: [],
        requires: [
          { ip: 14, line: 9 },
        ],
        sourceTags: '7:11:lc',
      },
      fingerprint: 'fd83677fe26a133e02ec383fe66b9ee8d3418b18324154047ae62a3d056ce94b',
    },
  },
];
