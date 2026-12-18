# @cashscript/verification (EXPERIMENTAL, private)

A contract system keeps its authority in tokens: a minting NFT on one contract, mutable state NFTs on others,
immutable NFTs that identify function contracts. This package answers one question about such a system: **can any
transaction the contracts accept move a token where the system says it must never be?** Given the compiled contracts
and a system manifest (which contract holds which token), it either proves, for every transaction up to a stated
size, that no such transaction exists, or returns an abstract counterexample. It is a first prototype for
[#528](https://github.com/CashScript/cashscript/issues/528) (whole-system bytecode verification with Z3). It is
optional: nothing else in the monorepo depends on it. It emits SMT-LIB2 in pure TypeScript (`src/engine/smt.ts`),
uses a native `z3` binary (`>= 4.12`, via `Z3_BIN` or `PATH`) when available with zero WASM overhead, and falls back
lazily to the bundled `z3-solver` WASM build when no native binary is found.

What you get, per property of the system:

- **PROVED**: no transaction of at most N inputs and M outputs that consensus and the contracts' bytecode accept can
  violate the property, given the listed assumptions. Always printed with the bound and the assumptions.
- **COUNTEREXAMPLE**: an abstract counterexample: a transaction (per input the contract and function that runs, per
  output the holder and token) that violates the property in the model. Values, amounts, signatures and commitment
  bytes are abstracted, so it can be spurious: it is model evidence, not an executed transaction.
- **UNKNOWN**: with the reason (a timeout, an unsupported construct and where, an unsupported declaration, a failed
  liveness or vacuity check). An UNKNOWN is never a pass.

**It is bounded.** A PROVED result says nothing about transactions larger than the bound (default 10 inputs x 13
outputs). It is not an audit and not functional correctness: values, amounts, interest math, signatures and time
locks are outside it.

## Usage

```bash
# Optional: point to a native z3 (>= 4.12, tested with 5.1.0) for faster solving;
# if omitted and `z3` is not on PATH, falls back lazily to the bundled z3-solver WASM build.
export Z3_BIN=/path/to/z3
cashcheck verify system.kinds.json            # text: the system line, then each property
cashcheck verify system.kinds.json --json     # JSON, schemaVersion 1 (unstable while private/experimental)
cashcheck verify system.kinds.json --inputs 6 --outputs 8 --timeout 120
cashcheck verify system.kinds.json --emit-smt queries/   # write the .smt2 queries, decide nothing
```

Only `.json` compiled artifacts are loaded by default; importing `.js`/`.mjs` artifact modules requires explicitly passing
`--allow-js-artifacts` (or `allowJsArtifacts: true`).

`cashcheck` is the CLI of `@cashscript/analysis`; it loads this package only for `verify`. Exit codes: 0 every
property PROVED, 2 a COUNTEREXAMPLE, 3 an UNKNOWN (always with `--emit-smt`), 1 for errors (usage, an invalid
manifest, a contract that does not compile, the package or z3 missing).

```ts
import { verify, renderText } from '@cashscript/verification';

const result = await verify('system.kinds.json', { inputs: 6, outputs: 8, z3: '/usr/bin/z3' });
console.log(renderText(result));
```

## The system manifest

Today the manifest is the kinds file of the layout check (schemaVersion 1) with five optional verification
extensions (`artifact`, `arguments`, `companion`, `excludeFunctions`, `commitmentMinLength`). In #528 terms:

- **Token groups**: `categories` (`fungibleSupply`, `closed`: protocol-controlled vs. open, `id` for a category the
  sources hard-code).
- **Contracts and wiring**: `contracts` with `source` or a compiled `artifact` (extension), `parameters` roles
  (`category:<group>`, `lockingBytecode:<Contract>`), `arguments` for the other parameters (extension), and
  `excludeFunctions` (extension: functions trusted never to run, with the reason).
- **Policy**, generated from the declarations, as general primitives:
  - state invariants: **placement** (an authority NFT, or an NFT of a contract's declared shape, sits on a contract
    declaring that shape, unless burned or user-shaped), **closure** (in a closed group every NFT matches a declared
    shape), **uniqueness** (`unique`), **companions** (`companion` extension: outpoint-adjacency pairs, the companion
    at the next or the previous output index);
  - transition properties: **consumed** (single use: a used single-use token does not survive; for a contract's
    token, spending its holder is using it; for a user token, a function that runs reading its category or
    commitment is).

[SOUNDNESS.md](SOUNDNESS.md) is the table of what every declaration becomes: an assumption, an inductive invariant, a
property, or unsupported (never dropped silently). The specification layer (`src/spec/`) is independent of the
kinds format, so another manifest front end can target it.

## How it works

One symbolic transaction of the bound's capacity, in which the solver chooses everything: how many inputs and
outputs, which contract sits where, which function runs, several operations at once. The only link between code and
transaction is "an input locked by contract C runs one of C's functions": the compiled bytecode of every function is
symbolically executed at every input index. With the CashTokens consensus rules that is the whole model. The state
invariants are assumed of the inputs and must hold of the outputs (induction; the base case is the deployment); a
greatest-fixpoint pruning keeps only invariants that are discharged. Every witness has a positive control, every
function must be alive under the hypotheses, and every transition property must be triggered by some transaction.
Each query is pure-TS SMT-LIB2 text decided by native `z3` (persistent worker pool or one-shot process) when available,
or lazily via `z3-solver` WASM as a fallback; anything but `sat` or `unsat` is UNKNOWN.

It works on the bytecode, so the compiler is not trusted (only the artifact decoder of `@cashscript/utils`,
cross-checked against libauth). Modelled: token categories and capabilities, locking-script identity, commitment
length, first byte and reading (as an integer), input and output counts, outpoints, values and fungible amounts in
comparisons, fungible conservation of the declared groups. Abstracted (no constraint, which only admits more
transactions): arithmetic beyond `+`/`-` with a constant, commitment contents built by arithmetic, hashes,
signatures, time locks, bit shifts, `OP_INVERT`, `OP_WITHIN`, `OP_REVERSEBYTES`, `OP_INPUTBYTECODE`,
`OP_CHECKMULTISIG`. A function the interpreter cannot execute (an index computed from an argument, a loop bounded by
a run-time value, an unhandled opcode, a path limit) is left unconstrained, and a counterexample that runs it is
UNKNOWN. Sites the bound cuts (a function reading an index past it) are listed as "not examined".

### Trusted base

The engine's interpreter (differentially tested against libauth's VM, in both directions on the subset it models
exactly), the consensus model (tested against libauth's token validation), the generator and the composition rules
(SOUNDNESS.md, unit tests, a mutation run), z3, and the manifest: its assumptions are listed in every result.

## The corpus

`test/corpus/` holds 185 variants of public-style systems written for this work (fixed and leaky pairs), each with
the transactions recorded on the SDK's mock VM and the judge's verdict on every accepted one. At the default bound
(12 minutes on 6 processes): of 73 variants with a recorded leak, 69 found, 4 UNKNOWN, none missed; of 112 without,
96 proved, 7 UNKNOWN (2 timeouts) and 9 with a counterexample, 7 of which are real leaks the corpus had not recorded
(replayed on the mock VM; `test/corpus/unrecorded-leaks.test.ts`) and 2 false alarms (a `bytes` argument's first
byte, a `scriptHash:` role). No PROVED contradicts a recorded VM-accepted transaction within the bound. Per-property
statuses are in `test/corpus/expected.json`; the corpus suite fails when one changes.

## Tests

```bash
pnpm test                      # full unit, generator, composition, oracle, and solver tests (uses native z3 if found, else z3-solver WASM)
Z3_BIN=... pnpm test           # same suite forced onto a specific native z3 binary
Z3_BIN=... pnpm test:corpus    # the whole corpus, judged by the VM, with replay of counterexamples
Z3_BIN=... VERIFY_EXAMPLE=1 pnpm vitest run examples   # the worked example below
Z3_BIN=... pnpm mutants        # the mutation run over generator, encoding and composition
```

## Unbounded Lean 4 CashVM verification (`#509`)

Unbounded Lean 4 CashVM verification ([#509](https://github.com/CashScript/cashscript/issues/509)) lives in a dedicated sister repository rather than this JS monorepo.

## Worked example

`examples/v1-stablecoin/` verifies a public production system (published contracts, 28 artifacts) at 9 inputs x 11
outputs: on the published version a known single-use bug is found (8 PROVED, 3 COUNTEREXAMPLE, about a minute); with
the published fix every one of its 11 properties is proved (51 s). Its own README says what is checked.

## Provenance

The engine (`src/engine/`: the symbolic interpreter, the consensus model, the native z3 driver and the libauth
differential oracle) was contributed by its author from an earlier verification project; only its generic parts are
here, adapted and with their comments rewritten. The manifest front end, the specification layer, the generator and
the composition rules are new.

## Known gaps, most important first

1. The bound. Nothing is said about larger transactions; widening it costs solver time.
2. Commitments are (reading, length, first byte): from two bytes on, the reading and the first byte are not tied
   together in the model, and arithmetic on commitments is abstracted, so some false alarms remain.
3. Single use is defined by reading (a function introspects the token): a token "used" without being read (only by
   its position, say) is not covered.
4. `scriptHash:` parameter roles are not modelled (P2SH32 addresses built in script are unknown scripts).
5. Indices computed from arguments, and loops bounded at run time, leave the function unconstrained (UNKNOWN when it
   matters).
6. Uniqueness is discharged as "no transaction creates more than it spends", stronger than "at most one exists": a
   system that creates the first one in a transaction gets UNKNOWN.
7. Concrete deployment ids are not bound here: the base case (genesis satisfies the manifest) is an assumption to
   check on chain.
