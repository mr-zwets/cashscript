/-
  CashTokensModel.lean
  Unbounded CashTokens Transaction, Consensus, and Per-Function Effect Spec Model.

  Models arbitrary-length transactions (`inputs : List Utxo`, `outputs : List Utxo`)
  with zero upper bound on input/output counts — breaking past bounded SMT (Z3) walls.
  Pure Lean 4 core (no Mathlib dependency).
-/

namespace CashTokens

abbrev Category := Nat

inductive Capability where
  | immutable : Capability
  | mutable   : Capability
  | minting   : Capability
  deriving DecidableEq, Repr

structure TokenData where
  category      : Category
  ftAmount      : Nat
  nftCap        : Option Capability
  nftCommitment : List UInt8 := []
  deriving DecidableEq, Repr

inductive ScriptKind where
  | mintGuard : ScriptKind
  | minter    : ScriptKind
  | vault     : ScriptKind
  | proof     : ScriptKind
  | external  : ScriptKind
  deriving DecidableEq, Repr

structure Utxo where
  script       : ScriptKind
  value        : Nat
  token        : Option TokenData
  outpointTxid : List UInt8 := []
  outpointVout : Nat := 0
  sequence     : Nat := 0xffffffff
  deriving DecidableEq, Repr

structure Tx where
  genesisCategory : Category
  inputs          : List Utxo
  outputs         : List Utxo
  version         : Int := 2
  locktime        : Int := 0
  deriving Repr

/-- True iff `u` carries any token (fungible or NFT) of category `cat`. -/
def hasCategory (cat : Category) (u : Utxo) : Bool :=
  match u.token with
  | some td => td.category == cat
  | none    => false

/-- True iff `u` holds a `mutable` or `minting` NFT of category `cat`. -/
def isAuthority (cat : Category) (u : Utxo) : Bool :=
  match u.token with
  | some td =>
    td.category == cat &&
      match td.nftCap with
      | some .mutable => true
      | some .minting => true
      | _             => false
  | none => false

/-- True iff `u` holds a `minting` NFT of category `cat`. -/
def isMinting (cat : Category) (u : Utxo) : Bool :=
  match u.token with
  | some td => td.category == cat && td.nftCap == some .minting
  | none    => false

/-- True iff `u` holds an NFT (any capability) of category `cat`. -/
def hasNft (cat : Category) (u : Utxo) : Bool :=
  match u.token with
  | some td => td.category == cat && td.nftCap.isSome
  | none    => false

/-- Total fungible token amount of `cat` across a list of UTXOs. -/
def totalFT (cat : Category) (utxos : List Utxo) : Nat :=
  utxos.foldl (fun acc u =>
    match u.token with
    | some td => if td.category == cat then acc + td.ftAmount else acc
    | none    => acc) 0

/-- Count of UTXOs matching a Boolean predicate `p`. -/
def countWhere (p : Utxo → Bool) (utxos : List Utxo) : Nat :=
  utxos.foldl (fun acc u => if p u then acc + 1 else acc) 0

/-- Token tally summary for a category in a transaction (unbounded `List Utxo`). -/
structure TokenTally (cat : Category) (tx : Tx) where
  inAuthority  : Nat := countWhere (isAuthority cat) tx.inputs
  outAuthority : Nat := countWhere (isAuthority cat) tx.outputs
  inMinting    : Nat := countWhere (isMinting cat) tx.inputs
  outMinting   : Nat := countWhere (isMinting cat) tx.outputs
  inFT         : Nat := totalFT cat tx.inputs
  outFT        : Nat := totalFT cat tx.outputs

/-- Whether a script belongs to the protocol's authorized set `{MintGuard, Minter, Vault}`. -/
def isProtocolAuthorityScript (s : ScriptKind) : Prop :=
  s = .mintGuard ∨ s = .minter ∨ s = .vault

/--
  CHIP-2022-02 CashTokens Consensus Rules (unbounded inputs & outputs):
  For any non-genesis category `cat` (`cat ≠ tx.genesisCategory`):
  1. Minting NFTs cannot be created from thin air: any minting output requires a minting input.
  2. Without a minting input for `cat`, the number of authority outputs (`mutable` or `minting`)
     cannot exceed the number of authority inputs.
  3. For any non-genesis category `cat`, FT supply cannot increase (`totalFT out ≤ totalFT in`),
     even when a minting NFT is present.
-/
structure ValidConsensus (sys proof : Category) (tx : Tx) : Prop where
  catsDistinct      : sys ≠ proof
  sysNotGenesis     : sys ≠ tx.genesisCategory
  proofNotGenesis   : proof ≠ tx.genesisCategory
  noMintingCreation :
    ∀ cat, cat ≠ tx.genesisCategory →
      (∃ o ∈ tx.outputs, isMinting cat o = true) →
      (∃ i ∈ tx.inputs, isMinting cat i = true)
  authorityConservationWithoutMinter :
    ∀ cat, cat ≠ tx.genesisCategory →
      (∀ i ∈ tx.inputs, isMinting cat i = false) →
      countWhere (isAuthority cat) tx.outputs ≤ countWhere (isAuthority cat) tx.inputs
  ftConservation :
    ∀ cat, cat ≠ tx.genesisCategory →
      totalFT cat tx.outputs ≤ totalFT cat tx.inputs

/--
  Inductive UTXO-set invariant on transaction inputs ("AllInputsHonest"):
  - Every input holding `sys` authority has a protocol authority script (`MintGuard`, `Minter`, `Vault`).
  - Only `Minter` inputs may hold `sys` minting capability (`MintGuard` and `Vault` hold `mutable`).
  - No input holds `proof` minting capability.
