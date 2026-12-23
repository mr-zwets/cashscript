import { Fixture } from '../../fixture-utils.js';

export const fixtures: Fixture[] = [
  {
    artifact: {
      contractName: 'MultilineStatements',
      constructorInputs: [{ name: 'x', type: 'int' }, { name: 'y', type: 'string' }],
      abi: [{ name: 'spend', inputs: [{ name: 'a', type: 'int' }, { name: 'b', type: 'string' }] }],
      bytecode: 'OP_ROT OP_SWAP OP_2 OP_SUB OP_NUMEQUAL OP_OVER OP_3 OP_PICK OP_EQUAL OP_BOOLAND OP_IF OP_0 OP_VERIFY OP_ELSE OP_OVER 48656c6c6f20 OP_2 OP_PICK OP_CAT OP_EQUAL OP_IF OP_DUP 576f726c64 OP_EQUALVERIFY OP_ELSE OP_1 OP_0 OP_NOT OP_NUMEQUALVERIFY OP_ENDIF OP_ENDIF OP_2DROP OP_1',
      debug: {
        bytecode: '7b7c52949c785379879a63006967780648656c6c6f2052797e87637605576f726c6488675100919d68686d51',
        logs: [],
        requires: [
          { ip: 14, line: 11 },
          { ip: 25, line: 14 },
          { ip: 30, line: 18 },
        ],
        sourceMap: '9:12:9:13;:17::18;:21::22;:17:::1;:12;10::10:18;;;;9;10:20:12:9:0;11::11:25;:12::27:1;12:15:19:9:0;:19:12:20;:24::32;13:10:13:11;;12:24:::1;:19;13:13:17:9:0;15:16:15:17;:21::28;14:12:16:14:1;17:15:19:9:0;18:20:18:24;:31::36;:28:::1;:12::38;17:15:19:9;12;8:6:20:5;',
      },
      fingerprint: '176fdef989a2fdd4c65897a62d5c01a8675b9e05e8a44e926d671a86f1cafd7a',
    },
  },
];
