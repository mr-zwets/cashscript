import { binToHex, flattenBinArray, padMinimallyEncodedVmNumber } from '@bitauth/libauth';
import { BytesType, decodeIntFromFixedBytes, encodeInt, PrimitiveType, TupleType } from '@cashscript/utils';
import { Class, GlobalFunction } from '../ast/Globals.js';
import { BinaryOperator, NullaryOperator, UnaryOperator } from '../ast/Operator.js';
import { compileCast } from '../generation/utils.js';
import { optimizeBranches } from './passes/branchOptimizations.js';
import { propagateDominatingFacts } from './passes/dominatingFacts.js';
import { factorBranches } from './passes/FactorBranches.js';
import { factorDispatchArms } from './passes/FactorDispatchArms.js';
import { inlineGlobalFunctions } from './passes/InlineGlobalFunctions.js';
import { runLazyBranchSinking } from './passes/lazyBranchSinking.js';
import { scheduleLoopBodyRequires } from './passes/LoopBodySchedule.js';
import { runLoopTransforms } from './passes/LoopTransform.js';
import { simplifySliceCats } from './passes/sliceCatSimplify.js';
import {
  computeUseCounts,
  constByteSize,
  ConstValue,
  encodeConstValue,
  estimateReemitCost,
  flippedComparisonOp,
  getNodeOperands,
  IRBinaryNode,
  IRBlock,
  IRContract,
  IRFunction,
  IRLoopStmt,
  IRNode,
  IRStatement,
  isCheapReemit,
  isCommutativeBinaryOp,
  isLocallyTotal,
  producesValidVmNumber,
  replaceNodeOperands,
  ValueId,
} from './CashIR.js';

const MAX_STACK_ITEM_SIZE = 10000;

function inVmIntRange(v: bigint): boolean {
  return encodeInt(v).byteLength <= MAX_STACK_ITEM_SIZE;
}

export interface OptimizeIROptions {
  /**
   * Allow automatic cross-arm `OP_DEFINE` outlining that trades extra runtime opCost
   * (`OP_DEFINE` + `OP_INVOKE`) for smaller contract byte size. Defaults to `false`.
   */
  allowOutlineCostOverhead?: boolean;
}

export function optimizeIRContract(contract: IRContract, options: OptimizeIROptions = {}): IRContract {
  // First optimize contract functions, then propagate call-site integer byte-length bounds
  // into non-recursive global helpers so overflow-safe arithmetic simplifications apply inside them.
  const globalFunctions = contract.globalFunctions.map((g) => optimizeIRFunction(g));
  const functions = contract.functions.map((f) => optimizeIRFunction(f));
  const result: IRContract = {
    ...contract,
    globalFunctions,
    functions,
  };

  if (result.globalFunctions.length > 0) {
    inlineGlobalFunctions(result, rewriteFunctionValues, optimizeIRFunction);
    const paramBounds = computeGlobalParamMaxIntBytes(result);
    if (paramBounds.size > 0) {
      for (let i = 0; i < result.globalFunctions.length; i += 1) {
        const g = result.globalFunctions[i];
        const gBounds = paramBounds.get(g.name);
        if (gBounds && gBounds.size > 0) {
          result.globalFunctions[i] = optimizeIRFunction(g, gBounds);
        }
      }
    }
  }

  // Zero-cost cross-arm prefix hoisting & dispatch-tree factoring (no OP_DEFINE/OP_INVOKE overhead!)
  if (result.functions.length >= 2) {
    factorDispatchArms(result, optimizeIRFunction);
  }

  // Automatic cross-arm OP_DEFINE outlining (opt-in because OP_DEFINE + OP_INVOKE adds runtime opCost)
  if (options.allowOutlineCostOverhead && result.functions.length >= 2) {
    outlineSharedArmStatements(result);
  }

  return result;
}

export function optimizeIRFunction(fn: IRFunction, paramMaxIntBytes?: Map<ValueId, number>): IRFunction {
  // Pass 1: Constant folding, no-op cast removal, algebraic & OP_CAT/OP_SPLIT simplifications
  foldConstantsAndSimplifications(fn, paramMaxIntBytes);
  factorBooleanChains(fn);

  // Pass 2: Global Value Numbering / Pure CSE across the SSA DAG (LCSSA-safe)
  runPureCSE(fn);

  // Pass 2.5: Split-Chain Fusion (fuse multiple constant-offset splits/slices on the same base,
  // followed by sub-chain fusion inside finite-length prefix slices)
  fuseSplitChains(fn);
  fuseSplitChains(fn, true);

  // Pass 3: Second fold + boolean factoring + conjunction splitting + CSE
  foldConstantsAndSimplifications(fn, paramMaxIntBytes);
  factorBooleanChains(fn);
  splitConjunctionRequires(fn);
  runPureCSE(fn);

  // Pass 3.5: Dominated fact-based simplifications (non-zero signed intN round-trip elision,
  // dominated exact-length OP_SIZE folding, dominated signed intN equality collapse)
  simplifyWithDominatingFacts(fn);
  propagateDominatingFacts(fn);
  simplifySliceCats(fn);
  foldConstantsAndSimplifications(fn, paramMaxIntBytes);
  factorBooleanChains(fn);
  splitConjunctionRequires(fn);
  runPureCSE(fn);

  // Pass 3.75: Intra-function branch factoring (identical-arm collapse, prefix/suffix factoring,
  // symmetric single-require comparison factoring)
  if (factorBranches(fn, rewriteFunctionValues)) {
    runPureCSE(fn);
  }

  // Pass 4: Dead-phi, dead-code & redundant KeepAlive elimination
  eliminateDeadCode(fn);

  // Pass 4.5: Structured branch optimizations (after DCE strips dead phis/KeepAlives)
  // and loop transforms (provable while->doWhile, doWhile pre-step IV rotation)
  const branchOptChanged = optimizeBranches(fn);
  const branchFactoredAfterOpt = branchOptChanged && factorBranches(fn, rewriteFunctionValues);
  const loopTransformed = runLoopTransforms(fn);
  if (branchOptChanged || branchFactoredAfterOpt || loopTransformed) {
    foldConstantsAndSimplifications(fn, paramMaxIntBytes);
    runPureCSE(fn);
    eliminateDeadCode(fn);
  }

  // Pass 5: Loop-Invariant Code Motion (LICM)
  runLICM(fn);

  // Pass 5.5: Re-run dead-code & KeepAlive cleanup now that loop.hoisted is populated
  eliminateDeadCode(fn);

  // Pass 5.75: Lazy branch sinking & enhanced KeepAlive cleanup
  runLazyBranchSinking(fn);

  // Pass 6: Profitability analysis for materializing shared subexpressions
  computeMaterializedHints(fn);

  // Pass 6.5: Loop-body live-range-aware Require scheduling (header-only checks before split chains)
  if (scheduleLoopBodyRequires(fn)) {
    computeMaterializedHints(fn);
  }

  return fn;
}

function rewriteFunctionValues(fn: IRFunction, remap: Map<ValueId, ValueId>): void {
  const resolve = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (remap.has(cur) && remap.get(cur) !== cur && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };

  for (const [id, node] of fn.values) {
    if (remap.has(id)) continue;
    fn.values.set(id, replaceNodeOperands(node, resolve));
  }

  const rewriteBlock = (block: IRBlock): void => {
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
          rewriteBlock(stmt.thenBlock);
          if (stmt.elseBlock) rewriteBlock(stmt.elseBlock);
          for (const phi of stmt.phis) {
            phi.thenVal = resolve(phi.thenVal);
            phi.elseVal = resolve(phi.elseVal);
          }
          break;
        case 'Loop':
          stmt.hoisted = stmt.hoisted.map(resolve);
          stmt.condition = resolve(stmt.condition);
          rewriteBlock(stmt.body);
          for (const phi of stmt.phis) {
            phi.initVal = resolve(phi.initVal);
            phi.nextVal = resolve(phi.nextVal);
          }
          break;
      }
    }
  };

  rewriteBlock(fn.body);
}

function getConst(fn: IRFunction, id: ValueId): ConstValue | undefined {
  const node = fn.values.get(id);
  return node?.kind === 'Const' ? node.value : undefined;
}

function getConstBytes(c: ConstValue): Uint8Array {
  return encodeConstValue(c);
}

function exprReferencesAny(
  values: Map<ValueId, IRNode>,
  rootId: ValueId,
  targets: Set<ValueId>,
  visited = new Set<ValueId>(),
): boolean {
  if (targets.has(rootId)) return true;
  if (visited.has(rootId)) return false;
  visited.add(rootId);
  const node = values.get(rootId);
  if (!node) return false;
  for (const opId of getNodeOperands(node)) {
    if (exprReferencesAny(values, opId, targets, visited)) return true;
  }
  return false;
}

function insertKeepAlive(fn: IRFunction, block: IRBlock, value: ValueId, location?: IRStatement['location']): void {
  const keepStmt: IRStatement = { kind: 'KeepAlive', value, location };
  const last = block.statements.at(-1);
  if (last && (last.kind === 'Require' || last.kind === 'TimeCheck')) {
    block.statements.splice(block.statements.length - 1, 0, keepStmt);
    return;
  }
  if (last && last.kind === 'Branch') {
    const definedPhis = new Set<ValueId>(last.phis.map((p) => p.id));
    if (!exprReferencesAny(fn.values, value, definedPhis)) {
      block.statements.splice(block.statements.length - 1, 0, keepStmt);
      return;
    }
  }
  block.statements.push(keepStmt);
}

