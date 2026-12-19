import { binToHex } from '@bitauth/libauth';
import { BytesType } from '@cashscript/utils';
import { GlobalFunction } from '../../ast/Globals.js';
import { NullaryOperator } from '../../ast/Operator.js';
import {
  estimateReemitCost,
  getNodeOperands,
  IRBlock,
  IRContract,
  IRDispatchNode,
  IRFunction,
  IRNode,
  IRStatement,
  replaceNodeOperands,
  ValueId,
} from '../CashIR.js';

interface HoistableStmt {
  stmtIdx: number;
  key: string;
  estBytes: number;
  contractIndices: number[];
  isStrictPrefix: boolean;
  isPureNullaryOnly: boolean;
  hasMessage: boolean;
  seenMessagedBefore: boolean;
  isUserCall: boolean;
  hasImpureCall: boolean;
}

/**
 * Multi-Function Cross-Arm Prefix Hoisting & Dispatch-Tree Factoring.
 *
 * Hoists identical verification statements (`Require`, `TimeCheck`, side-effect-safe
 * `UserCallStmt`) shared across all arms of a dispatch group directly into the
 * multi-function dispatcher with ZERO `OP_DEFINE`/`OP_INVOKE` runtime op-cost overhead.
 *
 * Also supports recursive nested groups (hoisting shared prefixes inside `OP_ELSE` tails)
 * and profitable outlier-first grouping when a subset of `>= 2` arms shares a large prefix.
 */
export function factorDispatchArms(contract: IRContract, optimizeFn: (fn: IRFunction) => IRFunction): void {
  if (contract.functions.length < 2) return;

  const globalByName = new Map<string, IRFunction>(contract.globalFunctions.map((g) => [g.name, g]));
  const { safeGlobals, safeVoidGlobals } = computeSafeGlobals(contract.globalFunctions, globalByName);

  const allArmIndices = contract.functions.map((_, idx) => idx);
  let anyHoistedOrReordered = false;

  const buildPlan = (armIndices: number[], isRoot: boolean): IRDispatchNode => {
    if (armIndices.length === 1) {
      return { kind: 'leaf', armIndex: armIndices[0] };
    }

    // 1. Find common hoistable statements shared across ALL arms in `armIndices`
    const hoisted = findCommonHoistableStatements(contract, armIndices, globalByName, safeGlobals, safeVoidGlobals, isRoot);
    let prefixFn: IRFunction | undefined;
    let prefixContractIndices: number[] | undefined;

    if (hoisted.selected.length > 0) {
      const built = buildPrefixFunctionAndStripArms(contract, armIndices, hoisted.selected, optimizeFn);
      prefixFn = built.prefixFn;
      prefixContractIndices = built.contractIndices;
      anyHoistedOrReordered = true;
    }

    // 2. Choose which arm to test first in this dispatch group
    let testArmIdx = armIndices[0];
    if (armIndices.length >= 3) {
      const chosen = chooseBestTestArm(contract, armIndices, globalByName, safeGlobals, safeVoidGlobals);
      if (chosen !== testArmIdx) {
        testArmIdx = chosen;
        anyHoistedOrReordered = true;
      }
    }

    const rest = armIndices.filter((idx) => idx !== testArmIdx);
    const elseNode = buildPlan(rest, false);

    return {
      kind: 'group',
      ...(prefixFn ? { prefixFn, prefixContractIndices } : {}),
      testArmIndex: testArmIdx,
      elseNode,
    };
  };

  const plan = buildPlan(allArmIndices, true);
  if (anyHoistedOrReordered) {
    contract.dispatchPlan = plan;
  }
}

