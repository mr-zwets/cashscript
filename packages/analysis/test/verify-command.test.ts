import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli, runCliAsync } from '../src/index.js';
import { runVerify } from '../src/verify-command.js';

// `cashcheck verify` delegates to the optional @cashscript/verification; these tests drive the command with stand-ins
// for the package, and with the package itself where it is built.

const missing = (): Promise<unknown> =>
  Promise.reject(
    Object.assign(new Error("Cannot find package '@cashscript/verification'"), { code: 'ERR_MODULE_NOT_FOUND' }),
  );

function standIn(exit: number, z3: string | null = 'Z3 version 5.1.0'): () => Promise<unknown> {
  return async () => ({
    verify: async (file: string, options: Record<string, unknown>) => ({ file, options }),
    renderText: () => 'rendered\n',
    exitCode: () => exit,
    probeZ3: async () => z3,
  });
}

describe('cashcheck verify', () => {
  it('says the optional package is missing, with exit code 1', async () => {
    const result = await runVerify('kinds.json', {}, missing);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/needs the optional package @cashscript\/verification/);
  });

  it('says z3 is missing, with exit code 1, unless only writing the queries', async () => {
    const noZ3 = await runVerify('kinds.json', { z3: '/nowhere/z3' }, standIn(0, null));
    expect(noZ3.code).toBe(1);
    expect(noZ3.err).toMatch(/needs a native z3.*\/nowhere\/z3/);
    const emitted = await runVerify('kinds.json', { emitSmt: 'out' }, standIn(3, null));
    expect(emitted.code).toBe(3);
  });

  it('passes the options on and the exit code through', async () => {
    for (const code of [0, 2, 3]) {
      const result = await runVerify(
        'kinds.json',
        { inputs: 4, outputs: 5, timeout: 9, json: true, allowJsArtifacts: true },
        standIn(code),
      );
      expect(result.code).toBe(code);
      expect(JSON.parse(result.out)).toEqual({
        file: 'kinds.json',
        options: { inputs: 4, outputs: 5, timeoutSeconds: 9, allowJsArtifacts: true },
      });
    }
  });

  it('is asynchronous: the synchronous runCli refuses it with exit code 1', () => {
    let err = '';
    const code = runCli(['verify', 'kinds.json'], { out: () => undefined, err: (text) => void (err += text) });
    expect(code).toBe(1);
    expect(err).toMatch(/runCliAsync/);
  });

  it('rejects a bad bound as a usage error', async () => {
    const code = await runCliAsync(['verify', 'kinds.json', '--inputs', 'many'], {
      out: () => undefined,
      err: () => undefined,
    });
    expect(code).toBe(1);
  });
});

// With the package built, `--emit-smt` runs the whole pipeline but the solver
const packageBuilt = fs.existsSync(fileURLToPath(new URL('../../verification/dist/index.js', import.meta.url)));
describe.skipIf(!packageBuilt)('cashcheck verify with @cashscript/verification', () => {
  const tempDirs: string[] = [];
  afterAll(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes the queries with --emit-smt and decides nothing (exit 3)', async () => {
    const kinds = fileURLToPath(
      new URL('../../verification/test/corpus/r5-wrong-commitment-identity--fixed/kinds.json', import.meta.url),
    );
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cashcheck-verify-'));
    tempDirs.push(directory);
    let out = '';
    const code = await runCliAsync(['verify', kinds, '--inputs', '2', '--outputs', '3', '--emit-smt', directory], {
      out: (text) => void (out += text),
      err: () => undefined,
    });
    expect(code).toBe(3);
    expect(out).toMatch(/nothing decided/);
    expect(fs.readdirSync(directory).filter((file) => file.endsWith('.smt2')).length).toBeGreaterThan(2);
  });

  it('reports an invalid kinds file with exit code 1', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cashcheck-verify-'));
    tempDirs.push(directory);
    const file = path.join(directory, 'kinds.json');
    fs.writeFileSync(file, '{"schemaVersion": 2}');
    let err = '';
    const code = await runCliAsync(['verify', file, '--emit-smt', directory], {
      out: () => undefined,
      err: (text) => void (err += text),
    });
    expect(code).toBe(1);
    expect(err).toMatch(/schemaVersion/);
    expect(err).not.toMatch(/Internal error/);
  });
});
