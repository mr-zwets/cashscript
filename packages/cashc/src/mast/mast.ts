import { binToHex, hexToBin, sha256 } from '@bitauth/libauth';
import {
  AbiFunction,
  AbiInput,
  Artifact,
  ArtifactPureFunction,
  ArtifactStruct,
  asmToScript,
  bytecodeToScript,
  calculateBytesize,
  encodeInt,
  Op,
  Script,
  scriptToAsm,
  scriptToBytecode,
} from '@cashscript/utils';
import { compileString, type CompileStringOptions } from '../compiler.js';
import { compileStringWithIR } from '../ir/compileCashIR.js';
import { collectAllDefinedIdHexes } from '../opt/outliner.js';
import { superoptimizeScript } from '../opt/superopt.js';
import type { CachedProofEntry, SuperoptOptions } from '../opt/types.js';
import { parseCode } from '../parser.js';

export interface MastLeaf {
  armIndex: number;
  name: string;
  inputs: readonly AbiInput[];
  /** Compiled leaf script in ASM format. */
  asm: string;
  /** Compiled leaf script bytecode as hex. */
  bytecodeHex: string;
  /** Leaf script byte size. */
  bytesize: number;
  /** SHA-256(leafBytecode) as 32-byte hex. */
  leafHashHex: string;
  /** Sibling hashes from bottom (level 0) to top (level treeDepth - 1). */
  merkleProofHex: string[];
  /** Direction bit at each level: 0 = current hash is left child (`h || sib`), 1 = right child (`sib || h`). */
  proofDirections: (0 | 1)[];
}

export interface MastArtifact {
  contractName: string;
  constructorInputs: readonly AbiInput[];
  abi: readonly AbiFunction[];
  structs?: readonly ArtifactStruct[];
  pureFunctions?: readonly ArtifactPureFunction[];
  /** Compact witness-supplied MAST dispatcher script in ASM format (without constructor arg pushes). */
  dispatcherAsm: string;
  /** Compact witness-supplied MAST dispatcher bytecode as hex. */
  dispatcherBytecodeHex: string;
  /** Byte size of the MAST dispatcher (excluding constructor args). */
  dispatcherBytesize: number;
  /** 32-byte canonical binary SHA-256 Merkle root over all arm leaf scripts. */
  merkleRootHex: string;
  /** Binary Merkle tree depth (`ceil(log2(arms))`). */
  treeDepth: number;
  /** Function ID used by OP_DEFINE / OP_INVOKE for the verified leaf script (avoids colliding with leaf globals). */
  mastFunctionId: number;
  /** Per-function compiled leaves and their Merkle inclusion proofs. */
  leaves: MastLeaf[];
  /** Original non-MAST compiled template byte size for comparison. */
  traditionalBytesize: number;
}

export interface CompileMastOptions extends CompileStringOptions {
  /** Override the source code if not embedded in `artifact.source`. */
  source?: string;
  /** Compile each MAST arm leaf with the CashIR v2 backend. */
  useIr?: boolean;
  /**
   * Allow OP_CHECKSIG / OP_CHECKSIGVERIFY / OP_CHECKMULTISIG / OP_CHECKMULTISIGVERIFY / OP_CODESEPARATOR
   * inside MAST leaves. Disabled by default because under the BCH-2026 Functions CHIP, `scriptCode` inside
   * `OP_INVOKE` is the invoked leaf bytecode rather than the P2SH32 redeemScript. Enable only when signers
   * intentionally sign against the leaf bytecode.
   */
  allowLeafSighash?: boolean;
}

export interface CompileMastAsyncOptions extends CompileMastOptions {
  /**
   * Optional `cashc-opt` superoptimizer options applied to each compiled MAST leaf
   * BEFORE computing leaf hashes, Merkle root, inclusion proofs, and `mastFunctionId`.
   */
  superopt?: SuperoptOptions;
}

interface RawMastLeaf {
  armIndex: number;
  fn: AbiFunction;
  script: Script;
  bytecode: Uint8Array;
}

