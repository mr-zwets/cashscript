import { BytesType, PrimitiveType } from '@cashscript/utils';
import { GlobalFunction } from '../../ast/Globals.js';
import { BinaryOperator, UnaryOperator } from '../../ast/Operator.js';
import {
  getNodeOperands,
  IRBlock,
  IRBranchPhi,
  IRBranchStmt,
  IRFunction,
  IRNode,
  IRRequireStmt,
  IRStatement,
  producesBool01,
  producesValidVmNumber,
  replaceNodeOperands,
  ValueId,
} from '../CashIR.js';

function getConstInt(fn: IRFunction, id: ValueId): bigint | undefined {
  const n = fn.values.get(id);
  return n?.kind === 'Const' && n.value.kind === 'int' ? n.value.value : undefined;
}

function exprContainsImpureCall(values: Map<ValueId, IRNode>, id: ValueId, visited = new Set<ValueId>()): boolean {
  if (visited.has(id)) return false;
  visited.add(id);
  const node = values.get(id);
  if (!node) return false;
  if (node.kind === 'UserCall' && !node.isPure) return true;
  for (const opId of getNodeOperands(node)) {
    if (exprContainsImpureCall(values, opId, visited)) return true;
  }
  return false;
}

function stmtHasNonEmptyMessage(stmt: IRStatement): boolean {
  return (stmt.kind === 'Require' || stmt.kind === 'TimeCheck') && stmt.message !== undefined && stmt.message.length > 0;
}

function blockHasObservableEffectOrMessage(fn: IRFunction, block: IRBlock): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Return' || s.kind === 'Log' || s.kind === 'UserCallStmt') return true;
    if (stmtHasNonEmptyMessage(s)) return true;
    if (s.kind === 'Require' && exprContainsImpureCall(fn.values, s.condition)) return true;
    if ((s.kind === 'TimeCheck' || s.kind === 'KeepAlive') && exprContainsImpureCall(fn.values, s.value)) return true;
    if (s.kind === 'ParamSizeCheck' && exprContainsImpureCall(fn.values, s.param)) return true;
    if (s.kind === 'Branch') {
      if (exprContainsImpureCall(fn.values, s.condition)) return true;
      if (blockHasObservableEffectOrMessage(fn, s.thenBlock)) return true;
      if (s.elseBlock && blockHasObservableEffectOrMessage(fn, s.elseBlock)) return true;
      for (const p of s.phis) {
        if (exprContainsImpureCall(fn.values, p.thenVal) || exprContainsImpureCall(fn.values, p.elseVal)) return true;
      }
    } else if (s.kind === 'Loop') {
      if (exprContainsImpureCall(fn.values, s.condition)) return true;
      if (s.hoisted.some((h) => exprContainsImpureCall(fn.values, h))) return true;
      for (const p of s.phis) {
        if (exprContainsImpureCall(fn.values, p.initVal) || exprContainsImpureCall(fn.values, p.nextVal)) return true;
      }
      if (blockHasObservableEffectOrMessage(fn, s.body)) return true;
    }
  }
  return false;
}

function canHoistRequirePastEarlierStmt(fn: IRFunction, prev: IRStatement, candHasMsg: boolean): boolean {
  switch (prev.kind) {
    case 'Log':
    case 'UserCallStmt':
    case 'Return':
      return false;
    case 'Require':
      if (stmtHasNonEmptyMessage(prev) || candHasMsg) return false;
      return !exprContainsImpureCall(fn.values, prev.condition);
    case 'TimeCheck':
      if (stmtHasNonEmptyMessage(prev) || candHasMsg) return false;
      return !exprContainsImpureCall(fn.values, prev.value);
    case 'ParamSizeCheck':
      if (candHasMsg) return false;
      return !exprContainsImpureCall(fn.values, prev.param);
    case 'KeepAlive':
      if (candHasMsg) return false;
      return !exprContainsImpureCall(fn.values, prev.value);
    case 'Branch':
      if (candHasMsg) return false;
      if (exprContainsImpureCall(fn.values, prev.condition)) return false;
      return (
        !blockHasObservableEffectOrMessage(fn, prev.thenBlock) &&
        (!prev.elseBlock || !blockHasObservableEffectOrMessage(fn, prev.elseBlock))
      );
    case 'Loop':
      if (candHasMsg) return false;
      if (exprContainsImpureCall(fn.values, prev.condition)) return false;
      return !blockHasObservableEffectOrMessage(fn, prev.body);
  }
}

