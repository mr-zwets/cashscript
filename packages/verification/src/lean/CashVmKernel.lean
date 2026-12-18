/-
  CashVmKernel.lean
  Pure Lean 4.20.0 (zero Mathlib, zero external deps) consensus-faithful BCH_2026_05
  CashVM evaluator over `CashTokensModel.Tx`.

  Features:
  - Exact Bitcoin Cash minimal little-endian sign-magnitude ScriptNum encoding/decoding
    (`encodeInt`, `decodeInt`) with machine-checked round-trip theorem `decodeInt_encodeInt`
    for ALL unbounded integers `n : Int` (structurally recursive so concrete values reduce by `rfl`).
  - Exact Bitcoin Cash `castToBool` (including negative zero `0x80` and multi-byte zero).
  - Parameterized injective `TxEncoding` (32-byte CashTokens categories + locking scripts)
    plus an executable `canonicalEncoding` for concrete `#eval` / `decide` differential checks.
  - Exact CHIP-2022-02 `OP_UTXOTOKENCATEGORY` / `OP_OUTPUTTOKENCATEGORY` byte serialization
    (`32` bytes for FT-only / immutable NFT; `33` bytes with `0x01` mutable / `0x02` minting;
    empty `[]` for no token).
  - Direct flat-bytecode operational semantics (`execFuel` / `execLoop`) on `List Op`,
    including `OP_IF`/`OP_NOTIF`/`OP_ELSE`/`OP_ENDIF` and `OP_BEGIN`/`OP_UNTIL` loops,
    with BCH `CLEANSTACK` acceptance (`EvalAccepts`).
  - General unbounded Hoare loop-invariant theorem `execLoop_invariant` for `OP_BEGIN..OP_UNTIL`
    and inversion lemmas for clean, compositional bytecode soundness proofs.
-/

import CashTokensModel

namespace CashTokens.VM

abbrev ByteVec := List UInt8

/-- Maximum stack item size in BCH_2026_05 (VM Limits CHIP: 10,000 bytes). -/
def maxStackItemSize : Nat := 10000

/-- Maximum combined memory slots (`stack + altstack + fnTable`) in BCH_2026_05. -/
def maxMemorySlots : Nat := 1000

/-- Maximum unified control & call-stack depth (`OP_IF` / `OP_BEGIN` / `OP_INVOKE`) in BCH_2026_05. -/
def maxControlStackDepth : Nat := 100

/-- Maximum `OP_DEFINE` function identifier byte length in BCH_2026_05. -/
def maxFunctionIdLength : Nat := 7

/-- Base per-instruction operation cost in BCHN / BCH_2026_05 consensus. -/
def baseInstructionCost : Nat := 100

/-! ### BCH Boolean Conversion (`CastToBool`) -/

/--
  Exact Bitcoin Cash `CastToBool`:
  False iff empty or all zero bytes, allowing a final `0x80` negative-zero sign byte.
-/
def castToBool : ByteVec → Bool
  | []        => false
  | [b]       => b != 0x00 && b != 0x80
  | b :: rest => (b != 0x00) || castToBool rest

/-- Canonical BCH boolean byte representation (`true ↦ [0x01]`, `false ↦ []`). -/
def boolToBytes (b : Bool) : ByteVec :=
  if b then [0x01] else []

@[simp] theorem castToBool_boolToBytes (b : Bool) :
    castToBool (boolToBytes b) = b := by
  cases b <;> rfl

/-! ### BCH Minimal Little-Endian Sign-Magnitude ScriptNum (`encodeInt` / `decodeInt`) -/

/-- Structurally recursive little-endian base-256 magnitude encoder (reduces by `rfl`!). -/
def encodePosMagAux : Nat → Nat → ByteVec
  | 0, _     => []
  | fuel + 1, v =>
    if v == 0 then []
    else if v < 256 then [UInt8.ofNat v]
    else UInt8.ofNat (v % 256) :: encodePosMagAux fuel (v / 256)

/-- Little-endian base-256 magnitude encoding of a positive `Nat` (empty for `0`). -/
def encodePosMag (k : Nat) : ByteVec :=
  encodePosMagAux k k

/-- Little-endian base-256 decoding of a byte list into `Nat`. -/
def decodeLeNat : ByteVec → Nat
  | []        => 0
  | b :: rest => b.toNat + 256 * decodeLeNat rest

/-- Encode any unbounded `Int` as a minimal BCH ScriptNum byte vector. -/
def encodeInt (n : Int) : ByteVec :=
  if n == 0 then []
  else if n > 0 then
    let bs := encodePosMag n.toNat
    let last := bs.getLast?.getD 0x00
    if (last &&& 0x80) != 0x00 then bs ++ [0x00] else bs
  else
    let bs := encodePosMag (-n).toNat
    let last := bs.getLast?.getD 0x00
    if (last &&& 0x80) != 0x00 then bs ++ [0x80]
    else bs.dropLast ++ [last ||| 0x80]

/-- Decode a minimal BCH ScriptNum byte vector without length cap (`none` if non-minimal). -/
def decodeIntUnbounded (bs : ByteVec) : Option Int :=
  match bs.reverse with
  | [] => some 0
  | last :: prevs =>
    let low := last &&& 0x7f
    let neg := (last &&& 0x80) != 0x00
    if low == 0x00 then
      match prevs with
      | [] => none
      | prev :: _ =>
        if (prev &&& 0x80) == 0x00 then none
        else
          let mag := decodeLeNat (prevs.reverse ++ [0x00])
          some (if neg then -(mag : Int) else (mag : Int))
    else
      let mag := decodeLeNat (prevs.reverse ++ [low])
      some (if neg then -(mag : Int) else (mag : Int))

/-- Decode a minimal BCH_2026_05 ScriptNum (`none` if > `maxStackItemSize` or non-minimal). -/
def decodeInt (bs : ByteVec) : Option Int :=
  if bs.length > maxStackItemSize then none
  else decodeIntUnbounded bs

/-- Encode an `Int` as a minimal BCH ScriptNum, failing if the result exceeds `maxStackItemSize`. -/
def encodeIntChecked (n : Int) : Option ByteVec :=
  let bs := encodeInt n
  if bs.length > maxStackItemSize then none
  else some bs

/-! ### ScriptNum Round-Trip Proofs (0 sorry, 0 custom axioms) -/

private theorem uint8_toNat_ofNat_mod (n : Nat) : (UInt8.ofNat n).toNat = n % 256 :=
  UInt8.toNat_ofNat'

private theorem encodePosMagAux_ne_nil : ∀ fuel v : Nat, v > 0 → v ≤ fuel → encodePosMagAux fuel v ≠ []
  | 0, _, hv, hle => by omega
  | fuel + 1, v, hv, _ => by
    unfold encodePosMagAux
    have hv0 : (v == 0) = false := by simp; omega
    simp only [hv0, Bool.false_eq_true, ↓reduceIte]
    split <;> simp

private theorem encodePosMagAux_last_ne_zero :
    ∀ fuel v : Nat, (hv : v > 0) → (hle : v ≤ fuel) →
      (encodePosMagAux fuel v).getLast (encodePosMagAux_ne_nil fuel v hv hle) ≠ 0x00
  | 0, _, hv, hle => by omega
  | fuel + 1, v, hv, hle => by
    unfold encodePosMagAux
    have hv0 : (v == 0) = false := by simp; omega
    simp only [hv0, Bool.false_eq_true, ↓reduceIte]
    split
    · rename_i hlt
      simp only [List.getLast_singleton]
      intro heq
      have hto : (UInt8.ofNat v).toNat = (0x00 : UInt8).toNat := congrArg UInt8.toNat heq
      rw [uint8_toNat_ofNat_mod] at hto
      simp only [UInt8.toNat_zero] at hto
      omega
    · rename_i hge
      have hdivPos : v / 256 > 0 := by omega
      have hdivLe : v / 256 ≤ fuel := by omega
      have hne : encodePosMagAux fuel (v / 256) ≠ [] := encodePosMagAux_ne_nil fuel (v / 256) hdivPos hdivLe
      rw [List.getLast_cons hne]
      exact encodePosMagAux_last_ne_zero fuel (v / 256) hdivPos hdivLe

private theorem decodeLeNat_encodePosMagAux : ∀ fuel v : Nat, v ≤ fuel → decodeLeNat (encodePosMagAux fuel v) = v
  | 0, v, hle => by
    have : v = 0 := by omega
    subst this
    rfl
  | fuel + 1, v, hle => by
    unfold encodePosMagAux
    by_cases hv : v = 0
    · subst hv; rfl
    · have hv0 : (v == 0) = false := by simp [hv]
      simp only [hv0, Bool.false_eq_true, ↓reduceIte]
      split
      · rename_i hlt
        simp only [decodeLeNat, uint8_toNat_ofNat_mod]
        omega
      · rename_i hge
        simp only [decodeLeNat, uint8_toNat_ofNat_mod]
        have hdivLe : v / 256 ≤ fuel := by omega
        rw [decodeLeNat_encodePosMagAux fuel (v / 256) hdivLe]
        omega

private theorem encodePosMag_ne_nil (k : Nat) (hk : k > 0) : encodePosMag k ≠ [] :=
  encodePosMagAux_ne_nil k k hk (Nat.le_refl k)

private theorem encodePosMag_last_ne_zero (k : Nat) (hk : k > 0) :
    (encodePosMag k).getLast (encodePosMag_ne_nil k hk) ≠ 0x00 :=
  encodePosMagAux_last_ne_zero k k hk (Nat.le_refl k)

private theorem decodeLeNat_encodePosMag (k : Nat) : decodeLeNat (encodePosMag k) = k :=
  decodeLeNat_encodePosMagAux k k (Nat.le_refl k)

private theorem decodeLeNat_append (xs ys : ByteVec) :
    decodeLeNat (xs ++ ys) = decodeLeNat xs + 256 ^ xs.length * decodeLeNat ys := by
  induction xs with
  | nil => simp [decodeLeNat]
  | cons b bs ih =>
    simp only [List.cons_append, decodeLeNat, List.length_cons, ih]
    rw [Nat.pow_succ]
    have hmul : 256 * (decodeLeNat bs + 256 ^ bs.length * decodeLeNat ys) =
        256 * decodeLeNat bs + 256 ^ bs.length * 256 * decodeLeNat ys := by
      rw [Nat.mul_add]
      congr 1
      rw [← Nat.mul_assoc, Nat.mul_comm 256 (256 ^ bs.length)]
    omega

private theorem list_eq_dropLast_append_getLast {α : Type} (xs : List α) (h : xs ≠ []) :
    xs = xs.dropLast ++ [xs.getLast h] := by
  induction xs with
  | nil => contradiction
  | cons x rest ih =>
    cases rest with
    | nil => rfl
    | cons y ys =>
      have hne : y :: ys ≠ [] := List.cons_ne_nil y ys
      have hsub := ih hne
      simp only [List.dropLast_cons_of_ne_nil hne, List.getLast_cons hne, List.cons_append]
      exact congrArg (x :: ·) hsub

private theorem reverse_append_singleton {α : Type} (xs : List α) (x : α) :
    (xs ++ [x]).reverse = x :: xs.reverse := by
  simp [List.reverse_append]

private theorem uint8_bit_cases (i : Nat) (hi : i < 8) :
    i = 0 ∨ i = 1 ∨ i = 2 ∨ i = 3 ∨ i = 4 ∨ i = 5 ∨ i = 6 ∨ i = 7 := by
  omega

private theorem uint8_low_and_sign (b : UInt8) (h : (b &&& 0x80) = 0x00) :
    (b &&& 0x7f) = b := by
  apply UInt8.eq_of_toBitVec_eq
  have hbv : b.toBitVec &&& (0x80 : BitVec 8) = (0x00 : BitVec 8) := congrArg UInt8.toBitVec h
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  have h7 := congrArg (fun x => x.getLsbD 7) hbv
  simp only [BitVec.getLsbD_and] at h7 ⊢
  rcases uint8_bit_cases i hi with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    simp_all

