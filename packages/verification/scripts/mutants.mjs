// Mutation run over the verifier's soundness-critical code: applies each mutant of mutants.json (a single bug planted
// in the generator, the encoding, the composition or the engine) to a temporary copy of the package and runs its test
// suite there; a mutant the suite does not fail survived. With Z3_BIN set, the solver smoke suite runs too (the corpus
// suite does not). Not part of the default test run:
//
//   pnpm --filter @cashscript/verification run mutants           all mutants
//   pnpm --filter @cashscript/verification run mutants G01 C04   only these
//
// The copy is made next to the package (packages/.verification-mutants) and removed afterwards.
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.resolve(packageDir, '../.verification-mutants');
const mutants = JSON.parse(fs.readFileSync(path.join(packageDir, 'scripts/mutants.json'), 'utf8'));
const only = process.argv.slice(2);
const TIME_LIMIT_MS = 20 * 60 * 1000;

prepareCopy();
const results = [];
const started = Date.now();
try {
  for (const mutant of mutants.filter((m) => !only.length || only.includes(m.id))) results.push(await run(mutant));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
report(results);

function prepareCopy() {
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  for (const entry of ['src', 'test', 'package.json', 'vitest.config.ts']) {
    fs.cpSync(path.join(packageDir, entry), path.join(work, entry), { recursive: true });
  }
  fs.symlinkSync(path.join(packageDir, 'node_modules'), path.join(work, 'node_modules'), 'junction');
}

async function run(mutant) {
  restoreSources();
  for (const edit of mutant.edits) {
    const file = path.join(work, 'src', edit.file);
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (!text.includes(edit.find)) {
      console.log(`PATTERN  ${mutant.id.padEnd(4)} ${mutant.name}: not found in ${edit.file}`);
      return { mutant, status: 'pattern not found', detail: edit.file };
    }
    fs.writeFileSync(file, text.replace(edit.find, edit.replace));
  }
  const vitest = path.join(work, 'node_modules/vitest/vitest.mjs');
  const env = { ...process.env, CI: '1', NO_COLOR: '1', VERIFY_CORPUS: '' };
  const t0 = Date.now();
  const result = await runSuite(vitest, env);
  const failing = [...new Set([...result.output.matchAll(/FAIL\s+test\/([\w./-]+)\.test\.ts/g)].map((m) => m[1]))];
  if (result.timedOut) failing.push('timed out');
  const status = result.code === 0 && !result.timedOut ? 'survived' : 'killed';
  const seconds = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(`${status === 'killed' ? 'killed  ' : 'SURVIVED'} ${mutant.id.padEnd(4)} ${mutant.name} (${seconds}s)${failing.length ? `  [${failing.join(', ')}]` : ''}`);
  return { mutant, status, detail: failing.join(', ') };
}

function runSuite(vitest, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [vitest, 'run'], { cwd: work, env });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
      else child.kill('SIGKILL');
    }, TIME_LIMIT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

function restoreSources() {
  fs.rmSync(path.join(work, 'src'), { recursive: true, force: true });
  fs.cpSync(path.join(packageDir, 'src'), path.join(work, 'src'), { recursive: true });
}

function report(outcomes) {
  const killed = outcomes.filter((r) => r.status === 'killed').length;
  const survived = outcomes.filter((r) => r.status === 'survived');
  const missing = outcomes.filter((r) => r.status === 'pattern not found');
  console.log(`\n${killed}/${outcomes.length} killed in ${((Date.now() - started) / 1000).toFixed(0)}s${process.env.Z3_BIN ? ' (with the solver smoke suite)' : ' (without z3: solver suite skipped)'}`);
  for (const r of survived) console.log(`  survived: ${r.mutant.id} ${r.mutant.name}`);
  for (const r of missing) console.log(`  pattern not found: ${r.mutant.id} ${r.detail}`);
  process.exitCode = survived.length + missing.length > 0 ? 1 : 0;
}
