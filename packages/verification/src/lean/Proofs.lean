/-
  Proofs.lean
  Machine-checked UNBOUNDED CashTokens protocol safety theorems (0 sorry!).

  Proves:
    1. `authority_confinement_unbounded`
    2. `single_use_proof_consumed_unbounded`
    3. `all_outputs_honest_unbounded` (full inductive closure of `AllInputsHonest`!)
  over arbitrary `tx.inputs : List Utxo` and `tx.outputs : List Utxo` (∀ n, ∀ m).
-/

import CashTokensModel

namespace CashTokens

/-! ### Helper Lemmas on Lists & Unbounded Counting -/

/-- Structural-recursion count equivalent to `countWhere`. -/
def countRec (p : Utxo → Bool) : List Utxo → Nat
  | []      => 0
  | u :: us => (if p u then 1 else 0) + countRec p us

private theorem foldl_count_add (p : Utxo → Bool) (us : List Utxo) (acc : Nat) :
    us.foldl (fun a u => if p u then a + 1 else a) acc = acc + countRec p us := by
  induction us generalizing acc with
  | nil => simp [countRec]
  | cons u us ih =>
    simp only [List.foldl, countRec]
    cases hp : p u with
    | false =>
      simp [ih]
    | true =>
      simp only [↓reduceIte]
      rw [ih (acc + 1)]
      omega

theorem countWhere_eq_countRec (p : Utxo → Bool) (us : List Utxo) :
    countWhere p us = countRec p us := by
  unfold countWhere
  rw [foldl_count_add]
  omega

/-- `countRec (p && q) us ≤ countRec p us` for all predicates and lists. -/
theorem countRec_and_le (p q : Utxo → Bool) (us : List Utxo) :
    countRec (fun u => p u && q u) us ≤ countRec p us := by
  induction us with
  | nil => simp [countRec]
  | cons u us ih =>
    simp only [countRec]
    have hstep : (if (p u && q u) = true then 1 else 0) ≤ (if p u = true then 1 else 0) := by
      cases p u <;> cases q u <;> simp
    omega

/-- If every `p`-item in `us` is counted by `p && q`, then `∀ u ∈ us, p u = true → q u = true`. -/
theorem countRec_eq_implies_forall (p q : Utxo → Bool) (us : List Utxo)
    (h : countRec p us ≤ countRec (fun u => p u && q u) us) :
    ∀ u ∈ us, p u = true → q u = true := by
  induction us with
  | nil =>
    intro u hu
    cases hu
  | cons x xs ih =>
    have hle := countRec_and_le p q xs
    simp only [countRec] at h
    intro u hu hpu
    cases hu with
    | head =>
      cases hqx : q x with
      | true => rfl
      | false =>
        simp [hpu, hqx] at h
        omega
    | tail _ hmem =>
      apply ih _ u hmem hpu
      cases hpx : p x <;> cases hqx : q x <;> simp [hpx, hqx] at h <;> omega

/-- `countRec p us = 0` whenever every element of `us` has `p = false`. -/
private theorem countRec_eq_zero_of_all_false (p : Utxo → Bool) (us : List Utxo)
    (h : ∀ (idx : Nat) (u : Utxo), us[idx]? = some u → p u = false) :
    countRec p us = 0 := by
  induction us with
  | nil => rfl
  | cons x xs ih =>
    simp only [countRec]
    have hx : p x = false := h 0 x rfl
    simp [hx]
    apply ih
    intro idx u hu
    exact h (idx + 1) u hu

/--
  Unbounded injective self-preservation counting lemma:
  If every `p`-input at index `i` maps to a `(p && q)`-output at the same index `i`,
  then `countRec p ins ≤ countRec (p && q) outs` for arbitrary `ins` and `outs`!
-/
theorem countRec_le_of_index_preservation (p q : Utxo → Bool)
    (ins outs : List Utxo)
    (hpres : ∀ (idx : Nat) (u : Utxo), ins[idx]? = some u → p u = true →
      ∃ o, outs[idx]? = some o ∧ p o = true ∧ q o = true) :
    countRec p ins ≤ countRec (fun o => p o && q o) outs := by
  induction ins generalizing outs with
  | nil =>
    simp [countRec]
  | cons u us ih =>
    cases outs with
    | nil =>
      have hall : ∀ (idx : Nat) (x : Utxo), (u :: us)[idx]? = some x → p x = false := by
        intro idx x hx
        cases hpx : p x with
        | false => rfl
        | true =>
          obtain ⟨o, ho, _, _⟩ := hpres idx x hx hpx
          simp at ho
      rw [countRec_eq_zero_of_all_false p (u :: us) hall]
      exact Nat.zero_le _
    | cons o os =>
      have ihStep : countRec p us ≤ countRec (fun x => p x && q x) os := by
        apply ih os
        intro idx x hx hpx
        exact hpres (idx + 1) x hx hpx
      simp only [countRec]
      cases hpu : p u with
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte, Nat.zero_add]
        omega
      | true =>
        obtain ⟨o', ho', hpo', hqo'⟩ := hpres 0 u rfl hpu
        simp at ho'
        subst ho'
        simp [hpo', hqo']
        omega