private theorem uint8_or_sign_low (b : UInt8) (h : (b &&& 0x80) = 0x00) :
    ((b ||| 0x80) &&& 0x7f) = b := by
  apply UInt8.eq_of_toBitVec_eq
  have hbv : b.toBitVec &&& (0x80 : BitVec 8) = (0x00 : BitVec 8) := congrArg UInt8.toBitVec h
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  have h7 := congrArg (fun x => x.getLsbD 7) hbv
  simp only [BitVec.getLsbD_and, BitVec.getLsbD_or] at h7 ⊢
  rcases uint8_bit_cases i hi with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    simp_all

private theorem uint8_or_sign_msb (b : UInt8) :
    ((b ||| 0x80) &&& 0x80) = 0x80 := by
  apply UInt8.eq_of_toBitVec_eq
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  simp only [UInt8.toBitVec_and, UInt8.toBitVec_or, BitVec.getLsbD_and, BitVec.getLsbD_or]
  rcases uint8_bit_cases i hi with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    simp

private theorem decodeIntUnbounded_encodePos (k : Nat) (hk : k > 0) :
    decodeIntUnbounded (encodeInt (k : Int)) = some (k : Int) := by
  have hne : encodePosMag k ≠ [] := encodePosMag_ne_nil k hk
  have hlastNz : (encodePosMag k).getLast hne ≠ 0x00 := encodePosMag_last_ne_zero k hk
  have hdec : decodeLeNat (encodePosMag k) = k := decodeLeNat_encodePosMag k
  have hsplit : encodePosMag k = (encodePosMag k).dropLast ++ [(encodePosMag k).getLast hne] :=
    list_eq_dropLast_append_getLast (encodePosMag k) hne
  have hrev : (encodePosMag k).reverse = (encodePosMag k).getLast hne :: (encodePosMag k).dropLast.reverse := by
    have := congrArg List.reverse hsplit
    simpa [reverse_append_singleton] using this
  have hget : (encodePosMag k).getLast?.getD 0x00 = (encodePosMag k).getLast hne := by
    rw [List.getLast?_eq_some_getLast hne]
    rfl
  have hnz : ((k : Int) == 0) = false := by
    simp only [beq_eq_false_iff_ne]
    omega
  have hpos : (k : Int) > 0 := by omega
  unfold encodeInt
  simp only [hnz, Bool.false_eq_true, ↓reduceIte, hpos, Int.toNat_natCast, hget]
  by_cases hmsb : ((encodePosMag k).getLast hne &&& 0x80) = 0x00
  · have hcond : (((encodePosMag k).getLast hne &&& 0x80) != 0x00) = false := by simp [hmsb]
    simp only [hcond, Bool.false_eq_true, ↓reduceIte]
    unfold decodeIntUnbounded
    rw [hrev]
    have hlow : ((encodePosMag k).getLast hne &&& 0x7f) = (encodePosMag k).getLast hne :=
      uint8_low_and_sign _ hmsb
    have hlowNz : ((encodePosMag k).getLast hne == 0x00) = false := by simp [hlastNz]
    simp only [hlow, hmsb, bne_self_eq_false, hlowNz, Bool.false_eq_true, ↓reduceIte, List.reverse_reverse]
    rw [← hsplit, hdec]
  · have hcond : (((encodePosMag k).getLast hne &&& 0x80) != 0x00) = true := by simp [hmsb]
    simp only [hcond, ↓reduceIte]
    unfold decodeIntUnbounded
    rw [reverse_append_singleton, hrev]
    have hprev : (((encodePosMag k).getLast hne &&& 0x80) == 0x00) = false := by simp [hmsb]
    simp only [show (0x00 &&& 0x7f : UInt8) = 0x00 by decide,
               show (0x00 &&& 0x80 : UInt8) = 0x00 by decide,
               bne_self_eq_false, beq_self_eq_true, ↓reduceIte, hprev, Bool.false_eq_true]
    have hrevBack : ((encodePosMag k).getLast hne :: (encodePosMag k).dropLast.reverse).reverse = encodePosMag k := by
      rw [← hrev, List.reverse_reverse]
    rw [hrevBack, decodeLeNat_append]
    simp [decodeLeNat, hdec]

private theorem decodeIntUnbounded_encodeNeg (k : Nat) (hk : k > 0) :
    decodeIntUnbounded (encodeInt (-(k : Int))) = some (-(k : Int)) := by
  have hne : encodePosMag k ≠ [] := encodePosMag_ne_nil k hk
  have hlastNz : (encodePosMag k).getLast hne ≠ 0x00 := encodePosMag_last_ne_zero k hk
  have hdec : decodeLeNat (encodePosMag k) = k := decodeLeNat_encodePosMag k
  have hsplit : encodePosMag k = (encodePosMag k).dropLast ++ [(encodePosMag k).getLast hne] :=
    list_eq_dropLast_append_getLast (encodePosMag k) hne
  have hrev : (encodePosMag k).reverse = (encodePosMag k).getLast hne :: (encodePosMag k).dropLast.reverse := by
    have := congrArg List.reverse hsplit
    simpa [reverse_append_singleton] using this
  have hget : (encodePosMag k).getLast?.getD 0x00 = (encodePosMag k).getLast hne := by
    rw [List.getLast?_eq_some_getLast hne]
    rfl
  have hnz : ((-(k : Int)) == 0) = false := by
    simp only [beq_eq_false_iff_ne]
    omega
  have hnotpos : ¬ (-(k : Int) > 0) := by omega
  have hnegNat : (-(-(k : Int))).toNat = k := by omega
  unfold encodeInt
  simp only [hnz, Bool.false_eq_true, ↓reduceIte, hnotpos, hnegNat, hget]
  by_cases hmsb : ((encodePosMag k).getLast hne &&& 0x80) = 0x00
  · have hcond : (((encodePosMag k).getLast hne &&& 0x80) != 0x00) = false := by simp [hmsb]
    simp only [hcond, Bool.false_eq_true, ↓reduceIte]
    unfold decodeIntUnbounded
    rw [reverse_append_singleton]
    have hlow : (((encodePosMag k).getLast hne ||| 0x80) &&& 0x7f) = (encodePosMag k).getLast hne :=
      uint8_or_sign_low _ hmsb
    have hsign : (((encodePosMag k).getLast hne ||| 0x80) &&& 0x80) = 0x80 := uint8_or_sign_msb _
    have hlowNz : ((encodePosMag k).getLast hne == 0x00) = false := by simp [hlastNz]
    have hsignT : ((0x80 : UInt8) != 0x00) = true := by decide
    simp only [hlow, hsign, hsignT, hlowNz, Bool.false_eq_true, ↓reduceIte, List.reverse_reverse]
    rw [← hsplit, hdec]
  · have hcond : (((encodePosMag k).getLast hne &&& 0x80) != 0x00) = true := by simp [hmsb]
    simp only [hcond, ↓reduceIte]
    unfold decodeIntUnbounded
    rw [reverse_append_singleton, hrev]
    have hprev : (((encodePosMag k).getLast hne &&& 0x80) == 0x00) = false := by simp [hmsb]
    simp only [show (0x80 &&& 0x7f : UInt8) = 0x00 by decide,
               show (0x80 &&& 0x80 : UInt8) = 0x80 by decide,
               show ((0x80 : UInt8) != 0x00) = true by decide,
               beq_self_eq_true, ↓reduceIte, hprev, Bool.false_eq_true]
    have hrevBack : ((encodePosMag k).getLast hne :: (encodePosMag k).dropLast.reverse).reverse = encodePosMag k := by
      rw [← hrev, List.reverse_reverse]
    rw [hrevBack, decodeLeNat_append]
    simp [decodeLeNat, hdec]

/-- **Unbounded round-trip soundness of BCH ScriptNum**: `decodeIntUnbounded (encodeInt n) = some n` for ALL `n : Int`! -/
@[simp] theorem decodeIntUnbounded_encodeInt (n : Int) : decodeIntUnbounded (encodeInt n) = some n := by
  cases n with
  | ofNat k =>
    cases k with
    | zero => rfl
    | succ m => exact decodeIntUnbounded_encodePos (m + 1) (Nat.succ_pos m)
  | negSucc m =>
    have h : Int.negSucc m = -((m + 1 : Nat) : Int) := by omega
    rw [h]
    exact decodeIntUnbounded_encodeNeg (m + 1) (Nat.succ_pos m)

/-- **VM-bounded round-trip soundness**: whenever `encodeInt n` fits within `maxStackItemSize`, `decodeInt` returns `some n`. -/
theorem decodeInt_encodeInt (n : Int) (h : (encodeInt n).length ≤ maxStackItemSize) :
    decodeInt (encodeInt n) = some n := by
  unfold decodeInt
  have hnot : ¬ ((encodeInt n).length > maxStackItemSize) := by omega
  simp [hnot]

/-- Whenever `decodeInt (encodeInt n)` succeeds (even for arbitrary unbounded `n`), it decodes back to `n`. -/
theorem decodeInt_encodeInt_eq {n x : Int} (h : decodeInt (encodeInt n) = some x) : x = n := by
  unfold decodeInt at h
  split at h
  · cases h
  · rw [decodeIntUnbounded_encodeInt] at h
    exact (Option.some.inj h).symm

@[simp] theorem encodeInt_zero : encodeInt 0 = [] := rfl
@[simp] theorem encodeInt_one : encodeInt 1 = [0x01] := rfl
@[simp] theorem encodeInt_two : encodeInt 2 = [0x02] := rfl
@[simp] theorem encodeInt_three : encodeInt 3 = [0x03] := rfl
@[simp] theorem decodeInt_empty : decodeInt [] = some 0 := rfl
@[simp] theorem decodeInt_one : decodeInt [0x01] = some 1 := rfl
@[simp] theorem decodeInt_two : decodeInt [0x02] = some 2 := rfl
@[simp] theorem decodeInt_three : decodeInt [0x03] = some 3 := rfl
@[simp] theorem decodeInt_32 : decodeInt [0x20] = some 32 := rfl

/-! ### Transaction Byte Encoding (`TxEncoding` & CHIP-2022-02 Token Category) -/

/--
  Abstract encoding of `CashTokensModel` categories (always 32 bytes)
  and locking scripts into BCH byte vectors.
  `catInjectiveAt c` captures valid 32-byte category IDs (e.g. `c < 2^256 - 1` in
  `canonicalEncoding`), ensuring `TxEncoding` is strictly inhabited and non-vacuous.
-/
structure TxEncoding where
  catBytes       : Category → ByteVec
  catLen         : ∀ c, (catBytes c).length = 32
  catInjectiveAt : Category → Prop
  catInj         : ∀ c₁ c₂, catInjectiveAt c₂ → catBytes c₁ = catBytes c₂ → c₁ = c₂
  scriptBytes    : ScriptKind → ByteVec
  scriptInj      : ∀ s₁ s₂, scriptBytes s₁ = scriptBytes s₂ → s₁ = s₂

/-- Exact CHIP-2022-02 `OP_UTXOTOKENCATEGORY` / `OP_OUTPUTTOKENCATEGORY` byte serialization. -/
def encodeTokenCategory (enc : TxEncoding) (u : Utxo) : ByteVec :=
  match u.token with
  | none => []
  | some td =>
    match td.nftCap with
    | none            => enc.catBytes td.category
    | some .immutable => enc.catBytes td.category
    | some .mutable   => enc.catBytes td.category ++ [0x01]
    | some .minting   => enc.catBytes td.category ++ [0x02]

/-- Exact CHIP-2022-02 `OP_UTXOTOKENAMOUNT` / `OP_OUTPUTTOKENAMOUNT` byte serialization. -/
def encodeTokenAmount (u : Utxo) : ByteVec :=
  match u.token with
  | none    => []
  | some td => encodeInt (td.ftAmount : Int)

