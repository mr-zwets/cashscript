# The speedrun branch

This branch is a prototype of the CashScript features that make contracts easier to verify. It is based on CashScript 0.14.1.
It is not released and can still change. Existing contracts compile to the same bytecode as with 0.14.1.

## What it adds

| Feature                     | Example                                      | Why it helps                                                          |
| --------------------------- | -------------------------------------------- | --------------------------------------------------------------------- |
| Structs                     | `struct Loan { uint32 due; bytes20 owner; }` | A verifier (and a reader) knows which bytes of a commitment mean what |
| Off-chain functions         | `contract.eval.interest(100n, 5n)`           | The same code runs in the contract, in tests and in an app            |
| Struct codecs               | `createStructCodecs(artifact)`               | An app encodes a commitment exactly like the contract does            |
| Proof obligations           | `artifact.debug.proofObligations`            | A list of everything the compiler could not check itself              |
| Warning for unchecked paths | `if (a) { require(b); }`                     | Shows that a function can be spent without passing a require          |

## Checked casts, unsafe casts and proof obligations

Bytes from outside the contract can have any length. A wrong length shifts all struct fields that follow it.

- `Loan.check(x)` checks the length on-chain.
- `Loan(x)` is only allowed if the length is already certain, for example for a `bytes24` or after `require(x.length == 24)`.
- `Loan.unsafe(x)` and `unsafe_bytes4(x)` do not check anything. If the length is not certain, the compiler adds an entry to
  `proofObligations` with the position in the bytecode, the type, and the length that the value needs to have.

A contract without checks can still be safe, but then something else has to guarantee the length. That is for a verifier to
prove: the compiler only makes sure that no such place is missing from the list.

## What is tested

- Random struct contracts are compared with a separate model on the VM (`cashc/test/struct-model.test.ts`).
- Every optimisation rule is run on the VM, before and after the replacement (`utils/test/optimisations.test.ts`).
- Struct contracts compile to the same bytecode as contracts with handwritten `split()` calls (`cashc/test/structs.test.ts`).

These are tests, not proofs. The compiler itself is not formally verified.

## What to know

- Structs only change how a contract is written: on-chain they are plain bytes.
- `contract.eval` does not enforce the budget of a real transaction. Use `getPureFunctionOperationCost` to see the cost.
- Five optimisation rules can remove a check that a number is minimally encoded (`RULES_THAT_SKIP_A_CHECK` in the test above).
  0.14.1 has the same rules. This can make the contract accept a value that `contract.eval` rejects.
- Only the length of an unsafe cast becomes a proof obligation. Casts to `pubkey` or `sig`, and `unsafe_int` and `unsafe_bool`, are not listed.

## What moved to other branches

- `feat/cashir-core`: a new compiler backend that makes smaller contracts
- `feat/mast-prototype`: contracts that only reveal the function that is used
- `feat/optimiser-rules`: extra optimisation rules
- `feat/asm-functions`: functions written in assembly
