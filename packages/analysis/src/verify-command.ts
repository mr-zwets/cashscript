import { CashScriptError, MissingContractError, ParseError, VersionError } from 'cashc';

// `cashcheck verify`: the bounded token-leak verification of a contract system, delegated to the optional package
// @cashscript/verification, which is imported only when the command runs. This package depends on no solver: the
// verification package runs an external z3.

/** What the command uses of @cashscript/verification. */
interface VerificationModule {
  verify(kindsFile: string, options: Record<string, unknown>): Promise<unknown>;
  renderText(result: unknown): string;
  exitCode(result: unknown): number;
  probeZ3(options: { bin?: string }): Promise<string | null>;
}

export interface VerifyCliOptions {
  inputs?: number;
  outputs?: number;
  z3?: string;
  timeout?: number;
  json?: boolean;
  emitSmt?: string;
  allowJsArtifacts?: boolean;
}

/** The outcome of `cashcheck verify`: the text to print and the exit code. */
export interface VerifyCliResult {
  out: string;
  err: string;
  code: number;
}

export const VERIFICATION_PACKAGE = '@cashscript/verification';

/**
 * Exit codes: 0 every property PROVED within the bound; 2 a COUNTEREXAMPLE was found; 3 no counterexample but some
 * property is UNKNOWN (and always 3 with --emit-smt, which decides nothing); 1 usage errors, an invalid kinds file,
 * a contract that does not compile, and a missing package or z3.
 */
export async function runVerify(
  kindsFile: string,
  options: VerifyCliOptions,
  load: () => Promise<unknown> = () => import(VERIFICATION_PACKAGE),
): Promise<VerifyCliResult> {
  const module = await loadModule(load);
  if (typeof module === 'string') return { out: '', err: module, code: 1 };
  if (options.emitSmt === undefined && (await module.probeZ3({ bin: options.z3 })) === null) {
    return {
      out: '',
      err:
        'cashcheck verify needs a native z3 (version 4.12 or later): set Z3_BIN or pass --z3 <path> ' +
        `(looked for ${options.z3 ?? process.env.Z3_BIN ?? 'z3 on the PATH'})\n`,
      code: 1,
    };
  }
  try {
    const result = await module.verify(kindsFile, {
      ...(options.inputs === undefined ? {} : { inputs: options.inputs }),
      ...(options.outputs === undefined ? {} : { outputs: options.outputs }),
      ...(options.z3 === undefined ? {} : { z3: options.z3 }),
      ...(options.timeout === undefined ? {} : { timeoutSeconds: options.timeout }),
      ...(options.emitSmt === undefined ? {} : { emitSmt: options.emitSmt }),
      ...(options.allowJsArtifacts === true ? { allowJsArtifacts: true } : {}),
    });
    const out = options.json ? `${JSON.stringify(result, null, 2)}\n` : module.renderText(result);
    return { out, err: '', code: module.exitCode(result) };
  } catch (error) {
    return { out: '', err: `${errorText(error)}\n`, code: 1 };
  }
}

async function loadModule(load: () => Promise<unknown>): Promise<VerificationModule | string> {
  try {
    return (await load()) as VerificationModule;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      return `cashcheck verify needs the optional package ${VERIFICATION_PACKAGE}, which is not installed\n`;
    }
    return `cashcheck verify could not load ${VERIFICATION_PACKAGE}: ${errorText(error)}\n`;
  }
}

// Errors about the input (an invalid kinds file or option, a contract that does not compile) are shown as they are
function errorText(error: unknown): string {
  const compiler = [CashScriptError, ParseError, MissingContractError, VersionError].some((type) => error instanceof type);
  const name = (error as Error)?.constructor?.name ?? '';
  if (compiler || name === 'KindsError' || name === 'VerifyOptionError') return (error as Error).message;
  return `Internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
}
