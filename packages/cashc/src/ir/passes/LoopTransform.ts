import { PrimitiveType } from '@cashscript/utils';
import { BinaryOperator, NullaryOperator, UnaryOperator } from '../../ast/Operator.js';
import {
  ConstValue,
  getNodeOperands,
  IRBinaryNode,
  IRBlock,
  IRFunction,
  IRLoopPhi,
  IRLoopStmt,
  IRNode,
  ValueId,
} from '../CashIR.js';

const VM_INT_MIN = -(1n << 63n) + 1n;
const VM_INT_MAX = (1n << 63n) - 1n;

function inVmIntRange(v: bigint): boolean {
  return v >= VM_INT_MIN && v <= VM_INT_MAX;
}

function evalBinaryConst(node: IRBinaryNode, lc: ConstValue, rc: ConstValue): ConstValue | undefined {
  if (!node.numeric) return undefined;
  if (lc.kind === 'int' && rc.kind === 'int') {
    switch (node.op) {
      case BinaryOperator.PLUS: {
        const v = lc.value + rc.value;
        return inVmIntRange(v) ? { kind: 'int', value: v } : undefined;
      }
      case BinaryOperator.MINUS: {
        const v = lc.value - rc.value;
        return inVmIntRange(v) ? { kind: 'int', value: v } : undefined;
      }
      case BinaryOperator.MUL: {
        const v = lc.value * rc.value;
        return inVmIntRange(v) ? { kind: 'int', value: v } : undefined;
      }
      case BinaryOperator.DIV: {
        if (rc.value === 0n) return undefined;
        const v = lc.value / rc.value;
        return inVmIntRange(v) ? { kind: 'int', value: v } : undefined;
      }
      case BinaryOperator.MOD: {
        if (rc.value === 0n) return undefined;
        const v = lc.value % rc.value;
        return inVmIntRange(v) ? { kind: 'int', value: v } : undefined;
      }
      case BinaryOperator.LT:
        return { kind: 'bool', value: lc.value < rc.value };
      case BinaryOperator.LE:
        return { kind: 'bool', value: lc.value <= rc.value };
      case BinaryOperator.GT:
        return { kind: 'bool', value: lc.value > rc.value };
      case BinaryOperator.GE:
        return { kind: 'bool', value: lc.value >= rc.value };
      case BinaryOperator.EQ:
        return { kind: 'bool', value: lc.value === rc.value };
      case BinaryOperator.NE:
        return { kind: 'bool', value: lc.value !== rc.value };
      default:
        return undefined;
    }
  }
  if (lc.kind === 'bool' && rc.kind === 'bool') {
    switch (node.op) {
      case BinaryOperator.AND:
        return { kind: 'bool', value: lc.value && rc.value };
      case BinaryOperator.OR:
        return { kind: 'bool', value: lc.value || rc.value };
      case BinaryOperator.EQ:
        return { kind: 'bool', value: lc.value === rc.value };
      case BinaryOperator.NE:
        return { kind: 'bool', value: lc.value !== rc.value };
      default:
        return undefined;
    }
  }
  return undefined;
}

function isWhileGuaranteedToEnter(fn: IRFunction, loop: IRLoopStmt): boolean {
  if (loop.loopKind !== 'while') return false;

  const initMap = new Map<ValueId, ValueId>();
  for (const phi of loop.phis) {
    initMap.set(phi.id, phi.initVal);
  }

  const evalInitConst = (id: ValueId, depth = 0): ConstValue | undefined => {
    if (depth > 32) return undefined;
    const mapped = initMap.get(id) ?? id;
    const node = fn.values.get(mapped);
    if (!node) return undefined;
    if (node.kind === 'Const') return node.value;
    if (node.kind === 'Unary') {
      const oc = evalInitConst(node.operand, depth + 1);
      if (!oc) return undefined;
      if (node.op === UnaryOperator.NOT && oc.kind === 'bool') {
        return { kind: 'bool', value: !oc.value };
      }
      if (node.op === UnaryOperator.NEGATE && oc.kind === 'int' && inVmIntRange(-oc.value)) {
        return { kind: 'int', value: -oc.value };
      }
      return undefined;
    }
    if (node.kind === 'Binary') {
      const lc = evalInitConst(node.left, depth + 1);
      const rc = evalInitConst(node.right, depth + 1);
      if (lc && rc) return evalBinaryConst(node, lc, rc);
    }
    return undefined;
  };

  const c = evalInitConst(loop.condition);
  return c?.kind === 'bool' && c.value === true;
}