const MAST_LEAF_SIGHASH_OPS = new Set<number>([
  Op.OP_CHECKSIG,
  Op.OP_CHECKSIGVERIFY,
  Op.OP_CHECKMULTISIG,
  Op.OP_CHECKMULTISIGVERIFY,
  Op.OP_CODESEPARATOR,
]);

function scriptContainsAnyOp(script: Script, ops: Set<number>): boolean {
  for (let i = 0; i < script.length; i += 1) {
    const item = script[i];
    if (typeof item === 'number' && ops.has(item)) {
      return true;
    }
    if (item === Op.OP_DEFINE && i >= 2) {
      const bodyPush = script[i - 2];
      if (bodyPush instanceof Uint8Array && scriptContainsAnyOp(bytecodeToScript(bodyPush), ops)) {
        return true;
      }
    }
  }
  return false;
}

function compileRawMastLeaves(artifact: Artifact, options: CompileMastOptions): RawMastLeaf[] {
  if (artifact.abi.length === 0) {
    throw new Error(`Cannot compile MAST for contract '${artifact.contractName}' with 0 functions`);
  }

  const source = options.source ?? artifact.source;
  if (!source || source.trim().length === 0) {
    throw new Error(`MAST compilation requires contract source in artifact.source or options.source`);
  }

  const resolvedFiles = options.files ?? artifact.debug?.sources;
  const compileOpts: CompileStringOptions = {
    enforceFunctionParameterTypes:
      options.enforceFunctionParameterTypes ?? artifact.compiler?.options?.enforceFunctionParameterTypes ?? true,
    enforceLocktimeGuard: options.enforceLocktimeGuard ?? artifact.compiler?.options?.enforceLocktimeGuard ?? true,
    ...(resolvedFiles ? { files: { ...resolvedFiles } } : {}),
    // Silence unused-parameter warnings for constructor parameters that only other arms reference
    warningListener: () => {},
  };

  // Extract single-arm source files by keeping only arm `i` in the contract definition
  const armSources = splitContractArms(source, artifact.abi.length);
  const rawLeaves: RawMastLeaf[] = [];

  for (let armIndex = 0; armIndex < artifact.abi.length; armIndex += 1) {
    const fn = artifact.abi[armIndex];
    const armArtifact = options.useIr
      ? compileStringWithIR(armSources[armIndex], compileOpts).artifact
      : compileString(armSources[armIndex], compileOpts);
    const script = asmToScript(armArtifact.bytecode);
    const usesActiveBytecode =
      scriptContainsAnyOp(script, new Set<number>([Op.OP_ACTIVEBYTECODE])) ||
      (armArtifact.debug?.functions?.some((f) => bytecodeToScript(hexToBin(f.bytecode)).includes(Op.OP_ACTIVEBYTECODE)) ??
        false);
    if (usesActiveBytecode) {
      throw new Error(
        `MAST leaf '${fn.name}' uses 'this.activeBytecode' (OP_ACTIVEBYTECODE), which is not supported in MAST mode: ` +
          `inside OP_INVOKE, OP_ACTIVEBYTECODE returns the leaf script rather than the P2SH32 redeemScript. ` +
          `Use tx.inputs[this.activeInputIndex].lockingBytecode instead.`,
      );
    }
    if (!options.allowLeafSighash) {
      const usesLeafSighash =
        scriptContainsAnyOp(script, MAST_LEAF_SIGHASH_OPS) ||
        (armArtifact.debug?.functions?.some((f) =>
          scriptContainsAnyOp(bytecodeToScript(hexToBin(f.bytecode)), MAST_LEAF_SIGHASH_OPS),
        ) ??
          false);
      if (usesLeafSighash) {
        throw new Error(
          `MAST leaf '${fn.name}' uses signature-verification or OP_CODESEPARATOR opcodes ` +
            `(OP_CHECKSIG/OP_CHECKSIGVERIFY/OP_CHECKMULTISIG/OP_CHECKMULTISIGVERIFY/OP_CODESEPARATOR), ` +
            `which are rejected in MAST mode by default: under the BCH-2026 Functions CHIP, scriptCode inside ` +
            `OP_INVOKE is the invoked leaf bytecode rather than the P2SH32 redeemScript. ` +
            `Pass { allowLeafSighash: true } if signers intentionally sign against the leaf bytecode.`,
        );
      }
    }
    rawLeaves.push({
      armIndex,
      fn,
      script,
      bytecode: scriptToBytecode(script),
    });
  }

  return rawLeaves;
}