function computeSafeGlobals(
  globals: IRFunction[],
  globalByName: Map<string, IRFunction>,
): { safeGlobals: Set<string>; safeVoidGlobals: Set<string> } {
  const safeGlobals = new Set<string>();
  const safeVoidGlobals = new Set<string>();

  const checkBlock = (fn: IRFunction, block: IRBlock, visiting: Set<string>): boolean => {
    for (const s of block.statements) {
      if (s.kind === 'Log') return false;
      if (s.kind === 'Branch') {
        if (!checkExpr(fn, s.condition, visiting)) return false;
        if (!checkBlock(fn, s.thenBlock, visiting)) return false;
        if (s.elseBlock && !checkBlock(fn, s.elseBlock, visiting)) return false;
        for (const p of s.phis) {
          if (!checkExpr(fn, p.thenVal, visiting) || !checkExpr(fn, p.elseVal, visiting)) return false;
        }
      } else if (s.kind === 'Loop') {
        if (!checkExpr(fn, s.condition, visiting)) return false;
        for (const h of s.hoisted) {
          if (!checkExpr(fn, h, visiting)) return false;
        }
        for (const p of s.phis) {
          if (!checkExpr(fn, p.initVal, visiting) || !checkExpr(fn, p.nextVal, visiting)) return false;
        }
        if (!checkBlock(fn, s.body, visiting)) return false;
      } else if (s.kind === 'Require') {
        if (!checkExpr(fn, s.condition, visiting)) return false;
      } else if (s.kind === 'TimeCheck' || s.kind === 'KeepAlive') {
        if (!checkExpr(fn, s.value, visiting)) return false;
      } else if (s.kind === 'ParamSizeCheck') {
        if (!checkExpr(fn, s.param, visiting)) return false;
      } else if (s.kind === 'Return') {
        for (const v of s.values) {
          if (!checkExpr(fn, v, visiting)) return false;
        }
      } else if (s.kind === 'UserCallStmt') {
        if (s.fnName.startsWith('__cashir_outline_')) return false;
        if (visiting.has(s.fnName)) return false;
        const callee = globalByName.get(s.fnName);
        if (!callee || callee.isRecursive || callee.asmBody !== undefined) return false;
        visiting.add(s.fnName);
        const ok = checkBlock(callee, callee.body, visiting);
        visiting.delete(s.fnName);
        if (!ok) return false;
        for (const a of s.args) {
          if (!checkExpr(fn, a, visiting)) return false;
        }
      }
    }
    return true;
  };

  const checkExpr = (fn: IRFunction, id: ValueId, visiting: Set<string>, seen = new Set<ValueId>()): boolean => {
    if (seen.has(id)) return true;
    seen.add(id);
    const n = fn.values.get(id);
    if (!n) return false;
    if (n.kind === 'Introspect' && n.op === NullaryOperator.BYTECODE) return false;
    if (n.kind === 'MultiSig') return false;
    if (n.kind === 'BuiltinCall' && (n.fn === GlobalFunction.CHECKSIG || n.fn === GlobalFunction.CHECKMULTISIG)) {
      return false;
    }
    if (n.kind === 'UserCall') {
      if (n.fnName.startsWith('__cashir_outline_')) return false;
      if (visiting.has(n.fnName)) return false;
      const callee = globalByName.get(n.fnName);
      if (!callee || callee.isRecursive || callee.asmBody !== undefined) return false;
      visiting.add(n.fnName);
      const ok = checkBlock(callee, callee.body, visiting);
      visiting.delete(n.fnName);
      if (!ok) return false;
    }
    for (const op of getNodeOperands(n)) {
      if (!checkExpr(fn, op, visiting, seen)) return false;
    }
    return true;
  };

  for (const g of globals) {
    if (g.isRecursive || g.asmBody !== undefined) continue;
    if (g.name.startsWith('__cashir_outline_')) continue;
    if (checkBlock(g, g.body, new Set([g.name]))) {
      safeGlobals.add(g.name);
      if ((g.returnCount ?? 0) === 0) {
        safeVoidGlobals.add(g.name);
      }
    }
  }
  return { safeGlobals, safeVoidGlobals };
}

function exprHasLog(
  fn: IRFunction,
  id: ValueId,
  globalByName: Map<string, IRFunction>,
  visiting: Set<string>,
  seen = new Set<ValueId>(),
): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  const n = fn.values.get(id);
  if (!n) return false;
  if (n.kind === 'UserCall') {
    const callee = globalByName.get(n.fnName);
    if (!callee || callee.asmBody !== undefined) return true;
    if (!visiting.has(n.fnName)) {
      visiting.add(n.fnName);
      const has = blockHasLog(callee, callee.body, globalByName, visiting);
      visiting.delete(n.fnName);
      if (has) return true;
    }
  }
  for (const op of getNodeOperands(n)) {
    if (exprHasLog(fn, op, globalByName, visiting, seen)) return true;
  }
  return false;
}

