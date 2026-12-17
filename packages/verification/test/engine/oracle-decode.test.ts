import { OpcodesBchSpec, decodeAuthenticationInstructions, hexToBin } from '@bitauth/libauth';
import { compileFile } from 'cashc';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scriptToBytecode } from '../../src/engine/oracle/concrete.js';
import { asmToScript, type Script } from '../../src/engine/script/script.js';

// The artifact decoder (`asmToScript` from @cashscript/utils) is the one CashScript-provided step between an artifact
// and the interpreter. Cross-check it against libauth on compiled corpus contracts: an independent ASM reading with
// libauth's opcode table must give the same instructions, and re-encoding then decoding with libauth must round-trip.

const CORPUS = fileURLToPath(new URL('../corpus/', import.meta.url));
const SAMPLE = Number(process.env.DECODE_SAMPLE ?? 40);

function sources(): string[] {
  const folders = fs.readdirSync(CORPUS).filter((entry) => fs.statSync(path.join(CORPUS, entry)).isDirectory());
  const files = folders.flatMap((folder) =>
    fs
      .readdirSync(path.join(CORPUS, folder))
      .filter((file) => file.endsWith('.cash'))
      .map((file) => path.join(CORPUS, folder, file)),
  );
  return files.filter((_file, index) => index % Math.max(1, Math.floor(files.length / SAMPLE)) === 0);
}

function viaLibauth(asm: string): Script {
  const table = OpcodesBchSpec as unknown as Record<string, number | string>;
  return asm
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      if (!token.startsWith('OP_')) return hexToBin(token);
      const op = table[token];
      if (typeof op !== 'number') throw new Error(`unknown opcode ${token}`);
      return op;
    });
}

// Compare by pushed value: OP_0 is an empty push, and the minimal encoder turns 1-byte constants 1..16 into OP_N
function normalise(script: Script): Script {
  return script.map((item) =>
    typeof item === 'number' && item >= 0x51 && item <= 0x60
      ? Uint8Array.of(item - 0x50)
      : item === 0
        ? new Uint8Array()
        : item,
  );
}

function same(a: Script, b: Script): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i];
      if (x instanceof Uint8Array && y instanceof Uint8Array)
        return x.length === y.length && x.every((byte, k) => byte === y[k]);
      return x === y;
    })
  );
}

describe('artifact decoding vs libauth', () => {
  const files = sources();
  it('samples corpus contracts', () => {
    expect(files.length).toBeGreaterThan(10);
  });
  for (const file of files) {
    it(`${path.basename(path.dirname(file))}/${path.basename(file)}`, () => {
      const { bytecode } = compileFile(file);
      const ours = asmToScript(bytecode);
      expect(same(normalise(ours), normalise(viaLibauth(bytecode)))).toBe(true);
      const roundTrip = decodeAuthenticationInstructions(scriptToBytecode(ours)).map((instruction) =>
        'data' in instruction && instruction.opcode <= 0x4e ? instruction.data : instruction.opcode,
      );
      expect(same(normalise(roundTrip), normalise(ours))).toBe(true);
    });
  }
});
