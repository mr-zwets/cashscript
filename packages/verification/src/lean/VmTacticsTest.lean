/-
  VmTacticsTest.lean
  Demonstrates `VmTactics.lean` (`vm_step`, `vm_run`, `step_define`, `step_invoke`,
  `step_mul`, `step_div`, `step_begin_until_inv`) on three real BCH_2026_05 bytecode
  theorems with 0 `sorryAx` and standard Lean 4 core axioms only:
    1. `define_invoke_authority_subroutine_sound` (BCH-2026 `OP_DEFINE` + `OP_INVOKE`!)
    2. `mul_div_fee_floor_covenant_sound` (`OP_MUL` + `OP_DIV` ratio covenant!)
    3. `output_value_floor_loop_sound` (unbounded `OP_BEGIN..OP_UNTIL` via `step_begin_until_inv`!)
-/

import CashTokensModel
import CashVmKernel
import VmTactics

namespace CashTokens.VM.TacticsTest

open CashTokens
open CashTokens.VM
open CashTokens.VM.Tactics

/-! ### Theorem 1: BCH-2026 `OP_DEFINE` + `OP_INVOKE` Reusable Authority-Check Subroutine -/

/-- Reusable BCH-2026 subroutine body: `<expectedCat32> <actualCat33> → ()` checking `actual == expected ++ [0x01]`. -/
def checkMutableTagOps : List Op :=
  [.OP_1, .OP_CAT, .OP_EQUALVERIFY]

/-- Exact BCH-2026 wire bytes for `checkMutableTagOps` (`0x51 0x7e 0x88`). -/
def checkMutableTagBytes : ByteVec :=
  encodeScript checkMutableTagOps

theorem decode_checkMutableTagBytes :
    decodeScript checkMutableTagBytes = some checkMutableTagOps := rfl

/--
  BCH-2026 covenant using `OP_DEFINE` + two `OP_INVOKE` calls:
  Initial stack: `enc.catBytes sys :: unlock`.
  Defines function `0x00` = `checkMutableTagOps`, invokes it to verify `tx.inputs[i]` holds
  `sys` mutable authority, and invokes it again to verify `tx.outputs[i]` holds `sys` mutable
  authority.
-/
def defineInvokeAuthorityOps : List Op :=
  [ .OP_PUSHBYTES checkMutableTagBytes, .OP_0, .OP_DEFINE,
    -- Check input[i] token category via OP_INVOKE 0x00
    .OP_DUP, .OP_INPUTINDEX, .OP_UTXOTOKENCATEGORY, .OP_SWAP, .OP_0, .OP_INVOKE,
    -- Check output[i] token category via OP_INVOKE 0x00
    .OP_INPUTINDEX, .OP_OUTPUTTOKENCATEGORY, .OP_SWAP, .OP_0, .OP_INVOKE,
    .OP_1 ]

theorem define_invoke_authority_subroutine_sound
    (enc : TxEncoding) (sys : Category) (tx : Tx) (i : Nat) (unlock : List ByteVec)
    (hSysInj : enc.catInjectiveAt sys)
    (hAccept : EvalAccepts enc tx i defineInvokeAuthorityOps (enc.catBytes sys :: unlock)) :
    ∃ u o,
      tx.inputs[i]? = some u ∧ isAuthority sys u = true ∧
      tx.outputs[i]? = some o ∧ isAuthority sys o = true := by
  obtain ⟨fuel, stFinal, h, _⟩ := hAccept
  unfold defineInvokeAuthorityOps at h
  -- Define function `[]` = `checkMutableTagBytes`
  vm_run h
  obtain ⟨_, _, _, h⟩ := step_define h
  -- First invocation: inspect `tx.inputs[i]` token category
  vm_run h
  obtain ⟨u, _, hu, h⟩ := step_utxotokencategory h
  vm_run h
  obtain ⟨_, st1, hCall1, h⟩ := step_invoke (by rfl) decode_checkMutableTagBytes h
  unfold checkMutableTagOps at hCall1
  vm_run hCall1
  obtain ⟨huCatEq, _, hCall1⟩ := step_equalverify hCall1
  have hSt1 := execOps_nil hCall1
  subst hSt1
  -- Second invocation: inspect `tx.outputs[i]` token category
  vm_run h
  obtain ⟨o, _, ho, h⟩ := step_outputtokencategory h
  vm_run h
  obtain ⟨_, st2, hCall2, _⟩ := step_invoke (by rfl) decode_checkMutableTagBytes h
  unfold checkMutableTagOps at hCall2
  vm_run hCall2
  obtain ⟨hoCatEq, _, _⟩ := step_equalverify hCall2
  have ⟨huAuth, _, _⟩ := encodeTokenCategory_eq_mutable enc u sys hSysInj huCatEq
  have ⟨hoAuth, _, _⟩ := encodeTokenCategory_eq_mutable enc o sys hSysInj hoCatEq
  exact ⟨u, o, hu, huAuth, ho, hoAuth⟩

/-! ### Theorem 2: `OP_MUL` + `OP_DIV` Fee-Floor Ratio Covenant -/