function blockHasLog(
  fn: IRFunction,
  block: IRBlock,
  globalByName: Map<string, IRFunction>,
  visiting = new Set<string>(),
): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Log') return true;
    if (s.kind === 'Require') {
      if (exprHasLog(fn, s.condition, globalByName, visiting)) return true;
    } else if (s.kind === 'TimeCheck' || s.kind === 'KeepAlive') {
      if (exprHasLog(fn, s.value, globalByName, visiting)) return true;
    } else if (s.kind === 'ParamSizeCheck') {
      if (exprHasLog(fn, s.param, globalByName, visiting)) return true;
    } else if (s.kind === 'Return') {
      if (s.values.some((v) => exprHasLog(fn, v, globalByName, visiting))) return true;
    } else if (s.kind === 'UserCallStmt') {
      if (s.args.some((a) => exprHasLog(fn, a, globalByName, visiting))) return true;
      const callee = globalByName.get(s.fnName);
      if (!callee || callee.asmBody !== undefined) return true;
      if (!visiting.has(s.fnName)) {
        visiting.add(s.fnName);
        const has = blockHasLog(callee, callee.body, globalByName, visiting);
        visiting.delete(s.fnName);
        if (has) return true;
      }
    } else if (s.kind === 'Branch') {
      if (exprHasLog(fn, s.condition, globalByName, visiting)) return true;
      if (blockHasLog(fn, s.thenBlock, globalByName, visiting)) return true;
      if (s.elseBlock && blockHasLog(fn, s.elseBlock, globalByName, visiting)) return true;
      for (const p of s.phis) {
        if (exprHasLog(fn, p.thenVal, globalByName, visiting) || exprHasLog(fn, p.elseVal, globalByName, visiting)) {
          return true;
        }
      }
    } else if (s.kind === 'Loop') {
      if (exprHasLog(fn, s.condition, globalByName, visiting)) return true;
      if (s.hoisted.some((h) => exprHasLog(fn, h, globalByName, visiting))) return true;
      for (const p of s.phis) {
        if (exprHasLog(fn, p.initVal, globalByName, visiting) || exprHasLog(fn, p.nextVal, globalByName, visiting)) {
          return true;
        }
      }
      if (blockHasLog(fn, s.body, globalByName, visiting)) return true;
    }
  }
  return false;
}

function exprHasImpureCall(fn: IRFunction, id: ValueId, visited = new Set<ValueId>()): boolean {
  if (visited.has(id)) return false;
  visited.add(id);
  const n = fn.values.get(id);
  if (!n) return false;
  if (n.kind === 'UserCall' && !n.isPure) return true;
  for (const op of getNodeOperands(n)) {
    if (exprHasImpureCall(fn, op, visited)) return true;
  }
  return false;
}

function stmtHasNonEmptyMessage(stmt: IRStatement): boolean {
  return (stmt.kind === 'Require' || stmt.kind === 'TimeCheck') && stmt.message !== undefined && stmt.message.length > 0;
}

function stmtHasImpureCall(fn: IRFunction, stmt: IRStatement): boolean {
  switch (stmt.kind) {
    case 'Require':
      return exprHasImpureCall(fn, stmt.condition);
    case 'TimeCheck':
    case 'KeepAlive':
      return exprHasImpureCall(fn, stmt.value);
    case 'ParamSizeCheck':
      return exprHasImpureCall(fn, stmt.param);
    case 'Log':
      return stmt.args.some((a) => a.kind === 'value' && exprHasImpureCall(fn, a.value));
    case 'UserCallStmt':
      return true;
    case 'Return':
      return stmt.values.some((v) => exprHasImpureCall(fn, v));
    case 'Branch':
      return (
        exprHasImpureCall(fn, stmt.condition) ||
        stmt.thenBlock.statements.some((s) => stmtHasImpureCall(fn, s)) ||
        (stmt.elseBlock !== undefined && stmt.elseBlock.statements.some((s) => stmtHasImpureCall(fn, s))) ||
        stmt.phis.some((p) => exprHasImpureCall(fn, p.thenVal) || exprHasImpureCall(fn, p.elseVal))
      );
    case 'Loop':
      return (
        exprHasImpureCall(fn, stmt.condition) ||
        stmt.hoisted.some((h) => exprHasImpureCall(fn, h)) ||
        stmt.phis.some((p) => exprHasImpureCall(fn, p.initVal) || exprHasImpureCall(fn, p.nextVal)) ||
        stmt.body.statements.some((s) => stmtHasImpureCall(fn, s))
      );
  }
}

