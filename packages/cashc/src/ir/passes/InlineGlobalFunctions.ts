import {
  constByteSize,
  getNodeOperands,
  IRBlock,
  IRBranchPhi,
  IRContract,
  IRFunction,
  IRLoopPhi,
  IRNode,
  IRStatement,
  isDeeplyTotal,
  isLocallyTotal,
  replaceNodeOperands,
  ValueId,
} from '../CashIR.js';

/**
 * IR-Level Global Function Inlining Pass.
 *
 * Inlines non-recursive, non-asm global helpers directly at the SSA IR level
 * before final caller optimisation. This unlocks cross-boundary constant folding,
 * CSE, split-chain fusion, dead tuple-element elision, final-require verify
 * elimination, and zero-overhead stack scheduling (eliminating ABI argument
 * marshalling and `OP_DEFINE`/`OP_INVOKE` runtime opCost).
 */
export function inlineGlobalFunctions(
  contract: IRContract,
  rewriteValues: (fn: IRFunction, remap: Map<ValueId, ValueId>) => void,
  optimizeFn: (fn: IRFunction) => IRFunction,
): void {
  if (contract.globalFunctions.length === 0) return;

  for (let iter = 0; iter < 6; iter += 1) {
    const callCounts = countReachableGlobalCalls(contract);
    const fnByName = new Map<string, IRFunction>(contract.globalFunctions.map((g) => [g.name, g]));

    const eligible = new Set<string>();
    for (const g of contract.globalFunctions) {
      if (isEligibleForIRInlining(g, callCounts.get(g.name) ?? 0)) {
        eligible.add(g.name);
      }
    }
    if (eligible.size === 0) break;

    let anyChanged = false;

    // Inline into global functions first (bottom-up propagation), then contract arms
    for (let i = 0; i < contract.globalFunctions.length; i += 1) {
      const fn = contract.globalFunctions[i];
      if (inlineIntoFunction(fn, fnByName, eligible, callCounts, rewriteValues)) {
        contract.globalFunctions[i] = optimizeFn(fn);
        anyChanged = true;
      }
    }
    for (let i = 0; i < contract.functions.length; i += 1) {
      const fn = contract.functions[i];
      if (inlineIntoFunction(fn, fnByName, eligible, callCounts, rewriteValues)) {
        contract.functions[i] = optimizeFn(fn);
        anyChanged = true;
      }
    }

    if (!anyChanged) break;
  }
}

function countReachableGlobalCalls(contract: IRContract): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (name: string): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };

  const scanFn = (fn: IRFunction): void => {
    const visitedNodes = new Set<ValueId>();
    const visitExpr = (id: ValueId): void => {
      if (visitedNodes.has(id)) return;
      visitedNodes.add(id);
      const node = fn.values.get(id);
      if (!node) return;
      if (node.kind === 'UserCall') bump(node.fnName);
      for (const opId of getNodeOperands(node)) visitExpr(opId);
    };
    const visitBlock = (block: IRBlock): void => {
      for (const s of block.statements) {
        switch (s.kind) {
          case 'Require':
            visitExpr(s.condition);
            break;
          case 'TimeCheck':
            visitExpr(s.value);
            break;
          case 'KeepAlive':
            visitExpr(s.value);
            break;
          case 'ParamSizeCheck':
            visitExpr(s.param);
            break;
          case 'Log':
            for (const a of s.args) {
              if (a.kind === 'value') visitExpr(a.value);
            }
            break;
          case 'UserCallStmt':
            bump(s.fnName);
            for (const a of s.args) visitExpr(a);
            break;
          case 'Return':
            for (const v of s.values) visitExpr(v);
            break;
          case 'Branch':
            visitExpr(s.condition);
            visitBlock(s.thenBlock);
            if (s.elseBlock) visitBlock(s.elseBlock);
            for (const p of s.phis) {
              visitExpr(p.thenVal);
              visitExpr(p.elseVal);
            }
            break;
          case 'Loop':
            for (const h of s.hoisted) visitExpr(h);
            for (const p of s.phis) {
              visitExpr(p.initVal);
              visitExpr(p.nextVal);
            }
            visitExpr(s.condition);
            visitBlock(s.body);
            break;
        }
      }
    };
    visitBlock(fn.body);
  };

  for (const g of contract.globalFunctions) scanFn(g);
  for (const f of contract.functions) scanFn(f);
  return counts;
}