function foldConstantsAndSimplifications(fn: IRFunction, paramMaxIntBytes?: Map<ValueId, number>): void {
  const remap = new Map<ValueId, ValueId>();
  const resolve = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (remap.has(cur) && remap.get(cur) !== cur && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };

  const replaceWithConst = (id: ValueId, node: IRNode, value: ConstValue): void => {
    fn.values.set(id, {
      id,
      kind: 'Const',
      type: node.type,
      value,
      location: node.location,
      name: node.name,
    });
  };

  const checkedParamBounds = collectCheckedParamBounds(fn);
  const preUseCounts = computeUseCounts(fn);
  const nonTailRequireOnly = collectNonTailRequireOnlyIds(fn, preUseCounts);
  const splitPart0BySplit = new Map<ValueId, ValueId[]>();
  let hasSplitPart1 = false;
  for (const [vid, n] of fn.values) {
    if (n.kind === 'SplitPart') {
      if (n.part === 0) {
        const list = splitPart0BySplit.get(n.split);
        if (list) list.push(vid);
        else splitPart0BySplit.set(n.split, [vid]);
      } else {
        hasSplitPart1 = true;
      }
    }
  }
  const blockUsage = hasSplitPart1 && splitPart0BySplit.size > 0 ? computeBlockValueUsage(fn) : undefined;
  const ids = [...fn.values.keys()].sort((a, b) => a - b);
  for (const id of ids) {
    const raw = fn.values.get(id);
    if (!raw) continue;
    const node = replaceNodeOperands(raw, resolve);
    fn.values.set(id, node);

    if (node.kind === 'Cast') {
      const castOps = compileCast(node.from, node.to, node.isUnsafe);
      if (castOps.length === 0 && !node.proofObligation) {
        remap.set(id, node.operand);
        continue;
      }
      const c = getConst(fn, node.operand);
      if (c && !node.proofObligation) {
        if (node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL && c.kind === 'int') {
          replaceWithConst(id, node, { kind: 'bool', value: c.value !== 0n });
          continue;
        }
        if (
          node.from === PrimitiveType.INT &&
          node.to instanceof BytesType &&
          node.to.bound !== undefined &&
          c.kind === 'int'
        ) {
          const encoded = encodeInt(c.value);
          if (encoded.byteLength <= node.to.bound) {
            const padded = padMinimallyEncodedVmNumber(encoded, node.to.bound);
            const foldedBytes = constByteSize({ kind: 'bytes', value: padded });
            const runtimeBytes = constByteSize(c) + constByteSize({ kind: 'int', value: BigInt(node.to.bound) }) + 1;
            if (foldedBytes <= runtimeBytes) {
              replaceWithConst(id, node, { kind: 'bytes', value: padded });
              continue;
            }
          }
        }
        if (node.from instanceof BytesType && node.to === PrimitiveType.INT && c.kind === 'bytes') {
          if (c.value.byteLength <= MAX_STACK_ITEM_SIZE) {
            try {
              const decoded = decodeIntFromFixedBytes(c.value);
              if (inVmIntRange(decoded)) {
                replaceWithConst(id, node, { kind: 'int', value: decoded });
                continue;
              }
            } catch {
              // Keep runtime cast if decode fails
            }
          }
        }
      }
      // Collapse `bytesN(int(toPaddedBytes(x, N)))` / `bytesN(int(bytesN(x)))` -> inner `OP_NUM2BIN(x, N)`
      // when `x` is guaranteed to be a minimally encoded VM number (never `-0`).
      if (!node.isUnsafe && node.from === PrimitiveType.INT && node.to instanceof BytesType && node.to.bound !== undefined) {
        const innerPadded = findSameWidthPaddedInner(fn, resolve, node.operand, node.to.bound);
        if (innerPadded !== undefined) {
          remap.set(id, innerPadded);
          continue;
        }
      }
      // Collapse `int(toPaddedBytes(int(y), K))` / `int(bytesK(int(y)))` -> `int(y)` when `|y| == M <= K`
      // (OP_BIN2NUM(y) always fits in <= M <= K bytes, so OP_NUM2BIN(..., K) never traps and round-trips identically).
      if (!node.isUnsafe && !node.proofObligation && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
        const safeInnerInt = findLosslessWidenedInt(fn, resolve, node.operand, checkedParamBounds);
        if (safeInnerInt !== undefined) {
          remap.set(id, safeInnerInt);
          continue;
        }
      }
      continue;
    }

    if (node.kind === 'Unary') {
      const c = getConst(fn, node.operand);
      if (c) {
        if (node.op === UnaryOperator.NOT && c.kind === 'bool') {
          replaceWithConst(id, node, { kind: 'bool', value: !c.value });
          continue;
        }
        if (node.op === UnaryOperator.NEGATE && c.kind === 'int' && inVmIntRange(-c.value)) {
          replaceWithConst(id, node, { kind: 'int', value: -c.value });
          continue;
        }
        if (node.op === UnaryOperator.SIZE) {
          const bytes = getConstBytes(c);
          replaceWithConst(id, node, { kind: 'int', value: BigInt(bytes.byteLength) });
          continue;
        }
        if (node.op === UnaryOperator.REVERSE) {
          const bytes = new Uint8Array(getConstBytes(c)).reverse();
          replaceWithConst(id, node, { kind: 'bytes', value: bytes });
          continue;
        }
      }
      // Fold `.length` (`OP_SIZE`) of non-Param expressions with statically known exact byte length that cannot trap
      if (node.op === UnaryOperator.SIZE) {
        const operandNode = fn.values.get(node.operand);
        if (operandNode && operandNode.kind !== 'Param') {
          const exactLen = knownExactByteLength(fn, resolve, node.operand, checkedParamBounds);
          if (exactLen !== undefined && isDeeplyTotalWithBounds(fn, resolve, node.operand, checkedParamBounds)) {
            replaceWithConst(id, node, { kind: 'int', value: BigInt(exactLen) });
            continue;
          }
        }
      }
      // Collapse `--x => x` when `x` is already guaranteed to be a valid minimally-encoded VM number
      if (node.op === UnaryOperator.NEGATE) {
        const inner = fn.values.get(node.operand);
        if (inner?.kind === 'Unary' && inner.op === UnaryOperator.NEGATE) {
          const innerOp = fn.values.get(inner.operand);
          if (innerOp && producesValidVmNumber(innerOp)) {
            remap.set(id, inner.operand);
            continue;
          }
        }
      }
      // Invert comparisons under OP_NOT and eliminate double-negation on guaranteed 0/1 booleans
      if (node.op === UnaryOperator.NOT) {
        const inner = fn.values.get(node.operand);
        if (inner?.kind === 'Binary' && inner.numeric) {
          const negated = negatedComparisonOp(inner.op);
          if (negated !== undefined) {
            fn.values.set(id, {
              ...inner,
              id,
              op: negated,
              location: node.location,
              name: node.name,
            });
            continue;
          }
        }
        if (inner?.kind === 'Binary' && !inner.numeric && inner.op === BinaryOperator.NE) {
          fn.values.set(id, {
            ...inner,
            id,
            op: BinaryOperator.EQ,
            location: node.location,
            name: node.name,
          });
          continue;
        }
        if (inner?.kind === 'Unary' && inner.op === UnaryOperator.NOT) {
          const innerOp = fn.values.get(inner.operand);
          if (innerOp && producesBool01(innerOp)) {
            remap.set(id, inner.operand);
            continue;
          }
          if (innerOp && innerOp.type === PrimitiveType.INT && producesValidVmNumber(innerOp)) {
            fn.values.set(id, {
              id,
              kind: 'Cast',
              type: PrimitiveType.BOOL,
              from: PrimitiveType.INT,
              to: PrimitiveType.BOOL,
              isUnsafe: false,
              operand: inner.operand,
              location: node.location,
              name: node.name,
            });
            continue;
          }
        }
      }
      continue;
    }

    if (node.kind === 'Binary') {
      const lc = getConst(fn, node.left);
      const rc = getConst(fn, node.right);

      if (lc && rc) {
        const folded = foldBinaryConstants(node, lc, rc);
        if (folded) {
          replaceWithConst(id, node, folded);
          continue;
        }
      }

      // Reflexive byte equality / inequality: `x == x` => `true`, `x != x` => `false` when `x` is deeply total
      if (!node.numeric && (node.op === BinaryOperator.EQ || node.op === BinaryOperator.NE) && node.left === node.right) {
        if (isDeeplyTotalWithBounds(fn, resolve, node.left, checkedParamBounds)) {
          replaceWithConst(id, node, { kind: 'bool', value: node.op === BinaryOperator.EQ });
          continue;
        }
      }

      // OP_CAT empty-bytes identities: `a + 0x => a`, `0x + a => a` (always preserves length & traps)
      if (!node.numeric && node.op === BinaryOperator.PLUS) {
        if (rc?.kind === 'bytes' && rc.value.byteLength === 0) {
          remap.set(id, node.left);
          continue;
        }
        if (lc?.kind === 'bytes' && lc.value.byteLength === 0) {
          remap.set(id, node.right);
          continue;
        }
      }

      // Associative constant OP_CAT fusion: (expr + c1) + c2 => expr + (c1 || c2)
      if (!node.numeric && node.op === BinaryOperator.PLUS && rc && rc.kind === 'bytes') {
        const leftNode = fn.values.get(node.left);
        if (leftNode?.kind === 'Binary' && !leftNode.numeric && leftNode.op === BinaryOperator.PLUS) {
          const lrc = getConst(fn, leftNode.right);
          if (lrc && lrc.kind === 'bytes') {
            const combined = flattenBinArray([lrc.value, rc.value]);
            if (combined.byteLength <= MAX_STACK_ITEM_SIZE) {
              const newConstId = fn.nextValueId;
              fn.nextValueId += 1;
              fn.values.set(newConstId, {
                id: newConstId,
                kind: 'Const',
                type: new BytesType(combined.byteLength),
                value: { kind: 'bytes', value: combined },
                location: node.location,
              });
              fn.values.set(id, {
                ...node,
                left: leftNode.left,
                right: newConstId,
              });
              continue;
            }
          }
        }
      }

      // Associative constant OP_CAT fusion on the left: c1 + (c2 + expr) => (c1 || c2) + expr
      if (!node.numeric && node.op === BinaryOperator.PLUS && lc && lc.kind === 'bytes') {
        const rightNode = fn.values.get(node.right);
        if (rightNode?.kind === 'Binary' && !rightNode.numeric && rightNode.op === BinaryOperator.PLUS) {
          const rlc = getConst(fn, rightNode.left);
          if (rlc && rlc.kind === 'bytes') {
            const combined = flattenBinArray([lc.value, rlc.value]);
            if (combined.byteLength <= MAX_STACK_ITEM_SIZE) {
              const newConstId = fn.nextValueId;
              fn.nextValueId += 1;
              fn.values.set(newConstId, {
                id: newConstId,
                kind: 'Const',
                type: new BytesType(combined.byteLength),
                value: { kind: 'bytes', value: combined },
                location: node.location,
              });
              fn.values.set(id, {
                ...node,
                left: newConstId,
                right: rightNode.right,
              });
              continue;
            }
          }
        }
      }

      // Associative middle-constant OP_CAT fusion: (a + c1) + (c2 + b) => (a + (c1 || c2)) + b
      if (!node.numeric && node.op === BinaryOperator.PLUS) {
        const leftNode = fn.values.get(node.left);
        const rightNode = fn.values.get(node.right);
        if (
          leftNode?.kind === 'Binary' &&
          !leftNode.numeric &&
          leftNode.op === BinaryOperator.PLUS &&
          rightNode?.kind === 'Binary' &&
          !rightNode.numeric &&
          rightNode.op === BinaryOperator.PLUS
        ) {
          const lrc = getConst(fn, leftNode.right);
          const rlc = getConst(fn, rightNode.left);
          if (lrc?.kind === 'bytes' && rlc?.kind === 'bytes') {
            const combined = flattenBinArray([lrc.value, rlc.value]);
            if (combined.byteLength <= MAX_STACK_ITEM_SIZE) {
              const newConstId = fn.nextValueId;
              fn.nextValueId += 1;
              fn.values.set(newConstId, {
                id: newConstId,
                kind: 'Const',
                type: new BytesType(combined.byteLength),
                value: { kind: 'bytes', value: combined },
                location: node.location,
              });
              const newLeftId = fn.nextValueId;
              fn.nextValueId += 1;
              fn.values.set(newLeftId, {
                ...leftNode,
                id: newLeftId,
                left: leftNode.left,
                right: newConstId,
              });
              fn.values.set(id, {
                ...node,
                left: newLeftId,
                right: rightNode.right,
              });
              continue;
            }
          }
        }
      }

      // Zero-padded OP_NUM2BIN + OP_CAT fusion:
      // 1. `pad(v, K1) + zero(K2)` => `pad(v, K1 + K2)` (for canonical non-negative constant v, K1+K2 <= 10000)
      // 2. `(expr + pad(v, K1)) + zero(K2)` => `expr + pad(v, K1 + K2)`
      // 3. `pad(v, K1) + (zero(K2) + expr)` => `pad(v, K1 + K2) + expr`
      if (!node.numeric && node.op === BinaryOperator.PLUS) {
        const fusedZero = tryFuseZeroPaddedCat(fn, resolve, id, node);
        if (fusedZero) {
          fn.values.set(id, fusedZero);
          continue;
        }
      }

      // Safe numeric identities (only when non-const operand is guaranteed valid VM number)
      if (node.numeric) {
        const leftNode = fn.values.get(node.left);
        const rightNode = fn.values.get(node.right);
        if (node.op === BinaryOperator.PLUS) {
          if (rc?.kind === 'int' && rc.value === 0n && leftNode && producesValidVmNumber(leftNode)) {
            remap.set(id, node.left);
            continue;
          }
          if (lc?.kind === 'int' && lc.value === 0n && rightNode && producesValidVmNumber(rightNode)) {
            remap.set(id, node.right);
            continue;
          }
          // `x + (-c) => x - c` for c > 0 (enables OP_1SUB and smaller positive pushes)
          if (rc?.kind === 'int' && rc.value < 0n && inVmIntRange(-rc.value)) {
            const posId = createConstIntNode(fn, -rc.value, node.location);
            fn.values.set(id, { ...node, op: BinaryOperator.MINUS, right: posId });
            continue;
          }
          if (lc?.kind === 'int' && lc.value < 0n && inVmIntRange(-lc.value)) {
            const posId = createConstIntNode(fn, -lc.value, node.location);
            fn.values.set(id, { ...node, op: BinaryOperator.MINUS, left: node.right, right: posId });
            continue;
          }
          // Same-sign single-use constant reassociation: `(x + C1) + C2 => x + (C1 + C2)`
          if (
            rc?.kind === 'int' &&
            rc.value !== 0n &&
            leftNode?.kind === 'Binary' &&
            leftNode.numeric &&
            leftNode.op === BinaryOperator.PLUS &&
            (preUseCounts.get(node.left) ?? 0) === 1
          ) {
            const lrc = getConst(fn, leftNode.right);
            const llc = getConst(fn, leftNode.left);
            const innerC = lrc?.kind === 'int' ? lrc.value : llc?.kind === 'int' ? llc.value : undefined;
            const innerX = lrc?.kind === 'int' ? leftNode.left : llc?.kind === 'int' ? leftNode.right : undefined;
            if (innerC !== undefined && innerC !== 0n && innerX !== undefined && innerC > 0n === rc.value > 0n) {
              const sum = innerC + rc.value;
              if (inVmIntRange(sum)) {
                const sumId = createConstIntNode(fn, sum, node.location);
                fn.values.set(id, { ...node, left: innerX, right: sumId });
                continue;
              }
            }
          }
        }
        if (node.op === BinaryOperator.MINUS) {
          if (rc?.kind === 'int' && rc.value === 0n && leftNode && producesValidVmNumber(leftNode)) {
            remap.set(id, node.left);
            continue;
          }
          // `0 - x => -x` (OP_NEGATE, exact equivalence for all sign-magnitude VM numbers)
          if (lc?.kind === 'int' && lc.value === 0n) {
            fn.values.set(id, {
              id,
              kind: 'Unary',
              type: node.type,
              op: UnaryOperator.NEGATE,
              operand: node.right,
              location: node.location,
              name: node.name,
            });
            continue;
          }
          // `x - (-c) => x + c` for c > 0 (enables OP_1ADD and smaller positive pushes)
          if (rc?.kind === 'int' && rc.value < 0n && inVmIntRange(-rc.value)) {
            const posId = createConstIntNode(fn, -rc.value, node.location);
            fn.values.set(id, { ...node, op: BinaryOperator.PLUS, right: posId });
            continue;
          }
          // Same-sign single-use constant reassociation: `(x - C1) - C2 => x - (C1 + C2)`
          if (
            rc?.kind === 'int' &&
            rc.value !== 0n &&
            leftNode?.kind === 'Binary' &&
            leftNode.numeric &&
            leftNode.op === BinaryOperator.MINUS &&
            (preUseCounts.get(node.left) ?? 0) === 1
          ) {
            const lrc = getConst(fn, leftNode.right);
            if (lrc?.kind === 'int' && lrc.value > 0n === rc.value > 0n) {
              const sum = lrc.value + rc.value;
              if (inVmIntRange(sum)) {
                const sumId = createConstIntNode(fn, sum, node.location);
                fn.values.set(id, { ...node, left: leftNode.left, right: sumId });
                continue;
              }
            }
          }
          if (
            node.left === node.right &&
            leftNode &&
            producesValidVmNumber(leftNode) &&
            isDeeplyTotalWithBounds(fn, resolve, node.left, checkedParamBounds)
          ) {
            replaceWithConst(id, node, { kind: 'int', value: 0n });
            continue;
          }
        }
        if (node.op === BinaryOperator.MUL) {
          if (rc?.kind === 'int' && rc.value === 1n && leftNode && producesValidVmNumber(leftNode)) {
            remap.set(id, node.left);
            continue;
          }
          if (lc?.kind === 'int' && lc.value === 1n && rightNode && producesValidVmNumber(rightNode)) {
            remap.set(id, node.right);
            continue;
          }
          if (rc?.kind === 'int' && rc.value === -1n) {
            fn.values.set(id, {
              id,
              kind: 'Unary',
              type: node.type,
              op: UnaryOperator.NEGATE,
              operand: node.left,
              location: node.location,
              name: node.name,
            });
            continue;
          }
          if (lc?.kind === 'int' && lc.value === -1n) {
            fn.values.set(id, {
              id,
              kind: 'Unary',
              type: node.type,
              op: UnaryOperator.NEGATE,
              operand: node.right,
              location: node.location,
              name: node.name,
            });
            continue;
          }
        }
        if (node.op === BinaryOperator.DIV) {
          if (rc?.kind === 'int' && rc.value === 1n && leftNode && producesValidVmNumber(leftNode)) {
            remap.set(id, node.left);
            continue;
          }
          if (rc?.kind === 'int' && rc.value === -1n) {
            fn.values.set(id, {
              id,
              kind: 'Unary',
              type: node.type,
              op: UnaryOperator.NEGATE,
              operand: node.left,
              location: node.location,
              name: node.name,
            });
            continue;
          }
          // Exact rational GCD reduction: `(x * m) / d => (x * (m/g)) / (d/g)` (or `x / (d/g)` when m/g == 1)
          // Strictly guarded by `knownMaxIntBytes(x) + byteLen(m) + 1 <= MAX_STACK_ITEM_SIZE` so `x * m` cannot overflow.
          if (
            rc?.kind === 'int' &&
            rc.value !== 0n &&
            leftNode?.kind === 'Binary' &&
            leftNode.numeric &&
            leftNode.op === BinaryOperator.MUL &&
            (preUseCounts.get(node.left) ?? 0) === 1
          ) {
            const lm = getConst(fn, leftNode.left);
            const rm = getConst(fn, leftNode.right);
            const mulConst = rm?.kind === 'int' ? rm.value : lm?.kind === 'int' ? lm.value : undefined;
            const mulX = rm?.kind === 'int' ? leftNode.left : lm?.kind === 'int' ? leftNode.right : undefined;
            if (mulConst !== undefined && mulConst !== 0n && mulX !== undefined) {
              const g = bigintGcd(mulConst, rc.value);
              if (g > 1n) {
                const xMaxBytes = knownMaxIntBytes(fn, resolve, mulX, checkedParamBounds, paramMaxIntBytes);
                const mBytes = encodeInt(mulConst).byteLength;
                if (xMaxBytes !== undefined && xMaxBytes + mBytes + 1 <= MAX_STACK_ITEM_SIZE) {
                  let newM = mulConst / g;
                  let newD = rc.value / g;
                  if (newD < 0n) {
                    newM = -newM;
                    newD = -newD;
                  }
                  const mulXNode = fn.values.get(mulX);
                  if (newM === 1n && newD === 1n) {
                    if (mulXNode && producesValidVmNumber(mulXNode)) {
                      remap.set(id, mulX);
                      continue;
                    }
                  } else if (newM === -1n && newD === 1n) {
                    fn.values.set(id, {
                      id,
                      kind: 'Unary',
                      type: node.type,
                      op: UnaryOperator.NEGATE,
                      operand: mulX,
                      location: node.location,
                      name: node.name,
                    });
                    continue;
                  } else if (newM === 1n) {
                    const newDId = createConstIntNode(fn, newD, node.location);
                    fn.values.set(id, { ...node, left: mulX, right: newDId });
                    continue;
                  } else if (newM === -1n && inVmIntRange(-newD)) {
                    const newDId = createConstIntNode(fn, -newD, node.location);
                    fn.values.set(id, { ...node, left: mulX, right: newDId });
                    continue;
                  } else if (newD === 1n) {
                    const newMId = createConstIntNode(fn, newM, node.location);
                    fn.values.set(id, { ...node, op: BinaryOperator.MUL, left: mulX, right: newMId });
                    continue;
                  } else {
                    const oldBytes =
                      constByteSize({ kind: 'int', value: mulConst }) + constByteSize({ kind: 'int', value: rc.value });
                    const newBytes =
                      constByteSize({ kind: 'int', value: newM }) + constByteSize({ kind: 'int', value: newD });
                    if (newBytes <= oldBytes) {
                      const newMId = createConstIntNode(fn, newM, node.location);
                      const newDId = createConstIntNode(fn, newD, node.location);
                      const newMulId = fn.nextValueId;
                      fn.nextValueId += 1;
                      fn.values.set(newMulId, {
                        ...leftNode,
                        id: newMulId,
                        left: mulX,
                        right: newMId,
                      });
                      fn.values.set(id, { ...node, left: newMulId, right: newDId });
                      continue;
                    }
                  }
                }
              }
            }
          }
          // Truncating division fusion: `(x / d1) / d2 => x / (d1 * d2)` (exact for all integers!)
          if (
            rc?.kind === 'int' &&
            rc.value !== 0n &&
            leftNode?.kind === 'Binary' &&
            leftNode.numeric &&
            leftNode.op === BinaryOperator.DIV &&
            (preUseCounts.get(node.left) ?? 0) === 1
          ) {
            const d1 = getConst(fn, leftNode.right);
            if (d1?.kind === 'int' && d1.value !== 0n) {
              const prod = d1.value * rc.value;
              if (
                inVmIntRange(prod) &&
                constByteSize({ kind: 'int', value: prod }) <= constByteSize(d1) + constByteSize(rc) + 1
              ) {
                const prodId = createConstIntNode(fn, prod, node.location);
                fn.values.set(id, { ...node, left: leftNode.left, right: prodId });
                continue;
              }
            }
          }
        }
        // Width & unsigned/signed intN comparison simplifications:
        // 1. Unsigned uintN equality/inequality: `int(a + 0x00) == int(b + 0x00)` <=> `a == b` for fixed-width |a|==|b|==K<=9999
        if (node.op === BinaryOperator.EQ || node.op === BinaryOperator.NE) {
          const lu = matchUnsignedIntUnpack(fn, resolve, node.left, checkedParamBounds);
          const ru = matchUnsignedIntUnpack(fn, resolve, node.right, checkedParamBounds);
          if (lu && ru && lu.width === ru.width) {
            const leftUses = preUseCounts.get(node.left) ?? 0;
            const rightUses = preUseCounts.get(node.right) ?? 0;
            // For `!=`, `OP_EQUAL OP_NOT` (2B) beats `OP_NUMNOTEQUAL` (1B) whenever at least one unpack is eliminated
            if (node.op === BinaryOperator.EQ || leftUses <= 1 || rightUses <= 1) {
              fn.values.set(id, { ...node, numeric: false, left: lu.src, right: ru.src });
              continue;
            }
          }
        }

        // 2. Unsigned uintN / signed intN comparison against an integer constant
        const isComparison =
          node.op === BinaryOperator.EQ ||
          node.op === BinaryOperator.NE ||
          node.op === BinaryOperator.LT ||
          node.op === BinaryOperator.LE ||
          node.op === BinaryOperator.GT ||
          node.op === BinaryOperator.GE;
        if (isComparison && (rc?.kind === 'int') !== (lc?.kind === 'int')) {
          const constVal = rc?.kind === 'int' ? rc.value : lc!.kind === 'int' ? lc!.value : undefined;
          const exprId = rc?.kind === 'int' ? node.left : node.right;
          const normOp =
            rc?.kind === 'int'
              ? node.op
              : node.op === BinaryOperator.EQ || node.op === BinaryOperator.NE
                ? node.op
                : flippedComparisonOp(node.op);
          if (constVal !== undefined && normOp !== undefined) {
            const simplified = simplifyFixedIntConstComparison(
              fn,
              resolve,
              id,
              node,
              exprId,
              normOp,
              constVal,
              checkedParamBounds,
              preUseCounts,
              nonTailRequireOnly,
            );
            if (simplified) {
              continue;
            }
          }
        }

        // `x == 0 => !x` (`OP_NOT`) when `x` is already a valid VM number and the result is
        // NOT used exclusively by non-tail `Require` statements (where `OP_0 OP_NUMEQUALVERIFY`
        // is already 2 bytes, tying `OP_NOT OP_VERIFY`). Rewriting saves 2B on `Branch` (`OP_NOTIF`)
        // and 1B on boolean expressions, loop conditions, and tail `Require`s.
        if (node.op === BinaryOperator.EQ && !nonTailRequireOnly.has(id)) {
          if (rc?.kind === 'int' && rc.value === 0n && leftNode && producesValidVmNumber(leftNode)) {
            fn.values.set(id, {
              id,
              kind: 'Unary',
              type: PrimitiveType.BOOL,
              op: UnaryOperator.NOT,
              operand: node.left,
              location: node.location,
              name: node.name,
            });
            continue;
          }
          if (lc?.kind === 'int' && lc.value === 0n && rightNode && producesValidVmNumber(rightNode)) {
            fn.values.set(id, {
              id,
              kind: 'Unary',
              type: PrimitiveType.BOOL,
              op: UnaryOperator.NOT,
              operand: node.right,
              location: node.location,
              name: node.name,
            });
            continue;
          }
        }
        if (node.op === BinaryOperator.NE) {
          if (rc?.kind === 'int' && rc.value === 0n && leftNode && producesValidVmNumber(leftNode)) {
            fn.values.set(id, {
              id,
              kind: 'Cast',
              type: PrimitiveType.BOOL,
              from: PrimitiveType.INT,
              to: PrimitiveType.BOOL,
              isUnsafe: false,
              operand: node.left,
              location: node.location,
              name: node.name,
            });
            continue;
          }
          if (lc?.kind === 'int' && lc.value === 0n && rightNode && producesValidVmNumber(rightNode)) {
            fn.values.set(id, {
              id,
              kind: 'Cast',
              type: PrimitiveType.BOOL,
              from: PrimitiveType.INT,
              to: PrimitiveType.BOOL,
              isUnsafe: false,
              operand: node.right,
              location: node.location,
              name: node.name,
            });
            continue;
          }
        }
        // Self-comparisons on valid, total numeric values
        if (
          node.left === node.right &&
          leftNode &&
          producesValidVmNumber(leftNode) &&
          isDeeplyTotalWithBounds(fn, resolve, node.left, checkedParamBounds)
        ) {
          if (node.op === BinaryOperator.EQ || node.op === BinaryOperator.LE || node.op === BinaryOperator.GE) {
            replaceWithConst(id, node, { kind: 'bool', value: true });
            continue;
          }
          if (node.op === BinaryOperator.NE || node.op === BinaryOperator.LT || node.op === BinaryOperator.GT) {
            replaceWithConst(id, node, { kind: 'bool', value: false });
            continue;
          }
        }
        // Synthesize `within(x, min, max)` from `(x >= min && x < max)` (and equivalent orderings/strict const bounds)
        if (node.op === BinaryOperator.AND) {
          const withinNode = trySynthesizeWithin(fn, id, node);
          if (withinNode) {
            fn.values.set(id, withinNode);
            continue;
          }
        }
      }
      continue;
    }

    if (node.kind === 'BuiltinCall') {
      if (node.fn === GlobalFunction.TO_PADDED_BYTES && node.args.length === 2) {
        const valC = getConst(fn, node.args[0]);
        const lenC = getConst(fn, node.args[1]);
        if (valC?.kind === 'int' && lenC?.kind === 'int' && lenC.value >= 0n && lenC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
          const encoded = encodeInt(valC.value);
          const targetLen = Number(lenC.value);
          if (encoded.byteLength <= targetLen) {
            const padded = padMinimallyEncodedVmNumber(encoded, targetLen);
            const foldedBytes = constByteSize({ kind: 'bytes', value: padded });
            const runtimeBytes = constByteSize(valC) + constByteSize(lenC) + 1;
            if (foldedBytes <= runtimeBytes) {
              replaceWithConst(id, node, { kind: 'bytes', value: padded });
              continue;
            }
          }
        }
        // Collapse `toPaddedBytes(int(toPaddedBytes(x, N)), N)` -> inner `toPaddedBytes(x, N)`
        // when `x` is guaranteed to be a minimally encoded VM number (100% sound, never loses range checks).
        if (lenC?.kind === 'int' && lenC.value >= 0n && lenC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
          const innerPadded = findSameWidthPaddedInner(fn, resolve, node.args[0], Number(lenC.value));
          if (innerPadded !== undefined) {
            remap.set(id, innerPadded);
            continue;
          }
        }
      }
      if (node.fn === GlobalFunction.ABS && node.args.length === 1) {
        const c = getConst(fn, node.args[0]);
        if (c?.kind === 'int') {
          const absVal = c.value < 0n ? -c.value : c.value;
          if (inVmIntRange(absVal)) {
            replaceWithConst(id, node, { kind: 'int', value: absVal });
            continue;
          }
        }
      }
      if ((node.fn === GlobalFunction.MIN || node.fn === GlobalFunction.MAX) && node.args.length === 2) {
        const c0 = getConst(fn, node.args[0]);
        const c1 = getConst(fn, node.args[1]);
        if (c0?.kind === 'int' && c1?.kind === 'int') {
          const res =
            node.fn === GlobalFunction.MIN
              ? c0.value < c1.value
                ? c0.value
                : c1.value
              : c0.value > c1.value
                ? c0.value
                : c1.value;
          replaceWithConst(id, node, { kind: 'int', value: res });
          continue;
        }
        if (node.args[0] === node.args[1]) {
          const argNode = fn.values.get(node.args[0]);
          if (argNode && producesValidVmNumber(argNode)) {
            remap.set(id, node.args[0]);
            continue;
          }
        }
      }
      continue;
    }

    if (node.kind === 'SplitPart') {
      const splitNode = fn.values.get(node.split);
      if (splitNode?.kind === 'Split') {
        const inputC = getConst(fn, splitNode.input);
        const indexC = getConst(fn, splitNode.index);
        // x.split(0)[1] == x (always valid for any byte array x!)
        if (indexC?.kind === 'int' && indexC.value === 0n && node.part === 1) {
          remap.set(id, splitNode.input);
          continue;
        }
        if (inputC && indexC?.kind === 'int') {
          const bytes = getConstBytes(inputC);
          const idx = Number(indexC.value);
          if (indexC.value >= 0n && idx <= bytes.byteLength) {
            const sliced = node.part === 0 ? bytes.slice(0, idx) : bytes.slice(idx);
            replaceWithConst(id, node, { kind: 'bytes', value: sliced });
            continue;
          }
        }
        // Simplify `SplitPart(Split(a + b, K), part)` when `|a| == aLen` and `|a| + |b| <= 10000` (no OP_CAT overflow):
        // - `K == aLen`, `part === 0` (and `b` total): `(a + b).split(aLen)[0] => a`
        // - `K == aLen`, `part === 1` (and `a` total): `(a + b).split(aLen)[1] => b`
        // - `K > aLen`, `part === 0` (and `a` total): `(a + b).split(K)[0] => a + b.split(K - aLen)[0]`
        const catIn = fn.values.get(splitNode.input);
        if (
          catIn?.kind === 'Binary' &&
          !catIn.numeric &&
          catIn.op === BinaryOperator.PLUS &&
          indexC?.kind === 'int' &&
          indexC.value > 0n &&
          indexC.value <= BigInt(MAX_STACK_ITEM_SIZE)
        ) {
          const k = Number(indexC.value);
          const aLen = knownExactByteLength(fn, resolve, catIn.left, checkedParamBounds);
          const bMax = knownMaxByteLength(fn, resolve, catIn.right, checkedParamBounds);
          if (aLen !== undefined && bMax !== undefined && aLen + bMax <= MAX_STACK_ITEM_SIZE) {
            if (k === aLen && node.part === 0 && isDeeplyTotalWithBounds(fn, resolve, catIn.right, checkedParamBounds)) {
              remap.set(id, catIn.left);
              continue;
            }
            if (k === aLen && node.part === 1 && isDeeplyTotalWithBounds(fn, resolve, catIn.left, checkedParamBounds)) {
              remap.set(id, catIn.right);
              continue;
            }
            if (
              k > aLen &&
              node.part === 0 &&
              k - aLen <= bMax &&
              isDeeplyTotalWithBounds(fn, resolve, catIn.left, checkedParamBounds)
            ) {
              const rem = k - aLen;
              const remConstId = createConstIntNode(fn, BigInt(rem), node.location);
              const subSplitId = fn.nextValueId++;
              fn.values.set(subSplitId, {
                id: subSplitId,
                kind: 'Split',
                type: new TupleType([new BytesType(rem), new BytesType()]),
                input: catIn.right,
                index: remConstId,
                location: node.location,
              });
              const subPart0Id = fn.nextValueId++;
              fn.values.set(subPart0Id, {
                id: subPart0Id,
                kind: 'SplitPart',
                type: new BytesType(rem),
                split: subSplitId,
                part: 0,
                location: node.location,
              });
              fn.values.set(id, {
                id,
                kind: 'Binary',
                type: new BytesType(k),
                op: BinaryOperator.PLUS,
                left: catIn.left,
                right: subPart0Id,
                numeric: false,
                location: node.location,
                name: node.name,
              });
              continue;
            }
          }
        }
        // Eliminate uintN passthrough identity round-trip:
        // `SplitPart(Split(toPaddedBytes(int(x + 0x00), N + 1), N), 0)` -> `x`
        // `SplitPart(Split(toPaddedBytes(int(x + 0x00), N + 1), N), 1)` -> `0x00`
        // whenever `x` is statically proven to have exact byte length N (1..8)!
        // For `part === 1`, only collapse to `0x00` when `x` is guaranteed total (no trap / no proofObligation)
        // OR the sibling `part === 0` is unconditionally evaluated wherever `part === 1` is used.
        if (indexC?.kind === 'int' && indexC.value >= 1n && indexC.value <= 8n) {
          const passthroughSrc = findUintPassthroughSource(
            fn,
            resolve,
            splitNode.input,
            Number(indexC.value),
            checkedParamBounds,
          );
          if (passthroughSrc !== undefined) {
            if (node.part === 0) {
              remap.set(id, passthroughSrc);
              continue;
            }
            const safeToFoldPart1 =
              isDeeplyTotalWithBounds(fn, resolve, passthroughSrc, checkedParamBounds) ||
              (blockUsage !== undefined && isSiblingPart0LiveAtAllUses(blockUsage, splitPart0BySplit, id, node.split));
            if (safeToFoldPart1) {
              replaceWithConst(id, node, { kind: 'bytes', value: Uint8Array.of(0x00) });
              continue;
            }
          }
        }
      }
    }
  }

  // Fold branches with constant conditions and strip redundant OP_0NOTEQUAL on truthiness-consuming conditions
  const simplifyBlockBranches = (block: IRBlock, isTailBlock: boolean): void => {
    const unwrapValidNumBoolCast = (valId: ValueId): ValueId => {
      const rId = resolve(valId);
      const n = fn.values.get(rId);
      if (
        n?.kind === 'Cast' &&
        !n.isUnsafe &&
        !n.proofObligation &&
        n.from === PrimitiveType.INT &&
        n.to === PrimitiveType.BOOL
      ) {
        const opId = resolve(n.operand);
        const opNode = fn.values.get(opId);
        if (opNode && producesValidVmNumber(opNode)) {
          return opId;
        }
      }
      return rId;
    };

    const nextStmts: IRStatement[] = [];
    for (let i = 0; i < block.statements.length; i += 1) {
      const stmt = block.statements[i];
      const isTailStmt = isTailBlock && i === block.statements.length - 1;
      if (stmt.kind === 'Require' && !isTailStmt) {
        stmt.condition = unwrapValidNumBoolCast(stmt.condition);
      } else if (stmt.kind === 'Branch') {
        stmt.condition = unwrapValidNumBoolCast(stmt.condition);
        simplifyBlockBranches(stmt.thenBlock, false);
        if (stmt.elseBlock) simplifyBlockBranches(stmt.elseBlock, false);
        const condC = getConst(fn, resolve(stmt.condition));
        if (condC?.kind === 'bool') {
          if (condC.value) {
            nextStmts.push(...stmt.thenBlock.statements);
            for (const phi of stmt.phis) remap.set(phi.id, resolve(phi.thenVal));
          } else {
            if (stmt.elseBlock) nextStmts.push(...stmt.elseBlock.statements);
            for (const phi of stmt.phis) remap.set(phi.id, resolve(phi.elseVal));
          }
          continue;
        }
      } else if (stmt.kind === 'Loop') {
        stmt.condition = unwrapValidNumBoolCast(stmt.condition);
        simplifyBlockBranches(stmt.body, false);
      }
      nextStmts.push(stmt);
    }
    block.statements = nextStmts;
  };
  simplifyBlockBranches(fn.body, !fn.isGlobal);

  if (remap.size > 0) {
    rewriteFunctionValues(fn, remap);
  }
}

function collectCheckedParamBounds(fn: IRFunction): Map<ValueId, number> {
  const bounds = new Map<ValueId, number>();
  for (const stmt of fn.body.statements) {
    if (stmt.kind === 'ParamSizeCheck') {
      bounds.set(stmt.param, stmt.bound);
    }
  }
  return bounds;
}

/**
 * Returns the set of ValueIds whose every use in `fn` is as the condition of a non-tail
 * `Require` statement (where `OP_0 OP_NUMEQUALVERIFY` already takes 2 bytes, tying `OP_NOT OP_VERIFY`).
 */
function collectNonTailRequireOnlyIds(fn: IRFunction, useCounts: Map<ValueId, number>): Set<ValueId> {
  const nonTailReqUses = new Map<ValueId, number>();
  const walk = (block: IRBlock, isTailBlock: boolean): void => {
    for (let i = 0; i < block.statements.length; i += 1) {
      const stmt = block.statements[i];
      const isTailStmt = isTailBlock && i === block.statements.length - 1;
      if (stmt.kind === 'Require' && !isTailStmt) {
        nonTailReqUses.set(stmt.condition, (nonTailReqUses.get(stmt.condition) ?? 0) + 1);
      } else if (stmt.kind === 'Branch') {
        walk(stmt.thenBlock, false);
        if (stmt.elseBlock) walk(stmt.elseBlock, false);
      } else if (stmt.kind === 'Loop') {
        walk(stmt.body, false);
      }
    }
  };
  walk(fn.body, !fn.isGlobal);

  const result = new Set<ValueId>();
  for (const [id, reqCount] of nonTailReqUses) {
    if ((useCounts.get(id) ?? 0) === reqCount) {
      result.add(id);
    }
  }
  return result;
}

