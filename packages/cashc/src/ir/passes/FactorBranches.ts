import {
  flippedComparisonOp,
  getNodeOperands,
  IRBinaryNode,
  IRBlock,
  IRBranchStmt,
  IRFunction,
  IRStatement,
  isDeeplyTotal,
  producesBool01,
  ValueId,
} from '../CashIR.js';
import { BinaryOperator } from '../../ast/Operator.js';

const COMPARISON_OPS = new Set<BinaryOperator>([
  BinaryOperator.EQ,
  BinaryOperator.NE,
  BinaryOperator.LT,
  BinaryOperator.LE,
  BinaryOperator.GT,
  BinaryOperator.GE,
]);

/**
 * Intra-Function Branch Factoring Pass (`IRBranchStmt`):
 * 1. Collapses two-sided branches whose `thenBlock` and `elseBlock` are identical (and phis agree).
 * 2. Hoists identical leading statements and sinks identical trailing statements across `then`/`else`.
 * 3. Factors symmetric single-require comparison branches:
 *    `if (c) { require(x op a); } else { require(x op b); }` -> `v = phi(a, b); require(x op v);`
 */
export function factorBranches(
  fn: IRFunction,
  rewriteValues: (fn: IRFunction, remap: Map<ValueId, ValueId>) => void,
): boolean {
  const remap = new Map<ValueId, ValueId>();
  let changed = false;

  const processBlock = (block: IRBlock): void => {
    const out: IRStatement[] = [];

    for (const stmt of block.statements) {
      if (stmt.kind === 'Loop') {
        processBlock(stmt.body);
        out.push(stmt);
        continue;
      }
      if (stmt.kind !== 'Branch') {
        out.push(stmt);
        continue;
      }

      // Recurse bottom-up first so inner simplifications expose outer matches
      processBlock(stmt.thenBlock);
      if (stmt.elseBlock) processBlock(stmt.elseBlock);

      if (!stmt.elseBlock) {
        out.push(stmt);
        continue;
      }

      const condNode = fn.values.get(stmt.condition);
      const condIsBool01 = condNode !== undefined && producesBool01(condNode);
      const allPhisAgree = stmt.phis.every((p) => p.thenVal === p.elseVal);

      // 1. Identical-arm collapse (only when condition is guaranteed minimal 0/1 to preserve MINIMALIF)
      if (condIsBool01 && allPhisAgree && blocksIdentical(stmt.thenBlock, stmt.elseBlock)) {
        if (!isDeeplyTotal(fn.values, stmt.condition)) {
          out.push({ kind: 'KeepAlive', value: stmt.condition, location: stmt.location });
        }
        out.push(...stmt.thenBlock.statements);
        for (const p of stmt.phis) {
          remap.set(p.id, p.thenVal);
          out.push({ kind: 'KeepAlive', value: p.thenVal, location: stmt.location });
        }
        changed = true;
        continue;
      }

      // 2. Hoist identical leading Require/TimeCheck/UserCallStmt across then/else
      //    (keep at least 1 stmt in the branch if !condIsBool01 && allPhisAgree so OP_IF stays non-empty for MINIMALIF)
      const hoistedPrefix: IRStatement[] = [];
      const thenStmts = stmt.thenBlock.statements;
      const elseStmts = stmt.elseBlock.statements;
      while (
        thenStmts.length > 0 &&
        elseStmts.length > 0 &&
        (condIsBool01 || !allPhisAgree || thenStmts.length > 1 || elseStmts.length > 1) &&
        isFactorableSimpleStmt(thenStmts[0]) &&
        stmtsIdentical(thenStmts[0], elseStmts[0])
      ) {
        hoistedPrefix.push(thenStmts.shift()!);
        elseStmts.shift();
        changed = true;
      }

      // 3. Sink identical trailing Require/TimeCheck/UserCallStmt across then/else
      //    (only if they do not reference any Phi defined inside thenBlock or elseBlock)
      const innerPhis = new Set<ValueId>();
      collectDefinedPhis(stmt.thenBlock, innerPhis);
      collectDefinedPhis(stmt.elseBlock, innerPhis);
      const sunkSuffix: IRStatement[] = [];
      while (
        thenStmts.length > 0 &&
        elseStmts.length > 0 &&
        (condIsBool01 || !allPhisAgree || thenStmts.length > 1 || elseStmts.length > 1) &&
        isFactorableSimpleStmt(thenStmts[thenStmts.length - 1]) &&
        stmtsIdentical(thenStmts[thenStmts.length - 1], elseStmts[elseStmts.length - 1]) &&
        !stmtReferencesAny(fn, thenStmts[thenStmts.length - 1], innerPhis)
      ) {
        sunkSuffix.unshift(thenStmts.pop()!);
        elseStmts.pop();
        changed = true;
      }

      out.push(...hoistedPrefix);

      // If hoisting/sinking emptied both arms and all phis agree, collapse the empty branch
      // (strictly when condition is guaranteed minimal 0/1 to preserve MINIMALIF)
      if (condIsBool01 && thenStmts.length === 0 && elseStmts.length === 0 && allPhisAgree) {
        if (!isDeeplyTotal(fn.values, stmt.condition)) {
          out.push({ kind: 'KeepAlive', value: stmt.condition, location: stmt.location });
        }
        for (const p of stmt.phis) {
          remap.set(p.id, p.thenVal);
          out.push({ kind: 'KeepAlive', value: p.thenVal, location: stmt.location });
        }
        out.push(...sunkSuffix);
        changed = true;
        continue;
      }

      // 4. Symmetric single-require comparison factoring:
      //    if (c) { require(x op a); } else { require(x op b); } -> v = phi(a, b); require(x op v);
      const factored = tryFactorComparisonBranch(fn, stmt);
      if (factored) {
        out.push(factored.branch, factored.requireStmt, ...sunkSuffix);
        changed = true;
        continue;
      }

      out.push(stmt, ...sunkSuffix);
    }

    block.statements = out;
  };

  processBlock(fn.body);

  if (remap.size > 0) {
    rewriteValues(fn, remap);
  }
  return changed;
}

