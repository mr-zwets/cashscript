import { asmToScript, type Script, scriptToBytecode } from '@cashscript/utils';
import type { RewriteEngine, VerifiedRewrite } from './types.js';

function makeSeed(
  beforeAsm: string,
  afterAsm: string,
  engine: RewriteEngine,
  costMinDelta: number,
  costMaxDelta: number,
): VerifiedRewrite {
  const bytesBefore = scriptToBytecode(asmToScript(beforeAsm)).length;
  const bytesAfter = afterAsm.trim() === '' ? 0 : scriptToBytecode(asmToScript(afterAsm)).length;
  return {
    beforeAsm,
    afterAsm,
    bytesBefore,
    bytesAfter,
    bytesSaved: bytesBefore - bytesAfter,
    engine,
    verdict: 'exact',
    assumptions: [],
    costMinDelta,
    costMaxDelta,
    costHigher: 'no',
  };
}

/**
 * Built-in seed library of CashVM rewrites formally verified with `cashproof-ts` (native Z3):
 * EVERY rule here satisfies:
 *   - `verdict === 'exact'` (0 assumptions — holds for ALL stacks, all depths up to 1,000, all item lengths up to 10,000B)
 *   - `cost.higher === 'no'` (`maxDelta <= 0` — mathematically guaranteed `opCost(after) <= opCost(before)`)
 *
 * Each entry is re-verified by `packages/cashc/test/opt/superopt.test.ts`.
 */
