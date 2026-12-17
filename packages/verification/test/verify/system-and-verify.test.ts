import { compileString } from 'cashc';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateSpecification } from '../../src/kinds/generate.js';
import { KindsError, parseKinds, readKindsFile } from '../../src/kinds/kinds.js';
import { EXIT, exitCode, renderText, verify, VerifyOptionError } from '../../src/index.js';
import { loadContracts, makeUniverse } from '../../src/verify/system.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('kinds validation & policy generation edge cases', () => {
  it('rejects non-identifier category, contract, and userToken names (including colons)', () => {
    expect(() =>
      parseKinds({ schemaVersion: 1, categories: { 'bad-name': {} }, contracts: { A: { source: 'A.cash' } } }, '/k.json'),
    ).toThrow(KindsError);
    expect(() =>
      parseKinds({ schemaVersion: 1, categories: {}, contracts: { 'A:B': { source: 'A.cash' } } }, '/k.json'),
    ).toThrow(KindsError);
    expect(() =>
      parseKinds(
        {
          schemaVersion: 1,
          categories: { sys: {} },
          contracts: { A: { source: 'A.cash' } },
          userTokens: { 'A:sys': { category: 'sys', capability: 'none' } },
        },
        '/k.json',
      ),
    ).toThrow(KindsError);
  });

  it('rejects a self-referential companion', () => {
    expect(() =>
      parseKinds({ schemaVersion: 1, categories: {}, contracts: { A: { source: 'A.cash', companion: 'A' } } }, '/k.json'),
    ).toThrow(/cannot be its own companion/);
  });

  it('reports userTokens fungible unique as unsupported instead of silently dropping it', () => {
    const kinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { sys: {} },
        contracts: { A: { source: 'A.cash' } },
        userTokens: { u: { category: 'sys', capability: 'fungible', unique: true } },
      },
      '/k.json',
    );
    const spec = generateSpecification(kinds);
    expect(spec.unsupported.some((entry) => entry.declaration === 'userTokens.u' && entry.kind === 'property')).toBe(true);
    expect(spec.ledger.find((entry) => entry.declaration === 'userTokens.u')?.classification).toBe('unsupported');
  });

  it('deduplicates identical unique/singleUse holdings and mentions unique in base-case assumption', () => {
    const kinds = parseKinds(
      {
        schemaVersion: 1,
        categories: { sys: {} },
        contracts: {
          A: {
            source: 'A.cash',
            holds: [
              { category: 'sys', capability: 'mutable', unique: true, singleUse: true },
              { category: 'sys', capability: 'mutable', unique: true, singleUse: true },
            ],
          },
        },
      },
      '/k.json',
    );
    const spec = generateSpecification(kinds);
    expect(spec.invariants.filter((inv) => inv.kind === 'unique')).toHaveLength(1);
    expect(spec.properties.filter((prop) => prop.kind === 'consumed')).toHaveLength(1);
    expect(spec.assumptions.find((a) => a.id === 'base-case')?.statement).toContain('unique');
  });
});

