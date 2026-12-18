# Soundness rules of @cashscript/verification

The verifier claims PROVED only for a statement of this form: _for every transaction of at most N inputs and M
outputs that CashTokens consensus and the declared contracts' bytecode accept, whose inputs satisfy the hypotheses
below, the outputs satisfy the property_ — with the assumptions of the result trusted. This file says where every
hypothesis comes from (the kinds file, via the generator in `src/kinds/generate.ts`) and which composition rules
(`src/verify/compose.ts`) turn solver verdicts into results. Every rule has a test (`test/kinds/generate.test.ts`,
`test/verify/compose.test.ts`, `test/spec/encode.test.ts`) and the generator and composition rules are the targets
of `scripts/mutants.json`.

## What each kinds declaration becomes

Classes: **A** assumption (trusted, listed in every result), **I** inductive invariant (assumed of the inputs and
discharged on the outputs of every transaction, with a positive control), **P** property to check, **D** definition
other entries use, **U** unsupported (a property becomes UNKNOWN "not verified: …"; an assumption is not used and is
listed under "declarations not used").

| rule | declaration | class | what it becomes |
|---|---|---|---|
| R1 | `categories.<c>` | A + I | `distinct-categories` (pairwise distinct ids, existing, no analysed transaction creates one); the **placement** invariant of `c` (below) |
| R1b | `….adversarial: true` (`.system.cash`: `untrusted` / `adversarial`) | A | `adversarial:c`: threat-model assumption that an attacker controls all capabilities/NFTs of `c` on arbitrary scripts and commitments. `c` is omitted from consensus token tallies and placement/closure invariants while contracts referencing `c` stay active in the system (proving honest categories remain isolated without excluding functions). Incompatible with `fungibleSupply: false`, `unique`, or `singleUse` on `c` |
| R2 | `….fungibleSupply: false` | A | `no-fungible:c`: no input carries fungible tokens of `c` (genesis is the only source; the model's consensus keeps fungible amounts of declared categories from growing) |
| R2 | `….fungibleSupply: true` (default) | – | nothing (the cautious reading) |
| R3 | `….closed: true` | I | the **closure** invariant of `c`; and the derived conventions (R3b) |
| R3b | (derived from R1 + R3) | I, derived | `holder-shape:c` (an NFT of `c` on a holder matches that holder's shapes or a user shape) and `identity:c:L` (an immutable NFT of `c` with an `L`-byte commitment is one of the declared exact identities, generated only when no other declared shape of that length exists). Generated **only for closed categories**: their premise is closure. In an open category users may hold look-alikes the kinds say nothing about, and assuming them away excludes real states (the wrong UNSATs of an earlier experiment on two corpus systems came from exactly this) |
| R4 | `….id` | A | `literal:c`: the 32-byte literal in the sources is `c`'s id; the interpreter reads that push as the category |
| R5 | `contracts.<C>` | A | `deployment`: one deployed instance, whose locking script runs exactly this code; distinct contracts have distinct locking bytecode (checked where the arguments are known) |
| R5 | `….parameters.<p>`: `category:<c>` / `lockingBytecode:<D>` | A | `deployment`: the value is `c`'s id / `D`'s locking bytecode |
| R5 | `….parameters.<p>`: `scriptHash:<D>` | U (assumption) | not used: the parameter is an unknown value (sound, weaker) |
| R5 | `….parameters.<p>`: `other` (or absent) | D | an unknown value, or the value of `arguments` |
| R6 | `….holds` (NFT shapes) | I | part of the placement (and closure) invariant of the shape's category |
| R6 | `….holds[].unique` (and `userTokens.<u>.unique`) | I | `unique:…`: assumed of the inputs as "at most one input holds the shape on the contract", discharged per transaction as "no more outputs than inputs hold it" (with the base case, at most one ever exists). A failed discharge is a COUNTEREXAMPLE only if a transaction can create two (rule C10); otherwise UNKNOWN "not shown". Treating `unique` as a trusted assumption produced a wrong PROVED on the corpus (a minter can create a second holder), which is why it is not one |
| R7 | `….holds[].singleUse` | P | `consumed:C:…`: when an input holding it on `C` is spent, no output that is not burned carries the same token |
| R8 | `….holds` with capability `fungible` | U (property) | UNKNOWN "not verified: … where fungible tokens sit is not verified" |
| R9 | `userTokens.<u>` (`use: role`) | D | the shape is exempt from placement and allowed by closure |
| R9 | `userTokens.<u>` (`use: singleUse`) | P | `consumed:u`: in a transaction where a function that runs introspects the token of an input carrying it, no output that is not burned carries the same token |
| R10 | a single-use fungible user token | U (property) | UNKNOWN |
| R11 | `….companion: <D>` or `{ contract: <D>, offset: 1 \| -1, holdsTokenId?, commitmentLengths? }` (extension) | I | `paired:C`: a UTXO of `C` holding one of its honest tokens is created with a `D` UTXO at the next (`offset: 1`) or previous (`offset: -1`) output index; on the inputs, the input spending the outpoint at that offset in the same transaction is on `D`. Optional companion predicates strengthen the paired UTXO: `holdsTokenId: true` (`companionHoldsTokenId`) requires a bare 32-byte `OP_UTXOTOKENCATEGORY` (`category != NO_CATEGORY ∧ capability <= IMMUTABLE`, i.e. FT-only or immutable NFT, rejecting mutable/minting 33-byte categories); `commitmentLengths` (`companionCommitmentLengths`) requires the companion's commitment length to lie in the declared set |
| R11b | `….stateLengths` (extension) | I | `state-lengths:C`: every non-burned UTXO on `C` holding one of `C`'s honest NFTs has a commitment length in the declared set (discharged inductively on outputs so fixed-width casts remain sound end-to-end). Rejected when `C`'s holdings only reference adversarial or fungible tokens |
| R12 | `….excludeFunctions.<f>` (extension) | A | `excluded:C.f`: the function never runs (with the given reason) |
| R12 | `….arguments.<p>` (extension) | A | `deployment`: the deployed value |
| R12 | `….artifact` (extension) | A | `deployment`: the locking script runs this artifact |
| R12 | `….commitmentMinLength` / `….commitmentLengths` (extension, in any token shape) | D | commitment length is `>= minLength` or in the finite set `commitmentLengths` (exact in both polarities because commitment lengths are modelled directly; may be conjoined with `commitmentPrefix`, mutually exclusive with `exact` or other length modifiers) |
| R13 | (always) | A | `base-case`: where verification starts, every UTXO satisfies the declared state invariants |
| R14 | (always) | – | every declaration appears in the result's `ledger` with its class: nothing is dropped silently |

**Placement** of a non-adversarial category `c` (the judge's rule): an NFT of `c` that is not burned, matches no user
shape, and is a mutable or minting NFT or matches a contract's declared shape, sits on a contract declaring a shape it
matches.
**Closure**: in a closed non-adversarial category every NFT that is not burned matches a declared contract or user
shape. Single use is a transition property, never assumed of the inputs.

## Encoding: polarity & consensus bounds

The model abstracts a commitment as (reading, length, first byte) and a locking script as an id. Each predicate is
encoded twice (`src/spec/encode.ts`): **over** (implied by the real predicate) and **under** (implying it). Hypotheses
on inputs use over; a violation is "not under". Exact commitments are exact in both directions except the two zero
encodings of one length from two bytes on (`0000` / `0080`), whose under-encoding is false; a prefix longer than one
byte is under-approximated by the exact prefix. `holdsTokenId`, `commitmentLength`, `commitmentMinLength`, and
`commitmentLengths` are exact in both polarities. `test/spec/encode.test.ts` checks "under ⇒ judge ⇒ over" on random
kinds and UTXOs against the corpus judge.

In `src/engine/consensus.ts`, every UTXO slot also carries the exact BCH consensus upper bounds:
- satoshi value `0 <= value <= 2_100_000_000_000_000` (`MAX_SATOSHI_VALUE`, 21M BCH in satoshis),
- fungible token amount `0 <= fts <= 9_223_372_036_854_775_807` (`MAX_FUNGIBLE_AMOUNT`, `INT64_MAX = 2^63 - 1`).

## Composition: when a verdict may be reported

| rule | statement |
|---|---|
| C1 | An invariant is assumed of the inputs only while it is discharged: the candidates are pruned to the greatest subset in which every member is unsat-to-violate assuming the subset (plus the assumptions). |
| C2 | A COUNTEREXAMPLE for an invariant comes only from the first round, whose hypotheses are every candidate (declared invariants and conventions implied by them); a later failure is UNKNOWN ("preserved only together with …"). |
| C3 | A property is checked under the inductive subset; if it fails there but not under every candidate, it is UNKNOWN ("holds only if … holds"). |
| C4 | `unknown`, timeouts, killed processes and runs without a verdict are never `unsat` or `sat`. |
| C5 | Positive control: the witness without the contracts must be sat. If it is not, the witness alone (no contracts, no hypotheses) must be sat — then the property holds by consensus and the hypotheses, which is reported as a note — else UNKNOWN (vacuous). |
| C6 | Vacuity guard: the hypotheses must admit a transaction, and every modelled function must run (on a UTXO holding its declared token) under them; any failure (unsat, timeout, or dead within the bound) turns every PROVED into UNKNOWN. |
| C7 | A function the interpreter cannot execute (an unhandled opcode, a symbolic index, a limit) is left unconstrained; a counterexample that runs it is UNKNOWN. |
| C8 | A function excluded by the kinds is an assumption and is not checked for liveness. |
| C9 | Every PROVED carries the bound, the assumptions and the inductive invariants it used. |
| C10 | A uniqueness invariant whose discharge fails is refuted only by a transaction creating two of the kind; otherwise UNKNOWN. |
| C11 | A transition property is checked for triggering: if no transaction within the bound uses the token (its trigger is unsatisfiable under the hypotheses), the property is UNKNOWN (vacuous), not PROVED. Its positive control frees the trigger. |
| C12 | Liveness is staged: the function runs on its declared token under the hypotheses (alive); if it does so without them, the hypotheses exclude it (vacuous); a function that cannot run on its token at all is checked on any UTXO the same way. |

## Capacity guards, cut sites, and CEGAR (`matchMode: 'demand-driven'`)

- **Free-slot & `walksOutputs` guard (`src/engine/script/interpreter.ts`, `src/engine/script/wholeSystem.ts`):** When
  `walksOutputs: { from }` is configured, the verifier rejects `outputs <= from` up front so output-walking loops always
  have at least one unpinned output slot. During symbolic execution, the interpreter tracks `fixedOutputReads`
  separately from `walkedOutputReads` (reads executed inside `OP_BEGIN..OP_UNTIL` loops or through `outputCount`-derived
  index splitting). Only `walkedOutputReads >= walksOutputs.from` are exempt from the free-slot warning; fixed output
  reads (including inside non-output arithmetic loops or sibling functions) still trigger the free-slot warning.
- **Cut-site auditing (`cutSites` & `expectedCutSites`):** Every site where symbolic interpretation hits a capacity cut
  (`capacity`), loop iteration cap (`loop-budget`), or path explosion cap (`path-budget`) is recorded in
  `result.cutSites` (with budget cuts prioritized over earlier index-resolution failures). Passing `expectedCutSites`
  throws `UnexpectedCutSiteError` if any unapproved cut site appears.
- **Demand-driven CEGAR (`matchMode: 'demand-driven'`, `src/verify/decider.ts`):** Starts with a sound relaxation
  (`tally-only` consensus + targeted active contracts/hypotheses). Because relaxing constraints can only add models, any
  `UNSAT` result is immediately sound; on `SAT`, the verifier checks the concrete witness against the omitted consensus
  match rules, contract sites, and hypotheses and lazily refines (`tally-only` → per-category `exists-only` /
  `full` matching → active contract sites/hypotheses) until either `UNSAT` or a fully valid counterexample is found.

## Additional verification modes

- **Economic invariants (`verifyEconomicInvariants`, `src/economic/economic.ts`):** Symbolically executes target
  contract functions over `QF_LIA` or `QF_NIA` (selected automatically based on bytecode and formula linearity), checks
  a positive-control reachability query (`fnRuns ∧ requires` must be `SAT`, else `VACUOUS` / `UNKNOWN`), and proves
  `assert(...)` formulas by showing `fnRuns ∧ requires ∧ ¬asserts` is `UNSAT`. Supports all 16 signed (`int8`..`int64`)
  and unsigned (`uint8`..`uint64`) fixed-width struct fields, modelling unsigned reads (`OP_BIN2NUM(slice || 0x00)`) and
  writes (`OP_NUM2BIN(v, n+1).split(n)[0]`) over `[0, 2^(8n) - 1]` with a bit-exact signed/unsigned coupling axiom.
  Bytecode inlining or interpretation failures on any site yield `UNKNOWN` rather than crashing or dropping sites.
- **Width-overflow safety (`verifyWidthBounds` / `Fits v n`, `src/economic/economic.ts`):** Records every
  `OP_NUM2BIN(val, n)` (`toPaddedBytes`) site with its pre-site path condition `pc`, checks positive-control
  reachability (never claiming `PROVED` on unreachable/contradictory functions), and queries Z3 for
  `pc ∧ (val < -(2^(8n - 1) - 1) ∨ val > 2^(8n - 1) - 1)` (with `n < 0` or `n > MAX_SCRIPT_ELEMENT_SIZE = 10_000`
  treated as unconditional overflow). Functions whose reachable bytecode (including shared intermediate and trailing
  `OP_ENDIF` epilogues) contains zero `OP_NUM2BIN` opcodes short-circuit to `PROVED` (`sites: []`) after validating
  `requires`.
- **Load-bearing ablation (`verifyLoadBearing`, `src/verify/loadBearing.ts`):** Runs a baseline check on the intact
  system first (recording `baselineUnproved` so already-broken properties never falsely blame contracts), then re-runs
  verification while leaving each non-exempt contract unconstrained one at a time (with `reads: []` so ablated
  contracts do not falsely trigger read-triggered `singleUse` user tokens), distinguishing contracts whose removal
  admits a counterexample on a baseline-proved property (`'load-bearing'`) from contracts whose removal preserves all
  properties (`'redundant'`).
- **Transaction layout checking (`checkSystemCashLayouts`, `src/layout/checkLayouts.ts`):** Validates anchor function
  names against contract ABIs, inductively verifies declared state invariants via `compose` by default (unless
  `skipInvariantVerification: true`), checks layout feasibility (`FEASIBLE` / `INFEASIBLE`), encodes
  `token(cat fungible)` slots directly via the fungible predicate, and checks anchor conformance
  (`CONFORMS` / `DRIFT` / `VACUOUS` / `UNVERIFIED_ASSUMPTIONS`). An infeasible or unsatisfiable anchor is reported as
  `VACUOUS`, and any unverified assumed state invariant blocks `CONFORMS` as `UNVERIFIED_ASSUMPTIONS`.
- **Unsafe struct cast proof-obligation discharge (`verifyProofObligations`, `#548`, `src/verify/proofObligations.ts`):**
  Remaps compiler-emitted `artifact.debug.proofObligations` and `DebugFrame.proofObligations` (`OP_DEFINE` helpers)
  through `inlineFunctionsWithObligations` onto flat bytecode IPs (creating one check site per helper call site for
  calling-context sensitivity), samples `cap.lengthOf(peek(stackIndex))` at each obligation IP during whole-system
  symbolic execution, and discharges `len == bytes` (`exactLength`) or `len >= bytes` (`minLength`) solely under the
  inductively proved invariants returned by `compose`. Unreachable obligations, opaque operand lengths, and contracts
  with havoc sites fail closed as `UNKNOWN`; violations return a concrete `COUNTEREXAMPLE` with `observedLength`.

## SMT-LIB2 emission & solver execution (`src/engine/smt.ts`, `src/engine/z3.ts`)

All SMT expressions and `(let ...)`-shared SMT-LIB2 chunks are constructed and serialized in pure TypeScript
(`src/engine/smt.ts`) using an iterative, stack-safe DAG serializer. When a native `z3` binary (`>= 4.12`, via `Z3_BIN`
or `PATH`) is available, every verification query and `SmtSolver.check()` runs against native `z3` (via persistent
`z3 -in` worker pools or one-shot processes) with **zero `z3-solver` WASM initialization**; `z3-solver` is only loaded
lazily as a fallback if no native `z3` binary is present.

## Unbounded Lean 4 CashVM verification (`#509`)

Unbounded Lean 4 CashVM verification (`#509`) lives in a dedicated sister repository rather than this JS monorepo.