function knownExactByteLength(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const rid = resolve(id);
  const bound = checkedParamBounds.get(rid);
  if (bound !== undefined) return bound;
  if (visited.has(rid)) return undefined;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return undefined;

  switch (node.kind) {
    case 'Const':
      return node.value.kind === 'bytes' ? node.value.value.byteLength : undefined;
    case 'Param':
      return undefined;
    case 'SplitPart': {
      const splitNode = fn.values.get(resolve(node.split));
      if (splitNode?.kind !== 'Split') return undefined;
      const idxC = getConst(fn, resolve(splitNode.index));
      if (idxC?.kind !== 'int' || idxC.value < 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) return undefined;
      const k = Number(idxC.value);
      if (node.part === 0) return k;
      const baseLen = knownExactByteLength(fn, resolve, splitNode.input, checkedParamBounds, visited);
      return baseLen !== undefined && k <= baseLen ? baseLen - k : undefined;
    }
    case 'Binary':
      if (!node.numeric && node.op === BinaryOperator.PLUS) {
        const l = knownExactByteLength(fn, resolve, node.left, checkedParamBounds, visited);
        const r = knownExactByteLength(fn, resolve, node.right, checkedParamBounds, visited);
        return l !== undefined && r !== undefined ? l + r : undefined;
      }
      return undefined;
    case 'Unary':
      if (node.op === UnaryOperator.REVERSE || node.op === UnaryOperator.INVERT) {
        return knownExactByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'Cast':
      if (!node.isUnsafe && node.from === PrimitiveType.INT && node.to instanceof BytesType && node.to.bound !== undefined) {
        return node.to.bound;
      }
      if (node.isUnsafe || compileCast(node.from, node.to, node.isUnsafe).length === 0) {
        return knownExactByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'BuiltinCall':
      if (node.fn === GlobalFunction.TO_PADDED_BYTES && node.args.length === 2) {
        const lenC = getConst(fn, resolve(node.args[1]));
        if (lenC?.kind === 'int' && lenC.value >= 0n && lenC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
          return Number(lenC.value);
        }
      }
      if (node.fn === GlobalFunction.SHA256 || node.fn === GlobalFunction.HASH256) return 32;
      if (node.fn === GlobalFunction.RIPEMD160 || node.fn === GlobalFunction.SHA1 || node.fn === GlobalFunction.HASH160) {
        return 20;
      }
      return undefined;
    case 'Introspect':
      return node.op === UnaryOperator.INPUT_OUTPOINT_HASH ? 32 : undefined;
    case 'LockingBytecode':
      if (node.arg !== undefined) {
        const argLen = knownExactByteLength(fn, resolve, node.arg, checkedParamBounds, visited);
        if (argLen !== undefined) {
          if (node.className === Class.LOCKING_BYTECODE_P2PKH) return argLen + 5;
          if (node.className === Class.LOCKING_BYTECODE_P2SH20 || node.className === Class.LOCKING_BYTECODE_P2SH32) {
            return argLen + 3;
          }
        }
      }
      return undefined;
    default:
      return undefined;
  }
}

function knownMaxByteLength(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const exact = knownExactByteLength(fn, resolve, id, checkedParamBounds);
  if (exact !== undefined) return exact;
  const rid = resolve(id);
  if (visited.has(rid)) return undefined;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return undefined;

  switch (node.kind) {
    case 'Const':
      return encodeConstValue(node.value).byteLength;
    case 'Binary':
      if (!node.numeric && node.op === BinaryOperator.PLUS) {
        const l = knownMaxByteLength(fn, resolve, node.left, checkedParamBounds, visited);
        const r = knownMaxByteLength(fn, resolve, node.right, checkedParamBounds, visited);
        return l !== undefined && r !== undefined ? l + r : undefined;
      }
      return undefined;
    case 'Unary':
      if (node.op === UnaryOperator.REVERSE || node.op === UnaryOperator.INVERT) {
        return knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'Cast':
      if (!node.isUnsafe && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
        return knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      if (node.isUnsafe || compileCast(node.from, node.to, node.isUnsafe).length === 0) {
        return knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds, visited);
      }
      return undefined;
    case 'SplitPart': {
      const splitNode = fn.values.get(resolve(node.split));
      if (splitNode?.kind !== 'Split') return undefined;
      return knownMaxByteLength(fn, resolve, splitNode.input, checkedParamBounds, visited);
    }
    default:
      return undefined;
  }
}

function isDeeplyTotalWithBounds(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): boolean {
  const rid = resolve(id);
  if (visited.has(rid)) return true;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return false;
  if (node.kind === 'Cast' && node.proofObligation) return false;

  if (node.kind === 'Split') {
    const idxC = getConst(fn, resolve(node.index));
    if (idxC?.kind !== 'int' || idxC.value < 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) return false;
    const baseLen = knownExactByteLength(fn, resolve, node.input, checkedParamBounds);
    if (baseLen === undefined || Number(idxC.value) > baseLen) return false;
    return isDeeplyTotalWithBounds(fn, resolve, node.input, checkedParamBounds, visited);
  }

  if (node.kind === 'SplitPart') {
    return isDeeplyTotalWithBounds(fn, resolve, node.split, checkedParamBounds, visited);
  }

  if (node.kind === 'Binary' && !node.numeric && node.op === BinaryOperator.PLUS) {
    const lMax = knownMaxByteLength(fn, resolve, node.left, checkedParamBounds);
    const rMax = knownMaxByteLength(fn, resolve, node.right, checkedParamBounds);
    if (lMax === undefined || rMax === undefined || lMax + rMax > MAX_STACK_ITEM_SIZE) return false;
    return (
      isDeeplyTotalWithBounds(fn, resolve, node.left, checkedParamBounds, visited) &&
      isDeeplyTotalWithBounds(fn, resolve, node.right, checkedParamBounds, visited)
    );
  }

  if (node.kind === 'Cast' && !node.isUnsafe && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
    const opMax = knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds);
    if (opMax === undefined || opMax > MAX_STACK_ITEM_SIZE) return false;
    return isDeeplyTotalWithBounds(fn, resolve, node.operand, checkedParamBounds, visited);
  }

  if (
    node.kind === 'LockingBytecode' &&
    node.arg !== undefined &&
    (node.className === Class.LOCKING_BYTECODE_P2PKH ||
      node.className === Class.LOCKING_BYTECODE_P2SH20 ||
      node.className === Class.LOCKING_BYTECODE_P2SH32)
  ) {
    const argMax = knownMaxByteLength(fn, resolve, node.arg, checkedParamBounds);
    const overhead = node.className === Class.LOCKING_BYTECODE_P2PKH ? 5 : 3;
    if (argMax === undefined || argMax + overhead > MAX_STACK_ITEM_SIZE) return false;
    return isDeeplyTotalWithBounds(fn, resolve, node.arg, checkedParamBounds, visited);
  }

  if (!isLocallyTotal(fn.values, node)) return false;
  for (const opId of getNodeOperands(node)) {
    if (!isDeeplyTotalWithBounds(fn, resolve, opId, checkedParamBounds, visited)) return false;
  }
  return true;
}

function createConstIntNode(fn: IRFunction, value: bigint, location?: IRNode['location']): ValueId {
  const id = fn.nextValueId;
  fn.nextValueId += 1;
  fn.values.set(id, {
    id,
    kind: 'Const',
    type: PrimitiveType.INT,
    value: { kind: 'int', value },
    location,
  });
  return id;
}

function bigintGcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/**
 * Returns a sound upper bound (in VM number bytes) on the magnitude of an integer expression,
 * or `undefined` if unbounded. Used to prove arithmetic rewrites cannot drop a 10KB VM overflow trap.
 */
function knownMaxIntBytes(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  paramMaxIntBytes?: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const rid = resolve(id);
  if (visited.has(rid)) return undefined;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return undefined;

  switch (node.kind) {
    case 'Const':
      if (node.value.kind === 'int') return encodeInt(node.value.value).byteLength;
      if (node.value.kind === 'bool') return 1;
      return undefined;
    case 'Param':
      return paramMaxIntBytes?.get(rid);
    case 'Introspect':
      switch (node.op) {
        case NullaryOperator.INPUT_INDEX:
        case NullaryOperator.INPUT_COUNT:
        case NullaryOperator.OUTPUT_COUNT:
        case NullaryOperator.VERSION:
        case NullaryOperator.LOCKTIME:
        case UnaryOperator.INPUT_OUTPOINT_INDEX:
        case UnaryOperator.INPUT_SEQUENCE_NUMBER:
          return 5;
        case UnaryOperator.INPUT_VALUE:
        case UnaryOperator.OUTPUT_VALUE:
        case UnaryOperator.INPUT_TOKEN_AMOUNT:
        case UnaryOperator.OUTPUT_TOKEN_AMOUNT:
          return 9;
        default:
          return undefined;
      }
    case 'Unary':
      if (node.op === UnaryOperator.SIZE) return 3;
      if (node.op === UnaryOperator.NOT) return 1;
      if (node.op === UnaryOperator.NEGATE) {
        return knownMaxIntBytes(fn, resolve, node.operand, checkedParamBounds, paramMaxIntBytes, visited);
      }
      return undefined;
    case 'Cast':
      if (node.from instanceof BytesType && node.to === PrimitiveType.INT) {
        return knownMaxByteLength(fn, resolve, node.operand, checkedParamBounds);
      }
      if (node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL) return 1;
      return undefined;
    case 'Binary': {
      if (!node.numeric) {
        return node.op === BinaryOperator.EQ || node.op === BinaryOperator.NE ? 1 : undefined;
      }
      if (
        node.op === BinaryOperator.LT ||
        node.op === BinaryOperator.LE ||
        node.op === BinaryOperator.GT ||
        node.op === BinaryOperator.GE ||
        node.op === BinaryOperator.EQ ||
        node.op === BinaryOperator.NE ||
        node.op === BinaryOperator.AND ||
        node.op === BinaryOperator.OR
      ) {
        return 1;
      }
      const lb = knownMaxIntBytes(fn, resolve, node.left, checkedParamBounds, paramMaxIntBytes, visited);
      const rb = knownMaxIntBytes(fn, resolve, node.right, checkedParamBounds, paramMaxIntBytes, visited);
      if (node.op === BinaryOperator.PLUS || node.op === BinaryOperator.MINUS) {
        return lb !== undefined && rb !== undefined ? Math.max(lb, rb) + 1 : undefined;
      }
      if (node.op === BinaryOperator.MUL) {
        return lb !== undefined && rb !== undefined ? lb + rb : undefined;
      }
      if (node.op === BinaryOperator.DIV) {
        return lb;
      }
      if (node.op === BinaryOperator.MOD) {
        if (lb !== undefined && rb !== undefined) return Math.min(lb, rb);
        return lb ?? rb;
      }
      return undefined;
    }
    case 'BuiltinCall':
      if (node.fn === GlobalFunction.ABS && node.args.length === 1) {
        return knownMaxIntBytes(fn, resolve, node.args[0], checkedParamBounds, paramMaxIntBytes, visited);
      }
      if ((node.fn === GlobalFunction.MIN || node.fn === GlobalFunction.MAX) && node.args.length === 2) {
        const a = knownMaxIntBytes(fn, resolve, node.args[0], checkedParamBounds, paramMaxIntBytes, visited);
        const b = knownMaxIntBytes(fn, resolve, node.args[1], checkedParamBounds, paramMaxIntBytes, visited);
        return a !== undefined && b !== undefined ? Math.max(a, b) : undefined;
      }
      if (
        node.fn === GlobalFunction.WITHIN ||
        node.fn === GlobalFunction.CHECKSIG ||
        node.fn === GlobalFunction.CHECKDATASIG
      ) {
        return 1;
      }
      return undefined;
    default:
      return undefined;
  }
}

function computeGlobalParamMaxIntBytes(contract: IRContract): Map<string, Map<ValueId, number>> {
  const byName = new Map<string, IRFunction>();
  for (const g of contract.globalFunctions) {
    if (!g.isRecursive && !g.asmBody) byName.set(g.name, g);
  }
  const allFns = [...contract.functions, ...contract.globalFunctions];
  // Collect call-site argument lists per global function name
  const callSites = new Map<string, Array<{ caller: IRFunction; args: ValueId[] }>>();
  for (const fn of allFns) {
    for (const node of fn.values.values()) {
      if (node.kind === 'UserCall' && byName.has(node.fnName)) {
        const list = callSites.get(node.fnName) ?? [];
        list.push({ caller: fn, args: node.args });
        callSites.set(node.fnName, list);
      }
    }
    const scanBlock = (block: IRBlock): void => {
      for (const stmt of block.statements) {
        if (stmt.kind === 'UserCallStmt' && byName.has(stmt.fnName)) {
          const list = callSites.get(stmt.fnName) ?? [];
          list.push({ caller: fn, args: stmt.args });
          callSites.set(stmt.fnName, list);
        } else if (stmt.kind === 'Branch') {
          scanBlock(stmt.thenBlock);
          if (stmt.elseBlock) scanBlock(stmt.elseBlock);
        } else if (stmt.kind === 'Loop') {
          scanBlock(stmt.body);
        }
      }
    };
    scanBlock(fn.body);
  }

  const result = new Map<string, Map<ValueId, number>>();
  const idFn = (x: ValueId): ValueId => x;
  for (const [name, g] of byName) {
    const sites = callSites.get(name);
    if (!sites || sites.length === 0) continue;
    const params = g.parameters ?? [];
    const paramIdByName = new Map<string, ValueId>();
    for (const [pid, pNode] of g.values) {
      if (pNode.kind === 'Param' && pNode.paramRole === 'global') {
        paramIdByName.set(pNode.paramName, pid);
      }
    }
    const gMap = new Map<ValueId, number>();
    for (let i = 0; i < params.length; i += 1) {
      const pid = paramIdByName.get(params[i].name);
      if (pid === undefined) continue;
      let maxBound: number | undefined = 0;
      for (const site of sites) {
        if (i >= site.args.length) {
          maxBound = undefined;
          break;
        }
        const callerChecked = collectCheckedParamBounds(site.caller);
        const b = knownMaxIntBytes(site.caller, idFn, site.args[i], callerChecked);
        if (b === undefined) {
          maxBound = undefined;
          break;
        }
        maxBound = Math.max(maxBound, b);
      }
      if (maxBound !== undefined && maxBound > 0) {
        gMap.set(pid, maxBound);
      }
    }
    if (gMap.size > 0) {
      result.set(name, gMap);
    }
  }
  return result;
}

function producesBool01(node: IRNode): boolean {
  switch (node.kind) {
    case 'Const':
      return node.value.kind === 'bool';
    case 'Unary':
      return node.op === UnaryOperator.NOT;
    case 'Binary':
      return (
        node.op === BinaryOperator.LT ||
        node.op === BinaryOperator.LE ||
        node.op === BinaryOperator.GT ||
        node.op === BinaryOperator.GE ||
        node.op === BinaryOperator.EQ ||
        node.op === BinaryOperator.NE ||
        node.op === BinaryOperator.AND ||
        node.op === BinaryOperator.OR
      );
    case 'Cast':
      return !node.isUnsafe && node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL;
    case 'BuiltinCall':
      return (
        node.fn === GlobalFunction.WITHIN || node.fn === GlobalFunction.CHECKSIG || node.fn === GlobalFunction.CHECKDATASIG
      );
    case 'MultiSig':
      return true;
    default:
      return false;
  }
}

interface WithinBound {
  x: ValueId;
  bound: ValueId;
  kind: 'min' | 'max';
}

function extractWithinBounds(fn: IRFunction, cmpId: ValueId): WithinBound[] {
  const cmp = fn.values.get(cmpId);
  if (!cmp || cmp.kind !== 'Binary' || !cmp.numeric) return [];
  const results: WithinBound[] = [];
  const lc = getConst(fn, cmp.left);
  const rc = getConst(fn, cmp.right);

  if (cmp.op === BinaryOperator.GE) {
    // left >= right => x=left, min=right
    results.push({ x: cmp.left, bound: cmp.right, kind: 'min' });
  } else if (cmp.op === BinaryOperator.LE) {
    // left <= right => x=right, min=left
    results.push({ x: cmp.right, bound: cmp.left, kind: 'min' });
    // Also if right is const c and c+1 has <= byte size: left <= c => x=left, max=c+1
    if (rc?.kind === 'int' && inVmIntRange(rc.value + 1n)) {
      const next = rc.value + 1n;
      if (constByteSize({ kind: 'int', value: next }) <= constByteSize(rc)) {
        results.push({ x: cmp.left, bound: createConstIntNode(fn, next, cmp.location), kind: 'max' });
      }
    }
  } else if (cmp.op === BinaryOperator.LT) {
    // left < right => x=left, max=right
    results.push({ x: cmp.left, bound: cmp.right, kind: 'max' });
    // Also if left is const c and c+1 has <= byte size: c < right => x=right, min=c+1
    if (lc?.kind === 'int' && inVmIntRange(lc.value + 1n)) {
      const next = lc.value + 1n;
      if (constByteSize({ kind: 'int', value: next }) <= constByteSize(lc)) {
        results.push({ x: cmp.right, bound: createConstIntNode(fn, next, cmp.location), kind: 'min' });
      }
    }
  } else if (cmp.op === BinaryOperator.GT) {
    // left > right => x=right, max=left
    results.push({ x: cmp.right, bound: cmp.left, kind: 'max' });
    // Also if right is const c and c+1 has <= byte size: left > c => x=left, min=c+1
    if (rc?.kind === 'int' && inVmIntRange(rc.value + 1n)) {
      const next = rc.value + 1n;
      if (constByteSize({ kind: 'int', value: next }) <= constByteSize(rc)) {
        results.push({ x: cmp.left, bound: createConstIntNode(fn, next, cmp.location), kind: 'min' });
      }
    }
  }
  return results;
}

function trySynthesizeWithin(fn: IRFunction, id: ValueId, node: IRBinaryNode): IRNode | undefined {
  const leftBounds = extractWithinBounds(fn, node.left);
  if (leftBounds.length === 0) return undefined;
  const rightBounds = extractWithinBounds(fn, node.right);
  if (rightBounds.length === 0) return undefined;

  for (const lb of leftBounds) {
    for (const rb of rightBounds) {
      if (lb.x !== rb.x || lb.kind === rb.kind) continue;
      const xNode = fn.values.get(lb.x);
      if (!xNode) continue;
      if (xNode.kind === 'UserCall' && !xNode.isPure) continue;
      const minId = lb.kind === 'min' ? lb.bound : rb.bound;
      const maxId = lb.kind === 'max' ? lb.bound : rb.bound;
      return {
        id,
        kind: 'BuiltinCall',
        type: PrimitiveType.BOOL,
        fn: GlobalFunction.WITHIN,
        args: [lb.x, minId, maxId],
        location: node.location,
        name: node.name,
      };
    }
  }
  return undefined;
}

/**
 * Factors shared boolean subexpressions out of eager disjunctions of conjunctions
 * (`(p && q) || (p && r) => p && (q || r)`) and duals (`(p || q) && (p || r) => p || (q && r)`).
 * Because Bitcoin Script's `OP_BOOLAND`/`OP_BOOLOR` are eager, associative, commutative, and
 * distributive over all VM numbers, factoring preserves exact traps and strictly reduces ops.
 */
function factorBooleanChains(fn: IRFunction): void {
  const parentOps = new Map<ValueId, Set<BinaryOperator>>();
  for (const node of fn.values.values()) {
    if (node.kind === 'Binary' && node.numeric && (node.op === BinaryOperator.OR || node.op === BinaryOperator.AND)) {
      for (const child of [node.left, node.right]) {
        let s = parentOps.get(child);
        if (!s) {
          s = new Set();
          parentOps.set(child, s);
        }
        s.add(node.op);
      }
    }
  }

  const flattenOp = (id: ValueId, op: BinaryOperator, out: ValueId[]): void => {
    const n = fn.values.get(id);
    if (n?.kind === 'Binary' && n.numeric && n.op === op) {
      flattenOp(n.left, op, out);
      flattenOp(n.right, op, out);
    } else {
      out.push(id);
    }
  };

  const makeBinary = (op: BinaryOperator, left: ValueId, right: ValueId, loc?: IRNode['location']): ValueId => {
    const id = fn.nextValueId;
    fn.nextValueId += 1;
    fn.values.set(id, {
      id,
      kind: 'Binary',
      type: PrimitiveType.BOOL,
      op,
      left,
      right,
      numeric: true,
      location: loc,
    });
    return id;
  };

  const buildChain = (op: BinaryOperator, items: ValueId[], loc?: IRNode['location']): ValueId => {
    let acc = items[0];
    for (let i = 1; i < items.length; i += 1) {
      acc = makeBinary(op, acc, items[i], loc);
    }
    return acc;
  };

  const factorTerms = (
    outerOp: BinaryOperator,
    innerOp: BinaryOperator,
    termFactors: ValueId[][],
    loc?: IRNode['location'],
  ): { expr: ValueId; changed: boolean } => {
    const counts = new Map<ValueId, number>();
    for (const factors of termFactors) {
      if (factors.length < 2) continue;
      for (const f of new Set(factors)) {
        const fNode = fn.values.get(f);
        if (fNode?.kind === 'UserCall' && !fNode.isPure) continue;
        counts.set(f, (counts.get(f) ?? 0) + 1);
      }
    }

    let bestFactor: ValueId | undefined;
    let bestCount = 1;
    for (const [f, c] of counts) {
      if (c > bestCount) {
        bestCount = c;
        bestFactor = f;
      }
    }

    if (bestFactor === undefined) {
      const rebuilt = termFactors.map((fs) => buildChain(innerOp, fs, loc));
      return { expr: buildChain(outerOp, rebuilt, loc), changed: false };
    }

    const withFactor: ValueId[][] = [];
    const withoutFactor: ValueId[][] = [];
    for (const factors of termFactors) {
      const idx = factors.length >= 2 ? factors.indexOf(bestFactor) : -1;
      if (idx !== -1) {
        const rest = factors.filter((_, k) => k !== idx);
        withFactor.push(rest);
      } else {
        withoutFactor.push(factors);
      }
    }

    const innerFactored = factorTerms(outerOp, innerOp, withFactor, loc);
    const factoredTerm = makeBinary(innerOp, bestFactor, innerFactored.expr, loc);

    if (withoutFactor.length === 0) {
      return { expr: factoredTerm, changed: true };
    }
    const restFactored = factorTerms(outerOp, innerOp, withoutFactor, loc);
    return { expr: makeBinary(outerOp, restFactored.expr, factoredTerm, loc), changed: true };
  };

  const remap = new Map<ValueId, ValueId>();
  const ids = [...fn.values.keys()].sort((a, b) => a - b);
  for (const id of ids) {
    const node = fn.values.get(id);
    if (!node || node.kind !== 'Binary' || !node.numeric) continue;
    if (node.op !== BinaryOperator.OR && node.op !== BinaryOperator.AND) continue;
    if (parentOps.get(id)?.has(node.op)) continue;

    const outerOp = node.op;
    const innerOp = outerOp === BinaryOperator.OR ? BinaryOperator.AND : BinaryOperator.OR;
    const rawTerms: ValueId[] = [];
    flattenOp(id, outerOp, rawTerms);
    if (rawTerms.length < 2) continue;

    const termFactors = rawTerms.map((t) => {
      const fs: ValueId[] = [];
      flattenOp(t, innerOp, fs);
      return fs;
    });

    const hasShared = (() => {
      const seen = new Set<ValueId>();
      for (const fs of termFactors) {
        if (fs.length < 2) continue;
        for (const f of new Set(fs)) {
          if (seen.has(f)) return true;
          seen.add(f);
        }
      }
      return false;
    })();
    if (!hasShared) continue;

    const res = factorTerms(outerOp, innerOp, termFactors, node.location);
    if (res.changed) {
      remap.set(id, res.expr);
    }
  }

  if (remap.size > 0) {
    rewriteFunctionValues(fn, remap);
  }
}

/**
 * Splits `Require(a && b)` into `Require(a); Require(b)` whenever both `a` and `b`
 * are guaranteed to produce valid minimally-encoded VM numbers. Enables `OP_EQUALVERIFY` /
 * `OP_NUMEQUALVERIFY` / `OP_CHECKSIGVERIFY` fusion on each conjunct and lowers stack pressure.
 */
function splitConjunctionRequires(fn: IRFunction): void {
  const splitCond = (id: ValueId, out: ValueId[]): void => {
    const node = fn.values.get(id);
    if (node?.kind === 'Binary' && node.numeric && node.op === BinaryOperator.AND) {
      const lNode = fn.values.get(node.left);
      const rNode = fn.values.get(node.right);
      if (lNode && rNode && producesValidVmNumber(lNode) && producesValidVmNumber(rNode)) {
        splitCond(node.left, out);
        splitCond(node.right, out);
        return;
      }
    }
    out.push(id);
  };

  const walkBlock = (block: IRBlock): void => {
    const next: IRStatement[] = [];
    for (const stmt of block.statements) {
      if (stmt.kind === 'Require') {
        const parts: ValueId[] = [];
        splitCond(stmt.condition, parts);
        if (parts.length > 1) {
          for (const part of parts) {
            next.push({ ...stmt, condition: part });
          }
          continue;
        }
      } else if (stmt.kind === 'Branch') {
        walkBlock(stmt.thenBlock);
        if (stmt.elseBlock) walkBlock(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        walkBlock(stmt.body);
      }
      next.push(stmt);
    }
    block.statements = next;
  };

  walkBlock(fn.body);
}

interface BlockValueUsage {
  uncondInBlock: Map<IRBlock, Set<ValueId>>;
  usedInBlocks: Map<ValueId, Set<IRBlock>>;
}

function computeBlockValueUsage(fn: IRFunction): BlockValueUsage {
  const directPhiUses = computeDirectPhiUses(fn);
  const uncondInBlock = new Map<IRBlock, Set<ValueId>>();
  const usedInBlocks = new Map<ValueId, Set<IRBlock>>();

  const recordUse = (id: ValueId, block: IRBlock, targetUncond?: Set<ValueId>, visited = new Set<ValueId>()): void => {
    if (visited.has(id)) return;
    visited.add(id);
    if (targetUncond) targetUncond.add(id);
    let blocks = usedInBlocks.get(id);
    if (!blocks) {
      blocks = new Set<IRBlock>();
      usedInBlocks.set(id, blocks);
    }
    blocks.add(block);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) {
      recordUse(opId, block, targetUncond, visited);
    }
  };

  const walkBlock = (block: IRBlock, inheritedUncond: Set<ValueId>, extraUncondRoots: ValueId[]): void => {
    const blockUncond = new Set<ValueId>(inheritedUncond);
    for (const rootId of extraUncondRoots) {
      recordUse(rootId, block, blockUncond);
    }

    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          recordUse(stmt.condition, block, blockUncond);
          break;
        case 'TimeCheck':
          recordUse(stmt.value, block, blockUncond);
          break;
        case 'ParamSizeCheck':
          recordUse(stmt.param, block, blockUncond);
          break;
        case 'KeepAlive':
          recordUse(stmt.value, block, blockUncond);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') recordUse(arg.value, block, blockUncond);
          }
          break;
        case 'UserCallStmt':
          for (const argId of stmt.args) recordUse(argId, block, blockUncond);
          break;
        case 'Return':
          for (const valId of stmt.values) recordUse(valId, block, blockUncond);
          break;
        case 'Branch':
          recordUse(stmt.condition, block, blockUncond);
          if (!stmt.elseBlock) {
            for (const phi of stmt.phis) {
              if (directPhiUses.has(phi.id)) {
                recordUse(phi.elseVal, block);
              }
            }
          }
          break;
        case 'Loop':
          for (const h of stmt.hoisted) recordUse(h, block, blockUncond);
          for (const phi of stmt.phis) recordUse(phi.initVal, block, blockUncond);
          if (stmt.loopKind !== 'doWhile') {
            recordUse(stmt.condition, block, blockUncond);
          }
          break;
      }
    }

    uncondInBlock.set(block, blockUncond);

    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        const thenRoots: ValueId[] = [];
        const elseRoots: ValueId[] = [];
        for (const phi of stmt.phis) {
          if (directPhiUses.has(phi.id)) {
            thenRoots.push(phi.thenVal);
            elseRoots.push(phi.elseVal);
          }
        }
        walkBlock(stmt.thenBlock, blockUncond, thenRoots);
        if (stmt.elseBlock) {
          walkBlock(stmt.elseBlock, blockUncond, elseRoots);
        }
      } else if (stmt.kind === 'Loop') {
        const bodyRoots: ValueId[] = [];
        for (const phi of stmt.phis) {
          if (directPhiUses.has(phi.id) || directPhiUses.has(phi.exitId)) {
            bodyRoots.push(phi.nextVal);
          }
        }
        if (stmt.loopKind === 'doWhile') {
          bodyRoots.push(stmt.condition);
        }
        walkBlock(stmt.body, blockUncond, bodyRoots);
      }
    }
  };

  walkBlock(fn.body, new Set<ValueId>(), []);
  return { uncondInBlock, usedInBlocks };
}

