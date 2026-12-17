import { CashScriptError, MissingContractError, ParseError, VersionError } from 'cashc';
import { Command, CommanderError, InvalidArgumentError } from 'commander';
import fs from 'fs';
import { FunctionNotFoundError, InvalidOptionError, MAX_ANALYSIS_BUDGET, summarizeFile } from './summary/index.js';
import { renderSummaryText } from './summary/render-text.js';
import { runVerify, type VerifyCliOptions } from './verify-command.js';

export interface CliOutput {
  out: (text: string) => void;
  err: (text: string) => void;
}

const processOutput: CliOutput = {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
};

interface SummaryCliOptions {
  function?: string;
  json?: boolean;
  skipEnforceFunctionParameterTypes?: boolean;
  skipEnforceLocktimeGuard?: boolean;
  budget?: number;
  maxCallDepth?: number;
  maxUnroll?: number;
  timeLimit?: number;
}

/**
 * Run the cashcheck command line on `argv` (without the node and script entries). Returns the exit code: 0 when
 * the analysis ran (whatever it observed), 1 for usage errors, unreadable input, contracts that do not compile and
 * internal errors (reported with an `Internal error:` prefix). `verify` runs a solver and is asynchronous: use
 * {@link runCliAsync} for it (its exit codes are documented there).
 */
export function runCli(argv: string[], output: CliOutput = processOutput): number {
  const { code } = parseCli(argv, output, false);
  return code;
}

/**
 * Like {@link runCli}, and also runs `verify`. Its exit codes: 0 every property PROVED within the bound, 2 a
 * COUNTEREXAMPLE, 3 some property UNKNOWN (always with --emit-smt, which decides nothing), 1 usage errors, an invalid
 * kinds file, a contract that does not compile, and a missing @cashscript/verification or z3.
 */
export async function runCliAsync(argv: string[], output: CliOutput = processOutput): Promise<number> {
  const { code, pending } = parseCli(argv, output, true);
  return pending ? pending : code;
}

function parseCli(argv: string[], output: CliOutput, asyncAllowed: boolean): { code: number; pending?: Promise<number> } {
  const program = new Command()
    .name('cashcheck')
    .description('Analyses of CashScript contracts over the compiler front end')
    .exitOverride()
    .configureOutput({ writeOut: output.out, writeErr: output.err })
    .helpOption('-?, --help', 'Display help');

  let exitCode = 0;
  let pending: Promise<number> | undefined;
  program
    .command('summary')
    .description('Summarise what each function of a contract checks, per input and output')
    .argument('<file>', 'the .cash file')
    .option('-f, --function <name>', 'only this function')
    .option('--json', 'output JSON instead of text')
    .option(
      '-S, --skip-enforce-function-parameter-types',
      'as the cashc option: function argument types are not checked by the script',
    )
    .option('-L, --skip-enforce-locktime-guard', 'as the cashc option: no locktime guard is injected')
    .option('--budget <units>', 'analysis work budget per function: an integer from 1 to 1000000 (default 20000)', budget)
    .option('--max-call-depth <calls>', 'how deep helper calls are followed: 0 to 100 (default 10)', integer)
    .option(
      '--max-unroll <iterations>',
      'how many iterations a loop with a constant bound is unrolled: 0 to 1024 (default 64)',
      integer,
    )
    .option('--time-limit <ms>', 'wall-clock guard per function in milliseconds (default 60000)', integer)
    .action((file: string, opts: SummaryCliOptions) => {
      try {
        output.out(runSummary(file, opts));
      } catch (error) {
        output.err(`${errorMessage(error)}\n`);
        exitCode = 1;
      }
    });

  program
    .command('verify')
    .description(
      'Prove (within a bound) or refute token-leak properties of a contract system with z3 ' +
        '(needs the optional package @cashscript/verification and a native z3)',
    )
    .argument('<kinds>', 'the kinds file of the system')
    .option('--inputs <n>', 'the bound: at most this many inputs, 1 to 12 (default 10)', integer)
    .option('--outputs <m>', 'the bound: at most this many outputs, 1 to 64 (default 13)', integer)
    .option('--z3 <path>', 'the z3 executable (default: Z3_BIN, else z3 on the PATH)')
    .option('--timeout <s>', 'limit per solver query in seconds (default 300)', integer)
    .option('--json', 'output JSON instead of text')
    .option('--emit-smt <dir>', 'write the SMT-LIB queries to <dir> without running a solver')
    .option('--allow-js-artifacts', 'allow importing JS artifact modules (executes module code)')
    .action((kinds: string, opts: VerifyCliOptions) => {
      if (!asyncAllowed) {
        output.err('verify runs a solver and is asynchronous: call runCliAsync\n');
        exitCode = 1;
        return;
      }
      pending = runVerify(kinds, opts).then((result) => {
        if (result.out) output.out(result.out);
        if (result.err) output.err(result.err);
        return result.code;
      });
    });

  try {
    program.parse(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) return { code: error.exitCode === 0 ? 0 : 1 };
    throw error;
  }
  return { code: exitCode, ...(pending ? { pending } : {}) };
}

function runSummary(file: string, opts: SummaryCliOptions): string {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new UsageError(`No such file: ${file}`);
  const summary = summarizeFile(file, {
    function: opts.function,
    enforceFunctionParameterTypes: !opts.skipEnforceFunctionParameterTypes,
    enforceLocktimeGuard: !opts.skipEnforceLocktimeGuard,
    analysisBudget: opts.budget,
    maxCallDepth: opts.maxCallDepth,
    maxUnroll: opts.maxUnroll,
    timeLimitMs: opts.timeLimit,
  });
  return opts.json ? `${JSON.stringify(summary, null, 2)}\n` : renderSummaryText(summary);
}

class UsageError extends Error {}

// A whole number; its range is checked by the analysis (InvalidOptionError, exit code 1)
function integer(value: string): number {
  if (!/^\d+$/.test(value)) throw new InvalidArgumentError('a whole number');
  return Number(value);
}

function budget(value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(n) || n < 1 || n > MAX_ANALYSIS_BUDGET) {
    throw new InvalidArgumentError('an integer from 1 to 1000000');
  }
  return n;
}

const USER_ERRORS = [
  UsageError,
  InvalidOptionError,
  FunctionNotFoundError,
  CashScriptError,
  ParseError,
  MissingContractError,
  VersionError,
];

// Errors about the input are shown as they are; anything else is a bug in cashcheck
function errorMessage(error: unknown): string {
  if (USER_ERRORS.some((type) => error instanceof type)) return (error as Error).message;
  return `Internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
}
