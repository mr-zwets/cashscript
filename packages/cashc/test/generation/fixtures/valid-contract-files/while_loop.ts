import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'Loopy',
      constructorInputs: [],
      abi: [{ name: 'doLoop', inputs: [] }],
      bytecode: 'OP_0 OP_BEGIN OP_DUP OP_TXINPUTCOUNT OP_LESSTHAN OP_IF OP_1ADD OP_0 OP_ELSE OP_1 OP_ENDIF OP_UNTIL OP_2 OP_GREATERTHAN',
      debug: {
        bytecode: '006576c39f638b006751686652a0',
        sourceMap: '3:16:3:17;5:8:7:9;:15:5:16;:19::35;:15:::1;:37:7:9:0;6:12:6:22:1;5:37:7:9;;;;:8;10:20:10:21:0;:8::23:1',
        logs: [
          { ip: 12, line: 9, data: [{ stackIndex: 0, type: 'int', ip: 12 }] },
        ],
        requires: [
          { ip: 14, line: 10 },
        ],
        sourceTags: '7:11:lc',
      },
      fingerprint: 'c7e1181115db236cb05a0ebda9f3c65b6731040bf9de1ec09472139c1f7eb619',
    },
  },
];
