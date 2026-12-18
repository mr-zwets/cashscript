#! /usr/bin/env node
import { binToHex } from '@bitauth/libauth';
import {
  Artifact,
  asmToScript,
  calculateBytesize,
  CompilerOptions,
  countOpcodes,
  formatArtifact,
  scriptToAsm,
  scriptToBytecode,
} from '@cashscript/utils';
import { program, Option } from 'commander';
import fs from 'fs';
import path from 'path';
import {
  compileFile,
  compileFileWithIR,
  compileMast,
  compileMastAsync,
  compilePureLibraryFile,
  superoptimizeArtifact,
  superoptimizeAsm,
  version,
} from './index.js';
import { MAX_INPUT_BYTESIZE } from './constants.js';

program
  .storeOptionsAsProperties(false)
  .name('cashc')
  .version(version, '-V, --version', 'Output the version number.')
  .argument('[source_file]', 'The source file to compile (or omit when using --superopt-asm).')
  .option('-o, --output <path>', 'Specify a file to output the generated artifact.')
  .option('-h, --hex', 'Compile the contract to hex format rather than a full artifact.')
  .option('-A, --asm', 'Compile the contract to ASM format rather than a full artifact.')
  .option('-c, --opcount', 'Display the number of opcodes in the compiled bytecode.')
  .option('-s, --size', 'Display the size in bytes of the compiled bytecode.')
  .option('-S, --skip-enforce-function-parameter-types', 'Do not enforce function parameter types.')
  .option('-L, --skip-enforce-locktime-guard', 'Do not inject a tx.time guard when tx.locktime is used.')
  .option(
    '--export-pure [mode]',
    'Export context-free pure global functions as executable bytecode in the artifact (used|all).',
  )
  .option('--pure-library', 'Compile a standalone contract-less .cash library file to a pure-function library artifact.')
  .option('-m, --mast', 'Compile multi-arm contract into a May 2026 CashVM MAST artifact.')
  .option('--ir', 'Compile using the CashIR v2 SSA backend.')
  .option('--superopt', 'Run the verified CashVM superoptimizer (cashc-opt).')
  .option('--superopt-outline', 'Enable verified OP_DEFINE/OP_INVOKE chunk outlining (size-first track).')
  .option('--superopt-asm <asm>', 'Superoptimize a raw CashAssembly string directly.')
  .option('--cashproof <path>', 'Path to a cashproof-ts checkout for live Z3 verification.')
  .addOption(
    new Option('-f, --format <format>', 'Specify the format of the output.').choices(['json', 'ts']).default('json'),
  )
  .helpOption('-?, --help', 'Display help')
  .parse();

const opts = program.opts();

void run();