/-- Exact CHIP-2022-02 `OP_UTXOTOKENCOMMITMENT` / `OP_OUTPUTTOKENCOMMITMENT` byte serialization. -/
def encodeTokenCommitment (u : Utxo) : ByteVec :=
  match u.token with
  | some td =>
    match td.nftCap with
    | some _ => td.nftCommitment
    | none   => []
  | none => []

/-- Minimally encode an arbitrary BCH byte vector as a ScriptNum (`OP_BIN2NUM`). -/
def bin2num (bs : ByteVec) : ByteVec :=
  match bs.reverse with
  | [] => []
  | last :: prevs =>
    let low := last &&& 0x7f
    if low != 0x00 then bs
    else
      let sign := last &&& 0x80
      let stripped := prevs.dropWhile (· == 0x00)
      match stripped with
      | [] => []
      | p :: rest =>
        if (p &&& 0x80) != 0x00 then rest.reverse ++ [p, sign]
        else rest.reverse ++ [p ||| sign]

/-- Pad a minimally-encoded BCH ScriptNum to `size` bytes (`OP_NUM2BIN`). -/
def num2bin (bs : ByteVec) (size : Nat) : Option ByteVec :=
  if size > maxStackItemSize then none
  else
    let m := bin2num bs
    if m.length > size then none
    else if m.length == size then some m
    else
      match m.reverse with
      | [] => some (List.replicate size 0x00)
      | last :: prevs =>
        let sign := last &&& 0x80
        let low := last &&& 0x7f
        let padLen := size - m.length - 1
        some (prevs.reverse ++ [low] ++ List.replicate padLen 0x00 ++ [sign])

/-- Concrete 32-byte little-endian encoder for executable `#eval` / `rfl` differential tests. -/
def natTo32BytesAux : Nat → Nat → ByteVec
  | 0, _     => []
  | n + 1, v => UInt8.ofNat (v % 256) :: natTo32BytesAux n (v / 256)

private theorem natTo32BytesAux_len (n v : Nat) : (natTo32BytesAux n v).length = n := by
  induction n generalizing v with
  | zero => rfl
  | succ m ih => simp [natTo32BytesAux, ih]

private theorem decodeLeNat_natTo32BytesAux (n v : Nat) :
    decodeLeNat (natTo32BytesAux n v) = v % 256 ^ n := by
  induction n generalizing v with
  | zero => simp [natTo32BytesAux, decodeLeNat, Nat.mod_one]
  | succ m ih =>
    simp only [natTo32BytesAux, decodeLeNat, uint8_toNat_ofNat_mod, ih, Nat.mod_mod]
    rw [Nat.pow_succ, Nat.mul_comm (256 ^ m) 256, Nat.mod_mul]

/-- Concrete canonical 32-byte category encoding (injective on all `c < 2^256 - 1`). -/
def canonicalCatBytes (c : Category) : ByteVec :=
  if c < 2 ^ 256 - 1 then natTo32BytesAux 32 c
  else natTo32BytesAux 32 (2 ^ 256 - 1)

private theorem canonicalCatBytes_len (c : Category) : (canonicalCatBytes c).length = 32 := by
  unfold canonicalCatBytes
  split <;> exact natTo32BytesAux_len 32 _

private theorem canonicalCatBytes_inj (c₁ c₂ : Category) (h2 : c₂ < 2 ^ 256 - 1)
    (heq : canonicalCatBytes c₁ = canonicalCatBytes c₂) : c₁ = c₂ := by
  have hdec := congrArg decodeLeNat heq
  unfold canonicalCatBytes at hdec
  have hpow : (256 : Nat) ^ 32 = 2 ^ 256 := by decide
  have hmax : 2 ^ 256 - 1 < 2 ^ 256 := by decide
  have h2lt : c₂ < 2 ^ 256 := Nat.lt_trans h2 hmax
  by_cases h1 : c₁ < 2 ^ 256 - 1
  · simp only [h1, h2, ↓reduceIte, decodeLeNat_natTo32BytesAux, hpow] at hdec
    have h1lt : c₁ < 2 ^ 256 := Nat.lt_trans h1 hmax
    rw [Nat.mod_eq_of_lt h1lt, Nat.mod_eq_of_lt h2lt] at hdec
    exact hdec
  · simp only [h1, h2, ↓reduceIte, decodeLeNat_natTo32BytesAux, hpow] at hdec
    rw [Nat.mod_eq_of_lt hmax, Nat.mod_eq_of_lt h2lt] at hdec
    exact absurd hdec (Nat.ne_of_gt h2)

def canonicalScriptBytes : ScriptKind → ByteVec
  | .mintGuard => [0xaa, 0x20, 0x01]
  | .minter    => [0xaa, 0x20, 0x02]
  | .vault     => [0xaa, 0x20, 0x03]
  | .proof     => [0xaa, 0x20, 0x04]
  | .external  => [0xaa, 0x20, 0x05]

private theorem canonicalScriptBytes_inj (s₁ s₂ : ScriptKind)
    (h : canonicalScriptBytes s₁ = canonicalScriptBytes s₂) : s₁ = s₂ := by
  cases s₁ <;> cases s₂ <;> first | rfl | (simp [canonicalScriptBytes] at h)

/-- Concrete inhabited `TxEncoding` (proves non-vacuity and powers executable tests). -/
def canonicalEncoding : TxEncoding where
  catBytes       := canonicalCatBytes
  catLen         := canonicalCatBytes_len
  catInjectiveAt := fun c => c < 2 ^ 256 - 1
  catInj         := canonicalCatBytes_inj
  scriptBytes    := canonicalScriptBytes
  scriptInj      := canonicalScriptBytes_inj

/-! ### Token Category Byte-Level Inversion Lemmas -/

private theorem append_singleton_inj {α : Type} {xs ys : List α} {a b : α}
    (h : xs ++ [a] = ys ++ [b]) : xs = ys ∧ a = b := by
  have hrev : (xs ++ [a]).reverse = (ys ++ [b]).reverse := congrArg List.reverse h
  simp only [List.reverse_append, List.reverse_cons, List.reverse_nil, List.nil_append,
             List.singleton_append] at hrev
  injection hrev with hab hxy
  exact ⟨by simpa using congrArg List.reverse hxy, hab⟩

theorem encodeTokenCategory_eq_mutable (enc : TxEncoding) (u : Utxo) (cat : Category)
    (hInj : enc.catInjectiveAt cat)
    (h : encodeTokenCategory enc u = enc.catBytes cat ++ [0x01]) :
    isAuthority cat u = true ∧ isMinting cat u = false ∧ ∀ c, c ≠ cat → hasCategory c u = false := by
  unfold encodeTokenCategory at h
  cases ht : u.token with
  | none =>
    simp only [ht] at h
    have hlen := congrArg List.length h
    simp [enc.catLen cat] at hlen
  | some td =>
    simp only [ht] at h
    cases hc : td.nftCap with
    | none =>
      simp only [hc] at h
      have hlen := congrArg List.length h
      simp [enc.catLen td.category, enc.catLen cat] at hlen
    | some cap =>
      simp only [hc] at h
      cases cap with
      | immutable =>
        have hlen := congrArg List.length h
        simp [enc.catLen td.category, enc.catLen cat] at hlen
      | minting =>
        have ⟨_, hbyte⟩ := append_singleton_inj h
        have : (0x02 : UInt8) ≠ 0x01 := by decide
        exact absurd hbyte this
      | mutable =>
        have ⟨hcat, _⟩ := append_singleton_inj h
        have hcatEq : td.category = cat := enc.catInj td.category cat hInj hcat
        refine ⟨by simp [isAuthority, ht, hc, hcatEq], by simp [isMinting, ht, hc], ?_⟩
        intro c hne
        simp [hasCategory, ht, hcatEq, beq_eq_false_iff_ne, Ne.symm hne]

theorem encodeTokenCategory_eq_minting (enc : TxEncoding) (u : Utxo) (cat : Category)
    (hInj : enc.catInjectiveAt cat)
    (h : encodeTokenCategory enc u = enc.catBytes cat ++ [0x02]) :
    isMinting cat u = true ∧ isAuthority cat u = true ∧ ∀ c, c ≠ cat → hasCategory c u = false := by
  unfold encodeTokenCategory at h
  cases ht : u.token with
  | none =>
    simp only [ht] at h
    have hlen := congrArg List.length h
    simp [enc.catLen cat] at hlen
  | some td =>
    simp only [ht] at h
    cases hc : td.nftCap with
    | none =>
      simp only [hc] at h
      have hlen := congrArg List.length h
      simp [enc.catLen td.category, enc.catLen cat] at hlen
    | some cap =>
      simp only [hc] at h
      cases cap with
      | immutable =>
        have hlen := congrArg List.length h
        simp [enc.catLen td.category, enc.catLen cat] at hlen
      | mutable =>
        have ⟨_, hbyte⟩ := append_singleton_inj h
        have : (0x01 : UInt8) ≠ 0x02 := by decide
        exact absurd hbyte this
      | minting =>
        have ⟨hcat, _⟩ := append_singleton_inj h
        have hcatEq : td.category = cat := enc.catInj td.category cat hInj hcat
        refine ⟨by simp [isMinting, ht, hc, hcatEq], by simp [isAuthority, ht, hc, hcatEq], ?_⟩
        intro c hne
        simp [hasCategory, ht, hcatEq, beq_eq_false_iff_ne, Ne.symm hne]

theorem encodeTokenCategory_eq_empty (enc : TxEncoding) (u : Utxo)
    (h : encodeTokenCategory enc u = []) :
    u.token = none := by
  unfold encodeTokenCategory at h
  cases ht : u.token with
  | none => rfl
  | some td =>
    simp only [ht] at h
    cases hc : td.nftCap with
    | none =>
      simp only [hc] at h
      have hlen := congrArg List.length h
      simp [enc.catLen td.category] at hlen
    | some cap =>
      simp only [hc] at h
      cases cap <;>
        (have hlen := congrArg List.length h; simp [enc.catLen td.category] at hlen)

theorem hasCategory_false_of_token_none (cat : Category) (u : Utxo) (h : u.token = none) :
    hasCategory cat u = false := by
  simp [hasCategory, h]

theorem encodeTokenCategory_len_lt_32 (enc : TxEncoding) (u : Utxo)
    (h : (encodeTokenCategory enc u).length < 32) :
    u.token = none := by
  unfold encodeTokenCategory at h
  cases ht : u.token with
  | none => rfl
  | some td =>
    simp only [ht] at h
    cases hc : td.nftCap with
    | none =>
      simp only [hc] at h
      simp [enc.catLen td.category] at h
    | some cap =>
      simp only [hc] at h
      cases cap <;> simp [enc.catLen td.category] at h

theorem encodeTokenCategory_take32_ne (enc : TxEncoding) (u : Utxo) (cat : Category)
    (h : (encodeTokenCategory enc u).take 32 ≠ enc.catBytes cat) :
    hasCategory cat u = false := by
  unfold hasCategory
  cases ht : u.token with
  | none => rfl
  | some td =>
    simp only [beq_eq_false_iff_ne]
    intro hEq
    apply h
    unfold encodeTokenCategory
    simp only [ht, hEq]
    cases td.nftCap with
    | none =>
      dsimp only
      have hlen := enc.catLen cat
      rw [List.take_of_length_le (by omega)]
    | some cap =>
      cases cap with
      | immutable =>
        dsimp only
        have hlen := enc.catLen cat
        rw [List.take_of_length_le (by omega)]
      | mutable =>
        dsimp only
        have hlen := enc.catLen cat
        rw [List.take_append_of_le_length (by omega), List.take_of_length_le (by omega)]
      | minting =>
        dsimp only
        have hlen := enc.catLen cat
        rw [List.take_append_of_le_length (by omega), List.take_of_length_le (by omega)]