function cloneExprWithSub(
  fn: IRFunction,
  rootId: ValueId,
  subMap: Map<ValueId, ValueId>,
  memo: Map<ValueId, ValueId>,
): ValueId | undefined {
  if (subMap.has(rootId)) return subMap.get(rootId)!;
  const cached = memo.get(rootId);
  if (cached !== undefined) return cached;

  const node = fn.values.get(rootId);
  if (!node) return rootId;

  const operands = getNodeOperands(node);
  if (operands.length === 0) {
    memo.set(rootId, rootId);
    return rootId;
  }

  let changed = false;
  const mappedOps: ValueId[] = [];
  for (const opId of operands) {
    const nextOp = cloneExprWithSub(fn, opId, subMap, memo);
    if (nextOp === undefined) return undefined;
    if (nextOp !== opId) changed = true;
    mappedOps.push(nextOp);
  }

  if (!changed) {
    memo.set(rootId, rootId);
    return rootId;
  }

  const newId = fn.nextValueId;
  let cloned: IRNode;
  switch (node.kind) {
    case 'Unary':
      cloned = { ...node, id: newId, operand: mappedOps[0] };
      break;
    case 'Binary':
      cloned = { ...node, id: newId, left: mappedOps[0], right: mappedOps[1] };
      break;
    case 'Cast':
      cloned = { ...node, id: newId, operand: mappedOps[0] };
      break;
    case 'Introspect':
      cloned = { ...node, id: newId, index: mappedOps[0] };
      break;
    case 'BuiltinCall':
      cloned = { ...node, id: newId, args: mappedOps };
      break;
    default:
      // Bail out on multi-output / exotic nodes to preserve SSA invariants
      return undefined;
  }

  fn.nextValueId += 1;
  fn.values.set(newId, cloned);
  memo.set(rootId, newId);
  return newId;
}

function convertGuaranteedWhileToDoWhile(fn: IRFunction): boolean {
  let changed = false;

  const visitBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        visitBlock(stmt.thenBlock);
        if (stmt.elseBlock) visitBlock(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        visitBlock(stmt.body);
        if (isWhileGuaranteedToEnter(fn, stmt)) {
          const subMap = new Map<ValueId, ValueId>();
          for (const phi of stmt.phis) {
            subMap.set(phi.id, phi.nextVal);
          }
          const rewritten = cloneExprWithSub(fn, stmt.condition, subMap, new Map());
          if (rewritten !== undefined) {
            stmt.condition = rewritten;
            stmt.loopKind = 'doWhile';
            changed = true;
          }
        }
      }
    }
  };

  visitBlock(fn.body);
  return changed;
}

interface ConstStepMatch {
  base: ValueId;
  step: bigint;
}

function matchUnitStep(fn: IRFunction, id: ValueId): ConstStepMatch | undefined {
  const node = fn.values.get(id);
  if (!node || node.kind !== 'Binary' || !node.numeric) return undefined;
  const lc = fn.values.get(node.left);
  const rc = fn.values.get(node.right);
  if (node.op === BinaryOperator.PLUS) {
    if (rc?.kind === 'Const' && rc.value.kind === 'int' && (rc.value.value === 1n || rc.value.value === -1n)) {
      return { base: node.left, step: rc.value.value };
    }
    if (lc?.kind === 'Const' && lc.value.kind === 'int' && (lc.value.value === 1n || lc.value.value === -1n)) {
      return { base: node.right, step: lc.value.value };
    }
  } else if (node.op === BinaryOperator.MINUS) {
    if (rc?.kind === 'Const' && rc.value.kind === 'int' && (rc.value.value === 1n || rc.value.value === -1n)) {
      return { base: node.left, step: -rc.value.value };
    }
  }
  return undefined;
}

function isBoundedIntExpr(fn: IRFunction, id: ValueId, depth = 0): boolean {
  if (depth > 4) return false;
  const node = fn.values.get(id);
  if (!node) return false;
  if (node.kind === 'Const' && node.value.kind === 'int') {
    return inVmIntRange(node.value.value);
  }
  if (node.kind === 'Introspect' && node.index === undefined) {
    return (
      node.op === NullaryOperator.INPUT_COUNT ||
      node.op === NullaryOperator.OUTPUT_COUNT ||
      node.op === NullaryOperator.INPUT_INDEX ||
      node.op === NullaryOperator.VERSION ||
      node.op === NullaryOperator.LOCKTIME
    );
  }
  if (node.kind === 'Unary' && node.op === UnaryOperator.SIZE) {
    return true;
  }
  if (node.kind === 'Binary' && node.numeric && (node.op === BinaryOperator.PLUS || node.op === BinaryOperator.MINUS)) {
    return isBoundedIntExpr(fn, node.left, depth + 1) && isBoundedIntExpr(fn, node.right, depth + 1);
  }
  return false;
}