async function run(): Promise<void> {
  ensure(!(opts.asm && opts.hex), 'Flags --asm and --hex cannot be used together');
  ensure(!(opts.asm || opts.hex) || !opts.output, 'Flags --asm or --hex cannot be used with --output');
  ensure(!opts.args || opts.asm || opts.hex, '--args can only be used with --asm or --hex');

  const superoptOptions = {
    cashproofPath: opts.cashproof as string | undefined,
    allowOutlineCostOverhead: Boolean(opts.superoptOutline),
  };

  if (typeof opts.superoptAsm === 'string') {
    try {
      const res = await superoptimizeAsm(opts.superoptAsm, superoptOptions);
      if (opts.hex) {
        console.log(binToHex(res.bytecode));
        return;
      }
      if (opts.opcount || opts.size) {
        if (opts.opcount) {
          console.log('Opcode count:', res.opsAfter);
        }
        if (opts.size) {
          console.log('Bytesize:', res.bytesAfter);
        }
        return;
      }
      console.log(res.asm);
      return;
    } catch (e: any) {
      abort(e.message);
    }
  }

  const positionalArgs = [...program.args];
  let exportPureMode: CompilerOptions['exportPureFunctions'];
  if (opts.exportPure === true || opts.exportPure === 'used' || opts.exportPure === 'all') {
    exportPureMode = opts.exportPure;
  } else if (typeof opts.exportPure === 'string') {
    if (process.argv.some((arg) => arg.startsWith('--export-pure='))) {
      abort(`Invalid --export-pure mode '${opts.exportPure}' (expected 'used' or 'all')`);
    }
    // `--export-pure <source_file>` swallowed the positional file argument
    positionalArgs.unshift(opts.exportPure);
    exportPureMode = true;
  }

  ensure(positionalArgs.length === 1, 'Please provide exactly one source file');

  const sourceFile = path.resolve(positionalArgs[0]);
  ensure(fs.existsSync(sourceFile) && fs.statSync(sourceFile).isFile(), 'Please provide a valid source file');

  const outputFile = opts.output && opts.output !== '-' && path.resolve(opts.output);

  const compilerOptions: CompilerOptions = {
    enforceFunctionParameterTypes: !opts.skipEnforceFunctionParameterTypes,
    enforceLocktimeGuard: !opts.skipEnforceLocktimeGuard,
    ...(exportPureMode ? { exportPureFunctions: exportPureMode } : {}),
  };

  try {
    if (opts.pureLibrary) {
      ensure(
        !(
          opts.mast ||
          opts.ir ||
          opts.superopt ||
          opts.superoptOutline ||
          opts.asm ||
          opts.hex ||
          opts.opcount ||
          opts.size
        ),
        'Flag --pure-library cannot be combined with --mast, --ir, --superopt, --superopt-outline, --asm, --hex, --opcount, or --size',
      );
      const libraryArtifact = compilePureLibraryFile(sourceFile, compilerOptions);
      const formattedLibrary = formatArtifact(libraryArtifact as unknown as Artifact, opts.format);
      if (outputFile) {
        const outputDir = path.dirname(outputFile);
        if (!fs.existsSync(outputDir)) {
          fs.mkdirSync(outputDir, { recursive: true });
        }
        fs.writeFileSync(outputFile, formattedLibrary);
      } else {
        console.log(formattedLibrary);
      }
      return;
    }

    let artifact = opts.ir
      ? compileFileWithIR(sourceFile, compilerOptions).artifact
      : compileFile(sourceFile, compilerOptions);
    const artifactSources = artifact.debug?.sources ? { ...artifact.debug.sources } : undefined;
    const useSuperopt = Boolean(opts.superopt || opts.superoptOutline);
    if (opts.mast) {
      const mast = useSuperopt
        ? await compileMastAsync(artifact, {
            ...compilerOptions,
            ...(artifactSources ? { files: artifactSources } : {}),
            useIr: Boolean(opts.ir),
            superopt: superoptOptions,
          })
        : compileMast(artifact, {
            ...compilerOptions,
            ...(artifactSources ? { files: artifactSources } : {}),
            useIr: Boolean(opts.ir),
          });
      if (opts.asm) {
        console.log(mast.dispatcherAsm);
        return;
      }
      if (opts.hex) {
        console.log(mast.dispatcherBytecodeHex);
        return;
      }
      if (opts.size) {
        console.log('MAST dispatcher bytesize:', mast.dispatcherBytesize);
        console.log('Traditional bytesize:', mast.traditionalBytesize);
        return;
      }
      const mastJson = JSON.stringify(mast, null, 2);
      if (outputFile) {
        const outputDir = path.dirname(outputFile);
        if (!fs.existsSync(outputDir)) {
          fs.mkdirSync(outputDir, { recursive: true });
        }
        fs.writeFileSync(outputFile, mastJson);
      } else {
        console.log(mastJson);
      }
      return;
    }
    if (useSuperopt) {
      artifact = (await superoptimizeArtifact(artifact, superoptOptions)).artifact;
    }
    const script = asmToScript(artifact.bytecode);

    const opcount = countOpcodes(script);
    const bytesize = calculateBytesize(script);

    if (bytesize > MAX_INPUT_BYTESIZE) {
      console.warn(
        `Warning: Your contract is ${bytesize} bytes, which is over the limit of ${MAX_INPUT_BYTESIZE} bytes and will not be accepted by the BCH network`,
      );
    }

    if (opts.asm) {
      console.log(scriptToAsm(script));
      return;
    }

    if (opts.hex) {
      console.log(binToHex(scriptToBytecode(script)));
      return;
    }

    // Opcount and size checks can happen together, but do not output compilation result
    if (opts.opcount || opts.size) {
      if (opts.opcount) {
        console.log('Opcode count:', opcount);
      }
      if (opts.size) {
        console.log('Bytesize:', bytesize);
      }
      return;
    }

    const formattedArtifact = formatArtifact(artifact, opts.format);

    if (outputFile) {
      // Create output file and write the artifact to it
      const outputDir = path.dirname(outputFile);
      if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
      }
      fs.writeFileSync(outputFile, formattedArtifact);
    } else {
      // Output artifact to STDOUT
      console.log(formattedArtifact);
    }
  } catch (e: any) {
    abort(e.message);
  }
}

function ensure(condition: boolean, msg: string, code?: number): void {
  condition || abort(msg, code);
}

function abort(msg: string, code: number = 1): void {
  console.error(msg);
  process.exit(code);
}
