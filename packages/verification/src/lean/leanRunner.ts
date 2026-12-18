// Shared Lean 4 binary resolution, `.olean` compilation, and strict `#print axioms` audit utilities.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Strict allowlist of standard Lean 4 core axioms (excludes `sorryAx`, `Lean.trustCompiler`, and custom axioms). */
export const ALLOWED_LEAN_AXIOMS: ReadonlySet<string> = new Set(['propext', 'Classical.choice', 'Quot.sound']);

export interface TheoremAxiomAudit {
  theorem: string;
  axioms: string[];
}

export interface LeanAxiomAuditSummary {
  axiomAudits: TheoremAxiomAudit[];
  sorryFree: boolean;
  standardAxiomsOnly: boolean;
  missingTheorems: string[];
  disallowedAxioms: Array<{ theorem: string; axiom: string }>;
}

export interface CompileLeanModulesOptions {
  leanBin: string;
  srcDir: string;
  outDir: string;
  /** Copy `.lean` source files into `outDir` before compiling (default: `false`). */
  copySources?: boolean;
}

/**
 * Resolve the Lean 4 executable without any hardcoded user paths:
 * `explicit` -> `process.env.LEAN_BIN` -> `~/.elan/bin/lean` (if present) -> `'lean'` on `PATH`.
 */
export function resolveLeanBin(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) return explicit;
  const envBin = process.env.LEAN_BIN;
  if (envBin && envBin.trim().length > 0) return envBin;
  const elanLean = path.join(os.homedir(), '.elan', 'bin', 'lean');
  if (fs.existsSync(elanLean)) return elanLean;
  return 'lean';
}

/** Check whether the resolved Lean 4 executable is available on this machine. */
export function isLeanAvailable(explicit?: string): boolean {
  const bin = resolveLeanBin(explicit);
  if (path.isAbsolute(bin) || bin.includes(path.sep)) {
    return fs.existsSync(bin);
  }
  try {
    execFileSync(bin, ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/** Locate the directory containing the bundled `.lean` sources (works from both `src/` and `dist/`). */
export function resolveLeanSourceDir(markerFile = 'CashTokensModel.lean'): string {
  if (fs.existsSync(path.join(THIS_DIR, markerFile))) return THIS_DIR;
  const srcFallback = path.resolve(THIS_DIR, '../../src/lean');
  if (fs.existsSync(path.join(srcFallback, markerFile))) return srcFallback;
  throw new Error(`Could not locate ${markerFile} in ${THIS_DIR} or ${srcFallback}`);
}

/** Compile an ordered list of Lean 4 modules into `.olean` files inside `options.outDir`. */
export function compileLeanModules(modules: readonly string[], options: CompileLeanModulesOptions): void {
  const { leanBin, srcDir, outDir, copySources = false } = options;
  fs.mkdirSync(outDir, { recursive: true });
  const leanEnv = { ...process.env, LEAN_PATH: outDir };
  const cwd = copySources ? outDir : srcDir;

  for (const mod of modules) {
    const srcPath = path.join(srcDir, `${mod}.lean`);
    const targetPath = copySources ? path.join(outDir, `${mod}.lean`) : srcPath;
    if (copySources) {
      fs.copyFileSync(srcPath, targetPath);
    }
    execFileSync(leanBin, ['-o', path.join(outDir, `${mod}.olean`), targetPath], {
      cwd,
      env: leanEnv,
      stdio: 'pipe',
    });
  }
}

/** Parse Lean 4 `#print axioms` output into structured per-theorem axiom lists. */
export function parseAxiomAudits(output: string): TheoremAxiomAudit[] {
  const audits: TheoremAxiomAudit[] = [];
  const regex = /'([^']+)' (?:depends on axioms: \[([^\]]*)\]|does not depend on any axioms)/g;
  let match = regex.exec(output);
  while (match !== null) {
    const theorem = match[1];
    const axioms = (match[2] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    audits.push({ theorem, axioms });
    match = regex.exec(output);
  }
  return audits;
}

/**
 * Strictly audit Lean 4 `#print axioms` output against `ALLOWED_LEAN_AXIOMS` and `expectedTheorems`.
 * Rejects `sorryAx`, `Lean.trustCompiler`, any custom axioms, or missing theorems.
 */
export function auditLeanAxioms(output: string, expectedTheorems: readonly string[]): LeanAxiomAuditSummary {
  const axiomAudits = parseAxiomAudits(output);
  const sorryFree = !output.includes('sorryAx') && !axiomAudits.some((a) => a.axioms.includes('sorryAx'));
  const disallowedAxioms: Array<{ theorem: string; axiom: string }> = [];
  for (const audit of axiomAudits) {
    for (const axiom of audit.axioms) {
      if (!ALLOWED_LEAN_AXIOMS.has(axiom)) {
        disallowedAxioms.push({ theorem: audit.theorem, axiom });
      }
    }
  }
  const missingTheorems = expectedTheorems.filter((thm) => !axiomAudits.some((a) => a.theorem === thm));
  const standardAxiomsOnly =
    axiomAudits.length >= expectedTheorems.length && disallowedAxioms.length === 0 && missingTheorems.length === 0;

  return {
    axiomAudits,
    sorryFree,
    standardAxiomsOnly,
    missingTheorems,
    disallowedAxioms,
  };
}