/-- Bytecode enforcing `tx.outputs[0].value ≥ Int.tdiv (tx.inputs[0].value * 99) 100`. -/
def feeFloorOps : List Op :=
  [ .OP_0, .OP_OUTPUTVALUE,
    .OP_0, .OP_UTXOVALUE,
    .OP_PUSHBYTES (encodeInt 99), .OP_MUL,
    .OP_PUSHBYTES (encodeInt 100), .OP_DIV,
    .OP_GREATERTHANOREQUAL, .OP_VERIFY,
    .OP_1 ]

theorem mul_div_fee_floor_covenant_sound
    (enc : TxEncoding) (tx : Tx) (i : Nat) (unlock : List ByteVec)
    (hAccept : EvalAccepts enc tx i feeFloorOps unlock) :
    ∃ u o,
      tx.inputs[0]? = some u ∧
      tx.outputs[0]? = some o ∧
      (o.value : Int) ≥ Int.tdiv ((u.value : Int) * 99) 100 := by
  obtain ⟨fuel, stFinal, h, _⟩ := hAccept
  unfold feeFloorOps at h
  vm_run h
  have h0 : ([] : ByteVec) = encodeInt 0 := rfl
  rw [h0] at h
  obtain ⟨o, _, ho, h⟩ := step_outputvalue h
  vm_run h
  rw [h0] at h
  obtain ⟨u, _, hu, h⟩ := step_utxovalue h
  vm_run h
  obtain ⟨_, _, h⟩ := step_div h
  vm_run h
  obtain ⟨hGe, _, _⟩ := step_verify h
  simp only [castToBool_boolToBytes, decide_eq_true_eq] at hGe
  exact ⟨u, o, hu, ho, hGe⟩

/-! ### Theorem 3: Unbounded `OP_BEGIN..OP_UNTIL` Value-Floor Loop via `step_begin_until_inv` -/

/-- Loop body checking `tx.outputs[k].value ≥ minVal` for `k = 0 .. tx.outputs.length - 1`. -/
def valueFloorLoopBody : List Op :=
  [ .OP_DUP, .OP_OUTPUTVALUE, .OP_2, .OP_PICK, .OP_GREATERTHANOREQUAL, .OP_VERIFY,
    .OP_1ADD, .OP_DUP, .OP_TXOUTPUTCOUNT, .OP_GREATERTHANOREQUAL ]

/-- Complete script for non-empty output sets (`tx.outputs.length > 0`). -/
def valueFloorScript : List Op :=
  [ .OP_0, .OP_BEGIN ] ++ valueFloorLoopBody ++ [ .OP_UNTIL, .OP_DROP, .OP_DROP, .OP_1 ]

