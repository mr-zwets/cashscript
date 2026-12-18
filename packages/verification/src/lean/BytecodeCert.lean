/-
  BytecodeCert.lean
  100% Pure Lean 4.20.0 (0 sorryAx, 0 custom axioms, 0 Z3 trust) Direct Compiled-Bytecode
  Certification for the 4-Contract Vault Protocol:
    - `Vault.cash`     (18 ops)
    - `Proof.cash`     (40 ops, with unbounded `OP_BEGIN..OP_UNTIL` loop)
    - `Minter.cash`    (64 ops, with unbounded `OP_BEGIN..OP_UNTIL` tail-clear loop)
    - `MintGuard.cash` (94 ops, with outer `OP_IF..OP_ELSE` dispatch + inner unbounded loop)

  Proves directly from the exact flat `cashc`-compiled opcodes via `CashVmKernel`:
    1. `vault_bytecode_sound_unbounded`     (∀ attacker unlocking stack `unlock : List ByteVec`)
    2. `proof_bytecode_sound_unbounded`     (∀ attacker unlocking stack `unlock : List ByteVec`)
    3. `minter_bytecode_sound_unbounded`    (∀ attacker unlocking stack `unlock : List ByteVec`)
    4. `mintGuard_bytecode_sound_unbounded` (∀ attacker unlocking stack `unlock : List ByteVec`)
    5. `authority_confinement_from_bytecode_unbounded`   (end-to-end bytecode → CashTokensModel!)
    6. `single_use_proof_from_bytecode_unbounded`        (end-to-end bytecode → CashTokensModel!)
    7. `all_outputs_honest_from_bytecode_unbounded`      (full inductive closure `AllInputsHonest` → `AllOutputsHonest`!)
    8. Concrete executable differential checks (accepts valid spends, rejects broken spends)
       + explicit non-vacuity witness theorem.
-/

import CashTokensModel
import CashTokensLedger
import Proofs
import CashVmKernel
import VmTactics

namespace CashTokens.BytecodeCert

open CashTokens
open CashTokens.Ledger
open CashTokens.VM
open CashTokens.VM.Tactics

/-! ### Exact `cashc`-Compiled Flat Bytecode Sequences -/

/-- Exact 18-opcode bytecode compiled by `cashc` from `Vault.cash`. -/
def vaultCompiledOps : List Op :=
  [ .OP_INPUTINDEX, .OP_DUP, .OP_UTXOTOKENCATEGORY, .OP_2, .OP_PICK, .OP_1, .OP_CAT,
    .OP_EQUALVERIFY, .OP_DUP, .OP_OUTPUTBYTECODE, .OP_OVER, .OP_UTXOBYTECODE,
    .OP_EQUALVERIFY, .OP_OUTPUTTOKENCATEGORY, .OP_SWAP, .OP_1, .OP_CAT, .OP_EQUAL ]

/-- Exact 40-opcode bytecode compiled by `cashc` from `Proof.cash`. -/
def proofCompiledOps : List Op :=
  [ .OP_INPUTINDEX, .OP_UTXOTOKENCATEGORY, .OP_PUSHBYTES [0x20], .OP_SPLIT, .OP_DROP,
    .OP_OVER, .OP_EQUALVERIFY, .OP_0, .OP_TXOUTPUTCOUNT, .OP_0, .OP_GREATERTHAN,
    .OP_IF,
      .OP_BEGIN,
        .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_SIZE, .OP_PUSHBYTES [0x20],
        .OP_GREATERTHANOREQUAL,
        .OP_IF,
          .OP_DUP, .OP_PUSHBYTES [0x20], .OP_SPLIT, .OP_DROP, .OP_3, .OP_PICK,
          .OP_EQUAL, .OP_NOT, .OP_VERIFY,
        .OP_ENDIF,
        .OP_SWAP, .OP_1ADD, .OP_NIP, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL,
      .OP_UNTIL,
    .OP_ENDIF,
    .OP_TXOUTPUTCOUNT, .OP_NUMEQUAL, .OP_NIP ]

/-- Exact 64-opcode bytecode compiled by `cashc` from `Minter.cash`. -/
def minterCompiledOps : List Op :=
  [ .OP_0, .OP_UTXOBYTECODE, .OP_2, .OP_PICK, .OP_EQUALVERIFY,
    .OP_0, .OP_UTXOTOKENCATEGORY, .OP_OVER, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
    .OP_TXOUTPUTCOUNT, .OP_3, .OP_GREATERTHANOREQUAL, .OP_VERIFY,
    .OP_0, .OP_OUTPUTBYTECODE, .OP_ROT, .OP_EQUALVERIFY,
    .OP_0, .OP_OUTPUTTOKENCATEGORY, .OP_OVER, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
    .OP_1, .OP_OUTPUTBYTECODE, .OP_INPUTINDEX, .OP_UTXOBYTECODE, .OP_EQUALVERIFY,
    .OP_1, .OP_OUTPUTTOKENCATEGORY, .OP_OVER, .OP_2, .OP_CAT, .OP_EQUALVERIFY,
    .OP_2, .OP_OUTPUTBYTECODE, .OP_ROT, .OP_EQUALVERIFY,
    .OP_2, .OP_OUTPUTTOKENCATEGORY, .OP_SWAP, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
    .OP_3, .OP_TXOUTPUTCOUNT, .OP_3, .OP_GREATERTHAN,
    .OP_IF,
      .OP_BEGIN,
        .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
        .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL,
      .OP_UNTIL,
    .OP_ENDIF,
    .OP_TXOUTPUTCOUNT, .OP_NUMEQUAL ]

/-- Exact 94-opcode bytecode compiled by `cashc` from `MintGuard.cash`. -/
def mintGuardCompiledOps : List Op :=
  [ .OP_3, .OP_PICK, .OP_0, .OP_NUMEQUAL,
    .OP_IF,
      .OP_INPUTINDEX, .OP_0, .OP_NUMEQUALVERIFY,
      .OP_0, .OP_UTXOTOKENCATEGORY, .OP_OVER, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
      .OP_TXOUTPUTCOUNT, .OP_3, .OP_GREATERTHANOREQUAL, .OP_VERIFY,
      .OP_0, .OP_OUTPUTBYTECODE, .OP_0, .OP_UTXOBYTECODE, .OP_EQUALVERIFY,
      .OP_0, .OP_OUTPUTTOKENCATEGORY, .OP_OVER, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
      .OP_1, .OP_OUTPUTBYTECODE, .OP_ROT, .OP_EQUALVERIFY,
      .OP_1, .OP_OUTPUTTOKENCATEGORY, .OP_OVER, .OP_2, .OP_CAT, .OP_EQUALVERIFY,
      .OP_2, .OP_OUTPUTBYTECODE, .OP_ROT, .OP_EQUALVERIFY,
      .OP_2, .OP_OUTPUTTOKENCATEGORY, .OP_SWAP, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
      .OP_3, .OP_TXOUTPUTCOUNT, .OP_3, .OP_GREATERTHAN,
      .OP_IF,
        .OP_BEGIN,
          .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
          .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL,
        .OP_UNTIL,
      .OP_ENDIF,
      .OP_TXOUTPUTCOUNT, .OP_NUMEQUAL, .OP_NIP,
    .OP_ELSE,
      .OP_3, .OP_ROLL, .OP_1, .OP_NUMEQUALVERIFY,
      .OP_INPUTINDEX, .OP_DUP, .OP_UTXOTOKENCATEGORY, .OP_2, .OP_PICK, .OP_1, .OP_CAT,
      .OP_EQUALVERIFY, .OP_DUP, .OP_OUTPUTBYTECODE, .OP_OVER, .OP_UTXOBYTECODE,
      .OP_EQUALVERIFY, .OP_OUTPUTTOKENCATEGORY, .OP_SWAP, .OP_1, .OP_CAT, .OP_EQUAL,
      .OP_NIP, .OP_NIP,
    .OP_ENDIF ]

/-! ### Reusable VM Stepping Helpers -/