function isBoundedSmallInt(fn: IRFunction, id: ValueId): boolean {
  const n = fn.values.get(id);
  if (!n || !producesValidVmNumber(n)) return false;
  if (n.kind === 'Const' && n.value.kind === 'int') return true;
  if (n.kind === 'Unary' && n.op === UnaryOperator.SIZE) return true;
  if (n.kind === 'Cast' && !n.isUnsafe && n.from instanceof BytesType && n.to === PrimitiveType.INT) {
    return n.from.bound !== undefined && n.from.bound <= 1000;
  }
  return false;
}

function blockHasReturnOrLog(block: IRBlock): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Return' || s.kind === 'Log') return true;
    if (s.kind === 'Branch') {
      if (blockHasReturnOrLog(s.thenBlock)) return true;
      if (s.elseBlock && blockHasReturnOrLog(s.elseBlock)) return true;
    } else if (s.kind === 'Loop') {
      if (blockHasReturnOrLog(s.body)) return true;
    }
  }
  return false;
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

function exprUsesAny(fn: IRFunction, id: ValueId, targets: Set<ValueId>, visited = new Set<ValueId>()): boolean {
  if (targets.has(id)) return true;
  if (visited.has(id)) return false;
  visited.add(id);
  const n = fn.values.get(id);
  if (!n) return false;
  switch (n.kind) {
    case 'Introspect':
      return n.index !== undefined && exprUsesAny(fn, n.index, targets, visited);
    case 'Unary':
    case 'Cast':
      return exprUsesAny(fn, n.operand, targets, visited);
    case 'Binary':
      return exprUsesAny(fn, n.left, targets, visited) || exprUsesAny(fn, n.right, targets, visited);
    case 'Split':
      return exprUsesAny(fn, n.input, targets, visited) || exprUsesAny(fn, n.index, targets, visited);
    case 'SplitPart':
      return exprUsesAny(fn, n.split, targets, visited);
    case 'BuiltinCall':
    case 'UserCall':
      return n.args.some((a) => exprUsesAny(fn, a, targets, visited));
    case 'CallPart':
      return exprUsesAny(fn, n.call, targets, visited);
    case 'MultiSig':
      return (
        n.sigs.some((a) => exprUsesAny(fn, a, targets, visited)) ||
        n.pubkeys.some((a) => exprUsesAny(fn, a, targets, visited))
      );
    case 'LockingBytecode':
      if (n.arg !== undefined && exprUsesAny(fn, n.arg, targets, visited)) return true;
      return (n.chunks ?? []).some((c) => exprUsesAny(fn, c, targets, visited));
    default:
      return false;
  }
}

function flattenByteCat(fn: IRFunction, id: ValueId): ValueId[] {
  const n = fn.values.get(id);
  if (n?.kind === 'Binary' && !n.numeric && n.op === BinaryOperator.PLUS) {
    return [...flattenByteCat(fn, n.left), ...flattenByteCat(fn, n.right)];
  }
  return [id];
}

function buildByteCat(fn: IRFunction, chunks: ValueId[], location?: IRNode['location']): ValueId {
  if (chunks.length === 0) {
    const emptyId = fn.nextValueId++;
    fn.values.set(emptyId, {
      id: emptyId,
      kind: 'Const',
      type: new BytesType(0),
      value: { kind: 'bytes', value: new Uint8Array(0) },
      location,
    });
    return emptyId;
  }
  let acc = chunks[0];
  for (let i = 1; i < chunks.length; i += 1) {
    const nextId = fn.nextValueId++;
    fn.values.set(nextId, {
      id: nextId,
      kind: 'Binary',
      op: BinaryOperator.PLUS,
      left: acc,
      right: chunks[i],
      numeric: false,
      type: new BytesType(),
      location,
    });
    acc = nextId;
  }
  return acc;
}