function isSafeToPreStepBeforeLoop(fn: IRFunction, initVal: ValueId, step: bigint): boolean {
  const node = fn.values.get(initVal);
  if (!node) return false;
  if (node.kind === 'Const' && node.value.kind === 'int') {
    return inVmIntRange(node.value.value + step);
  }
  if (node.kind === 'Introspect' && node.index === undefined) {
    // Transaction counts and active input index are small non-negative integers (<< 2^31)
    return (
      node.op === NullaryOperator.INPUT_COUNT ||
      node.op === NullaryOperator.OUTPUT_COUNT ||
      node.op === NullaryOperator.INPUT_INDEX
    );
  }
  return false;
}

function findUnconditionalStepInExpr(
  fn: IRFunction,
  exprId: ValueId,
  targetBase: ValueId,
  targetStep: bigint,
  visited = new Set<ValueId>(),
): ValueId | undefined {
  if (visited.has(exprId)) return undefined;
  visited.add(exprId);
  const m = matchUnitStep(fn, exprId);
  if (m && m.base === targetBase && m.step === targetStep) {
    return exprId;
  }
  const node = fn.values.get(exprId);
  if (!node) return undefined;
  if (node.kind === 'Binary' && (node.op === BinaryOperator.AND || node.op === BinaryOperator.OR)) {
    // Only descend into left operand of short-circuiting boolean operators
    return findUnconditionalStepInExpr(fn, node.left, targetBase, targetStep, visited);
  }
  for (const opId of getNodeOperands(node)) {
    const found = findUnconditionalStepInExpr(fn, opId, targetBase, targetStep, visited);
    if (found !== undefined) return found;
  }
  return undefined;
}

function countDirectNodeReferences(fn: IRFunction, targetId: ValueId): number {
  let count = 0;
  for (const node of fn.values.values()) {
    for (const opId of getNodeOperands(node)) {
      if (opId === targetId) count += 1;
    }
  }
  const visitBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          if (stmt.condition === targetId) count += 1;
          break;
        case 'TimeCheck':
        case 'KeepAlive':
          if (stmt.value === targetId) count += 1;
          break;
        case 'ParamSizeCheck':
          if (stmt.param === targetId) count += 1;
          break;
        case 'Log':
          for (const a of stmt.args) {
            if (a.kind === 'value' && a.value === targetId) count += 1;
          }
          break;
        case 'UserCallStmt':
          for (const a of stmt.args) {
            if (a === targetId) count += 1;
          }
          break;
        case 'Return':
          for (const v of stmt.values) {
            if (v === targetId) count += 1;
          }
          break;
        case 'Branch':
          if (stmt.condition === targetId) count += 1;
          visitBlock(stmt.thenBlock);
          if (stmt.elseBlock) visitBlock(stmt.elseBlock);
          for (const p of stmt.phis) {
            if (p.thenVal === targetId) count += 1;
            if (p.elseVal === targetId) count += 1;
          }
          break;
        case 'Loop':
          for (const h of stmt.hoisted) {
            if (h === targetId) count += 1;
          }
          for (const p of stmt.phis) {
            if (p.initVal === targetId) count += 1;
            if (p.nextVal === targetId) count += 1;
          }
          if (stmt.condition === targetId) count += 1;
          visitBlock(stmt.body);
          break;
      }
    }
  };
  visitBlock(fn.body);
  return count;
}

function addIntStepNode(fn: IRFunction, base: ValueId, step: bigint, location?: IRNode['location']): ValueId {
  const constId = fn.nextValueId;
  fn.nextValueId += 1;
  const absStep = step < 0n ? -step : step;
  fn.values.set(constId, {
    id: constId,
    kind: 'Const',
    type: PrimitiveType.INT,
    value: { kind: 'int', value: absStep },
    location,
  });

  const binId = fn.nextValueId;
  fn.nextValueId += 1;
  fn.values.set(binId, {
    id: binId,
    kind: 'Binary',
    type: PrimitiveType.INT,
    op: step < 0n ? BinaryOperator.MINUS : BinaryOperator.PLUS,
    left: base,
    right: constId,
    numeric: true,
    location,
  });
  return binId;
}