describe('system loading, artifact safety, and error wrapping', () => {
  const simpleSource =
    'pragma cashscript ^0.14.0;\ncontract Box(bytes4 tag) { function spend() { require(tag.length == 4); } }\n';

  it('blocks non-.json artifact modules unless allowJsArtifacts is explicitly enabled', async () => {
    const dir = makeTempDir('verify-js-artifact-');
    const artifact = compileString(simpleSource);
    const mjsPath = path.join(dir, 'Box.mjs');
    fs.writeFileSync(mjsPath, `export default ${JSON.stringify(artifact)};\n`);
    const kinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { Box: { artifact: './Box.mjs' } } },
      path.join(dir, 'kinds.json'),
    );
    const universe = makeUniverse(kinds);
    await expect(loadContracts(kinds, universe)).rejects.toThrow(KindsError);
    await expect(loadContracts(kinds, universe)).rejects.toThrow(/allowJsArtifacts/);
    const loaded = await loadContracts(kinds, universe, { allowJsArtifacts: true });
    expect(loaded).toHaveLength(1);
    expect(loaded[0].name).toBe('Box');
  });

  it('wraps missing/invalid JSON artifacts, directories, and unresolved bare specifiers in KindsError', async () => {
    const dir = makeTempDir('verify-errors-');
    const subDir = path.join(dir, 'folder');
    fs.mkdirSync(subDir);
    const badJson = path.join(dir, 'bad.json');
    fs.writeFileSync(badJson, '{not json');

    const badSourceKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { Box: { source: './folder' } } },
      path.join(dir, 'kinds.json'),
    );
    await expect(loadContracts(badSourceKinds, makeUniverse(badSourceKinds))).rejects.toThrow(KindsError);

    const badJsonKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { Box: { artifact: './bad.json' } } },
      path.join(dir, 'kinds.json'),
    );
    await expect(loadContracts(badJsonKinds, makeUniverse(badJsonKinds))).rejects.toThrow(KindsError);

    const missingPkgKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { Box: { artifact: '@nonexistent-pkg-xyz/Box.json' } } },
      path.join(dir, 'kinds.json'),
    );
    await expect(loadContracts(missingPkgKinds, makeUniverse(missingPkgKinds))).rejects.toThrow(KindsError);

    expect(() => readKindsFile(subDir)).toThrow(KindsError);
  });

  it('checks fixed-width byte argument lengths and guards excludeFunctions against Object.prototype', async () => {
    const dir = makeTempDir('verify-args-');
    const artifact = compileString(simpleSource);
    fs.writeFileSync(path.join(dir, 'Box.json'), JSON.stringify(artifact));

    const badArgKinds = parseKinds(
      {
        schemaVersion: 1,
        categories: {},
        contracts: { Box: { artifact: './Box.json', arguments: { tag: '0x0102' } } },
      },
      path.join(dir, 'kinds.json'),
    );
    await expect(loadContracts(badArgKinds, makeUniverse(badArgKinds))).rejects.toThrow(/expected 4 byte/);

    // Contract with a function and constructor parameter named `toString`:
    // empty parameters/arguments/excludeFunctions must NOT hit Object.prototype
    const protoSource =
      'pragma cashscript ^0.14.0;\ncontract Proto(bytes4 toString) { function toString() { require(toString.length == 4); } }\n';
    fs.writeFileSync(path.join(dir, 'Proto.json'), JSON.stringify(compileString(protoSource)));
    const protoKinds = parseKinds(
      { schemaVersion: 1, categories: {}, contracts: { Proto: { artifact: './Proto.json' } } },
      path.join(dir, 'kinds.json'),
    );
    const loaded = await loadContracts(protoKinds, makeUniverse(protoKinds));
    expect(loaded[0].abiIndices).toEqual([0]);

    const protoArgKinds = parseKinds(
      {
        schemaVersion: 1,
        categories: {},
        contracts: { Proto: { artifact: './Proto.json', arguments: { toString: '0x01020304' } } },
      },
      path.join(dir, 'kinds.json'),
    );
    const loadedWithArg = await loadContracts(protoArgKinds, makeUniverse(protoArgKinds));
    expect(loadedWithArg[0].seeds).toHaveLength(1);

    // JSON "__proto__" keys in parameters/arguments must stay own properties and fail unknown-parameter validation
    const protoKeyRaw = JSON.parse(
      '{"schemaVersion":1,"categories":{},"contracts":{"Proto":{"artifact":"./Proto.json","parameters":{"__proto__":"other"}}}}',
    );
    const protoKeyKinds = parseKinds(protoKeyRaw, path.join(dir, 'kinds.json'));
    await expect(loadContracts(protoKeyKinds, makeUniverse(protoKeyKinds))).rejects.toThrow(
      /has no constructor parameter __proto__/,
    );
  });
});

describe('verify(), decider --emit-smt, and result exitCode', () => {
  it('validates concurrency and returns EXIT.unknown (3) for --emit-smt even with zero properties', async () => {
    const dir = makeTempDir('verify-emit-');
    const cashPath = path.join(dir, 'Empty.cash');
    fs.writeFileSync(cashPath, 'pragma cashscript ^0.14.0;\ncontract Empty() { function spend() { require(true); } }\n');
    const kindsPath = path.join(dir, 'kinds.json');
    fs.writeFileSync(
      kindsPath,
      JSON.stringify({ schemaVersion: 1, categories: {}, contracts: { Empty: { source: './Empty.cash' } } }),
    );

    await expect(verify(kindsPath, { concurrency: 0 })).rejects.toThrow(VerifyOptionError);
    await expect(verify(kindsPath, { concurrency: Number.NaN })).rejects.toThrow(VerifyOptionError);

    const smtDir = path.join(dir, 'smt');
    const result = await verify(kindsPath, { inputs: 2, outputs: 2, emitSmt: smtDir });
    expect(result.properties).toHaveLength(0);
    expect(result.emittedOnly).toBe(true);
    expect(exitCode(result)).toBe(EXIT.unknown);
    expect(renderText(result)).toContain('nothing decided');
    expect(fs.readdirSync(smtDir).some((file) => file.endsWith('.smt2'))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'decides a full verify() run end-to-end with a stub solver binary and omits ephemeral temp file paths',
    async () => {
      const dir = makeTempDir('verify-stub-e2e-');
      fs.writeFileSync(
        path.join(dir, 'Vault.cash'),
        'pragma cashscript ^0.14.0;\ncontract Vault() {\n  function keep() {\n    require(tx.inputs.length == 1);\n    require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);\n    require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);\n  }\n}\n',
      );
      const kindsPath = path.join(dir, 'kinds.json');
      fs.writeFileSync(
        kindsPath,
        JSON.stringify({
          schemaVersion: 1,
          categories: { sys: {} },
          contracts: { Vault: { source: './Vault.cash', holds: { category: 'sys', capability: 'mutable' } } },
        }),
      );
      // Stub solver script: answers sat for base/liveness/control and unsat for discharge
      const stubBin = path.join(dir, 'stub-z3.sh');
      fs.writeFileSync(
        stubBin,
        ['#!/bin/sh', 'if echo "$*" | grep -q discharge; then echo "unsat"; else echo "sat"; echo "()"; fi', ''].join('\n'),
        { mode: 0o755 },
      );
      const result = await verify(kindsPath, { inputs: 2, outputs: 2, z3: stubBin, concurrency: 1 });
      expect(exitCode(result)).toBe(EXIT.proved);
      expect(result.properties[0].status).toBe('PROVED');
      // Ephemeral temp files were cleaned up and omitted from query log
      expect(result.queries.every((q) => q.file === undefined)).toBe(true);
      expect(renderText(result)).toContain('PROVED  placement:sys');
    },
  );
});