function isSiblingPart0LiveAtAllUses(
  usage: BlockValueUsage,
  splitPart0BySplit: Map<ValueId, ValueId[]>,
  part1Id: ValueId,
  splitId: ValueId,
): boolean {
  const part0Ids = splitPart0BySplit.get(splitId);
  if (!part0Ids || part0Ids.length === 0) return false;
  const useBlocks = usage.usedInBlocks.get(part1Id);
  if (!useBlocks || useBlocks.size === 0) return false;
  for (const block of useBlocks) {
    const uncond = usage.uncondInBlock.get(block);
    if (!uncond || !part0Ids.some((p0) => uncond.has(p0))) return false;
  }
  return true;
}

function findUintPassthroughSource(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  splitInputId: ValueId,
  width: number,
  checkedParamBounds: Map<ValueId, number>,
): ValueId | undefined {
  const num2BinNode = fn.values.get(resolve(splitInputId));
  if (!num2BinNode) return undefined;

  let intArgId: ValueId | undefined;
  if (
    num2BinNode.kind === 'BuiltinCall' &&
    num2BinNode.fn === GlobalFunction.TO_PADDED_BYTES &&
    num2BinNode.args.length === 2
  ) {
    const lenC = getConst(fn, resolve(num2BinNode.args[1]));
    if (lenC?.kind === 'int' && lenC.value === BigInt(width + 1)) {
      intArgId = resolve(num2BinNode.args[0]);
    }
  } else if (
    num2BinNode.kind === 'Cast' &&
    !num2BinNode.isUnsafe &&
    num2BinNode.from === PrimitiveType.INT &&
    num2BinNode.to instanceof BytesType &&
    num2BinNode.to.bound === width + 1
  ) {
    intArgId = resolve(num2BinNode.operand);
  }
  if (intArgId === undefined) return undefined;

  const castNode = fn.values.get(intArgId);
  if (
    !castNode ||
    castNode.kind !== 'Cast' ||
    castNode.isUnsafe ||
    !(castNode.from instanceof BytesType) ||
    castNode.to !== PrimitiveType.INT
  ) {
    return undefined;
  }

  const catNode = fn.values.get(resolve(castNode.operand));
  if (!catNode || catNode.kind !== 'Binary' || catNode.numeric || catNode.op !== BinaryOperator.PLUS) {
    return undefined;
  }

  const rhsC = getConst(fn, resolve(catNode.right));
  if (rhsC?.kind !== 'bytes' || rhsC.value.byteLength !== 1 || rhsC.value[0] !== 0x00) {
    return undefined;
  }

  const srcId = resolve(catNode.left);
  if (knownExactByteLength(fn, resolve, srcId, checkedParamBounds) !== width) {
    return undefined;
  }
  return srcId;
}

function findSameWidthPaddedInner(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  operandId: ValueId,
  targetLen: number,
): ValueId | undefined {
  const opNode = fn.values.get(resolve(operandId));
  if (
    !opNode ||
    opNode.kind !== 'Cast' ||
    opNode.isUnsafe ||
    !(opNode.from instanceof BytesType) ||
    opNode.to !== PrimitiveType.INT
  ) {
    return undefined;
  }

  const innerId = resolve(opNode.operand);
  const innerNode = fn.values.get(innerId);
  if (!innerNode) return undefined;

  if (innerNode.kind === 'BuiltinCall' && innerNode.fn === GlobalFunction.TO_PADDED_BYTES && innerNode.args.length === 2) {
    const innerLen = getConst(fn, resolve(innerNode.args[1]));
    const srcNode = fn.values.get(resolve(innerNode.args[0]));
    if (innerLen?.kind === 'int' && innerLen.value === BigInt(targetLen) && srcNode && producesValidVmNumber(srcNode)) {
      return innerId;
    }
  }

  if (
    innerNode.kind === 'Cast' &&
    !innerNode.isUnsafe &&
    innerNode.from === PrimitiveType.INT &&
    innerNode.to instanceof BytesType &&
    innerNode.to.bound === targetLen
  ) {
    const srcNode = fn.values.get(resolve(innerNode.operand));
    if (srcNode && producesValidVmNumber(srcNode)) {
      return innerId;
    }
  }

  return undefined;
}

