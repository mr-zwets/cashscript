// The result of a verification run, its JSON form (schemaVersion 1) and its text rendering.

import type { CutSite } from '../engine/script/wholeSystem.js';
import type { LedgerEntry, Unsupported } from '../spec/spec.js';

export const RESULT_SCHEMA_VERSION = 1;

export type Status = 'PROVED' | 'COUNTEREXAMPLE' | 'UNKNOWN';

export interface Bound {
  inputs: number;
  outputs: number;
}

/** A token as the model sees it. */
export interface ModelToken {
  category: string;
  capability: 'none' | 'mutable' | 'minting' | 'fungible-only';
  commitment?: { length: number; firstByte: number; reading: string };
  fungible: string;
}

export interface CounterexampleInput {
  index: number;
  satoshis: string;
  /** The contract whose locking script it is, or `other` (any other script). */
  lockedBy: string;
  /** The functions the model runs at this input. */
  runs: string[];
  /** Per running function, the byte length of each argument in the model. */
  argumentLengths: Record<string, Record<string, number>>;
  token?: ModelToken;
  outpoint: { tx: number; index: number };
}

export interface CounterexampleOutput {
  index: number;
  satoshis: string;
  /** The contract whose locking script it is, `burn`, or `attacker` (any other script). */
  lockedBy: string;
  token?: ModelToken;
  /** The clause this output violates, if any. */
  violates?: string;
}

/** A satisfying assignment of a witness query, read back as a transaction. */
export interface Counterexample {
  evidence: 'model';
  inputs: CounterexampleInput[];
  outputs: CounterexampleOutput[];
  /** What goes wrong, in words. */
  violation: string;
  note: string;
}

export interface PropertyResult {
  id: string;
  kind: string;
  statement: string;
  sources: string[];
  status: Status;
  /** For PROVED: the bound and the hypotheses the proof rests on. */
  bounded: boolean;
  bound: Bound;
  assumptions: string[];
  invariantsAssumed: string[];
  reason?: string;
  counterexample?: Counterexample;
  notes: string[];
  ms?: number;
}

export interface FunctionResult {
  name: string;
  status: 'alive' | 'vacuous' | 'dead' | 'unknown' | 'excluded';
  detail?: string;
}

export interface VerificationResult {
  schemaVersion: number;
  kindsFile: string;
  bound: Bound;
  /** True when queries were only emitted (`--emit-smt`) and nothing was decided. */
  emittedOnly?: boolean;
  /** What was established, in one line. */
  summary: string;
  properties: PropertyResult[];
  /** The inductive invariants every PROVED result may assume. */
  inductiveInvariants: string[];
  assumptions: { id: string; statement: string; sources: string[] }[];
  /** Declarations that are not used (unsupported assumptions). */
  notUsed: Unsupported[];
  ledger: LedgerEntry[];
  functions: FunctionResult[];
  /** Sites the bound cut (capacity, loop-budget, or path-budget), as structured records. */
  cutSites: CutSite[];
  /** Sites the bound cut, and functions left unconstrained. */
  notExamined: string[];
  unmodelled: string[];
  warnings: string[];
  queries: { label: string; verdict: string; ms: number; file?: string; smtBytes?: number; matchMode?: string }[];
  ms: number;
}

/** Exit codes of `cashcheck verify`. */
export const EXIT = { proved: 0, error: 1, counterexample: 2, unknown: 3 } as const;

export function exitCode(result: VerificationResult): number {
  if (result.emittedOnly) return EXIT.unknown;
  if (result.properties.some((property) => property.status === 'COUNTEREXAMPLE')) return EXIT.counterexample;
  if (result.properties.some((property) => property.status === 'UNKNOWN')) return EXIT.unknown;
  return EXIT.proved;
}

export function boundText(bound: Bound): string {
  return `${bound.inputs} inputs x ${bound.outputs} outputs`;
}

export function renderText(result: VerificationResult): string {
  const lines: string[] = [];
  lines.push(`verify ${result.kindsFile}`);
  lines.push(`bound: transactions of at most ${boundText(result.bound)} (bounded: larger transactions are not examined)`);
  lines.push('');
  lines.push(result.summary);
  lines.push('');
  for (const property of result.properties) lines.push(...renderProperty(property));
  lines.push('assumptions (trusted, not checked):');
  for (const assumption of result.assumptions) lines.push(`  - ${assumption.id}: ${assumption.statement}`);
  if (result.notUsed.length > 0) {
    lines.push('declarations not used:');
    for (const entry of result.notUsed) lines.push(`  - ${entry.declaration}: ${entry.reason}`);
  }
  if (result.inductiveInvariants.length > 0) {
    lines.push(`inductive invariants (assumed of inputs, proved of outputs): ${result.inductiveInvariants.join(', ')}`);
  }
  const notAlive = result.functions.filter((fn) => fn.status !== 'alive');
  if (notAlive.length > 0) {
    lines.push('functions:');
    for (const fn of notAlive) lines.push(`  - ${fn.name}: ${fn.status}${fn.detail ? ` (${fn.detail})` : ''}`);
  }
  for (const item of result.unmodelled) lines.push(`unmodelled: ${item}`);
  for (const item of result.notExamined) lines.push(`not examined: ${item}`);
  for (const warning of result.warnings) lines.push(`warning: ${warning}`);
  lines.push(`${result.queries.length} solver queries, ${(result.ms / 1000).toFixed(1)}s`);
  return `${lines.join('\n')}\n`;
}

function renderProperty(property: PropertyResult): string[] {
  const lines = [`${property.status}  ${property.id}`, `  ${property.statement}`];
  if (property.status === 'PROVED') {
    lines.push(`  bounded: within ${boundText(property.bound)}`);
    lines.push(`  assuming: ${[...property.assumptions, ...property.invariantsAssumed].join(', ') || 'nothing'}`);
  }
  if (property.reason !== undefined) lines.push(`  reason: ${property.reason}`);
  if (property.counterexample) lines.push(...renderCounterexample(property.counterexample));
  for (const note of property.notes) lines.push(`  note: ${note}`);
  lines.push('');
  return lines;
}

export function renderCounterexample(counterexample: Counterexample): string[] {
  const lines = [`  counterexample (evidence: ${counterexample.evidence}): ${counterexample.violation}`];
  lines.push('    inputs:');
  for (const input of counterexample.inputs) {
    const runs = input.runs.length > 0 ? `runs ${input.runs.join(', ')}` : 'runs no declared function';
    lines.push(
      `      in${input.index}: ${input.lockedBy}, ${renderToken(input.token)}, outpoint ${input.outpoint.tx}:${input.outpoint.index}, ${runs}`,
    );
  }
  lines.push('    outputs:');
  for (const output of counterexample.outputs) {
    const violation = output.violates ? `  <- violates ${output.violates}` : '';
    lines.push(`      out${output.index}: ${output.lockedBy}, ${renderToken(output.token)}${violation}`);
  }
  lines.push(`    ${counterexample.note}`);
  return lines;
}

function renderToken(token: ModelToken | undefined): string {
  if (token === undefined) return 'no token';
  const fungible = token.fungible === '0' ? '' : ` +${token.fungible} fungible`;
  if (token.capability === 'fungible-only') return `${token.category} fungible ${token.fungible}`;
  const commitment = token.commitment;
  const shape =
    commitment === undefined || commitment.length === 0
      ? 'empty commitment'
      : `commitment of ${commitment.length} bytes, first 0x${commitment.firstByte.toString(16).padStart(2, '0')}`;
  return `${token.category} ${token.capability === 'none' ? 'immutable' : token.capability} NFT (${shape})${fungible}`;
}
