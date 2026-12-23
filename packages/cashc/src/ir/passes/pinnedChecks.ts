import { IRBlock, IRFunction, IRNode, ValueId, getNodeOperands, isLocallyTotal } from '../CashIR.js';
import { collectCheckedParamBounds, isDeeplyTotalWithBounds } from './helpers.js';

/**
 * Every operation that can fail inside the value of a branch or loop variable has to be evaluated by a statement that
 * always runs before that value is used. Then removing an unused variable can never remove a check.
 */
export function ensureChecksArePinned(fn: IRFunction): void {
  const bounds = collectCheckedParamBounds(fn);
  const canFail = (node: IRNode): boolean =>
    node.kind !== 'Phi' && !isLocallyTotal(fn.values, node) && !isDeeplyTotalWithBounds(fn, (id) => id, node.id, bounds);

  const mark = (id: ValueId, done: Set<ValueId>): void => {
    if (done.has(id)) return;
    done.add(id);
    const node = fn.values.get(id);
    if (node) getNodeOperands(node).forEach((operand) => mark(operand, done));
  };
  const check = (id: ValueId, done: Set<ValueId>, where: string): void => {
    if (done.has(id)) return;
    const node = fn.values.get(id);
    if (!node) return;
    if (canFail(node)) {
      throw new Error(`CashIR internal error: unpinned ${node.kind} check in ${where} of function ${fn.name}`);
    }
    getNodeOperands(node).forEach((operand) => check(operand, done, where));
  };
  const visit = (block: IRBlock, before: Set<ValueId>): Set<ValueId> => {
    const done = new Set(before);
    for (const stmt of block.statements) {
      if (stmt.kind === 'Require') mark(stmt.condition, done);
      else if (stmt.kind === 'Check' || stmt.kind === 'TimeCheck') mark(stmt.value, done);
      else if (stmt.kind === 'ParamSizeCheck') mark(stmt.param, done);
      else if (stmt.kind === 'UserCallStmt') stmt.args.forEach((arg) => mark(arg, done));
      else if (stmt.kind === 'Branch') {
        mark(stmt.condition, done);
        const thenDone = visit(stmt.thenBlock, done);
        const elseDone = stmt.elseBlock ? visit(stmt.elseBlock, done) : done;
        for (const phi of stmt.phis) {
          check(phi.thenVal, thenDone, `then value of ${phi.varName}`);
          check(phi.elseVal, elseDone, `else value of ${phi.varName}`);
        }
      } else if (stmt.kind === 'Loop') {
        for (const phi of stmt.phis) check(phi.initVal, done, `start value of ${phi.varName}`);
        const start = new Set(done);
        if (stmt.loopKind === 'while') mark(stmt.condition, start);
        const bodyDone = visit(stmt.body, start);
        if (stmt.loopKind === 'doWhile') mark(stmt.condition, bodyDone);
        for (const phi of stmt.phis) check(phi.nextVal, bodyDone, `next value of ${phi.varName}`);
      }
    }
    return done;
  };
  visit(fn.body, new Set());
}