function pickFreshMastFunctionId(rawLeaves: RawMastLeaf[]): number {
  const usedIds = new Set<string>();
  for (const leaf of rawLeaves) {
    for (const idHex of collectAllDefinedIdHexes(leaf.script)) {
      usedIds.add(idHex);
    }
  }
  for (let id = 0; id <= 1024; id += 1) {
    const idHex = binToHex(encodeInt(BigInt(id)));
    if (!usedIds.has(idHex)) {
      return id;
    }
  }
  throw new Error('Exhausted fresh MAST function identifiers');
}

function finalizeMastArtifact(artifact: Artifact, rawLeaves: RawMastLeaf[]): MastArtifact {
  const traditionalBytesize = calculateBytesize(asmToScript(artifact.bytecode));

  // Pick a function ID for the MAST leaf that never collides with any OP_DEFINE ID inside any leaf
  // (including functions introduced by `--superopt-outline`)
  const mastFunctionId = pickFreshMastFunctionId(rawLeaves);

  // Build canonical binary SHA-256 Merkle tree over leaf bytecodes
  const leafHashes = rawLeaves.map((leaf) => sha256.hash(leaf.bytecode));
  const { root, depth, proofs, directions } = buildMerkleTree(leafHashes);

  const leaves: MastLeaf[] = rawLeaves.map((leaf, idx) => ({
    armIndex: leaf.armIndex,
    name: leaf.fn.name,
    inputs: leaf.fn.inputs,
    asm: scriptToAsm(leaf.script),
    bytecodeHex: binToHex(leaf.bytecode),
    bytesize: leaf.bytecode.length,
    leafHashHex: binToHex(leafHashes[idx]),
    merkleProofHex: proofs[idx].map(binToHex),
    proofDirections: directions[idx],
  }));

  const dispatcherScript = buildMastDispatcherScript(artifact.constructorInputs.length, root, depth, mastFunctionId);
  const dispatcherBytecode = scriptToBytecode(dispatcherScript);

  return {
    contractName: artifact.contractName,
    constructorInputs: artifact.constructorInputs,
    abi: artifact.abi,
    ...(artifact.structs ? { structs: artifact.structs } : {}),
    ...(artifact.pureFunctions ? { pureFunctions: artifact.pureFunctions } : {}),
    dispatcherAsm: scriptToAsm(dispatcherScript),
    dispatcherBytecodeHex: binToHex(dispatcherBytecode),
    dispatcherBytesize: dispatcherBytecode.length,
    merkleRootHex: binToHex(root),
    treeDepth: depth,
    mastFunctionId,
    leaves,
    traditionalBytesize,
  };
}

/**
 * Compile a multi-arm CashScript `Artifact` into a May 2026 CashVM MAST artifact (`#348` / `#479`):
 *   - Compiles each contract function into an independent leaf script (preserving constructor param handling & DCE).
 *   - Computes a canonical binary SHA-256 Merkle tree over the leaf scripts.
 *   - Emits a compact witness-supplied MAST dispatcher locking script that verifies the Merkle inclusion proof
 *     against the embedded 32-byte `merkleRoot`, restores constructor arguments, and executes the verified leaf via
 *     `OP_DEFINE` + `OP_INVOKE`.
 */
export function compileMast(artifact: Artifact, options: CompileMastOptions = {}): MastArtifact {
  const rawLeaves = compileRawMastLeaves(artifact, options);
  return finalizeMastArtifact(artifact, rawLeaves);
}

/**
 * Async MAST compilation entry point that optionally runs `cashc-opt` (`options.superopt`) on each
 * compiled leaf BEFORE computing leaf hashes, Merkle root, inclusion proofs, and `mastFunctionId`.
 */