function rewriteValuesInFunction(fn: IRFunction, remap: Map<ValueId, ValueId>): void {
  if (remap.size === 0) return;
  const resolve = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (remap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };

  for (const [id, node] of fn.values) {
    if (remap.has(id)) continue;
    const updated = replaceNodeOperands(node, resolve);
    if (updated !== node) fn.values.set(id, updated);
  }

  const rwBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          stmt.condition = resolve(stmt.condition);
          break;
        case 'TimeCheck':
          stmt.value = resolve(stmt.value);
          break;
        case 'ParamSizeCheck':
          stmt.param = resolve(stmt.param);
          break;
        case 'KeepAlive':
          stmt.value = resolve(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') arg.value = resolve(arg.value);
          }
          break;
        case 'UserCallStmt':
          stmt.args = stmt.args.map(resolve);
          break;
        case 'Return':
          stmt.values = stmt.values.map(resolve);
          break;
        case 'Branch':
          stmt.condition = resolve(stmt.condition);
          rwBlock(stmt.thenBlock);
          if (stmt.elseBlock) rwBlock(stmt.elseBlock);
          for (const p of stmt.phis) {
            p.thenVal = resolve(p.thenVal);
            p.elseVal = resolve(p.elseVal);
          }
          break;
        case 'Loop':
          stmt.hoisted = stmt.hoisted.map(resolve);
          for (const p of stmt.phis) {
            p.initVal = resolve(p.initVal);
            p.nextVal = resolve(p.nextVal);
          }
          stmt.condition = resolve(stmt.condition);
          rwBlock(stmt.body);
          break;
      }
    }
  };
  rwBlock(fn.body);
}

/**
 * Attempts to synthesize a branchless builtin (`min`, `max`, `abs`) or branchless
 * conditional increment/decrement (`x + cond` / `x - cond`) for an empty single-phi branch.
 * Returns the replacement ValueId if synthesized, otherwise undefined.
 */