function blockHasMessageOrLogOrImpure(
  fn: IRFunction,
  block: IRBlock,
  globalByName: Map<string, IRFunction>,
  visiting = new Set<string>(),
): boolean {
  for (const s of block.statements) {
    if (s.kind === 'Log' || s.kind === 'UserCallStmt') return true;
    if (stmtHasNonEmptyMessage(s)) return true;
    if (stmtHasImpureCall(fn, s)) return true;
    if (s.kind === 'Branch') {
      if (blockHasMessageOrLogOrImpure(fn, s.thenBlock, globalByName, visiting)) return true;
      if (s.elseBlock && blockHasMessageOrLogOrImpure(fn, s.elseBlock, globalByName, visiting)) return true;
    } else if (s.kind === 'Loop') {
      if (blockHasMessageOrLogOrImpure(fn, s.body, globalByName, visiting)) return true;
    }
  }
  return blockHasLog(fn, block, globalByName, visiting);
}

function collectHoistableStatements(
  fn: IRFunction,
  globalByName: Map<string, IRFunction>,
  safeGlobals: Set<string>,
  safeVoidGlobals: Set<string>,
): HoistableStmt[] {
  const contractIdxById = new Map<ValueId, number>();
  fn.contractParams.forEach((id, idx) => contractIdxById.set(id, idx));

  const fnHasLog = blockHasLog(fn, fn.body, globalByName);
  const results: HoistableStmt[] = [];
  let seenBlocking = false;
  let seenMessaged = false;

  for (let i = 0; i < fn.body.statements.length; i += 1) {
    const stmt = fn.body.statements[i];
    if (stmt.kind === 'Log') break;
    if (stmt.kind === 'ParamSizeCheck' || stmt.kind === 'KeepAlive') {
      if (stmtHasImpureCall(fn, stmt)) seenBlocking = true;
      continue;
    }
    if (stmt.kind === 'Branch' || stmt.kind === 'Loop') {
      if (fnHasLog) break;
      if (
        (stmt.kind === 'Branch' &&
          (blockHasMessageOrLogOrImpure(fn, stmt.thenBlock, globalByName) ||
            (stmt.elseBlock !== undefined && blockHasMessageOrLogOrImpure(fn, stmt.elseBlock, globalByName)))) ||
        (stmt.kind === 'Loop' && blockHasMessageOrLogOrImpure(fn, stmt.body, globalByName))
      ) {
        seenMessaged = true;
      }
      seenBlocking = true;
      continue;
    }
    if (stmt.kind === 'Return') break;

    const canon = canonicalizeHoistableStmt(fn, stmt, contractIdxById, safeGlobals, safeVoidGlobals);
    const hasMsg = stmtHasNonEmptyMessage(stmt);

    if (canon) {
      results.push({
        stmtIdx: i,
        key: canon.key,
        estBytes: canon.estBytes,
        contractIndices: canon.contractIndices,
        isStrictPrefix: !seenBlocking,
        isPureNullaryOnly: canon.isPureNullaryOnly,
        hasMessage: hasMsg,
        seenMessagedBefore: seenMessaged,
        isUserCall: stmt.kind === 'UserCallStmt',
        hasImpureCall: canon.hasImpureCall,
      });
    }

    if (hasMsg || stmt.kind === 'UserCallStmt' || (canon && canon.hasImpureCall)) seenMessaged = true;
    if (!canon) seenBlocking = true;
  }

  return results;
}