/-- Membership in a list implies existence of a valid index `k` with `xs[k]? = some x`. -/
theorem mem_iff_exists_getElem? {α : Type} (x : α) (xs : List α) :
    x ∈ xs → ∃ (k : Nat), xs[k]? = some x := by
  intro h
  induction xs with
  | nil => cases h
  | cons y ys ih =>
    cases h with
    | head => exact ⟨0, rfl⟩
    | tail _ hmem =>
      obtain ⟨k, hk⟩ := ih hmem
      exact ⟨k + 1, hk⟩

/-- `isAuthority cat u = true` implies `hasCategory cat u = true`. -/
theorem hasCategory_of_isAuthority (cat : Category) (u : Utxo)
    (h : isAuthority cat u = true) : hasCategory cat u = true := by
  unfold isAuthority at h
  unfold hasCategory
  cases ht : u.token with
  | none => simp [ht] at h
  | some td =>
    simp [ht] at h
    simp [h.1]

/-- `isMinting cat u = true` implies `hasCategory cat u = true`. -/
theorem hasCategory_of_isMinting (cat : Category) (u : Utxo)
    (h : isMinting cat u = true) : hasCategory cat u = true := by
  unfold isMinting at h
  unfold hasCategory
  cases ht : u.token with
  | none => simp [ht] at h
  | some td =>
    simp [ht] at h
    simp [h.1]

/-- Boolean classifier for protocol authority scripts `{MintGuard, Minter, Vault}`. -/
def isProtocolAuthBool (u : Utxo) : Bool :=
  match u.script with
  | .mintGuard => true
  | .minter    => true
  | .vault     => true
  | _          => false

theorem isProtocolAuthBool_iff (u : Utxo) :
    isProtocolAuthBool u = true ↔ isProtocolAuthorityScript u.script := by
  unfold isProtocolAuthBool isProtocolAuthorityScript
  cases u.script <;> simp

/-- Helper: Mode A confinement implies every `sys`-authority output is a protocol authority script. -/
private theorem confinement_of_modeA (sys proof : Category) (tx : Tx)
    (h0 : ∀ o, tx.outputs[0]? = some o → o.script = .mintGuard ∧ isMinting sys o = false ∧ hasCategory proof o = false)
    (h1 : ∀ o, tx.outputs[1]? = some o → o.script = .minter ∧ hasCategory proof o = false)
    (h2 : ∀ o, tx.outputs[2]? = some o → o.script = .vault ∧ isMinting sys o = false ∧ hasCategory proof o = false)
    (hrest : ∀ k o, k ≥ 3 → tx.outputs[k]? = some o →
      hasCategory sys o = false ∧ hasCategory proof o = false) :
    ∀ o ∈ tx.outputs, isAuthority sys o = true → isProtocolAuthorityScript o.script := by
  intro o ho hauth
  obtain ⟨k, hk⟩ := mem_iff_exists_getElem? o tx.outputs ho
  match k with
  | 0 =>
    left
    exact (h0 o hk).1
  | 1 =>
    right; left
    exact (h1 o hk).1
  | 2 =>
    right; right
    exact (h2 o hk).1
  | k + 3 =>
    have hno := (hrest (k + 3) o (by omega) hk).1
    have hhas := hasCategory_of_isAuthority sys o hauth
    rw [hno] at hhas
    cases hhas

/-- Helper: Mode A ensures only `.minter` outputs can hold `sys` minting capability. -/
private theorem onlyMinterMintsSys_of_modeA (sys proof : Category) (tx : Tx)
    (h0 : ∀ o, tx.outputs[0]? = some o → o.script = .mintGuard ∧ isMinting sys o = false ∧ hasCategory proof o = false)
    (h1 : ∀ o, tx.outputs[1]? = some o → o.script = .minter ∧ hasCategory proof o = false)
    (h2 : ∀ o, tx.outputs[2]? = some o → o.script = .vault ∧ isMinting sys o = false ∧ hasCategory proof o = false)
    (hrest : ∀ k o, k ≥ 3 → tx.outputs[k]? = some o →
      hasCategory sys o = false ∧ hasCategory proof o = false) :
    ∀ o ∈ tx.outputs, isMinting sys o = true → o.script = .minter := by
  intro o ho hmint
  obtain ⟨k, hk⟩ := mem_iff_exists_getElem? o tx.outputs ho
  match k with
  | 0 =>
    have hno := (h0 o hk).2.1
    rw [hno] at hmint
    cases hmint
  | 1 =>
    exact (h1 o hk).1
  | 2 =>
    have hno := (h2 o hk).2.1
    rw [hno] at hmint
    cases hmint
  | k + 3 =>
    have hno := (hrest (k + 3) o (by omega) hk).1
    have hhas := hasCategory_of_isMinting sys o hmint
    rw [hno] at hhas
    cases hhas