function replaceValueRefsInSubtree(
  fn: IRFunction,
  loop: IRLoopStmt,
  oldId: ValueId,
  newId: ValueId,
  skipNodeIds: Set<ValueId>,
  targetPhi: IRLoopPhi,
): void {
  const rw = (id: ValueId): ValueId => (id === oldId ? newId : id);

  // Collect all IR value nodes reachable from loop body, condition, and phis
  const reachable = new Set<ValueId>();
  const markExpr = (id: ValueId): void => {
    if (reachable.has(id)) return;
    reachable.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) markExpr(opId);
  };
  const markBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          markExpr(stmt.condition);
          break;
        case 'TimeCheck':
        case 'KeepAlive':
          markExpr(stmt.value);
          break;
        case 'ParamSizeCheck':
          markExpr(stmt.param);
          break;
        case 'Log':
          for (const a of stmt.args) {
            if (a.kind === 'value') markExpr(a.value);
          }
          break;
        case 'UserCallStmt':
          for (const a of stmt.args) markExpr(a);
          break;
        case 'Return':
          for (const v of stmt.values) markExpr(v);
          break;
        case 'Branch':
          markExpr(stmt.condition);
          markBlock(stmt.thenBlock);
          if (stmt.elseBlock) markBlock(stmt.elseBlock);
          for (const p of stmt.phis) {
            markExpr(p.thenVal);
            markExpr(p.elseVal);
          }
          break;
        case 'Loop':
          for (const h of stmt.hoisted) markExpr(h);
          for (const p of stmt.phis) {
            markExpr(p.initVal);
            markExpr(p.nextVal);
          }
          markExpr(stmt.condition);
          markBlock(stmt.body);
          break;
      }
    }
  };

  markBlock(loop.body);
  markExpr(loop.condition);
  for (const p of loop.phis) markExpr(p.nextVal);

  for (const id of reachable) {
    if (skipNodeIds.has(id)) continue;
    const node = fn.values.get(id);
    if (!node) continue;
    switch (node.kind) {
      case 'Introspect':
        if (node.index !== undefined) node.index = rw(node.index);
        break;
      case 'Unary':
        node.operand = rw(node.operand);
        break;
      case 'Binary':
        node.left = rw(node.left);
        node.right = rw(node.right);
        break;
      case 'Cast':
        node.operand = rw(node.operand);
        break;
      case 'Split':
        node.input = rw(node.input);
        node.index = rw(node.index);
        break;
      case 'SplitPart':
        node.split = rw(node.split);
        break;
      case 'BuiltinCall':
        node.args = node.args.map(rw);
        break;
      case 'MultiSig':
        node.sigs = node.sigs.map(rw);
        node.pubkeys = node.pubkeys.map(rw);
        break;
      case 'UserCall':
        node.args = node.args.map(rw);
        break;
      case 'CallPart':
        node.call = rw(node.call);
        break;
      case 'LockingBytecode':
        if (node.arg !== undefined) node.arg = rw(node.arg);
        if (node.chunks !== undefined) node.chunks = node.chunks.map(rw);
        break;
      default:
        break;
    }
  }

  const rewriteBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          stmt.condition = rw(stmt.condition);
          break;
        case 'TimeCheck':
        case 'KeepAlive':
          stmt.value = rw(stmt.value);
          break;
        case 'ParamSizeCheck':
          stmt.param = rw(stmt.param);
          break;
        case 'Log':
          for (const a of stmt.args) {
            if (a.kind === 'value') a.value = rw(a.value);
          }
          break;
        case 'UserCallStmt':
          stmt.args = stmt.args.map(rw);
          break;
        case 'Return':
          stmt.values = stmt.values.map(rw);
          break;
        case 'Branch':
          stmt.condition = rw(stmt.condition);
          rewriteBlock(stmt.thenBlock);
          if (stmt.elseBlock) rewriteBlock(stmt.elseBlock);
          for (const p of stmt.phis) {
            p.thenVal = rw(p.thenVal);
            p.elseVal = rw(p.elseVal);
          }
          break;
        case 'Loop':
          stmt.hoisted = stmt.hoisted.map(rw);
          for (const p of stmt.phis) {
            p.initVal = rw(p.initVal);
            p.nextVal = rw(p.nextVal);
          }
          stmt.condition = rw(stmt.condition);
          rewriteBlock(stmt.body);
          break;
      }
    }
  };

  rewriteBlock(loop.body);
  loop.condition = rw(loop.condition);
  for (const p of loop.phis) {
    if (p !== targetPhi) {
      p.nextVal = rw(p.nextVal);
    }
  }
}