export const SEED_VERIFIED_REWRITES: VerifiedRewrite[] = [
  // Engine A: Stack-shuffle optimal rewrites discovered on the 39-contract corpus (0 assumptions, cost.higher === 'no')
  makeSeed('OP_SWAP OP_ROT OP_ROT', 'OP_ROT OP_SWAP', 'stack-synth', -100, -100),
  makeSeed('OP_ROT OP_ROT OP_SWAP', 'OP_SWAP OP_ROT', 'stack-synth', -100, -100),
  makeSeed('OP_ROT OP_SWAP OP_ROT OP_CHECKDATASIG', 'OP_SWAP OP_CHECKDATASIG', 'stack-synth', -200, -200),
  makeSeed('OP_SWAP OP_ROT OP_3 OP_ROLL OP_DUP', 'OP_SWAP OP_2SWAP OP_SWAP OP_DUP', 'stack-synth', -10104, -104),
  makeSeed('OP_SWAP OP_ROT OP_3 OP_ROLL OP_0', 'OP_SWAP OP_2SWAP OP_SWAP OP_0', 'stack-synth', -10104, -104),
  makeSeed('OP_SWAP OP_ROT OP_3 OP_ROLL OP_4', 'OP_SWAP OP_2SWAP OP_SWAP OP_4', 'stack-synth', -10104, -104),
  makeSeed('OP_SUB OP_ROT OP_3 OP_ROLL', 'OP_SUB OP_2SWAP OP_SWAP', 'stack-synth', -10104, -104),
  makeSeed('OP_ROT OP_3 OP_ROLL OP_0', 'OP_2SWAP OP_SWAP OP_0', 'stack-synth', -10104, -104),
  makeSeed(
    'OP_EQUALVERIFY OP_3 OP_ROLL OP_ROT OP_ROT',
    'OP_EQUALVERIFY OP_2SWAP OP_SWAP OP_2SWAP',
    'stack-synth',
    -10104,
    -104,
  ),
  makeSeed('OP_3 OP_ROLL OP_OVER OP_3 OP_ROLL', 'OP_TUCK OP_4 OP_ROLL OP_2SWAP', 'stack-synth', -10103, -103),
  makeSeed('OP_SWAP OP_2SWAP OP_SWAP OP_TUCK', 'OP_SWAP OP_2SWAP OP_OVER', 'stack-synth', -100, -100),
  makeSeed(
    'OP_DROP OP_3 OP_ROLL OP_DROP OP_4 OP_ROLL OP_DROP OP_3 OP_ROLL',
    'OP_DROP OP_4 OP_ROLL OP_2ROT OP_2DROP',
    'stack-synth',
    -408,
    -408,
  ),
  makeSeed(
    'OP_13 OP_ROLL OP_13 OP_ROLL OP_7 OP_ROLL OP_7 OP_ROLL',
    'OP_2ROT OP_13 OP_ROLL OP_13 OP_ROLL OP_2SWAP',
    'stack-synth',
    -216,
    -216,
  ),
  makeSeed('OP_OVER OP_DUP OP_DUP OP_DUP OP_DUP OP_DUP', 'OP_OVER OP_DUP OP_DUP OP_3DUP', 'stack-synth', -200, -200),
  makeSeed('OP_TOALTSTACK OP_DROP OP_FROMALTSTACK', 'OP_NIP', 'stack-synth', -10200, -200),
  makeSeed('OP_TOALTSTACK OP_2DROP OP_FROMALTSTACK', 'OP_NIP OP_NIP', 'stack-synth', -10100, -100),
  makeSeed(
    'OP_TOALTSTACK OP_TOALTSTACK OP_TOALTSTACK OP_2DROP OP_DROP OP_FROMALTSTACK OP_FROMALTSTACK OP_FROMALTSTACK',
    'OP_2SWAP OP_NIP OP_2SWAP OP_NIP OP_2SWAP OP_NIP',
    'stack-synth',
    -30200,
    -200,
  ),
  makeSeed('OP_4 OP_ROLL OP_4 OP_ROLL OP_4 OP_ROLL', 'OP_ROT OP_DUP OP_2ROT OP_2SWAP OP_NIP', 'stack-synth', -115, -115),
  makeSeed(
    'OP_DIV OP_ROT OP_DUP OP_2ROT OP_2SWAP OP_NIP',
    'OP_DIV OP_ROT OP_TOALTSTACK OP_2SWAP OP_FROMALTSTACK',
    'stack-synth',
    -20100,
    -100,
  ),
  makeSeed(
    'OP_DUP OP_4 OP_ROLL OP_DROP OP_5 OP_ROLL OP_DROP',
    'OP_DUP OP_4 OP_ROLL OP_6 OP_ROLL OP_2DROP',
    'stack-synth',
    -99,
    -99,
  ),
  makeSeed(
    'OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL OP_11 OP_ROLL 17 OP_ROLL',
    '17 OP_ROLL',
    'stack-synth',
    -122544,
    -2544,
  ),
  makeSeed(
    '11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 11 OP_ROLL 12 OP_ROLL',
    '12 OP_ROLL',
    'stack-synth',
    -183924,
    -3924,
  ),

  // Engine B: Mixed algebraic / splice / verify / comparison rewrites (0 assumptions, cost.higher === 'no')
  makeSeed('OP_SWAP OP_BIN2NUM OP_NIP', 'OP_DROP OP_BIN2NUM', 'peephole', -100, -100),
  makeSeed('OP_NEGATE OP_ADD', 'OP_SUB', 'peephole', -20100, -100),
  makeSeed('OP_NEGATE OP_SUB', 'OP_ADD', 'peephole', -20100, -100),
  makeSeed('OP_SWAP OP_ADD', 'OP_ADD', 'peephole', -100, -100),
  makeSeed('OP_SWAP OP_MUL', 'OP_MUL', 'peephole', -100, -100),
  makeSeed('OP_DUP OP_ROT OP_EQUALVERIFY', 'OP_TUCK OP_EQUALVERIFY', 'peephole', -101, -99),
  makeSeed('OP_DUP OP_ROT OP_LESSTHAN', 'OP_TUCK OP_GREATERTHAN', 'peephole', -100, -100),
  makeSeed('OP_ROT OP_LESSTHAN OP_NIP', 'OP_NIP OP_GREATERTHAN', 'peephole', -100, -100),
  makeSeed('OP_ROT OP_GREATERTHAN OP_NIP', 'OP_NIP OP_LESSTHAN', 'peephole', -100, -100),
  makeSeed('OP_ROT OP_LESSTHANOREQUAL OP_NIP', 'OP_NIP OP_GREATERTHANOREQUAL', 'peephole', -100, -100),
  makeSeed('OP_ROT OP_GREATERTHANOREQUAL OP_NIP', 'OP_NIP OP_LESSTHANOREQUAL', 'peephole', -100, -100),
  makeSeed('OP_ROT OP_EQUAL OP_NIP', 'OP_NIP OP_EQUAL', 'peephole', -101, -99),
  makeSeed('OP_ROT OP_NUMEQUAL OP_NIP', 'OP_NIP OP_NUMEQUAL', 'peephole', -100, -100),
  makeSeed('OP_ROT OP_ADD OP_NIP', 'OP_NIP OP_ADD', 'peephole', -100, -100),
  makeSeed('OP_ROT OP_MUL OP_NIP', 'OP_NIP OP_MUL', 'peephole', -100, -100),
  makeSeed(
    'OP_SIZE OP_2 OP_EQUALVERIFY OP_SIZE OP_NIP OP_2 OP_NUMEQUALVERIFY',
    'OP_SIZE OP_2 OP_EQUALVERIFY OP_DROP',
    'peephole',
    -10302,
    -301,
  ),
  makeSeed(
    'OP_SIZE OP_5 OP_EQUALVERIFY OP_SIZE OP_NIP OP_5 OP_NUMEQUALVERIFY',
    'OP_SIZE OP_5 OP_EQUALVERIFY OP_DROP',
    'peephole',
    -10302,
    -301,
  ),
  makeSeed(
    'OP_SIZE 14 OP_EQUALVERIFY OP_SIZE OP_NIP 14 OP_NUMEQUALVERIFY',
    'OP_SIZE 14 OP_EQUALVERIFY OP_DROP',
    'peephole',
    -10302,
    -301,
  ),
];

export interface CompiledSeedRule {
  rule: VerifiedRewrite;
  pattern: Script;
  replacement: Script;
}

export function compileSeedRules(rules: VerifiedRewrite[] = SEED_VERIFIED_REWRITES): CompiledSeedRule[] {
  return rules
    .filter((r) => r.bytesSaved > 0)
    .map((rule) => ({
      rule,
      pattern: asmToScript(rule.beforeAsm),
      replacement: rule.afterAsm.trim() === '' ? [] : asmToScript(rule.afterAsm),
    }))
    .sort((a, b) => b.rule.bytesSaved - a.rule.bytesSaved || b.pattern.length - a.pattern.length);
}
