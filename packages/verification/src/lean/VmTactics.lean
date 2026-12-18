/-
  VmTactics.lean
  Reusable Symbolic Stepping Lemma & Tactic Library for BCH_2026_05 CashVM Proofs
  in Pure Lean 4.20.0 (zero Mathlib, zero `sorry`, zero custom axioms).

  Provides:
  1. Composable symbolic stepping lemmas over `execOps` (`CashTokens.VM.execFuel`):
     `execOps_nil`, `execOps_cons`, `encodeIntChecked_eq`,
     `step_op0`, `step_op1negate`, `step_op1`, `step_op2`, `step_op3`, `step_push`,
     `step_dup`, `step_drop`, `step_2drop`, `step_swap`, `step_over`, `step_rot`, `step_nip`,
     `step_tuck`, `step_pick`, `step_roll`, `step_depth`, `step_toaltstack`, `step_fromaltstack`,
     `step_cat`, `step_split`, `step_size`, `step_reversebytes`, `step_invert`,
     `step_1add`, `step_1sub`, `step_add`, `step_sub`, `step_mul`, `step_div`, `step_mod`,
     `step_equal`, `step_equalverify`, `step_numequalverify`, `step_verify`,
     `step_lessthan`, `step_greaterthan`, `step_lessthanorequal`, `step_greaterthanorequal`,
     `step_not_bool`,
     `step_inputindex`, `step_txinputcount`, `step_txoutputcount`,
     `step_utxovalue`, `step_outputvalue`, `step_utxotokencategory`, `step_outputtokencategory`,
     `step_define`, `step_invoke`, `step_if_true`, `step_if_false`, `step_begin_until_inv`.
  2. Lightweight Lean 4 macro tactics `vm_step` and `vm_run` that automatically step symbolic
     bytecode executions without manually unfolding `stepAtomic` or `execFuel`.
-/

import CashVmKernel

namespace CashTokens.VM.Tactics

open CashTokens
open CashTokens.VM

/-! ### Core `execOps` Lemmas -/

theorem execOps_nil {fuel : Nat} {ctx : EvalCtx} {st stFinal : VmState}
    (h : execOps fuel ctx [] st = some stFinal) : st = stFinal :=
  execFuel_nil_inv h