function canonicalizeHoistableStmt(
  fn: IRFunction,
  stmt: IRStatement,
  contractIdxById: Map<ValueId, number>,
  safeGlobals: Set<string>,
  safeVoidGlobals: Set<string>,
):
  | { key: string; estBytes: number; contractIndices: number[]; isPureNullaryOnly: boolean; hasImpureCall: boolean }
  | undefined {
  const usedContractIndices = new Set<number>();
  let unsafe = false;
  let pureNullaryOnly = true;
  let hasImpureCall = false;

  const encodeExpr = (id: ValueId): string => {
    const node = fn.values.get(id);
    if (!node) {
      unsafe = true;
      return '?';
    }
    switch (node.kind) {
      case 'Param': {
        const cIdx = contractIdxById.get(id);
        if (cIdx === undefined) {
          unsafe = true;
          return '?';
        }
        usedContractIndices.add(cIdx);
        pureNullaryOnly = false;
        return `C${cIdx}`;
      }
      case 'Phi':
      case 'MultiSig':
        unsafe = true;
        return '?';
      case 'Const':
        if (node.value.kind === 'int') return `Ci:${node.value.value}`;
        if (node.value.kind === 'bool') return `Cb:${node.value.value}`;
        return `Cx:${binToHex(node.value.value)}`;
      case 'Introspect':
        if (node.op === NullaryOperator.BYTECODE) {
          unsafe = true;
          return '?';
        }
        if (node.index !== undefined) {
          pureNullaryOnly = false;
          return `I:${node.op}(${encodeExpr(node.index)})`;
        }
        return `I:${node.op}()`;
      case 'Unary':
        return `U:${node.op}(${encodeExpr(node.operand)})`;
      case 'Cast':
        return `K:${node.from.toString()}:${node.to.toString()}:${node.isUnsafe}(${encodeExpr(node.operand)})`;
      case 'Binary':
        return `B:${node.op}:${node.numeric}(${encodeExpr(node.left)},${encodeExpr(node.right)})`;
      case 'Split':
        pureNullaryOnly = false;
        return `S(${encodeExpr(node.input)},${encodeExpr(node.index)})`;
      case 'SplitPart':
        pureNullaryOnly = false;
        return `SP:${node.part}(${encodeExpr(node.split)})`;
      case 'BuiltinCall':
        if (node.fn === GlobalFunction.CHECKSIG || node.fn === GlobalFunction.CHECKMULTISIG) {
          unsafe = true;
          return '?';
        }
        return `F:${node.fn}(${node.args.map(encodeExpr).join(',')})`;
      case 'UserCall':
        if (!safeGlobals.has(node.fnName)) {
          unsafe = true;
          return '?';
        }
        if (!node.isPure) {
          hasImpureCall = true;
          if (node.args.length > 0) pureNullaryOnly = false;
        }
        return `UC:${node.fnName}(${node.args.map(encodeExpr).join(',')})`;
      case 'CallPart':
        return `CP:${node.part}(${encodeExpr(node.call)})`;
      case 'LockingBytecode':
        return `L:${node.className}(${node.arg !== undefined ? encodeExpr(node.arg) : (node.chunks ?? []).map(encodeExpr).join(',')})`;
    }
  };

  if (stmt.kind === 'Require') {
    const expr = encodeExpr(stmt.condition);
    if (unsafe) return undefined;
    return {
      key: `REQ:${expr}#${stmt.message ?? ''}`,
      estBytes: estimateReemitCost(stmt.condition, fn.values) + 1,
      contractIndices: [...usedContractIndices].sort((a, b) => a - b),
      isPureNullaryOnly: pureNullaryOnly,
      hasImpureCall,
    };
  }
  if (stmt.kind === 'TimeCheck') {
    const expr = encodeExpr(stmt.value);
    if (unsafe) return undefined;
    return {
      key: `TIME:${stmt.timeOp}:${stmt.isGuard}:${expr}#${stmt.message ?? ''}`,
      estBytes: estimateReemitCost(stmt.value, fn.values) + 2,
      contractIndices: [...usedContractIndices].sort((a, b) => a - b),
      isPureNullaryOnly: pureNullaryOnly,
      hasImpureCall,
    };
  }
  if (stmt.kind === 'UserCallStmt') {
    if (!safeVoidGlobals.has(stmt.fnName)) return undefined;
    const argsStr = stmt.args.map(encodeExpr).join(',');
    if (unsafe) return undefined;
    const argsBytes = stmt.args.reduce((sum, a) => sum + estimateReemitCost(a, fn.values), 0);
    return {
      key: `CALL:${stmt.fnName}(${argsStr})`,
      estBytes: argsBytes + 8,
      contractIndices: [...usedContractIndices].sort((a, b) => a - b),
      isPureNullaryOnly: false,
      hasImpureCall: true,
    };
  }
  return undefined;
}

