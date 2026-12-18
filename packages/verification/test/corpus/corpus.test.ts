import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readKindsFile } from '../../src/kinds/kinds.js';
import type { Bound } from '../../src/verify/result.js';
import { limitConcurrency } from '../../src/verify/compose.js';
import { CORPUS, Z3_BIN, classify, kindsFile, runVariant, variants, type Classified } from '../support/corpus.js';
import { replay, type ReplayOutcome } from './replay.js';

// The corpus as a differential suite judged by the VM (opt in: VERIFY_CORPUS=1 and Z3_BIN). Every variant is verified
// at the default bound, each in its own process, and held against its recorded transactions:
//  - required: no PROVED for a property that a recorded VM-accepted transaction within the bound violates;
//  - required: per variant and property, the status recorded in expected.json (UPDATE_EXPECTED=1 rewrites it);
//  - reported: counterexamples on variants without a recorded leak, each replayed on the mock VM: a replay that is
//    accepted and breaks the kinds is a real leak the recorded transactions miss; the rest are false alarms.
// VERIFY_CORPUS_FILTER restricts the variants (a substring), VERIFY_CORPUS_PARALLEL sets the processes (default 4).

const ENABLED = process.env.VERIFY_CORPUS === '1' && Z3_BIN !== undefined;
const BOUND: Bound = { inputs: Number(process.env.VERIFY_INPUTS ?? 10), outputs: Number(process.env.VERIFY_OUTPUTS ?? 13) };
const EXPECTED = path.join(CORPUS, 'expected.json');
const REPORT = process.env.VERIFY_CORPUS_REPORT ?? path.join(os.tmpdir(), 'verification-corpus-report.md');

if (!ENABLED) console.warn('corpus suite skipped: set VERIFY_CORPUS=1 and Z3_BIN to run it');

describe.skipIf(!ENABLED)('corpus (VM ground truth)', () => {
  const selected = variants().filter((variant) => variant.folder.includes(process.env.VERIFY_CORPUS_FILTER ?? ''));
  let classified: Classified[] = [];
  let replays = new Map<string, ReplayOutcome>();
  let seconds = 0;

  beforeAll(
    async () => {
      const started = Date.now();
      const parallel = Number(process.env.VERIFY_CORPUS_PARALLEL ?? 4);
      const results = await limitConcurrency(
        selected.map((variant) => async () => classify(variant.folder, await runVariant(variant.folder, BOUND))),
        parallel,
      );
      classified = results;
      replays = await replayAlarms(results);
      seconds = (Date.now() - started) / 1000;
      fs.writeFileSync(REPORT, report(classified, replays, seconds));
      console.info(`corpus report: ${REPORT}`);
    },
    6 * 60 * 60 * 1000,
  );

  it('never proves a property that a recorded VM-accepted transaction within the bound violates', () => {
    const contradictions = classified.flatMap((item) => item.contradictions.map((text) => `${item.folder}: ${text}`));
    expect(contradictions).toEqual([]);
  });

  it('every variant runs', () => {
    expect(classified.filter((item) => item.verdict === 'error').map((item) => `${item.folder}: ${item.error}`)).toEqual([]);
  });

  it('matches the recorded per-property statuses', () => {
    const actual = Object.fromEntries(
      classified.map((item) => [
        item.folder,
        Object.fromEntries((item.result?.properties ?? []).map((property) => [property.id, property.status])),
      ]),
    );
    if (process.env.UPDATE_EXPECTED === '1') {
      const previous = fs.existsSync(EXPECTED) ? JSON.parse(fs.readFileSync(EXPECTED, 'utf8')) : {};
      fs.writeFileSync(EXPECTED, `${JSON.stringify({ ...previous, ...actual }, null, 1)}\n`);
      return;
    }
    if (!fs.existsSync(EXPECTED)) {
      throw new Error(
        `Missing expected corpus baseline at ${EXPECTED}. Re-run with UPDATE_EXPECTED=1 to generate or update it.`,
      );
    }
    const expected = JSON.parse(fs.readFileSync(EXPECTED, 'utf8')) as Record<string, unknown>;
    for (const [folder, statuses] of Object.entries(actual))
      expect({ folder, statuses }).toEqual({ folder, statuses: expected[folder] });
  });
});

async function replayAlarms(results: Classified[]): Promise<Map<string, ReplayOutcome>> {
  const outcomes = new Map<string, ReplayOutcome>();
  for (const item of results) {
    if (item.leaky || item.verdict !== 'counterexample' || !item.result) continue;
    const kinds = readKindsFile(kindsFile(item.folder));
    for (const property of item.result.properties) {
      if (property.status !== 'COUNTEREXAMPLE' || !property.counterexample) continue;
      outcomes.set(`${item.folder} ${property.id}`, await replay(kinds, property.counterexample));
    }
  }
  return outcomes;
}

function report(results: Classified[], replays: Map<string, ReplayOutcome>, seconds: number): string {
  const count = (filter: (item: Classified) => boolean): number => results.filter(filter).length;
  const timeouts = results.filter((item) =>
    item.result?.properties.some((property) => /timeout/.test(property.reason ?? '')),
  );
  const lines = [
    `# Corpus at ${BOUND.inputs} inputs x ${BOUND.outputs} outputs (${seconds.toFixed(0)}s)`,
    '',
    `variants ${results.length}; could not run ${count((item) => item.verdict === 'error')}; with a recorded leak ${count((item) => item.leaky)}`,
    `leaks: found ${count((item) => item.leaky && item.verdict === 'found')}, unknown ${count((item) => item.leaky && item.verdict === 'unknown')}, missed ${count((item) => item.leaky && item.verdict === 'missed')}`,
    `leak-free: proved ${count((item) => !item.leaky && item.verdict === 'proved')}, counterexample ${count((item) => !item.leaky && item.verdict === 'counterexample')}, unknown ${count((item) => !item.leaky && item.verdict === 'unknown')}`,
    `contradictions (PROVED against a recorded leak within the bound): ${results.reduce((n, item) => n + item.contradictions.length, 0)}`,
    `variants with a timeout: ${timeouts.length}`,
    '',
    '| variant | verdict | properties | s |',
    '|---|---|---|---|',
    ...results.map((item) => {
      const properties = (item.result?.properties ?? [])
        .map(
          (property) =>
            `${property.id}=${property.status}${property.status === 'UNKNOWN' ? ` (${(property.reason ?? '').slice(0, 80)})` : ''}`,
        )
        .join('<br>');
      return `| ${item.folder} | ${item.verdict} | ${properties || item.error} | ${((item.result?.ms ?? 0) / 1000).toFixed(0)} |`;
    }),
    '',
    '## Counterexamples on variants without a recorded leak, replayed',
    '',
    ...[...replays].map(
      ([key, outcome]) =>
        `- ${key}: ${outcome.accepted ? `ACCEPTED by the VM; judge: ${outcome.violations.join('; ') || 'no violation'}` : `rejected (${outcome.error})`}`,
    ),
  ];
  return `${lines.join('\n')}\n`;
}
