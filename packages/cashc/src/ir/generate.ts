import { Ast } from '../ast/AST.js';
import type { InternalCompilerOptions } from '../compiler.js';
import { lowerAstToIR } from './LowerAst.js';
import { optimiseContract } from './optimise.js';
import { scheduleIRContract, ScheduleResult } from './ScheduleStack.js';

/** Experimental compiler backend: AST -> CashIR -> optimisations -> stack scheduling -> peephole optimisations */
export function generateTargetWithIR(ast: Ast, options: InternalCompilerOptions): ScheduleResult {
  return scheduleIRContract(optimiseContract(lowerAstToIR(ast, options)), { disableInlining: options.disableInlining });
}