export async function compileMastAsync(artifact: Artifact, options: CompileMastAsyncOptions = {}): Promise<MastArtifact> {
  const rawLeaves = compileRawMastLeaves(artifact, options);
  if (options.superopt) {
    const sharedCache = options.superopt.rewriteCache ?? new Map<string, CachedProofEntry>();
    const leafSuperoptOpts: SuperoptOptions = { ...options.superopt, rewriteCache: sharedCache };
    for (const leaf of rawLeaves) {
      const optRes = await superoptimizeScript(leaf.script, leafSuperoptOpts);
      leaf.script = optRes.script;
      leaf.bytecode = optRes.bytecode;
    }
  }
  return finalizeMastArtifact(artifact, rawLeaves);
}

/**
 * Convenience entry point: compile CashScript source directly to a `MastArtifact`.
 */
export function compileMastString(code: string, options: CompileMastOptions = {}): MastArtifact {
  const artifact = options.useIr ? compileStringWithIR(code, options).artifact : compileString(code, options);
  return compileMast(artifact, { ...options, source: code });
}

/**
 * Convenience async entry point: compile CashScript source directly to a `MastArtifact`,
 * optionally superoptimizing each leaf via `options.superopt`.
 */
export async function compileMastStringAsync(code: string, options: CompileMastAsyncOptions = {}): Promise<MastArtifact> {
  const artifact = options.useIr ? compileStringWithIR(code, options).artifact : compileString(code, options);
  return compileMastAsync(artifact, { ...options, source: code });
}

/**
 * Build the MAST redeemScript (constructor args pushed in reverse declaration order, followed by the MAST dispatcher).
 */
export function buildMastRedeemScript(mast: MastArtifact, encodedConstructorArgs: Uint8Array[] = []): Uint8Array {
  if (encodedConstructorArgs.length !== mast.constructorInputs.length) {
    throw new Error(
      `Expected ${mast.constructorInputs.length} constructor argument(s) for ${mast.contractName}, got ${encodedConstructorArgs.length}`,
    );
  }
  const ctorScript: Script = [...encodedConstructorArgs].reverse();
  const dispatcherScript = asmToScript(mast.dispatcherAsm);
  return scriptToBytecode([...ctorScript, ...dispatcherScript]);
}

/**
 * Build the 35-byte standard P2SH32 locking bytecode (`OP_HASH256 <32-byte hash> OP_EQUAL`) for a MAST contract.
 */
export function buildMastLockingBytecodeP2SH32(mast: MastArtifact, encodedConstructorArgs: Uint8Array[] = []): Uint8Array {
  const redeemScript = buildMastRedeemScript(mast, encodedConstructorArgs);
  const scriptHash = sha256.hash(sha256.hash(redeemScript));
  return scriptToBytecode([Op.OP_HASH256, scriptHash, Op.OP_EQUAL]);
}

/**
 * Build the raw unlocking stack push items for spending arm `armIndex`:
 *   `[...args.reverse(), sib_{d-1}, dir_{d-1}, ..., sib_0, dir_0, leafScript]`
 *
 * Arguments are supplied in ABI declaration order (`[arg_0, ..., arg_{m-1}]`), matching CashScript's calling convention.
 */
export function buildMastUnlock(
  mast: MastArtifact,
  armIndex: number,
  encodedArgs: Uint8Array[] = [],
  overrides?: { leafBytecode?: Uint8Array; proofHex?: string[]; directions?: (0 | 1)[] },
): Uint8Array[] {
  const leaf = mast.leaves[armIndex];
  if (!leaf) {
    throw new RangeError(`MAST arm index ${armIndex} out of range (0..${mast.leaves.length - 1})`);
  }
  if (encodedArgs.length !== leaf.inputs.length) {
    throw new Error(`Arm '${leaf.name}' expects ${leaf.inputs.length} argument(s), got ${encodedArgs.length}`);
  }
  const proofHex = overrides?.proofHex ?? leaf.merkleProofHex;
  const directions = overrides?.directions ?? leaf.proofDirections;
  const leafBytes = overrides?.leafBytecode ?? hexToBin(leaf.bytecodeHex);

  const items: Uint8Array[] = [...encodedArgs].reverse();
  // Push proof levels from top (d - 1) down to bottom (0) so level 0 is closest to `leafScript` on the stack
  for (let level = proofHex.length - 1; level >= 0; level -= 1) {
    items.push(hexToBin(proofHex[level]));
    items.push(encodeInt(BigInt(directions[level])));
  }
  items.push(leafBytes);
  return items;
}