/-! ### Unbounded Theorem 1: Authority Confinement (∀ n inputs, ∀ m outputs) -/

/--
  **THEOREM 1 (`authority_confinement_unbounded`)**:
  For EVERY transaction `tx` of ARBITRARY input count and output count:
  If CashTokens consensus holds, all inputs satisfy the inductive UTXO-set honesty invariant,
  and all protocol contracts accept, then EVERY output holding `sys` authority
  (`mutable` or `minting`) is locked by `{MintGuard, Minter, Vault}`.
-/
theorem authority_confinement_unbounded
    (sys proof : Category) (tx : Tx)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : AllContractsAccept sys proof tx) :
    ∀ o ∈ tx.outputs, isAuthority sys o = true → isProtocolAuthorityScript o.script := by
  -- Case split on whether any input holds `sys` minting capability (over arbitrary unbounded list)
  rcases Classical.em (∃ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u ∧ isMinting sys u = true)
    with hMint | hNoMint
  · -- Case 1: Some input holds `sys` minting → by honesty it is `Minter` → Mode A fires!
    obtain ⟨idx, u, hu, hmu⟩ := hMint
    have huMem : u ∈ tx.inputs := List.mem_of_getElem? hu
    have hScript : u.script = .minter := hHonest.onlyMinterMintsSys u huMem hmu
    have hEff := hAccept idx u hu
    rw [hScript] at hEff
    obtain ⟨_, h0, h1, h2, hrest⟩ := hEff
    exact confinement_of_modeA sys proof tx h0 h1 h2 hrest
  · -- Case 2: No input holds `sys` minting capability!
    -- Check whether any `MintGuard` input executed Mode A:
    rcases Classical.em
      (∃ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u ∧ u.script = .mintGuard ∧
        (idx = 0 ∧
          (∀ o, tx.outputs[0]? = some o → o.script = .mintGuard ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
          (∀ o, tx.outputs[1]? = some o → o.script = .minter ∧ hasCategory proof o = false) ∧
          (∀ o, tx.outputs[2]? = some o → o.script = .vault ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
          (∀ k o, k ≥ 3 → tx.outputs[k]? = some o →
            hasCategory sys o = false ∧ hasCategory proof o = false)))
      with hModeA | hNoModeA
    · obtain ⟨_, _, _, _, _, h0, h1, h2, hrest⟩ := hModeA
      exact confinement_of_modeA sys proof tx h0 h1 h2 hrest
    · -- Case 2b: No `Minter` and no Mode A `MintGuard` — EVERY `sys`-authority input
      -- (arbitrarily many `Vault` / idle `MintGuard` inputs!) preserves its `sys` authority
      -- at its own index `out[idx]`. Unbounded counting + conservation closes the proof!
      have hNoMintIn : ∀ u ∈ tx.inputs, isMinting sys u = false := by
        intro u hu
        cases hm : isMinting sys u with
        | false => rfl
        | true =>
          obtain ⟨idx, hidx⟩ := mem_iff_exists_getElem? u tx.inputs hu
          exact False.elim (hNoMint ⟨idx, u, hidx, hm⟩)
      have hConsLe : countRec (isAuthority sys) tx.outputs ≤ countRec (isAuthority sys) tx.inputs := by
        have h := hCons.authorityConservationWithoutMinter sys hCons.sysNotGenesis hNoMintIn
        rw [countWhere_eq_countRec, countWhere_eq_countRec] at h
        exact h
      have hPres : ∀ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u → isAuthority sys u = true →
          ∃ o, tx.outputs[idx]? = some o ∧ isAuthority sys o = true ∧ isProtocolAuthBool o = true := by
        intro idx u hu hauth
        have huMem : u ∈ tx.inputs := List.mem_of_getElem? hu
        have hScript := hHonest.sysAuthScripts u huMem hauth
        have hEff := hAccept idx u hu
        rcases hScript with hs | hs | hs
        · -- MintGuard
          rw [hs] at hEff
          rcases hEff with hA | hB
          · exact False.elim (hNoModeA ⟨idx, u, hu, hs, hA⟩)
          · obtain ⟨o, ho, hoa, hos⟩ := hB
            exact ⟨o, ho, hoa, by simp [isProtocolAuthBool, hos]⟩
        · -- Minter
          rw [hs] at hEff
          obtain ⟨⟨g, hg, hgs, _⟩, h0, h1, h2, hrest⟩ := hEff
          exact False.elim (hNoModeA ⟨0, g, hg, hgs, rfl, h0, h1, h2, hrest⟩)
        · -- Vault
          rw [hs] at hEff
          obtain ⟨o, ho, hoa, hos⟩ := hEff
          exact ⟨o, ho, hoa, by simp [isProtocolAuthBool, hos]⟩
      have hPresLe := countRec_le_of_index_preservation (isAuthority sys) isProtocolAuthBool tx.inputs tx.outputs hPres
      have hSat : countRec (isAuthority sys) tx.outputs ≤
          countRec (fun o => isAuthority sys o && isProtocolAuthBool o) tx.outputs :=
        Nat.le_trans hConsLe hPresLe
      intro o ho hauth
      exact (isProtocolAuthBool_iff o).mp
        (countRec_eq_implies_forall (isAuthority sys) isProtocolAuthBool tx.outputs hSat o ho hauth)

/-! ### Unbounded Theorem 2: Single-Use Proof Consumption (∀ n inputs, ∀ m outputs) -/

/--
  **THEOREM 2 (`single_use_proof_consumed_unbounded`)**:
  For EVERY transaction `tx` of ARBITRARY input count and output count:
  Whenever a `Proof` input runs and all contracts accept, ZERO outputs in `tx.outputs`
  carry category `proof` (the single-use proof NFT is provably consumed/burned).
-/
theorem single_use_proof_consumed_unbounded
    (sys proof : Category) (tx : Tx)
    (_hCons   : ValidConsensus sys proof tx)
    (_hHonest : AllInputsHonest sys proof tx)
    (hAccept  : AllContractsAccept sys proof tx)
    (hProof   : ProofRuns tx) :
    ∀ o ∈ tx.outputs, hasCategory proof o = false := by
  obtain ⟨idx, u, hu, hscript⟩ := hProof
  have hEff := hAccept idx u hu
  rw [hscript] at hEff
  obtain ⟨h0, h1, h2, hrest⟩ := hEff
  intro o ho
  obtain ⟨k, hk⟩ := mem_iff_exists_getElem? o tx.outputs ho
  match k with
  | 0 => exact h0 o hk
  | 1 => exact h1 o hk
  | 2 => exact h2 o hk
  | k + 3 => exact hrest (k + 3) o (by omega) hk

/-! ### Unbounded Theorem 3: Full Inductive Closure (`AllInputsHonest` → `AllOutputsHonest`) -/

/--
  **THEOREM 3 (`all_outputs_honest_unbounded`)**:
  For EVERY transaction `tx` of ARBITRARY input count and output count:
  `AllInputsHonest` is **inductively preserved** on `tx.outputs` (`AllOutputsHonest`), closing
  all 3 conjuncts across arbitrary chained transactions `tx₁ → tx₂`:
    1. Every output holding `sys` authority is locked by `{MintGuard, Minter, Vault}`.
    2. Only `.minter` outputs can hold `sys` minting capability.
    3. No output holds `proof` minting capability.
-/
theorem all_outputs_honest_unbounded
    (sys proof : Category) (tx : Tx)
    (hCons   : ValidConsensus sys proof tx)
    (hHonest : AllInputsHonest sys proof tx)
    (hAccept : AllContractsAccept sys proof tx) :
    AllOutputsHonest sys proof tx := by
  refine ⟨authority_confinement_unbounded sys proof tx hCons hHonest hAccept, ?_, ?_⟩
  · intro o ho hmint
    obtain ⟨i, hi, hmi⟩ := hCons.noMintingCreation sys hCons.sysNotGenesis ⟨o, ho, hmint⟩
    obtain ⟨idx, hidx⟩ := mem_iff_exists_getElem? i tx.inputs hi
    have hScript : i.script = .minter := hHonest.onlyMinterMintsSys i hi hmi
    have hEff := hAccept idx i hidx
    rw [hScript] at hEff
    obtain ⟨_, h0, h1, h2, hrest⟩ := hEff
    exact onlyMinterMintsSys_of_modeA sys proof tx h0 h1 h2 hrest o ho hmint
  · intro o ho
    cases hmp : isMinting proof o with
    | false => rfl
    | true =>
      obtain ⟨i, hi, hmi⟩ := hCons.noMintingCreation proof hCons.proofNotGenesis ⟨o, ho, hmp⟩
      have hfalse := hHonest.noProofMinter i hi
      rw [hfalse] at hmi
      cases hmi

/-! ### Axiom Audit (must depend ONLY on standard Lean 4 core axioms, zero `sorryAx`) -/
#print axioms authority_confinement_unbounded
#print axioms single_use_proof_consumed_unbounded
#print axioms all_outputs_honest_unbounded

end CashTokens