private theorem exec_step_simple {fuel : Nat} {ctx : EvalCtx} {op : Op} {rest : List Op}
    {st st' stFinal : VmState}
    (hAtomic : isAtomicOp op)
    (hStep : stepAtomic ctx op st = some st')
    (h : execFuel fuel ctx (op :: rest) st = some stFinal) :
    ∃ fuel', execFuel fuel' ctx rest st' = some stFinal :=
  execOps_cons hAtomic hStep h

private theorem exec_equalverify {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_EQUALVERIFY :: rest)
      { stack := b :: a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    a = b ∧ ∃ fuel', execFuel fuel' ctx rest
      { stack := s, altstack := alt, fnTable := fns, opCost := cost + baseInstructionCost + 1, controlDepth := depth } =
      some stFinal :=
  step_equalverify h

private theorem exec_verify {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_VERIFY :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    castToBool a = true ∧ ∃ fuel', execFuel fuel' ctx rest
      { stack := s, altstack := alt, fnTable := fns, opCost := cost + baseInstructionCost, controlDepth := depth } =
      some stFinal :=
  step_verify h

private theorem exec_numequalverify {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_NUMEQUALVERIFY :: rest)
      { stack := b :: a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ x y : Int, decodeInt a = some x ∧ decodeInt b = some y ∧ x = y ∧
      ∃ fuel', execFuel fuel' ctx rest
        { stack := s, altstack := alt, fnTable := fns, opCost := cost + baseInstructionCost + 1, controlDepth := depth } =
        some stFinal :=
  step_numequalverify h

private theorem exec_utxo_tokencat_idx {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {idxBs : ByteVec} {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (hDec : decodeInt idxBs = some (k : Int))
    (h : execFuel fuel ctx (.OP_UTXOTOKENCATEGORY :: rest)
      { stack := idxBs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ u fuel', ctx.tx.inputs[k]? = some u ∧
      execFuel fuel' ctx rest
        { stack := encodeTokenCategory ctx.enc u :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeTokenCategory ctx.enc u).length, controlDepth := depth } =
        some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  have hnotneg : ¬ ((k : Int) < 0) := by omega
  simp only [hDec, hnotneg, ↓reduceIte, Int.toNat_natCast] at h1
  cases hu : ctx.tx.inputs[k]? with
  | none => simp [hu] at h1
  | some u =>
    simp only [hu, Option.some.injEq] at h1
    subst h1
    exact ⟨u, fuel', rfl, h2⟩

private theorem exec_utxo_bytecode_idx {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {idxBs : ByteVec} {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (hDec : decodeInt idxBs = some (k : Int))
    (h : execFuel fuel ctx (.OP_UTXOBYTECODE :: rest)
      { stack := idxBs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ u fuel', ctx.tx.inputs[k]? = some u ∧
      execFuel fuel' ctx rest
        { stack := ctx.enc.scriptBytes u.script :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (ctx.enc.scriptBytes u.script).length, controlDepth := depth } =
        some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  have hnotneg : ¬ ((k : Int) < 0) := by omega
  simp only [hDec, hnotneg, ↓reduceIte, Int.toNat_natCast] at h1
  cases hu : ctx.tx.inputs[k]? with
  | none => simp [hu] at h1
  | some u =>
    simp only [hu] at h1
    split at h1
    · cases h1
    · injection h1 with hst
      subst hst
      exact ⟨u, fuel', rfl, h2⟩

private theorem exec_output_tokencat_idx {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {idxBs : ByteVec} {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (hDec : decodeInt idxBs = some (k : Int))
    (h : execFuel fuel ctx (.OP_OUTPUTTOKENCATEGORY :: rest)
      { stack := idxBs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ o fuel', ctx.tx.outputs[k]? = some o ∧
      execFuel fuel' ctx rest
        { stack := encodeTokenCategory ctx.enc o :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeTokenCategory ctx.enc o).length, controlDepth := depth } =
        some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  have hnotneg : ¬ ((k : Int) < 0) := by omega
  simp only [hDec, hnotneg, ↓reduceIte, Int.toNat_natCast] at h1
  cases ho : ctx.tx.outputs[k]? with
  | none => simp [ho] at h1
  | some o =>
    simp only [ho, Option.some.injEq] at h1
    subst h1
    exact ⟨o, fuel', rfl, h2⟩

private theorem exec_output_bytecode_idx {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {idxBs : ByteVec} {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (hDec : decodeInt idxBs = some (k : Int))
    (h : execFuel fuel ctx (.OP_OUTPUTBYTECODE :: rest)
      { stack := idxBs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ o fuel', ctx.tx.outputs[k]? = some o ∧
      execFuel fuel' ctx rest
        { stack := ctx.enc.scriptBytes o.script :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (ctx.enc.scriptBytes o.script).length, controlDepth := depth } =
        some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  have hnotneg : ¬ ((k : Int) < 0) := by omega
  simp only [hDec, hnotneg, ↓reduceIte, Int.toNat_natCast] at h1
  cases ho : ctx.tx.outputs[k]? with
  | none => simp [ho] at h1
  | some o =>
    simp only [ho] at h1
    split at h1
    · cases h1
    · injection h1 with hst
      subst hst
      exact ⟨o, fuel', rfl, h2⟩

private theorem acceptsStack_cons_inv {top : ByteVec} {rest : List ByteVec}
    (h : acceptsStack (top :: rest) = true) : rest = [] ∧ castToBool top = true := by
  cases rest with
  | nil => exact ⟨rfl, h⟩
  | cons _ _ => simp [acceptsStack] at h

private theorem exec_cat {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_CAT :: rest)
      { stack := b :: a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    (a ++ b).length ≤ maxStackItemSize ∧
      ∃ fuel', execFuel fuel' ctx rest
        { stack := (a ++ b) :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (a ++ b).length, controlDepth := depth } = some stFinal :=
  step_cat h

private theorem exec_1add_encodeInt {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {n : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_1ADD :: rest)
      { stack := encodeInt n :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    ∃ fuel', execFuel fuel' ctx rest
      { stack := encodeInt (n + 1) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 2 * (encodeInt (n + 1)).length, controlDepth := depth } =
      some stFinal :=
  step_1add h

private theorem exec_gt_encodeInt {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_GREATERTHAN :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execFuel fuel' ctx rest
      { stack := boolToBytes (decide (a > b)) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (decide (a > b))).length, controlDepth := depth } =
      some stFinal :=
  step_greaterthan h

private theorem exec_ge_encodeInt {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_GREATERTHANOREQUAL :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execFuel fuel' ctx rest
      { stack := boolToBytes (decide (a ≥ b)) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (decide (a ≥ b))).length, controlDepth := depth } =
      some stFinal :=
  step_greaterthanorequal h

private theorem exec_utxo_tokencat_nat {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_UTXOTOKENCATEGORY :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ u fuel', ctx.tx.inputs[k]? = some u ∧
      execFuel fuel' ctx rest
        { stack := encodeTokenCategory ctx.enc u :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeTokenCategory ctx.enc u).length, controlDepth := depth } =
        some stFinal :=
  step_utxotokencategory h

private theorem exec_utxo_bytecode_nat {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_UTXOBYTECODE :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ u fuel', ctx.tx.inputs[k]? = some u ∧
      execFuel fuel' ctx rest
        { stack := ctx.enc.scriptBytes u.script :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (ctx.enc.scriptBytes u.script).length, controlDepth := depth } =
        some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt (k : Int)) with
  | none => simp [hd] at h1
  | some n =>
    have hn : n = (k : Int) := decodeInt_encodeInt_eq hd
    subst hn
    have hnotneg : ¬ ((k : Int) < 0) := by omega
    simp only [hd, hnotneg, ↓reduceIte, Int.toNat_natCast] at h1
    cases hu : ctx.tx.inputs[k]? with
    | none => simp [hu] at h1
    | some u =>
      simp only [hu] at h1
      split at h1
      · cases h1
      · injection h1 with hst
        subst hst
        exact ⟨u, fuel', rfl, h2⟩

private theorem exec_output_tokencat_nat {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_OUTPUTTOKENCATEGORY :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ o fuel', ctx.tx.outputs[k]? = some o ∧
      execFuel fuel' ctx rest
        { stack := encodeTokenCategory ctx.enc o :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeTokenCategory ctx.enc o).length, controlDepth := depth } =
        some stFinal :=
  step_outputtokencategory h

private theorem exec_output_bytecode_nat {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_OUTPUTBYTECODE :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ o fuel', ctx.tx.outputs[k]? = some o ∧
      execFuel fuel' ctx rest
        { stack := ctx.enc.scriptBytes o.script :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (ctx.enc.scriptBytes o.script).length, controlDepth := depth } =
        some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt (k : Int)) with
  | none => simp [hd] at h1
  | some n =>
    have hn : n = (k : Int) := decodeInt_encodeInt_eq hd
    subst hn
    have hnotneg : ¬ ((k : Int) < 0) := by omega
    simp only [hd, hnotneg, ↓reduceIte, Int.toNat_natCast] at h1
    cases ho : ctx.tx.outputs[k]? with
    | none => simp [ho] at h1
    | some o =>
      simp only [ho] at h1
      split at h1
      · cases h1
      · injection h1 with hst
        subst hst
        exact ⟨o, fuel', rfl, h2⟩

private theorem exec_split_32 {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {bs : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_SPLIT :: rest)
      { stack := [0x20] :: bs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    32 ≤ bs.length ∧
      ∃ fuel', execFuel fuel' ctx rest
        { stack := bs.drop 32 :: bs.take 32 :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + bs.length, controlDepth := depth } = some stFinal :=
  step_split decodeInt_32 h

private theorem exec_not_bool {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b : Bool} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execFuel fuel ctx (.OP_NOT :: rest)
      { stack := boolToBytes b :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    ∃ fuel', execFuel fuel' ctx rest
      { stack := boolToBytes (!b) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (!b)).length, controlDepth := depth } = some stFinal :=
  step_not_bool h

/-! ### Shared Unbounded `OP_BEGIN..OP_UNTIL` Tail-Clear Loop Lemma (`Minter` & `MintGuard`) -/

/-- Exact loop body shared by `Minter.cash` and `MintGuard.cash` (`k = 3 .. tx.outputs.length - 1`). -/
def tailClearLoopBody : List Op :=
  [ .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
    .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL ]

/--
  **Unbounded Loop-Invariant Lemma for `Minter` & `MintGuard` tail-clear loop**:
  Starting with `k = 3` on top of an arbitrary stack `tail`, if `execLoop` terminates on
  `tailClearLoopBody`, then EVERY output `o` at EVERY index `j ≥ 3` (unbounded `∀ m` outputs!)
  has `o.token = none`.
-/
private theorem tailClearLoop_sound
    (ctx : EvalCtx) (tail alt : List ByteVec) (fns : List (ByteVec × ByteVec)) (cost depth fuel : Nat)
    (stFinal : VmState)
    (hLoop : execLoop fuel ctx tailClearLoopBody
      { stack := encodeInt 3 :: tail, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    ∃ k' : Nat,
      stFinal.stack = encodeInt (k' : Int) :: tail ∧
      k' ≥ ctx.tx.outputs.length ∧
      (∀ j o, j ≥ 3 → ctx.tx.outputs[j]? = some o → o.token = none) := by
  let Inv : VmState → Prop := fun st =>
    ∃ k : Nat,
      st.stack = encodeInt (k : Int) :: tail ∧
      k ≥ 3 ∧
      ∀ j o, 3 ≤ j → j < k → ctx.tx.outputs[j]? = some o → o.token = none
  let Exit : VmState → Prop := fun st =>
    ∃ k' : Nat,
      st.stack = encodeInt (k' : Int) :: tail ∧
      k' ≥ ctx.tx.outputs.length ∧
      ∀ j o, 3 ≤ j → j < k' → ctx.tx.outputs[j]? = some o → o.token = none
  have hExit : Exit stFinal := by
    refine execLoop_invariant ctx tailClearLoopBody Inv Exit ?_ fuel _ stFinal ?_ hLoop
    · intro f st st1 cond s hInv hBody hSt1
      obtain ⟨k, hStack, hk3, hPrev⟩ := hInv
      cases st with
      | mk stk alt' fns' cost' depth' =>
        dsimp only at hStack
        subst hStack
        vm_run hBody
        obtain ⟨o, f, ho, hBody⟩ := exec_output_tokencat_nat hBody
        vm_run hBody
        obtain ⟨hCatEmpty, f, hBody⟩ := exec_equalverify hBody
        have hoNone : o.token = none := encodeTokenCategory_eq_empty ctx.enc o hCatEmpty
        vm_run hBody
        have hEnd := execFuel_nil_inv hBody
        subst hEnd
        dsimp only at hSt1
        injection hSt1 with hCondEq hSEq
        subst hCondEq; subst hSEq
        have hCastAdd : ((k : Int) + 1) = ((k + 1 : Nat) : Int) := by omega
        have hAllNext : ∀ j o', 3 ≤ j → j < k + 1 → ctx.tx.outputs[j]? = some o' → o'.token = none := by
          intro j o' hj3 hjlt ho'
          by_cases hjk : j = k
          · subst hjk
            rw [ho] at ho'
            injection ho' with hEq
            subst hEq
            exact hoNone
          · exact hPrev j o' hj3 (by omega) ho'
        simp only [castToBool_boolToBytes]
        by_cases hDone : ((k : Int) + 1) ≥ (ctx.tx.outputs.length : Int)
        · simp only [decide_eq_true hDone, ↓reduceIte]
          exact ⟨k + 1, by rw [hCastAdd], by omega, hAllNext⟩
        · simp only [decide_eq_false hDone, Bool.false_eq_true, ↓reduceIte]
          exact ⟨k + 1, by rw [hCastAdd], by omega, hAllNext⟩
    · exact ⟨3, rfl, Nat.le_refl 3, fun j _ h1 h2 => by omega⟩
  obtain ⟨k', hSt, hkGe, hAll⟩ := hExit
  refine ⟨k', hSt, hkGe, ?_⟩
  intro j o hj3 ho
  have hjLt : j < ctx.tx.outputs.length := (List.getElem?_eq_some_iff.mp ho).1
  exact hAll j o hj3 (by omega) ho

/-- Shared helper for the `OP_3 OP_TXOUTPUTCOUNT OP_3 OP_GREATERTHAN OP_IF ... OP_ENDIF` tail block. -/
private theorem exec_tailClear_block
    (ctx : EvalCtx) (tail alt : List ByteVec) (fns : List (ByteVec × ByteVec)) (cost depth : Nat)
    (afterOps : List Op) (fuel : Nat) (stFinal : VmState)
    (h : execFuel fuel ctx
      ([ .OP_3, .OP_TXOUTPUTCOUNT, .OP_3, .OP_GREATERTHAN,
         .OP_IF,
           .OP_BEGIN,
             .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
             .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL,
           .OP_UNTIL,
         .OP_ENDIF ] ++ afterOps)
      { stack := tail, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∀ j o, j ≥ 3 → ctx.tx.outputs[j]? = some o → o.token = none := by
  simp only [List.cons_append, List.nil_append] at h
  vm_run h
  have h3gt : ([0x03] : ByteVec) = encodeInt 3 := rfl
  rw [h3gt] at h
  vm_run h
  -- OP_IF
  have hSplitIf : splitIfFull
      ([ .OP_BEGIN, .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
         .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL,
         .OP_UNTIL, .OP_ENDIF ] ++ afterOps) =
      some ([ .OP_BEGIN, .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
              .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL, .OP_UNTIL ],
            [], 0, 1, 0, afterOps) := by
    rfl
  obtain ⟨fuel, cond, s, stMid, hStEq, _, hBr, _⟩ := execFuel_if_inv hSplitIf h
  injection hStEq with hCondEq hSEq
  subst hCondEq; subst hSEq
  simp only [castToBool_boolToBytes] at hBr
  by_cases hm : (ctx.tx.outputs.length : Int) > 3
  · simp only [decide_eq_true hm, ↓reduceIte] at hBr
    have hSplitLoop : splitLoop
        [ .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
          .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL, .OP_UNTIL ] =
        some (tailClearLoopBody, []) := rfl
    obtain ⟨fuel', stLoop, _, hLoop, _⟩ := execFuel_begin_inv hSplitLoop hBr
    obtain ⟨_, _, _, hAll⟩ := tailClearLoop_sound ctx tail alt fns _ _ fuel' stLoop hLoop
    exact hAll
  · intro j o hj3 ho
    have hjLt : j < ctx.tx.outputs.length := (List.getElem?_eq_some_iff.mp ho).1
    omega

/-! ### Contract 1: `Vault.cash` (18 ops) Direct Unbounded Bytecode Certification -/

/-- Shared soundness lemma for the 18-op self-preservation body (`Vault.update` & `MintGuard.preserve`),
    quantified over an arbitrary attacker-supplied unlocking stack `unlock : List ByteVec`
    (discharged via BCH `CLEANSTACK`). -/
private theorem self_preserve_body_sound
    (enc : TxEncoding) (sys : Category) (tx : Tx) (i : Nat) (u : Utxo)
    (target : ScriptKind) (extraTail unlock : List ByteVec)
    (alt : List ByteVec := []) (fns : List (ByteVec × ByteVec) := []) (cost depth : Nat := 0)
    (hSysInj : enc.catInjectiveAt sys)
    (hIn     : tx.inputs[i]? = some u)
    (hScript : u.script = target)
    (hExec   : ∃ fuel st,
      execFuel fuel { enc := enc, tx := tx, activeIdx := i }
        (vaultCompiledOps ++ List.replicate extraTail.length .OP_NIP)
        { stack := enc.catBytes sys :: (extraTail ++ unlock),
          altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some st ∧
      acceptsStack st.stack = true) :
    ∃ o, tx.outputs[i]? = some o ∧ isAuthority sys o = true ∧ o.script = target := by
  obtain ⟨fuel, stFinal, h, hAcc⟩ := hExec
  let ctx : EvalCtx := { enc := enc, tx := tx, activeIdx := i }
  change execFuel fuel ctx (vaultCompiledOps ++ List.replicate extraTail.length .OP_NIP)
    { stack := enc.catBytes sys :: (extraTail ++ unlock),
      altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal at h
  unfold vaultCompiledOps at h
  simp only [List.cons_append, List.nil_append] at h
  -- 1..2: OP_INPUTINDEX OP_DUP
  vm_run h
  -- 3. OP_UTXOTOKENCATEGORY
  obtain ⟨u1, fuel, _, h⟩ := exec_utxo_tokencat_nat h
  -- 4..5: OP_2 OP_PICK
  vm_run h
  obtain ⟨fuel, h⟩ := step_pick decodeInt_two rfl h
  -- 6..7: OP_1 OP_CAT
  vm_run h
  -- 8. OP_EQUALVERIFY
  obtain ⟨_, fuel, h⟩ := exec_equalverify h
  -- 9. OP_DUP
  vm_run h
  -- 10. OP_OUTPUTBYTECODE
  obtain ⟨o, fuel, ho, h⟩ := exec_output_bytecode_nat h
  -- 11. OP_OVER
  vm_run h
  -- 12. OP_UTXOBYTECODE
  obtain ⟨u2, fuel, hu2, h⟩ := exec_utxo_bytecode_nat h
  -- 13. OP_EQUALVERIFY (outScript(i) == inScript(i))
  obtain ⟨hScriptEq, fuel, h⟩ := exec_equalverify h
  have hu2Eq : u2 = u := by
    rw [hIn] at hu2
    injection hu2 with heq
    exact heq.symm
  subst hu2Eq
  have hoScript : o.script = target := by
    rw [hScript] at hScriptEq
    exact enc.scriptInj o.script target hScriptEq
  -- 14. OP_OUTPUTTOKENCATEGORY
  obtain ⟨o2, fuel, ho2, h⟩ := exec_output_tokencat_nat h
  have ho2Eq : o2 = o := by
    rw [ho] at ho2
    injection ho2 with heq
    exact heq.symm
  rw [ho2Eq] at h
  -- 15..18: OP_SWAP OP_1 OP_CAT OP_EQUAL
  vm_run h
  -- Remaining `extraTail.length` OP_NIPs drop `extraTail`, leaving `top :: unlock`;
  -- BCH `CLEANSTACK` (`acceptsStack`) forces `unlock = []` and `castToBool top = true`!
  have hNipLoop : ∀ (xs : List ByteVec) (top : ByteVec) (c f : Nat),
      execFuel f ctx (List.replicate xs.length .OP_NIP)
        { stack := top :: (xs ++ unlock), altstack := alt, fnTable := fns, opCost := c, controlDepth := depth } =
        some stFinal →
      stFinal.stack = top :: unlock := by
    intro xs
    induction xs with
    | nil =>
      intro top c f h'
      have heq := execFuel_nil_inv h'
      rw [← heq]
      rfl
    | cons x xs ih =>
      intro top c f h'
      simp only [List.length_cons, List.replicate_succ, List.cons_append] at h'
      obtain ⟨f', h'⟩ := step_nip h'
      exact ih top _ f' h'
  have hFinalStk := hNipLoop extraTail
    (boolToBytes (encodeTokenCategory enc o == enc.catBytes sys ++ [0x01])) _ _ h
  rw [hFinalStk] at hAcc
  have ⟨_, hTopTrue⟩ := acceptsStack_cons_inv hAcc
  simp only [castToBool_boolToBytes, beq_iff_eq] at hTopTrue
  have ⟨hAuth, _, _⟩ := encodeTokenCategory_eq_mutable enc o sys hSysInj hTopTrue
  exact ⟨o, ho, hAuth, hoScript⟩

/--
  **THEOREM (Vault Direct Bytecode Soundness — Unbounded ∀ n inputs, ∀ m outputs)**:
  For ANY attacker-chosen unlocking stack `unlock : List ByteVec`, if the exact 18-opcode
  `cashc`-compiled `Vault.cash` bytecode accepts on `tx` at input `i`, then `VaultEffect sys tx i`
  holds — ZERO Z3, ZERO `sorryAx`!
-/
theorem vault_bytecode_sound_unbounded
    (enc : TxEncoding) (sys : Category) (tx : Tx) (i : Nat) (u : Utxo)
    (unlock : List ByteVec)
    (hSysInj : enc.catInjectiveAt sys)
    (hIn     : tx.inputs[i]? = some u)
    (hScript : u.script = .vault)
    (hAccept : EvalAccepts enc tx i vaultCompiledOps ([enc.catBytes sys] ++ unlock)) :
    VaultEffect sys tx i := by
  apply self_preserve_body_sound enc sys tx i u .vault [] unlock [] [] 0 0 hSysInj hIn hScript
  simpa [EvalAccepts] using hAccept

/-! ### Contract 2: `Proof.cash` (40 ops + Unbounded `OP_BEGIN..OP_UNTIL` Loop) -/

/-- Exact loop body of `Proof.cash` (`k = 0 .. tx.outputs.length - 1`). -/
def proofLoopBody : List Op :=
  [ .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_SIZE, .OP_PUSHBYTES [0x20],
    .OP_GREATERTHANOREQUAL,
    .OP_IF,
      .OP_DUP, .OP_PUSHBYTES [0x20], .OP_SPLIT, .OP_DROP, .OP_3, .OP_PICK,
      .OP_EQUAL, .OP_NOT, .OP_VERIFY,
    .OP_ENDIF,
    .OP_SWAP, .OP_1ADD, .OP_NIP, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL ]

/--
  **Unbounded Loop-Invariant Lemma for `Proof.cash`**:
  For arbitrary `tx.outputs : List Utxo` (∀ m outputs!) and arbitrary attacker unlocking tail
  `unlock : List ByteVec`, if `execLoop` terminates on `proofLoopBody` starting from
  `encodeInt 0 :: ctx.enc.catBytes proof :: unlock`, then EVERY output `o` at EVERY index `j`
  has `hasCategory proof o = false`.
-/
private theorem proofLoop_sound
    (ctx : EvalCtx) (proof : Category) (unlock alt : List ByteVec)
    (fns : List (ByteVec × ByteVec)) (cost depth fuel : Nat) (stFinal : VmState)
    (hLoop : execLoop fuel ctx proofLoopBody
      { stack := encodeInt 0 :: ctx.enc.catBytes proof :: unlock,
        altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∀ (j : Nat) (o : Utxo), ctx.tx.outputs[j]? = some o → hasCategory proof o = false := by
  let Inv : VmState → Prop := fun st =>
    ∃ k : Nat,
      st.stack = encodeInt (k : Int) :: ctx.enc.catBytes proof :: unlock ∧
      ∀ j o, j < k → ctx.tx.outputs[j]? = some o → hasCategory proof o = false
  let Exit : VmState → Prop := fun st =>
    ∃ k' : Nat,
      st.stack = encodeInt (k' : Int) :: ctx.enc.catBytes proof :: unlock ∧
      k' ≥ ctx.tx.outputs.length ∧
      ∀ j o, j < k' → ctx.tx.outputs[j]? = some o → hasCategory proof o = false
  have hExit : Exit stFinal := by
    refine execLoop_invariant ctx proofLoopBody Inv Exit ?_ fuel _ stFinal ?_ hLoop
    · intro f st st1 cond s hInv hBody hSt1
      obtain ⟨k, hStack, hPrev⟩ := hInv
      cases st with
      | mk stk alt' fns' cost' depth' =>
        dsimp only at hStack
        subst hStack
        vm_run hBody
        obtain ⟨o, f, ho, hBody⟩ := exec_output_tokencat_nat hBody
        vm_run hBody
        have h32eq : ([0x20] : ByteVec) = encodeInt 32 := rfl
        rw [h32eq] at hBody
        vm_run hBody
        -- Inner OP_IF ... OP_ENDIF
        have hSplitInner : splitIfFull
            [ .OP_DUP, .OP_PUSHBYTES [0x20], .OP_SPLIT, .OP_DROP, .OP_3, .OP_PICK,
              .OP_EQUAL, .OP_NOT, .OP_VERIFY, .OP_ENDIF,
              .OP_SWAP, .OP_1ADD, .OP_NIP, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL ] =
            some ([ .OP_DUP, .OP_PUSHBYTES [0x20], .OP_SPLIT, .OP_DROP, .OP_3, .OP_PICK,
                    .OP_EQUAL, .OP_NOT, .OP_VERIFY ],
                  [], 0, 0, 0,
                  [ .OP_SWAP, .OP_1ADD, .OP_NIP, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL ]) := rfl
        obtain ⟨f, cInner, sInner, stMid, hStInner, _, hInnerBr, hAfterInner⟩ :=
          execFuel_if_inv hSplitInner hBody
        injection hStInner with hCInner hSInner
        subst hCInner; subst hSInner
        simp only [castToBool_boolToBytes] at hInnerBr
        -- Both branches of inner OP_IF establish `hasCategory proof o = false` AND leave the same stack!
        have hAfterEq : hasCategory proof o = false ∧
            stMid.stack = encodeTokenCategory ctx.enc o :: encodeInt (k : Int) ::
                          ctx.enc.catBytes proof :: unlock := by
          by_cases hlen : ((encodeTokenCategory ctx.enc o).length : Int) ≥ 32
          · simp only [decide_eq_true hlen, ↓reduceIte] at hInnerBr
            vm_run hInnerBr
            obtain ⟨_, f', hInnerBr⟩ := exec_split_32 hInnerBr
            vm_run hInnerBr
            obtain ⟨f', hInnerBr⟩ := step_pick decodeInt_three rfl hInnerBr
            vm_run hInnerBr
            obtain ⟨hNotEq, f', hInnerBr⟩ := exec_verify hInnerBr
            simp only [castToBool_boolToBytes, Bool.not_eq_true', beq_eq_false_iff_ne] at hNotEq
            have hNoProof : hasCategory proof o = false :=
              encodeTokenCategory_take32_ne ctx.enc o proof hNotEq
            have hEndIn := execFuel_nil_inv hInnerBr
            rw [← hEndIn]
            exact ⟨hNoProof, rfl⟩
          · simp only [decide_eq_false hlen, Bool.false_eq_true, ↓reduceIte] at hInnerBr
            have hoNone : o.token = none := encodeTokenCategory_len_lt_32 ctx.enc o (by omega)
            have hEndIn := execFuel_nil_inv hInnerBr
            rw [← hEndIn]
            exact ⟨hasCategory_false_of_token_none proof o hoNone, rfl⟩
        obtain ⟨hoNoProof, hStMidStk⟩ := hAfterEq
        cases stMid with
        | mk mStk mAlt mFns mCost mDepth =>
          dsimp only at hStMidStk hAfterInner
          subst hStMidStk
          vm_run hAfterInner
          have hEnd := execFuel_nil_inv hAfterInner
          subst hEnd
          dsimp only at hSt1
          injection hSt1 with hCondEq hSEq
          subst hCondEq; subst hSEq
          have hCastAdd : ((k : Int) + 1) = ((k + 1 : Nat) : Int) := by omega
          have hAllNext : ∀ j o', j < k + 1 → ctx.tx.outputs[j]? = some o' → hasCategory proof o' = false := by
            intro j o' hjlt ho'
            by_cases hjk : j = k
            · subst hjk
              rw [ho] at ho'
              injection ho' with hEq
              subst hEq
              exact hoNoProof
            · exact hPrev j o' (by omega) ho'
          simp only [castToBool_boolToBytes]
          by_cases hDone : ((k : Int) + 1) ≥ (ctx.tx.outputs.length : Int)
          · simp only [decide_eq_true hDone, ↓reduceIte]
            exact ⟨k + 1, by rw [hCastAdd], by omega, hAllNext⟩
          · simp only [decide_eq_false hDone, Bool.false_eq_true, ↓reduceIte]
            exact ⟨k + 1, by rw [hCastAdd], hAllNext⟩
    · exact ⟨0, rfl, fun j _ hlt => by omega⟩
  obtain ⟨k', _, hkGe, hAll⟩ := hExit
  intro (j : Nat) o ho
  have hjLt : j < ctx.tx.outputs.length := (List.getElem?_eq_some_iff.mp ho).1
  exact hAll j o (by omega) ho

/--
  **THEOREM (Proof Direct Bytecode Soundness — Unbounded ∀ n inputs, ∀ m outputs)**:
  For ANY attacker-chosen unlocking stack `unlock : List ByteVec`, if the exact 40-opcode
  `cashc`-compiled `Proof.cash` bytecode (including its `OP_BEGIN..OP_UNTIL` loop over
  `0 .. tx.outputs.length - 1`) accepts on `tx` at input `i`, then `ProofEffect proof tx i`
  holds — ZERO Z3, ZERO `sorryAx`!
-/
theorem proof_bytecode_sound_unbounded
    (enc : TxEncoding) (proof : Category) (tx : Tx) (i : Nat)
    (unlock : List ByteVec)
    (hAccept : EvalAccepts enc tx i proofCompiledOps ([enc.catBytes proof] ++ unlock)) :
    ProofEffect proof tx i := by
  obtain ⟨fuel, stFinal, h, _⟩ := hAccept
  let ctx : EvalCtx := { enc := enc, tx := tx, activeIdx := i }
  change execFuel fuel ctx proofCompiledOps { stack := enc.catBytes proof :: unlock } = some stFinal at h
  unfold proofCompiledOps at h
  vm_run h
  obtain ⟨_, fuel, _, h⟩ := exec_utxo_tokencat_nat h
  vm_run h
  obtain ⟨_, fuel, h⟩ := exec_split_32 h
  vm_run h
  obtain ⟨_, fuel, h⟩ := exec_equalverify h
  vm_run h
  have h0eq : ([] : ByteVec) = encodeInt 0 := rfl
  rw [h0eq] at h
  vm_run h
  -- 12. OP_IF ... OP_ENDIF
  have hSplitOuter : splitIfFull
      [ .OP_BEGIN,
          .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_SIZE, .OP_PUSHBYTES [0x20],
          .OP_GREATERTHANOREQUAL,
          .OP_IF,
            .OP_DUP, .OP_PUSHBYTES [0x20], .OP_SPLIT, .OP_DROP, .OP_3, .OP_PICK,
            .OP_EQUAL, .OP_NOT, .OP_VERIFY,
          .OP_ENDIF,
          .OP_SWAP, .OP_1ADD, .OP_NIP, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL,
        .OP_UNTIL,
        .OP_ENDIF,
        .OP_TXOUTPUTCOUNT, .OP_NUMEQUAL, .OP_NIP ] =
      some ([ .OP_BEGIN ] ++ proofLoopBody ++ [ .OP_UNTIL ],
            [], 0, 2, 0,
            [ .OP_TXOUTPUTCOUNT, .OP_NUMEQUAL, .OP_NIP ]) := rfl
  obtain ⟨fuel, cond, s, stMid, hStEq, _, hBr, _⟩ := execFuel_if_inv hSplitOuter h
  injection hStEq with hCondEq hSEq
  subst hCondEq; subst hSEq
  simp only [castToBool_boolToBytes] at hBr
  dsimp only [ctx] at hBr
  have hAllZero : ∀ (j : Nat) (o : Utxo), tx.outputs[j]? = some o → hasCategory proof o = false := by
    by_cases hm : (tx.outputs.length : Int) > 0
    · simp only [decide_eq_true hm, ↓reduceIte] at hBr
      have hSplitLoop : splitLoop (proofLoopBody ++ [ .OP_UNTIL ]) = some (proofLoopBody, []) := rfl
      obtain ⟨fuel', stLoop, _, hLoop, _⟩ := execFuel_begin_inv hSplitLoop hBr
      exact proofLoop_sound ctx proof unlock [] [] _ _ fuel' stLoop hLoop
    · intro (j : Nat) o ho
      have hjLt : j < tx.outputs.length := (List.getElem?_eq_some_iff.mp ho).1
      omega
  exact ⟨fun o ho => hAllZero 0 o ho,
         fun o ho => hAllZero 1 o ho,
         fun o ho => hAllZero 2 o ho,
         fun k o _ ho => hAllZero k o ho⟩

/-! ### Contract 3: `Minter.cash` (64 ops + Unbounded Tail-Clear Loop) -/

/--
  **THEOREM (Minter Direct Bytecode Soundness — Unbounded ∀ n inputs, ∀ m outputs)**:
  For ANY attacker-chosen unlocking stack `unlock : List ByteVec`, if the exact 64-opcode
  `cashc`-compiled `Minter.cash` bytecode accepts on `tx` at input `i`, then
  `MinterEffect sys proof tx i` holds — ZERO Z3, ZERO `sorryAx`!
-/
theorem minter_bytecode_sound_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx) (i : Nat) (u : Utxo)
    (unlock : List ByteVec)
    (hDistinct : sys ≠ proof)
    (hSysInj   : enc.catInjectiveAt sys)
    (hIn       : tx.inputs[i]? = some u)
    (hScript   : u.script = .minter)
    (hAccept   : EvalAccepts enc tx i minterCompiledOps
                   ([enc.catBytes sys, enc.scriptBytes .mintGuard, enc.scriptBytes .vault] ++ unlock)) :
    MinterEffect sys proof tx i := by
  obtain ⟨fuel, stFinal, h, _⟩ := hAccept
  let ctx : EvalCtx := { enc := enc, tx := tx, activeIdx := i }
  change execFuel fuel ctx minterCompiledOps
    { stack := enc.catBytes sys :: enc.scriptBytes .mintGuard :: enc.scriptBytes .vault :: unlock } = some stFinal at h
  unfold minterCompiledOps at h
  -- 1. OP_0 OP_UTXOBYTECODE OP_2 OP_PICK OP_EQUALVERIFY
  vm_run h
  obtain ⟨g, fuel, hg, h⟩ := exec_utxo_bytecode_idx decodeInt_empty h
  vm_run h
  obtain ⟨fuel, h⟩ := step_pick decodeInt_two rfl h
  obtain ⟨hgScriptEq, fuel, h⟩ := exec_equalverify h
  have hgScript : g.script = .mintGuard := enc.scriptInj g.script .mintGuard hgScriptEq
  -- 2. OP_0 OP_UTXOTOKENCATEGORY OP_OVER OP_1 OP_CAT OP_EQUALVERIFY
  vm_run h
  obtain ⟨g2, fuel, hg2, h⟩ := exec_utxo_tokencat_idx decodeInt_empty h
  have hg2Eq : g2 = g := by rw [hg] at hg2; injection hg2 with heq; exact heq.symm
  rw [hg2Eq] at h
  vm_run h
  obtain ⟨hgCatEq, fuel, h⟩ := exec_equalverify h
  have ⟨hgAuth, _, _⟩ := encodeTokenCategory_eq_mutable enc g sys hSysInj hgCatEq
  -- 3. OP_TXOUTPUTCOUNT OP_3 OP_GREATERTHANOREQUAL OP_VERIFY
  vm_run h
  have h3eq : ([0x03] : ByteVec) = encodeInt 3 := rfl
  rw [h3eq] at h
  vm_run h
  obtain ⟨_, fuel, h⟩ := exec_verify h
  -- 4. OP_0 OP_OUTPUTBYTECODE OP_ROT OP_EQUALVERIFY
  vm_run h
  obtain ⟨o0, fuel, ho0, h⟩ := exec_output_bytecode_idx decodeInt_empty h
  vm_run h
  obtain ⟨ho0ScriptEq, fuel, h⟩ := exec_equalverify h
  have ho0Script : o0.script = .mintGuard := enc.scriptInj o0.script .mintGuard ho0ScriptEq
  -- 5. OP_0 OP_OUTPUTTOKENCATEGORY OP_OVER OP_1 OP_CAT OP_EQUALVERIFY
  vm_run h
  obtain ⟨o0b, fuel, ho0b, h⟩ := exec_output_tokencat_idx decodeInt_empty h
  have ho0bEq : o0b = o0 := by rw [ho0] at ho0b; injection ho0b with heq; exact heq.symm
  rw [ho0bEq] at h
  vm_run h
  obtain ⟨ho0CatEq, fuel, h⟩ := exec_equalverify h
  have ⟨_, ho0NotMint, ho0NoCat⟩ := encodeTokenCategory_eq_mutable enc o0 sys hSysInj ho0CatEq
  -- 6. OP_1 OP_OUTPUTBYTECODE OP_INPUTINDEX OP_UTXOBYTECODE OP_EQUALVERIFY
  vm_run h
  obtain ⟨o1, fuel, ho1, h⟩ := exec_output_bytecode_idx decodeInt_one h
  vm_run h
  obtain ⟨uSelf, fuel, huSelf, h⟩ := exec_utxo_bytecode_nat h
  have huSelfEq : uSelf = u := by rw [hIn] at huSelf; injection huSelf with heq; exact heq.symm
  rw [huSelfEq] at h
  obtain ⟨ho1ScriptEq, fuel, h⟩ := exec_equalverify h
  rw [hScript] at ho1ScriptEq
  have ho1Script : o1.script = .minter := enc.scriptInj o1.script .minter ho1ScriptEq
  -- 7. OP_1 OP_OUTPUTTOKENCATEGORY OP_OVER OP_2 OP_CAT OP_EQUALVERIFY
  vm_run h
  obtain ⟨o1b, fuel, ho1b, h⟩ := exec_output_tokencat_idx decodeInt_one h
  have ho1bEq : o1b = o1 := by rw [ho1] at ho1b; injection ho1b with heq; exact heq.symm
  rw [ho1bEq] at h
  vm_run h
  obtain ⟨ho1CatEq, fuel, h⟩ := exec_equalverify h
  have ⟨_, _, ho1NoCat⟩ := encodeTokenCategory_eq_minting enc o1 sys hSysInj ho1CatEq
  -- 8. OP_2 OP_OUTPUTBYTECODE OP_ROT OP_EQUALVERIFY
  vm_run h
  obtain ⟨o2, fuel, ho2, h⟩ := exec_output_bytecode_idx decodeInt_two h
  vm_run h
  obtain ⟨ho2ScriptEq, fuel, h⟩ := exec_equalverify h
  have ho2Script : o2.script = .vault := enc.scriptInj o2.script .vault ho2ScriptEq
  -- 9. OP_2 OP_OUTPUTTOKENCATEGORY OP_SWAP OP_1 OP_CAT OP_EQUALVERIFY
  vm_run h
  obtain ⟨o2b, fuel, ho2b, h⟩ := exec_output_tokencat_idx decodeInt_two h
  have ho2bEq : o2b = o2 := by rw [ho2] at ho2b; injection ho2b with heq; exact heq.symm
  rw [ho2bEq] at h
  vm_run h
  obtain ⟨ho2CatEq, fuel, h⟩ := exec_equalverify h
  have ⟨_, ho2NotMint, ho2NoCat⟩ := encodeTokenCategory_eq_mutable enc o2 sys hSysInj ho2CatEq
  -- 10. Tail loop `k = 3 .. tx.outputs.length - 1` (with arbitrary `unlock` underneath)
  have hTail := exec_tailClear_block ctx unlock [] [] _ 0 [.OP_TXOUTPUTCOUNT, .OP_NUMEQUAL] fuel stFinal h
  refine ⟨⟨g, hg, hgScript, hgAuth⟩, ?_, ?_, ?_, ?_⟩
  · intro o ho; rw [ho0] at ho; injection ho with heq; subst heq
    exact ⟨ho0Script, ho0NotMint, ho0NoCat proof (Ne.symm hDistinct)⟩
  · intro o ho; rw [ho1] at ho; injection ho with heq; subst heq
    exact ⟨ho1Script, ho1NoCat proof (Ne.symm hDistinct)⟩
  · intro o ho; rw [ho2] at ho; injection ho with heq; subst heq
    exact ⟨ho2Script, ho2NotMint, ho2NoCat proof (Ne.symm hDistinct)⟩
  · intro k o hk3 ho
    have hNone := hTail k o hk3 ho
    exact ⟨hasCategory_false_of_token_none sys o hNone,
           hasCategory_false_of_token_none proof o hNone⟩

/-! ### Contract 4: `MintGuard.cash` (94 ops + `OP_IF..OP_ELSE` Dispatch + Unbounded Loop) -/

set_option maxRecDepth 2048 in
/--
  **THEOREM (MintGuard Direct Bytecode Soundness — Unbounded ∀ n inputs, ∀ m outputs)**:
  For ANY attacker-chosen unlocking stack `unlock : List ByteVec` (empty, single selector,
  or extra garbage items — missing items fail `OP_3 OP_PICK`, extra items fail BCH `CLEANSTACK`),
  if the exact 94-opcode `cashc`-compiled `MintGuard.cash` bytecode accepts on `tx` at input `i`,
  then `MintGuardEffect sys proof tx i` holds (either Mode A `authorizeMint` or Mode B `preserve`) —
  ZERO Z3, ZERO `sorryAx`!
-/
theorem mintGuard_bytecode_sound_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx) (i : Nat) (u : Utxo)
    (unlock : List ByteVec)
    (hDistinct : sys ≠ proof)
    (hSysInj   : enc.catInjectiveAt sys)
    (hIn       : tx.inputs[i]? = some u)
    (hScript   : u.script = .mintGuard)
    (hAccept   : EvalAccepts enc tx i mintGuardCompiledOps
                   ([enc.catBytes sys, enc.scriptBytes .minter, enc.scriptBytes .vault] ++ unlock)) :
    MintGuardEffect sys proof tx i := by
  obtain ⟨fuel, stFinal, h, hAcc⟩ := hAccept
  let ctx : EvalCtx := { enc := enc, tx := tx, activeIdx := i }
  change execFuel fuel ctx mintGuardCompiledOps
    { stack := enc.catBytes sys :: enc.scriptBytes .minter :: enc.scriptBytes .vault :: unlock } =
    some stFinal at h
  unfold mintGuardCompiledOps at h
  -- 1. OP_3 OP_PICK: fails if `unlock = []` (discharging missing selector!)
  vm_run h
  cases unlock with
  | nil =>
    obtain ⟨_, _, hPick, _, _⟩ := execFuel_atomic_inv (by rfl) h
    simp [stepAtomic] at hPick
  | cons selector restUnlock =>
    obtain ⟨fuel, h⟩ := step_pick decodeInt_three rfl h
    -- 2. OP_0 OP_NUMEQUAL
    vm_run h
    obtain ⟨fuel, stNE, hNE, _, h⟩ := execFuel_atomic_inv (by rfl) h
    unfold stepAtomic at hNE
    cases hDecSel : decodeInt selector with
    | none => simp [hDecSel] at hNE
    | some selVal =>
      simp only [hDecSel, decodeInt_empty, Option.some.injEq] at hNE
      subst hNE
      -- 3. Outer OP_IF ... OP_ELSE ... OP_ENDIF
      let modeAOps : List Op :=
        [ .OP_INPUTINDEX, .OP_0, .OP_NUMEQUALVERIFY,
          .OP_0, .OP_UTXOTOKENCATEGORY, .OP_OVER, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
          .OP_TXOUTPUTCOUNT, .OP_3, .OP_GREATERTHANOREQUAL, .OP_VERIFY,
          .OP_0, .OP_OUTPUTBYTECODE, .OP_0, .OP_UTXOBYTECODE, .OP_EQUALVERIFY,
          .OP_0, .OP_OUTPUTTOKENCATEGORY, .OP_OVER, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
          .OP_1, .OP_OUTPUTBYTECODE, .OP_ROT, .OP_EQUALVERIFY,
          .OP_1, .OP_OUTPUTTOKENCATEGORY, .OP_OVER, .OP_2, .OP_CAT, .OP_EQUALVERIFY,
          .OP_2, .OP_OUTPUTBYTECODE, .OP_ROT, .OP_EQUALVERIFY,
          .OP_2, .OP_OUTPUTTOKENCATEGORY, .OP_SWAP, .OP_1, .OP_CAT, .OP_EQUALVERIFY,
          .OP_3, .OP_TXOUTPUTCOUNT, .OP_3, .OP_GREATERTHAN,
          .OP_IF,
            .OP_BEGIN,
              .OP_DUP, .OP_OUTPUTTOKENCATEGORY, .OP_0, .OP_EQUALVERIFY,
              .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL,
            .OP_UNTIL,
          .OP_ENDIF,
          .OP_TXOUTPUTCOUNT, .OP_NUMEQUAL, .OP_NIP ]
      let modeBOps : List Op :=
        [ .OP_3, .OP_ROLL, .OP_1, .OP_NUMEQUALVERIFY,
          .OP_INPUTINDEX, .OP_DUP, .OP_UTXOTOKENCATEGORY, .OP_2, .OP_PICK, .OP_1, .OP_CAT,
          .OP_EQUALVERIFY, .OP_DUP, .OP_OUTPUTBYTECODE, .OP_OVER, .OP_UTXOBYTECODE,
          .OP_EQUALVERIFY, .OP_OUTPUTTOKENCATEGORY, .OP_SWAP, .OP_1, .OP_CAT, .OP_EQUAL,
          .OP_NIP, .OP_NIP ]
      have hSplitMain : splitIfFull (modeAOps ++ [.OP_ELSE] ++ modeBOps ++ [.OP_ENDIF]) =
          some (modeAOps, modeBOps, 1, 2, 0, []) := rfl
      obtain ⟨fuel, cond, s, stMid, hStEq, _, hBr, hAfter⟩ := execFuel_if_inv hSplitMain h
      injection hStEq with hCondEq hSEq
      subst hCondEq; subst hSEq
      have hEndEq := execFuel_nil_inv hAfter
      have hStMidAcc : acceptsStack stMid.stack = true := by
        rw [← hEndEq] at hAcc
        exact hAcc
      simp only [castToBool_boolToBytes] at hBr
      cases hSel0 : (selVal == 0) with
      | true =>
        -- Branch A: `authorizeMint()` (Mode A)
        left
        simp only [hSel0, ↓reduceIte] at hBr
        -- OP_INPUTINDEX OP_0 OP_NUMEQUALVERIFY
        vm_run hBr
        obtain ⟨x, y, hdx, hdy, hxy, fuel, hBr⟩ := exec_numequalverify hBr
        have hxEq : x = (i : Int) := decodeInt_encodeInt_eq hdx
        simp only [decodeInt_empty, Option.some.injEq] at hdy
        have hi0 : i = 0 := by omega
        subst hi0
        -- OP_0 OP_UTXOTOKENCATEGORY OP_OVER OP_1 OP_CAT OP_EQUALVERIFY
        vm_run hBr
        obtain ⟨_, fuel, _, hBr⟩ := exec_utxo_tokencat_idx decodeInt_empty hBr
        vm_run hBr
        obtain ⟨_, fuel, hBr⟩ := exec_equalverify hBr
        -- OP_TXOUTPUTCOUNT OP_3 OP_GREATERTHANOREQUAL OP_VERIFY
        vm_run hBr
        have h3eq : ([0x03] : ByteVec) = encodeInt 3 := rfl
        rw [h3eq] at hBr
        vm_run hBr
        obtain ⟨_, fuel, hBr⟩ := exec_verify hBr
        -- OP_0 OP_OUTPUTBYTECODE OP_0 OP_UTXOBYTECODE OP_EQUALVERIFY
        vm_run hBr
        obtain ⟨o0, fuel, ho0, hBr⟩ := exec_output_bytecode_idx decodeInt_empty hBr
        vm_run hBr
        obtain ⟨u0, fuel, hu0, hBr⟩ := exec_utxo_bytecode_idx decodeInt_empty hBr
        have hu0Eq : u0 = u := by rw [hIn] at hu0; injection hu0 with heq; exact heq.symm
        rw [hu0Eq] at hBr
        obtain ⟨ho0ScriptEq, fuel, hBr⟩ := exec_equalverify hBr
        rw [hScript] at ho0ScriptEq
        have ho0Script : o0.script = .mintGuard := enc.scriptInj o0.script .mintGuard ho0ScriptEq
        -- OP_0 OP_OUTPUTTOKENCATEGORY OP_OVER OP_1 OP_CAT OP_EQUALVERIFY
        vm_run hBr
        obtain ⟨o0b, fuel, ho0b, hBr⟩ := exec_output_tokencat_idx decodeInt_empty hBr
        have ho0bEq : o0b = o0 := by rw [ho0] at ho0b; injection ho0b with heq; exact heq.symm
        rw [ho0bEq] at hBr
        vm_run hBr
        obtain ⟨ho0CatEq, fuel, hBr⟩ := exec_equalverify hBr
        have ⟨_, ho0NotMint, ho0NoCat⟩ := encodeTokenCategory_eq_mutable enc o0 sys hSysInj ho0CatEq
        -- OP_1 OP_OUTPUTBYTECODE OP_ROT OP_EQUALVERIFY
        vm_run hBr
        obtain ⟨o1, fuel, ho1, hBr⟩ := exec_output_bytecode_idx decodeInt_one hBr
        vm_run hBr
        obtain ⟨ho1ScriptEq, fuel, hBr⟩ := exec_equalverify hBr
        have ho1Script : o1.script = .minter := enc.scriptInj o1.script .minter ho1ScriptEq
        -- OP_1 OP_OUTPUTTOKENCATEGORY OP_OVER OP_2 OP_CAT OP_EQUALVERIFY
        vm_run hBr
        obtain ⟨o1b, fuel, ho1b, hBr⟩ := exec_output_tokencat_idx decodeInt_one hBr
        have ho1bEq : o1b = o1 := by rw [ho1] at ho1b; injection ho1b with heq; exact heq.symm
        rw [ho1bEq] at hBr
        vm_run hBr
        obtain ⟨ho1CatEq, fuel, hBr⟩ := exec_equalverify hBr
        have ⟨_, _, ho1NoCat⟩ := encodeTokenCategory_eq_minting enc o1 sys hSysInj ho1CatEq
        -- OP_2 OP_OUTPUTBYTECODE OP_ROT OP_EQUALVERIFY
        vm_run hBr
        obtain ⟨o2, fuel, ho2, hBr⟩ := exec_output_bytecode_idx decodeInt_two hBr
        vm_run hBr
        obtain ⟨ho2ScriptEq, fuel, hBr⟩ := exec_equalverify hBr
        have ho2Script : o2.script = .vault := enc.scriptInj o2.script .vault ho2ScriptEq
        -- OP_2 OP_OUTPUTTOKENCATEGORY OP_SWAP OP_1 OP_CAT OP_EQUALVERIFY
        vm_run hBr
        obtain ⟨o2b, fuel, ho2b, hBr⟩ := exec_output_tokencat_idx decodeInt_two hBr
        have ho2bEq : o2b = o2 := by rw [ho2] at ho2b; injection ho2b with heq; exact heq.symm
        rw [ho2bEq] at hBr
        vm_run hBr
        obtain ⟨ho2CatEq, fuel, hBr⟩ := exec_equalverify hBr
        have ⟨_, ho2NotMint, ho2NoCat⟩ := encodeTokenCategory_eq_mutable enc o2 sys hSysInj ho2CatEq
        -- Tail loop `k = 3 .. tx.outputs.length - 1` with `selector :: restUnlock` below
        have hTail := exec_tailClear_block ctx (selector :: restUnlock) [] [] _ _
          [.OP_TXOUTPUTCOUNT, .OP_NUMEQUAL, .OP_NIP] fuel stMid hBr
        refine ⟨rfl, ?_, ?_, ?_, ?_⟩
        · intro o ho; rw [ho0] at ho; injection ho with heq; subst heq
          exact ⟨ho0Script, ho0NotMint, ho0NoCat proof (Ne.symm hDistinct)⟩
        · intro o ho; rw [ho1] at ho; injection ho with heq; subst heq
          exact ⟨ho1Script, ho1NoCat proof (Ne.symm hDistinct)⟩
        · intro o ho; rw [ho2] at ho; injection ho with heq; subst heq
          exact ⟨ho2Script, ho2NotMint, ho2NoCat proof (Ne.symm hDistinct)⟩
        · intro k o hk3 ho
          have hNone := hTail k o hk3 ho
          exact ⟨hasCategory_false_of_token_none sys o hNone,
                 hasCategory_false_of_token_none proof o hNone⟩
      | false =>
        -- Branch B: `preserve()` (Mode B)
        right
        simp only [hSel0, Bool.false_eq_true, ↓reduceIte] at hBr
        -- OP_3 OP_ROLL
        vm_run hBr
        obtain ⟨fuel, hBr⟩ := step_roll decodeInt_three rfl hBr
        -- OP_1 OP_NUMEQUALVERIFY
        vm_run hBr
        obtain ⟨_, _, _, _, _, fuel, hBr⟩ := exec_numequalverify hBr
        -- Remaining ops are verbatim `vaultCompiledOps ++ [.OP_NIP, .OP_NIP]` with `restUnlock` below
        -- (`CLEANSTACK` inside `self_preserve_body_sound` discharges `restUnlock = []`!)
        exact self_preserve_body_sound enc sys tx i u .mintGuard
          [enc.scriptBytes .minter, enc.scriptBytes .vault] restUnlock [] [] _ _ hSysInj hIn hScript
          ⟨fuel, stMid, hBr, hStMidAcc⟩

/-! ### End-to-End Bytecode → Unbounded Protocol Theorems (0 Z3 Trust, 0 `sorryAx`) -/

/--
  Direct bytecode-level acceptance predicate for the 4-contract vault protocol:
  Every protocol contract input in `tx.inputs` accepts its **exact `cashc`-compiled flat bytecode**
  for SOME attacker-supplied unlocking stack `unlock : List ByteVec` (prepended by its constructor
  arguments `ctorArgs ++ unlock`) under `CashVmKernel.EvalAccepts` with BCH `CLEANSTACK` validity.
-/
def AllBytecodeAccepts (enc : TxEncoding) (sys proof : Category) (tx : Tx) : Prop :=
  ∀ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u →
    match u.script with
    | .mintGuard =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx mintGuardCompiledOps
          ([enc.catBytes sys, enc.scriptBytes .minter, enc.scriptBytes .vault] ++ unlock)
    | .minter =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx minterCompiledOps
          ([enc.catBytes sys, enc.scriptBytes .mintGuard, enc.scriptBytes .vault] ++ unlock)
    | .vault =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx vaultCompiledOps ([enc.catBytes sys] ++ unlock)
    | .proof =>
      ∃ unlock : List ByteVec,
        EvalAccepts enc tx idx proofCompiledOps ([enc.catBytes proof] ++ unlock)
    | .external => True

/-- Bridge theorem: exact compiled bytecode acceptance implies `CashTokensModel.AllContractsAccept`. -/
theorem allBytecodeAccepts_implies_model
    (enc : TxEncoding) (sys proof : Category) (tx : Tx)
    (hDistinct : sys ≠ proof)
    (hSysInj   : enc.catInjectiveAt sys)
    (hAccept   : AllBytecodeAccepts enc sys proof tx) :
    AllContractsAccept sys proof tx := by
  intro idx u hu
  have hRun := hAccept idx u hu
  cases hs : u.script with
  | mintGuard =>
    simp only [hs] at hRun ⊢
    obtain ⟨unlock, hEval⟩ := hRun
    exact mintGuard_bytecode_sound_unbounded enc sys proof tx idx u unlock hDistinct hSysInj hu hs hEval
  | minter =>
    simp only [hs] at hRun ⊢
    obtain ⟨unlock, hEval⟩ := hRun
    exact minter_bytecode_sound_unbounded enc sys proof tx idx u unlock hDistinct hSysInj hu hs hEval
  | vault =>
    simp only [hs] at hRun ⊢
    obtain ⟨unlock, hEval⟩ := hRun
    exact vault_bytecode_sound_unbounded enc sys tx idx u unlock hSysInj hu hs hEval
  | proof =>
    simp only [hs] at hRun ⊢
    obtain ⟨unlock, hEval⟩ := hRun
    exact proof_bytecode_sound_unbounded enc proof tx idx unlock hEval
  | external =>
    simp only [hs]

/--
  **END-TO-END THEOREM 1 (`authority_confinement_from_bytecode_unbounded`)**:
  ZERO Z3 TRUST. ZERO `sorryAx`. UNBOUNDED `∀ n inputs, ∀ m outputs`.
  Directly from exact `cashc`-compiled flat bytecode acceptance (`AllBytecodeAccepts`) +
  CashTokens consensus (`ValidConsensus`) + inductive honesty (`AllInputsHonest`),
  EVERY output holding `sys` authority is locked by `{MintGuard, Minter, Vault}`.
-/
theorem authority_confinement_from_bytecode_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx)
    (hSysInj : enc.catInjectiveAt sys)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : AllBytecodeAccepts enc sys proof tx) :
    ∀ o ∈ tx.outputs, isAuthority sys o = true → isProtocolAuthorityScript o.script :=
  authority_confinement_unbounded sys proof tx hCons hHonest
    (allBytecodeAccepts_implies_model enc sys proof tx hCons.catsDistinct hSysInj hAccept)

/--
  **END-TO-END THEOREM 2 (`single_use_proof_from_bytecode_unbounded`)**:
  ZERO Z3 TRUST. ZERO `sorryAx`. UNBOUNDED `∀ n inputs, ∀ m outputs`.
  Directly from exact `cashc`-compiled flat bytecode acceptance (`AllBytecodeAccepts`),
  whenever a `Proof` input runs, ZERO outputs in `tx.outputs` carry category `proof`.
-/
theorem single_use_proof_from_bytecode_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx)
    (hSysInj : enc.catInjectiveAt sys)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : AllBytecodeAccepts enc sys proof tx)
    (hProof  : ProofRuns tx) :
    ∀ o ∈ tx.outputs, hasCategory proof o = false :=
  single_use_proof_consumed_unbounded sys proof tx hCons hHonest
    (allBytecodeAccepts_implies_model enc sys proof tx hCons.catsDistinct hSysInj hAccept)
    hProof

/--
  **END-TO-END THEOREM 3 (`all_outputs_honest_from_bytecode_unbounded`)**:
  ZERO Z3 TRUST. ZERO `sorryAx`. UNBOUNDED `∀ n inputs, ∀ m outputs`.
  Directly from exact `cashc`-compiled flat bytecode acceptance (`AllBytecodeAccepts`) +
  CashTokens consensus (`ValidConsensus`) + inductive honesty (`AllInputsHonest`),
  ALL 3 conjuncts of `AllOutputsHonest` hold on `tx.outputs` — closing UTXO-set induction
  across chained transactions `tx₁ → tx₂`.
-/
theorem all_outputs_honest_from_bytecode_unbounded
    (enc : TxEncoding) (sys proof : Category) (tx : Tx)
    (hSysInj : enc.catInjectiveAt sys)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : AllBytecodeAccepts enc sys proof tx) :
    AllOutputsHonest sys proof tx :=
  all_outputs_honest_unbounded sys proof tx hCons hHonest
    (allBytecodeAccepts_implies_model enc sys proof tx hCons.catsDistinct hSysInj hAccept)

/-! ### Executable Differential Sanity Checks & Non-Vacuity Proof (Kernel-Checked `rfl`!) -/

private def sampleSys : Category := 1
private def sampleProof : Category := 2

private def uMintGuard : Utxo :=
  { script := .mintGuard, value := 1000,
    token := some { category := sampleSys, ftAmount := 0, nftCap := some .mutable } }

private def uMinter : Utxo :=
  { script := .minter, value := 1000,
    token := some { category := sampleSys, ftAmount := 0, nftCap := some .minting } }

private def uVault : Utxo :=
  { script := .vault, value := 1000,
    token := some { category := sampleSys, ftAmount := 0, nftCap := some .mutable } }

private def uProof : Utxo :=
  { script := .proof, value := 1000,
    token := some { category := sampleProof, ftAmount := 0, nftCap := some .immutable } }

private def uPlain : Utxo :=
  { script := .external, value := 546, token := none }

private def uStolenVault : Utxo :=
  { script := .external, value := 1000,
    token := some { category := sampleSys, ftAmount := 0, nftCap := some .mutable } }

private def uLeakedProof : Utxo :=
  { script := .external, value := 1000,
    token := some { category := sampleProof, ftAmount := 0, nftCap := some .immutable } }

/-- Valid 3-input, 5-output mint + proof-burn transaction (exercises loops over 5 outputs!). -/
def validMintAndProofTx : Tx :=
  { genesisCategory := 99,
    inputs  := [uMintGuard, uMinter, uProof],
    outputs := [uMintGuard, uMinter, uVault, uPlain, uPlain] }

/-- Valid 1-input, 1-output Vault update transaction. -/
def validVaultUpdateTx : Tx :=
  { genesisCategory := 99,
    inputs  := [uVault],
    outputs := [uVault] }

/-- Broken Vault transaction: attempts to steal `sys` authority to an `.external` script. -/
def brokenVaultTheftTx : Tx :=
  { genesisCategory := 99,
    inputs  := [uVault],
    outputs := [uStolenVault] }

/-- Broken Proof transaction: attempts to keep `proof` NFT on trailing output #4. -/
def brokenProofLeakTx : Tx :=
  { genesisCategory := 99,
    inputs  := [uMintGuard, uMinter, uProof],
    outputs := [uMintGuard, uMinter, uVault, uPlain, uLeakedProof] }

/-- Helper returning whether `execFuel` accepts with `CLEANSTACK`. -/
def runAccepts (tx : Tx) (activeIdx : Nat) (ops : List Op) (initStack : List ByteVec) : Bool :=
  match execFuel 500 { enc := canonicalEncoding, tx := tx, activeIdx := activeIdx } ops
          { stack := initStack } with
  | some st => acceptsStack st.stack
  | none    => false

-- Positive differential controls (all 4 contracts ACCEPT valid transactions under `execFuel`!)
theorem diff_vault_accepts_valid :
    runAccepts validVaultUpdateTx 0 vaultCompiledOps [canonicalCatBytes sampleSys] = true := by
  rfl

theorem diff_proof_accepts_valid :
    runAccepts validMintAndProofTx 2 proofCompiledOps [canonicalCatBytes sampleProof] = true := by
  rfl

theorem diff_minter_accepts_valid :
    runAccepts validMintAndProofTx 1 minterCompiledOps
      [canonicalCatBytes sampleSys, canonicalScriptBytes .mintGuard, canonicalScriptBytes .vault] = true := by
  rfl

theorem diff_mintGuard_modeA_accepts_valid :
    runAccepts validMintAndProofTx 0 mintGuardCompiledOps
      [canonicalCatBytes sampleSys, canonicalScriptBytes .minter, canonicalScriptBytes .vault, []] = true := by
  rfl

theorem diff_mintGuard_modeB_accepts_valid :
    runAccepts { genesisCategory := 99, inputs := [uMintGuard], outputs := [uMintGuard] } 0
      mintGuardCompiledOps
      [canonicalCatBytes sampleSys, canonicalScriptBytes .minter, canonicalScriptBytes .vault, [0x01]] = true := by
  rfl

-- Negative differential controls (VM REJECTS broken transactions!)
theorem diff_vault_rejects_theft :
    runAccepts brokenVaultTheftTx 0 vaultCompiledOps [canonicalCatBytes sampleSys] = false := by
  rfl

theorem diff_proof_rejects_trailing_leak :
    runAccepts brokenProofLeakTx 2 proofCompiledOps [canonicalCatBytes sampleProof] = false := by
  rfl

theorem diff_minter_rejects_trailing_token :
    runAccepts brokenProofLeakTx 1 minterCompiledOps
      [canonicalCatBytes sampleSys, canonicalScriptBytes .mintGuard, canonicalScriptBytes .vault] = false := by
  rfl

theorem diff_mintGuard_rejects_trailing_token :
    runAccepts brokenProofLeakTx 0 mintGuardCompiledOps
      [canonicalCatBytes sampleSys, canonicalScriptBytes .minter, canonicalScriptBytes .vault, []] = false := by
  rfl

private theorem evalAccepts_of_runAccepts (tx : Tx) (i : Nat) (ops : List Op) (stk : List ByteVec)
    (h : runAccepts tx i ops stk = true) :
    EvalAccepts canonicalEncoding tx i ops stk := by
  unfold runAccepts at h
  cases he : execFuel 500 { enc := canonicalEncoding, tx := tx, activeIdx := i } ops { stack := stk } with
  | none => simp [he] at h
  | some st =>
    simp only [he] at h
    exact ⟨500, st, he, h⟩

/--
  **Non-Vacuity Witness Theorem**:
  Concretely proves that ALL hypotheses of `authority_confinement_from_bytecode_unbounded` and
  `single_use_proof_from_bytecode_unbounded` are simultaneously satisfied by `validMintAndProofTx`!
-/
theorem nonvacuity_witness_mint_and_proof :
    canonicalEncoding.catInjectiveAt sampleSys ∧
    ValidConsensus sampleSys sampleProof validMintAndProofTx ∧
    AllInputsHonest sampleSys sampleProof validMintAndProofTx ∧
    AllBytecodeAccepts canonicalEncoding sampleSys sampleProof validMintAndProofTx ∧
    ProofRuns validMintAndProofTx := by
  refine ⟨by unfold canonicalEncoding sampleSys; decide, ?_, ?_, ?_, ?_⟩
  · -- ValidConsensus
    refine ⟨by decide, by decide, by decide, ?_, ?_, ?_⟩
    · intro cat _ ⟨o, ho, hm⟩
      simp only [validMintAndProofTx, List.mem_cons, List.not_mem_nil, or_false] at ho
      rcases ho with rfl | rfl | rfl | rfl | rfl <;> simp [uMintGuard, uMinter, uVault, uPlain, isMinting] at hm
      exact ⟨uMinter, by simp [validMintAndProofTx], by simp [uMinter, isMinting, hm]⟩
    · intro cat _ hNoMint
      have hMinterFalse := hNoMint uMinter (by simp [validMintAndProofTx])
      by_cases hCat : cat = sampleSys
      · subst hCat
        simp [uMinter, isMinting] at hMinterFalse
      · simp only [validMintAndProofTx, countWhere, List.foldl, uMintGuard, uMinter, uVault, uPlain, isAuthority]
        have hNe : (sampleSys == cat) = false := by simp [beq_eq_false_iff_ne, Ne.symm hCat]
        simp [hNe]
    · intro cat _
      simp [validMintAndProofTx, totalFT, uMintGuard, uMinter, uVault, uPlain, uProof]
  · -- AllInputsHonest
    refine ⟨?_, ?_, ?_⟩
    · intro u hu hAuth
      simp only [validMintAndProofTx, List.mem_cons, List.not_mem_nil, or_false] at hu
      rcases hu with rfl | rfl | rfl
      · left; rfl
      · right; left; rfl
      · simp [uProof, isAuthority, sampleSys, sampleProof] at hAuth
    · intro u hu hMint
      simp only [validMintAndProofTx, List.mem_cons, List.not_mem_nil, or_false] at hu
      rcases hu with rfl | rfl | rfl
      · simp [uMintGuard, isMinting] at hMint
      · rfl
      · simp [uProof, isMinting] at hMint
    · intro u hu
      simp only [validMintAndProofTx, List.mem_cons, List.not_mem_nil, or_false] at hu
      rcases hu with rfl | rfl | rfl <;> rfl
  · -- AllBytecodeAccepts
    intro idx u hu
    match idx with
    | 0 =>
      simp only [validMintAndProofTx, List.getElem?_cons_zero, Option.some.injEq] at hu
      subst hu
      exact ⟨[[]], evalAccepts_of_runAccepts _ 0 _ _ diff_mintGuard_modeA_accepts_valid⟩
    | 1 =>
      simp only [validMintAndProofTx, List.getElem?_cons_succ, List.getElem?_cons_zero, Option.some.injEq] at hu
      subst hu
      exact ⟨[], evalAccepts_of_runAccepts _ 1 _ _ diff_minter_accepts_valid⟩
    | 2 =>
      simp only [validMintAndProofTx, List.getElem?_cons_succ, List.getElem?_cons_zero, Option.some.injEq] at hu
      subst hu
      exact ⟨[], evalAccepts_of_runAccepts _ 2 _ _ diff_proof_accepts_valid⟩
    | idx + 3 =>
      simp [validMintAndProofTx] at hu
  · -- ProofRuns
    exact ⟨2, uProof, rfl, rfl⟩

/-! ### Multi-Transaction Unbounded Ledger Induction (`CashTokensLedger` Instantiation) -/

/--
  Project a `CashTokens.TokenData` to a protocol-agnostic `LedgerToken Category`.

  Model scope note:
  - `toLedgerUtxo` erases per-input `outpointTxid`/`outpointVout`/`sequence` metadata because
    none of the 4 vault-protocol contracts inspect outpoints or sequence numbers.
  - `VaultValidBytecodeTx` assumes `ValidConsensus sys proof tx`, i.e., `sys` and `proof` are
    pre-existing non-genesis categories (`sys ≠ tx.genesisCategory`, `proof ≠ tx.genesisCategory`).
-/
def toLedgerToken (td : TokenData) : LedgerToken Category :=
  { category := td.category, ftAmount := td.ftAmount, nftCap := td.nftCap, nftCommitment := td.nftCommitment }

/-- Project a `CashTokens.Utxo` to a protocol-agnostic `LedgerUtxo ScriptKind Category`. -/
def toLedgerUtxo (u : Utxo) : LedgerUtxo ScriptKind Category :=
  { script := u.script, value := u.value, token := u.token.map toLedgerToken }

/-- Project a `CashTokens.Tx` to a protocol-agnostic `LedgerTx ScriptKind Category`. -/
def toLedgerTx (tx : Tx) : LedgerTx ScriptKind Category :=
  { inputs := tx.inputs.map toLedgerUtxo, outputs := tx.outputs.map toLedgerUtxo }

/-- Capability predicate for CashTokens authority (`mutable` or `minting`). -/
def isAuthorityCap (cap : Capability) : Prop :=
  cap = .mutable ∨ cap = .minting

/-- Capability predicate for CashTokens minting capability. -/
def isMintingCap (cap : Capability) : Prop :=
  cap = .minting

/--
  Inductive UTXO safety policy for the 4-contract vault protocol:
  1. Every UTXO holding `sys` authority (`mutable` or `minting`) is locked by `{MintGuard, Minter, Vault}`.
  2. Only `.minter` UTXOs may hold `sys` minting capability.
  3. No UTXO holds `proof` minting capability.
-/
def vaultHonestyPolicy (sys proof : Category) : SystemPolicy ScriptKind Category := fun u =>
  (HoldsPrivileged sys isAuthorityCap u → isProtocolAuthorityScript u.script) ∧
  (HoldsPrivileged sys isMintingCap u → u.script = .minter) ∧
  (¬ HoldsPrivileged proof isMintingCap u)

/--
  Valid bytecode-level transaction step for the 4-contract vault protocol:
  There exists a CashTokens transaction `tx : Tx` projecting to `ltx` that satisfies
  CashTokens consensus (`ValidConsensus`) AND accepts all 4 real `cashc`-compiled flat bytecodes
  (`AllBytecodeAccepts`, with universal attacker unlocking stacks `∃ unlock : List ByteVec`).
-/
def VaultValidBytecodeTx (enc : TxEncoding) (sys proof : Category)
    (ltx : LedgerTx ScriptKind Category) : Prop :=
  ∃ tx : Tx, toLedgerTx tx = ltx ∧ ValidConsensus sys proof tx ∧ AllBytecodeAccepts enc sys proof tx

private theorem holdsAuthority_of_isAuthority (cat : Category) (u : Utxo)
    (h : isAuthority cat u = true) :
    HoldsPrivileged cat isAuthorityCap (toLedgerUtxo u) := by
  unfold isAuthority at h
  cases ht : u.token with
  | none => simp [ht] at h
  | some td =>
    simp only [ht] at h
    cases hc : td.nftCap with
    | none => simp [hc] at h
    | some cap =>
      cases cap with
      | immutable => simp [hc] at h
      | mutable =>
        simp only [hc, Bool.and_true, beq_iff_eq] at h
        exact ⟨toLedgerToken td, by simp [toLedgerUtxo, ht], h, .mutable, by simp [toLedgerToken, hc], Or.inl rfl⟩
      | minting =>
        simp only [hc, Bool.and_true, beq_iff_eq] at h
        exact ⟨toLedgerToken td, by simp [toLedgerUtxo, ht], h, .minting, by simp [toLedgerToken, hc], Or.inr rfl⟩

private theorem holdsMinting_of_isMinting (cat : Category) (u : Utxo)
    (h : isMinting cat u = true) :
    HoldsPrivileged cat isMintingCap (toLedgerUtxo u) := by
  unfold isMinting at h
  cases ht : u.token with
  | none => simp [ht] at h
  | some td =>
    simp only [ht, Bool.and_eq_true, beq_iff_eq] at h
    exact ⟨toLedgerToken td, by simp [toLedgerUtxo, ht], h.1, .minting, by simp [toLedgerToken, h.2], rfl⟩

private theorem isAuthority_of_holdsAuthority (cat : Category) (u : Utxo)
    (h : HoldsPrivileged cat isAuthorityCap (toLedgerUtxo u)) :
    isAuthority cat u = true := by
  obtain ⟨ltd, hTok, hCat, cap, hCap, hPred⟩ := h
  cases ht : u.token with
  | none => simp [toLedgerUtxo, ht] at hTok
  | some td =>
    simp only [toLedgerUtxo, ht, Option.map_some, Option.some.injEq] at hTok
    subst hTok
    simp only [toLedgerToken] at hCat hCap
    rcases hPred with rfl | rfl <;> simp [isAuthority, ht, hCat, hCap]

private theorem isMinting_of_holdsMinting (cat : Category) (u : Utxo)
    (h : HoldsPrivileged cat isMintingCap (toLedgerUtxo u)) :
    isMinting cat u = true := by
  obtain ⟨ltd, hTok, hCat, cap, hCap, hPred⟩ := h
  cases ht : u.token with
  | none => simp [toLedgerUtxo, ht] at hTok
  | some td =>
    simp only [toLedgerUtxo, ht, Option.map_some, Option.some.injEq] at hTok
    subst hTok
    simp only [toLedgerToken] at hCat hCap
    subst hPred
    simp [isMinting, ht, hCat, hCap]

/-- Single-transaction inductive step bridging `AllBytecodeAccepts` to `CashTokensLedger`. -/
theorem vault_bytecode_single_tx_inductive
    (enc : TxEncoding) (sys proof : Category)
    (hSysInj : enc.catInjectiveAt sys) :
    ∀ ltx : LedgerTx ScriptKind Category,
      AllSatisfy (vaultHonestyPolicy sys proof) ltx.inputs →
      VaultValidBytecodeTx enc sys proof ltx →
      AllSatisfy (vaultHonestyPolicy sys proof) ltx.outputs := by
  intro ltx hInSat ⟨tx, hProj, hCons, hAccept⟩
  have hHonest : AllInputsHonest sys proof tx := by
    refine ⟨?_, ?_, ?_⟩
    · intro u hu hAuth
      have hMem : toLedgerUtxo u ∈ ltx.inputs := by
        rw [← hProj]; exact List.mem_map_of_mem hu
      exact (hInSat (toLedgerUtxo u) hMem).1 (holdsAuthority_of_isAuthority sys u hAuth)
    · intro u hu hMint
      have hMem : toLedgerUtxo u ∈ ltx.inputs := by
        rw [← hProj]; exact List.mem_map_of_mem hu
      exact (hInSat (toLedgerUtxo u) hMem).2.1 (holdsMinting_of_isMinting sys u hMint)
    · intro u hu
      cases hm : isMinting proof u with
      | false => rfl
      | true =>
        have hMem : toLedgerUtxo u ∈ ltx.inputs := by
          rw [← hProj]; exact List.mem_map_of_mem hu
        exact False.elim ((hInSat (toLedgerUtxo u) hMem).2.2 (holdsMinting_of_isMinting proof u hm))
  have hOutHonest := all_outputs_honest_from_bytecode_unbounded enc sys proof tx hSysInj hCons hHonest hAccept
  intro lo hlo
  rw [← hProj] at hlo
  obtain ⟨o, ho, rfl⟩ := List.mem_map.mp hlo
  refine ⟨?_, ?_, ?_⟩
  · intro hPriv
    exact hOutHonest.sysAuthScripts o ho (isAuthority_of_holdsAuthority sys o hPriv)
  · intro hPriv
    exact hOutHonest.onlyMinterMintsSys o ho (isMinting_of_holdsMinting sys o hPriv)
  · intro hPriv
    have hm := isMinting_of_holdsMinting proof o hPriv
    have hf := hOutHonest.noProofMinter o ho
    rw [hf] at hm
    cases hm

/--
  **MULTI-TX UNBOUNDED THEOREM 1 (`vault_policy_forever`)**:
  Across ANY arbitrary-length chain of valid transactions `txs` executed directly under the
  4 real `cashc`-compiled vault-protocol bytecodes (with universal attacker `∃ unlock : List ByteVec`),
  starting from ANY honest genesis UTXO set, EVERY live UTXO satisfies `vaultHonestyPolicy` forever!
-/
theorem vault_policy_forever
    (enc : TxEncoding) (sys proof : Category)
    (hSysInj : enc.catInjectiveAt sys)
    (txs : List (LedgerTx ScriptKind Category))
    {genesis final : LedgerState ScriptKind Category}
    (hGenesis : AllSatisfy (vaultHonestyPolicy sys proof) genesis)
    (hChain : LedgerChain (VaultValidBytecodeTx enc sys proof) txs genesis final) :
    AllSatisfy (vaultHonestyPolicy sys proof) final :=
  invariant_forever (VaultValidBytecodeTx enc sys proof) (vaultHonestyPolicy sys proof)
    (vault_bytecode_single_tx_inductive enc sys proof hSysInj) txs hGenesis hChain

/--
  **MULTI-TX UNBOUNDED THEOREM 2 (`vault_never_leaks_forever`)**:
  Instantiation of `CashTokensLedger.never_leaks_forever` on the 4 real compiled `.cash` bytecodes:
  NO `sys` authority (`mutable` or `minting`) can EVER appear on an unauthorized script
  (`¬ isProtocolAuthorityScript u.script`) after ANY number of transactions!
-/
theorem vault_never_leaks_forever
    (enc : TxEncoding) (sys proof : Category)
    (hSysInj : enc.catInjectiveAt sys)
    (txs : List (LedgerTx ScriptKind Category))
    {genesis final : LedgerState ScriptKind Category}
    (hGenesis : AllSatisfy (vaultHonestyPolicy sys proof) genesis)
    (hChain : LedgerChain (VaultValidBytecodeTx enc sys proof) txs genesis final) :
    ¬ ∃ u ∈ final, HoldsPrivileged sys isAuthorityCap u ∧ ¬ isProtocolAuthorityScript u.script :=
  no_unauthorized_holder_forever (VaultValidBytecodeTx enc sys proof) (vaultHonestyPolicy sys proof)
    sys isAuthorityCap isProtocolAuthorityScript
    (vault_bytecode_single_tx_inductive enc sys proof hSysInj)
    (fun _ hP hPriv => hP.1 hPriv)
    txs hGenesis hChain

/--
  **MULTI-TX UNBOUNDED THEOREM 3 (`vault_minter_cap_never_leaks_forever`)**:
  NO `sys` minting capability can EVER appear on any non-`.minter` script across ANY
  arbitrary-length transaction chain `txs`!
-/
theorem vault_minter_cap_never_leaks_forever
    (enc : TxEncoding) (sys proof : Category)
    (hSysInj : enc.catInjectiveAt sys)
    (txs : List (LedgerTx ScriptKind Category))
    {genesis final : LedgerState ScriptKind Category}
    (hGenesis : AllSatisfy (vaultHonestyPolicy sys proof) genesis)
    (hChain : LedgerChain (VaultValidBytecodeTx enc sys proof) txs genesis final) :
    ¬ ∃ u ∈ final, HoldsPrivileged sys isMintingCap u ∧ u.script ≠ .minter :=
  no_unauthorized_holder_forever (VaultValidBytecodeTx enc sys proof) (vaultHonestyPolicy sys proof)
    sys isMintingCap (fun s => s = .minter)
    (vault_bytecode_single_tx_inductive enc sys proof hSysInj)
    (fun _ hP hPriv => hP.2.1 hPriv)
    txs hGenesis hChain

/--
  **Multi-Transaction `LedgerChain` Non-Vacuity Witness (length ≥ 2)**:
  Concretely constructs a 2-transaction ledger chain (`validMintAndProofTx` followed by
  `validVaultUpdateTx`) over `canonicalEncoding`, proving that `AllSatisfy (vaultHonestyPolicy ...)`
  on `genesis` and `LedgerChain (VaultValidBytecodeTx ...)` are simultaneously satisfiable for
  non-trivial multi-transaction chains (`txs.length ≥ 2`).
-/
theorem nonvacuity_witness_ledger_chain_len2 :
    ∃ (txs : List (LedgerTx ScriptKind Category))
      (genesis final : LedgerState ScriptKind Category),
      txs.length ≥ 2 ∧
      AllSatisfy (vaultHonestyPolicy sampleSys sampleProof) genesis ∧
      LedgerChain (VaultValidBytecodeTx canonicalEncoding sampleSys sampleProof) txs genesis final := by
  let g0 : LedgerState ScriptKind Category :=
    [toLedgerUtxo uMintGuard, toLedgerUtxo uMinter, toLedgerUtxo uProof]
  let s1 : LedgerState ScriptKind Category :=
    [toLedgerUtxo uMintGuard, toLedgerUtxo uMinter, toLedgerUtxo uVault,
     toLedgerUtxo uPlain, toLedgerUtxo uPlain]
  let rem2 : LedgerState ScriptKind Category :=
    [toLedgerUtxo uMintGuard, toLedgerUtxo uMinter, toLedgerUtxo uPlain, toLedgerUtxo uPlain]
  let s2 : LedgerState ScriptKind Category := rem2 ++ [toLedgerUtxo uVault]
  obtain ⟨_, hCons1, _, hAcc1, _⟩ := nonvacuity_witness_mint_and_proof
  have hStep1 : LedgerStep (VaultValidBytecodeTx canonicalEncoding sampleSys sampleProof)
      (toLedgerTx validMintAndProofTx) g0 s1 := by
    refine ⟨⟨validMintAndProofTx, rfl, hCons1, hAcc1⟩, [], ?_, rfl⟩
    exact Spends.cons (RemoveOne.head _)
      (Spends.cons (RemoveOne.head _)
        (Spends.cons (RemoveOne.head _) (Spends.nil [])))
  have hCons2 : ValidConsensus sampleSys sampleProof validVaultUpdateTx := by
    refine ⟨by decide, by decide, by decide, ?_, ?_, ?_⟩
    · intro cat _ ⟨o, ho, hm⟩
      simp only [validVaultUpdateTx, List.mem_cons, List.not_mem_nil, or_false] at ho
      subst ho
      simp [uVault, isMinting] at hm
    · intro cat _ _
      simp [validVaultUpdateTx, countWhere, List.foldl]
    · intro cat _
      simp [validVaultUpdateTx, totalFT, uVault]
  have hAcc2 : AllBytecodeAccepts canonicalEncoding sampleSys sampleProof validVaultUpdateTx := by
    intro idx u hu
    match idx with
    | 0 =>
      simp only [validVaultUpdateTx, List.getElem?_cons_zero, Option.some.injEq] at hu
      subst hu
      exact ⟨[], evalAccepts_of_runAccepts _ 0 _ _ diff_vault_accepts_valid⟩
    | idx + 1 =>
      simp [validVaultUpdateTx] at hu
  have hStep2 : LedgerStep (VaultValidBytecodeTx canonicalEncoding sampleSys sampleProof)
      (toLedgerTx validVaultUpdateTx) s1 s2 := by
    refine ⟨⟨validVaultUpdateTx, rfl, hCons2, hAcc2⟩, rem2, ?_, rfl⟩
    exact Spends.cons
      (RemoveOne.tail _ (RemoveOne.tail _ (RemoveOne.head _)))
      (Spends.nil rem2)
  have hGenesis : AllSatisfy (vaultHonestyPolicy sampleSys sampleProof) g0 := by
    intro u hu
    simp only [g0, List.mem_cons, List.not_mem_nil, or_false] at hu
    rcases hu with rfl | rfl | rfl
    · refine ⟨fun _ => Or.inl rfl, fun h => ?_, fun h => ?_⟩
      · obtain ⟨td, ht, _, cap, hc, hp⟩ := h
        simp only [toLedgerUtxo, uMintGuard, Option.map_some, Option.some.injEq] at ht
        subst ht; simp only [toLedgerToken] at hc; subst hp; cases hc
      · obtain ⟨td, ht, _, cap, hc, hp⟩ := h
        simp only [toLedgerUtxo, uMintGuard, Option.map_some, Option.some.injEq] at ht
        subst ht; simp only [toLedgerToken] at hc; subst hp; cases hc
    · refine ⟨fun _ => Or.inr (Or.inl rfl), fun _ => rfl, fun h => ?_⟩
      obtain ⟨td, ht, hCat, _, _, _⟩ := h
      simp only [toLedgerUtxo, uMinter, Option.map_some, Option.some.injEq] at ht
      subst ht; simp [toLedgerToken, sampleSys, sampleProof] at hCat
    · refine ⟨fun h => ?_, fun h => ?_, fun h => ?_⟩
      · obtain ⟨td, ht, hCat, _, _, _⟩ := h
        simp only [toLedgerUtxo, uProof, Option.map_some, Option.some.injEq] at ht
        subst ht; simp [toLedgerToken, sampleSys, sampleProof] at hCat
      · obtain ⟨td, ht, hCat, _, _, _⟩ := h
        simp only [toLedgerUtxo, uProof, Option.map_some, Option.some.injEq] at ht
        subst ht; simp [toLedgerToken, sampleSys, sampleProof] at hCat
      · obtain ⟨td, ht, _, cap, hc, hp⟩ := h
        simp only [toLedgerUtxo, uProof, Option.map_some, Option.some.injEq] at ht
        subst ht; simp only [toLedgerToken] at hc; subst hp; cases hc
  exact ⟨[toLedgerTx validMintAndProofTx, toLedgerTx validVaultUpdateTx], g0, s2,
    by simp, hGenesis, LedgerChain.cons hStep1 (LedgerChain.cons hStep2 (LedgerChain.nil s2))⟩

/-! ### Axiom Audit (must depend ONLY on standard Lean 4 core axioms — ZERO `sorryAx`, ZERO `Lean.trustCompiler`) -/
#print axioms vault_bytecode_sound_unbounded
#print axioms proof_bytecode_sound_unbounded
#print axioms minter_bytecode_sound_unbounded
#print axioms mintGuard_bytecode_sound_unbounded
#print axioms authority_confinement_from_bytecode_unbounded
#print axioms single_use_proof_from_bytecode_unbounded
#print axioms all_outputs_honest_from_bytecode_unbounded
#print axioms nonvacuity_witness_mint_and_proof
#print axioms vault_policy_forever
#print axioms vault_never_leaks_forever
#print axioms vault_minter_cap_never_leaks_forever
#print axioms nonvacuity_witness_ledger_chain_len2

end CashTokens.BytecodeCert