function hasNestedReturn(block: IRBlock): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Return') return true;
    if (s.kind === 'Branch') {
      if (hasNestedReturn(s.thenBlock) || (s.elseBlock && hasNestedReturn(s.elseBlock))) return true;
    } else if (s.kind === 'Loop') {
      if (hasNestedReturn(s.body)) return true;
    }
  }
  return false;
}

function hasTopLevelNestedReturn(fn: IRFunction): boolean {
  for (let i = 0; i < fn.body.statements.length; i += 1) {
    const s = fn.body.statements[i];
    if (s.kind === 'Return' && i !== fn.body.statements.length - 1) return true;
    if (s.kind === 'Branch') {
      if (hasNestedReturn(s.thenBlock) || (s.elseBlock && hasNestedReturn(s.elseBlock))) return true;
    } else if (s.kind === 'Loop') {
      if (hasNestedReturn(s.body)) return true;
    }
  }
  return false;
}

function hasLogStmt(block: IRBlock): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Log') return true;
    if (s.kind === 'Branch') {
      if (hasLogStmt(s.thenBlock) || (s.elseBlock && hasLogStmt(s.elseBlock))) return true;
    } else if (s.kind === 'Loop') {
      if (hasLogStmt(s.body)) return true;
    }
  }
  return false;
}

function estimateNodeBytes(node: IRNode): number {
  switch (node.kind) {
    case 'Param':
    case 'Phi':
      return 0;
    case 'Const':
      return constByteSize(node.value);
    case 'Introspect':
      return 1;
    case 'Unary':
      return 1;
    case 'Cast':
      return node.isUnsafe ? 0 : 1;
    case 'Binary':
      return 1;
    case 'Split':
      return 1;
    case 'SplitPart':
      return 0;
    case 'BuiltinCall':
      return 1;
    case 'MultiSig':
      return 4;
    case 'UserCall':
      return 2;
    case 'CallPart':
      return 0;
    case 'LockingBytecode':
      return 7;
  }
}

function estimateFunctionBytes(fn: IRFunction): number {
  const seen = new Set<ValueId>();
  let total = 0;

  const visitExpr = (id: ValueId): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    total += estimateNodeBytes(node);
    for (const opId of getNodeOperands(node)) visitExpr(opId);
  };

  const visitBlock = (block: IRBlock): void => {
    for (const s of block.statements) {
      switch (s.kind) {
        case 'Require':
          total += 1;
          visitExpr(s.condition);
          break;
        case 'TimeCheck':
          total += 2;
          visitExpr(s.value);
          break;
        case 'ParamSizeCheck':
          total += 3;
          visitExpr(s.param);
          break;
        case 'KeepAlive':
          visitExpr(s.value);
          break;
        case 'Log':
          for (const a of s.args) {
            if (a.kind === 'value') visitExpr(a.value);
          }
          break;
        case 'UserCallStmt':
          total += 2;
          for (const a of s.args) visitExpr(a);
          break;
        case 'Return':
          for (const v of s.values) visitExpr(v);
          break;
        case 'Branch':
          total += 3;
          visitExpr(s.condition);
          visitBlock(s.thenBlock);
          if (s.elseBlock) visitBlock(s.elseBlock);
          for (const p of s.phis) {
            visitExpr(p.thenVal);
            visitExpr(p.elseVal);
          }
          break;
        case 'Loop':
          total += 8;
          for (const h of s.hoisted) visitExpr(h);
          for (const p of s.phis) {
            visitExpr(p.initVal);
            visitExpr(p.nextVal);
          }
          visitExpr(s.condition);
          visitBlock(s.body);
          break;
      }
    }
  };

  visitBlock(fn.body);
  return total;
}

function hasUnusedParam(fn: IRFunction): boolean {
  const uses = collectParamUseCounts(fn);
  for (const pId of fn.entryStack) {
    if ((uses.get(pId) ?? 0) === 0) return true;
  }
  return false;
}