function trySynthesizeBranchlessOp(fn: IRFunction, stmt: IRBranchStmt): ValueId | undefined {
  if (stmt.thenBlock.statements.length !== 0) return undefined;
  if (stmt.elseBlock && stmt.elseBlock.statements.length !== 0) return undefined;
  if (stmt.phis.length !== 1) return undefined;

  const phi = stmt.phis[0];
  const condNode = fn.values.get(stmt.condition);
  if (!condNode) return undefined;

  // 1. min / max synthesis:
  //    `if (a > b) b else a` => `min(a, b)`
  //    `if (a > b) a else b` => `max(a, b)` (and similarly for >=, <, <=)
  if (
    condNode.kind === 'Binary' &&
    condNode.numeric &&
    (condNode.op === BinaryOperator.LT ||
      condNode.op === BinaryOperator.LE ||
      condNode.op === BinaryOperator.GT ||
      condNode.op === BinaryOperator.GE)
  ) {
    const a = condNode.left;
    const b = condNode.right;
    const isMin =
      ((condNode.op === BinaryOperator.GT || condNode.op === BinaryOperator.GE) && phi.thenVal === b && phi.elseVal === a) ||
      ((condNode.op === BinaryOperator.LT || condNode.op === BinaryOperator.LE) && phi.thenVal === a && phi.elseVal === b);
    const isMax =
      ((condNode.op === BinaryOperator.GT || condNode.op === BinaryOperator.GE) && phi.thenVal === a && phi.elseVal === b) ||
      ((condNode.op === BinaryOperator.LT || condNode.op === BinaryOperator.LE) && phi.thenVal === b && phi.elseVal === a);

    if (isMin || isMax) {
      const newId = fn.nextValueId++;
      fn.values.set(newId, {
        id: newId,
        kind: 'BuiltinCall',
        fn: isMin ? GlobalFunction.MIN : GlobalFunction.MAX,
        args: [a, b],
        type: PrimitiveType.INT,
        location: stmt.location,
      });
      return newId;
    }

    // 2. abs(x) synthesis:
    //    `if (x < 0) -x else x` or `if (x > 0) x else -x` => `abs(x)`
    const lc = getConstInt(fn, a);
    const rc = getConstInt(fn, b);
    const isNegOf = (negId: ValueId, baseId: ValueId): boolean => {
      const nn = fn.values.get(negId);
      return nn?.kind === 'Unary' && nn.op === UnaryOperator.NEGATE && nn.operand === baseId;
    };
    let absArg: ValueId | undefined;
    if (rc === 0n) {
      if (
        (condNode.op === BinaryOperator.LT || condNode.op === BinaryOperator.LE) &&
        isNegOf(phi.thenVal, a) &&
        phi.elseVal === a
      ) {
        absArg = a;
      } else if (
        (condNode.op === BinaryOperator.GT || condNode.op === BinaryOperator.GE) &&
        phi.thenVal === a &&
        isNegOf(phi.elseVal, a)
      ) {
        absArg = a;
      }
    } else if (lc === 0n) {
      if (
        (condNode.op === BinaryOperator.GT || condNode.op === BinaryOperator.GE) &&
        isNegOf(phi.thenVal, b) &&
        phi.elseVal === b
      ) {
        absArg = b;
      } else if (
        (condNode.op === BinaryOperator.LT || condNode.op === BinaryOperator.LE) &&
        phi.thenVal === b &&
        isNegOf(phi.elseVal, b)
      ) {
        absArg = b;
      }
    }
    if (absArg !== undefined) {
      const newId = fn.nextValueId++;
      fn.values.set(newId, {
        id: newId,
        kind: 'BuiltinCall',
        fn: GlobalFunction.ABS,
        args: [absArg],
        type: PrimitiveType.INT,
        location: stmt.location,
      });
      return newId;
    }
  }

  // 3. Conditional +/- 1 synthesis:
  //    `if (cond) x + 1 else x` => `x + cond` (when cond is 0/1 bool and x is a bounded small int)
  if (producesBool01(condNode) && isBoundedSmallInt(fn, phi.elseVal)) {
    const thenNode = fn.values.get(phi.thenVal);
    if (thenNode?.kind === 'Binary' && thenNode.numeric) {
      const isAdd1 =
        thenNode.op === BinaryOperator.PLUS &&
        ((thenNode.left === phi.elseVal && getConstInt(fn, thenNode.right) === 1n) ||
          (thenNode.right === phi.elseVal && getConstInt(fn, thenNode.left) === 1n));
      const isSub1 =
        thenNode.op === BinaryOperator.MINUS && thenNode.left === phi.elseVal && getConstInt(fn, thenNode.right) === 1n;
      if (isAdd1 || isSub1) {
        const newId = fn.nextValueId++;
        fn.values.set(newId, {
          id: newId,
          kind: 'Binary',
          op: isAdd1 ? BinaryOperator.PLUS : BinaryOperator.MINUS,
          left: phi.elseVal,
          right: stmt.condition,
          numeric: true,
          type: PrimitiveType.INT,
          location: stmt.location,
        });
        return newId;
      }
    }
  }

  return undefined;
}

/**
 * Factors a common `OP_CAT` prefix/suffix or identical pure `UserCall` out of an empty
 * single-phi branch so the shared work is emitted once instead of in both arms.
 */