/**
 * Do-While Pre-Step Induction Variable Rotation:
 * When a `do..while` loop pre-steps a phi at the top (`i' = i +/- 1`), never reads the
 * original `i` elsewhere, and also computes `i' +/- 1` unconditionally in `condition`,
 * rotate the phi by one step (`init' = init +/- 1`) so the body uses the rotated phi
 * directly and the condition's `i_rot +/- 1` fuses with the back-edge update!
 */
function rotatePreSteppedDoWhilePhis(fn: IRFunction): boolean {
  let changed = false;

  const visitBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        visitBlock(stmt.thenBlock);
        if (stmt.elseBlock) visitBlock(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        visitBlock(stmt.body);
        if (stmt.loopKind !== 'doWhile') continue;

        for (const phi of stmt.phis) {
          const stepMatch = matchUnitStep(fn, phi.nextVal);
          if (!stepMatch || stepMatch.base !== phi.id) continue;

          // `phi.id` must be referenced ONLY by `phi.nextVal`
          if (countDirectNodeReferences(fn, phi.id) !== 1) continue;

          // Must be safe to pre-step `phi.initVal` before the loop
          if (!isSafeToPreStepBeforeLoop(fn, phi.initVal, stepMatch.step)) continue;

          // Profitable & exit-overflow-safe iff `stmt.condition` unconditionally computes
          // the exact same step on `phi.nextVal`!
          const condStepId = findUnconditionalStepInExpr(fn, stmt.condition, phi.nextVal, stepMatch.step);
          if (condStepId === undefined) continue;

          const oldNextVal = phi.nextVal;
          const oldExitId = phi.exitId;
          const phiNode = fn.values.get(phi.id);
          const loc = phiNode?.location ?? stmt.location;

          // 1. Pre-step initial value before loop
          const initRotId = addIntStepNode(fn, phi.initVal, stepMatch.step, loc);

          // 2. Replace uses of `oldNextVal` inside loop with `phi.id`
          //    (skip `oldNextVal` itself so we don't create a cycle in the dead node)
          replaceValueRefsInSubtree(fn, stmt, oldNextVal, phi.id, new Set([oldNextVal]), phi);

          // 3. `condStepId` now computes `phi.id + step` directly — reuse it as `phi.nextVal`!
          phi.initVal = initRotId;
          phi.nextVal = condStepId;

          // 4. Create new loopExit phi for the rotated exit value, and redefine `oldExitId`
          //    as `rotExitId - step` so all post-loop uses stay exact!
          const oldExitNode = fn.values.get(oldExitId);
          const rotExitId = fn.nextValueId;
          fn.nextValueId += 1;
          fn.values.set(rotExitId, {
            id: rotExitId,
            kind: 'Phi',
            type: oldExitNode?.type ?? PrimitiveType.INT,
            varName: phi.varName,
            phiKind: 'loopExit',
            location: oldExitNode?.location ?? loc,
          });
          phi.exitId = rotExitId;

          const absStep = stepMatch.step < 0n ? -stepMatch.step : stepMatch.step;
          const invConstId = fn.nextValueId;
          fn.nextValueId += 1;
          fn.values.set(invConstId, {
            id: invConstId,
            kind: 'Const',
            type: PrimitiveType.INT,
            value: { kind: 'int', value: absStep },
            location: loc,
          });
          fn.values.set(oldExitId, {
            id: oldExitId,
            kind: 'Binary',
            type: PrimitiveType.INT,
            op: stepMatch.step < 0n ? BinaryOperator.PLUS : BinaryOperator.MINUS,
            left: rotExitId,
            right: invConstId,
            numeric: true,
            location: loc,
          });

          changed = true;
        }
      }
    }
  };

  visitBlock(fn.body);
  return changed;
}

/**
 * Absorbs a redundant inverse unit offset on a `while` loop's initial phi value:
 *   initVal = base + k, cond = (phi <cmp> C), nextVal = phi - k, exitId dead
 * where `base` was produced by subtracting `k` (so `base + k` cannot overflow) and
 * `phi` is only read in `cond` and `nextVal`.
 * Eliminates the pre-loop `OP_1ADD`/`OP_1SUB` by shifting the condition constant to `C - k`.
 */