function hasLoopStmt(block: IRBlock): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Loop') return true;
    if (s.kind === 'Branch') {
      if (hasLoopStmt(s.thenBlock) || (s.elseBlock && hasLoopStmt(s.elseBlock))) return true;
    }
  }
  return false;
}

function hasBranchStmt(block: IRBlock): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Branch') return true;
    if (s.kind === 'Loop' && hasBranchStmt(s.body)) return true;
  }
  return false;
}

function isEligibleForIRInlining(g: IRFunction, calls: number): boolean {
  if (calls <= 0) return false;
  if (g.isRecursive || g.asmBody !== undefined) return false;
  if (g.name.startsWith('__cashir_outline_')) return false;
  if (hasTopLevelNestedReturn(g)) return false;

  const stmts = g.body.statements;
  const estBytes = estimateFunctionBytes(g);

  // 1. Single-statement Return helpers:
  //    - Multi-return tuple helpers (eliminates ABI tuple marshalling, swap/step, dead elements)
  //    - Helpers with unused parameters (unlocks dead-argument elimination)
  if (stmts.length === 1 && stmts[0].kind === 'Return') {
    const retCount = stmts[0].values.length;
    const withinBudget = calls === 1 || (calls - 1) * estBytes <= 4 + calls * 2;
    if (!withinBudget) return false;
    if (retCount >= 2) return true;
    if (hasUnusedParam(g)) return true;
    return false;
  }

  // 2. Single-call void helpers containing Branch (e.g. guard helpers: avoids stack isolation
  //    overhead + enables tail-require elimination and outer dead-drop sharing)
  if (calls === 1 && (g.returnCount ?? 0) === 0 && hasBranchStmt(g.body) && !hasLogStmt(g.body)) {
    return true;
  }

  // 3. Single-call value-returning helpers containing Loop (avoids extra call-frame setup)
  if (calls === 1 && (g.returnCount ?? 0) >= 1 && hasLoopStmt(g.body) && !hasLogStmt(g.body)) {
    return true;
  }

  return false;
}

function collectParamUseCounts(fn: IRFunction): Map<ValueId, number> {
  const counts = new Map<ValueId, number>();
  const visited = new Set<ValueId>();

  const visitExpr = (id: ValueId): void => {
    const node = fn.values.get(id);
    if (!node) return;
    if (node.kind === 'Param') {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      return;
    }
    if (visited.has(id)) return;
    visited.add(id);
    for (const opId of getNodeOperands(node)) visitExpr(opId);
  };

  const visitBlock = (block: IRBlock): void => {
    for (const s of block.statements) {
      switch (s.kind) {
        case 'Require':
          visitExpr(s.condition);
          break;
        case 'TimeCheck':
          visitExpr(s.value);
          break;
        case 'ParamSizeCheck':
          visitExpr(s.param);
          break;
        case 'KeepAlive':
          visitExpr(s.value);
          break;
        case 'Log':
          for (const a of s.args) {
            if (a.kind === 'value') visitExpr(a.value);
          }
          break;
        case 'UserCallStmt':
          for (const a of s.args) visitExpr(a);
          break;
        case 'Return':
          for (const v of s.values) visitExpr(v);
          break;
        case 'Branch':
          visitExpr(s.condition);
          visitBlock(s.thenBlock);
          if (s.elseBlock) visitBlock(s.elseBlock);
          for (const p of s.phis) {
            visitExpr(p.thenVal);
            visitExpr(p.elseVal);
          }
          break;
        case 'Loop':
          for (const h of s.hoisted) visitExpr(h);
          for (const p of s.phis) {
            visitExpr(p.initVal);
            visitExpr(p.nextVal);
          }
          visitExpr(s.condition);
          visitBlock(s.body);
          break;
      }
    }
  };

  visitBlock(fn.body);
  return counts;
}

function collectExprUsedIds(fn: IRFunction, rootId: ValueId, out: Set<ValueId>): void {
  if (out.has(rootId)) return;
  out.add(rootId);
  const node = fn.values.get(rootId);
  if (!node) return;
  for (const opId of getNodeOperands(node)) {
    collectExprUsedIds(fn, opId, out);
  }
}

