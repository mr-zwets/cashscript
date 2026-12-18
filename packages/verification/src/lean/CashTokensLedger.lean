/-
  CashTokensLedger.lean
  Protocol-Agnostic Multi-Transaction UTXO Ledger Induction Framework in Pure Lean 4.20.0
  (zero Mathlib, zero `sorry`, zero `native_decide`, zero custom axioms).

  Parameterized over arbitrary `ScriptId : Type` and `Category : Type`, modeling:
  - `LedgerState ScriptId Category` (live UTXO multiset as `List (LedgerUtxo ScriptId Category)`)
  - `SystemPolicy ScriptId Category` (`LedgerUtxo ScriptId Category → Prop`)
  - `Spends` (exact order-independent multiset UTXO consumption without double-spending)
  - `LedgerStep` (spending any subset of live UTXOs via a `ValidTx` and appending `tx.outputs`)
  - `LedgerChain` (arbitrary-length multi-transaction execution chains `txs : List (LedgerTx ...)`)

  Reusable Unbounded Theorems:
  1. `ledger_step_preserves_policy` — lifts any single-transaction inductive policy proof to a
     full UTXO-set `LedgerStep` over arbitrary-length UTXO sets.
  2. `invariant_forever` — by induction on arbitrary-length transaction chains `txs`, every UTXO
     in the ledger satisfies `P` after ANY number of transactions.
  3. `never_leaks_forever` — specialized confinement corollary proving that no privileged
     `(category, capability)` can EVER appear on an unauthorized `ScriptId` in any reachable
     future ledger state.
-/

import CashTokensModel

namespace CashTokens.Ledger

open CashTokens

/-- Generic CashTokens payload parameterized by an arbitrary `Category : Type`. -/
structure LedgerToken (Category : Type) where
  category      : Category
  ftAmount      : Nat
  nftCap        : Option Capability
  nftCommitment : List UInt8 := []
  deriving DecidableEq, Repr

/-- Generic UTXO parameterized by arbitrary `ScriptId : Type` and `Category : Type`. -/
structure LedgerUtxo (ScriptId Category : Type) where
  script : ScriptId
  value  : Nat
  token  : Option (LedgerToken Category)
  deriving DecidableEq, Repr

/-- Generic transaction over arbitrary-length input and output UTXO lists. -/
structure LedgerTx (ScriptId Category : Type) where
  inputs  : List (LedgerUtxo ScriptId Category)
  outputs : List (LedgerUtxo ScriptId Category)
  deriving Repr

/-- Live UTXO ledger state (represented as a list / multiset of unspent UTXOs). -/
abbrev LedgerState (ScriptId Category : Type) := List (LedgerUtxo ScriptId Category)

/-- Protocol-defined UTXO safety policy. -/
abbrev SystemPolicy (ScriptId Category : Type) := LedgerUtxo ScriptId Category → Prop

/-- Every UTXO in `utxos` satisfies policy `P`. -/
def AllSatisfy {ScriptId Category : Type}
    (P : SystemPolicy ScriptId Category)
    (utxos : List (LedgerUtxo ScriptId Category)) : Prop :=
  ∀ u ∈ utxos, P u

/-- Exact single-element removal from a list (preserving multiset multiplicity). -/
inductive RemoveOne {α : Type} (x : α) : List α → List α → Prop where
  | head (xs : List α) : RemoveOne x (x :: xs) xs
  | tail (y : α) {xs ys : List α} : RemoveOne x xs ys → RemoveOne x (y :: xs) (y :: ys)

/--
  Exact order-independent multiset spending:
  `Spends spent pre remaining` holds iff each element of `spent` is removed once from `pre`,
  leaving the unspent UTXOs `remaining`.
-/
inductive Spends {α : Type} : List α → List α → List α → Prop where
  | nil (pre : List α) : Spends [] pre pre
  | cons {x : α} {xs pre mid rem : List α} :
      RemoveOne x pre mid → Spends xs mid rem → Spends (x :: xs) pre rem

theorem removeOne_mem_left {α : Type} {x : α} {xs ys : List α}
    (h : RemoveOne x xs ys) : x ∈ xs := by
  induction h with
  | head _ => exact List.Mem.head _
  | tail y _ ih => exact List.Mem.tail y ih