-/
structure AllInputsHonest (sys proof : Category) (tx : Tx) : Prop where
  sysAuthScripts :
    ∀ u ∈ tx.inputs, isAuthority sys u = true → isProtocolAuthorityScript u.script
  onlyMinterMintsSys :
    ∀ u ∈ tx.inputs, isMinting sys u = true → u.script = .minter
  noProofMinter :
    ∀ u ∈ tx.inputs, isMinting proof u = false

/--
  Inductive UTXO-set invariant on transaction outputs ("AllOutputsHonest"):
  Exact mirror of `AllInputsHonest` on `tx.outputs`, closing induction across chained
  transactions `tx₁ → tx₂`:
  - Every output holding `sys` authority has a protocol authority script (`MintGuard`, `Minter`, `Vault`).
  - Only `Minter` outputs may hold `sys` minting capability (`MintGuard` and `Vault` hold `mutable`).
  - No output holds `proof` minting capability.
-/
structure AllOutputsHonest (sys proof : Category) (tx : Tx) : Prop where
  sysAuthScripts :
    ∀ o ∈ tx.outputs, isAuthority sys o = true → isProtocolAuthorityScript o.script
  onlyMinterMintsSys :
    ∀ o ∈ tx.outputs, isMinting sys o = true → o.script = .minter
  noProofMinter :
    ∀ o ∈ tx.outputs, isMinting proof o = false

/-!
  ### Per-Function Effect Specifications
  Auto-exportable from `@cashscript/verification` bytecode summaries.
  Each contract function specifies what transaction invariants hold when an input
  with that contract script executes and accepts.
-/

/--
  `MintGuard` (holds `sys mutable`):
  - Mode A (Minting mode, at `in[0]` when `Minter` runs):
    `out[0]` is `MintGuard`, `out[1]` is `Minter`, `out[2]` is `Vault`,
    and for EVERY output `k ≥ 3` (unbounded!), `out[k]` carries neither `sys` nor `proof`.
  - Mode B (Idle/self-preserving mode at `in[idx]`):
    `out[idx]` exists, carries `sys` authority, and is locked by `MintGuard`.
-/
def MintGuardEffect (sys proof : Category) (tx : Tx) (idx : Nat) : Prop :=
  (idx = 0 ∧
    (∀ o, tx.outputs[0]? = some o → o.script = .mintGuard ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
    (∀ o, tx.outputs[1]? = some o → o.script = .minter    ∧ hasCategory proof o = false) ∧
    (∀ o, tx.outputs[2]? = some o → o.script = .vault     ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
    (∀ k o, k ≥ 3 → tx.outputs[k]? = some o →
      hasCategory sys o = false ∧ hasCategory proof o = false))
  ∨
  (∃ o, tx.outputs[idx]? = some o ∧ isAuthority sys o = true ∧ o.script = .mintGuard)

/--
  `Minter` (holds `sys minting`):
  Requires `in[0]` to be `MintGuard` executing in Minting mode (Mode A) — i.e.,
  `MintGuard` at `in[0]` explicitly authorizes `out[0..2]` and clears all `k ≥ 3`!
-/
def MinterEffect (sys proof : Category) (tx : Tx) (_idx : Nat) : Prop :=
  (∃ g, tx.inputs[0]? = some g ∧ g.script = .mintGuard ∧ isAuthority sys g = true) ∧
  (∀ o, tx.outputs[0]? = some o → o.script = .mintGuard ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
  (∀ o, tx.outputs[1]? = some o → o.script = .minter    ∧ hasCategory proof o = false) ∧
  (∀ o, tx.outputs[2]? = some o → o.script = .vault     ∧ isMinting sys o = false ∧ hasCategory proof o = false) ∧
  (∀ k o, k ≥ 3 → tx.outputs[k]? = some o →
    hasCategory sys o = false ∧ hasCategory proof o = false)

/--
  `Vault` (holds `sys mutable`):
  Preserves its own `sys` authority at its matching output index `out[idx]` as a `Vault`.
-/
def VaultEffect (sys : Category) (tx : Tx) (idx : Nat) : Prop :=
  ∃ o, tx.outputs[idx]? = some o ∧ isAuthority sys o = true ∧ o.script = .vault

/--
  `Proof` (single-use proof NFT of category `proof`):
  Requires `in[0]` to be `MintGuard` (enforcing `out[0..2]` hold no `proof` and `∀ k ≥ 3`,
  `out[k]` holds no `proof`), ensuring the `proof` NFT is burned / consumed in full.
-/
def ProofEffect (proof : Category) (tx : Tx) (_idx : Nat) : Prop :=
  (∀ o, tx.outputs[0]? = some o → hasCategory proof o = false) ∧
  (∀ o, tx.outputs[1]? = some o → hasCategory proof o = false) ∧
  (∀ o, tx.outputs[2]? = some o → hasCategory proof o = false) ∧
  (∀ k o, k ≥ 3 → tx.outputs[k]? = some o → hasCategory proof o = false)

/-- All protocol contracts present in `tx.inputs` execute and accept their effect specs. -/
def AllContractsAccept (sys proof : Category) (tx : Tx) : Prop :=
  ∀ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u →
    match u.script with
    | .mintGuard => MintGuardEffect sys proof tx idx
    | .minter    => MinterEffect sys proof tx idx
    | .vault     => VaultEffect sys tx idx
    | .proof     => ProofEffect proof tx idx
    | .external  => True

/-- Witness that at least one `Proof` input executes in `tx`. -/
def ProofRuns (tx : Tx) : Prop :=
  ∃ (idx : Nat) (u : Utxo), tx.inputs[idx]? = some u ∧ u.script = .proof

end CashTokens