function isFactorableSimpleStmt(stmt: IRStatement): boolean {
  return stmt.kind === 'Require' || stmt.kind === 'TimeCheck' || stmt.kind === 'UserCallStmt';
}

function stmtsIdentical(a: IRStatement, b: IRStatement): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'Require':
      return b.kind === 'Require' && a.condition === b.condition && a.message === b.message;
    case 'TimeCheck':
      return (
        b.kind === 'TimeCheck' &&
        a.timeOp === b.timeOp &&
        a.value === b.value &&
        a.isGuard === b.isGuard &&
        a.message === b.message
      );
    case 'ParamSizeCheck':
      return b.kind === 'ParamSizeCheck' && a.param === b.param && a.bound === b.bound;
    case 'KeepAlive':
      return b.kind === 'KeepAlive' && a.value === b.value;
    case 'UserCallStmt':
      return (
        b.kind === 'UserCallStmt' &&
        a.fnName === b.fnName &&
        a.args.length === b.args.length &&
        a.args.every((v, idx) => v === b.args[idx])
      );
    case 'Return':
      return b.kind === 'Return' && a.values.length === b.values.length && a.values.every((v, idx) => v === b.values[idx]);
    default:
      return false;
  }
}

function blocksIdentical(a: IRBlock, b: IRBlock): boolean {
  if (a.statements.length !== b.statements.length) return false;
  for (let i = 0; i < a.statements.length; i += 1) {
    if (!stmtsIdentical(a.statements[i], b.statements[i])) return false;
  }
  return true;
}

function collectDefinedPhis(block: IRBlock, out: Set<ValueId>): void {
  for (const s of block.statements) {
    if (s.kind === 'Branch') {
      for (const p of s.phis) out.add(p.id);
      collectDefinedPhis(s.thenBlock, out);
      if (s.elseBlock) collectDefinedPhis(s.elseBlock, out);
    } else if (s.kind === 'Loop') {
      for (const p of s.phis) {
        out.add(p.id);
        out.add(p.exitId);
      }
      collectDefinedPhis(s.body, out);
    }
  }
}

function exprReferencesAny(fn: IRFunction, id: ValueId, targets: Set<ValueId>, seen = new Set<ValueId>()): boolean {
  if (targets.has(id)) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const node = fn.values.get(id);
  if (!node) return false;
  for (const op of getNodeOperands(node)) {
    if (exprReferencesAny(fn, op, targets, seen)) return true;
  }
  return false;
}

function stmtReferencesAny(fn: IRFunction, stmt: IRStatement, targets: Set<ValueId>): boolean {
  if (targets.size === 0) return false;
  if (stmt.kind === 'Require') return exprReferencesAny(fn, stmt.condition, targets);
  if (stmt.kind === 'TimeCheck') return exprReferencesAny(fn, stmt.value, targets);
  if (stmt.kind === 'UserCallStmt') return stmt.args.some((a) => exprReferencesAny(fn, a, targets));
  return true;
}