/-! ### BCH_2026_05 Flat Opcode Set & Executable Stack Machine -/

/-- Flat Bitcoin Cash (`BCH_2026_05`) bytecode opcodes. -/
inductive Op where
  | OP_0
  | OP_1NEGATE
  | OP_1 | OP_2 | OP_3 | OP_4 | OP_5 | OP_6 | OP_7 | OP_8
  | OP_9 | OP_10 | OP_11 | OP_12 | OP_13 | OP_14 | OP_15 | OP_16
  | OP_PUSHBYTES (bs : ByteVec)
  -- Stack manipulation
  | OP_DUP
  | OP_DROP
  | OP_2DROP
  | OP_SWAP
  | OP_OVER
  | OP_ROT
  | OP_NIP
  | OP_TUCK
  | OP_PICK
  | OP_ROLL
  | OP_DEPTH
  | OP_TOALTSTACK
  | OP_FROMALTSTACK
  -- Splice / bytes
  | OP_CAT
  | OP_SPLIT
  | OP_NUM2BIN
  | OP_BIN2NUM
  | OP_SIZE
  | OP_REVERSEBYTES
  -- Bitwise & shifts (BCH_2026_05)
  | OP_INVERT
  | OP_AND
  | OP_OR
  | OP_XOR
  | OP_LSHIFTNUM
  | OP_RSHIFTNUM
  | OP_LSHIFTBIN
  | OP_RSHIFTBIN
  -- Arithmetic / logic / comparison / verify
  | OP_1ADD
  | OP_1SUB
  | OP_NEGATE
  | OP_ABS
  | OP_ADD
  | OP_SUB
  | OP_MUL
  | OP_DIV
  | OP_MOD
  | OP_MIN
  | OP_MAX
  | OP_WITHIN
  | OP_NOT
  | OP_0NOTEQUAL
  | OP_BOOLAND
  | OP_BOOLOR
  | OP_EQUAL
  | OP_EQUALVERIFY
  | OP_NUMEQUAL
  | OP_NUMEQUALVERIFY
  | OP_NUMNOTEQUAL
  | OP_LESSTHAN
  | OP_GREATERTHAN
  | OP_LESSTHANOREQUAL
  | OP_GREATERTHANOREQUAL
  | OP_VERIFY
  -- Native introspection (CHIP-2021-02 + CHIP-2022-02)
  | OP_INPUTINDEX
  | OP_TXVERSION
  | OP_TXINPUTCOUNT
  | OP_TXOUTPUTCOUNT
  | OP_TXLOCKTIME
  | OP_UTXOVALUE
  | OP_UTXOBYTECODE
  | OP_OUTPOINTTXHASH
  | OP_OUTPOINTINDEX
  | OP_INPUTSEQUENCENUMBER
  | OP_OUTPUTVALUE
  | OP_OUTPUTBYTECODE
  | OP_UTXOTOKENCATEGORY
  | OP_UTXOTOKENCOMMITMENT
  | OP_UTXOTOKENAMOUNT
  | OP_OUTPUTTOKENCATEGORY
  | OP_OUTPUTTOKENCOMMITMENT
  | OP_OUTPUTTOKENAMOUNT
  -- Functions, control flow & loops (BCH_2026_05)
  | OP_DEFINE
  | OP_INVOKE
  | OP_IF
  | OP_NOTIF
  | OP_ELSE
  | OP_ENDIF
  | OP_BEGIN
  | OP_UNTIL
  -- Decoded non-minimal pushes & unsupported/disabled opcodes (valid in untaken IF branches,
  -- rejected if executed in an active branch — matching BCH_2026_05 `OP_INVOKE` semantics)
  | OP_NONMINIMAL_PUSH (bs : ByteVec)
  | OP_UNSUPPORTED (code : UInt8)
  deriving Repr

structure EvalCtx where
  enc       : TxEncoding
  tx        : Tx
  activeIdx : Nat

/-- CashVM stack machine state (head of list = top of stack). -/
structure VmState where
  stack        : List ByteVec
  altstack     : List ByteVec := []
  fnTable      : List (ByteVec × ByteVec) := []
  opCost       : Nat := 0
  controlDepth : Nat := 0
  deriving DecidableEq, Repr

/-- Combined BCH_2026_05 memory slot count (`stack + altstack + fnTable ≤ 1000`). -/
def VmState.memorySlots (st : VmState) : Nat :=
  st.stack.length + st.altstack.length + st.fnTable.length

/-- Look up a function body by exact byte-vector identifier in `fnTable`. -/
def lookupFn (table : List (ByteVec × ByteVec)) (id : ByteVec) : Option ByteVec :=
  match table with
  | [] => none
  | (k, v) :: rest => if k == id then some v else lookupFn rest id

/-- Elementwise byte-vector combiner, failing on mismatched lengths (`OP_AND`/`OP_OR`/`OP_XOR`). -/
def zipBytesWith (f : UInt8 → UInt8 → UInt8) : ByteVec → ByteVec → Option ByteVec
  | [], [] => some []
  | a :: as, b :: bs =>
    match zipBytesWith f as bs with
    | some rest => some (f a b :: rest)
    | none      => none
  | _, _ => none

private def residualLeftShiftAux (bitShift : Nat) : ByteVec → UInt8 × ByteVec
  | [] => (0x00, [])
  | b :: rest =>
    let (carry, shiftedRest) := residualLeftShiftAux bitShift rest
    let shl : UInt8 := UInt8.ofNat ((b.toNat <<< bitShift) % 256)
    let outByte : UInt8 := shl ||| carry
    let nextCarry : UInt8 := UInt8.ofNat (b.toNat >>> (8 - bitShift))
    (nextCarry, outByte :: shiftedRest)

private def residualRightShiftAux (bitShift : Nat) (carry : UInt8) : ByteVec → ByteVec
  | [] => []
  | b :: rest =>
    let shr : UInt8 := UInt8.ofNat (b.toNat >>> bitShift)
    let outByte : UInt8 := shr ||| carry
    let nextCarry : UInt8 := UInt8.ofNat ((b.toNat <<< (8 - bitShift)) % 256)
    outByte :: residualRightShiftAux bitShift nextCarry rest

/-- Exact BCH_2026_05 fixed-length logical left shift (`OP_LSHIFTBIN`). -/
def binaryShiftLeft (src : ByteVec) (bitCount : Nat) : ByteVec :=
  if bitCount == 0 || src.isEmpty then src
  else if bitCount ≥ src.length * 8 then List.replicate src.length 0x00
  else
    let byteShift := bitCount / 8
    let bitShift := bitCount % 8
    let whole := src.drop byteShift ++ List.replicate byteShift 0x00
    if bitShift == 0 then whole
    else (residualLeftShiftAux bitShift whole).2

/-- Exact BCH_2026_05 fixed-length logical right shift (`OP_RSHIFTBIN`). -/
def binaryShiftRight (src : ByteVec) (bitCount : Nat) : ByteVec :=
  if bitCount == 0 || src.isEmpty then src
  else if bitCount ≥ src.length * 8 then List.replicate src.length 0x00
  else
    let byteShift := bitCount / 8
    let bitShift := bitCount % 8
    let whole := List.replicate byteShift 0x00 ++ src.take (src.length - byteShift)
    if bitShift == 0 then whole
    else residualRightShiftAux bitShift 0x00 whole

/-! ### BCH_2026_05 Bytecode Wire Codec (`decodeScript` / `encodeScript`, used by `OP_INVOKE`) -/

private def isMinimalDirectPush (n : Nat) (payload : ByteVec) : Bool :=
  match n, payload with
  | 1, [b] => !(b == 0x81 || (0x01 ≤ b && b ≤ 0x10))
  | _, _   => true

private def decodeSingleOpByte (b : UInt8) : Option Op :=
  match b.toNat with
  | 0x00 => some .OP_0
  | 0x4f => some .OP_1NEGATE
  | 0x51 => some .OP_1  | 0x52 => some .OP_2  | 0x53 => some .OP_3  | 0x54 => some .OP_4
  | 0x55 => some .OP_5  | 0x56 => some .OP_6  | 0x57 => some .OP_7  | 0x58 => some .OP_8
  | 0x59 => some .OP_9  | 0x5a => some .OP_10 | 0x5b => some .OP_11 | 0x5c => some .OP_12
  | 0x5d => some .OP_13 | 0x5e => some .OP_14 | 0x5f => some .OP_15 | 0x60 => some .OP_16
  | 0x63 => some .OP_IF
  | 0x64 => some .OP_NOTIF
  | 0x65 => some .OP_BEGIN
  | 0x66 => some .OP_UNTIL
  | 0x67 => some .OP_ELSE
  | 0x68 => some .OP_ENDIF
  | 0x69 => some .OP_VERIFY
  | 0x6b => some .OP_TOALTSTACK
  | 0x6c => some .OP_FROMALTSTACK
  | 0x6d => some .OP_2DROP
  | 0x74 => some .OP_DEPTH
  | 0x75 => some .OP_DROP
  | 0x76 => some .OP_DUP
  | 0x77 => some .OP_NIP
  | 0x78 => some .OP_OVER
  | 0x79 => some .OP_PICK
  | 0x7a => some .OP_ROLL
  | 0x7b => some .OP_ROT
  | 0x7c => some .OP_SWAP
  | 0x7d => some .OP_TUCK
  | 0x7e => some .OP_CAT
  | 0x7f => some .OP_SPLIT
  | 0x80 => some .OP_NUM2BIN
  | 0x81 => some .OP_BIN2NUM
  | 0x82 => some .OP_SIZE
  | 0x83 => some .OP_INVERT
  | 0x84 => some .OP_AND
  | 0x85 => some .OP_OR
  | 0x86 => some .OP_XOR
  | 0x87 => some .OP_EQUAL
  | 0x88 => some .OP_EQUALVERIFY
  | 0x89 => some .OP_DEFINE
  | 0x8a => some .OP_INVOKE
  | 0x8b => some .OP_1ADD
  | 0x8c => some .OP_1SUB
  | 0x8d => some .OP_LSHIFTNUM
  | 0x8e => some .OP_RSHIFTNUM
  | 0x8f => some .OP_NEGATE
  | 0x90 => some .OP_ABS
  | 0x91 => some .OP_NOT
  | 0x92 => some .OP_0NOTEQUAL
  | 0x93 => some .OP_ADD
  | 0x94 => some .OP_SUB
  | 0x95 => some .OP_MUL
  | 0x96 => some .OP_DIV
  | 0x97 => some .OP_MOD
  | 0x98 => some .OP_LSHIFTBIN
  | 0x99 => some .OP_RSHIFTBIN
  | 0x9a => some .OP_BOOLAND
  | 0x9b => some .OP_BOOLOR
  | 0x9c => some .OP_NUMEQUAL
  | 0x9d => some .OP_NUMEQUALVERIFY
  | 0x9e => some .OP_NUMNOTEQUAL
  | 0x9f => some .OP_LESSTHAN
  | 0xa0 => some .OP_GREATERTHAN
  | 0xa1 => some .OP_LESSTHANOREQUAL
  | 0xa2 => some .OP_GREATERTHANOREQUAL
  | 0xa3 => some .OP_MIN
  | 0xa4 => some .OP_MAX
  | 0xa5 => some .OP_WITHIN
  | 0xbc => some .OP_REVERSEBYTES
  | 0xc0 => some .OP_INPUTINDEX
  | 0xc2 => some .OP_TXVERSION
  | 0xc3 => some .OP_TXINPUTCOUNT
  | 0xc4 => some .OP_TXOUTPUTCOUNT
  | 0xc5 => some .OP_TXLOCKTIME
  | 0xc6 => some .OP_UTXOVALUE
  | 0xc7 => some .OP_UTXOBYTECODE
  | 0xc8 => some .OP_OUTPOINTTXHASH
  | 0xc9 => some .OP_OUTPOINTINDEX
  | 0xcb => some .OP_INPUTSEQUENCENUMBER
  | 0xcc => some .OP_OUTPUTVALUE
  | 0xcd => some .OP_OUTPUTBYTECODE
  | 0xce => some .OP_UTXOTOKENCATEGORY
  | 0xcf => some .OP_UTXOTOKENCOMMITMENT
  | 0xd0 => some .OP_UTXOTOKENAMOUNT
  | 0xd1 => some .OP_OUTPUTTOKENCATEGORY
  | 0xd2 => some .OP_OUTPUTTOKENCOMMITMENT
  | 0xd3 => some .OP_OUTPUTTOKENAMOUNT
  | _    => none