interface SelectedHoistItem {
  key: string;
  estBytes: number;
  contractIndices: number[];
  isUserCall: boolean;
  stmtIndicesByArm: Map<number, number>;
}

function findCommonHoistableStatements(
  contract: IRContract,
  armIndices: number[],
  globalByName: Map<string, IRFunction>,
  safeGlobals: Set<string>,
  safeVoidGlobals: Set<string>,
  isRoot: boolean,
): { selected: SelectedHoistItem[]; savedBytes: number } {
  const perArm = new Map<number, HoistableStmt[]>();
  const perArmByKey = new Map<number, Map<string, HoistableStmt>>();

  for (const armIdx of armIndices) {
    const list = collectHoistableStatements(contract.functions[armIdx], globalByName, safeGlobals, safeVoidGlobals);
    perArm.set(armIdx, list);
    const byKey = new Map<string, HoistableStmt>();
    for (const item of list) {
      if (!byKey.has(item.key)) byKey.set(item.key, item);
    }
    perArmByKey.set(armIdx, byKey);
  }

  // Greedily pick statements in armIndices[0]'s order that appear in ALL arms.
  // Maintain per-arm prefix frontier so hoisting a prefix statement exposes the next statement!
  const hoistedIdxSets = new Map<number, Set<number>>(armIndices.map((a) => [a, new Set()]));
  const selected: SelectedHoistItem[] = [];

  const canHoistInArm = (armIdx: number, item: HoistableStmt): boolean => {
    const fn = contract.functions[armIdx];
    const hoistedSet = hoistedIdxSets.get(armIdx)!;

    // Never hoist the very last remaining statement of an arm (preserves final-verify elimination)
    if (fn.body.statements.length - hoistedSet.size <= 1) return false;

    // Check every unhoisted statement before item.stmtIdx
    let isLeadingNow = true;
    let blockedByEarlier = false;
    for (let j = 0; j < item.stmtIdx; j += 1) {
      if (hoistedSet.has(j)) continue;
      const prev = fn.body.statements[j];
      if (prev.kind === 'ParamSizeCheck' || prev.kind === 'KeepAlive') {
        if (stmtHasImpureCall(fn, prev)) {
          isLeadingNow = false;
          blockedByEarlier = true;
          break;
        }
        continue;
      }
      isLeadingNow = false;
      if (
        prev.kind === 'Log' ||
        prev.kind === 'UserCallStmt' ||
        prev.kind === 'Return' ||
        stmtHasNonEmptyMessage(prev) ||
        stmtHasImpureCall(fn, prev) ||
        (prev.kind === 'Branch' &&
          (blockHasMessageOrLogOrImpure(fn, prev.thenBlock, globalByName) ||
            (prev.elseBlock !== undefined && blockHasMessageOrLogOrImpure(fn, prev.elseBlock, globalByName)))) ||
        (prev.kind === 'Loop' && blockHasMessageOrLogOrImpure(fn, prev.body, globalByName))
      ) {
        blockedByEarlier = true;
        break;
      }
    }

    if (isLeadingNow) return true;

    // Non-leading hoist must NEVER overtake an earlier messaged require, Log, UserCallStmt,
    // or impure UserCall, nor hoist a messaged/impure statement past earlier failing checks.
    if (item.isUserCall || item.hasImpureCall || item.hasMessage || item.seenMessagedBefore || blockedByEarlier) {
      return false;
    }
    return !blockHasLog(fn, fn.body, globalByName);
  };

  const firstArmList = perArm.get(armIndices[0])!;
  for (const cand of firstArmList) {
    const stmtIndicesByArm = new Map<number, number>();
    let allPresentAndSafe = true;

    for (const armIdx of armIndices) {
      const match = perArmByKey.get(armIdx)!.get(cand.key);
      if (!match || !canHoistInArm(armIdx, match)) {
        allPresentAndSafe = false;
        break;
      }
      stmtIndicesByArm.set(armIdx, match.stmtIdx);
    }

    if (!allPresentAndSafe) continue;

    selected.push({
      key: cand.key,
      estBytes: cand.estBytes,
      contractIndices: cand.contractIndices,
      isUserCall: cand.isUserCall,
      stmtIndicesByArm,
    });
    for (const [armIdx, sIdx] of stmtIndicesByArm) {
      hoistedIdxSets.get(armIdx)!.add(sIdx);
    }
  }

  if (selected.length === 0) return { selected: [], savedBytes: 0 };

  const totalEstBytes = selected.reduce((sum, s) => sum + s.estBytes, 0);
  const savedBytes = (armIndices.length - 1) * totalEstBytes;
  const usesContractParams = selected.some((s) => s.contractIndices.length > 0);
  const hasUserCall = selected.some((s) => s.isUserCall);

  // Nested groups referencing contract params incur minor stack access overhead beneath selector;
  // require clear net savings (>= 6B) or a UserCallStmt (which can eliminate OP_DEFINE).
  if (!isRoot && usesContractParams && !hasUserCall && savedBytes < 6) {
    return { selected: [], savedBytes: 0 };
  }
  if (savedBytes < 2 && !hasUserCall) {
    return { selected: [], savedBytes: 0 };
  }

  return { selected, savedBytes };
}

