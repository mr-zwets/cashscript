// The corpus as a differential suite: each variant is a small contract system with recorded transactions, the VM's
// verdict on each, and the judge's verdict on every accepted one (which kind each output breaks). The verifier's
// results are held against that ground truth.

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Bound, VerificationResult } from '../../src/verify/result.js';

export const CORPUS = fileURLToPath(new URL('../corpus/', import.meta.url));

function detectNativeZ3(): string | undefined {
  if (process.env.Z3_BIN !== undefined) {
    return process.env.Z3_BIN.length > 0 ? process.env.Z3_BIN : undefined;
  }
  try {
    const out = execFileSync('z3', ['-version'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /Z3 version\s+(\d+)\.(\d+)/i.exec(out);
    if (!match) return undefined;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major < 4 || (major === 4 && minor < 12)) return undefined;
    return 'z3';
  } catch {
    return undefined;
  }
}

export const Z3_BIN = detectNativeZ3();

export interface Variant {
  folder: string;
  system: string;
  variant: string;
}

export function variants(): Variant[] {
  return (JSON.parse(fs.readFileSync(path.join(CORPUS, 'index.json'), 'utf8')) as { variants: Variant[] }).variants;
}

export function kindsFile(folder: string): string {
  return path.join(CORPUS, folder, 'kinds.json');
}

interface RecordedSide {
  lockingBytecode: string;
}

interface RecordedTransaction {
  name: string;
  accepted: boolean;
  invalidInputs?: string[];
  inputs: RecordedSide[];
  outputs: RecordedSide[];
  judge?: { leak: boolean; broken: string[] };
}

/** Per property id, the recorded accepted transactions (valid inputs) that violate it, and whether each fits the bound. */
export function groundTruth(
  folder: string,
  result: Pick<VerificationResult, 'properties'>,
): Map<string, { name: string; within: (bound: Bound) => boolean }[]> {
  const recorded = JSON.parse(fs.readFileSync(path.join(CORPUS, folder, 'transactions.json'), 'utf8')) as {
    transactions: RecordedTransaction[];
  };
  const truth = new Map<string, { name: string; within: (bound: Bound) => boolean }[]>();
  for (const transaction of recorded.transactions) {
    if (!transaction.accepted || !transaction.judge?.leak || transaction.invalidInputs) continue;
    const within = (bound: Bound): boolean =>
      transaction.inputs.length <= bound.inputs && transaction.outputs.length <= bound.outputs;
    for (const message of transaction.judge.broken) {
      const id = propertyOf(message, result);
      truth.set(id, [...(truth.get(id) ?? []), { name: transaction.name, within }]);
    }
  }
  return truth;
}

// The judge's message names the category and the rule; the property ids are the generator's
function propertyOf(message: string, result: Pick<VerificationResult, 'properties'>): string {
  const body = message.replace(/^output \d+: /, '');
  const singleUse = /^single-use token (\S+) survives/.exec(body);
  if (singleUse) {
    const names = singleUse[1].split('/');
    const ids = result.properties
      .map((property) => property.id)
      .filter((id) => names.some((name) => id === `consumed:${name}` || id.startsWith(`consumed:${name}:`)));
    return ids[0] ?? `consumed:${names[0]}`;
  }
  const closure = /^(\S+) \S+ NFT .* matches no declared kind of the closed category/.exec(body);
  if (closure) return `closure:${closure[1]}`;
  const placement = /^(\S+) \S+ NFT .* is not on a declared holder/.exec(body);
  if (placement) return `placement:${placement[1]}`;
  return `unrecognised:${body}`;
}

export interface Classified {
  folder: string;
  result?: VerificationResult;
  error?: string;
  leaky: boolean;
  /** Properties PROVED that a recorded VM-accepted transaction within the bound violates. Must be empty. */
  contradictions: string[];
  verdict: 'found' | 'missed' | 'unknown' | 'proved' | 'counterexample' | 'error';
}

export function classify(folder: string, result: VerificationResult | { error: string }): Classified {
  if ('error' in result) return { folder, error: result.error, leaky: false, contradictions: [], verdict: 'error' };
  const truth = groundTruth(folder, result);
  const status = new Map(result.properties.map((property) => [property.id, property.status]));
  const contradictions = [...truth]
    .filter(
      ([id, transactions]) =>
        status.get(id) === 'PROVED' && transactions.some((transaction) => transaction.within(result.bound)),
    )
    .map(([id, transactions]) => `${id} (recorded: ${transactions.map((transaction) => transaction.name).join('; ')})`);
  const leaky = truth.size > 0;
  if (leaky) {
    const ids = [...truth.keys()];
    const verdict = ids.some((id) => status.get(id) === 'COUNTEREXAMPLE')
      ? 'found'
      : ids.some((id) => status.get(id) !== 'PROVED')
        ? 'unknown'
        : 'missed';
    return { folder, result, leaky, contradictions, verdict };
  }
  const reported = result.properties.filter((property) => property.kind !== 'unsupported');
  const verdict = reported.some((property) => property.status === 'COUNTEREXAMPLE')
    ? 'counterexample'
    : reported.some((property) => property.status === 'UNKNOWN')
      ? 'unknown'
      : 'proved';
  return { folder, result, leaky, contradictions, verdict };
}

/** Verify one variant in a child process. */
export function runVariant(
  folder: string,
  bound: Bound,
  options: { timeoutSeconds?: number; concurrency?: number } = {},
): Promise<VerificationResult | { error: string }> {
  const require = createRequire(import.meta.url);
  const tsx = require.resolve('tsx/cli');
  const runner = fileURLToPath(new URL('./run-variant.ts', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-corpus-'));
  const out = path.join(dir, `${folder}.json`);
  const args = [
    tsx,
    runner,
    kindsFile(folder),
    out,
    String(bound.inputs),
    String(bound.outputs),
    String(options.timeoutSeconds ?? 300),
    String(options.concurrency ?? 2),
  ];
  return new Promise((resolve) => {
    execFile(process.execPath, args, { maxBuffer: 1 << 26, windowsHide: true }, (error) => {
      try {
        if (!fs.existsSync(out)) {
          resolve({ error: `the runner wrote no result: ${error?.message ?? 'no error'}` });
          return;
        }
        resolve(JSON.parse(fs.readFileSync(out, 'utf8')));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