function matchNonNegativePaddedConst(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
): { val: bigint; width: number } | undefined {
  const node = fn.values.get(resolve(id));
  if (!node) return undefined;
  if (node.kind === 'BuiltinCall' && node.fn === GlobalFunction.TO_PADDED_BYTES && node.args.length === 2) {
    const valC = getConst(fn, resolve(node.args[0]));
    const lenC = getConst(fn, resolve(node.args[1]));
    if (
      valC?.kind === 'int' &&
      valC.value >= 0n &&
      lenC?.kind === 'int' &&
      lenC.value >= 1n &&
      lenC.value <= BigInt(MAX_STACK_ITEM_SIZE)
    ) {
      const width = Number(lenC.value);
      if (encodeInt(valC.value).byteLength <= width) {
        return { val: valC.value, width };
      }
    }
    return undefined;
  }
  if (
    node.kind === 'Cast' &&
    !node.isUnsafe &&
    !node.proofObligation &&
    node.from === PrimitiveType.INT &&
    node.to instanceof BytesType &&
    node.to.bound !== undefined &&
    node.to.bound >= 1 &&
    node.to.bound <= MAX_STACK_ITEM_SIZE
  ) {
    const valC = getConst(fn, resolve(node.operand));
    if (valC?.kind === 'int' && valC.value >= 0n && encodeInt(valC.value).byteLength <= node.to.bound) {
      return { val: valC.value, width: node.to.bound };
    }
    return undefined;
  }
  if (node.kind === 'Const' && node.value.kind === 'bytes') {
    const b = node.value.value;
    if (b.byteLength < 1 || b.byteLength > MAX_STACK_ITEM_SIZE) return undefined;
    if (b.every((x) => x === 0)) {
      return { val: 0n, width: b.byteLength };
    }
    if ((b[b.byteLength - 1] & 0x80) !== 0) return undefined;
    try {
      const decoded = decodeIntFromFixedBytes(b);
      if (decoded < 0n) return undefined;
      const encoded = encodeInt(decoded);
      if (encoded.byteLength > b.byteLength) return undefined;
      const padded = padMinimallyEncodedVmNumber(encoded, b.byteLength);
      if (padded.byteLength === b.byteLength && padded.every((x, i) => x === b[i])) {
        return { val: decoded, width: b.byteLength };
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function matchAllZeroConstantLength(fn: IRFunction, resolve: (id: ValueId) => ValueId, id: ValueId): number | undefined {
  const m = matchNonNegativePaddedConst(fn, resolve, id);
  return m !== undefined && m.val === 0n ? m.width : undefined;
}

function createPaddedConstNode(fn: IRFunction, val: bigint, totalLen: number, location?: IRNode['location']): ValueId {
  const valConstId = createConstIntNode(fn, val, location);
  const lenConstId = createConstIntNode(fn, BigInt(totalLen), location);
  const padId = fn.nextValueId;
  fn.nextValueId += 1;
  fn.values.set(padId, {
    id: padId,
    kind: 'BuiltinCall',
    type: new BytesType(totalLen),
    fn: GlobalFunction.TO_PADDED_BYTES,
    args: [valConstId, lenConstId],
    location,
  });
  return padId;
}

function tryFuseZeroPaddedCat(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  node: IRBinaryNode,
): IRNode | undefined {
  const rhsZeros = matchAllZeroConstantLength(fn, resolve, node.right);
  if (rhsZeros !== undefined) {
    // 1. Direct: `pad(v, K1) + zero(K2) => pad(v, K1 + K2)`
    const lhsPad = matchNonNegativePaddedConst(fn, resolve, node.left);
    if (lhsPad !== undefined && lhsPad.width + rhsZeros <= MAX_STACK_ITEM_SIZE) {
      const totalLen = lhsPad.width + rhsZeros;
      const fusedCost =
        constByteSize({ kind: 'int', value: lhsPad.val }) + constByteSize({ kind: 'int', value: BigInt(totalLen) }) + 1;
      const beforeCost = estimateReemitCost(node.left, fn.values) + estimateReemitCost(node.right, fn.values) + 1;
      if (fusedCost <= beforeCost) {
        const valConstId = createConstIntNode(fn, lhsPad.val, node.location);
        const lenConstId = createConstIntNode(fn, BigInt(totalLen), node.location);
        return {
          id,
          kind: 'BuiltinCall',
          type: new BytesType(totalLen),
          fn: GlobalFunction.TO_PADDED_BYTES,
          args: [valConstId, lenConstId],
          location: node.location,
          name: node.name,
        };
      }
    }
    // 2. Left-associated: `(expr + pad(v, K1)) + zero(K2) => expr + pad(v, K1 + K2)`
    const leftNode = fn.values.get(node.left);
    if (leftNode?.kind === 'Binary' && !leftNode.numeric && leftNode.op === BinaryOperator.PLUS) {
      const midPad = matchNonNegativePaddedConst(fn, resolve, leftNode.right);
      if (midPad !== undefined && midPad.width + rhsZeros <= MAX_STACK_ITEM_SIZE) {
        const totalLen = midPad.width + rhsZeros;
        const fusedCost =
          constByteSize({ kind: 'int', value: midPad.val }) + constByteSize({ kind: 'int', value: BigInt(totalLen) }) + 1;
        const beforeCost = estimateReemitCost(leftNode.right, fn.values) + estimateReemitCost(node.right, fn.values) + 1;
        if (fusedCost <= beforeCost) {
          const padId = createPaddedConstNode(fn, midPad.val, totalLen, node.location);
          return { ...node, left: leftNode.left, right: padId };
        }
      }
    }
  }
  // 3. Right-associated: `pad(v, K1) + (zero(K2) + expr) => pad(v, K1 + K2) + expr`
  const lhsPad = matchNonNegativePaddedConst(fn, resolve, node.left);
  if (lhsPad !== undefined) {
    const rightNode = fn.values.get(node.right);
    if (rightNode?.kind === 'Binary' && !rightNode.numeric && rightNode.op === BinaryOperator.PLUS) {
      const midZeros = matchAllZeroConstantLength(fn, resolve, rightNode.left);
      if (midZeros !== undefined && lhsPad.width + midZeros <= MAX_STACK_ITEM_SIZE) {
        const totalLen = lhsPad.width + midZeros;
        const fusedCost =
          constByteSize({ kind: 'int', value: lhsPad.val }) + constByteSize({ kind: 'int', value: BigInt(totalLen) }) + 1;
        const beforeCost = estimateReemitCost(node.left, fn.values) + estimateReemitCost(rightNode.left, fn.values) + 1;
        if (fusedCost <= beforeCost) {
          const padId = createPaddedConstNode(fn, lhsPad.val, totalLen, node.location);
          return { ...node, left: padId, right: rightNode.right };
        }
      }
    }
  }
  return undefined;
}

function matchUnsignedIntUnpack(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
): { src: ValueId; width: number } | undefined {
  const castNode = fn.values.get(resolve(id));
  if (
    !castNode ||
    castNode.kind !== 'Cast' ||
    castNode.isUnsafe ||
    castNode.proofObligation ||
    !(castNode.from instanceof BytesType) ||
    castNode.to !== PrimitiveType.INT
  ) {
    return undefined;
  }
  const catNode = fn.values.get(resolve(castNode.operand));
  if (!catNode || catNode.kind !== 'Binary' || catNode.numeric || catNode.op !== BinaryOperator.PLUS) {
    return undefined;
  }
  const rhsC = getConst(fn, resolve(catNode.right));
  if (rhsC?.kind !== 'bytes' || rhsC.value.byteLength !== 1 || rhsC.value[0] !== 0x00) {
    return undefined;
  }
  const src = resolve(catNode.left);
  const width = knownExactByteLength(fn, resolve, src, checkedParamBounds);
  if (width === undefined || width < 1 || width > MAX_STACK_ITEM_SIZE - 1) return undefined;
  return { src, width };
}

function matchSignedIntUnpack(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
): { src: ValueId; width: number } | undefined {
  const castNode = fn.values.get(resolve(id));
  if (
    !castNode ||
    castNode.kind !== 'Cast' ||
    castNode.isUnsafe ||
    castNode.proofObligation ||
    !(castNode.from instanceof BytesType) ||
    castNode.to !== PrimitiveType.INT
  ) {
    return undefined;
  }
  const src = resolve(castNode.operand);
  const width = knownExactByteLength(fn, resolve, src, checkedParamBounds);
  if (width === undefined || width < 1 || width > MAX_STACK_ITEM_SIZE) return undefined;
  return { src, width };
}

function encodeUnsignedFixedBytes(value: bigint, width: number): Uint8Array | undefined {
  if (value < 0n) return undefined;
  const out = new Uint8Array(width);
  let cur = value;
  for (let i = 0; i < width; i += 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  if (cur !== 0n) return undefined;
  return out;
}

function evalRangeComparison(
  op: BinaryOperator,
  relation: 'always_lt' | 'always_gt' | 'always_ge' | 'always_le',
): boolean | undefined {
  switch (relation) {
    case 'always_lt':
      if (op === BinaryOperator.LT || op === BinaryOperator.LE || op === BinaryOperator.NE) return true;
      if (op === BinaryOperator.EQ || op === BinaryOperator.GT || op === BinaryOperator.GE) return false;
      return undefined;
    case 'always_gt':
      if (op === BinaryOperator.GT || op === BinaryOperator.GE || op === BinaryOperator.NE) return true;
      if (op === BinaryOperator.EQ || op === BinaryOperator.LT || op === BinaryOperator.LE) return false;
      return undefined;
    case 'always_ge':
      if (op === BinaryOperator.GE) return true;
      if (op === BinaryOperator.LT) return false;
      return undefined;
    case 'always_le':
      if (op === BinaryOperator.LE) return true;
      if (op === BinaryOperator.GT) return false;
      return undefined;
  }
}

function simplifyFixedIntConstComparison(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  node: IRBinaryNode,
  exprId: ValueId,
  op: BinaryOperator,
  constVal: bigint,
  checkedParamBounds: Map<ValueId, number>,
  useCounts: Map<ValueId, number>,
  nonTailRequireOnly: Set<ValueId>,
): boolean {
  const constCost = constByteSize({ kind: 'int', value: constVal });
  const exprUses = useCounts.get(exprId) ?? 0;

  // Case 1: Unsigned uintN unpack `int(a + 0x00)` where |a| == K <= 9999
  const unsigned = matchUnsignedIntUnpack(fn, resolve, exprId, checkedParamBounds);
  if (unsigned) {
    const { src, width } = unsigned;
    const encoded = encodeUnsignedFixedBytes(constVal, width);
    // Out-of-range or boundary tautology (only fold to bool when `src` is deeply total!)
    let rel: 'always_lt' | 'always_gt' | 'always_ge' | 'always_le' | undefined;
    if (constVal < 0n) {
      rel = 'always_gt';
    } else if (encoded === undefined) {
      rel = 'always_lt';
    } else if (constVal === 0n) {
      rel = 'always_ge';
    } else if (encoded.every((b) => b === 0xff)) {
      rel = 'always_le';
    }
    if (rel !== undefined) {
      const folded = evalRangeComparison(op, rel);
      if (folded !== undefined && isDeeplyTotalWithBounds(fn, resolve, src, checkedParamBounds)) {
        fn.values.set(id, {
          id,
          kind: 'Const',
          type: node.type,
          value: { kind: 'bool', value: folded },
          location: node.location,
          name: node.name,
        });
        return true;
      }
    }
    // In-range `== C` / `!= C`: collapse to `src == <K-byte LE unsigned C>` when byte-profitable
    // Account for `== 0 => OP_NOT` (1B when not non-tail Require-only) and `!= 0 => OP_0NOTEQUAL` (1B).
    if (encoded !== undefined && (op === BinaryOperator.EQ || op === BinaryOperator.NE)) {
      const unpackCost = exprUses <= 1 ? 4 : 0; // `00 OP_CAT OP_BIN2NUM` = 4B
      const cmpCost = constVal === 0n && (op === BinaryOperator.NE || !nonTailRequireOnly.has(id)) ? 1 : constCost + 1;
      const beforeBytes = unpackCost + cmpCost;
      const afterBytes = constByteSize({ kind: 'bytes', value: encoded }) + (op === BinaryOperator.EQ ? 1 : 2);
      if (afterBytes <= beforeBytes) {
        const constId = fn.nextValueId;
        fn.nextValueId += 1;
        fn.values.set(constId, {
          id: constId,
          kind: 'Const',
          type: new BytesType(width),
          value: { kind: 'bytes', value: encoded },
          location: node.location,
        });
        fn.values.set(id, { ...node, op, numeric: false, left: src, right: constId });
        return true;
      }
    }
    return false;
  }

  // Case 2: Signed intN unpack `int(a)` where |a| == K <= 10000
  const signed = matchSignedIntUnpack(fn, resolve, exprId, checkedParamBounds);
  if (signed) {
    const { src, width } = signed;
    const minEncoded = encodeInt(constVal);
    // Out-of-range check: `|constVal| > 2^(8K-1) - 1` iff `encodeInt(constVal).byteLength > K`
    if (minEncoded.byteLength > width) {
      const rel = constVal > 0n ? 'always_lt' : 'always_gt';
      const folded = evalRangeComparison(op, rel);
      if (folded !== undefined && isDeeplyTotalWithBounds(fn, resolve, src, checkedParamBounds)) {
        fn.values.set(id, {
          id,
          kind: 'Const',
          type: node.type,
          value: { kind: 'bool', value: folded },
          location: node.location,
          name: node.name,
        });
        return true;
      }
      return false;
    }
    // In-range non-zero `== C` / `!= C`: every non-zero int in [-maxSigned, +maxSigned] has a UNIQUE K-byte encoding!
    // (NEVER for C === 0n, since both +0 `00..00` and -0 `00..80` decode to 0.)
    if (constVal !== 0n && exprUses <= 1 && (op === BinaryOperator.EQ || op === BinaryOperator.NE)) {
      const padded = padMinimallyEncodedVmNumber(minEncoded, width);
      const beforeBytes = 1 + constCost + 1; // `OP_BIN2NUM` + C + `OP_NUMEQUAL`/`OP_NUMNOTEQUAL`
      const afterBytes = constByteSize({ kind: 'bytes', value: padded }) + (op === BinaryOperator.EQ ? 1 : 2);
      if (afterBytes <= beforeBytes) {
        const constId = fn.nextValueId;
        fn.nextValueId += 1;
        fn.values.set(constId, {
          id: constId,
          kind: 'Const',
          type: new BytesType(width),
          value: { kind: 'bytes', value: padded },
          location: node.location,
        });
        fn.values.set(id, { ...node, op, numeric: false, left: src, right: constId });
        return true;
      }
    }
  }
  return false;
}

function findLosslessWidenedInt(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  operandId: ValueId,
  checkedParamBounds: Map<ValueId, number>,
): ValueId | undefined {
  const inner = fn.values.get(resolve(operandId));
  if (!inner) return undefined;

  let valId: ValueId | undefined;
  let targetLen: number | undefined;
  if (inner.kind === 'BuiltinCall' && inner.fn === GlobalFunction.TO_PADDED_BYTES && inner.args.length === 2) {
    const lenC = getConst(fn, resolve(inner.args[1]));
    if (lenC?.kind === 'int' && lenC.value >= 1n && lenC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
      valId = resolve(inner.args[0]);
      targetLen = Number(lenC.value);
    }
  } else if (
    inner.kind === 'Cast' &&
    !inner.isUnsafe &&
    !inner.proofObligation &&
    inner.from === PrimitiveType.INT &&
    inner.to instanceof BytesType &&
    inner.to.bound !== undefined &&
    inner.to.bound >= 1 &&
    inner.to.bound <= MAX_STACK_ITEM_SIZE
  ) {
    valId = resolve(inner.operand);
    targetLen = inner.to.bound;
  }
  if (valId === undefined || targetLen === undefined) return undefined;

  const srcUnpack = matchSignedIntUnpack(fn, resolve, valId, checkedParamBounds);
  if (srcUnpack && srcUnpack.width <= targetLen) {
    return valId;
  }
  return undefined;
}

/**
 * Dominated fact-based IR simplifications:
 * Walks blocks in dominance order collecting `Require` / `Branch` facts proving that specific
 * numeric SSA values are non-zero (`!= 0`), non-negative (`>= 0`), or have exact byte lengths.
 *
 * When a fixed-width byte slice `x` (`knownExactByteLength(x) === K`, `1 <= K <= 10000`) has its
 * `OP_BIN2NUM(x)` proven `!= 0` on all paths dominating a use of `toPaddedBytes(OP_BIN2NUM(x), K)`
 * (or `bytesK(OP_BIN2NUM(x))`), `x` cannot be `-0` (`0x00..80`), and sign-magnitude encoding of
 * every non-zero integer at fixed width `K` is unique — so the round-trip collapses to `x`.
 */
function simplifyWithDominatingFacts(fn: IRFunction): void {
  const checkedParamBounds = collectCheckedParamBounds(fn);
  const useCounts = computeUseCounts(fn);
  const identity = (id: ValueId): ValueId => id;

  // Map `roundTripNodeId -> { castId, srcId, targetLen }` for candidate `OP_NUM2BIN(OP_BIN2NUM(x), K)` nodes
  const roundTripCandidates = new Map<ValueId, { castId: ValueId; srcId: ValueId; targetLen: number }>();
  let hasSizeCandidate = false;
  let hasSignedEqCandidate = false;
  for (const [id, node] of fn.values) {
    if (node.kind === 'Unary' && node.op === UnaryOperator.SIZE) {
      const opNode = fn.values.get(node.operand);
      if (opNode && opNode.kind !== 'Param') hasSizeCandidate = true;
    }
    if (node.kind === 'Binary' && node.numeric && node.op === BinaryOperator.EQ) {
      const l = fn.values.get(node.left);
      const r = fn.values.get(node.right);
      if (
        l?.kind === 'Cast' &&
        !l.isUnsafe &&
        !l.proofObligation &&
        l.from instanceof BytesType &&
        l.to === PrimitiveType.INT &&
        r?.kind === 'Cast' &&
        !r.isUnsafe &&
        !r.proofObligation &&
        r.from instanceof BytesType &&
        r.to === PrimitiveType.INT
      ) {
        hasSignedEqCandidate = true;
      }
    }
    let castId: ValueId | undefined;
    let targetLen: number | undefined;
    if (node.kind === 'BuiltinCall' && node.fn === GlobalFunction.TO_PADDED_BYTES && node.args.length === 2) {
      const lenC = getConst(fn, node.args[1]);
      if (lenC?.kind === 'int' && lenC.value >= 1n && lenC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
        castId = node.args[0];
        targetLen = Number(lenC.value);
      }
    } else if (
      node.kind === 'Cast' &&
      !node.isUnsafe &&
      !node.proofObligation &&
      node.from === PrimitiveType.INT &&
      node.to instanceof BytesType &&
      node.to.bound !== undefined &&
      node.to.bound >= 1 &&
      node.to.bound <= MAX_STACK_ITEM_SIZE
    ) {
      castId = node.operand;
      targetLen = node.to.bound;
    }
    if (castId === undefined || targetLen === undefined) continue;
    const castNode = fn.values.get(castId);
    if (
      !castNode ||
      castNode.kind !== 'Cast' ||
      castNode.isUnsafe ||
      castNode.proofObligation ||
      !(castNode.from instanceof BytesType) ||
      castNode.to !== PrimitiveType.INT
    ) {
      continue;
    }
    roundTripCandidates.set(id, { castId, srcId: castNode.operand, targetLen });
  }

  if (roundTripCandidates.size === 0 && !hasSizeCandidate && !hasSignedEqCandidate) return;

  const isKnownNonNegative = (id: ValueId, domNonNeg: Set<ValueId>): boolean => {
    if (domNonNeg.has(id)) return true;
    const node = fn.values.get(id);
    if (!node) return false;
    if (node.kind === 'Const' && node.value.kind === 'int') return node.value.value >= 0n;
    if (node.kind === 'Unary' && node.op === UnaryOperator.SIZE) return true;
    if (node.kind === 'BuiltinCall' && node.fn === GlobalFunction.ABS) return true;
    if (node.kind === 'Cast' && !node.isUnsafe && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
      const inner = fn.values.get(node.operand);
      if (inner?.kind === 'Binary' && !inner.numeric && inner.op === BinaryOperator.PLUS) {
        const rhsC = getConst(fn, inner.right);
        if (rhsC?.kind === 'bytes' && rhsC.value.byteLength === 1 && rhsC.value[0] === 0x00) {
          return true;
        }
      }
    }
    return false;
  };

  const recordTrueFact = (
    condId: ValueId,
    domNonZero: Set<ValueId>,
    domNonNeg: Set<ValueId>,
    domBounds: Map<ValueId, number>,
  ): void => {
    const node = fn.values.get(condId);
    if (!node) return;
    if (node.kind === 'Cast' && !node.isUnsafe && node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL) {
      domNonZero.add(node.operand);
      return;
    }
    if (node.kind === 'Unary' && node.op === UnaryOperator.NOT) {
      recordFalseFact(node.operand, domNonZero, domNonNeg, domBounds);
      return;
    }
    if (node.kind === 'Binary' && node.numeric) {
      if (node.op === BinaryOperator.AND) {
        recordTrueFact(node.left, domNonZero, domNonNeg, domBounds);
        recordTrueFact(node.right, domNonZero, domNonNeg, domBounds);
        return;
      }
      const lc = getConst(fn, node.left);
      const rc = getConst(fn, node.right);
      switch (node.op) {
        case BinaryOperator.GT:
          if (isKnownNonNegative(node.right, domNonNeg)) {
            domNonZero.add(node.left);
            domNonNeg.add(node.left);
          }
          if (lc?.kind === 'int' && lc.value <= 0n) domNonZero.add(node.right);
          break;
        case BinaryOperator.GE:
          if (rc?.kind === 'int' && rc.value > 0n) {
            domNonZero.add(node.left);
            domNonNeg.add(node.left);
          } else if (isKnownNonNegative(node.right, domNonNeg)) {
            domNonNeg.add(node.left);
          }
          if (lc?.kind === 'int' && lc.value < 0n) domNonZero.add(node.right);
          break;
        case BinaryOperator.LT:
          if (rc?.kind === 'int' && rc.value <= 0n) domNonZero.add(node.left);
          if (isKnownNonNegative(node.left, domNonNeg)) {
            domNonZero.add(node.right);
            domNonNeg.add(node.right);
          }
          break;
        case BinaryOperator.LE:
          if (rc?.kind === 'int' && rc.value < 0n) domNonZero.add(node.left);
          if (lc?.kind === 'int' && lc.value > 0n) {
            domNonZero.add(node.right);
            domNonNeg.add(node.right);
          } else if (isKnownNonNegative(node.left, domNonNeg)) {
            domNonNeg.add(node.right);
          }
          break;
        case BinaryOperator.EQ: {
          if (rc?.kind === 'int' && rc.value !== 0n) domNonZero.add(node.left);
          if (lc?.kind === 'int' && lc.value !== 0n) domNonZero.add(node.right);
          if (rc?.kind === 'int' && rc.value >= 0n) domNonNeg.add(node.left);
          if (lc?.kind === 'int' && lc.value >= 0n) domNonNeg.add(node.right);
          // Record exact byte length from `x.length == K` / `K == x.length`
          const leftNode = fn.values.get(node.left);
          const rightNode = fn.values.get(node.right);
          if (
            leftNode?.kind === 'Unary' &&
            leftNode.op === UnaryOperator.SIZE &&
            rc?.kind === 'int' &&
            rc.value >= 0n &&
            rc.value <= BigInt(MAX_STACK_ITEM_SIZE)
          ) {
            domBounds.set(leftNode.operand, Number(rc.value));
          } else if (
            rightNode?.kind === 'Unary' &&
            rightNode.op === UnaryOperator.SIZE &&
            lc?.kind === 'int' &&
            lc.value >= 0n &&
            lc.value <= BigInt(MAX_STACK_ITEM_SIZE)
          ) {
            domBounds.set(rightNode.operand, Number(lc.value));
          }
          break;
        }
        case BinaryOperator.NE:
          if (rc?.kind === 'int' && rc.value === 0n) domNonZero.add(node.left);
          if (lc?.kind === 'int' && lc.value === 0n) domNonZero.add(node.right);
          break;
      }
    }
  };

  const recordFalseFact = (
    condId: ValueId,
    domNonZero: Set<ValueId>,
    domNonNeg: Set<ValueId>,
    domBounds: Map<ValueId, number>,
  ): void => {
    const node = fn.values.get(condId);
    if (!node) return;
    if (node.kind === 'Unary' && node.op === UnaryOperator.NOT) {
      recordTrueFact(node.operand, domNonZero, domNonNeg, domBounds);
      return;
    }
    if (node.kind === 'Binary' && node.numeric) {
      if (node.op === BinaryOperator.OR) {
        recordFalseFact(node.left, domNonZero, domNonNeg, domBounds);
        recordFalseFact(node.right, domNonZero, domNonNeg, domBounds);
        return;
      }
      const negOp = negatedComparisonOp(node.op);
      if (negOp !== undefined) {
        const lc = getConst(fn, node.left);
        const rc = getConst(fn, node.right);
        if (negOp === BinaryOperator.NE) {
          if (rc?.kind === 'int' && rc.value === 0n) domNonZero.add(node.left);
          if (lc?.kind === 'int' && lc.value === 0n) domNonZero.add(node.right);
        } else if (negOp === BinaryOperator.GT) {
          if (isKnownNonNegative(node.right, domNonNeg)) {
            domNonZero.add(node.left);
            domNonNeg.add(node.left);
          }
          if (lc?.kind === 'int' && lc.value <= 0n) domNonZero.add(node.right);
        } else if (negOp === BinaryOperator.LT) {
          if (rc?.kind === 'int' && rc.value <= 0n) domNonZero.add(node.left);
          if (isKnownNonNegative(node.left, domNonNeg)) {
            domNonZero.add(node.right);
            domNonNeg.add(node.right);
          }
        } else if (negOp === BinaryOperator.GE) {
          if (rc?.kind === 'int' && rc.value > 0n) {
            domNonZero.add(node.left);
            domNonNeg.add(node.left);
          } else if (isKnownNonNegative(node.right, domNonNeg)) {
            domNonNeg.add(node.left);
          }
          if (lc?.kind === 'int' && lc.value < 0n) domNonZero.add(node.right);
        } else if (negOp === BinaryOperator.LE) {
          if (rc?.kind === 'int' && rc.value < 0n) domNonZero.add(node.left);
          if (lc?.kind === 'int' && lc.value > 0n) {
            domNonZero.add(node.right);
            domNonNeg.add(node.right);
          } else if (isKnownNonNegative(node.left, domNonNeg)) {
            domNonNeg.add(node.right);
          }
        }
      }
    }
  };

  const rewriteExpr = (
    rootId: ValueId,
    domNonZero: Set<ValueId>,
    domBounds: Map<ValueId, number>,
    memo: Map<ValueId, ValueId>,
  ): ValueId => {
    const cached = memo.get(rootId);
    if (cached !== undefined) return cached;

    const cand = roundTripCandidates.get(rootId);
    if (
      cand &&
      domNonZero.has(cand.castId) &&
      knownExactByteLength(fn, identity, cand.srcId, domBounds) === cand.targetLen
    ) {
      const mapped = rewriteExpr(cand.srcId, domNonZero, domBounds, memo);
      memo.set(rootId, mapped);
      return mapped;
    }

    const node = fn.values.get(rootId);
    if (!node) return rootId;

    // Fold dominated `expr.length` (excluding direct Params to avoid interfering with explicit param-size tests)
    if (node.kind === 'Unary' && node.op === UnaryOperator.SIZE && domBounds.size > checkedParamBounds.size) {
      const opNode = fn.values.get(node.operand);
      if (opNode && opNode.kind !== 'Param') {
        const exactLen = knownExactByteLength(fn, identity, node.operand, domBounds);
        if (exactLen !== undefined && isDeeplyTotalWithBounds(fn, identity, node.operand, domBounds)) {
          const newId = fn.nextValueId++;
          fn.values.set(newId, {
            id: newId,
            kind: 'Const',
            type: PrimitiveType.INT,
            value: { kind: 'int', value: BigInt(exactLen) },
            location: node.location,
            name: node.name,
          });
          memo.set(rootId, newId);
          return newId;
        }
      }
    }

    // Dominated signed intN equality collapse: `int(a) == int(b)` => `a == b` when |a|==|b|==K and one side != 0
    if (node.kind === 'Binary' && node.numeric && node.op === BinaryOperator.EQ && domNonZero.size > 0) {
      if (domNonZero.has(node.left) || domNonZero.has(node.right)) {
        const ls = matchSignedIntUnpack(fn, identity, node.left, domBounds);
        const rs = matchSignedIntUnpack(fn, identity, node.right, domBounds);
        if (
          ls &&
          rs &&
          ls.width === rs.width &&
          ((useCounts.get(node.left) ?? 0) <= 1 || (useCounts.get(node.right) ?? 0) <= 1)
        ) {
          const newId = fn.nextValueId++;
          const newLeft = rewriteExpr(ls.src, domNonZero, domBounds, memo);
          const newRight = rewriteExpr(rs.src, domNonZero, domBounds, memo);
          fn.values.set(newId, {
            ...node,
            id: newId,
            numeric: false,
            left: newLeft,
            right: newRight,
          });
          memo.set(rootId, newId);
          return newId;
        }
      }
    }

    const ops = getNodeOperands(node);
    if (ops.length === 0) return rootId;

    let changed = false;
    const mappedOps = ops.map((op) => {
      const m = rewriteExpr(op, domNonZero, domBounds, memo);
      if (m !== op) changed = true;
      return m;
    });
    if (!changed) {
      memo.set(rootId, rootId);
      return rootId;
    }

    const newId = fn.nextValueId;
    fn.nextValueId += 1;
    let idx = 0;
    const cloned = replaceNodeOperands(node, () => mappedOps[idx++]);
    fn.values.set(newId, { ...cloned, id: newId });
    memo.set(rootId, newId);
    return newId;
  };

  const processBlock = (
    block: IRBlock,
    parentNonZero: Set<ValueId>,
    parentNonNeg: Set<ValueId>,
    parentBounds: Map<ValueId, number>,
  ): void => {
    const domNonZero = new Set<ValueId>(parentNonZero);
    const domNonNeg = new Set<ValueId>(parentNonNeg);
    const domBounds = new Map<ValueId, number>(parentBounds);
    let memo = new Map<ValueId, ValueId>();

    const hasFacts = (): boolean => domNonZero.size > 0 || domBounds.size > checkedParamBounds.size;
    const rw = (id: ValueId): ValueId => (hasFacts() ? rewriteExpr(id, domNonZero, domBounds, memo) : id);

    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require': {
          stmt.condition = rw(stmt.condition);
          const prevSize = domNonZero.size + domNonNeg.size + domBounds.size;
          recordTrueFact(stmt.condition, domNonZero, domNonNeg, domBounds);
          if (domNonZero.size + domNonNeg.size + domBounds.size !== prevSize) memo = new Map();
          break;
        }
        case 'TimeCheck':
          stmt.value = rw(stmt.value);
          break;
        case 'ParamSizeCheck':
          stmt.param = rw(stmt.param);
          break;
        case 'KeepAlive':
          stmt.value = rw(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') arg.value = rw(arg.value);
          }
          break;
        case 'UserCallStmt':
          stmt.args = stmt.args.map(rw);
          break;
        case 'Return':
          stmt.values = stmt.values.map(rw);
          break;
        case 'Branch': {
          stmt.condition = rw(stmt.condition);
          const thenNonZero = new Set<ValueId>(domNonZero);
          const thenNonNeg = new Set<ValueId>(domNonNeg);
          const thenBounds = new Map<ValueId, number>(domBounds);
          recordTrueFact(stmt.condition, thenNonZero, thenNonNeg, thenBounds);
          processBlock(stmt.thenBlock, thenNonZero, thenNonNeg, thenBounds);
          const thenMemo = new Map<ValueId, ValueId>();
          for (const phi of stmt.phis) {
            if (thenNonZero.size > 0 || thenBounds.size > checkedParamBounds.size) {
              phi.thenVal = rewriteExpr(phi.thenVal, thenNonZero, thenBounds, thenMemo);
            }
          }

          const elseNonZero = new Set<ValueId>(domNonZero);
          const elseNonNeg = new Set<ValueId>(domNonNeg);
          const elseBounds = new Map<ValueId, number>(domBounds);
          recordFalseFact(stmt.condition, elseNonZero, elseNonNeg, elseBounds);
          if (stmt.elseBlock) {
            processBlock(stmt.elseBlock, elseNonZero, elseNonNeg, elseBounds);
          }
          const elseMemo = new Map<ValueId, ValueId>();
          for (const phi of stmt.phis) {
            if (elseNonZero.size > 0 || elseBounds.size > checkedParamBounds.size) {
              phi.elseVal = rewriteExpr(phi.elseVal, elseNonZero, elseBounds, elseMemo);
            }
          }
          break;
        }
        case 'Loop': {
          stmt.hoisted = stmt.hoisted.map(rw);
          for (const phi of stmt.phis) {
            phi.initVal = rw(phi.initVal);
          }
          stmt.condition = rw(stmt.condition);
          const bodyNonZero = new Set<ValueId>(domNonZero);
          const bodyNonNeg = new Set<ValueId>(domNonNeg);
          const bodyBounds = new Map<ValueId, number>(domBounds);
          if (stmt.loopKind === 'while') {
            recordTrueFact(stmt.condition, bodyNonZero, bodyNonNeg, bodyBounds);
          }
          processBlock(stmt.body, bodyNonZero, bodyNonNeg, bodyBounds);
          const bodyMemo = new Map<ValueId, ValueId>();
          for (const phi of stmt.phis) {
            if (bodyNonZero.size > 0 || bodyBounds.size > checkedParamBounds.size) {
              phi.nextVal = rewriteExpr(phi.nextVal, bodyNonZero, bodyBounds, bodyMemo);
            }
          }
          break;
        }
      }
    }
  };

  processBlock(fn.body, new Set(), new Set(), checkedParamBounds);
}

function negatedComparisonOp(op: BinaryOperator): BinaryOperator | undefined {
  switch (op) {
    case BinaryOperator.EQ:
      return BinaryOperator.NE;
    case BinaryOperator.NE:
      return BinaryOperator.EQ;
    case BinaryOperator.LT:
      return BinaryOperator.GE;
    case BinaryOperator.LE:
      return BinaryOperator.GT;
    case BinaryOperator.GT:
      return BinaryOperator.LE;
    case BinaryOperator.GE:
      return BinaryOperator.LT;
    default:
      return undefined;
  }
}

function foldBinaryConstants(node: IRBinaryNode, lc: ConstValue, rc: ConstValue): ConstValue | undefined {
  if (node.numeric) {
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

  const lb = getConstBytes(lc);
  const rb = getConstBytes(rc);
  if (node.op === BinaryOperator.PLUS) {
    const combined = flattenBinArray([lb, rb]);
    if (combined.byteLength <= MAX_STACK_ITEM_SIZE) {
      return { kind: 'bytes', value: combined };
    }
    return undefined;
  }
  if (node.op === BinaryOperator.EQ || node.op === BinaryOperator.NE) {
    const equal = lb.byteLength === rb.byteLength && lb.every((b, i) => b === rb[i]);
    return { kind: 'bool', value: node.op === BinaryOperator.EQ ? equal : !equal };
  }
  return undefined;
}

/**
 * Pure Common Subexpression Elimination (Global Value Numbering).
 * LCSSA-safe: Phi nodes are never merged, and expressions depending on distinct
 * loop/branch Phis naturally get distinct value numbers.
 */
function runPureCSE(fn: IRFunction): void {
  const table = new Map<string, ValueId>();
  const remap = new Map<ValueId, ValueId>();

  const resolve = (id: ValueId): ValueId => {
    let cur = id;
    const seen = new Set<ValueId>();
    while (remap.has(cur) && remap.get(cur) !== cur && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };

  const ids = [...fn.values.keys()].sort((a, b) => a - b);
  for (const id of ids) {
    const raw = fn.values.get(id);
    if (!raw) continue;
    const node = replaceNodeOperands(raw, resolve);
    fn.values.set(id, node);

    const key = canonicalNodeKey(node);
    if (!key) continue;

    const existing = table.get(key);
    if (existing !== undefined && existing !== id) {
      remap.set(id, existing);
    } else {
      table.set(key, id);
    }
  }

  if (remap.size > 0) {
    rewriteFunctionValues(fn, remap);
  }
}

function canonicalNodeKey(node: IRNode): string | undefined {
  switch (node.kind) {
    case 'Param':
    case 'Phi':
      return undefined;
    case 'Const':
      if (node.value.kind === 'int') return `C:int:${node.value.value}`;
      if (node.value.kind === 'bool') return `C:bool:${node.value.value}`;
      return `C:bytes:${binToHex(node.value.value)}`;
    case 'Introspect':
      return `I:${node.op}:${node.index ?? ''}`;
    case 'Unary':
      return `U:${node.op}:${node.operand}`;
    case 'Cast':
      if (node.proofObligation) return undefined;
      return `K:${node.from.toString()}:${node.to.toString()}:${node.isUnsafe}:${node.operand}`;
    case 'Binary': {
      let a = node.left;
      let b = node.right;
      if (isCommutativeBinaryOp(node) && a > b) {
        [a, b] = [b, a];
      }
      return `B:${node.op}:${node.numeric}:${a}:${b}`;
    }
    case 'Split':
      return `S:${node.input}:${node.index}`;
    case 'SplitPart':
      return `P:${node.split}:${node.part}`;
    case 'BuiltinCall': {
      const args =
        node.fn === GlobalFunction.MIN || node.fn === GlobalFunction.MAX ? [...node.args].sort((x, y) => x - y) : node.args;
      return `F:${node.fn}:${args.join(',')}`;
    }
    case 'MultiSig':
      return undefined;
    case 'UserCall':
      // Only CSE pure single-return/multi-return user calls (0-arg constants or pure functions)
      if (!node.isPure) return undefined;
      return `UC:${node.fnName}:${node.args.join(',')}`;
    case 'CallPart':
      return `CP:${node.call}:${node.part}`;
    case 'LockingBytecode':
      return `L:${node.className}:${node.arg ?? (node.chunks ?? []).join(',')}`;
  }
}

interface SliceInfo {
  base: ValueId;
  start: number;
  end: number | null;
  minReq: number;
  isSlice: boolean;
}

interface SpanSlot {
  id: ValueId;
  start: number;
  end: number | null;
}

interface SpanTarget {
  key: string;
  start: number;
  end: number | null;
  ids: ValueId[];
}

function spanKey(start: number, end: number | null): string {
  return `${start}:${end ?? 'end'}`;
}

function spanContains(outer: SpanSlot, start: number, end: number | null): boolean {
  if (outer.start > start) return false;
  if (outer.end === null) return true;
  return end !== null && end <= outer.end;
}

function isTighterSpan(cand: SpanSlot, current: SpanSlot): boolean {
  if (cand.start !== current.start) return cand.start > current.start;
  if (cand.end === null) return false;
  if (current.end === null) return true;
  return cand.end < current.end;
}

/**
 * Split-Chain Fusion (SSA rewrite pass):
 * Fuses multiple constant-offset `Split` / `Slice` operations on the same base value
 * (such as struct field reads `s.a`, `s.b`, `s.c` and `.with(...)` prefix/suffix slices)
 * into a single minimal sequential `OP_SPLIT` chain (or hierarchical tree when a spanning
 * prefix like `s[0..9]` is also directly observed).
 *
 * Strictly preserves exact failure equivalence:
 * - Only rewrites slices whose runtime length trap equals their span boundary
 *   (`minReq === (end ?? start)`), never weakening a stronger length check.
 * - Only fuses splits unconditionally evaluated within the same basic block or
 *   strictly dominated by an enclosing unconditional split.
 */
function fuseSplitChains(fn: IRFunction, finitePrefixRoots = false): void {
  const sliceMap = computeSliceInfos(fn, finitePrefixRoots);
  const observed = collectObservedSliceIds(fn, sliceMap, finitePrefixRoots);

  // Cache existing constant ints, splits, and split-parts so we reuse existing nodes when possible
  const constIntCache = new Map<number, ValueId>();
  const splitCache = new Map<string, ValueId>();
  const partCache = new Map<string, ValueId>();

  for (const [id, node] of fn.values) {
    if (
      node.kind === 'Const' &&
      node.value.kind === 'int' &&
      node.value.value >= 0n &&
      node.value.value <= BigInt(MAX_STACK_ITEM_SIZE)
    ) {
      constIntCache.set(Number(node.value.value), id);
    } else if (node.kind === 'Split') {
      const c = getConst(fn, node.index);
      if (c?.kind === 'int' && c.value > 0n && c.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
        splitCache.set(`${node.input}:${Number(c.value)}`, id);
      }
    } else if (node.kind === 'SplitPart') {
      partCache.set(`${node.split}:${node.part}`, id);
    }
  }

  const getOrCreateConstInt = (val: number, loc?: IRNode['location']): ValueId => {
    const cached = constIntCache.get(val);
    if (cached !== undefined) return cached;
    const id = fn.nextValueId;
    fn.nextValueId += 1;
    fn.values.set(id, {
      id,
      kind: 'Const',
      type: PrimitiveType.INT,
      value: { kind: 'int', value: BigInt(val) },
      location: loc,
    });
    constIntCache.set(val, id);
    return id;
  };

  const splitAt = (
    inputId: ValueId,
    delta: number,
    loc: IRNode['location'] | undefined,
    localRemap: Map<ValueId, ValueId>,
  ): { part0Id: ValueId; part1Id: ValueId } => {
    const sKey = `${inputId}:${delta}`;
    let splitId = splitCache.get(sKey);
    if (splitId === undefined) {
      const idxId = getOrCreateConstInt(delta, loc);
      splitId = fn.nextValueId;
      fn.nextValueId += 1;
      fn.values.set(splitId, {
        id: splitId,
        kind: 'Split',
        type: new TupleType([new BytesType(delta), new BytesType()]),
        input: inputId,
        index: idxId,
        location: loc,
      });
      splitCache.set(sKey, splitId);
    }

    const p0Key = `${splitId}:0`;
    let part0Id = partCache.get(p0Key);
    if (part0Id === undefined || localRemap.has(part0Id)) {
      part0Id = fn.nextValueId;
      fn.nextValueId += 1;
      fn.values.set(part0Id, {
        id: part0Id,
        kind: 'SplitPart',
        type: new BytesType(delta),
        split: splitId,
        part: 0,
        location: loc,
      });
      partCache.set(p0Key, part0Id);
    }

    const p1Key = `${splitId}:1`;
    let part1Id = partCache.get(p1Key);
    if (part1Id === undefined || localRemap.has(part1Id)) {
      part1Id = fn.nextValueId;
      fn.nextValueId += 1;
      fn.values.set(part1Id, {
        id: part1Id,
        kind: 'SplitPart',
        type: new BytesType(),
        split: splitId,
        part: 1,
        location: loc,
      });
      partCache.set(p1Key, part1Id);
    }

    return { part0Id, part1Id };
  };

  const recordRemap = (oldId: ValueId, newId: ValueId, localRemap: Map<ValueId, ValueId>): void => {
    if (oldId === newId || localRemap.has(oldId)) return;
    if (exprReferencesAny(fn.values, newId, new Set([oldId]))) return;
    // Preserve debug name metadata if the newly created SplitPart is anonymous
    const oldNode = fn.values.get(oldId);
    const newNode = fn.values.get(newId);
    if (oldNode && newNode && !newNode.name && oldNode.name) {
      newNode.name = oldNode.name;
    }
    localRemap.set(oldId, newId);
  };

  const recordSpan = (avail: Map<string, SpanSlot>, start: number, end: number | null, id: ValueId): void => {
    const key = spanKey(start, end);
    if (!avail.has(key)) {
      avail.set(key, { id, start, end });
    }
  };

  const findTightestEnclosing = (avail: Map<string, SpanSlot>, start: number, end: number | null): SpanSlot | undefined => {
    let best: SpanSlot | undefined;
    for (const slot of avail.values()) {
      if (!spanContains(slot, start, end)) continue;
      if (!best || isTighterSpan(slot, best)) {
        best = slot;
      }
    }
    return best;
  };

  const fuseTargetsInAvail = (
    targets: SpanTarget[],
    avail: Map<string, SpanSlot>,
    loc: IRNode['location'] | undefined,
    localRemap: Map<ValueId, ValueId>,
  ): void => {
    const unsatisfied: SpanTarget[] = [];
    for (const t of targets) {
      const existing = avail.get(t.key);
      if (existing) {
        for (const tid of t.ids) recordRemap(tid, existing.id, localRemap);
      } else {
        unsatisfied.push(t);
      }
    }
    if (unsatisfied.length === 0) return;

    // Group remaining targets by their tightest enclosing available span
    const byEnclosing = new Map<string, { enc: SpanSlot; items: SpanTarget[] }>();
    for (const t of unsatisfied) {
      const enc = findTightestEnclosing(avail, t.start, t.end);
      if (!enc) continue;
      const eKey = spanKey(enc.start, enc.end);
      let group = byEnclosing.get(eKey);
      if (!group) {
        group = { enc, items: [] };
        byEnclosing.set(eKey, group);
      }
      group.items.push(t);
    }

    for (const { enc, items } of byEnclosing.values()) {
      // Never rewrite a standalone single slice from the root span of `base`
      const rootEnd = sliceMap.get(enc.id)?.end ?? null;
      if (items.length === 1 && enc.start === 0 && enc.end === rootEnd) {
        // Still CSE duplicate identical slice nodes if multiple ValueIds share the same span
        const only = items[0];
        if (only.ids.length >= 2) {
          const canonical = only.ids[0];
          for (let k = 1; k < only.ids.length; k += 1) {
            recordRemap(only.ids[k], canonical, localRemap);
          }
        }
        continue;
      }

      // Single slice inside a strictly tighter dominating span (reuses the shorter tail/prefix!)
      if (items.length === 1) {
        const t = items[0];
        if (t.end === null) {
          const delta = t.start - enc.start;
          if (delta <= 0) continue;
          const { part0Id, part1Id } = splitAt(enc.id, delta, loc, localRemap);
          recordSpan(avail, enc.start, t.start, part0Id);
          recordSpan(avail, t.start, null, part1Id);
          for (const tid of t.ids) recordRemap(tid, part1Id, localRemap);
        } else if (t.start === enc.start) {
          const delta = t.end - enc.start;
          if (delta <= 0) continue;
          const { part0Id, part1Id } = splitAt(enc.id, delta, loc, localRemap);
          recordSpan(avail, enc.start, t.end, part0Id);
          recordSpan(avail, t.end, enc.end, part1Id);
          for (const tid of t.ids) recordRemap(tid, part0Id, localRemap);
        } else if (enc.end !== null && t.end === enc.end) {
          const delta = t.start - enc.start;
          if (delta <= 0) continue;
          const { part0Id, part1Id } = splitAt(enc.id, delta, loc, localRemap);
          recordSpan(avail, enc.start, t.start, part0Id);
          recordSpan(avail, t.start, enc.end, part1Id);
          for (const tid of t.ids) recordRemap(tid, part1Id, localRemap);
        } else {
          const dEnd = t.end - enc.start;
          const dStart = t.start - enc.start;
          if (dEnd <= 0 || dStart <= 0 || dStart >= dEnd) continue;
          const { part0Id: prefId, part1Id: restId } = splitAt(enc.id, dEnd, loc, localRemap);
          recordSpan(avail, enc.start, t.end, prefId);
          recordSpan(avail, t.end, enc.end, restId);
          const { part0Id: skipId, part1Id: midId } = splitAt(prefId, dStart, loc, localRemap);
          recordSpan(avail, enc.start, t.start, skipId);
          recordSpan(avail, t.start, t.end, midId);
          for (const tid of t.ids) recordRemap(tid, midId, localRemap);
        }
        continue;
      }

      // Collect boundary offsets strictly inside (enc.start, enc.end)
      const cutSet = new Set<number>();
      const encLimit = enc.end ?? Number.POSITIVE_INFINITY;
      for (const t of items) {
        if (t.start > enc.start && t.start < encLimit) cutSet.add(t.start);
        if (t.end !== null && t.end > enc.start && t.end < encLimit) cutSet.add(t.end);
      }

      // Keep only clean cuts not strictly crossed by any target in `items`
      const cleanCuts = [...cutSet]
        .filter((c) => !items.some((t) => t.start < c && c < (t.end ?? Number.POSITIVE_INFINITY)))
        .sort((a, b) => a - b);

      if (cleanCuts.length === 0) continue;

      let curId = enc.id;
      let curStart = enc.start;
      for (const c of cleanCuts) {
        const delta = c - curStart;
        if (delta <= 0) continue;
        const { part0Id, part1Id } = splitAt(curId, delta, loc, localRemap);
        recordSpan(avail, curStart, c, part0Id);
        recordSpan(avail, c, enc.end, part1Id);
        curId = part1Id;
        curStart = c;
      }

      // Recurse to satisfy both the newly created intervals and any nested sub-intervals
      fuseTargetsInAvail(items, avail, loc, localRemap);
    }
  };

  // Copy-on-write scoped expression rewriter: clones modified DAG ancestors so non-dominated
  // blocks sharing CSE'd ValueIds are NEVER mutated (prevents leaking longer minReq traps!).
  const rewriteExprScoped = (
    rootId: ValueId,
    localRemap: Map<ValueId, ValueId>,
    cloneMemo: Map<ValueId, ValueId>,
  ): ValueId => {
    const direct = localRemap.get(rootId);
    if (direct !== undefined) return direct;
    const cached = cloneMemo.get(rootId);
    if (cached !== undefined) return cached;
    const node = fn.values.get(rootId);
    if (!node) return rootId;
    const ops = getNodeOperands(node);
    if (ops.length === 0) return rootId;

    let changed = false;
    const mappedOps = ops.map((op) => {
      const m = rewriteExprScoped(op, localRemap, cloneMemo);
      if (m !== op) changed = true;
      return m;
    });
    if (!changed) {
      cloneMemo.set(rootId, rootId);
      return rootId;
    }

    const newId = fn.nextValueId;
    fn.nextValueId += 1;
    let idx = 0;
    const clonedNode = replaceNodeOperands(node, () => mappedOps[idx++]);
    fn.values.set(newId, { ...clonedNode, id: newId });
    const oldInfo = sliceMap.get(rootId);
    if (oldInfo) sliceMap.set(newId, oldInfo);
    if (observed.has(rootId)) observed.add(newId);
    cloneMemo.set(rootId, newId);
    return newId;
  };

  const rewriteStmtListScoped = (
    stmts: IRStatement[],
    startIdx: number,
    localRemap: Map<ValueId, ValueId>,
    cloneMemo: Map<ValueId, ValueId>,
  ): void => {
    const rw = (id: ValueId): ValueId => rewriteExprScoped(id, localRemap, cloneMemo);
    for (let i = startIdx; i < stmts.length; i += 1) {
      const stmt = stmts[i];
      switch (stmt.kind) {
        case 'Require':
          stmt.condition = rw(stmt.condition);
          break;
        case 'TimeCheck':
          stmt.value = rw(stmt.value);
          break;
        case 'ParamSizeCheck':
          stmt.param = rw(stmt.param);
          break;
        case 'KeepAlive':
          stmt.value = rw(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') arg.value = rw(arg.value);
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
          rewriteStmtListScoped(stmt.thenBlock.statements, 0, localRemap, cloneMemo);
          if (stmt.elseBlock) rewriteStmtListScoped(stmt.elseBlock.statements, 0, localRemap, cloneMemo);
          for (const phi of stmt.phis) {
            phi.thenVal = rw(phi.thenVal);
            phi.elseVal = rw(phi.elseVal);
          }
          break;
        case 'Loop':
          stmt.hoisted = stmt.hoisted.map(rw);
          stmt.condition = rw(stmt.condition);
          rewriteStmtListScoped(stmt.body.statements, 0, localRemap, cloneMemo);
          for (const phi of stmt.phis) {
            phi.initVal = rw(phi.initVal);
            phi.nextVal = rw(phi.nextVal);
          }
          break;
      }
    }
  };

  const collectExprInto = (id: ValueId, target: Set<ValueId>): void => {
    if (target.has(id)) return;
    target.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) collectExprInto(opId, target);
  };

  const collectStmtUncondPreControl = (stmt: IRStatement, out: Set<ValueId>): void => {
    switch (stmt.kind) {
      case 'Require':
        collectExprInto(stmt.condition, out);
        break;
      case 'TimeCheck':
        collectExprInto(stmt.value, out);
        break;
      case 'KeepAlive':
        collectExprInto(stmt.value, out);
        break;
      case 'Log':
        for (const arg of stmt.args) {
          if (arg.kind === 'value') collectExprInto(arg.value, out);
        }
        break;
      case 'UserCallStmt':
        for (const a of stmt.args) collectExprInto(a, out);
        break;
      case 'Return':
        for (const v of stmt.values) collectExprInto(v, out);
        break;
      case 'Branch':
        collectExprInto(stmt.condition, out);
        break;
      case 'Loop':
        for (const h of stmt.hoisted) collectExprInto(h, out);
        for (const p of stmt.phis) collectExprInto(p.initVal, out);
        if (stmt.loopKind === 'while') collectExprInto(stmt.condition, out);
        break;
      case 'ParamSizeCheck':
        break;
    }
  };

  const cloneDomSpans = (src: Map<ValueId, Map<string, SpanSlot>>): Map<ValueId, Map<string, SpanSlot>> => {
    const copy = new Map<ValueId, Map<string, SpanSlot>>();
    for (const [base, map] of src) {
      copy.set(base, new Map(map));
    }
    return copy;
  };

  const processBlock = (
    block: IRBlock,
    parentDom: Map<ValueId, Map<string, SpanSlot>>,
    rewriteExitVals?: (localRemap: Map<ValueId, ValueId>, cloneMemo: Map<ValueId, ValueId>) => void,
  ): void => {
    const dom = cloneDomSpans(parentDom);
    const stmts = block.statements;

    // Process straight-line segments separated by Branch/Loop barriers so child blocks only
    // see spans from statements that strictly precede them in execution order!
    let segStart = 0;
    while (segStart <= stmts.length) {
      let barrierIdx = segStart;
      while (barrierIdx < stmts.length && stmts[barrierIdx].kind !== 'Branch' && stmts[barrierIdx].kind !== 'Loop') {
        barrierIdx += 1;
      }

      // Collect unconditional slice refs from `stmts[segStart .. barrierIdx]` (including Branch.condition / Loop.init)
      const segUncond = new Set<ValueId>();
      for (let i = segStart; i < barrierIdx; i += 1) {
        collectStmtUncondPreControl(stmts[i], segUncond);
      }
      if (barrierIdx < stmts.length) {
        collectStmtUncondPreControl(stmts[barrierIdx], segUncond);
      }

      if (segUncond.size > 0) {
        const localRemap = new Map<ValueId, ValueId>();
        const byBase = new Map<ValueId, Map<string, SpanTarget>>();
        for (const id of segUncond) {
          if (!observed.has(id)) continue;
          const info = sliceMap.get(id);
          if (!info || !info.isSlice) continue;
          if (!finitePrefixRoots) {
            const expectedReq = info.end ?? info.start;
            if (info.minReq !== expectedReq) continue;
          }

          let spanMap = byBase.get(info.base);
          if (!spanMap) {
            spanMap = new Map<string, SpanTarget>();
            byBase.set(info.base, spanMap);
          }
          const key = spanKey(info.start, info.end);
          let entry = spanMap.get(key);
          if (!entry) {
            entry = { key, start: info.start, end: info.end, ids: [] };
            spanMap.set(key, entry);
          }
          entry.ids.push(id);
        }

        // Collect unconditional future spans on each base from later straight-line segments of the
        // same block (and spans used in BOTH arms of a Branch barrier). Including any compatible
        // future span whose end <= maxSegReq shapes the split tree to expose that span directly
        // without adding any new length trap or wasted split on any path.
        const futureUncond = new Set<ValueId>();
        for (let i = barrierIdx + 1; i < stmts.length; i += 1) {
          collectStmtUncondPreControl(stmts[i], futureUncond);
        }
        if (barrierIdx < stmts.length && stmts[barrierIdx].kind === 'Branch') {
          const br = stmts[barrierIdx] as Extract<IRStatement, { kind: 'Branch' }>;
          if (br.elseBlock) {
            const thenUncond = new Set<ValueId>();
            const elseUncond = new Set<ValueId>();
            for (const s of br.thenBlock.statements) collectStmtUncondPreControl(s, thenUncond);
            for (const s of br.elseBlock.statements) collectStmtUncondPreControl(s, elseUncond);
            for (const p of br.phis) {
              collectExprInto(p.thenVal, thenUncond);
              collectExprInto(p.elseVal, elseUncond);
            }
            const thenKeys = new Set<string>();
            for (const id of thenUncond) {
              if (!observed.has(id)) continue;
              const info = sliceMap.get(id);
              if (!info || !info.isSlice) continue;
              if (!finitePrefixRoots && info.minReq !== (info.end ?? info.start)) continue;
              thenKeys.add(`${info.base}:${spanKey(info.start, info.end)}`);
            }
            for (const id of elseUncond) {
              if (!observed.has(id)) continue;
              const info = sliceMap.get(id);
              if (!info || !info.isSlice) continue;
              if (!finitePrefixRoots && info.minReq !== (info.end ?? info.start)) continue;
              if (thenKeys.has(`${info.base}:${spanKey(info.start, info.end)}`)) {
                futureUncond.add(id);
              }
            }
          }
        }

        const futureByBase = new Map<ValueId, Map<string, { start: number; end: number }>>();
        for (const id of futureUncond) {
          if (!observed.has(id)) continue;
          const info = sliceMap.get(id);
          if (!info || !info.isSlice || info.end === null) continue;
          if (!finitePrefixRoots && info.minReq !== info.end) continue;
          let m = futureByBase.get(info.base);
          if (!m) {
            m = new Map();
            futureByBase.set(info.base, m);
          }
          const k = spanKey(info.start, info.end);
          if (!m.has(k)) m.set(k, { start: info.start, end: info.end });
        }

        for (const [base, spanMap] of byBase) {
          let avail = dom.get(base);
          if (!avail) {
            const baseEnd = sliceMap.get(base)?.end ?? null;
            avail = new Map<string, SpanSlot>();
            avail.set(spanKey(0, baseEnd), { id: base, start: 0, end: baseEnd });
            dom.set(base, avail);
          }

          const targets = [...spanMap.values()];
          const futSpans = futureByBase.get(base);
          if (futSpans && futSpans.size > 0) {
            let maxSegReq = 0;
            for (const t of targets) {
              const req = t.end ?? t.start;
              if (req > maxSegReq) maxSegReq = req;
            }
            for (const [fKey, f] of futSpans) {
              if (spanMap.has(fKey) || avail.has(fKey)) continue;
              if (f.end > maxSegReq) continue;
              const spansExistingCut = targets.some(
                (t) => (t.start > f.start && t.start < f.end) || (t.end !== null && t.end > f.start && t.end < f.end),
              );
              if (!spansExistingCut) continue;
              const crossed = targets.some(
                (t) =>
                  (t.start < f.start && f.start < (t.end ?? Number.POSITIVE_INFINITY)) ||
                  (t.start < f.end && f.end < (t.end ?? Number.POSITIVE_INFINITY)),
              );
              if (crossed) continue;
              targets.push({ key: fKey, start: f.start, end: f.end, ids: [] });
            }
          }

          const baseLoc = fn.values.get(base)?.location;
          fuseTargetsInAvail(targets, avail, baseLoc, localRemap);

          // Record any single standalone exact-trap split on `base` into `dom` so dominated blocks/segments can chain off it!
          if (targets.length === 1 && avail.size === 1) {
            const only = targets[0];
            const origNode = fn.values.get(only.ids[0]);
            if (origNode?.kind === 'SplitPart') {
              const splitNode = fn.values.get(origNode.split);
              if (splitNode?.kind === 'Split' && splitNode.input === base) {
                const idxC = getConst(fn, splitNode.index);
                if (idxC?.kind === 'int' && idxC.value > 0n && idxC.value <= BigInt(MAX_STACK_ITEM_SIZE)) {
                  const k = Number(idxC.value);
                  const baseEnd = sliceMap.get(base)?.end ?? null;
                  if (baseEnd === null || k < baseEnd) {
                    const { part0Id, part1Id } = splitAt(base, k, baseLoc, localRemap);
                    recordSpan(avail, 0, k, part0Id);
                    recordSpan(avail, k, baseEnd, part1Id);
                  }
                }
              }
            }
          }
        }

        if (localRemap.size > 0) {
          const cloneMemo = new Map<ValueId, ValueId>();
          rewriteStmtListScoped(stmts, segStart, localRemap, cloneMemo);
          if (rewriteExitVals) rewriteExitVals(localRemap, cloneMemo);
        }
      }

      if (barrierIdx >= stmts.length) break;

      // Recurse into Branch / Loop children using `dom` containing ONLY strictly preceding spans!
      const barrier = stmts[barrierIdx];
      if (barrier.kind === 'Branch') {
        processBlock(barrier.thenBlock, dom, (localRemap, cloneMemo) => {
          for (const phi of barrier.phis) {
            phi.thenVal = rewriteExprScoped(phi.thenVal, localRemap, cloneMemo);
          }
        });
        if (barrier.elseBlock) {
          processBlock(barrier.elseBlock, dom, (localRemap, cloneMemo) => {
            for (const phi of barrier.phis) {
              phi.elseVal = rewriteExprScoped(phi.elseVal, localRemap, cloneMemo);
            }
          });
        }
      } else if (barrier.kind === 'Loop') {
        processBlock(barrier.body, dom, (localRemap, cloneMemo) => {
          for (const phi of barrier.phis) {
            phi.nextVal = rewriteExprScoped(phi.nextVal, localRemap, cloneMemo);
          }
          if (barrier.loopKind === 'doWhile') {
            barrier.condition = rewriteExprScoped(barrier.condition, localRemap, cloneMemo);
          }
        });
      }

      segStart = barrierIdx + 1;
    }
  };

  processBlock(fn.body, new Map());
}

function computeSliceInfos(fn: IRFunction, finitePrefixRoots = false): Map<ValueId, SliceInfo> {
  const sliceMap = new Map<ValueId, SliceInfo>();
  const ids = [...fn.values.keys()].sort((a, b) => a - b);

  for (const id of ids) {
    sliceMap.set(id, { base: id, start: 0, end: null, minReq: 0, isSlice: false });
    const node = fn.values.get(id);
    if (!node || node.kind !== 'SplitPart') continue;
    const splitNode = fn.values.get(node.split);
    if (!splitNode || splitNode.kind !== 'Split') continue;
    const idxC = getConst(fn, splitNode.index);
    if (!idxC || idxC.kind !== 'int' || idxC.value <= 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) continue;
    const k = Number(idxC.value);
    const parent = sliceMap.get(splitNode.input);
    if (!parent) continue;
    if (parent.end !== null && parent.start + k > parent.end) continue;

    if (finitePrefixRoots) {
      // Treat the outermost finite prefix `SplitPart(Split(unbounded, k), 0)` as a root of exact length `k`.
      // Any sub-split within `[0, k]` is guaranteed total once this prefix is evaluated.
      if (parent.end === null) {
        if (node.part === 0) {
          sliceMap.set(id, { base: id, start: 0, end: k, minReq: 0, isSlice: false });
        }
        continue;
      }
      if (node.part === 0) {
        sliceMap.set(id, { base: parent.base, start: parent.start, end: parent.start + k, minReq: 0, isSlice: true });
      } else {
        if (parent.start + k >= parent.end) continue;
        sliceMap.set(id, { base: parent.base, start: parent.start + k, end: parent.end, minReq: 0, isSlice: true });
      }
      continue;
    }

    const minReq = Math.max(parent.minReq, parent.start + k);
    if (node.part === 0) {
      sliceMap.set(id, { base: parent.base, start: parent.start, end: parent.start + k, minReq, isSlice: true });
    } else {
      // Ignore empty slices (e.g. `s.slice(4, 4)` where start === end) so split-chain never emits `OP_0 OP_SPLIT`
      if (parent.end !== null && parent.start + k >= parent.end) continue;
      sliceMap.set(id, { base: parent.base, start: parent.start + k, end: parent.end, minReq, isSlice: true });
    }
  }

  return sliceMap;
}

function collectObservedSliceIds(
  fn: IRFunction,
  sliceMap: Map<ValueId, SliceInfo>,
  finitePrefixRoots = false,
): Set<ValueId> {
  const observed = new Set<ValueId>();

  for (const node of fn.values.values()) {
    if (node.kind === 'SplitPart') continue;
    if (node.kind === 'Split') {
      const idxC = getConst(fn, node.index);
      const isConstChain = idxC?.kind === 'int' && idxC.value > 0n && idxC.value <= BigInt(MAX_STACK_ITEM_SIZE);
      const parent = sliceMap.get(node.input);
      if (
        isConstChain &&
        parent &&
        (!finitePrefixRoots || parent.end !== null) &&
        (parent.end === null || parent.start + Number(idxC.value) <= parent.end)
      ) {
        // Pure chain link: do NOT mark `node.input` as externally observed on account of this Split
        continue;
      }
      observed.add(node.input);
      observed.add(node.index);
      continue;
    }
    for (const opId of getNodeOperands(node)) {
      observed.add(opId);
    }
  }

  const scanBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          observed.add(stmt.condition);
          break;
        case 'TimeCheck':
          observed.add(stmt.value);
          break;
        case 'ParamSizeCheck':
          observed.add(stmt.param);
          break;
        case 'KeepAlive':
          observed.add(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') observed.add(arg.value);
          }
          break;
        case 'UserCallStmt':
          for (const a of stmt.args) observed.add(a);
          break;
        case 'Return':
          for (const v of stmt.values) observed.add(v);
          break;
        case 'Branch':
          observed.add(stmt.condition);
          scanBlock(stmt.thenBlock);
          if (stmt.elseBlock) scanBlock(stmt.elseBlock);
          for (const p of stmt.phis) {
            observed.add(p.thenVal);
            observed.add(p.elseVal);
          }
          break;
        case 'Loop':
          for (const h of stmt.hoisted) observed.add(h);
          observed.add(stmt.condition);
          scanBlock(stmt.body);
          for (const p of stmt.phis) {
            observed.add(p.initVal);
            observed.add(p.nextVal);
          }
          break;
      }
    }
  };
  scanBlock(fn.body);

  return observed;
}

function eliminateDeadCode(fn: IRFunction): void {
  const checkedParamBounds = collectCheckedParamBounds(fn);
  const identity = (id: ValueId): ValueId => id;
  const isTotalInFn = (id: ValueId): boolean => isDeeplyTotalWithBounds(fn, identity, id, checkedParamBounds);

  // 0. Strip KeepAlive statements whose value folded to a deeply total expression,
  //    drop trivially-true Require(Const(true)) (e.g. folded uintN passthrough hi == 0x00 checks),
  //    and drop empty Branches with deeply total conditions BEFORE phi liveness.
  const stripTotalKeepAlives = (block: IRBlock): void => {
    block.statements = block.statements.filter((stmt) => {
      if (stmt.kind === 'KeepAlive') {
        return !isTotalInFn(stmt.value);
      }
      if (stmt.kind === 'Require') {
        const cond = getConst(fn, stmt.condition);
        if (cond?.kind === 'bool' && cond.value === true) {
          return false;
        }
      }
      if (stmt.kind === 'Branch') {
        stripTotalKeepAlives(stmt.thenBlock);
        if (stmt.elseBlock) stripTotalKeepAlives(stmt.elseBlock);
        if (
          stmt.phis.length === 0 &&
          stmt.thenBlock.statements.length === 0 &&
          (!stmt.elseBlock || stmt.elseBlock.statements.length === 0) &&
          isTotalInFn(stmt.condition)
        ) {
          return false;
        }
      } else if (stmt.kind === 'Loop') {
        stripTotalKeepAlives(stmt.body);
      }
      return true;
    });
  };
  stripTotalKeepAlives(fn.body);

  // 1. Dead Phi elimination (fixpoint)
  const pruneBlockPhis = (block: IRBlock, directUses: Set<ValueId>): boolean => {
    let prunedAny = false;
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        if (pruneBlockPhis(stmt.thenBlock, directUses)) prunedAny = true;
        if (stmt.elseBlock && pruneBlockPhis(stmt.elseBlock, directUses)) prunedAny = true;
        const keptPhis = [];
        for (const phi of stmt.phis) {
          if (directUses.has(phi.id)) {
            keptPhis.push(phi);
          } else {
            // Preserve side-effecting/trapping evaluations from dead branch reassignments
            if (!isTotalInFn(phi.thenVal)) {
              insertKeepAlive(fn, stmt.thenBlock, phi.thenVal, stmt.location);
            }
            if (stmt.elseBlock && !isTotalInFn(phi.elseVal)) {
              insertKeepAlive(fn, stmt.elseBlock, phi.elseVal, stmt.location);
            }
            prunedAny = true;
          }
        }
        stmt.phis = keptPhis;
      } else if (stmt.kind === 'Loop') {
        if (pruneBlockPhis(stmt.body, directUses)) prunedAny = true;
        const keptPhis = [];
        for (const phi of stmt.phis) {
          if (directUses.has(phi.id) || directUses.has(phi.exitId)) {
            keptPhis.push(phi);
          } else {
            if (!isTotalInFn(phi.nextVal)) {
              insertKeepAlive(fn, stmt.body, phi.nextVal, stmt.location);
            }
            prunedAny = true;
          }
        }
        stmt.phis = keptPhis;
      }
    }
    return prunedAny;
  };

  let changed = true;
  while (changed) {
    const directUses = computeDirectPhiUses(fn);
    changed = pruneBlockPhis(fn.body, directUses);
  }

  // 2. Drop redundant KeepAlive statements recursively across blocks & nested branches/loops
  const collectExprInto = (id: ValueId, target: Set<ValueId>, validatedNums?: Set<ValueId>): void => {
    if (target.has(id)) return;
    target.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    if (validatedNums) {
      if (producesValidVmNumber(node)) {
        validatedNums.add(id);
      }
      if (node.kind === 'Binary' && node.numeric) {
        validatedNums.add(node.left);
        validatedNums.add(node.right);
      } else if (node.kind === 'Unary' && (node.op === UnaryOperator.NEGATE || node.op === UnaryOperator.NOT)) {
        validatedNums.add(node.operand);
      } else if (
        node.kind === 'BuiltinCall' &&
        (node.fn === GlobalFunction.ABS ||
          node.fn === GlobalFunction.MIN ||
          node.fn === GlobalFunction.MAX ||
          node.fn === GlobalFunction.WITHIN)
      ) {
        for (const a of node.args) validatedNums.add(a);
      } else if (node.kind === 'Split') {
        validatedNums.add(node.index);
      } else if (node.kind === 'Introspect' && node.index !== undefined) {
        validatedNums.add(node.index);
      } else if (
        node.kind === 'Cast' &&
        !node.isUnsafe &&
        node.from === PrimitiveType.INT &&
        node.to === PrimitiveType.BOOL
      ) {
        validatedNums.add(node.operand);
      }
    }
    for (const opId of getNodeOperands(node)) {
      collectExprInto(opId, target, validatedNums);
    }
  };

  const collectStmtUncondUsed = (stmt: IRStatement, target: Set<ValueId>, validatedNums?: Set<ValueId>): void => {
    if (stmt.kind === 'Require') collectExprInto(stmt.condition, target, validatedNums);
    else if (stmt.kind === 'TimeCheck') {
      collectExprInto(stmt.value, target, validatedNums);
      if (validatedNums) validatedNums.add(stmt.value);
    } else if (stmt.kind === 'ParamSizeCheck') collectExprInto(stmt.param, target, validatedNums);
    else if (stmt.kind === 'Log') {
      for (const arg of stmt.args) {
        if (arg.kind === 'value') collectExprInto(arg.value, target, validatedNums);
      }
    } else if (stmt.kind === 'UserCallStmt') {
      for (const a of stmt.args) collectExprInto(a, target, validatedNums);
    } else if (stmt.kind === 'Return') {
      for (const v of stmt.values) collectExprInto(v, target, validatedNums);
    } else if (stmt.kind === 'Branch') {
      collectExprInto(stmt.condition, target, validatedNums);
    } else if (stmt.kind === 'Loop') {
      for (const h of stmt.hoisted) collectExprInto(h, target, validatedNums);
      for (const phi of stmt.phis) collectExprInto(phi.initVal, target, validatedNums);
    }
  };

  const collectBlockAnyUsed = (block: IRBlock, target: Set<ValueId>): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'KeepAlive') collectExprInto(stmt.value, target);
      else if (stmt.kind === 'Require') collectExprInto(stmt.condition, target);
      else if (stmt.kind === 'TimeCheck') collectExprInto(stmt.value, target);
      else if (stmt.kind === 'ParamSizeCheck') collectExprInto(stmt.param, target);
      else if (stmt.kind === 'Log') {
        for (const arg of stmt.args) {
          if (arg.kind === 'value') collectExprInto(arg.value, target);
        }
      } else if (stmt.kind === 'UserCallStmt') {
        for (const a of stmt.args) collectExprInto(a, target);
      } else if (stmt.kind === 'Return') {
        for (const v of stmt.values) collectExprInto(v, target);
      } else if (stmt.kind === 'Branch') {
        collectExprInto(stmt.condition, target);
        collectBlockAnyUsed(stmt.thenBlock, target);
        if (stmt.elseBlock) collectBlockAnyUsed(stmt.elseBlock, target);
        for (const phi of stmt.phis) {
          collectExprInto(phi.thenVal, target);
          collectExprInto(phi.elseVal, target);
        }
      } else if (stmt.kind === 'Loop') {
        for (const h of stmt.hoisted) collectExprInto(h, target);
        for (const phi of stmt.phis) {
          collectExprInto(phi.initVal, target);
          collectExprInto(phi.nextVal, target);
        }
        collectExprInto(stmt.condition, target);
        collectBlockAnyUsed(stmt.body, target);
      }
    }
  };

  const keepAliveUseCounts = computeUseCounts(fn);
  const emptyValidated = new Set<ValueId>();

  const isShallowlyTotalWithContext = (node: IRNode, validatedNums: Set<ValueId>): boolean => {
    if (node.kind === 'Cast' && node.proofObligation) return false;
    if (isLocallyTotal(fn.values, node)) return true;
    const isKnownNum = (valId: ValueId): boolean => {
      if (validatedNums.has(valId)) return true;
      const n = fn.values.get(valId);
      return n !== undefined && producesValidVmNumber(n);
    };
    if (node.kind === 'Cast' && !node.isUnsafe && node.from instanceof BytesType && node.to === PrimitiveType.INT) {
      const opMax = knownMaxByteLength(fn, identity, node.operand, checkedParamBounds);
      return opMax !== undefined && opMax <= MAX_STACK_ITEM_SIZE;
    }
    if (node.kind === 'Cast' && !node.isUnsafe && node.from === PrimitiveType.INT && node.to === PrimitiveType.BOOL) {
      return isKnownNum(node.operand);
    }
    if (node.kind === 'Binary' && !node.numeric && node.op === BinaryOperator.PLUS) {
      const lMax = knownMaxByteLength(fn, identity, node.left, checkedParamBounds);
      const rMax = knownMaxByteLength(fn, identity, node.right, checkedParamBounds);
      return lMax !== undefined && rMax !== undefined && lMax + rMax <= MAX_STACK_ITEM_SIZE;
    }
    if (
      node.kind === 'Binary' &&
      node.numeric &&
      (node.op === BinaryOperator.EQ ||
        node.op === BinaryOperator.NE ||
        node.op === BinaryOperator.LT ||
        node.op === BinaryOperator.LE ||
        node.op === BinaryOperator.GT ||
        node.op === BinaryOperator.GE ||
        node.op === BinaryOperator.AND ||
        node.op === BinaryOperator.OR)
    ) {
      return isKnownNum(node.left) && isKnownNum(node.right);
    }
    if (node.kind === 'Unary' && (node.op === UnaryOperator.NEGATE || node.op === UnaryOperator.NOT)) {
      return isKnownNum(node.operand);
    }
    if (
      node.kind === 'BuiltinCall' &&
      (node.fn === GlobalFunction.ABS ||
        node.fn === GlobalFunction.MIN ||
        node.fn === GlobalFunction.MAX ||
        node.fn === GlobalFunction.WITHIN)
    ) {
      return node.args.every(isKnownNum);
    }
    if (node.kind === 'Split') {
      const idxC = getConst(fn, node.index);
      if (idxC?.kind !== 'int' || idxC.value < 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) return false;
      const baseLen = knownExactByteLength(fn, identity, node.input, checkedParamBounds);
      return baseLen !== undefined && Number(idxC.value) <= baseLen;
    }
    return false;
  };

  const isCoveredByUsed = (
    valId: ValueId,
    used: Set<ValueId>,
    validatedNums: Set<ValueId>,
    visited = new Set<ValueId>(),
  ): boolean => {
    if (used.has(valId)) return true;
    if (visited.has(valId)) return true;
    visited.add(valId);
    const node = fn.values.get(valId);
    if (!node) return false;
    if (node.kind === 'Cast' && node.proofObligation) return false;
    if (node.kind === 'CallPart' && used.has(node.call)) return true;
    if (node.kind === 'SplitPart' && used.has(node.split)) return true;
    if (isShallowlyTotalWithContext(node, validatedNums)) {
      return getNodeOperands(node).every((op) => isCoveredByUsed(op, used, validatedNums, visited));
    }
    return false;
  };

  const collectNonTotalTrapRoots = (
    id: ValueId,
    validatedNums: Set<ValueId>,
    out: ValueId[],
    seen = new Set<ValueId>(),
  ): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = fn.values.get(id);
    if (!node) {
      out.push(id);
      return;
    }
    if (node.kind === 'SplitPart' || node.kind === 'CallPart') {
      // Never unwrap SplitPart/CallPart into their multi-value Split/UserCall producer,
      // since ScheduleStack only materializes multi-output producers via Part nodes.
      if (!isTotalInFn(id)) {
        out.push(id);
      }
      return;
    }
    if (!isShallowlyTotalWithContext(node, validatedNums)) {
      out.push(id);
      return;
    }
    for (const opId of getNodeOperands(node)) {
      collectNonTotalTrapRoots(opId, validatedNums, out, seen);
    }
  };

  const stripRedundantKeepAlives = (
    block: IRBlock,
    dominatingUsed: Set<ValueId>,
    dominatingValidatedNums: Set<ValueId>,
    blockExitRoots: ValueId[] = [],
  ): void => {
    const stmts = block.statements;
    const stmtPreUncond: Set<ValueId>[] = [];
    const stmtPreValidated: Set<ValueId>[] = [];
    for (const stmt of stmts) {
      const s = new Set<ValueId>();
      const v = new Set<ValueId>();
      collectStmtUncondUsed(stmt, s, v);
      stmtPreUncond.push(s);
      stmtPreValidated.push(v);
    }
    const stmtKeepAliveCovered: ({ used: Set<ValueId>; val: Set<ValueId> } | undefined)[] = stmts.map((stmt) => {
      if (stmt.kind !== 'KeepAlive') return undefined;
      const used = new Set<ValueId>();
      const val = new Set<ValueId>();
      collectExprInto(stmt.value, used, val);
      return { used, val };
    });
    const stmtInnerRefs: (Set<ValueId> | undefined)[] = stmts.map((stmt) => {
      if (stmt.kind === 'Branch') {
        const s = new Set<ValueId>();
        collectBlockAnyUsed(stmt.thenBlock, s);
        if (stmt.elseBlock) collectBlockAnyUsed(stmt.elseBlock, s);
        for (const phi of stmt.phis) {
          collectExprInto(phi.thenVal, s);
          collectExprInto(phi.elseVal, s);
        }
        return s;
      }
      if (stmt.kind === 'Loop') {
        const s = new Set<ValueId>();
        collectExprInto(stmt.condition, s);
        collectBlockAnyUsed(stmt.body, s);
        for (const phi of stmt.phis) collectExprInto(phi.nextVal, s);
        return s;
      }
      return undefined;
    });

    const exitRootSet = new Set<ValueId>();
    const exitRootValidated = new Set<ValueId>();
    for (const root of blockExitRoots) collectExprInto(root, exitRootSet, exitRootValidated);

    const isRedundantForward = (valId: ValueId, startIdx: number): boolean => {
      for (let m = startIdx; m < stmts.length; m += 1) {
        if (isCoveredByUsed(valId, stmtPreUncond[m], stmtPreValidated[m])) return true;
        const ka = stmtKeepAliveCovered[m];
        if (ka && stmts[m].kind === 'KeepAlive' && (stmts[m] as { value: ValueId }).value !== valId) {
          if (isCoveredByUsed(valId, ka.used, ka.val)) return true;
        }
        const inner = stmtInnerRefs[m];
        if (inner && isCoveredByUsed(valId, inner, emptyValidated)) return false;
      }
      return isCoveredByUsed(valId, exitRootSet, exitRootValidated);
    };

    const evaluatedBefore = new Set<ValueId>(dominatingUsed);
    const validatedBefore = new Set<ValueId>(dominatingValidatedNums);
    const filtered: IRStatement[] = [];
    const childDoms: { stmt: IRStatement; dom: Set<ValueId>; valDom: Set<ValueId> }[] = [];

    for (let i = 0; i < stmts.length; i += 1) {
      const stmt = stmts[i];
      if (stmt.kind === 'KeepAlive') {
        if (isCoveredByUsed(stmt.value, evaluatedBefore, validatedBefore) || isRedundantForward(stmt.value, i + 1)) {
          continue;
        }
        // For genuinely dead KeepAlives (referenced nowhere else), peel off provably-total outer
        // wrappers (e.g. bounded OP_BIN2NUM, bounded OP_CAT, already-validated numeric comparisons)
        // and keep only minimal non-total child roots not already evaluated unconditionally.
        if ((keepAliveUseCounts.get(stmt.value) ?? 0) <= 1) {
          const roots: ValueId[] = [];
          collectNonTotalTrapRoots(stmt.value, validatedBefore, roots);
          const remaining = roots.filter(
            (r) => !isCoveredByUsed(r, evaluatedBefore, validatedBefore) && !isRedundantForward(r, i + 1),
          );
          if (remaining.length === 0) {
            continue;
          }
          if (remaining.length !== 1 || remaining[0] !== stmt.value) {
            for (const r of remaining) {
              collectExprInto(r, evaluatedBefore, validatedBefore);
              filtered.push({ kind: 'KeepAlive', value: r, location: stmt.location });
            }
            continue;
          }
        }
        collectExprInto(stmt.value, evaluatedBefore, validatedBefore);
        filtered.push(stmt);
        continue;
      }

      for (const id of stmtPreUncond[i]) evaluatedBefore.add(id);
      for (const id of stmtPreValidated[i]) validatedBefore.add(id);
      if (stmt.kind === 'Branch' || stmt.kind === 'Loop') {
        childDoms.push({
          stmt,
          dom: new Set<ValueId>(evaluatedBefore),
          valDom: new Set<ValueId>(validatedBefore),
        });
      }
      filtered.push(stmt);
    }
    block.statements = filtered;

    for (const { stmt, dom, valDom } of childDoms) {
      if (stmt.kind === 'Branch') {
        stripRedundantKeepAlives(
          stmt.thenBlock,
          dom,
          valDom,
          stmt.phis.map((p) => p.thenVal),
        );
        if (stmt.elseBlock) {
          stripRedundantKeepAlives(
            stmt.elseBlock,
            dom,
            valDom,
            stmt.phis.map((p) => p.elseVal),
          );
        }
      } else if (stmt.kind === 'Loop') {
        const loopExitRoots = stmt.phis.map((p) => p.nextVal);
        if (stmt.loopKind === 'doWhile') {
          loopExitRoots.push(stmt.condition);
        }
        stripRedundantKeepAlives(stmt.body, dom, valDom, loopExitRoots);
      }
    }
  };

  stripRedundantKeepAlives(fn.body, new Set(), new Set());

  // 3. Prune unreachable IR nodes (keep entryStack Params and live Phis)
  const counts = computeUseCounts(fn);
  const keepSet = new Set<ValueId>(fn.entryStack);
  const collectLivePhiDefs = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        for (const phi of stmt.phis) keepSet.add(phi.id);
        collectLivePhiDefs(stmt.thenBlock);
        if (stmt.elseBlock) collectLivePhiDefs(stmt.elseBlock);
      } else if (stmt.kind === 'Loop') {
        for (const phi of stmt.phis) {
          keepSet.add(phi.id);
          keepSet.add(phi.exitId);
        }
        collectLivePhiDefs(stmt.body);
      }
    }
  };
  collectLivePhiDefs(fn.body);

  for (const id of [...fn.values.keys()]) {
    if (!counts.has(id) && !keepSet.has(id)) {
      fn.values.delete(id);
    }
  }
}