function chooseBestTestArm(
  contract: IRContract,
  armIndices: number[],
  globalByName: Map<string, IRFunction>,
  safeGlobals: Set<string>,
  safeVoidGlobals: Set<string>,
): number {
  const defaultArm = armIndices[0];
  const defaultElse = armIndices.slice(1);
  const defaultSavings = findCommonHoistableStatements(
    contract,
    defaultElse,
    globalByName,
    safeGlobals,
    safeVoidGlobals,
    false,
  ).savedBytes;

  let bestArm = defaultArm;
  let bestSavings = defaultSavings;

  // 1-step lookahead: check if peeling off an outlier arm leaves a strongly sharing (N-1)-arm group
  for (let i = 1; i < armIndices.length; i += 1) {
    const candArm = armIndices[i];
    const rest = armIndices.filter((idx) => idx !== candArm);
    const restSavings = findCommonHoistableStatements(
      contract,
      rest,
      globalByName,
      safeGlobals,
      safeVoidGlobals,
      false,
    ).savedBytes;
    if (restSavings >= bestSavings + 15) {
      bestSavings = restSavings;
      bestArm = candArm;
    }
  }
  if (bestArm !== defaultArm) return bestArm;

  // 2-step lookahead for 4-arm contracts: if a pair {a, b} shares a large prefix (>= 15B)
  // and default order splits them, peel off an outlier outside {a, b} first.
  if (armIndices.length === 4 && defaultSavings < 15) {
    let bestPairSavings = 14;
    let bestPair: [number, number] | undefined;
    for (let i = 0; i < armIndices.length; i += 1) {
      for (let j = i + 1; j < armIndices.length; j += 1) {
        const pair = [armIndices[i], armIndices[j]];
        const s = findCommonHoistableStatements(
          contract,
          pair,
          globalByName,
          safeGlobals,
          safeVoidGlobals,
          false,
        ).savedBytes;
        if (s > bestPairSavings) {
          bestPairSavings = s;
          bestPair = [armIndices[i], armIndices[j]];
        }
      }
    }
    if (bestPair) {
      const outlier = armIndices.find((idx) => idx !== bestPair![0] && idx !== bestPair![1]);
      if (outlier !== undefined) return outlier;
    }
  }

  return bestArm;
}