function tryFactorEmptyBranchPhi(fn: IRFunction, stmt: IRBranchStmt, remap: Map<ValueId, ValueId>): boolean {
  if (stmt.thenBlock.statements.length !== 0) return false;
  if (stmt.elseBlock && stmt.elseBlock.statements.length !== 0) return false;
  if (stmt.phis.length !== 1) return false;

  const phi = stmt.phis[0];
  const tn = fn.values.get(phi.thenVal);
  const en = fn.values.get(phi.elseVal);
  if (!tn || !en) return false;

  // 1. Common byte-concatenation prefix/suffix factoring:
  //    `if (c) (P + T + S) else (P + E + S)` => `P + (if (c) T else E) + S`
  if (
    tn.kind === 'Binary' &&
    !tn.numeric &&
    tn.op === BinaryOperator.PLUS &&
    en.kind === 'Binary' &&
    !en.numeric &&
    en.op === BinaryOperator.PLUS
  ) {
    const tc = flattenByteCat(fn, phi.thenVal);
    const ec = flattenByteCat(fn, phi.elseVal);
    let pref = 0;
    while (pref < tc.length && pref < ec.length && tc[pref] === ec[pref]) pref += 1;
    let suff = 0;
    while (suff < tc.length - pref && suff < ec.length - pref && tc[tc.length - 1 - suff] === ec[ec.length - 1 - suff]) {
      suff += 1;
    }
    if (pref > 0 || suff > 0) {
      const prefix = tc.slice(0, pref);
      const suffix = suff > 0 ? tc.slice(tc.length - suff) : [];
      const thenMid = tc.slice(pref, tc.length - suff);
      const elseMid = ec.slice(pref, ec.length - suff);

      const newPhiId = fn.nextValueId++;
      const origPhiNode = fn.values.get(phi.id);
      fn.values.set(newPhiId, {
        id: newPhiId,
        kind: 'Phi',
        varName: `${phi.varName}_mid`,
        phiKind: 'branch',
        type: new BytesType(),
        location: origPhiNode?.location,
      });

      const newThenVal = buildByteCat(fn, thenMid, stmt.location);
      const newElseVal = buildByteCat(fn, elseMid, stmt.location);
      stmt.phis = [{ id: newPhiId, varName: `${phi.varName}_mid`, thenVal: newThenVal, elseVal: newElseVal }];

      const reconstructed = buildByteCat(fn, [...prefix, newPhiId, ...suffix], origPhiNode?.location);
      remap.set(phi.id, reconstructed);
      return true;
    }
  }

  // 2. Identical pure single-return UserCall factoring:
  //    `if (c) f(a, b1, c1) else f(a, b2, c2)` => `f(a, if(c) b1 else b2, if(c) c1 else c2)`
  if (
    tn.kind === 'UserCall' &&
    en.kind === 'UserCall' &&
    tn.isPure &&
    en.isPure &&
    tn.fnName === en.fnName &&
    tn.returnTypes.length === 1 &&
    en.returnTypes.length === 1 &&
    tn.args.length === en.args.length &&
    tn.args.length > 0
  ) {
    const newPhis: IRBranchPhi[] = [];
    const callArgs: ValueId[] = [];
    for (let k = 0; k < tn.args.length; k += 1) {
      if (tn.args[k] === en.args[k]) {
        callArgs.push(tn.args[k]);
      } else {
        const argNode = fn.values.get(tn.args[k]);
        const argPhiId = fn.nextValueId++;
        fn.values.set(argPhiId, {
          id: argPhiId,
          kind: 'Phi',
          varName: `${phi.varName}_arg${k}`,
          phiKind: 'branch',
          type: argNode?.type ?? PrimitiveType.INT,
          location: stmt.location,
        });
        newPhis.push({
          id: argPhiId,
          varName: `${phi.varName}_arg${k}`,
          thenVal: tn.args[k],
          elseVal: en.args[k],
        });
        callArgs.push(argPhiId);
      }
    }
    if (newPhis.length > 0) {
      stmt.phis = newPhis;
      // Ensure explicit elseBlock so `ScheduleStack` evaluates else-args lazily in the else arm
      if (!stmt.elseBlock) {
        stmt.elseBlock = { statements: [] };
      }
      const newCallId = fn.nextValueId++;
      fn.values.set(newCallId, {
        ...tn,
        id: newCallId,
        args: callArgs,
      });
      remap.set(phi.id, newCallId);
      return true;
    }
  }

  return false;
}

/**
 * Factors identical top-level `Require(c)` statements present unconditionally in both
 * `thenBlock` and `elseBlock` of a non-returning, non-logging two-armed Branch,
 * hoisting a single `Require(c)` right BEFORE the Branch (preserving tail-branch layout
 * and avoiding extending live ranges across the branch join point).
 */
