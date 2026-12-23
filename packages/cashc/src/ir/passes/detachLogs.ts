import { IRBlock, IRBlockLog, IRFunction } from '../CashIR.js';

/**
 * Move all `console.log` statements out of the statement lists, and only remember before which statement they came.
 * From then on, nothing that generates code sees them. So a log can never change the bytecode of a contract.
 */
export function detachLogs(fn: IRFunction): void {
  detachFromBlock(fn.body);
}

function detachFromBlock(block: IRBlock): void {
  block.logs = block.statements.flatMap((log, index): IRBlockLog[] => {
    if (log.kind !== 'Log') return [];
    return [{ log, before: block.statements.slice(index).find((stmt) => stmt.kind !== 'Log') }];
  });
  block.statements = block.statements.filter((stmt) => stmt.kind !== 'Log');

  for (const stmt of block.statements) {
    if (stmt.kind === 'Branch') {
      detachFromBlock(stmt.thenBlock);
      if (stmt.elseBlock) detachFromBlock(stmt.elseBlock);
    } else if (stmt.kind === 'Loop') {
      detachFromBlock(stmt.body);
    }
  }
}