/**
 * Build the full P2SH32 unlocking script bytecode `[...buildMastUnlock(...), redeemScript]`.
 */
export function buildMastUnlockingBytecodeP2SH32(
  mast: MastArtifact,
  armIndex: number,
  encodedArgs: Uint8Array[] = [],
  encodedConstructorArgs: Uint8Array[] = [],
  overrides?: { leafBytecode?: Uint8Array; proofHex?: string[]; directions?: (0 | 1)[] },
): Uint8Array {
  const unlockItems = buildMastUnlock(mast, armIndex, encodedArgs, overrides);
  const redeemScript = buildMastRedeemScript(mast, encodedConstructorArgs);
  return scriptToBytecode([...unlockItems, redeemScript]);
}

/**
 * Build the compact May 2026 CashVM MAST dispatcher script:
 *   1. Move `k` constructor args onto altstack (`OP_TOALTSTACK` × `k`).
 *   2. Save `leafScript` onto altstack and hash it (`OP_DUP OP_TOALTSTACK OP_SHA256`).
 *   3. Walk the binary SHA-256 Merkle proof of depth `d`:
 *      - Unrolled (`6 * d` bytes) for `d <= 3`, or constant-size `OP_BEGIN ... OP_UNTIL` loop for `d >= 4`.
 *      - Each step consumes `[..., sibling, dir, hash]` and produces `[..., sha256(dir ? sibling||hash : hash||sibling)]`.
 *   4. Verify `<merkleRoot> OP_EQUALVERIFY`.
 *   5. Pop `leafScript`, bind to `mastFunctionId` via `OP_DEFINE`, restore `k` constructor args via `OP_FROMALTSTACK`,
 *      and execute `<mastFunctionId> OP_INVOKE`.
 */
function buildMastDispatcherScript(
  constructorArgCount: number,
  merkleRoot: Uint8Array,
  treeDepth: number,
  mastFunctionId: number,
): Script {
  const ops: Script = [];

  // 1. Stash constructor arguments on altstack in order [ctor_0, ..., ctor_{k-1}]
  for (let i = 0; i < constructorArgCount; i += 1) {
    ops.push(Op.OP_TOALTSTACK);
  }

  // 2. Duplicate leafScript to altstack and compute leaf hash = SHA256(leafScript)
  ops.push(Op.OP_DUP, Op.OP_TOALTSTACK, Op.OP_SHA256);

  // 3. Merkle proof verification (unrolled for depth <= 3; OP_BEGIN..OP_UNTIL loop for depth >= 4)
  if (treeDepth <= 3) {
    for (let level = 0; level < treeDepth; level += 1) {
      ops.push(Op.OP_SWAP, Op.OP_NOTIF, Op.OP_SWAP, Op.OP_ENDIF, Op.OP_CAT, Op.OP_SHA256);
    }
  } else {
    // Stack: [..., sib_{d-1}, dir_{d-1}, ..., sib_0, dir_0, h]
    // Store remaining step counter `d` on altstack top (above leafScript & ctors)
    ops.push(encodeInt(BigInt(treeDepth)), Op.OP_TOALTSTACK);
    ops.push(
      Op.OP_BEGIN,
      Op.OP_SWAP,
      Op.OP_NOTIF,
      Op.OP_SWAP,
      Op.OP_ENDIF,
      Op.OP_CAT,
      Op.OP_SHA256,
      Op.OP_FROMALTSTACK,
      Op.OP_1SUB,
      Op.OP_DUP,
      Op.OP_TOALTSTACK,
      Op.OP_0,
      Op.OP_NUMEQUAL,
      Op.OP_UNTIL,
      Op.OP_FROMALTSTACK,
      Op.OP_DROP,
    );
  }

  // 4. Verify computed Merkle root matches the committed 32-byte root
  ops.push(merkleRoot, Op.OP_EQUALVERIFY);

  // 5. Define verified leafScript as function `mastFunctionId`, restore constructor args, and invoke
  const fnIdPush = encodeInt(BigInt(mastFunctionId));
  ops.push(Op.OP_FROMALTSTACK, fnIdPush, Op.OP_DEFINE);
  for (let i = 0; i < constructorArgCount; i += 1) {
    ops.push(Op.OP_FROMALTSTACK);
  }
  ops.push(fnIdPush, Op.OP_INVOKE);

  return ops;
}