theorem execOps_cons {fuel : Nat} {ctx : EvalCtx} {op : Op} {rest : List Op}
    {st st' stFinal : VmState}
    (hAtomic : isAtomicOp op)
    (hStep : stepAtomic ctx op st = some st')
    (h : execOps fuel ctx (op :: rest) st = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest st' = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv hAtomic h
  rw [hStep] at h1
  injection h1 with heq
  subst heq
  exact ⟨fuel', h2⟩

/-- Helper: successful `encodeIntChecked n = some res` implies `res = encodeInt n`. -/
theorem encodeIntChecked_eq {n : Int} {res : ByteVec}
    (h : encodeIntChecked n = some res) : res = encodeInt n := by
  unfold encodeIntChecked at h
  dsimp only at h
  split at h
  · cases h
  · exact (Option.some.inj h).symm

/-! ### Push & Stack Manipulation Stepping Lemmas -/

theorem step_op0 {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_0 :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := [] :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_op1negate {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_1NEGATE :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := [0x81] :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 1, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_op1 {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_1 :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := [0x01] :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 1, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_op2 {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_2 :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := [0x02] :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 1, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_op3 {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_3 :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := [0x03] :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 1, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_push {fuel : Nat} {ctx : EvalCtx} {bs : ByteVec} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_PUSHBYTES bs :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    bs.length ≤ maxStackItemSize ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := bs :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + bs.length, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  dsimp only at h1
  split at h1
  · cases h1
  · injection h1 with hst
    subst hst
    exact ⟨by omega, fuel', h2⟩

theorem step_dup {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_DUP :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := a :: a :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + a.length, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_drop {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_DROP :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_2drop {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_2DROP :: rest)
      { stack := a :: b :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_swap {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_SWAP :: rest)
      { stack := a :: b :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := b :: a :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_over {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_OVER :: rest)
      { stack := a :: b :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := b :: a :: b :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + b.length, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_rot {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b c : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_ROT :: rest)
      { stack := a :: b :: c :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := c :: a :: b :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_nip {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_NIP :: rest)
      { stack := a :: b :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := a :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_tuck {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_TUCK :: rest)
      { stack := a :: b :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := a :: b :: a :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + a.length, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_pick {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {nBs x : ByteVec} {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (hDec : decodeInt nBs = some (k : Int))
    (hAt : s[k]? = some x)
    (h : execOps fuel ctx (.OP_PICK :: rest)
      { stack := nBs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := x :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + x.length, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  have hnn : ¬ ((k : Int) < 0) := by omega
  simp only [hDec, hnn, ↓reduceIte, Int.toNat_natCast, hAt, Option.some.injEq] at h1
  subst h1
  exact ⟨fuel', h2⟩

theorem step_roll {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {nBs x : ByteVec} {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (hDec : decodeInt nBs = some (k : Int))
    (hAt : s[k]? = some x)
    (h : execOps fuel ctx (.OP_ROLL :: rest)
      { stack := nBs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := x :: (s.take k ++ s.drop (k + 1)), altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + x.length + k, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  have hnn : ¬ ((k : Int) < 0) := by omega
  simp only [hDec, hnn, ↓reduceIte, Int.toNat_natCast, hAt, Option.some.injEq] at h1
  subst h1
  exact ⟨fuel', h2⟩

theorem step_depth {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_DEPTH :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (s.length : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (encodeInt (s.length : Int)).length, controlDepth := depth } =
      some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_toaltstack {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_TOALTSTACK :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := s, altstack := a :: alt, fnTable := fns,
        opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_fromaltstack {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_FROMALTSTACK :: rest)
      { stack := s, altstack := a :: alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := a :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + a.length, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

/-! ### Splice & Bytes Stepping Lemmas -/

theorem step_cat {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_CAT :: rest)
      { stack := b :: a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    (a ++ b).length ≤ maxStackItemSize ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := (a ++ b) :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (a ++ b).length, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  dsimp only at h1
  split at h1
  · cases h1
  · injection h1 with hst
    subst hst
    exact ⟨by omega, fuel', h2⟩

theorem step_split {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {posBs bs : ByteVec} {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (hDec : decodeInt posBs = some (k : Int))
    (h : execOps fuel ctx (.OP_SPLIT :: rest)
      { stack := posBs :: bs :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    k ≤ bs.length ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := bs.drop k :: bs.take k :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + bs.length, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  simp only [hDec, Int.toNat_natCast] at h1
  by_cases hlen : k ≤ bs.length
  · have hcond : (decide ((k : Int) < 0) || decide (k > bs.length)) = false := by
      simp only [Bool.or_eq_false_iff, decide_eq_false_iff_not]; omega
    simp only [hcond, Bool.false_eq_true, ↓reduceIte, Option.some.injEq] at h1
    subst h1
    exact ⟨hlen, fuel', h2⟩
  · have hcond : (decide ((k : Int) < 0) || decide (k > bs.length)) = true := by
      simp only [Bool.or_eq_true, decide_eq_true_eq]; right; omega
    simp only [hcond, ↓reduceIte] at h1
    cases h1

theorem step_size {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_SIZE :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (a.length : Int) :: a :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (encodeInt (a.length : Int)).length, controlDepth := depth } =
      some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_reversebytes {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_REVERSEBYTES :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := a.reverse :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + a.length, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_invert {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_INVERT :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := a.map (· ^^^ 0xff) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + a.length, controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

/-! ### Arithmetic, Comparison & Verification Stepping Lemmas -/

theorem step_1add {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {n : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_1ADD :: rest)
      { stack := encodeInt n :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (n + 1) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 2 * (encodeInt (n + 1)).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt n) with
  | none => simp [hd] at h1
  | some x =>
    have hx : x = n := decodeInt_encodeInt_eq hd
    subst hx
    simp only [hd] at h1
    cases hEnc : encodeIntChecked (x + 1) with
    | none => simp [hEnc] at h1
    | some res =>
      have hres := encodeIntChecked_eq hEnc
      subst hres
      simp only [hEnc, Option.some.injEq] at h1
      subst h1
      exact ⟨fuel', h2⟩

theorem step_1sub {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {n : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_1SUB :: rest)
      { stack := encodeInt n :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (n - 1) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 2 * (encodeInt (n - 1)).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt n) with
  | none => simp [hd] at h1
  | some x =>
    have hx : x = n := decodeInt_encodeInt_eq hd
    subst hx
    simp only [hd] at h1
    cases hEnc : encodeIntChecked (x - 1) with
    | none => simp [hEnc] at h1
    | some res =>
      have hres := encodeIntChecked_eq hEnc
      subst hres
      simp only [hEnc, Option.some.injEq] at h1
      subst h1
      exact ⟨fuel', h2⟩

theorem step_add {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_ADD :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (a + b) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 2 * (encodeInt (a + b)).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb] at h1
      cases hEnc : encodeIntChecked (x + y) with
      | none => simp [hEnc] at h1
      | some res =>
        have hres := encodeIntChecked_eq hEnc
        subst hres
        simp only [hEnc, Option.some.injEq] at h1
        subst h1
        exact ⟨fuel', h2⟩

theorem step_sub {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_SUB :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (a - b) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + 2 * (encodeInt (a - b)).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb] at h1
      cases hEnc : encodeIntChecked (x - y) with
      | none => simp [hEnc] at h1
      | some res =>
        have hres := encodeIntChecked_eq hEnc
        subst hres
        simp only [hEnc, Option.some.injEq] at h1
        subst h1
        exact ⟨fuel', h2⟩

theorem step_mul {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_MUL :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (a * b) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (encodeInt a).length * (encodeInt b).length +
                  2 * (encodeInt (a * b)).length,
        controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb] at h1
      cases hEnc : encodeIntChecked (x * y) with
      | none => simp [hEnc] at h1
      | some res =>
        have hres := encodeIntChecked_eq hEnc
        subst hres
        simp only [hEnc, Option.some.injEq] at h1
        subst h1
        exact ⟨fuel', h2⟩

theorem step_div {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_DIV :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    b ≠ 0 ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := encodeInt (Int.tdiv a b) :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeInt a).length * (encodeInt b).length +
                    2 * (encodeInt (Int.tdiv a b)).length,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb] at h1
      cases hy0 : (y == 0) with
      | true => simp [hy0] at h1
      | false =>
        simp only [hy0, Bool.false_eq_true, ↓reduceIte] at h1
        cases hEnc : encodeIntChecked (Int.tdiv x y) with
        | none => simp [hEnc] at h1
        | some res =>
          have hres := encodeIntChecked_eq hEnc
          subst hres
          simp only [hEnc, Option.some.injEq] at h1
          subst h1
          exact ⟨beq_eq_false_iff_ne.mp hy0, fuel', h2⟩

theorem step_mod {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_MOD :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    b ≠ 0 ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := encodeInt (Int.tmod a b) :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeInt a).length * (encodeInt b).length +
                    2 * (encodeInt (Int.tmod a b)).length,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb] at h1
      cases hy0 : (y == 0) with
      | true => simp [hy0] at h1
      | false =>
        simp only [hy0, Bool.false_eq_true, ↓reduceIte] at h1
        cases hEnc : encodeIntChecked (Int.tmod x y) with
        | none => simp [hEnc] at h1
        | some res =>
          have hres := encodeIntChecked_eq hEnc
          subst hres
          simp only [hEnc, Option.some.injEq] at h1
          subst h1
          exact ⟨beq_eq_false_iff_ne.mp hy0, fuel', h2⟩

theorem step_equal {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_EQUAL :: rest)
      { stack := b :: a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := boolToBytes (a == b) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (a == b)).length, controlDepth := depth } =
      some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_equalverify {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_EQUALVERIFY :: rest)
      { stack := b :: a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    a = b ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + 1, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  dsimp only at h1
  cases hEq : (a == b) with
  | false => simp [hEq] at h1
  | true =>
    simp only [hEq, ↓reduceIte, Option.some.injEq] at h1
    subst h1
    exact ⟨beq_iff_eq.mp hEq, fuel', h2⟩

theorem step_numequalverify {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_NUMEQUALVERIFY :: rest)
      { stack := b :: a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ x y : Int, decodeInt a = some x ∧ decodeInt b = some y ∧ x = y ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + 1, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  dsimp only at h1
  cases hda : decodeInt a with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt b with
    | none => simp [hda, hdb] at h1
    | some y =>
      simp only [hda, hdb] at h1
      cases hEq : (x == y) with
      | false => simp [hEq] at h1
      | true =>
        simp only [hEq, ↓reduceIte, Option.some.injEq] at h1
        subst h1
        exact ⟨x, y, rfl, rfl, beq_iff_eq.mp hEq, fuel', h2⟩

theorem step_verify {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_VERIFY :: rest)
      { stack := a :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    castToBool a = true ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  dsimp only at h1
  cases hB : castToBool a with
  | false => simp [hB] at h1
  | true =>
    simp only [hB, ↓reduceIte, Option.some.injEq] at h1
    subst h1
    exact ⟨rfl, fuel', h2⟩

theorem step_lessthan {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_LESSTHAN :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := boolToBytes (decide (a < b)) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (decide (a < b))).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb, Option.some.injEq] at h1
      subst h1
      exact ⟨fuel', h2⟩

theorem step_greaterthan {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_GREATERTHAN :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := boolToBytes (decide (a > b)) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (decide (a > b))).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb, Option.some.injEq] at h1
      subst h1
      exact ⟨fuel', h2⟩

theorem step_lessthanorequal {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_LESSTHANOREQUAL :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := boolToBytes (decide (a ≤ b)) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (decide (a ≤ b))).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb, Option.some.injEq] at h1
      subst h1
      exact ⟨fuel', h2⟩

theorem step_greaterthanorequal {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {a b : Int} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_GREATERTHANOREQUAL :: rest)
      { stack := encodeInt b :: encodeInt a :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := boolToBytes (decide (a ≥ b)) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (decide (a ≥ b))).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hda : decodeInt (encodeInt a) with
  | none => simp [hda] at h1
  | some x =>
    cases hdb : decodeInt (encodeInt b) with
    | none => simp [hda, hdb] at h1
    | some y =>
      have hx := decodeInt_encodeInt_eq hda
      have hy := decodeInt_encodeInt_eq hdb
      subst hx; subst hy
      simp only [hda, hdb, Option.some.injEq] at h1
      subst h1
      exact ⟨fuel', h2⟩

theorem step_not_bool {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {b : Bool} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_NOT :: rest)
      { stack := boolToBytes b :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } =
      some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := boolToBytes (!b) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (boolToBytes (!b)).length, controlDepth := depth } =
      some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases b <;> simp [boolToBytes] at h1 <;> (subst h1; exact ⟨fuel', h2⟩)

/-! ### Introspection Stepping Lemmas -/

theorem step_inputindex {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_INPUTINDEX :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (ctx.activeIdx : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (encodeInt (ctx.activeIdx : Int)).length, controlDepth := depth } =
      some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_txoutputcount {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_TXOUTPUTCOUNT :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (ctx.tx.outputs.length : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (encodeInt (ctx.tx.outputs.length : Int)).length,
        controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_txinputcount {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_TXINPUTCOUNT :: rest)
      { stack := s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel', execOps fuel' ctx rest
      { stack := encodeInt (ctx.tx.inputs.length : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost + baseInstructionCost + (encodeInt (ctx.tx.inputs.length : Int)).length,
        controlDepth := depth } = some stFinal :=
  execOps_cons (by rfl) (by rfl) h

theorem step_utxovalue {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_UTXOVALUE :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ u fuel', ctx.tx.inputs[k]? = some u ∧
      execOps fuel' ctx rest
        { stack := encodeInt (u.value : Int) :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeInt (u.value : Int)).length,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt (k : Int)) with
  | none => simp [hd] at h1
  | some n =>
    have hn := decodeInt_encodeInt_eq hd
    subst hn
    have hnn : ¬ ((k : Int) < 0) := by omega
    simp only [hd, hnn, ↓reduceIte, Int.toNat_natCast] at h1
    cases hu : ctx.tx.inputs[k]? with
    | none => simp [hu] at h1
    | some u =>
      simp only [hu, Option.some.injEq] at h1
      subst h1
      exact ⟨u, fuel', rfl, h2⟩

theorem step_outputvalue {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_OUTPUTVALUE :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ o fuel', ctx.tx.outputs[k]? = some o ∧
      execOps fuel' ctx rest
        { stack := encodeInt (o.value : Int) :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeInt (o.value : Int)).length,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt (k : Int)) with
  | none => simp [hd] at h1
  | some n =>
    have hn := decodeInt_encodeInt_eq hd
    subst hn
    have hnn : ¬ ((k : Int) < 0) := by omega
    simp only [hd, hnn, ↓reduceIte, Int.toNat_natCast] at h1
    cases ho : ctx.tx.outputs[k]? with
    | none => simp [ho] at h1
    | some o =>
      simp only [ho, Option.some.injEq] at h1
      subst h1
      exact ⟨o, fuel', rfl, h2⟩

theorem step_utxotokencategory {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_UTXOTOKENCATEGORY :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ u fuel', ctx.tx.inputs[k]? = some u ∧
      execOps fuel' ctx rest
        { stack := encodeTokenCategory ctx.enc u :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeTokenCategory ctx.enc u).length,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt (k : Int)) with
  | none => simp [hd] at h1
  | some n =>
    have hn := decodeInt_encodeInt_eq hd
    subst hn
    have hnn : ¬ ((k : Int) < 0) := by omega
    simp only [hd, hnn, ↓reduceIte, Int.toNat_natCast] at h1
    cases hu : ctx.tx.inputs[k]? with
    | none => simp [hu] at h1
    | some u =>
      simp only [hu, Option.some.injEq] at h1
      subst h1
      exact ⟨u, fuel', rfl, h2⟩

theorem step_outputtokencategory {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {k : Nat} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (h : execOps fuel ctx (.OP_OUTPUTTOKENCATEGORY :: rest)
      { stack := encodeInt (k : Int) :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ o fuel', ctx.tx.outputs[k]? = some o ∧
      execOps fuel' ctx rest
        { stack := encodeTokenCategory ctx.enc o :: s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost + (encodeTokenCategory ctx.enc o).length,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  cases hd : decodeInt (encodeInt (k : Int)) with
  | none => simp [hd] at h1
  | some n =>
    have hn := decodeInt_encodeInt_eq hd
    subst hn
    have hnn : ¬ ((k : Int) < 0) := by omega
    simp only [hd, hnn, ↓reduceIte, Int.toNat_natCast] at h1
    cases ho : ctx.tx.outputs[k]? with
    | none => simp [ho] at h1
    | some o =>
      simp only [ho, Option.some.injEq] at h1
      subst h1
      exact ⟨o, fuel', rfl, h2⟩

/-! ### Functions (`OP_DEFINE` / `OP_INVOKE`) & Control-Flow Stepping Lemmas -/

theorem step_define {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {id body : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat}
    {stFinal : VmState}
    (h : execOps fuel ctx (.OP_DEFINE :: rest)
      { stack := id :: body :: s, altstack := alt, fnTable := fns,
        opCost := cost, controlDepth := depth } = some stFinal) :
    id.length ≤ maxFunctionIdLength ∧
    lookupFn fns id = none ∧
      ∃ fuel', execOps fuel' ctx rest
        { stack := s, altstack := alt, fnTable := (id, body) :: fns,
          opCost := cost + baseInstructionCost + body.length, controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', st1, h1, _, h2⟩ := execFuel_atomic_inv (by rfl) h
  unfold stepAtomic at h1
  dsimp only at h1
  split at h1
  · cases h1
  · rename_i hLen
    cases hLk : lookupFn fns id with
    | some _ => simp [hLk] at h1
    | none =>
      simp only [hLk, Option.some.injEq] at h1
      subst h1
      exact ⟨by omega, rfl, fuel', h2⟩

theorem step_invoke {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {id bodyBytes : ByteVec} {bodyOps : List Op}
    {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    (hLookup : lookupFn fns id = some bodyBytes)
    (hDecode : decodeScript bodyBytes = some bodyOps)
    (h : execOps fuel ctx (.OP_INVOKE :: rest)
      { stack := id :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel' st',
      execOps fuel' ctx bodyOps
        { stack := s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost, controlDepth := depth + 1 } = some st' ∧
      execOps fuel' ctx rest { st' with controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', id', s', bBytes, bOps, st', hStk, hLk, hDec, _, hCall, hRest⟩ := execFuel_invoke_inv h
  injection hStk with hId hS
  subst hId; subst hS
  rw [hLookup] at hLk
  injection hLk with hB
  subst hB
  rw [hDecode] at hDec
  injection hDec with hO
  subst hO
  exact ⟨fuel', st', hCall, hRest⟩

theorem step_if_true {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {cond : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    {thenOps elseOps afterOps : List Op} {elseCount thenMax elseMax : Nat}
    (hSplit : splitIfFull rest = some (thenOps, elseOps, elseCount, thenMax, elseMax, afterOps))
    (hCond : castToBool cond = true)
    (h : execOps fuel ctx (.OP_IF :: rest)
      { stack := cond :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel' st',
      execOps fuel' ctx thenOps
        { stack := s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost, controlDepth := depth + 1 } = some st' ∧
      execOps fuel' ctx afterOps
        { st' with
          opCost := st'.opCost + (elseOps.length + elseCount + 1) * baseInstructionCost,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', c', s', st', hStk, _, hBr, hAfter⟩ := execFuel_if_inv hSplit h
  injection hStk with hC hS
  subst hC; subst hS
  simp only [hCond, ↓reduceIte] at hBr hAfter
  exact ⟨fuel', st', hBr, hAfter⟩

theorem step_if_false {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {cond : ByteVec} {s alt : List ByteVec} {fns : List (ByteVec × ByteVec)} {cost depth : Nat} {stFinal : VmState}
    {thenOps elseOps afterOps : List Op} {elseCount thenMax elseMax : Nat}
    (hSplit : splitIfFull rest = some (thenOps, elseOps, elseCount, thenMax, elseMax, afterOps))
    (hCond : castToBool cond = false)
    (h : execOps fuel ctx (.OP_IF :: rest)
      { stack := cond :: s, altstack := alt, fnTable := fns, opCost := cost, controlDepth := depth } = some stFinal) :
    ∃ fuel' st',
      execOps fuel' ctx elseOps
        { stack := s, altstack := alt, fnTable := fns,
          opCost := cost + baseInstructionCost, controlDepth := depth + 1 } = some st' ∧
      execOps fuel' ctx afterOps
        { st' with
          opCost := st'.opCost + (thenOps.length + elseCount + 1) * baseInstructionCost,
          controlDepth := depth } = some stFinal := by
  obtain ⟨fuel', c', s', st', hStk, _, hBr, hAfter⟩ := execFuel_if_inv hSplit h
  injection hStk with hC hS
  subst hC; subst hS
  simp only [hCond, Bool.false_eq_true, ↓reduceIte] at hBr hAfter
  exact ⟨fuel', st', hBr, hAfter⟩

/--
  Compositional `OP_BEGIN ... OP_UNTIL` stepping + Hoare invariant rule:
  Splits the loop body, establishes `Exit` on the loop exit state via `execLoop_invariant`,
  and returns the continuation `execOps fuel' ctx afterOps ... = some stFinal`.
-/
theorem step_begin_until_inv {fuel : Nat} {ctx : EvalCtx} {rest : List Op}
    {bodyOps afterOps : List Op} {st stFinal : VmState}
    (Inv Exit : VmState → Prop)
    (hSplit : splitLoop rest = some (bodyOps, afterOps))
    (hInit : Inv { st with opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 })
    (hStep : ∀ f stCur st1 cond s,
      Inv stCur →
      execOps f ctx bodyOps stCur = some st1 →
      st1.stack = cond :: s →
      if castToBool cond then Exit { st1 with stack := s, opCost := st1.opCost + baseInstructionCost }
      else Inv { st1 with stack := s, opCost := st1.opCost + baseInstructionCost })
    (h : execOps fuel ctx (.OP_BEGIN :: rest) st = some stFinal) :
    ∃ fuel' stLoop,
      Exit stLoop ∧
      execOps fuel' ctx afterOps { stLoop with controlDepth := st.controlDepth } = some stFinal := by
  obtain ⟨fuel', stLoop, _, hLp, hAfter⟩ := execFuel_begin_inv hSplit h
  exact ⟨fuel', stLoop, execLoop_invariant ctx bodyOps Inv Exit hStep fuel' _ stLoop hInit hLp, hAfter⟩

/-! ### Lightweight Symbolic Stepping Tactics (`vm_step`, `vm_run`) -/

/--
  `vm_step h`: Advance one deterministic symbolic opcode in hypothesis
  `h : execOps fuel ctx (op :: rest) st = some stFinal` without manually unfolding `stepAtomic`.
-/
syntax "vm_step " ident : tactic

macro_rules
  | `(tactic| vm_step $h:ident) =>
    let bh : Lean.TSyntax `Lean.binderIdent := ⟨Lean.Syntax.node .none `Lean.binderIdent #[h.raw]⟩
    `(tactic|
      first
      | (have h_s := step_op0 $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_op1negate $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_op1 $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_op2 $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_op3 $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := (step_push $h).2; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_dup $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_drop $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_2drop $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_swap $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_over $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_rot $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_nip $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_tuck $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_depth $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_toaltstack $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_fromaltstack $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := (step_cat $h).2; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_size $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_reversebytes $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_invert $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_1add $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_1sub $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_add $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_sub $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_mul $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_equal $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_lessthan $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_greaterthan $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_lessthanorequal $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_greaterthanorequal $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_not_bool $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_inputindex $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_txinputcount $h; clear $h; cases h_s; rename_i _ $bh)
      | (have h_s := step_txoutputcount $h; clear $h; cases h_s; rename_i _ $bh))

/-- `vm_run h`: Repeatedly apply `vm_step h` across consecutive deterministic opcodes. -/
syntax "vm_run " ident : tactic

macro_rules
  | `(tactic| vm_run $h) => `(tactic| repeat vm_step $h)

end CashTokens.VM.Tactics