/**
 * Computes the set of ValueIds transitively needed by real statements (Requires, TimeChecks,
 * ParamSizeChecks, KeepAlives, UserCallStmts, Returns, Branch/Loop conditions) plus Phi edges
 * feeding already-live Phis.
 */
function computeDirectPhiUses(fn: IRFunction): Set<ValueId> {
  const live = new Set<ValueId>();
  const markExpr = (id: ValueId): void => {
    if (live.has(id)) return;
    live.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) markExpr(opId);
  };

  // Collect all phis for fixpoint propagation
  const branchPhis: Array<{ id: ValueId; thenVal: ValueId; elseVal: ValueId }> = [];
  const loopPhis: Array<{ id: ValueId; exitId: ValueId; initVal: ValueId; nextVal: ValueId }> = [];

  const scanRoots = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      switch (stmt.kind) {
        case 'Require':
          markExpr(stmt.condition);
          break;
        case 'TimeCheck':
          markExpr(stmt.value);
          break;
        case 'ParamSizeCheck':
          markExpr(stmt.param);
          break;
        case 'KeepAlive':
          markExpr(stmt.value);
          break;
        case 'Log':
          for (const arg of stmt.args) {
            if (arg.kind === 'value') markExpr(arg.value);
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
          scanRoots(stmt.thenBlock);
          if (stmt.elseBlock) scanRoots(stmt.elseBlock);
          for (const phi of stmt.phis) branchPhis.push(phi);
          break;
        case 'Loop':
          markExpr(stmt.condition);
          scanRoots(stmt.body);
          for (const phi of stmt.phis) loopPhis.push(phi);
          break;
      }
    }
  };

  scanRoots(fn.body);

  let changed = true;
  while (changed) {
    changed = false;
    const prevSize = live.size;
    for (const phi of branchPhis) {
      if (live.has(phi.id)) {
        markExpr(phi.thenVal);
        markExpr(phi.elseVal);
      }
    }
    for (const phi of loopPhis) {
      if (live.has(phi.id) || live.has(phi.exitId)) {
        markExpr(phi.initVal);
        markExpr(phi.nextVal);
      }
    }
    if (live.size !== prevSize) changed = true;
  }

  return live;
}