function absorbWhileInitOffset(fn: IRFunction): boolean {
  // Collect loopExit phis whose loop step is known (so inverting that step cannot overflow)
  const exitPhiStep = new Map<ValueId, bigint>();
  const collectExitSteps = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        collectExitSteps(stmt.thenBlock);
        if (stmt.elseBlock) collectExitSteps(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        if (stmt.loopKind === 'doWhile') {
          for (const p of stmt.phis) {
            const m = matchUnitStep(fn, p.nextVal);
            if (m && m.base === p.id && isBoundedIntExpr(fn, p.initVal)) {
              exitPhiStep.set(p.exitId, m.step);
            }
          }
        }
        collectExitSteps(stmt.body);
      }
    }
  };
  collectExitSteps(fn.body);

  let changed = false;

  const visitBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        visitBlock(stmt.thenBlock);
        if (stmt.elseBlock) visitBlock(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        visitBlock(stmt.body);
        if (stmt.loopKind !== 'while') continue;

        for (const phi of stmt.phis) {
          // Exit value must be dead
          if (countDirectNodeReferences(fn, phi.exitId) !== 0) continue;

          // initVal = base + k, nextVal = phi.id - k
          const initStep = matchUnitStep(fn, phi.initVal);
          if (!initStep) continue;
          const nextStep = matchUnitStep(fn, phi.nextVal);
          if (!nextStep || nextStep.base !== phi.id || nextStep.step !== -initStep.step) continue;

          // Ensure `base + k` cannot overflow (base was stepped by `-k` in a preceding loop)
          if (exitPhiStep.get(initStep.base) !== -initStep.step) continue;

          // Condition must be a direct numeric comparison between `phi.id` and an int constant
          const condNode = fn.values.get(stmt.condition);
          if (!condNode || condNode.kind !== 'Binary' || !condNode.numeric) continue;
          const isCmp =
            condNode.op === BinaryOperator.LT ||
            condNode.op === BinaryOperator.LE ||
            condNode.op === BinaryOperator.GT ||
            condNode.op === BinaryOperator.GE ||
            condNode.op === BinaryOperator.EQ ||
            condNode.op === BinaryOperator.NE;
          if (!isCmp) continue;

          let constSide: 'left' | 'right' | undefined;
          let constVal: bigint | undefined;
          if (condNode.left === phi.id) {
            const rn = fn.values.get(condNode.right);
            if (rn?.kind === 'Const' && rn.value.kind === 'int') {
              constSide = 'right';
              constVal = rn.value.value;
            }
          } else if (condNode.right === phi.id) {
            const ln = fn.values.get(condNode.left);
            if (ln?.kind === 'Const' && ln.value.kind === 'int') {
              constSide = 'left';
              constVal = ln.value.value;
            }
          }
          if (!constSide || constVal === undefined) continue;

          const shiftedConst = constVal - initStep.step;
          if (!inVmIntRange(shiftedConst)) continue;

          // `phi.id` must be referenced ONLY by `stmt.condition` and `phi.nextVal` (2 refs total)
          if (countDirectNodeReferences(fn, phi.id) !== 2) continue;

          const oldNextVal = phi.nextVal;
          const newConstId = fn.nextValueId;
          fn.nextValueId += 1;
          fn.values.set(newConstId, {
            id: newConstId,
            kind: 'Const',
            type: PrimitiveType.INT,
            value: { kind: 'int', value: shiftedConst },
            location: condNode.location,
          });
          const newCondId = fn.nextValueId;
          fn.nextValueId += 1;
          fn.values.set(newCondId, {
            ...condNode,
            id: newCondId,
            left: constSide === 'left' ? newConstId : phi.id,
            right: constSide === 'right' ? newConstId : phi.id,
          });

          const newNextVal = addIntStepNode(fn, phi.id, nextStep.step, fn.values.get(phi.id)?.location);

          // Replace uses of oldNextVal in body & other phis with `phi.id`
          replaceValueRefsInSubtree(fn, stmt, oldNextVal, phi.id, new Set([oldNextVal, newNextVal, newCondId]), phi);
          phi.initVal = initStep.base;
          phi.nextVal = newNextVal;
          stmt.condition = newCondId;
          changed = true;
        }
      }
    }
  };

  visitBlock(fn.body);
  return changed;
}

export function runLoopTransforms(fn: IRFunction): boolean {
  const c1 = convertGuaranteedWhileToDoWhile(fn);
  const c2 = rotatePreSteppedDoWhilePhis(fn);
  const c3 = c2 ? absorbWhileInitOffset(fn) : false;
  return c1 || c2 || c3;
}