private def decodeScriptAux : Nat → ByteVec → List Op → Option (List Op)
  | _, [], acc => some acc.reverse
  | 0, _ :: _, _ => none
  | fuel + 1, b :: rest, acc =>
    let code := b.toNat
    if 1 ≤ code && code ≤ 75 then
      if rest.length < code then none
      else
        let payload := rest.take code
        let op := if isMinimalDirectPush code payload then .OP_PUSHBYTES payload else .OP_NONMINIMAL_PUSH payload
        decodeScriptAux fuel (rest.drop code) (op :: acc)
    else if code == 0x4c then -- OP_PUSHDATA1
      match rest with
      | lenB :: tail =>
        let n := lenB.toNat
        if tail.length < n || n > maxStackItemSize then none
        else
          let payload := tail.take n
          let op := if n ≤ 75 then .OP_NONMINIMAL_PUSH payload else .OP_PUSHBYTES payload
          decodeScriptAux fuel (tail.drop n) (op :: acc)
      | [] => none
    else if code == 0x4d then -- OP_PUSHDATA2
      match rest with
      | lo :: hi :: tail =>
        let n := lo.toNat + 256 * hi.toNat
        if tail.length < n || n > maxStackItemSize then none
        else
          let payload := tail.take n
          let op := if n ≤ 255 then .OP_NONMINIMAL_PUSH payload else .OP_PUSHBYTES payload
          decodeScriptAux fuel (tail.drop n) (op :: acc)
      | _ => none
    else if code == 0x4e then -- OP_PUSHDATA4
      match rest with
      | b0 :: b1 :: b2 :: b3 :: tail =>
        let n := b0.toNat + 256 * b1.toNat + 65536 * b2.toNat + 16777216 * b3.toNat
        if tail.length < n || n > maxStackItemSize then none
        else
          let payload := tail.take n
          let op := if n ≤ 65535 then .OP_NONMINIMAL_PUSH payload else .OP_PUSHBYTES payload
          decodeScriptAux fuel (tail.drop n) (op :: acc)
      | _ => none
    else
      match decodeSingleOpByte b with
      | some op => decodeScriptAux fuel rest (op :: acc)
      | none    => decodeScriptAux fuel rest (.OP_UNSUPPORTED b :: acc)

/-- Decode raw BCH_2026_05 bytecode bytes into `List Op` (used by `OP_INVOKE`). -/
def decodeScript (bs : ByteVec) : Option (List Op) :=
  decodeScriptAux bs.length bs []

/-- Encode a byte vector as a minimal BCH_2026_05 data push (`OP_0`, `OP_1..16`, `OP_1NEGATE`, `1..75`, `PUSHDATA1/2/4`). -/
def encodePushBytes (bs : ByteVec) : ByteVec :=
  match bs with
  | [] => [0x00]
  | [b] =>
    if b == 0x81 then [0x4f]
    else if 0x01 ≤ b && b ≤ 0x10 then [UInt8.ofNat (0x50 + b.toNat)]
    else [0x01, b]
  | _ =>
    let n := bs.length
    if n ≤ 75 then UInt8.ofNat n :: bs
    else if n ≤ 255 then [0x4c, UInt8.ofNat n] ++ bs
    else if n ≤ 65535 then [0x4d, UInt8.ofNat (n % 256), UInt8.ofNat ((n / 256) % 256)] ++ bs
    else
      [ 0x4e,
        UInt8.ofNat (n % 256),
        UInt8.ofNat ((n / 256) % 256),
        UInt8.ofNat ((n / 65536) % 256),
        UInt8.ofNat ((n / 16777216) % 256) ] ++ bs

/-- Encode a single `Op` into minimal BCH_2026_05 wire bytes. -/
def encodeOp : Op → ByteVec
  | .OP_0            => [0x00]
  | .OP_1NEGATE      => [0x4f]
  | .OP_1            => [0x51] | .OP_2  => [0x52] | .OP_3  => [0x53] | .OP_4  => [0x54]
  | .OP_5            => [0x55] | .OP_6  => [0x56] | .OP_7  => [0x57] | .OP_8  => [0x58]
  | .OP_9            => [0x59] | .OP_10 => [0x5a] | .OP_11 => [0x5b] | .OP_12 => [0x5c]
  | .OP_13           => [0x5d] | .OP_14 => [0x5e] | .OP_15 => [0x5f] | .OP_16 => [0x60]
  | .OP_PUSHBYTES bs => encodePushBytes bs
  | .OP_NONMINIMAL_PUSH bs => encodePushBytes bs
  | .OP_UNSUPPORTED code   => [code]
  | .OP_IF                    => [0x63]
  | .OP_NOTIF                 => [0x64]
  | .OP_BEGIN                 => [0x65]
  | .OP_UNTIL                 => [0x66]
  | .OP_ELSE                  => [0x67]
  | .OP_ENDIF                 => [0x68]
  | .OP_VERIFY                => [0x69]
  | .OP_TOALTSTACK            => [0x6b]
  | .OP_FROMALTSTACK          => [0x6c]
  | .OP_2DROP                 => [0x6d]
  | .OP_DEPTH                 => [0x74]
  | .OP_DROP                  => [0x75]
  | .OP_DUP                   => [0x76]
  | .OP_NIP                   => [0x77]
  | .OP_OVER                  => [0x78]
  | .OP_PICK                  => [0x79]
  | .OP_ROLL                  => [0x7a]
  | .OP_ROT                   => [0x7b]
  | .OP_SWAP                  => [0x7c]
  | .OP_TUCK                  => [0x7d]
  | .OP_CAT                   => [0x7e]
  | .OP_SPLIT                 => [0x7f]
  | .OP_NUM2BIN               => [0x80]
  | .OP_BIN2NUM               => [0x81]
  | .OP_SIZE                  => [0x82]
  | .OP_INVERT                => [0x83]
  | .OP_AND                   => [0x84]
  | .OP_OR                    => [0x85]
  | .OP_XOR                   => [0x86]
  | .OP_EQUAL                 => [0x87]
  | .OP_EQUALVERIFY           => [0x88]
  | .OP_DEFINE                => [0x89]
  | .OP_INVOKE                => [0x8a]
  | .OP_1ADD                  => [0x8b]
  | .OP_1SUB                  => [0x8c]
  | .OP_LSHIFTNUM             => [0x8d]
  | .OP_RSHIFTNUM             => [0x8e]
  | .OP_NEGATE                => [0x8f]
  | .OP_ABS                   => [0x90]
  | .OP_NOT                   => [0x91]
  | .OP_0NOTEQUAL             => [0x92]
  | .OP_ADD                   => [0x93]
  | .OP_SUB                   => [0x94]
  | .OP_MUL                   => [0x95]
  | .OP_DIV                   => [0x96]
  | .OP_MOD                   => [0x97]
  | .OP_LSHIFTBIN             => [0x98]
  | .OP_RSHIFTBIN             => [0x99]
  | .OP_BOOLAND               => [0x9a]
  | .OP_BOOLOR                => [0x9b]
  | .OP_NUMEQUAL              => [0x9c]
  | .OP_NUMEQUALVERIFY        => [0x9d]
  | .OP_NUMNOTEQUAL           => [0x9e]
  | .OP_LESSTHAN              => [0x9f]
  | .OP_GREATERTHAN           => [0xa0]
  | .OP_LESSTHANOREQUAL       => [0xa1]
  | .OP_GREATERTHANOREQUAL    => [0xa2]
  | .OP_MIN                   => [0xa3]
  | .OP_MAX                   => [0xa4]
  | .OP_WITHIN                => [0xa5]
  | .OP_REVERSEBYTES          => [0xbc]
  | .OP_INPUTINDEX            => [0xc0]
  | .OP_TXVERSION             => [0xc2]
  | .OP_TXINPUTCOUNT          => [0xc3]
  | .OP_TXOUTPUTCOUNT         => [0xc4]
  | .OP_TXLOCKTIME            => [0xc5]
  | .OP_UTXOVALUE             => [0xc6]
  | .OP_UTXOBYTECODE          => [0xc7]
  | .OP_OUTPOINTTXHASH        => [0xc8]
  | .OP_OUTPOINTINDEX         => [0xc9]
  | .OP_INPUTSEQUENCENUMBER   => [0xcb]
  | .OP_OUTPUTVALUE           => [0xcc]
  | .OP_OUTPUTBYTECODE        => [0xcd]
  | .OP_UTXOTOKENCATEGORY     => [0xce]
  | .OP_UTXOTOKENCOMMITMENT   => [0xcf]
  | .OP_UTXOTOKENAMOUNT       => [0xd0]
  | .OP_OUTPUTTOKENCATEGORY   => [0xd1]
  | .OP_OUTPUTTOKENCOMMITMENT => [0xd2]
  | .OP_OUTPUTTOKENAMOUNT     => [0xd3]

/-- Encode a flat `List Op` into minimal BCH_2026_05 wire bytes. -/
def encodeScript (ops : List Op) : ByteVec :=
  ops.flatMap encodeOp