function factorSharedBranchRequires(fn: IRFunction, stmt: IRBranchStmt): IRRequireStmt[] {
  if (!stmt.elseBlock) return [];
  if (blockHasReturnOrLog(stmt.thenBlock) || blockHasReturnOrLog(stmt.elseBlock)) return [];

  const condNode = fn.values.get(stmt.condition);
  const condIsBool01 = condNode !== undefined && producesBool01(condNode);
  const allPhisAgree = stmt.phis.every((p) => p.thenVal === p.elseVal);

  const localPhis = new Set<ValueId>();
  for (const p of stmt.phis) localPhis.add(p.id);
  collectDefinedPhis(stmt.thenBlock, localPhis);
  collectDefinedPhis(stmt.elseBlock, localPhis);

  const thenStmts = stmt.thenBlock.statements;
  const elseStmts = stmt.elseBlock.statements;

  const hoistedThenIdx = new Set<number>();
  const hoistedElseIdx = new Set<number>();
  const sharedConds = new Set<ValueId>();
  const hoistedRequires: IRRequireStmt[] = [];

  for (let ti = 0; ti < thenStmts.length; ti += 1) {
    const s = thenStmts[ti];
    if (s.kind !== 'Require') continue;
    if (sharedConds.has(s.condition)) continue;
    if (exprUsesAny(fn, s.condition, localPhis)) continue;

    // Find first matching unhoisted Require in elseBlock
    let ei = -1;
    for (let j = 0; j < elseStmts.length; j += 1) {
      if (hoistedElseIdx.has(j)) continue;
      const e = elseStmts[j];
      if (e.kind === 'Require' && e.condition === s.condition && e.message === s.message) {
        ei = j;
        break;
      }
    }
    if (ei === -1) continue;

    // Preserve MINIMALIF: do not empty both arms when condition is not guaranteed 0/1 and phis agree
    if (
      !condIsBool01 &&
      allPhisAgree &&
      thenStmts.length - hoistedThenIdx.size === 1 &&
      elseStmts.length - hoistedElseIdx.size === 1
    ) {
      continue;
    }

    const candHasMsg = stmtHasNonEmptyMessage(s);
    const candImpure = exprContainsImpureCall(fn.values, s.condition);

    // Ensure hoisting past earlier unhoisted statements in either arm cannot reorder messages, logs, or calls
    let safe = true;
    for (let j = 0; j < ti; j += 1) {
      if (hoistedThenIdx.has(j)) continue;
      if (candImpure || !canHoistRequirePastEarlierStmt(fn, thenStmts[j], candHasMsg)) {
        safe = false;
        break;
      }
    }
    if (!safe) continue;

    for (let j = 0; j < ei; j += 1) {
      if (hoistedElseIdx.has(j)) continue;
      if (candImpure || !canHoistRequirePastEarlierStmt(fn, elseStmts[j], candHasMsg)) {
        safe = false;
        break;
      }
    }
    if (!safe) continue;

    hoistedThenIdx.add(ti);
    hoistedElseIdx.add(ei);
    sharedConds.add(s.condition);
    hoistedRequires.push(s);
  }

  if (hoistedRequires.length === 0) return [];

  stmt.thenBlock.statements = thenStmts.filter((_, idx) => !hoistedThenIdx.has(idx));
  stmt.elseBlock.statements = elseStmts.filter((_, idx) => !hoistedElseIdx.has(idx));
  return hoistedRequires;
}

/**
 * High-level structured branch optimizations:
 * 1. Synthesize branchless `min`/`max`/`abs` and `x +/- cond` from empty single-phi branches.
 * 2. Factor common `OP_CAT` prefix/suffix and identical pure `UserCall` out of empty branches.
 * 3. Hoist identical top-level `Require` statements shared by both arms of a branch.
 */
export function optimizeBranches(fn: IRFunction): boolean {
  const remap = new Map<ValueId, ValueId>();
  let changed = false;

  const processBlock = (block: IRBlock): void => {
    const out: IRStatement[] = [];
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        processBlock(stmt.thenBlock);
        if (stmt.elseBlock) processBlock(stmt.elseBlock);

        const synthId = trySynthesizeBranchlessOp(fn, stmt);
        if (synthId !== undefined) {
          remap.set(stmt.phis[0].id, synthId);
          changed = true;
          continue;
        }

        if (tryFactorEmptyBranchPhi(fn, stmt, remap)) {
          changed = true;
        }

        const hoistedReqs = factorSharedBranchRequires(fn, stmt);
        if (hoistedReqs.length > 0) {
          changed = true;
          for (const req of hoistedReqs) out.push(req);
        }
        out.push(stmt);
      } else if (stmt.kind === 'Loop') {
        processBlock(stmt.body);
        out.push(stmt);
      } else {
        out.push(stmt);
      }
    }
    block.statements = out;
  };

  processBlock(fn.body);
  rewriteValuesInFunction(fn, remap);
  return changed;
}
