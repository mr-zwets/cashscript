import { binToHex, flattenBinArray, padMinimallyEncodedVmNumber } from '@bitauth/libauth';
import { BytesType, decodeIntFromFixedBytes, encodeInt, PrimitiveType, TupleType } from '@cashscript/utils';
import { GlobalFunction } from '../ast/Globals.js';
import { BinaryOperator, NullaryOperator, UnaryOperator } from '../ast/Operator.js';
import { compileCast } from '../generation/utils.js';
import {
  computeUseCounts,
  constByteSize,
  ConstValue,
  encodeConstValue,
  estimateReemitCost,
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
  isDeeplyTotal,
  isTotalNode,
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
  const globalFunctions = contract.globalFunctions.map(optimizeIRFunction);
  const functions = contract.functions.map(optimizeIRFunction);
  const result: IRContract = {
    ...contract,
    globalFunctions,
    functions,
  };

  // Automatic cross-arm OP_DEFINE outlining (opt-in because OP_DEFINE + OP_INVOKE adds runtime opCost)
  if (options.allowOutlineCostOverhead && result.functions.length >= 2) {
    outlineSharedArmStatements(result);
  }

  return result;
}

export function optimizeIRFunction(fn: IRFunction): IRFunction {
  // Pass 1: Constant folding, no-op cast removal, algebraic & OP_CAT/OP_SPLIT simplifications
  foldConstantsAndSimplifications(fn);

  // Pass 2: Global Value Numbering / Pure CSE across the SSA DAG (LCSSA-safe)
  runPureCSE(fn);

  // Pass 2.5: Split-Chain Fusion (fuse multiple constant-offset splits/slices on the same base)
  fuseSplitChains(fn);

  // Pass 3: Second fold + CSE pass in case CSE or split-chain fusion exposed simplifications
  foldConstantsAndSimplifications(fn);
  runPureCSE(fn);

  // Pass 4: Dead-phi, dead-code & redundant KeepAlive elimination
  eliminateDeadCode(fn);

  // Pass 5: Loop-Invariant Code Motion (LICM)
  runLICM(fn);

  // Pass 6: Profitability analysis for materializing shared subexpressions
  computeMaterializedHints(fn);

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

function foldConstantsAndSimplifications(fn: IRFunction): void {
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
      // Invert numeric comparison under OP_NOT: !(a < b) => a >= b, !(a == b) => a != b, etc.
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
        }
        if (node.op === BinaryOperator.MINUS) {
          if (rc?.kind === 'int' && rc.value === 0n && leftNode && producesValidVmNumber(leftNode)) {
            remap.set(id, node.left);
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
        }
        if (node.op === BinaryOperator.DIV) {
          if (rc?.kind === 'int' && rc.value === 1n && leftNode && producesValidVmNumber(leftNode)) {
            remap.set(id, node.left);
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
              isGuaranteedTotalForPassthrough(fn, resolve, passthroughSrc, checkedParamBounds) ||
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

  // Fold branches with constant conditions
  const simplifyBlockBranches = (block: IRBlock): void => {
    const nextStmts: IRStatement[] = [];
    for (const stmt of block.statements) {
      if (stmt.kind === 'Branch') {
        simplifyBlockBranches(stmt.thenBlock);
        if (stmt.elseBlock) simplifyBlockBranches(stmt.elseBlock);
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
        simplifyBlockBranches(stmt.body);
      }
      nextStmts.push(stmt);
    }
    block.statements = nextStmts;
  };
  simplifyBlockBranches(fn.body);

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

function knownExactByteLength(
  fn: IRFunction,
  resolve: (id: ValueId) => ValueId,
  id: ValueId,
  checkedParamBounds: Map<ValueId, number>,
  visited = new Set<ValueId>(),
): number | undefined {
  const rid = resolve(id);
  if (visited.has(rid)) return undefined;
  visited.add(rid);
  const node = fn.values.get(rid);
  if (!node) return undefined;

  switch (node.kind) {
    case 'Const':
      return node.value.kind === 'bytes' ? node.value.value.byteLength : undefined;
    case 'Param':
      return checkedParamBounds.get(rid);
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
    default:
      return undefined;
  }
}

function isGuaranteedTotalForPassthrough(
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
  if (node.kind === 'SplitPart') {
    const splitNode = fn.values.get(resolve(node.split));
    if (splitNode?.kind !== 'Split') return false;
    const idxC = getConst(fn, resolve(splitNode.index));
    if (idxC?.kind !== 'int' || idxC.value < 0n || idxC.value > BigInt(MAX_STACK_ITEM_SIZE)) return false;
    const baseLen = knownExactByteLength(fn, resolve, splitNode.input, checkedParamBounds);
    if (baseLen === undefined || Number(idxC.value) > baseLen) return false;
    return isGuaranteedTotalForPassthrough(fn, resolve, splitNode.input, checkedParamBounds, visited);
  }
  if (!isTotalNode(node)) return false;
  for (const opId of getNodeOperands(node)) {
    if (!isGuaranteedTotalForPassthrough(fn, resolve, opId, checkedParamBounds, visited)) return false;
  }
  return true;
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
function fuseSplitChains(fn: IRFunction): void {
  const sliceMap = computeSliceInfos(fn);
  const observed = collectObservedSliceIds(fn, sliceMap);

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
      // Never rewrite a standalone single slice from the root [0, end] base
      if (items.length === 1 && enc.start === 0 && enc.end === null) {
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
          const expectedReq = info.end ?? info.start;
          if (info.minReq !== expectedReq) continue;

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

        for (const [base, spanMap] of byBase) {
          let avail = dom.get(base);
          if (!avail) {
            avail = new Map<string, SpanSlot>();
            avail.set(spanKey(0, null), { id: base, start: 0, end: null });
            dom.set(base, avail);
          }

          const targets = [...spanMap.values()];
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
                  const { part0Id, part1Id } = splitAt(base, k, baseLoc, localRemap);
                  recordSpan(avail, 0, k, part0Id);
                  recordSpan(avail, k, null, part1Id);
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

function computeSliceInfos(fn: IRFunction): Map<ValueId, SliceInfo> {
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

function collectObservedSliceIds(fn: IRFunction, sliceMap: Map<ValueId, SliceInfo>): Set<ValueId> {
  const observed = new Set<ValueId>();

  for (const node of fn.values.values()) {
    if (node.kind === 'SplitPart') continue;
    if (node.kind === 'Split') {
      const idxC = getConst(fn, node.index);
      const isConstChain = idxC?.kind === 'int' && idxC.value > 0n && idxC.value <= BigInt(MAX_STACK_ITEM_SIZE);
      const parent = sliceMap.get(node.input);
      if (isConstChain && parent && (parent.end === null || parent.start + Number(idxC.value) <= parent.end)) {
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
  // 0. Strip KeepAlive statements whose value folded to a deeply total expression AND
  //    drop trivially-true Require(Const(true)) (e.g. folded uintN passthrough hi == 0x00 checks)
  //    BEFORE phi liveness so dead phis referenced only by folded-total statements are pruned.
  const stripTotalKeepAlives = (block: IRBlock): void => {
    block.statements = block.statements.filter((stmt) => {
      if (stmt.kind === 'KeepAlive') {
        return !isDeeplyTotal(fn.values, stmt.value);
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
            if (!isDeeplyTotal(fn.values, phi.thenVal)) {
              insertKeepAlive(fn, stmt.thenBlock, phi.thenVal, stmt.location);
            }
            if (stmt.elseBlock && !isDeeplyTotal(fn.values, phi.elseVal)) {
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
            if (!isDeeplyTotal(fn.values, phi.nextVal)) {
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
  const collectExprInto = (id: ValueId, target: Set<ValueId>): void => {
    if (target.has(id)) return;
    target.add(id);
    const node = fn.values.get(id);
    if (!node) return;
    for (const opId of getNodeOperands(node)) {
      collectExprInto(opId, target);
    }
  };

  const collectStmtUncondUsed = (stmt: IRStatement, target: Set<ValueId>): void => {
    if (stmt.kind === 'Require') collectExprInto(stmt.condition, target);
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
    } else if (stmt.kind === 'Loop') {
      for (const h of stmt.hoisted) collectExprInto(h, target);
      for (const phi of stmt.phis) collectExprInto(phi.initVal, target);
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

  const isCoveredByUsed = (valId: ValueId, used: Set<ValueId>): boolean => {
    if (used.has(valId)) return true;
    const node = fn.values.get(valId);
    if (node?.kind === 'CallPart' && used.has(node.call)) return true;
    if (node?.kind === 'SplitPart' && used.has(node.split)) return true;
    return false;
  };

  const stripRedundantKeepAlives = (block: IRBlock, dominatingUsed: Set<ValueId>, blockExitRoots: ValueId[] = []): void => {
    const stmts = block.statements;
    const stmtPreUncond: Set<ValueId>[] = stmts.map((stmt) => {
      const s = new Set<ValueId>();
      collectStmtUncondUsed(stmt, s);
      return s;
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
    for (const root of blockExitRoots) collectExprInto(root, exitRootSet);

    const isRedundantForward = (valId: ValueId, startIdx: number): boolean => {
      for (let m = startIdx; m < stmts.length; m += 1) {
        if (isCoveredByUsed(valId, stmtPreUncond[m])) return true;
        const inner = stmtInnerRefs[m];
        if (inner && isCoveredByUsed(valId, inner)) return false;
      }
      return isCoveredByUsed(valId, exitRootSet);
    };

    const evaluatedBefore = new Set<ValueId>(dominatingUsed);
    const filtered: IRStatement[] = [];
    const childDoms: { stmt: IRStatement; dom: Set<ValueId> }[] = [];

    for (let i = 0; i < stmts.length; i += 1) {
      const stmt = stmts[i];
      if (stmt.kind === 'KeepAlive') {
        if (isCoveredByUsed(stmt.value, evaluatedBefore) || isRedundantForward(stmt.value, i + 1)) {
          continue;
        }
        collectExprInto(stmt.value, evaluatedBefore);
        filtered.push(stmt);
        continue;
      }

      for (const id of stmtPreUncond[i]) evaluatedBefore.add(id);
      if (stmt.kind === 'Branch' || stmt.kind === 'Loop') {
        childDoms.push({ stmt, dom: new Set<ValueId>(evaluatedBefore) });
      }
      filtered.push(stmt);
    }
    block.statements = filtered;

    for (const { stmt, dom } of childDoms) {
      if (stmt.kind === 'Branch') {
        stripRedundantKeepAlives(
          stmt.thenBlock,
          dom,
          stmt.phis.map((p) => p.thenVal),
        );
        if (stmt.elseBlock) {
          stripRedundantKeepAlives(
            stmt.elseBlock,
            dom,
            stmt.phis.map((p) => p.elseVal),
          );
        }
      } else if (stmt.kind === 'Loop') {
        stripRedundantKeepAlives(
          stmt.body,
          dom,
          stmt.phis.map((p) => p.nextVal),
        );
      }
    }
  };

  stripRedundantKeepAlives(fn.body, new Set());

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
    const safeToHoist = isDeeplyTotal(fn.values, id) || uncondInLoop.has(id);
    if (!safeToHoist) continue;

    const cost = estimateReemitCost(id, fn.values);
    if (node.kind === 'Const') {
      // Never hoist a constant used only once inside a loop (adds OP_PICK bytes + depth tax)
      if (cost >= 4 && uses >= 2 && !isDeepLoop) {
        candidates.add(id);
      }
      continue;
    }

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

  // Keep only maximal hoisted candidates (don't also hoist a sub-operand solely used by another hoisted candidate)
  const hoistedChildRefs = new Map<ValueId, number>();
  for (const id of candidates) {
    const node = fn.values.get(id)!;
    for (const opId of getNodeOperands(node)) {
      hoistedChildRefs.set(opId, (hoistedChildRefs.get(opId) ?? 0) + 1);
    }
  }

  const finalHoisted: ValueId[] = [];
  for (const id of [...candidates].sort((a, b) => a - b)) {
    const totalInLoop = loopUseCounts.get(id) ?? 0;
    const coveredByHoistedParent = hoistedChildRefs.get(id) ?? 0;
    if (coveredByHoistedParent > 0 && coveredByHoistedParent >= totalInLoop) {
      continue;
    }
    finalHoisted.push(id);
  }

  loop.hoisted = finalHoisted;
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
    (node.kind === 'Introspect' && node.index !== undefined)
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
          scanExprInStmt(h, localCounts, inLoop);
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
      if (expensive || inLoop || (span && (span.sameStmtMax >= 2 || span.last - span.first <= 1))) {
        fn.materializedHints.add(id);
      }
    } else if (cost === 1 && expensive && inLoop) {
      // Avoid rematerializing expensive single-op expressions (e.g. OP_MUL/OP_DIV/OP_MOD/sha256)
      // multiple times inside a loop iteration.
      fn.materializedHints.add(id);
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