function collectStmtDirectExprIds(stmt: IRStatement): ValueId[] {
  switch (stmt.kind) {
    case 'Require':
      return [stmt.condition];
    case 'TimeCheck':
      return [stmt.value];
    case 'ParamSizeCheck':
      return [stmt.param];
    case 'KeepAlive':
      return [stmt.value];
    case 'Log':
      return stmt.args
        .filter((a): a is { kind: 'value'; value: ValueId; type: string } => a.kind === 'value')
        .map((a) => a.value);
    case 'UserCallStmt':
      return stmt.args;
    case 'Return':
      return stmt.values;
    case 'Branch':
      return [stmt.condition];
    case 'Loop':
      return [];
  }
}

function collectAllReachableIds(fn: IRFunction): Set<ValueId> {
  const out = new Set<ValueId>();
  const visitBlock = (block: IRBlock): void => {
    for (const s of block.statements) {
      for (const id of collectStmtDirectExprIds(s)) collectExprUsedIds(fn, id, out);
      if (s.kind === 'Branch') {
        visitBlock(s.thenBlock);
        if (s.elseBlock) visitBlock(s.elseBlock);
        for (const p of s.phis) {
          collectExprUsedIds(fn, p.thenVal, out);
          collectExprUsedIds(fn, p.elseVal, out);
        }
      } else if (s.kind === 'Loop') {
        for (const h of s.hoisted) collectExprUsedIds(fn, h, out);
        for (const p of s.phis) {
          collectExprUsedIds(fn, p.initVal, out);
          collectExprUsedIds(fn, p.nextVal, out);
        }
        collectExprUsedIds(fn, s.condition, out);
        visitBlock(s.body);
      }
    }
  };
  visitBlock(fn.body);
  return out;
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

function cloneCalleeIntoCaller(
  caller: IRFunction,
  callee: IRFunction,
  args: ValueId[],
  callLocation: IRStatement['location'],
  stmtsToClone: IRStatement[],
): { cloneMap: Map<ValueId, ValueId>; clonedStmts: IRStatement[]; unusedArgKeepAlives: IRStatement[] } {
  const cloneMap = new Map<ValueId, ValueId>();
  const paramUses = collectParamUseCounts(callee);
  const unusedArgKeepAlives: IRStatement[] = [];

  // entryStack is top-to-bottom: [param[n-1], ..., param[0]]
  const argCount = args.length;
  for (let i = 0; i < argCount; i += 1) {
    const paramId = callee.entryStack[argCount - 1 - i];
    const argId = args[i];
    cloneMap.set(paramId, argId);
    if ((paramUses.get(paramId) ?? 0) === 0 && !isDeeplyTotal(caller.values, argId)) {
      unusedArgKeepAlives.push({
        kind: 'KeepAlive',
        value: argId,
        location: callLocation,
      });
    }
  }

  const cloneExpr = (origId: ValueId): ValueId => {
    const existing = cloneMap.get(origId);
    if (existing !== undefined) return existing;
    const orig = callee.values.get(origId);
    if (!orig) {
      throw new Error(`CashIR internal error: missing node #${origId} while inlining '${callee.name}'`);
    }
    const newId = caller.nextValueId;
    caller.nextValueId += 1;
    const mapped = replaceNodeOperands(orig, cloneExpr);
    caller.values.set(newId, { ...mapped, id: newId });
    cloneMap.set(origId, newId);
    return newId;
  };

  const allocPhiNode = (origPhiId: ValueId): ValueId => {
    const existing = cloneMap.get(origPhiId);
    if (existing !== undefined) return existing;
    const orig = callee.values.get(origPhiId);
    if (!orig || orig.kind !== 'Phi') {
      throw new Error(`CashIR internal error: expected Phi node #${origPhiId} while inlining '${callee.name}'`);
    }
    const newId = caller.nextValueId;
    caller.nextValueId += 1;
    caller.values.set(newId, { ...orig, id: newId });
    cloneMap.set(origPhiId, newId);
    return newId;
  };

  const cloneBlock = (block: IRBlock): IRBlock => ({
    statements: block.statements.map(cloneStmt),
  });

  const cloneStmt = (stmt: IRStatement): IRStatement => {
    switch (stmt.kind) {
      case 'Require':
        return {
          kind: 'Require',
          condition: cloneExpr(stmt.condition),
          message: stmt.message,
          location: stmt.location ?? callLocation,
        };
      case 'TimeCheck':
        return {
          kind: 'TimeCheck',
          timeOp: stmt.timeOp,
          value: cloneExpr(stmt.value),
          isGuard: stmt.isGuard,
          message: stmt.message,
          location: stmt.location ?? callLocation,
        };
      case 'ParamSizeCheck':
        return {
          kind: 'ParamSizeCheck',
          param: cloneExpr(stmt.param),
          bound: stmt.bound,
          location: stmt.location ?? callLocation,
        };
      case 'KeepAlive':
        return {
          kind: 'KeepAlive',
          value: cloneExpr(stmt.value),
          location: stmt.location ?? callLocation,
        };
      case 'Log':
        return {
          kind: 'Log',
          args: stmt.args.map((a) => (a.kind === 'literal' ? { ...a } : { ...a, value: cloneExpr(a.value) })),
          location: stmt.location ?? callLocation,
        };
      case 'UserCallStmt':
        return {
          kind: 'UserCallStmt',
          fnName: stmt.fnName,
          args: stmt.args.map(cloneExpr),
          location: stmt.location ?? callLocation,
        };
      case 'Return':
        return {
          kind: 'Return',
          values: stmt.values.map(cloneExpr),
          location: stmt.location ?? callLocation,
        };
      case 'Branch': {
        const condition = cloneExpr(stmt.condition);
        const thenBlock = cloneBlock(stmt.thenBlock);
        const elseBlock = stmt.elseBlock ? cloneBlock(stmt.elseBlock) : undefined;
        const phis: IRBranchPhi[] = stmt.phis.map((p) => {
          const newPhiId = allocPhiNode(p.id);
          return {
            id: newPhiId,
            varName: p.varName,
            thenVal: cloneExpr(p.thenVal),
            elseVal: cloneExpr(p.elseVal),
          };
        });
        return {
          kind: 'Branch',
          condition,
          thenBlock,
          elseBlock,
          phis,
          location: stmt.location ?? callLocation,
          ifLocation: stmt.ifLocation,
          elseLocation: stmt.elseLocation,
          endLocation: stmt.endLocation,
        };
      }
      case 'Loop': {
        const hoisted = stmt.hoisted.map(cloneExpr);
        const initVals = stmt.phis.map((p) => cloneExpr(p.initVal));
        const newPhiIds = stmt.phis.map((p) => ({
          id: allocPhiNode(p.id),
          exitId: allocPhiNode(p.exitId),
        }));
        const condition = cloneExpr(stmt.condition);
        const body = cloneBlock(stmt.body);
        const phis: IRLoopPhi[] = stmt.phis.map((p, idx) => ({
          id: newPhiIds[idx].id,
          exitId: newPhiIds[idx].exitId,
          varName: p.varName,
          initVal: initVals[idx],
          nextVal: cloneExpr(p.nextVal),
        }));
        return {
          kind: 'Loop',
          loopKind: stmt.loopKind,
          phis,
          condition,
          body,
          hoisted,
          location: stmt.location ?? callLocation,
          condEndLocation: stmt.condEndLocation,
          bodyLocation: stmt.bodyLocation,
          bodyEndLocation: stmt.bodyEndLocation,
          endLocation: stmt.endLocation,
        };
      }
    }
  };

  const clonedStmts = stmtsToClone.map(cloneStmt);
  return { cloneMap, clonedStmts, unusedArgKeepAlives };
}

function isSubstitutedExprDeeplyTotal(
  calleeValues: Map<ValueId, IRNode>,
  id: ValueId,
  paramToArg: Map<ValueId, ValueId>,
  callerValues: Map<ValueId, IRNode>,
  visited = new Set<ValueId>(),
): boolean {
  if (visited.has(id)) return true;
  visited.add(id);
  const mappedArg = paramToArg.get(id);
  if (mappedArg !== undefined) {
    return isDeeplyTotal(callerValues, mappedArg);
  }
  const node = calleeValues.get(id);
  if (!node) return false;
  if (!isLocallyTotal(calleeValues, node)) return false;
  for (const opId of getNodeOperands(node)) {
    if (!isSubstitutedExprDeeplyTotal(calleeValues, opId, paramToArg, callerValues, visited)) return false;
  }
  return true;
}

function inlineIntoFunction(
  caller: IRFunction,
  fnByName: Map<string, IRFunction>,
  eligible: Set<string>,
  callCounts: Map<string, number>,
  rewriteValues: (fn: IRFunction, remap: Map<ValueId, ValueId>) => void,
): boolean {
  let changed = false;
  const remap = new Map<ValueId, ValueId>();

  // 1. Inline void UserCallStmt calls anywhere in caller's blocks
  const inlineStmtsInBlock = (block: IRBlock): void => {
    const newStmts: IRStatement[] = [];
    for (const stmt of block.statements) {
      if (stmt.kind === 'UserCallStmt' && eligible.has(stmt.fnName)) {
        const callee = fnByName.get(stmt.fnName);
        if (
          callee &&
          callee.name !== caller.name &&
          (callee.returnCount ?? 0) === 0 &&
          callee.entryStack.length === stmt.args.length &&
          callee.body.statements.every((s) => s.kind !== 'Return') &&
          (!hasBranchStmt(callee.body) || block.statements.length >= 2)
        ) {
          const { clonedStmts, unusedArgKeepAlives } = cloneCalleeIntoCaller(
            caller,
            callee,
            stmt.args,
            stmt.location,
            callee.body.statements,
          );
          newStmts.push(...unusedArgKeepAlives, ...clonedStmts);
          changed = true;
          continue;
        }
      }
      if (stmt.kind === 'Branch') {
        inlineStmtsInBlock(stmt.thenBlock);
        if (stmt.elseBlock) inlineStmtsInBlock(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        inlineStmtsInBlock(stmt.body);
      }
      newStmts.push(stmt);
    }
    block.statements = newStmts;
  };
  inlineStmtsInBlock(caller.body);

  // 2. Inline pure single-statement Return UserCall expressions (1-return OR multi-return)
  const reachable = collectAllReachableIds(caller);

  // Index live CallPart nodes per UserCall id
  const callPartsByCall = new Map<ValueId, Array<{ part: number; partId: ValueId }>>();
  for (const id of reachable) {
    const n = caller.values.get(id);
    if (n?.kind === 'CallPart') {
      const list = callPartsByCall.get(n.call) ?? [];
      list.push({ part: n.part, partId: id });
      callPartsByCall.set(n.call, list);
    }
  }

  for (const id of reachable) {
    const node = caller.values.get(id);
    if (!node || node.kind !== 'UserCall') continue;
    if (!eligible.has(node.fnName)) continue;
    const callee = fnByName.get(node.fnName);
    if (!callee || callee.name === caller.name) continue;
    if (callee.entryStack.length !== node.args.length) continue;

    const stmts = callee.body.statements;
    if (stmts.length !== 1 || stmts[0].kind !== 'Return') continue;
    const retVals = stmts[0].values;
    if (retVals.length !== node.returnTypes.length) continue;

    // Verify unused parameters are deeply total (cannot silently drop trapping arg)
    const paramUses = collectParamUseCounts(callee);
    const paramToArg = new Map<ValueId, ValueId>();
    let safe = true;
    for (let i = 0; i < node.args.length; i += 1) {
      const paramId = callee.entryStack[node.args.length - 1 - i];
      const argId = node.args[i];
      paramToArg.set(paramId, argId);
      const uses = paramUses.get(paramId) ?? 0;
      if (uses === 0 && !isDeeplyTotal(caller.values, argId)) {
        safe = false;
        break;
      }
      if (uses > 1 && exprContainsImpureCall(caller.values, argId)) {
        safe = false;
        break;
      }
    }
    if (!safe) continue;

    // For multi-return calls, verify any omitted CallPart return value is deeply total
    // AFTER substituting caller arguments (cannot silently drop a trapping caller arg!)
    if (retVals.length > 1) {
      const usedParts = new Set((callPartsByCall.get(id) ?? []).map((p) => p.part));
      if (usedParts.size === 0) continue;
      for (let p = 0; p < retVals.length; p += 1) {
        if (!usedParts.has(p) && !isSubstitutedExprDeeplyTotal(callee.values, retVals[p], paramToArg, caller.values)) {
          safe = false;
          break;
        }
      }
      if (!safe) continue;
    }

    // Clone return expression DAG into caller
    const { cloneMap } = cloneCalleeIntoCaller(caller, callee, node.args, node.location, []);
    const cloneExpr = (origId: ValueId): ValueId => {
      const existing = cloneMap.get(origId);
      if (existing !== undefined) return existing;
      const orig = callee.values.get(origId);
      if (!orig) {
        throw new Error(`CashIR internal error: missing node #${origId} in '${callee.name}'`);
      }
      const newId = caller.nextValueId;
      caller.nextValueId += 1;
      const mapped = replaceNodeOperands(orig, cloneExpr);
      caller.values.set(newId, { ...mapped, id: newId });
      cloneMap.set(origId, newId);
      return newId;
    };

    const clonedRets = retVals.map(cloneExpr);
    if (clonedRets.length === 1) {
      remap.set(id, clonedRets[0]);
    } else {
      for (const { part, partId } of callPartsByCall.get(id) ?? []) {
        if (part < clonedRets.length) {
          remap.set(partId, clonedRets[part]);
        }
      }
    }
    changed = true;
  }

  if (remap.size > 0) {
    rewriteValues(caller, remap);
    remap.clear();
  }

  // 3. Inline single-call multi-statement value-returning helpers (e.g. [Branch, Return])
  // when their call node is unconditionally evaluated at a single statement position in a block
  // and the callee has no Log statements (so statement hoisting cannot reorder logs).
  const inlineMultiStmtCallsInBlock = (block: IRBlock): void => {
    const newStmts: IRStatement[] = [];
    for (let sIdx = 0; sIdx < block.statements.length; sIdx += 1) {
      const stmt = block.statements[sIdx];

      // Find any single-call multi-stmt UserCall directly evaluated in this statement's expression
      if (stmt.kind !== 'Loop') {
        const directExprIds = collectStmtDirectExprIds(stmt);
        const stmtUsed = new Set<ValueId>();
        for (const eid of directExprIds) collectExprUsedIds(caller, eid, stmtUsed);

        // Collect all IDs used in OTHER statements earlier/elsewhere (only safe if not used inside a Loop or before sIdx)
        for (const uid of stmtUsed) {
          const node = caller.values.get(uid);
          if (!node || node.kind !== 'UserCall') continue;
          if (!eligible.has(node.fnName) || (callCounts.get(node.fnName) ?? 0) !== 1) continue;
          const callee = fnByName.get(node.fnName);
          if (!callee || callee.name === caller.name) continue;
          if (callee.entryStack.length !== node.args.length) continue;
          const cStmts = callee.body.statements;
          if (cStmts.length < 2) continue;
          const lastStmt = cStmts[cStmts.length - 1];
          if (lastStmt.kind !== 'Return' || lastStmt.values.length !== node.returnTypes.length) continue;
          if (hasLogStmt(callee.body)) continue;

          // Ensure args do not contain impure calls if reused
          const paramUses = collectParamUseCounts(callee);
          let argSafe = true;
          for (let i = 0; i < node.args.length; i += 1) {
            const pId = callee.entryStack[node.args.length - 1 - i];
            if ((paramUses.get(pId) ?? 0) > 1 && exprContainsImpureCall(caller.values, node.args[i])) {
              argSafe = false;
              break;
            }
          }
          if (!argSafe) continue;

          // Ensure uid (and its CallParts) are NOT referenced outside statements[sIdx..] of this block
          const usedOutside = new Set<ValueId>();
          collectIdsOutsideBlockTail(caller, block, sIdx, usedOutside);
          const partIds = new Set<ValueId>([uid]);
          for (const [vid, vn] of caller.values) {
            if (vn.kind === 'CallPart' && vn.call === uid) partIds.add(vid);
          }
          let escapes = false;
          for (const pid of partIds) {
            if (usedOutside.has(pid)) {
              escapes = true;
              break;
            }
          }
          if (escapes) continue;

          // Clone prelude statements (everything before final Return) + final Return values
          const prelude = cStmts.slice(0, -1);
          const { cloneMap, clonedStmts, unusedArgKeepAlives } = cloneCalleeIntoCaller(
            caller,
            callee,
            node.args,
            node.location,
            prelude,
          );
          const cloneRet = (origId: ValueId): ValueId => {
            const existing = cloneMap.get(origId);
            if (existing !== undefined) return existing;
            const orig = callee.values.get(origId)!;
            const newId = caller.nextValueId;
            caller.nextValueId += 1;
            const mapped = replaceNodeOperands(orig, cloneRet);
            caller.values.set(newId, { ...mapped, id: newId });
            cloneMap.set(origId, newId);
            return newId;
          };
          const clonedRets = lastStmt.values.map(cloneRet);

          // Emit KeepAlive for any omitted multi-return element that isn't deeply total
          if (clonedRets.length > 1) {
            const usedParts = new Set<number>();
            for (const [vid, vn] of caller.values) {
              if (vn.kind === 'CallPart' && vn.call === uid && collectAllReachableIds(caller).has(vid)) {
                usedParts.add(vn.part);
              }
            }
            for (let p = 0; p < clonedRets.length; p += 1) {
              if (!usedParts.has(p) && !isDeeplyTotal(caller.values, clonedRets[p])) {
                clonedStmts.push({ kind: 'KeepAlive', value: clonedRets[p], location: node.location });
              }
            }
          }

          newStmts.push(...unusedArgKeepAlives, ...clonedStmts);

          const localRemap = new Map<ValueId, ValueId>();
          if (clonedRets.length === 1) {
            localRemap.set(uid, clonedRets[0]);
          } else {
            for (const [vid, vn] of caller.values) {
              if (vn.kind === 'CallPart' && vn.call === uid && vn.part < clonedRets.length) {
                localRemap.set(vid, clonedRets[vn.part]);
              }
            }
          }
          rewriteValues(caller, localRemap);
          changed = true;
          // Break after inlining one call per stmt per iteration so next pass picks up nested ones cleanly
          break;
        }
      }

      if (stmt.kind === 'Branch') {
        inlineMultiStmtCallsInBlock(stmt.thenBlock);
        if (stmt.elseBlock) inlineMultiStmtCallsInBlock(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        inlineMultiStmtCallsInBlock(stmt.body);
      }
      newStmts.push(stmt);
    }
    block.statements = newStmts;
  };

  inlineMultiStmtCallsInBlock(caller.body);
  return changed;
}

function collectIdsOutsideBlockTail(fn: IRFunction, targetBlock: IRBlock, tailStartIdx: number, out: Set<ValueId>): void {
  const visitBlock = (block: IRBlock): void => {
    const limit = block === targetBlock ? tailStartIdx : block.statements.length;
    for (let i = 0; i < limit; i += 1) {
      const s = block.statements[i];
      for (const id of collectStmtDirectExprIds(s)) collectExprUsedIds(fn, id, out);
      if (s.kind === 'Branch') {
        visitBlock(s.thenBlock);
        if (s.elseBlock) visitBlock(s.elseBlock);
        for (const p of s.phis) {
          collectExprUsedIds(fn, p.thenVal, out);
          collectExprUsedIds(fn, p.elseVal, out);
        }
      } else if (s.kind === 'Loop') {
        for (const h of s.hoisted) collectExprUsedIds(fn, h, out);
        for (const p of s.phis) {
          collectExprUsedIds(fn, p.initVal, out);
          collectExprUsedIds(fn, p.nextVal, out);
        }
        collectExprUsedIds(fn, s.condition, out);
        visitBlock(s.body);
      }
    }
  };
  visitBlock(fn.body);
}