theorem removeOne_mem_right {α : Type} {x : α} {xs ys : List α}
    (h : RemoveOne x xs ys) : ∀ z ∈ ys, z ∈ xs := by
  induction h with
  | head _ =>
    intro z hz
    exact List.Mem.tail _ hz
  | tail y _ ih =>
    intro z hz
    cases hz with
    | head => exact List.Mem.head _
    | tail _ hmem => exact List.Mem.tail y (ih z hmem)

theorem spends_inputs_mem {α : Type} {spent pre rem : List α}
    (h : Spends spent pre rem) : ∀ u ∈ spent, u ∈ pre := by
  induction h with
  | nil _ =>
    intro _ hu
    cases hu
  | cons hRem _ ih =>
    intro u hu
    cases hu with
    | head => exact removeOne_mem_left hRem
    | tail _ hmem => exact removeOne_mem_right hRem u (ih u hmem)

theorem spends_remaining_mem {α : Type} {spent pre rem : List α}
    (h : Spends spent pre rem) : ∀ u ∈ rem, u ∈ pre := by
  induction h with
  | nil _ =>
    intro _ hu
    exact hu
  | cons hRem _ ih =>
    intro u hu
    exact removeOne_mem_right hRem u (ih u hu)

/--
  Single-transaction ledger transition:
  A valid transaction `tx` spends an arbitrary subset `tx.inputs` of the live UTXOs `pre`
  (leaving unspent UTXOs `remaining`), and produces `post = remaining ++ tx.outputs`.
-/
structure LedgerStep
    {ScriptId Category : Type}
    (ValidTx : LedgerTx ScriptId Category → Prop)
    (tx : LedgerTx ScriptId Category)
    (pre post : LedgerState ScriptId Category) : Prop where
  validTx    : ValidTx tx
  transition : ∃ remaining : LedgerState ScriptId Category,
    Spends tx.inputs pre remaining ∧ post = remaining ++ tx.outputs

/-- Multi-transaction ledger execution over an arbitrary-length transaction chain `txs`. -/
inductive LedgerChain
    {ScriptId Category : Type}
    (ValidTx : LedgerTx ScriptId Category → Prop) :
    List (LedgerTx ScriptId Category) →
    LedgerState ScriptId Category →
    LedgerState ScriptId Category → Prop where
  | nil (s : LedgerState ScriptId Category) :
      LedgerChain ValidTx [] s s
  | cons {tx : LedgerTx ScriptId Category} {txs : List (LedgerTx ScriptId Category)}
      {s₀ s₁ s₂ : LedgerState ScriptId Category} :
      LedgerStep ValidTx tx s₀ s₁ →
      LedgerChain ValidTx txs s₁ s₂ →
      LedgerChain ValidTx (tx :: txs) s₀ s₂

/--
  **THEOREM 1 (`ledger_step_preserves_policy`)**:
  Any single-transaction inductive safety property
  (`∀ tx, AllSatisfy P tx.inputs → ValidTx tx → AllSatisfy P tx.outputs`)
  lifts to a full UTXO-set `LedgerStep` over arbitrary-length UTXO sets.
-/
theorem ledger_step_preserves_policy
    {ScriptId Category : Type}
    (ValidTx : LedgerTx ScriptId Category → Prop)
    (P : SystemPolicy ScriptId Category)
    (hInd : ∀ tx, AllSatisfy P tx.inputs → ValidTx tx → AllSatisfy P tx.outputs)
    {tx : LedgerTx ScriptId Category} {pre post : LedgerState ScriptId Category}
    (hPre : AllSatisfy P pre)
    (hStep : LedgerStep ValidTx tx pre post) :
    AllSatisfy P post := by
  obtain ⟨remaining, hSpends, hPostEq⟩ := hStep.transition
  have hInputs : AllSatisfy P tx.inputs := by
    intro u hu
    exact hPre u (spends_inputs_mem hSpends u hu)
  have hOutputs : AllSatisfy P tx.outputs := hInd tx hInputs hStep.validTx
  intro u hu
  rw [hPostEq, List.mem_append] at hu
  rcases hu with hRem | hOut
  · exact hPre u (spends_remaining_mem hSpends u hRem)
  · exact hOutputs u hOut

/--
  **THEOREM 2 (`invariant_forever`)**:
  By induction on arbitrary-length transaction chains `txs : List (LedgerTx ScriptId Category)`:
  if the genesis UTXO set satisfies `P` and every transaction step preserves `P`, then EVERY
  live UTXO in the ledger satisfies `P` after ANY number of transactions!