/-- Execute one atomic (non-control-flow, non-`OP_INVOKE`) BCH_2026_05 opcode with exact BCHN `opCost`. -/
def stepAtomic (ctx : EvalCtx) (op : Op) (st : VmState) : Option VmState :=
  match op with
  | .OP_0            => some { st with stack := [] :: st.stack, opCost := st.opCost + baseInstructionCost }
  | .OP_1NEGATE      => some { st with stack := [0x81] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_1            => some { st with stack := [0x01] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_2            => some { st with stack := [0x02] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_3            => some { st with stack := [0x03] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_4            => some { st with stack := [0x04] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_5            => some { st with stack := [0x05] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_6            => some { st with stack := [0x06] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_7            => some { st with stack := [0x07] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_8            => some { st with stack := [0x08] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_9            => some { st with stack := [0x09] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_10           => some { st with stack := [0x0a] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_11           => some { st with stack := [0x0b] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_12           => some { st with stack := [0x0c] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_13           => some { st with stack := [0x0d] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_14           => some { st with stack := [0x0e] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_15           => some { st with stack := [0x0f] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_16           => some { st with stack := [0x10] :: st.stack, opCost := st.opCost + baseInstructionCost + 1 }
  | .OP_PUSHBYTES bs =>
    if bs.length > maxStackItemSize then none
    else some { st with stack := bs :: st.stack, opCost := st.opCost + baseInstructionCost + bs.length }
  | .OP_DUP =>
    match st.stack with
    | a :: s => some { st with stack := a :: a :: s, opCost := st.opCost + baseInstructionCost + a.length }
    | _      => none
  | .OP_DROP =>
    match st.stack with
    | _ :: s => some { st with stack := s, opCost := st.opCost + baseInstructionCost }
    | _      => none
  | .OP_2DROP =>
    match st.stack with
    | _ :: _ :: s => some { st with stack := s, opCost := st.opCost + baseInstructionCost }
    | _           => none
  | .OP_SWAP =>
    match st.stack with
    | a :: b :: s => some { st with stack := b :: a :: s, opCost := st.opCost + baseInstructionCost }
    | _           => none
  | .OP_OVER =>
    match st.stack with
    | a :: b :: s => some { st with stack := b :: a :: b :: s, opCost := st.opCost + baseInstructionCost + b.length }
    | _           => none
  | .OP_ROT =>
    match st.stack with
    | a :: b :: c :: s => some { st with stack := c :: a :: b :: s, opCost := st.opCost + baseInstructionCost }
    | _                => none
  | .OP_NIP =>
    match st.stack with
    | a :: _ :: s => some { st with stack := a :: s, opCost := st.opCost + baseInstructionCost }
    | _           => none
  | .OP_TUCK =>
    match st.stack with
    | a :: b :: s => some { st with stack := a :: b :: a :: s, opCost := st.opCost + baseInstructionCost + a.length }
    | _           => none
  | .OP_PICK =>
    match st.stack with
    | nBs :: s =>
      match decodeInt nBs with
      | some n =>
        if n < 0 then none
        else
          match s[n.toNat]? with
          | some x => some { st with stack := x :: s, opCost := st.opCost + baseInstructionCost + x.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_ROLL =>
    match st.stack with
    | nBs :: s =>
      match decodeInt nBs with
      | some n =>
        if n < 0 then none
        else
          match s[n.toNat]? with
          | some x =>
            some { st with
              stack  := x :: (s.take n.toNat ++ s.drop (n.toNat + 1)),
              opCost := st.opCost + baseInstructionCost + x.length + n.toNat }
          | none => none
      | none => none
    | _ => none
  | .OP_DEPTH =>
    let res := encodeInt (st.stack.length : Int)
    some { st with stack := res :: st.stack, opCost := st.opCost + baseInstructionCost + res.length }
  | .OP_TOALTSTACK =>
    match st.stack with
    | a :: s => some { st with stack := s, altstack := a :: st.altstack, opCost := st.opCost + baseInstructionCost }
    | _      => none
  | .OP_FROMALTSTACK =>
    match st.altstack with
    | a :: alt =>
      some { st with stack := a :: st.stack, altstack := alt, opCost := st.opCost + baseInstructionCost + a.length }
    | _        => none
  | .OP_CAT =>
    match st.stack with
    | b :: a :: s =>
      let res := a ++ b
      if res.length > maxStackItemSize then none
      else some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
    | _ => none
  | .OP_SPLIT =>
    match st.stack with
    | posBs :: bs :: s =>
      match decodeInt posBs with
      | some pos =>
        if pos < 0 || pos.toNat > bs.length then none
        else
          some { st with
            stack  := bs.drop pos.toNat :: bs.take pos.toNat :: s,
            opCost := st.opCost + baseInstructionCost + bs.length }
      | none => none
    | _ => none
  | .OP_NUM2BIN =>
    match st.stack with
    | sizeBs :: valBs :: s =>
      match decodeInt sizeBs with
      | some sz =>
        if sz < 0 || valBs.length > maxStackItemSize then none
        else
          match num2bin valBs sz.toNat with
          | some out => some { st with stack := out :: s, opCost := st.opCost + baseInstructionCost + out.length }
          | none     => none
      | none => none
    | _ => none
  | .OP_BIN2NUM =>
    match st.stack with
    | a :: s =>
      if a.length > maxStackItemSize then none
      else
        let res := bin2num a
        if res.length > maxStackItemSize then none
        else some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
    | _ => none
  | .OP_SIZE =>
    match st.stack with
    | a :: s =>
      let res := encodeInt (a.length : Int)
      some { st with stack := res :: a :: s, opCost := st.opCost + baseInstructionCost + res.length }
    | _      => none
  | .OP_REVERSEBYTES =>
    match st.stack with
    | a :: s =>
      some { st with stack := a.reverse :: s, opCost := st.opCost + baseInstructionCost + a.length }
    | _      => none
  | .OP_INVERT =>
    match st.stack with
    | a :: s =>
      some { st with stack := a.map (· ^^^ 0xff) :: s, opCost := st.opCost + baseInstructionCost + a.length }
    | _      => none
  | .OP_AND =>
    match st.stack with
    | b :: a :: s =>
      match zipBytesWith (· &&& ·) a b with
      | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | none     => none
    | _ => none
  | .OP_OR =>
    match st.stack with
    | b :: a :: s =>
      match zipBytesWith (· ||| ·) a b with
      | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | none     => none
    | _ => none
  | .OP_XOR =>
    match st.stack with
    | b :: a :: s =>
      match zipBytesWith (· ^^^ ·) a b with
      | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | none     => none
    | _ => none
  | .OP_LSHIFTNUM =>
    match st.stack with
    | bitCountBs :: valBs :: s =>
      match decodeInt bitCountBs with
      | some bitCount =>
        if bitCount < 0 then none
        else
          match decodeInt valBs with
          | some val =>
            if val == 0 then
              some { st with stack := [] :: s, opCost := st.opCost + baseInstructionCost }
            else if bitCount > (maxStackItemSize * 8 : Int) then none
            else
              match encodeIntChecked (val * ((2 : Int) ^ bitCount.toNat)) with
              | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
              | none     => none
          | none => none
      | none => none
    | _ => none
  | .OP_RSHIFTNUM =>
    match st.stack with
    | bitCountBs :: valBs :: s =>
      match decodeInt bitCountBs with
      | some bitCount =>
        if bitCount < 0 then none
        else
          match decodeInt valBs with
          | some val =>
            if val == 0 then
              some { st with stack := [] :: s, opCost := st.opCost + baseInstructionCost }
            else if bitCount > (valBs.length * 8 : Int) then
              let res := if val < 0 then [0x81] else []
              some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
            else
              match encodeIntChecked (Int.fdiv val ((2 : Int) ^ bitCount.toNat)) with
              | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
              | none     => none
          | none => none
      | none => none
    | _ => none
  | .OP_LSHIFTBIN =>
    match st.stack with
    | bitCountBs :: bin :: s =>
      match decodeInt bitCountBs with
      | some bitCount =>
        if bitCount < 0 then none
        else
          let res := binaryShiftLeft bin bitCount.toNat
          some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | none => none
    | _ => none
  | .OP_RSHIFTBIN =>
    match st.stack with
    | bitCountBs :: bin :: s =>
      match decodeInt bitCountBs with
      | some bitCount =>
        if bitCount < 0 then none
        else
          let res := binaryShiftRight bin bitCount.toNat
          some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | none => none
    | _ => none
  | .OP_1ADD =>
    match st.stack with
    | a :: s =>
      match decodeInt a with
      | some x =>
        match encodeIntChecked (x + 1) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | none => none
    | _ => none
  | .OP_1SUB =>
    match st.stack with
    | a :: s =>
      match decodeInt a with
      | some x =>
        match encodeIntChecked (x - 1) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | none => none
    | _ => none
  | .OP_NEGATE =>
    match st.stack with
    | a :: s =>
      match decodeInt a with
      | some x =>
        match encodeIntChecked (-x) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | none => none
    | _ => none
  | .OP_ABS =>
    match st.stack with
    | a :: s =>
      match decodeInt a with
      | some x =>
        match encodeIntChecked (if x < 0 then -x else x) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | none => none
    | _ => none
  | .OP_ADD =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        match encodeIntChecked (x + y) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | _, _ => none
    | _ => none
  | .OP_SUB =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        match encodeIntChecked (x - y) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | _, _ => none
    | _ => none
  | .OP_MUL =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        match encodeIntChecked (x * y) with
        | some res =>
          some { st with
            stack  := res :: s,
            opCost := st.opCost + baseInstructionCost + a.length * b.length + 2 * res.length }
        | none => none
      | _, _ => none
    | _ => none
  | .OP_DIV =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        if y == 0 then none
        else
          match encodeIntChecked (Int.tdiv x y) with
          | some res =>
            some { st with
              stack  := res :: s,
              opCost := st.opCost + baseInstructionCost + a.length * b.length + 2 * res.length }
          | none => none
      | _, _ => none
    | _ => none
  | .OP_MOD =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        if y == 0 then none
        else
          match encodeIntChecked (Int.tmod x y) with
          | some res =>
            some { st with
              stack  := res :: s,
              opCost := st.opCost + baseInstructionCost + a.length * b.length + 2 * res.length }
          | none => none
      | _, _ => none
    | _ => none
  | .OP_MIN =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        match encodeIntChecked (if x < y then x else y) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | _, _ => none
    | _ => none
  | .OP_MAX =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        match encodeIntChecked (if x > y then x else y) with
        | some res => some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + 2 * res.length }
        | none     => none
      | _, _ => none
    | _ => none
  | .OP_WITHIN =>
    match st.stack with
    | c :: b :: a :: s =>
      match decodeInt a, decodeInt b, decodeInt c with
      | some x, some lo, some hi =>
        let res := boolToBytes (decide (lo ≤ x ∧ x < hi))
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _, _ => none
    | _ => none
  | .OP_NOT =>
    match st.stack with
    | a :: s =>
      match decodeInt a with
      | some x =>
        let res := boolToBytes (x == 0)
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | none   => none
    | _ => none
  | .OP_0NOTEQUAL =>
    match st.stack with
    | a :: s =>
      match decodeInt a with
      | some x =>
        let res := boolToBytes (x != 0)
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | none   => none
    | _ => none
  | .OP_BOOLAND =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (x != 0 && y != 0)
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_BOOLOR =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (x != 0 || y != 0)
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_EQUAL =>
    match st.stack with
    | b :: a :: s =>
      let res := boolToBytes (a == b)
      some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
    | _           => none
  | .OP_EQUALVERIFY =>
    match st.stack with
    | b :: a :: s =>
      if a == b then some { st with stack := s, opCost := st.opCost + baseInstructionCost + 1 }
      else none
    | _           => none
  | .OP_NUMEQUAL =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (x == y)
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_NUMEQUALVERIFY =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        if x == y then some { st with stack := s, opCost := st.opCost + baseInstructionCost + 1 }
        else none
      | _, _           => none
    | _ => none
  | .OP_NUMNOTEQUAL =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (x != y)
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_LESSTHAN =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (decide (x < y))
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_GREATERTHAN =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (decide (x > y))
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_LESSTHANOREQUAL =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (decide (x ≤ y))
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_GREATERTHANOREQUAL =>
    match st.stack with
    | b :: a :: s =>
      match decodeInt a, decodeInt b with
      | some x, some y =>
        let res := boolToBytes (decide (x ≥ y))
        some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
      | _, _           => none
    | _ => none
  | .OP_VERIFY =>
    match st.stack with
    | a :: s => if castToBool a then some { st with stack := s, opCost := st.opCost + baseInstructionCost } else none
    | _      => none
  | .OP_INPUTINDEX =>
    let res := encodeInt (ctx.activeIdx : Int)
    some { st with stack := res :: st.stack, opCost := st.opCost + baseInstructionCost + res.length }
  | .OP_TXVERSION =>
    let res := encodeInt ctx.tx.version
    some { st with stack := res :: st.stack, opCost := st.opCost + baseInstructionCost + res.length }
  | .OP_TXINPUTCOUNT =>
    let res := encodeInt (ctx.tx.inputs.length : Int)
    some { st with stack := res :: st.stack, opCost := st.opCost + baseInstructionCost + res.length }
  | .OP_TXOUTPUTCOUNT =>
    let res := encodeInt (ctx.tx.outputs.length : Int)
    some { st with stack := res :: st.stack, opCost := st.opCost + baseInstructionCost + res.length }
  | .OP_TXLOCKTIME =>
    let res := encodeInt ctx.tx.locktime
    some { st with stack := res :: st.stack, opCost := st.opCost + baseInstructionCost + res.length }
  | .OP_UTXOVALUE =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := encodeInt (u.value : Int)
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_UTXOBYTECODE =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := ctx.enc.scriptBytes u.script
            if res.length > maxStackItemSize then none
            else some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_OUTPOINTTXHASH =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := u.outpointTxid
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_OUTPOINTINDEX =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := encodeInt (u.outpointVout : Int)
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_INPUTSEQUENCENUMBER =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := encodeInt (u.sequence : Int)
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_OUTPUTVALUE =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.outputs[n.toNat]? with
          | some o =>
            let res := encodeInt (o.value : Int)
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_OUTPUTBYTECODE =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.outputs[n.toNat]? with
          | some o =>
            let res := ctx.enc.scriptBytes o.script
            if res.length > maxStackItemSize then none
            else some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_UTXOTOKENCATEGORY =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := encodeTokenCategory ctx.enc u
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_UTXOTOKENCOMMITMENT =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := encodeTokenCommitment u
            if res.length > maxStackItemSize then none
            else some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none => none
      | none => none
    | _ => none
  | .OP_UTXOTOKENAMOUNT =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.inputs[n.toNat]? with
          | some u =>
            let res := encodeTokenAmount u
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_OUTPUTTOKENCATEGORY =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.outputs[n.toNat]? with
          | some o =>
            let res := encodeTokenCategory ctx.enc o
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  | .OP_OUTPUTTOKENCOMMITMENT =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.outputs[n.toNat]? with
          | some o =>
            let res := encodeTokenCommitment o
            if res.length > maxStackItemSize then none
            else some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none => none
      | none => none
    | _ => none
  | .OP_OUTPUTTOKENAMOUNT =>
    match st.stack with
    | idxBs :: s =>
      match decodeInt idxBs with
      | some n =>
        if n < 0 then none
        else
          match ctx.tx.outputs[n.toNat]? with
          | some o =>
            let res := encodeTokenAmount o
            some { st with stack := res :: s, opCost := st.opCost + baseInstructionCost + res.length }
          | none   => none
      | none => none
    | _ => none
  -- BCH_2026_05 function definition (`<bodyBytes> <id> OP_DEFINE`) with BCHN body-push opCost
  | .OP_DEFINE =>
    match st.stack with
    | id :: body :: s =>
      if id.length > maxFunctionIdLength then none
      else
        match lookupFn st.fnTable id with
        | some _ => none
        | none =>
          some { st with
            stack   := s,
            fnTable := (id, body) :: st.fnTable,
            opCost  := st.opCost + baseInstructionCost + body.length }
    | _ => none
  -- Non-minimal pushes & unsupported opcodes fail when executed in an active branch
  | .OP_NONMINIMAL_PUSH _ | .OP_UNSUPPORTED _ => none
  -- Control flow & invocation opcodes are handled by `execFuel`
  | .OP_INVOKE | .OP_IF | .OP_NOTIF | .OP_ELSE | .OP_ENDIF | .OP_BEGIN | .OP_UNTIL => none

/-! ### Flat-Bytecode Control-Flow Scanners (`splitIf` / `splitLoop`) -/

/--
  Unified BCH_2026_05 control-flow scanner for `OP_IF` / `OP_NOTIF` / `OP_ELSE` / `OP_ENDIF`.
  Tracks a unified nesting stack (`frames : List Bool`, where `true` = nested `IF`/`NOTIF` and
  `false` = nested `BEGIN`), counts top-level `OP_ELSE` toggles (`elseCount`), and tracks max
  nested control depth in each branch (`thenMax`, `elseMax`) for exact BCHN `opCost` and
  `maxControlStackDepth` accounting.
-/
def splitIfFullAux (frames : List Bool) (inElse : Bool) (elseCount thenMax elseMax : Nat)
    (thenAcc elseAcc : List Op) :
    List Op → Option (List Op × List Op × Nat × Nat × Nat × List Op)
  | [] => none
  | op :: rest =>
    match op with
    | .OP_IF | .OP_NOTIF =>
      let d := frames.length + 1
      if inElse then splitIfFullAux (true :: frames) true elseCount thenMax (max elseMax d) thenAcc (op :: elseAcc) rest
      else splitIfFullAux (true :: frames) false elseCount (max thenMax d) elseMax (op :: thenAcc) elseAcc rest
    | .OP_BEGIN =>
      let d := frames.length + 1
      if inElse then splitIfFullAux (false :: frames) true elseCount thenMax (max elseMax d) thenAcc (op :: elseAcc) rest
      else splitIfFullAux (false :: frames) false elseCount (max thenMax d) elseMax (op :: thenAcc) elseAcc rest
    | .OP_ELSE =>
      match frames with
      | [] =>
        splitIfFullAux [] (!inElse) (elseCount + 1) thenMax elseMax thenAcc elseAcc rest
      | true :: _ =>
        if inElse then splitIfFullAux frames true elseCount thenMax elseMax thenAcc (op :: elseAcc) rest
        else splitIfFullAux frames false elseCount thenMax elseMax (op :: thenAcc) elseAcc rest
      | false :: _ => none
    | .OP_ENDIF =>
      match frames with
      | [] =>
        some (thenAcc.reverse, elseAcc.reverse, elseCount, thenMax, elseMax, rest)
      | true :: restFrames =>
        if inElse then splitIfFullAux restFrames true elseCount thenMax elseMax thenAcc (op :: elseAcc) rest
        else splitIfFullAux restFrames false elseCount thenMax elseMax (op :: thenAcc) elseAcc rest
      | false :: _ => none
    | .OP_UNTIL =>
      match frames with
      | false :: restFrames =>
        if inElse then splitIfFullAux restFrames true elseCount thenMax elseMax thenAcc (op :: elseAcc) rest
        else splitIfFullAux restFrames false elseCount thenMax elseMax (op :: thenAcc) elseAcc rest
      | _ => none
    | _ =>
      if inElse then splitIfFullAux frames true elseCount thenMax elseMax thenAcc (op :: elseAcc) rest
      else splitIfFullAux frames false elseCount thenMax elseMax (op :: thenAcc) elseAcc rest

def splitIfFull (ops : List Op) : Option (List Op × List Op × Nat × Nat × Nat × List Op) :=
  splitIfFullAux [] false 0 0 0 [] [] ops

def splitIf (ops : List Op) : Option (List Op × List Op × List Op) :=
  match splitIfFull ops with
  | some (thenOps, elseOps, _, _, _, afterOps) => some (thenOps, elseOps, afterOps)
  | none => none

/--
  Unified BCH_2026_05 control-flow scanner for `OP_BEGIN` / `OP_UNTIL`.
  Tracks nested `IF`/`NOTIF` (`true`) and `BEGIN` (`false`) frames identically to Bitcoin Cash's
  unified control stack.
-/
def splitLoopAux (frames : List Bool) (bodyAcc : List Op) :
    List Op → Option (List Op × List Op)
  | [] => none
  | op :: rest =>
    match op with
    | .OP_BEGIN =>
      splitLoopAux (false :: frames) (op :: bodyAcc) rest
    | .OP_IF | .OP_NOTIF =>
      splitLoopAux (true :: frames) (op :: bodyAcc) rest
    | .OP_ELSE =>
      match frames with
      | true :: _ => splitLoopAux frames (op :: bodyAcc) rest
      | _         => none
    | .OP_ENDIF =>
      match frames with
      | true :: restFrames => splitLoopAux restFrames (op :: bodyAcc) rest
      | _                  => none
    | .OP_UNTIL =>
      match frames with
      | [] => some (bodyAcc.reverse, rest)
      | false :: restFrames => splitLoopAux restFrames (op :: bodyAcc) rest
      | true :: _ => none
    | _ =>
      splitLoopAux frames (op :: bodyAcc) rest

def splitLoop (ops : List Op) : Option (List Op × List Op) :=
  splitLoopAux [] [] ops

/-- True iff `op` is a control-flow or call opcode dispatched directly by `execFuel`. -/
def isSpecialOp : Op → Bool
  | .OP_IF | .OP_NOTIF | .OP_ELSE | .OP_ENDIF | .OP_BEGIN | .OP_UNTIL | .OP_INVOKE => true
  | _ => false

/-! ### Executable Fuel-Indexed BCH_2026_05 Evaluator -/

mutual
  def execFuel : Nat → EvalCtx → List Op → VmState → Option VmState
    | 0, _, _, _ => none
    | _ + 1, _, [], st => some st
    | fuel + 1, ctx, op :: rest, st =>
      if isSpecialOp op then
        match op with
        | .OP_IF =>
          match st.stack with
          | [] => none
          | cond :: s =>
            match splitIfFull rest with
            | none => none
            | some (thenOps, elseOps, elseCount, thenMax, elseMax, afterOps) =>
              let taken := castToBool cond
              let untakenDepth := if taken then elseMax else thenMax
              if st.controlDepth + 1 + untakenDepth > maxControlStackDepth then none
              else
                let branchOps := if taken then thenOps else elseOps
                let untakenLen := if taken then elseOps.length else thenOps.length
                let stBranch : VmState := { st with
                  stack        := s,
                  opCost       := st.opCost + baseInstructionCost,
                  controlDepth := st.controlDepth + 1 }
                match execFuel fuel ctx branchOps stBranch with
                | none => none
                | some st' =>
                  let stAfter : VmState := { st' with
                    opCost       := st'.opCost + (untakenLen + elseCount + 1) * baseInstructionCost,
                    controlDepth := st.controlDepth }
                  execFuel fuel ctx afterOps stAfter
        | .OP_NOTIF =>
          match st.stack with
          | [] => none
          | cond :: s =>
            match splitIfFull rest with
            | none => none
            | some (thenOps, elseOps, elseCount, thenMax, elseMax, afterOps) =>
              let taken := !castToBool cond
              let untakenDepth := if taken then elseMax else thenMax
              if st.controlDepth + 1 + untakenDepth > maxControlStackDepth then none
              else
                let branchOps := if taken then thenOps else elseOps
                let untakenLen := if taken then elseOps.length else thenOps.length
                let stBranch : VmState := { st with
                  stack        := s,
                  opCost       := st.opCost + baseInstructionCost,
                  controlDepth := st.controlDepth + 1 }
                match execFuel fuel ctx branchOps stBranch with
                | none => none
                | some st' =>
                  let stAfter : VmState := { st' with
                    opCost       := st'.opCost + (untakenLen + elseCount + 1) * baseInstructionCost,
                    controlDepth := st.controlDepth }
                  execFuel fuel ctx afterOps stAfter
        | .OP_BEGIN =>
          match splitLoop rest with
          | none => none
          | some (bodyOps, afterOps) =>
            if st.controlDepth + 1 > maxControlStackDepth then none
            else
              let stLoopInit : VmState := { st with
                opCost       := st.opCost + baseInstructionCost,
                controlDepth := st.controlDepth + 1 }
              match execLoop fuel ctx bodyOps stLoopInit with
              | none     => none
              | some st' => execFuel fuel ctx afterOps { st' with controlDepth := st.controlDepth }
        | .OP_INVOKE =>
          match st.stack with
          | [] => none
          | id :: s =>
            match lookupFn st.fnTable id with
            | none => none
            | some bodyBytes =>
              match decodeScript bodyBytes with
              | none => none
              | some bodyOps =>
                if st.controlDepth + 1 > maxControlStackDepth then none
                else
                  let stCall : VmState := { st with
                    stack        := s,
                    opCost       := st.opCost + baseInstructionCost,
                    controlDepth := st.controlDepth + 1 }
                  match execFuel fuel ctx bodyOps stCall with
                  | none     => none
                  | some st' => execFuel fuel ctx rest { st' with controlDepth := st.controlDepth }
        | _ => none
      else
        match stepAtomic ctx op st with
        | none => none
        | some st' =>
          if st'.memorySlots > maxMemorySlots then none
          else execFuel fuel ctx rest st'

  def execLoop : Nat → EvalCtx → List Op → VmState → Option VmState
    | 0, _, _, _ => none
    | fuel + 1, ctx, bodyOps, st =>
      match execFuel fuel ctx bodyOps st with
      | none => none
      | some st1 =>
        match st1.stack with
        | [] => none
        | cond :: s =>
          let stNext : VmState := { st1 with stack := s, opCost := st1.opCost + baseInstructionCost }
          if castToBool cond then
            some stNext
          else
            execLoop fuel ctx bodyOps stNext
end

/-- Alias for `execFuel` for compositional symbolic stepping lemmas. -/
abbrev execOps := execFuel

/-- BCH `CLEANSTACK` acceptance check: exactly one truthy item remains on the stack. -/
def acceptsStack (stack : List ByteVec) : Bool :=
  match stack with
  | [top] => castToBool top
  | _     => false

/--
  Unbounded bytecode acceptance predicate:
  There exists a finite execution trace (`∃ fuel`) of flat bytecode `ops` on `tx` at
  `activeIdx` from `initStack` ending in a BCH `CLEANSTACK`-valid state.
-/
def EvalAccepts (enc : TxEncoding) (tx : Tx) (activeIdx : Nat)
    (ops : List Op) (initStack : List ByteVec) : Prop :=
  ∃ (fuel : Nat) (st : VmState),
    execFuel fuel { enc := enc, tx := tx, activeIdx := activeIdx } ops { stack := initStack } = some st ∧
    acceptsStack st.stack = true

/-- Predicate characterizing atomic opcodes handled directly by `stepAtomic`. -/
def isAtomicOp (op : Op) : Prop :=
  isSpecialOp op = false

/-! ### Compositional Hoare / Inversion Lemmas (Including Unbounded `OP_BEGIN..OP_UNTIL` & `OP_INVOKE`) -/

/--
  **General Unbounded Loop-Invariant Theorem for `OP_BEGIN ... OP_UNTIL`**:
  For ANY loop body `bodyOps` and ANY transaction size (unbounded!), if `Inv` holds on entry
  and every single iteration of `bodyOps` preserves `Inv` (on false `OP_UNTIL` condition)
  or establishes `Exit` (on true `OP_UNTIL` condition), then ANY terminating `execLoop`
  establishes `Exit`.
-/
theorem execLoop_invariant
    (ctx : EvalCtx) (bodyOps : List Op)
    (Inv : VmState → Prop) (Exit : VmState → Prop)
    (hStep : ∀ fuel st st1 cond s,
      Inv st →
      execFuel fuel ctx bodyOps st = some st1 →
      st1.stack = cond :: s →
      if castToBool cond then Exit { st1 with stack := s, opCost := st1.opCost + baseInstructionCost }
      else Inv { st1 with stack := s, opCost := st1.opCost + baseInstructionCost }) :
    ∀ fuel st stFinal,
      Inv st →
      execLoop fuel ctx bodyOps st = some stFinal →
      Exit stFinal := by
  intro fuel
  induction fuel with
  | zero =>
    intro _ _ _ h
    simp [execLoop] at h
  | succ n ih =>
    intro st stFinal hInv hLoop
    unfold execLoop at hLoop
    cases hBody : execFuel n ctx bodyOps st with
    | none => simp [hBody] at hLoop
    | some st1 =>
      simp only [hBody] at hLoop
      cases hStack : st1.stack with
      | nil => simp [hStack] at hLoop
      | cons cond s =>
        simp only [hStack] at hLoop
        have hPost := hStep n st st1 cond s hInv hBody hStack
        cases hCond : castToBool cond with
        | true =>
          simp only [hCond, ↓reduceIte, Option.some.injEq] at hLoop hPost
          rw [← hLoop]
          exact hPost
        | false =>
          simp only [hCond, Bool.false_eq_true, ↓reduceIte] at hLoop hPost
          exact ih { st1 with stack := s, opCost := st1.opCost + baseInstructionCost } stFinal hPost hLoop

theorem execFuel_nil_inv {fuel : Nat} {ctx : EvalCtx} {st stFinal : VmState}
    (h : execFuel fuel ctx [] st = some stFinal) : st = stFinal := by
  cases fuel with
  | zero => simp [execFuel] at h
  | succ n =>
    simp [execFuel] at h
    exact h

theorem execFuel_atomic_inv {fuel : Nat} {ctx : EvalCtx} {op : Op} {rest : List Op}
    {st stFinal : VmState}
    (hAtomic : isAtomicOp op)
    (h : execFuel fuel ctx (op :: rest) st = some stFinal) :
    ∃ fuel' st', stepAtomic ctx op st = some st' ∧ st'.memorySlots ≤ maxMemorySlots ∧
      execFuel fuel' ctx rest st' = some stFinal := by
  cases fuel with
  | zero => simp [execFuel] at h
  | succ n =>
    unfold isAtomicOp at hAtomic
    unfold execFuel at h
    simp only [hAtomic, Bool.false_eq_true, ↓reduceIte] at h
    cases hStep : stepAtomic ctx op st with
    | none => simp [hStep] at h
    | some st' =>
      simp only [hStep] at h
      split at h
      · cases h
      · rename_i hMem
        exact ⟨n, st', rfl, by omega, h⟩

theorem execFuel_if_inv {fuel : Nat} {ctx : EvalCtx} {rest : List Op} {st stFinal : VmState}
    {thenOps elseOps afterOps : List Op} {elseCount thenMax elseMax : Nat}
    (hSplit : splitIfFull rest = some (thenOps, elseOps, elseCount, thenMax, elseMax, afterOps))
    (h : execFuel fuel ctx (.OP_IF :: rest) st = some stFinal) :
    ∃ fuel' cond s st',
      st.stack = cond :: s ∧
      st.controlDepth + 1 + (if castToBool cond then elseMax else thenMax) ≤ maxControlStackDepth ∧
      execFuel fuel' ctx (if castToBool cond then thenOps else elseOps)
        { st with stack := s, opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } =
        some st' ∧
      execFuel fuel' ctx afterOps
        { st' with
          opCost := st'.opCost + ((if castToBool cond then elseOps.length else thenOps.length) + elseCount + 1) * baseInstructionCost,
          controlDepth := st.controlDepth } =
        some stFinal := by
  cases fuel with
  | zero => simp [execFuel] at h
  | succ n =>
    unfold execFuel at h
    simp only [isSpecialOp, ↓reduceIte] at h
    cases hSt : st.stack with
    | nil => simp [hSt] at h
    | cons cond s =>
      simp only [hSt, hSplit] at h
      by_cases hDepth : st.controlDepth + 1 + (if castToBool cond = true then elseMax else thenMax) > maxControlStackDepth
      · simp [hDepth] at h
      · simp only [hDepth, ↓reduceIte] at h
        cases hBr : execFuel n ctx (if castToBool cond then thenOps else elseOps)
            { st with stack := s, opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } with
        | none => simp [hBr] at h
        | some st' =>
          simp only [hBr] at h
          exact ⟨n, cond, s, st', rfl, by omega, hBr, h⟩

theorem execFuel_notif_inv {fuel : Nat} {ctx : EvalCtx} {rest : List Op} {st stFinal : VmState}
    {thenOps elseOps afterOps : List Op} {elseCount thenMax elseMax : Nat}
    (hSplit : splitIfFull rest = some (thenOps, elseOps, elseCount, thenMax, elseMax, afterOps))
    (h : execFuel fuel ctx (.OP_NOTIF :: rest) st = some stFinal) :
    ∃ fuel' cond s st',
      st.stack = cond :: s ∧
      st.controlDepth + 1 + (if !castToBool cond then elseMax else thenMax) ≤ maxControlStackDepth ∧
      execFuel fuel' ctx (if !castToBool cond then thenOps else elseOps)
        { st with stack := s, opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } =
        some st' ∧
      execFuel fuel' ctx afterOps
        { st' with
          opCost := st'.opCost + ((if !castToBool cond then elseOps.length else thenOps.length) + elseCount + 1) * baseInstructionCost,
          controlDepth := st.controlDepth } =
        some stFinal := by
  cases fuel with
  | zero => simp [execFuel] at h
  | succ n =>
    unfold execFuel at h
    simp only [isSpecialOp, ↓reduceIte] at h
    cases hSt : st.stack with
    | nil => simp [hSt] at h
    | cons cond s =>
      simp only [hSt, hSplit] at h
      cases hb : castToBool cond <;> simp only [hb, Bool.not_false, Bool.not_true, ↓reduceIte, Bool.false_eq_true] at h ⊢
      · by_cases hDepth : st.controlDepth + 1 + elseMax > maxControlStackDepth
        · simp [hDepth] at h
        · simp only [hDepth, ↓reduceIte] at h
          cases hBr : execFuel n ctx thenOps
              { st with stack := s, opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } with
          | none => simp [hBr] at h
          | some st' =>
            simp only [hBr] at h
            exact ⟨n, cond, s, st', rfl, by simp [hb]; omega, by simp [hb, hBr], by simp [hb, h]⟩
      · by_cases hDepth : st.controlDepth + 1 + thenMax > maxControlStackDepth
        · simp [hDepth] at h
        · simp only [hDepth, ↓reduceIte] at h
          cases hBr : execFuel n ctx elseOps
              { st with stack := s, opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } with
          | none => simp [hBr] at h
          | some st' =>
            simp only [hBr] at h
            exact ⟨n, cond, s, st', rfl, by simp [hb]; omega, by simp [hb, hBr], by simp [hb, h]⟩

theorem execFuel_begin_inv {fuel : Nat} {ctx : EvalCtx} {rest : List Op} {st stFinal : VmState}
    {bodyOps afterOps : List Op}
    (hSplit : splitLoop rest = some (bodyOps, afterOps))
    (h : execFuel fuel ctx (.OP_BEGIN :: rest) st = some stFinal) :
    ∃ fuel' st',
      st.controlDepth + 1 ≤ maxControlStackDepth ∧
      execLoop fuel' ctx bodyOps
        { st with opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } = some st' ∧
      execFuel fuel' ctx afterOps { st' with controlDepth := st.controlDepth } = some stFinal := by
  cases fuel with
  | zero => simp [execFuel] at h
  | succ n =>
    unfold execFuel at h
    simp only [isSpecialOp, ↓reduceIte, hSplit] at h
    split at h
    · cases h
    · rename_i hDepth
      cases hLp : execLoop n ctx bodyOps
          { st with opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } with
      | none => simp [hLp] at h
      | some st' =>
        simp only [hLp] at h
        exact ⟨n, st', by omega, hLp, h⟩

theorem execFuel_invoke_inv {fuel : Nat} {ctx : EvalCtx} {rest : List Op} {st stFinal : VmState}
    (h : execFuel fuel ctx (.OP_INVOKE :: rest) st = some stFinal) :
    ∃ fuel' id s bodyBytes bodyOps st',
      st.stack = id :: s ∧
      lookupFn st.fnTable id = some bodyBytes ∧
      decodeScript bodyBytes = some bodyOps ∧
      st.controlDepth + 1 ≤ maxControlStackDepth ∧
      execFuel fuel' ctx bodyOps
        { st with stack := s, opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } =
        some st' ∧
      execFuel fuel' ctx rest { st' with controlDepth := st.controlDepth } = some stFinal := by
  cases fuel with
  | zero => simp [execFuel] at h
  | succ n =>
    unfold execFuel at h
    simp only [isSpecialOp, ↓reduceIte] at h
    cases hSt : st.stack with
    | nil => simp [hSt] at h
    | cons id s =>
      simp only [hSt] at h
      cases hLk : lookupFn st.fnTable id with
      | none => simp [hLk] at h
      | some bodyBytes =>
        simp only [hLk] at h
        cases hDec : decodeScript bodyBytes with
        | none => simp [hDec] at h
        | some bodyOps =>
          simp only [hDec] at h
          split at h
          · cases h
          · rename_i hDepth
            cases hCall : execFuel n ctx bodyOps
                { st with stack := s, opCost := st.opCost + baseInstructionCost, controlDepth := st.controlDepth + 1 } with
            | none => simp [hCall] at h
            | some st' =>
              simp only [hCall] at h
              exact ⟨n, id, s, bodyBytes, bodyOps, st', rfl, hLk, hDec, by omega, hCall, h⟩

end CashTokens.VM