/**
 * Canonical binary SHA-256 Merkle tree (Bitcoin-style odd-node duplication padding).
 */
export function buildMerkleTree(leafHashes: Uint8Array[]): {
  root: Uint8Array;
  depth: number;
  proofs: Uint8Array[][];
  directions: (0 | 1)[][];
} {
  if (leafHashes.length === 0) {
    throw new Error('Cannot build Merkle tree with 0 leaves');
  }
  if (leafHashes.length === 1) {
    return { root: leafHashes[0], depth: 0, proofs: [[]], directions: [[]] };
  }

  const levels: Uint8Array[][] = [leafHashes.slice()];
  while (levels[levels.length - 1].length > 1) {
    const prev = levels[levels.length - 1];
    const next: Uint8Array[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      const left = prev[i];
      const right = prev[Math.min(i + 1, prev.length - 1)];
      next.push(hashPair(left, right));
    }
    levels.push(next);
  }

  const depth = levels.length - 1;
  const root = levels[depth][0];
  const proofs: Uint8Array[][] = [];
  const directions: (0 | 1)[][] = [];

  for (let leafIdx = 0; leafIdx < leafHashes.length; leafIdx += 1) {
    const proof: Uint8Array[] = [];
    const dirs: (0 | 1)[] = [];
    let idx = leafIdx;
    for (let lvl = 0; lvl < depth; lvl += 1) {
      const level = levels[lvl];
      const isRight = (idx & 1) === 1;
      const sibIdx = isRight ? idx - 1 : Math.min(idx + 1, level.length - 1);
      proof.push(level[sibIdx]);
      dirs.push(isRight ? 1 : 0);
      idx >>= 1;
    }
    proofs.push(proof);
    directions.push(dirs);
  }

  return { root, depth, proofs, directions };
}

function hashPair(left: Uint8Array, right: Uint8Array): Uint8Array {
  const combined = new Uint8Array(left.length + right.length);
  combined.set(left, 0);
  combined.set(right, left.length);
  return sha256.hash(combined);
}

/**
 * Produce `expectedArms` single-arm contract source strings by blanking out every contract function except arm `i`
 * using the parsed AST locations (exact, comment/string-safe, preserves global functions/constants/pragmas).
 */
function splitContractArms(source: string, expectedArms: number): string[] {
  const ast = parseCode(source);
  const fns = ast.contract?.functions ?? [];
  if (fns.length !== expectedArms) {
    throw new Error(`Expected ${expectedArms} contract function(s) in source, found ${fns.length}`);
  }

  const lineStarts = computeLineStarts(source);
  const spans = fns.map((fn) => ({
    start: offsetOf(lineStarts, fn.location.start.line, fn.location.start.column),
    end: offsetOf(lineStarts, fn.location.end.line, fn.location.end.column),
  }));

  return spans.map((_keep, keepIdx) => {
    let out = '';
    let cursor = 0;
    for (let i = 0; i < spans.length; i += 1) {
      if (i === keepIdx) continue;
      out += source.slice(cursor, spans[i].start);
      out += source.slice(spans[i].start, spans[i].end).replace(/[^\r\n]/g, ' ');
      cursor = spans[i].end;
    }
    out += source.slice(cursor);
    return out;
  });
}

function computeLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function offsetOf(lineStarts: number[], line: number, column: number): number {
  const base = lineStarts[Math.max(0, line - 1)] ?? 0;
  return base + column;
}