function tryFactorComparisonBranch(
  fn: IRFunction,
  stmt: IRBranchStmt,
): { branch: IRBranchStmt; requireStmt: IRStatement } | undefined {
  if (!stmt.elseBlock || stmt.phis.length > 0) return undefined;
  if (stmt.thenBlock.statements.length !== 1 || stmt.elseBlock.statements.length !== 1) return undefined;

  const tReq = stmt.thenBlock.statements[0];
  const eReq = stmt.elseBlock.statements[0];
  if (tReq.kind !== 'Require' || eReq.kind !== 'Require') return undefined;
  if (tReq.message !== eReq.message) return undefined;

  const tNode = fn.values.get(tReq.condition);
  const eNode = fn.values.get(eReq.condition);
  if (!tNode || !eNode || tNode.kind !== 'Binary' || eNode.kind !== 'Binary') return undefined;
  if (tNode.numeric !== eNode.numeric) return undefined;
  if (!COMPARISON_OPS.has(tNode.op) || !COMPARISON_OPS.has(eNode.op)) return undefined;

  // Normalize eNode if it is the flipped comparison of tNode
  let eOp = eNode.op;
  let eLeft = eNode.left;
  let eRight = eNode.right;
  if (eOp !== tNode.op) {
    if (flippedComparisonOp(eOp) === tNode.op) {
      eOp = tNode.op;
      eLeft = eNode.right;
      eRight = eNode.left;
    } else {
      return undefined;
    }
  }

  let sharedSide: 'left' | 'right' | undefined;
  let thenVal: ValueId;
  let elseVal: ValueId;
  let sharedVal: ValueId;

  if (tNode.left === eLeft && tNode.right !== eRight) {
    sharedSide = 'left';
    sharedVal = tNode.left;
    thenVal = tNode.right;
    elseVal = eRight;
  } else if (tNode.right === eRight && tNode.left !== eLeft) {
    sharedSide = 'right';
    sharedVal = tNode.right;
    thenVal = tNode.left;
    elseVal = eLeft;
  } else if (
    (tNode.op === BinaryOperator.EQ || tNode.op === BinaryOperator.NE) &&
    tNode.left === eRight &&
    tNode.right !== eLeft
  ) {
    sharedSide = 'left';
    sharedVal = tNode.left;
    thenVal = tNode.right;
    elseVal = eLeft;
  } else if (
    (tNode.op === BinaryOperator.EQ || tNode.op === BinaryOperator.NE) &&
    tNode.right === eLeft &&
    tNode.left !== eRight
  ) {
    sharedSide = 'right';
    sharedVal = tNode.right;
    thenVal = tNode.left;
    elseVal = eRight;
  } else {
    return undefined;
  }

  const thenValNode = fn.values.get(thenVal);
  const elseValNode = fn.values.get(elseVal);
  if (!thenValNode || !elseValNode) return undefined;
  if (thenValNode.type.toString() !== elseValNode.type.toString()) return undefined;

  // Allocate Phi for the varying operand and emit `require(shared op phi)` (or `require(phi op shared)`)
  const phiId = fn.nextValueId++;
  fn.values.set(phiId, {
    id: phiId,
    kind: 'Phi',
    type: thenValNode.type,
    varName: '__branch_cmp',
    phiKind: 'branch',
    location: stmt.location,
  });

  const cmpId = fn.nextValueId++;
  const cmpNode: IRBinaryNode = {
    id: cmpId,
    kind: 'Binary',
    type: tNode.type,
    op: tNode.op,
    numeric: tNode.numeric,
    left: sharedSide === 'left' ? sharedVal : phiId,
    right: sharedSide === 'left' ? phiId : sharedVal,
    location: tReq.location ?? stmt.location,
  };
  fn.values.set(cmpId, cmpNode);

  const branch: IRBranchStmt = {
    ...stmt,
    thenBlock: { statements: [] },
    elseBlock: { statements: [] },
    phis: [
      {
        id: phiId,
        varName: '__branch_cmp',
        thenVal,
        elseVal,
      },
    ],
  };

  const requireStmt: IRStatement = {
    kind: 'Require',
    condition: cmpId,
    message: tReq.message,
    location: tReq.location ?? stmt.location,
  };

  return { branch, requireStmt };
}