function buildPrefixFunctionAndStripArms(
  contract: IRContract,
  armIndices: number[],
  selected: SelectedHoistItem[],
  optimizeFn: (fn: IRFunction) => IRFunction,
): { prefixFn: IRFunction; contractIndices: number[] } {
  const templateArmIdx = armIndices[0];
  const templateFn = contract.functions[templateArmIdx];

  // Collect all contract parameter indices referenced by the hoisted statements (in contract param order)
  const usedContractIdxSet = new Set<number>();
  for (const item of selected) {
    for (const cIdx of item.contractIndices) usedContractIdxSet.add(cIdx);
  }
  const contractIndices = [...usedContractIdxSet].sort((a, b) => a - b);

  const prefixValues = new Map<ValueId, IRNode>();
  let nextId = 0;
  const cloneMap = new Map<ValueId, ValueId>();
  const entryStack: ValueId[] = [];
  const contractParams: ValueId[] = [];

  for (const cIdx of contractIndices) {
    const origParamId = templateFn.contractParams[cIdx];
    const origParamNode = templateFn.values.get(origParamId);
    const paramMeta = contract.contractParams[cIdx];
    const newParamId = nextId++;
    prefixValues.set(newParamId, {
      id: newParamId,
      kind: 'Param',
      type: origParamNode?.type ?? paramMeta?.type ?? new BytesType(),
      paramName: paramMeta?.name ?? `c${cIdx}`,
      paramRole: 'contract',
      entryIndex: entryStack.length,
      name: paramMeta?.name ?? `c${cIdx}`,
      location: paramMeta?.location,
    });
    entryStack.push(newParamId);
    contractParams.push(newParamId);
    cloneMap.set(origParamId, newParamId);
  }

  const cloneExpr = (origId: ValueId): ValueId => {
    const existing = cloneMap.get(origId);
    if (existing !== undefined) return existing;
    const orig = templateFn.values.get(origId)!;
    const newId = nextId++;
    const mapped = replaceNodeOperands(orig, cloneExpr);
    prefixValues.set(newId, { ...mapped, id: newId });
    cloneMap.set(origId, newId);
    return newId;
  };

  const prefixStmts: IRStatement[] = [];
  for (const item of selected) {
    const sIdx = item.stmtIndicesByArm.get(templateArmIdx)!;
    const origStmt = templateFn.body.statements[sIdx];
    if (origStmt.kind === 'Require') {
      prefixStmts.push({
        kind: 'Require',
        condition: cloneExpr(origStmt.condition),
        message: origStmt.message,
        location: origStmt.location,
      });
    } else if (origStmt.kind === 'TimeCheck') {
      prefixStmts.push({
        kind: 'TimeCheck',
        timeOp: origStmt.timeOp,
        value: cloneExpr(origStmt.value),
        isGuard: origStmt.isGuard,
        message: origStmt.message,
        location: origStmt.location,
      });
    } else if (origStmt.kind === 'UserCallStmt') {
      prefixStmts.push({
        kind: 'UserCallStmt',
        fnName: origStmt.fnName,
        args: origStmt.args.map(cloneExpr),
        location: origStmt.location,
      });
    }
  }

  const prefixFn = optimizeFn({
    name: `__cashir_dispatch_prefix_${armIndices.join('_')}`,
    isGlobal: false,
    returnCount: 0,
    location: prefixStmts[0]?.location ?? contract.location,
    endLocation: prefixStmts.at(-1)?.location ?? contract.endLocation,
    entryStack,
    contractParams,
    functionParams: [],
    body: { statements: prefixStmts },
    values: prefixValues,
    nextValueId: nextId,
    materializedHints: new Set(),
  });

  // Strip the hoisted statements from each arm in `armIndices` and re-optimize each arm
  for (const armIdx of armIndices) {
    const fn = contract.functions[armIdx];
    const removeSet = new Set<number>();
    for (const item of selected) {
      removeSet.add(item.stmtIndicesByArm.get(armIdx)!);
    }
    fn.body.statements = fn.body.statements.filter((_, idx) => !removeSet.has(idx));
    contract.functions[armIdx] = optimizeFn(fn);
  }

  return { prefixFn, contractIndices };
}