/**
 * Loop-Invariant Code Motion (LICM):
 * Hoists pure, profitable loop-invariant subexpressions (e.g. constructor math,
 * constant introspection reads, large multi-use constants) before `OP_BEGIN`.
 */
function runLICM(fn: IRFunction): void {
  const visitBlock = (block: IRBlock, outerVariant: Set<ValueId>): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        visitBlock(stmt.thenBlock, outerVariant);
        if (stmt.elseBlock) visitBlock(stmt.elseBlock, outerVariant);
      } else if (stmt.kind === 'Loop') {
        const loopVariant = collectLoopVariantIds(fn, stmt, outerVariant);
        // Recurse into inner loops first
        visitBlock(stmt.body, loopVariant);
        hoistLoopInvariants(fn, stmt, loopVariant);
      }
    }
  };

  visitBlock(fn.body, new Set());
}

function collectLoopVariantIds(fn: IRFunction, loop: IRLoopStmt, outerVariant: Set<ValueId>): Set<ValueId> {
  const variant = new Set<ValueId>(outerVariant);
  for (const phi of loop.phis) {
    variant.add(phi.id);
    variant.add(phi.exitId);
  }
  const collectInnerPhis = (block: IRBlock): void => {
    for (const s of block.statements) {
      if (s.kind === 'Branch') {
        for (const p of s.phis) variant.add(p.id);
        collectInnerPhis(s.thenBlock);
        if (s.elseBlock) collectInnerPhis(s.elseBlock);
      } else if (s.kind === 'Loop') {
        for (const p of s.phis) {
          variant.add(p.id);
          variant.add(p.exitId);
        }
        collectInnerPhis(s.body);
      }
    }
  };
  collectInnerPhis(loop.body);

  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, node] of fn.values) {
      if (variant.has(id)) continue;
      const ops = getNodeOperands(node);
      if (ops.some((op) => variant.has(op))) {
        variant.add(id);
        changed = true;
      }
    }
  }
  return variant;
}