theorem output_value_floor_loop_sound
    (enc : TxEncoding) (tx : Tx) (i : Nat) (minVal : Int) (unlock : List ByteVec)
    (hAccept : EvalAccepts enc tx i valueFloorScript (encodeInt minVal :: unlock)) :
    ∀ (k : Nat) (o : Utxo), tx.outputs[k]? = some o → (o.value : Int) ≥ minVal := by
  obtain ⟨fuel, stFinal, h, _⟩ := hAccept
  unfold valueFloorScript at h
  simp only [List.cons_append, List.nil_append] at h
  vm_run h
  have h0 : ([] : ByteVec) = encodeInt 0 := rfl
  rw [h0] at h
  let Inv : VmState → Prop := fun st =>
    ∃ k : Nat,
      st.stack = encodeInt (k : Int) :: encodeInt minVal :: unlock ∧
      ∀ j o, j < k → tx.outputs[j]? = some o → (o.value : Int) ≥ minVal
  let Exit : VmState → Prop := fun st =>
    ∃ k' : Nat,
      k' ≥ tx.outputs.length ∧
      ∀ j o, j < k' → tx.outputs[j]? = some o → (o.value : Int) ≥ minVal
  have hSplit : splitLoop (valueFloorLoopBody ++ [.OP_UNTIL, .OP_DROP, .OP_DROP, .OP_1]) =
      some (valueFloorLoopBody, [.OP_DROP, .OP_DROP, .OP_1]) := rfl
  obtain ⟨_, stLoop, hExit, _⟩ := step_begin_until_inv Inv Exit hSplit
    ⟨0, rfl, fun j _ hj => by omega⟩
    (by
      intro f stCur st1 cond s hInv hBody hSt1
      obtain ⟨k, hStk, hPrev⟩ := hInv
      cases stCur with
      | mk stk alt fns cost depth =>
        dsimp only at hStk
        subst hStk
        unfold valueFloorLoopBody at hBody
        vm_run hBody
        obtain ⟨o, _, ho, hBody⟩ := step_outputvalue hBody
        vm_run hBody
        obtain ⟨_, hBody⟩ := step_pick decodeInt_two rfl hBody
        vm_run hBody
        obtain ⟨hGe, _, hBody⟩ := step_verify hBody
        simp only [castToBool_boolToBytes, decide_eq_true_eq] at hGe
        vm_run hBody
        have hEnd := execOps_nil hBody
        subst hEnd
        dsimp only at hSt1
        injection hSt1 with hC hS
        subst hC; subst hS
        have hCast : ((k : Int) + 1) = ((k + 1 : Nat) : Int) := by omega
        have hAllNext : ∀ j o', j < k + 1 → tx.outputs[j]? = some o' → (o'.value : Int) ≥ minVal := by
          intro j o' hj ho'
          by_cases hjk : j = k
          · subst hjk
            rw [ho] at ho'
            injection ho' with heq
            subst heq
            exact hGe
          · exact hPrev j o' (by omega) ho'
        simp only [castToBool_boolToBytes]
        by_cases hDone : ((k : Int) + 1) ≥ (tx.outputs.length : Int)
        · simp only [decide_eq_true hDone, ↓reduceIte]
          exact ⟨k + 1, by omega, hAllNext⟩
        · simp only [decide_eq_false hDone, Bool.false_eq_true, ↓reduceIte]
          exact ⟨k + 1, by rw [hCast], hAllNext⟩)
    h
  obtain ⟨k', hkGe, hAll⟩ := hExit
  intro k o ho
  have hkLt : k < tx.outputs.length := (List.getElem?_eq_some_iff.mp ho).1
  exact hAll k o (by omega) ho

/-! ### Concrete Kernel-Checked Non-Vacuity Witnesses (`rfl`) -/

private def runAcceptsTest (tx : Tx) (i : Nat) (ops : List Op) (stk : List ByteVec) : Bool :=
  match execFuel 200 { enc := canonicalEncoding, tx := tx, activeIdx := i } ops { stack := stk } with
  | some st => acceptsStack st.stack
  | none    => false

private theorem evalAccepts_of_runAcceptsTest (tx : Tx) (i : Nat) (ops : List Op) (stk : List ByteVec)
    (h : runAcceptsTest tx i ops stk = true) :
    EvalAccepts canonicalEncoding tx i ops stk := by
  unfold runAcceptsTest at h
  cases he : execFuel 200 { enc := canonicalEncoding, tx := tx, activeIdx := i } ops { stack := stk } with
  | none => simp [he] at h
  | some st =>
    simp only [he] at h
    exact ⟨200, st, he, h⟩

private def witnessAuthUtxo : Utxo :=
  { script := .vault, value := 10000,
    token := some { category := 1, ftAmount := 0, nftCap := some .mutable } }

private def witnessFeeOutUtxo : Utxo :=
  { script := .vault, value := 9900,
    token := some { category := 1, ftAmount := 0, nftCap := some .mutable } }

private def witnessTx1 : Tx :=
  { genesisCategory := 99, inputs := [witnessAuthUtxo], outputs := [witnessFeeOutUtxo] }

private def witnessTxLoop : Tx :=
  { genesisCategory := 99, inputs := [witnessAuthUtxo], outputs := [witnessAuthUtxo, witnessFeeOutUtxo] }

private theorem diff_define_invoke_accepts :
    runAcceptsTest witnessTx1 0 defineInvokeAuthorityOps [canonicalCatBytes 1] = true := rfl

private theorem diff_fee_floor_accepts :
    runAcceptsTest witnessTx1 0 feeFloorOps [] = true := rfl

private theorem diff_value_floor_loop_accepts :
    runAcceptsTest witnessTxLoop 0 valueFloorScript [encodeInt 5000] = true := rfl

/-- Non-vacuity witness for `define_invoke_authority_subroutine_sound`. -/
theorem nonvacuity_define_invoke_authority_subroutine :
    canonicalEncoding.catInjectiveAt 1 ∧
    EvalAccepts canonicalEncoding witnessTx1 0 defineInvokeAuthorityOps [canonicalCatBytes 1] :=
  ⟨by unfold canonicalEncoding; decide, evalAccepts_of_runAcceptsTest _ _ _ _ diff_define_invoke_accepts⟩

/-- Non-vacuity witness for `mul_div_fee_floor_covenant_sound`. -/
theorem nonvacuity_mul_div_fee_floor_covenant :
    EvalAccepts canonicalEncoding witnessTx1 0 feeFloorOps [] :=
  evalAccepts_of_runAcceptsTest _ _ _ _ diff_fee_floor_accepts

/-- Non-vacuity witness for `output_value_floor_loop_sound`. -/
theorem nonvacuity_output_value_floor_loop :
    EvalAccepts canonicalEncoding witnessTxLoop 0 valueFloorScript [encodeInt 5000] :=
  evalAccepts_of_runAcceptsTest _ _ _ _ diff_value_floor_loop_accepts

/-! ### Axiom Audit (must depend ONLY on standard Lean 4 core axioms — ZERO `sorryAx`) -/
#print axioms define_invoke_authority_subroutine_sound
#print axioms mul_div_fee_floor_covenant_sound
#print axioms output_value_floor_loop_sound
#print axioms nonvacuity_define_invoke_authority_subroutine
#print axioms nonvacuity_mul_div_fee_floor_covenant
#print axioms nonvacuity_output_value_floor_loop

end CashTokens.VM.TacticsTest