-/
theorem invariant_forever
    {ScriptId Category : Type}
    (ValidTx : LedgerTx ScriptId Category → Prop)
    (P : SystemPolicy ScriptId Category)
    (hInd : ∀ tx, AllSatisfy P tx.inputs → ValidTx tx → AllSatisfy P tx.outputs)
    (txs : List (LedgerTx ScriptId Category))
    {genesis final : LedgerState ScriptId Category}
    (hGenesis : AllSatisfy P genesis)
    (hChain : LedgerChain ValidTx txs genesis final) :
    AllSatisfy P final := by
  induction hChain with
  | nil _ => exact hGenesis
  | cons hStep _ ih =>
    exact ih (ledger_step_preserves_policy ValidTx P hInd hGenesis hStep)

/-- Predicate asserting that `u` carries category `cat` with a capability matching `capPred`. -/
def HoldsPrivileged {ScriptId Category : Type}
    (cat : Category) (capPred : Capability → Prop)
    (u : LedgerUtxo ScriptId Category) : Prop :=
  ∃ td : LedgerToken Category, u.token = some td ∧ td.category = cat ∧
    ∃ cap : Capability, td.nftCap = some cap ∧ capPred cap

/--
  **THEOREM 3 (`never_leaks_forever`)**:
  Protocol-agnostic confinement corollary:
  If `P` is inductively preserved by single valid transactions, holds at genesis, and enforces
  that every UTXO holding privileged `(cat, capPred)` resides on an `Authorized` script,
  then NO privileged `(cat, capPred)` can EVER appear on an unauthorized `ScriptId` at any point
  in any unbounded chain of transactions `txs`.
-/
theorem never_leaks_forever
    {ScriptId Category : Type}
    (ValidTx : LedgerTx ScriptId Category → Prop)
    (P : SystemPolicy ScriptId Category)
    (cat : Category)
    (capPred : Capability → Prop)
    (Authorized : ScriptId → Prop)
    (hInd : ∀ tx, AllSatisfy P tx.inputs → ValidTx tx → AllSatisfy P tx.outputs)
    (hConfines : ∀ u, P u → HoldsPrivileged cat capPred u → Authorized u.script)
    (txs : List (LedgerTx ScriptId Category))
    {genesis final : LedgerState ScriptId Category}
    (hGenesis : AllSatisfy P genesis)
    (hChain : LedgerChain ValidTx txs genesis final) :
    ∀ u ∈ final, HoldsPrivileged cat capPred u → Authorized u.script := by
  have hFinal : AllSatisfy P final :=
    invariant_forever ValidTx P hInd txs hGenesis hChain
  intro u hu hPriv
  exact hConfines u (hFinal u hu) hPriv

/-- Equivalent negated-leak form of `never_leaks_forever`: zero unauthorized holders exist. -/
theorem no_unauthorized_holder_forever
    {ScriptId Category : Type}
    (ValidTx : LedgerTx ScriptId Category → Prop)
    (P : SystemPolicy ScriptId Category)
    (cat : Category)
    (capPred : Capability → Prop)
    (Authorized : ScriptId → Prop)
    (hInd : ∀ tx, AllSatisfy P tx.inputs → ValidTx tx → AllSatisfy P tx.outputs)
    (hConfines : ∀ u, P u → HoldsPrivileged cat capPred u → Authorized u.script)
    (txs : List (LedgerTx ScriptId Category))
    {genesis final : LedgerState ScriptId Category}
    (hGenesis : AllSatisfy P genesis)
    (hChain : LedgerChain ValidTx txs genesis final) :
    ¬ ∃ u ∈ final, HoldsPrivileged cat capPred u ∧ ¬ Authorized u.script := by
  intro ⟨u, hu, hPriv, hUnauth⟩
  exact hUnauth
    (never_leaks_forever ValidTx P cat capPred Authorized hInd hConfines txs hGenesis hChain u hu hPriv)

/-! ### Axiom Audit (standard Lean 4 core axioms only — zero `sorryAx`) -/
#print axioms ledger_step_preserves_policy
#print axioms invariant_forever
#print axioms never_leaks_forever
#print axioms no_unauthorized_holder_forever

end CashTokens.Ledger