function isLoopGuaranteedToEnter(fn: IRFunction, loop: IRLoopStmt): boolean {
  if (loop.loopKind === 'doWhile') return true;
  // Evaluate simple constant comparison condition on initial phi values (e.g. `for (int k = 0; k < 254; k++)`)
  const initMap = new Map<ValueId, ValueId>();
  for (const phi of loop.phis) initMap.set(phi.id, phi.initVal);

  const evalInitConst = (id: ValueId): ConstValue | undefined => {
    const mapped = initMap.get(id) ?? id;
    const node = fn.values.get(mapped);
    if (!node) return undefined;
    if (node.kind === 'Const') return node.value;
    if (node.kind === 'Binary') {
      const lc = evalInitConst(node.left);
      const rc = evalInitConst(node.right);
      if (lc && rc) return foldBinaryConstants(node, lc, rc);
    }
    return undefined;
  };

  const c = evalInitConst(loop.condition);
  return c?.kind === 'bool' && c.value === true;
}

function hoistLoopInvariants(fn: IRFunction, loop: IRLoopStmt, variant: Set<ValueId>): void {
  const checkedParamBounds = collectCheckedParamBounds(fn);
  const identity = (id: ValueId): ValueId => id;
  const bodyAlwaysRuns = isLoopGuaranteedToEnter(fn, loop);

  // Count how many times each expression is used inside the loop + track whether it's unconditionally executed
  const loopUseCounts = new Map<ValueId, number>();
  const uncondInLoop = new Set<ValueId>();

  const scanExpr = (id: ValueId, isUncond: boolean, visited = new Set<ValueId>()): void => {
    loopUseCounts.set(id, (loopUseCounts.get(id) ?? 0) + 1);
    if (isUncond) uncondInLoop.add(id);
    if (visited.has(id)) return;
    visited.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) scanExpr(opId, isUncond, visited);
  };

  const scanBlock = (block: IRBlock, isUncond: boolean): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Require') scanExpr(stmt.condition, isUncond);
      else if (stmt.kind === 'TimeCheck') scanExpr(stmt.value, isUncond);
      else if (stmt.kind === 'KeepAlive') scanExpr(stmt.value, isUncond);
      else if (stmt.kind === 'Log') {
        for (const arg of stmt.args) {
          if (arg.kind === 'value') scanExpr(arg.value, isUncond);
        }
      } else if (stmt.kind === 'UserCallStmt') {
        for (const a of stmt.args) scanExpr(a, isUncond);
      } else if (stmt.kind === 'Branch') {
        scanExpr(stmt.condition, isUncond);
        scanBlock(stmt.thenBlock, false);
        if (stmt.elseBlock) scanBlock(stmt.elseBlock, false);
        for (const p of stmt.phis) {
          scanExpr(p.thenVal, false);
          scanExpr(p.elseVal, false);
        }
      } else if (stmt.kind === 'Loop') {
        for (const h of stmt.hoisted) scanExpr(h, isUncond);
        for (const p of stmt.phis) {
          scanExpr(p.initVal, isUncond);
          scanExpr(p.nextVal, false);
        }
        scanExpr(stmt.condition, isUncond && stmt.loopKind !== 'doWhile');
        scanBlock(stmt.body, false);
      }
    }
  };

  // Loop condition runs unconditionally before the loop body ONLY for `while`/`for` loops.
  // For `do..while`, the body runs first (and may `require(...)` before the condition is evaluated).
  scanExpr(loop.condition, loop.loopKind !== 'doWhile');
  scanBlock(loop.body, bodyAlwaysRuns);
  for (const phi of loop.phis) {
    scanExpr(phi.nextVal, bodyAlwaysRuns);
  }

  // Estimate live stack depth inside the loop to avoid hoisting onto ultra-deep stacks (like Miller's 25+ slots)
  const livePhiCount = loop.phis.length;
  const isDeepLoop = livePhiCount >= 8;

  const candidates = new Set<ValueId>();
  for (const [id, uses] of loopUseCounts) {
    if (variant.has(id)) continue;
    const node = fn.values.get(id);
    if (!node) continue;
    if (node.kind === 'Param' || node.kind === 'Phi' || node.kind === 'Split' || node.kind === 'CallPart') continue;
    if (node.kind === 'UserCall' && !node.isPure) continue;

    // Safety check: must either be total OR guaranteed to execute at least once unconditionally
    const safeToHoist = isDeeplyTotalWithBounds(fn, identity, id, checkedParamBounds) || uncondInLoop.has(id);
    if (!safeToHoist) continue;

    const cost = estimateReemitCost(id, fn.values);
    if (node.kind === 'Const') {
      // Never hoist a constant used only once inside a loop (adds OP_PICK bytes + depth tax)
      if (cost >= 4 && uses >= 2 && !isDeepLoop) {
        candidates.add(id);
      }
      continue;
    }

    if (isCheapConstIntrospect(id, fn.values)) continue;

    // For computed expressions:
    // - Hoist if cost >= 2 and used >= 2 times on a shallow loop (wins bytes AND opCost!)
    // - Or if expensive/multi-op (including `toPaddedBytes(inv, N)` / indexed introspection / hashes) on a shallow loop
    const isExpensive =
      cost >= 3 ||
      (node.kind === 'Introspect' && node.index !== undefined) ||
      node.kind === 'BuiltinCall' ||
      node.kind === 'UserCall' ||
      node.kind === 'LockingBytecode';
    if (uses >= 2 && cost >= 2 && !isDeepLoop) {
      candidates.add(id);
    } else if (isExpensive && cost >= 2 && !isDeepLoop) {
      candidates.add(id);
    }
  }

  // Keep only the exact maximal hoisted frontier reachable from non-hoisted expressions inside the loop
  // (never hoist intermediate sub-operands such as Split bases/parts that are only consumed by already-hoisted nodes).
  const frontier = new Set<ValueId>();
  const visitedFrontier = new Set<ValueId>();

  const walkFrontierExpr = (id: ValueId): void => {
    if (candidates.has(id)) {
      frontier.add(id);
      return;
    }
    if (visitedFrontier.has(id)) return;
    visitedFrontier.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) {
      walkFrontierExpr(opId);
    }
  };

  const walkFrontierBlock = (block: IRBlock): void => {
    for (const stmt of block.statements) {
      if (stmt.kind === 'Require') walkFrontierExpr(stmt.condition);
      else if (stmt.kind === 'TimeCheck') walkFrontierExpr(stmt.value);
      else if (stmt.kind === 'KeepAlive') walkFrontierExpr(stmt.value);
      else if (stmt.kind === 'Log') {
        for (const arg of stmt.args) {
          if (arg.kind === 'value') walkFrontierExpr(arg.value);
        }
      } else if (stmt.kind === 'UserCallStmt') {
        for (const a of stmt.args) walkFrontierExpr(a);
      } else if (stmt.kind === 'Branch') {
        walkFrontierExpr(stmt.condition);
        walkFrontierBlock(stmt.thenBlock);
        if (stmt.elseBlock) walkFrontierBlock(stmt.elseBlock);
        for (const p of stmt.phis) {
          walkFrontierExpr(p.thenVal);
          walkFrontierExpr(p.elseVal);
        }
      } else if (stmt.kind === 'Loop') {
        for (const h of stmt.hoisted) walkFrontierExpr(h);
        for (const p of stmt.phis) {
          walkFrontierExpr(p.initVal);
          walkFrontierExpr(p.nextVal);
        }
        walkFrontierExpr(stmt.condition);
        walkFrontierBlock(stmt.body);
      }
    }
  };

  walkFrontierExpr(loop.condition);
  walkFrontierBlock(loop.body);
  for (const phi of loop.phis) {
    walkFrontierExpr(phi.nextVal);
  }

  loop.hoisted = [...frontier].sort((a, b) => a - b);
}

function isCheapConstIntrospect(id: ValueId, values: Map<ValueId, IRNode>): boolean {
  const node = values.get(id);
  if (!node || node.kind !== 'Introspect' || node.index === undefined) return false;
  if (estimateReemitCost(id, values) > 2) return false;
  const idxNode = values.get(node.index);
  return idxNode?.kind === 'Const' || (idxNode?.kind === 'Introspect' && idxNode.index === undefined);
}

function containsExpensiveOp(id: ValueId, values: Map<ValueId, IRNode>, visited = new Set<ValueId>()): boolean {
  if (visited.has(id)) return false;
  visited.add(id);
  const node = values.get(id);
  if (!node || node.kind === 'Param' || node.kind === 'Phi' || node.kind === 'Const') return false;
  if (
    (node.kind === 'Binary' &&
      (node.op === BinaryOperator.MUL || node.op === BinaryOperator.DIV || node.op === BinaryOperator.MOD)) ||
    node.kind === 'BuiltinCall' ||
    node.kind === 'UserCall' ||
    node.kind === 'LockingBytecode' ||
    (node.kind === 'Introspect' && node.index !== undefined && !isCheapConstIntrospect(id, values))
  ) {
    return true;
  }
  for (const opId of getNodeOperands(node)) {
    if (containsExpensiveOp(opId, values, visited)) return true;
  }
  return false;
}

/**
 * Decides which multi-use SSA values are profitable to materialize on the stack
 * vs re-emitting at each use site.
 */
function computeMaterializedHints(fn: IRFunction): void {
  fn.materializedHints.clear();
  const useCounts = computeUseCounts(fn);

  const stmtUseSpans = new Map<ValueId, { first: number; last: number; sameStmtMax: number; count: number }>();
  const inLoopValues = new Set<ValueId>();
  let flatStmtIndex = 0;

  const scanExprInStmt = (
    id: ValueId,
    stmtLocalCounts: Map<ValueId, number>,
    inLoop: boolean,
    visited = new Set<ValueId>(),
  ): void => {
    stmtLocalCounts.set(id, (stmtLocalCounts.get(id) ?? 0) + 1);
    if (inLoop) inLoopValues.add(id);
    if (visited.has(id)) return;
    visited.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) {
      scanExprInStmt(opId, stmtLocalCounts, inLoop, visited);
    }
  };

  const scanStmt = (stmt: IRStatement, inLoop: boolean): void => {
    const idx = flatStmtIndex;
    flatStmtIndex += 1;
    const localCounts = new Map<ValueId, number>();

    switch (stmt.kind) {
      case 'Require':
        scanExprInStmt(stmt.condition, localCounts, inLoop);
        break;
      case 'TimeCheck':
        scanExprInStmt(stmt.value, localCounts, inLoop);
        break;
      case 'ParamSizeCheck':
        scanExprInStmt(stmt.param, localCounts, inLoop);
        break;
      case 'KeepAlive':
        scanExprInStmt(stmt.value, localCounts, inLoop);
        break;
      case 'Log':
        for (const arg of stmt.args) {
          if (arg.kind === 'value') scanExprInStmt(arg.value, localCounts, inLoop);
        }
        break;
      case 'UserCallStmt':
        for (const a of stmt.args) scanExprInStmt(a, localCounts, inLoop);
        break;
      case 'Return':
        for (const v of stmt.values) scanExprInStmt(v, localCounts, inLoop);
        break;
      case 'Branch':
        scanExprInStmt(stmt.condition, localCounts, inLoop);
        for (const phi of stmt.phis) {
          scanExprInStmt(phi.thenVal, localCounts, inLoop);
          scanExprInStmt(phi.elseVal, localCounts, inLoop);
        }
        break;
      case 'Loop':
        for (const h of stmt.hoisted) {
          fn.materializedHints.add(h);
        }
        for (const phi of stmt.phis) {
          scanExprInStmt(phi.initVal, localCounts, inLoop);
          scanExprInStmt(phi.nextVal, localCounts, true);
        }
        scanExprInStmt(stmt.condition, localCounts, true);
        break;
    }

    for (const [id, c] of localCounts) {
      const prev = stmtUseSpans.get(id);
      if (!prev) {
        stmtUseSpans.set(id, { first: idx, last: idx, sameStmtMax: c, count: c });
      } else {
        prev.last = idx;
        prev.sameStmtMax = Math.max(prev.sameStmtMax, c);
        prev.count += c;
      }
    }

    if (stmt.kind === 'Branch') {
      for (const s of stmt.thenBlock.statements) scanStmt(s, inLoop);
      if (stmt.elseBlock) {
        for (const s of stmt.elseBlock.statements) scanStmt(s, inLoop);
      }
    } else if (stmt.kind === 'Loop') {
      for (const s of stmt.body.statements) scanStmt(s, true);
    }
  };

  for (const stmt of fn.body.statements) {
    scanStmt(stmt, false);
  }

  const usedBySize = new Set<ValueId>();
  for (const node of fn.values.values()) {
    if (node.kind === 'Unary' && node.op === UnaryOperator.SIZE) {
      usedBySize.add(node.operand);
    }
  }

  for (const [id, node] of fn.values) {
    if (node.kind === 'Param' || node.kind === 'Phi') continue;
    if (node.kind === 'Split') continue;
    // Multi-return UserCall is handled via CallPart demand
    if (node.kind === 'UserCall' && node.returnTypes.length > 1) continue;

    const totalUses = useCounts.get(id) ?? 0;
    if (totalUses < 2) continue;

    // Never re-emit impure / asm single-return UserCalls when referenced more than once
    if (node.kind === 'UserCall' && !node.isPure) {
      fn.materializedHints.add(id);
      continue;
    }

    if (isCheapReemit(id, fn.values)) continue;

    // Values queried by `.length` (`OP_SIZE`) and also used elsewhere keep themselves on stack
    // for FREE via `OP_DUP OP_SIZE OP_NIP => OP_SIZE`, saving both bytes and re-emission opCost!
    if (usedBySize.has(id)) {
      fn.materializedHints.add(id);
      continue;
    }

    const cost = estimateReemitCost(id, fn.values);
    const span = stmtUseSpans.get(id);
    const expensive = containsExpensiveOp(id, fn.values);
    const inLoop = inLoopValues.has(id);

    if (cost >= 3) {
      if (node.kind === 'Const' && cost === 3 && totalUses === 2 && span && span.last - span.first > 4 && !inLoop) {
        continue;
      }
      fn.materializedHints.add(id);
    } else if (cost === 2) {
      if (
        expensive ||
        (inLoop && !isCheapConstIntrospect(id, fn.values)) ||
        (span && (span.sameStmtMax >= 2 || span.last - span.first <= 2 || totalUses >= 3))
      ) {
        fn.materializedHints.add(id);
      }
    } else if (cost === 1 && expensive) {
      // Single-op expensive expressions over Param/Phi operands (e.g. OP_MUL/OP_DIV/sha256 or
      // indexed introspection tx.outputs[i].*) actually cost >= 2 bytes + high opCost to re-emit.
      if (inLoop || (span && (span.sameStmtMax >= 2 || span.last - span.first <= 2 || totalUses >= 3))) {
        fn.materializedHints.add(id);
      }
    }
  }
}

/**
 * Automatic Cross-Arm `OP_DEFINE` Outlining:
 * Finds identical contiguous verification statement sequences (0-arg or 1-arg pure
 * require sequences that don't use OP_CHECKSIG/OP_CHECKMULTISIG/OP_ACTIVEBYTECODE)
 * shared across >= 2 arms of a multi-function contract, and outlines them into a
 * shared global void helper when `(occurrences - 1) * estBytes > defineOverhead + occurrences * 2`.
 */
function outlineSharedArmStatements(contract: IRContract): void {
  interface CanonStmt {
    key: string;
    argIds: ValueId[];
    estBytes: number;
  }

  const canonicalizeRequire = (fn: IRFunction, stmt: IRStatement): CanonStmt | undefined => {
    if (stmt.kind !== 'Require') return undefined;
    const argOrder: ValueId[] = [];
    const argIndex = new Map<ValueId, number>();
    let unsafe = false;

    const encodeExpr = (id: ValueId): string => {
      const node = fn.values.get(id);
      if (!node) {
        unsafe = true;
        return '?';
      }
      switch (node.kind) {
        case 'Param': {
          let idx = argIndex.get(id);
          if (idx === undefined) {
            idx = argOrder.length;
            argOrder.push(id);
            argIndex.set(id, idx);
          }
          return `P${idx}`;
        }
        case 'Phi':
        case 'MultiSig':
        case 'UserCall':
        case 'CallPart':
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
          return `I:${node.op}(${node.index !== undefined ? encodeExpr(node.index) : ''})`;
        case 'Unary':
          return `U:${node.op}(${encodeExpr(node.operand)})`;
        case 'Cast':
          if (node.proofObligation) {
            unsafe = true;
            return '?';
          }
          return `K:${node.from.toString()}:${node.to.toString()}:${node.isUnsafe}(${encodeExpr(node.operand)})`;
        case 'Binary':
          return `B:${node.op}:${node.numeric}(${encodeExpr(node.left)},${encodeExpr(node.right)})`;
        case 'Split':
          return `S(${encodeExpr(node.input)},${encodeExpr(node.index)})`;
        case 'SplitPart':
          return `SP:${node.part}(${encodeExpr(node.split)})`;
        case 'BuiltinCall':
          if (node.fn === GlobalFunction.CHECKSIG || node.fn === GlobalFunction.CHECKMULTISIG) {
            unsafe = true;
            return '?';
          }
          return `F:${node.fn}(${node.args.map(encodeExpr).join(',')})`;
        case 'LockingBytecode':
          return `L:${node.className}(${node.arg !== undefined ? encodeExpr(node.arg) : (node.chunks ?? []).map(encodeExpr).join(',')})`;
      }
    };

    const key = `${encodeExpr(stmt.condition)}#${stmt.message ?? ''}`;
    if (unsafe || argOrder.length > 2) return undefined;
    const estBytes = estimateReemitCost(stmt.condition, fn.values) + 1;
    return { key, argIds: argOrder, estBytes };
  };

  // Look for maximal contiguous 0-arg or 1-arg shared require sequences across arms
  // (requiring identical parameter bindings across the sequence for 1-arg sequences)
  const armCanons = contract.functions.map((fn) => fn.body.statements.map((s) => canonicalizeRequire(fn, s)));

  interface SeqCandidate {
    sig: string;
    len: number;
    estBytes: number;
    argCount: number;
    occurrences: Array<{ fnIdx: number; startIdx: number; args: ValueId[] }>;
  }

  const seqMap = new Map<string, SeqCandidate>();

  for (let fnIdx = 0; fnIdx < contract.functions.length; fnIdx += 1) {
    const canons = armCanons[fnIdx];
    const fn = contract.functions[fnIdx];
    for (let start = 0; start < canons.length; start += 1) {
      if (!canons[start]) continue;
      const sharedArgs: ValueId[] = [];
      const argMap = new Map<ValueId, number>();
      let totalEst = 0;
      const keys: string[] = [];

      for (let end = start; end < canons.length && end - start < 10; end += 1) {
        const c = canons[end];
        if (!c) break;
        // Re-index args consistently across the sequence
        let tooManyArgs = false;
        const stmtArgSlots: number[] = [];
        for (const aId of c.argIds) {
          let slot = argMap.get(aId);
          if (slot === undefined) {
            if (sharedArgs.length >= 2) {
              tooManyArgs = true;
              break;
            }
            slot = sharedArgs.length;
            sharedArgs.push(aId);
            argMap.set(aId, slot);
          }
          stmtArgSlots.push(slot);
        }
        if (tooManyArgs) break;

        keys.push(`${c.key}[${stmtArgSlots.join(',')}]`);
        totalEst += c.estBytes;

        // Don't outline the VERY LAST statement of a function if it's a single statement (loses final verify elimination)
        if (end === fn.body.statements.length - 1 && end === start) continue;

        const sig = keys.join('|');
        const entry = seqMap.get(sig) ?? {
          sig,
          len: end - start + 1,
          estBytes: totalEst,
          argCount: sharedArgs.length,
          occurrences: [],
        };
        // Avoid overlapping occurrences in the same arm
        if (!entry.occurrences.some((o) => o.fnIdx === fnIdx && o.startIdx + entry.len > start)) {
          entry.occurrences.push({ fnIdx, startIdx: start, args: [...sharedArgs] });
        }
        seqMap.set(sig, entry);
      }
    }
  }

  // Pick the highest-savings non-overlapping candidate above profitability threshold
  // Define overhead: bodyBytes + 3 (push + fnId + OP_DEFINE)
  // Per call: 2 (fnId + OP_INVOKE) + ~1B per arg passing overhead
  // Also require strong savings (>= 12B net) so opCost delta stays <= 0!
  let best: SeqCandidate | undefined;
  let bestSavings = 11;
  for (const cand of seqMap.values()) {
    const distinctArms = new Set(cand.occurrences.map((o) => o.fnIdx)).size;
    if (distinctArms < 2) continue;
    const count = cand.occurrences.length;
    const callOverhead = 2 + cand.argCount;
    const savings = (count - 1) * cand.estBytes - (4 + count * callOverhead);
    if (savings > bestSavings) {
      bestSavings = savings;
      best = cand;
    }
  }

  if (!best) return;

  // Build synthetic global void function from first occurrence (collision-safe against user global functions)
  const templateOcc = best.occurrences[0];
  const templateFn = contract.functions[templateOcc.fnIdx];
  const existingGlobalNames = new Set(contract.globalFunctions.map((g) => g.name));
  let outlineIdx = contract.globalFunctions.length;
  while (existingGlobalNames.has(`__cashir_outline_${outlineIdx}`)) {
    outlineIdx += 1;
  }
  const helperName = `__cashir_outline_${outlineIdx}`;
  const helperValues = new Map<ValueId, IRNode>();
  let nextId = 0;
  const cloneMap = new Map<ValueId, ValueId>();

  // Global function entryStack: top-to-bottom is [arg_{k-1}, ..., arg_0]
  const entryStack: ValueId[] = [];
  const functionParams: ValueId[] = [];
  for (let i = best.argCount - 1; i >= 0; i -= 1) {
    const origArgId = templateOcc.args[i];
    const origNode = templateFn.values.get(origArgId);
    const paramId = nextId++;
    helperValues.set(paramId, {
      id: paramId,
      kind: 'Param',
      type: origNode?.type ?? PrimitiveType.INT,
      paramName: `p${i}`,
      paramRole: 'global',
      entryIndex: entryStack.length,
      name: `p${i}`,
    });
    entryStack.push(paramId);
    functionParams.push(paramId);
    cloneMap.set(origArgId, paramId);
  }

  const cloneExpr = (origId: ValueId): ValueId => {
    const existing = cloneMap.get(origId);
    if (existing !== undefined) return existing;
    const orig = templateFn.values.get(origId)!;
    const newId = nextId++;
    // Clone operands first
    const cloned = replaceNodeOperands(orig, cloneExpr);
    helperValues.set(newId, { ...cloned, id: newId });
    cloneMap.set(origId, newId);
    return newId;
  };

  const helperStmts: IRStatement[] = [];
  for (let offset = 0; offset < best.len; offset += 1) {
    const s = templateFn.body.statements[templateOcc.startIdx + offset];
    if (s.kind === 'Require') {
      helperStmts.push({
        kind: 'Require',
        condition: cloneExpr(s.condition),
        message: s.message,
        location: s.location,
      });
    }
  }

  const helperFn: IRFunction = optimizeIRFunction({
    name: helperName,
    isGlobal: true,
    returnCount: 0,
    isRecursive: false,
    isPure: false,
    location: helperStmts[0]?.location,
    endLocation: helperStmts.at(-1)?.location,
    parameters: Array.from({ length: best.argCount }, (_, i) => {
      const origNode = templateFn.values.get(templateOcc.args[i]);
      return { name: `p${i}`, type: (origNode?.type ?? PrimitiveType.INT).toString() };
    }),
    entryStack,
    contractParams: [],
    functionParams,
    body: { statements: helperStmts },
    values: helperValues,
    nextValueId: nextId,
    materializedHints: new Set(),
  });

  contract.globalFunctions.push(helperFn);

  // Replace occurrences in each arm (from right to left to keep indices stable)
  const byFn = new Map<number, Array<{ startIdx: number; args: ValueId[] }>>();
  for (const occ of best.occurrences) {
    const list = byFn.get(occ.fnIdx) ?? [];
    list.push({ startIdx: occ.startIdx, args: occ.args });
    byFn.set(occ.fnIdx, list);
  }

  for (const [fnIdx, occs] of byFn) {
    const fn = contract.functions[fnIdx];
    occs.sort((a, b) => b.startIdx - a.startIdx);
    for (const occ of occs) {
      const callLocation = fn.body.statements[occ.startIdx]?.location;
      fn.body.statements.splice(occ.startIdx, best.len, {
        kind: 'UserCallStmt',
        fnName: helperName,
        args: occ.args,
        location: callLocation,
      });
    }
    optimizeIRFunction(fn);
  }
}
