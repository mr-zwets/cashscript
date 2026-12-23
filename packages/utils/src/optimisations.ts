// Note: the order in which these optimisations are applied can impact the output, so entries should
// not be reordered without carefully verifying the compiled bytecode of existing contracts.
export const optimisationReplacements = [
  // Hardcoded arithmetic
  ['OP_1 OP_ADD', 'OP_1ADD'],
  ['OP_1 OP_SUB', 'OP_1SUB'],
  ['OP_1 OP_NEGATE', 'OP_1NEGATE'],
  ['OP_0 OP_NUMEQUAL OP_NOT', 'OP_0NOTEQUAL'],
  ['OP_NUMEQUAL OP_NOT', 'OP_NUMNOTEQUAL'],
  ['OP_SHA256 OP_SHA256', 'OP_HASH256'],
  ['OP_SHA256 OP_RIPEMD160', 'OP_HASH160'],

  // Hardcoded stack ops
  ['OP_2 OP_PICK OP_1 OP_PICK OP_3 OP_PICK', 'OP_3DUP OP_SWAP'],
  ['OP_2 OP_PICK OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP'],

  ['OP_0 OP_PICK OP_2 OP_PICK', 'OP_2DUP OP_SWAP'],
  ['OP_2 OP_PICK OP_4 OP_PICK', 'OP_2OVER OP_SWAP'],
  ['OP_3 OP_PICK OP_3 OP_PICK', 'OP_2OVER'],

  ['OP_2 OP_ROLL OP_3 OP_ROLL', 'OP_2SWAP OP_SWAP'],
  ['OP_3 OP_ROLL OP_3 OP_ROLL', 'OP_2SWAP'],
  ['OP_4 OP_ROLL OP_5 OP_ROLL', 'OP_2ROT OP_SWAP'],
  ['OP_5 OP_ROLL OP_5 OP_ROLL', 'OP_2ROT'],

  ['OP_0 OP_PICK', 'OP_DUP'],
  ['OP_1 OP_PICK', 'OP_OVER'],
  ['OP_0 OP_ROLL', ''],
  ['OP_1 OP_ROLL', 'OP_SWAP'],
  ['OP_2 OP_ROLL', 'OP_ROT'],
  ['OP_DROP OP_DROP', 'OP_2DROP'],

  // Secondary effects
  ['OP_DUP OP_SWAP', 'OP_DUP'],
  ['OP_SWAP OP_SWAP', ''],
  ['OP_2SWAP OP_2SWAP', ''],
  ['OP_ROT OP_ROT OP_ROT', ''],
  ['OP_2ROT OP_2ROT OP_2ROT', ''],
  ['OP_OVER OP_OVER', 'OP_2DUP'],
  ['OP_DUP OP_DROP', ''],
  ['OP_DUP OP_NIP', ''],

  // Enabling secondary effects
  ['OP_DUP OP_OVER', 'OP_DUP OP_DUP'],

  // Merge OP_VERIFY
  ['OP_EQUAL OP_VERIFY', 'OP_EQUALVERIFY'],
  ['OP_NUMEQUAL OP_VERIFY', 'OP_NUMEQUALVERIFY'],
  ['OP_CHECKSIG OP_VERIFY', 'OP_CHECKSIGVERIFY'],
  ['OP_CHECKDATASIG OP_VERIFY', 'OP_CHECKDATASIGVERIFY'],

  // Remove/replace extraneous OP_SWAP
  ['OP_SWAP OP_ADD', 'OP_ADD'],
  ['OP_SWAP OP_MUL', 'OP_MUL'],
  // This was added to keep the old behaviour while explicitly disallowing partial matches in the optimisation regex
  ['OP_SWAP OP_EQUALVERIFY', 'OP_EQUALVERIFY'],
  ['OP_SWAP OP_EQUAL', 'OP_EQUAL'],
  // This was added to keep the old behaviour while explicitly disallowing partial matches in the optimisation regex
  ['OP_SWAP OP_NUMEQUALVERIFY', 'OP_NUMEQUALVERIFY'],
  ['OP_SWAP OP_NUMEQUAL', 'OP_NUMEQUAL'],
  ['OP_SWAP OP_NUMNOTEQUAL', 'OP_NUMNOTEQUAL'],
  ['OP_SWAP OP_GREATERTHANOREQUAL', 'OP_LESSTHANOREQUAL'],
  ['OP_SWAP OP_LESSTHANOREQUAL', 'OP_GREATERTHANOREQUAL'],
  ['OP_SWAP OP_GREATERTHAN', 'OP_LESSTHAN'],
  ['OP_SWAP OP_LESSTHAN', 'OP_GREATERTHAN'],
  ['OP_SWAP OP_DROP', 'OP_NIP'],
  ['OP_SWAP OP_NIP', 'OP_DROP'],

  // Remove/replace extraneous OP_DUP
  ['OP_DUP OP_DROP', ''],
  ['OP_DUP OP_NIP', ''],

  // Random optimisations (don't know what I'm targeting with this)
  ['OP_2DUP OP_DROP', 'OP_OVER'],
  ['OP_2DUP OP_NIP', 'OP_DUP'],
  ['OP_NIP OP_DROP', 'OP_2DROP'],

  // Far-fetched stuff
  ['OP_DUP OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_OVER OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_2 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_3 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_4 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_5 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_6 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_7 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_8 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_9 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_10 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_11 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_12 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_13 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_14 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],
  ['OP_16 OP_PICK OP_ROT OP_SWAP OP_DROP', 'OP_SWAP'],

  ['OP_DUP OP_ROT OP_DROP', 'OP_NIP OP_DUP'],
  ['OP_OVER OP_ROT OP_DROP', 'OP_SWAP'],
  ['OP_2 OP_PICK OP_ROT OP_DROP', 'OP_NIP OP_OVER'],

  ['OP_0 OP_NIP', 'OP_DROP OP_0'],
  ['OP_1 OP_NIP', 'OP_DROP OP_1'],
  ['OP_2 OP_NIP', 'OP_DROP OP_2'],
  ['OP_3 OP_NIP', 'OP_DROP OP_3'],
  ['OP_4 OP_NIP', 'OP_DROP OP_4'],
  ['OP_5 OP_NIP', 'OP_DROP OP_5'],
  ['OP_6 OP_NIP', 'OP_DROP OP_6'],
  ['OP_7 OP_NIP', 'OP_DROP OP_7'],
  ['OP_8 OP_NIP', 'OP_DROP OP_8'],
  ['OP_9 OP_NIP', 'OP_DROP OP_9'],
  ['OP_10 OP_NIP', 'OP_DROP OP_10'],
  ['OP_11 OP_NIP', 'OP_DROP OP_11'],
  ['OP_12 OP_NIP', 'OP_DROP OP_12'],
  ['OP_13 OP_NIP', 'OP_DROP OP_13'],
  ['OP_14 OP_NIP', 'OP_DROP OP_14'],
  ['OP_15 OP_NIP', 'OP_DROP OP_15'],
  ['OP_16 OP_NIP', 'OP_DROP OP_16'],

  ['OP_2 OP_PICK OP_SWAP OP_2 OP_PICK OP_NIP', 'OP_DROP OP_2DUP'],

  // .slice(0, x) optimisation & .slice(x, y.length) optimisation
  ['OP_0 OP_SPLIT OP_NIP', ''],
  ['OP_SIZE OP_SPLIT OP_DROP', ''],

  // Hardcoded arithmetic
  // Note that OP_NOT does a VM-number check that OP_NOTIF does not, which gets removed by this optimisation. Compiled
  // bools are always valid VM numbers unless they come from unsafe_bool() or unenforced function parameter types.
  // This is also why OP_0 OP_NUMEQUAL => OP_NOT is not safe: it would remove the function selector's number check
  ['OP_NOT OP_IF', 'OP_NOTIF'],

  // Merge OP_VERIFY
  ['OP_CHECKMULTISIG OP_VERIFY', 'OP_CHECKMULTISIGVERIFY'],

  // Remove/replace extraneous OP_SWAP
  ['OP_SWAP OP_AND', 'OP_AND'],
  ['OP_SWAP OP_OR', 'OP_OR'],
  ['OP_SWAP OP_XOR', 'OP_XOR'],

  // Remove/replace extraneous OP_DUP
  ['OP_DUP OP_AND', ''],
  ['OP_DUP OP_OR', ''],

  // Invert comparison operators instead of negating them
  ['OP_LESSTHAN OP_NOT', 'OP_GREATERTHANOREQUAL'],
  ['OP_GREATERTHAN OP_NOT', 'OP_LESSTHANOREQUAL'],
  ['OP_LESSTHANOREQUAL OP_NOT', 'OP_GREATERTHAN'],
  ['OP_GREATERTHANOREQUAL OP_NOT', 'OP_LESSTHAN'],

  // This can get emitted by tuple destructuring
  ['OP_TOALTSTACK OP_FROMALTSTACK', ''],

  // unsafe_bool(4) == true => false, but !!unsafe_bool(4) == true => true) so we can't replace OP_NOT OP_NOT with ''
  // in the general case, but when it is followed by a consuming instruction that does not differentiate between
  // true and truthy values (e.g. OP_IF, OP_UNTIL, OP_VERIFY), we can replace OP_NOT OP_NOT with ''
  // Note that technically OP_NOT OP_NOT would also do a VM-number check, which gets removed by this optimisation
  ['OP_NOT OP_NOT OP_UNTIL', 'OP_UNTIL'],
  ['OP_NOT OP_NOTIF', 'OP_IF'],
  ['OP_NOT OP_NOT OP_VERIFY', 'OP_VERIFY'],

  // Remove extraneous OP_DUP/OP_NIP around in-place increments (e.g. for-loop updates)
  ['OP_DUP OP_1ADD OP_NIP', 'OP_1ADD'],
  ['OP_DUP OP_1SUB OP_NIP', 'OP_1SUB'],

  // Replace alt stack round trips (e.g. from reassignments inside loops) with regular stack ops
  ['OP_SWAP OP_TOALTSTACK OP_SWAP OP_FROMALTSTACK', 'OP_ROT OP_ROT'],
  ['OP_TOALTSTACK OP_NIP OP_FROMALTSTACK', 'OP_ROT OP_DROP'],
  ['OP_ROT OP_ROT OP_2DROP', 'OP_NIP OP_NIP'],

  // Remove extraneous OP_SWAP before order-independent operations
  ['OP_SWAP OP_BOOLOR', 'OP_BOOLOR'],
  ['OP_SWAP OP_BOOLAND', 'OP_BOOLAND'],
  ['OP_SWAP OP_MIN', 'OP_MIN'],
  ['OP_SWAP OP_MAX', 'OP_MAX'],
  ['OP_SWAP OP_2DROP', 'OP_2DROP'],

  // Remove extraneous OP_DUP before OP_SIZE, which leaves its input on the stack
  ['OP_DUP OP_SIZE OP_NIP', 'OP_SIZE'],

  // Replace stack shuffles with shorter equivalents
  ['OP_SWAP OP_OVER', 'OP_TUCK'],
  // These are disabled because OP_3DUP also copies an item that is then dropped, which can increase the operation cost
  // by up to ~10,000 per occurrence (depending on the size of the dropped item), so contracts that are within the
  // operation cost limits without these optimisations could exceed them with these optimisations
  // ['OP_2 OP_PICK OP_2 OP_PICK', 'OP_3DUP OP_DROP'],
  // ['OP_2 OP_PICK OP_OVER', 'OP_3DUP OP_NIP'],
  ['OP_2 OP_PICK OP_NIP', 'OP_DROP OP_OVER'],
  ['OP_TOALTSTACK OP_ROT OP_ROT OP_FROMALTSTACK', 'OP_2SWAP OP_ROT'],

  // NOTE: these optimisations (as well as some others above) are currently hardcoded, but should become dynamic.
  // This is something we want to properly implement in v0.15

  // OP_TUCK leaves the two operands in the opposite order, so this only holds for order-independent comparisons
  ['OP_DUP OP_ROT OP_NUMEQUALVERIFY', 'OP_TUCK OP_NUMEQUALVERIFY'],

  // Replace copy-and-drop around in-place increments and decrements of a deeper variable (e.g. x = x + 1 inside a branch)
  // These come before the deeper drop rules below, which would otherwise match the end of these patterns first
  ['OP_OVER OP_1ADD OP_ROT OP_DROP', 'OP_SWAP OP_1ADD'],
  ['OP_2 OP_PICK OP_1ADD OP_3 OP_ROLL OP_DROP', 'OP_ROT OP_1ADD'],
  ['OP_3 OP_PICK OP_1ADD OP_4 OP_ROLL OP_DROP', 'OP_3 OP_ROLL OP_1ADD'],
  ['OP_4 OP_PICK OP_1ADD OP_5 OP_ROLL OP_DROP', 'OP_4 OP_ROLL OP_1ADD'],
  ['OP_5 OP_PICK OP_1ADD OP_6 OP_ROLL OP_DROP', 'OP_5 OP_ROLL OP_1ADD'],
  ['OP_6 OP_PICK OP_1ADD OP_7 OP_ROLL OP_DROP', 'OP_6 OP_ROLL OP_1ADD'],
  ['OP_7 OP_PICK OP_1ADD OP_8 OP_ROLL OP_DROP', 'OP_7 OP_ROLL OP_1ADD'],
  ['OP_8 OP_PICK OP_1ADD OP_9 OP_ROLL OP_DROP', 'OP_8 OP_ROLL OP_1ADD'],
  ['OP_9 OP_PICK OP_1ADD OP_10 OP_ROLL OP_DROP', 'OP_9 OP_ROLL OP_1ADD'],
  ['OP_10 OP_PICK OP_1ADD OP_11 OP_ROLL OP_DROP', 'OP_10 OP_ROLL OP_1ADD'],
  ['OP_11 OP_PICK OP_1ADD OP_12 OP_ROLL OP_DROP', 'OP_11 OP_ROLL OP_1ADD'],
  ['OP_12 OP_PICK OP_1ADD OP_13 OP_ROLL OP_DROP', 'OP_12 OP_ROLL OP_1ADD'],
  ['OP_13 OP_PICK OP_1ADD OP_14 OP_ROLL OP_DROP', 'OP_13 OP_ROLL OP_1ADD'],
  ['OP_14 OP_PICK OP_1ADD OP_15 OP_ROLL OP_DROP', 'OP_14 OP_ROLL OP_1ADD'],
  ['OP_15 OP_PICK OP_1ADD OP_16 OP_ROLL OP_DROP', 'OP_15 OP_ROLL OP_1ADD'],
  ['OP_OVER OP_1SUB OP_ROT OP_DROP', 'OP_SWAP OP_1SUB'],
  ['OP_2 OP_PICK OP_1SUB OP_3 OP_ROLL OP_DROP', 'OP_ROT OP_1SUB'],
  ['OP_3 OP_PICK OP_1SUB OP_4 OP_ROLL OP_DROP', 'OP_3 OP_ROLL OP_1SUB'],
  ['OP_4 OP_PICK OP_1SUB OP_5 OP_ROLL OP_DROP', 'OP_4 OP_ROLL OP_1SUB'],
  ['OP_5 OP_PICK OP_1SUB OP_6 OP_ROLL OP_DROP', 'OP_5 OP_ROLL OP_1SUB'],
  ['OP_6 OP_PICK OP_1SUB OP_7 OP_ROLL OP_DROP', 'OP_6 OP_ROLL OP_1SUB'],
  ['OP_7 OP_PICK OP_1SUB OP_8 OP_ROLL OP_DROP', 'OP_7 OP_ROLL OP_1SUB'],
  ['OP_8 OP_PICK OP_1SUB OP_9 OP_ROLL OP_DROP', 'OP_8 OP_ROLL OP_1SUB'],
  ['OP_9 OP_PICK OP_1SUB OP_10 OP_ROLL OP_DROP', 'OP_9 OP_ROLL OP_1SUB'],
  ['OP_10 OP_PICK OP_1SUB OP_11 OP_ROLL OP_DROP', 'OP_10 OP_ROLL OP_1SUB'],
  ['OP_11 OP_PICK OP_1SUB OP_12 OP_ROLL OP_DROP', 'OP_11 OP_ROLL OP_1SUB'],
  ['OP_12 OP_PICK OP_1SUB OP_13 OP_ROLL OP_DROP', 'OP_12 OP_ROLL OP_1SUB'],
  ['OP_13 OP_PICK OP_1SUB OP_14 OP_ROLL OP_DROP', 'OP_13 OP_ROLL OP_1SUB'],
  ['OP_14 OP_PICK OP_1SUB OP_15 OP_ROLL OP_DROP', 'OP_14 OP_ROLL OP_1SUB'],
  ['OP_15 OP_PICK OP_1SUB OP_16 OP_ROLL OP_DROP', 'OP_15 OP_ROLL OP_1SUB'],
  /////////////////////////////////////////////////////////////////////////

  // Replace drops of items deeper in the stack (e.g. from scope cleanup) with shorter equivalents
  ['OP_ROT OP_DROP OP_NIP', 'OP_NIP OP_NIP'],
  ['OP_3 OP_ROLL OP_DROP OP_ROT', 'OP_2SWAP OP_NIP'],
  ['OP_ROT OP_ROT OP_DROP', 'OP_NIP OP_SWAP'],
  ['OP_3 OP_ROLL OP_DROP OP_NIP OP_NIP', 'OP_NIP OP_NIP OP_NIP'],

  // Formally verified unconditional rewrites (0 assumptions, opCost(after) <= opCost(before))
  ['OP_SWAP OP_ROT OP_ROT', 'OP_ROT OP_SWAP'],
  ['OP_ROT OP_ROT OP_SWAP', 'OP_SWAP OP_ROT'],
  ['OP_TOALTSTACK OP_DROP OP_FROMALTSTACK', 'OP_NIP'],
  ['OP_TOALTSTACK OP_2DROP OP_FROMALTSTACK', 'OP_NIP OP_NIP'],
  ['OP_SWAP OP_BIN2NUM OP_NIP', 'OP_DROP OP_BIN2NUM'],
  ['OP_NEGATE OP_ADD', 'OP_SUB'],
  ['OP_NEGATE OP_SUB', 'OP_ADD'],
  ['OP_DUP OP_ROT OP_EQUALVERIFY', 'OP_TUCK OP_EQUALVERIFY'],
  ['OP_DUP OP_ROT OP_LESSTHAN', 'OP_TUCK OP_GREATERTHAN'],
  ['OP_ROT OP_LESSTHAN OP_NIP', 'OP_NIP OP_GREATERTHAN'],
  ['OP_ROT OP_GREATERTHAN OP_NIP', 'OP_NIP OP_LESSTHAN'],
  ['OP_ROT OP_LESSTHANOREQUAL OP_NIP', 'OP_NIP OP_GREATERTHANOREQUAL'],
  ['OP_ROT OP_GREATERTHANOREQUAL OP_NIP', 'OP_NIP OP_LESSTHANOREQUAL'],
  ['OP_ROT OP_ADD OP_NIP', 'OP_NIP OP_ADD'],
  ['OP_ROT OP_MUL OP_NIP', 'OP_NIP OP_MUL'],
  ['OP_SWAP OP_2SWAP OP_SWAP OP_TUCK', 'OP_SWAP OP_2SWAP OP_OVER'],
  ['OP_ROT OP_SWAP OP_ROT OP_CHECKDATASIG', 'OP_SWAP OP_CHECKDATASIG'],

  // Mined Z3-verified unconditional rewrites (0 assumptions, opCost(after) <= opCost(before))
  // Multi-drop & deep-roll collapses: longer/higher-saving patterns before shorter suffixes
  ['OP_ROT OP_DROP OP_ROT', 'OP_2SWAP OP_DROP'],
  ['OP_DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP', 'OP_2ROT OP_NIP OP_2DROP'],
  ['OP_2DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP', 'OP_DROP OP_2ROT OP_NIP OP_2DROP'],
  ['OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL', 'OP_2ROT OP_5 OP_ROLL OP_2DROP'],
  ['OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL OP_DROP OP_4 OP_ROLL', 'OP_6 OP_ROLL OP_2ROT OP_2DROP'],
  ['OP_DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL', 'OP_2ROT OP_ROT OP_2DROP'],
  ['OP_2DROP OP_3 OP_ROLL OP_DROP OP_3 OP_ROLL', 'OP_DROP OP_2ROT OP_ROT OP_2DROP'],
  ['OP_DROP OP_4 OP_ROLL OP_4 OP_ROLL', 'OP_2ROT OP_ROT OP_DROP'],
  ['OP_2DROP OP_4 OP_ROLL OP_4 OP_ROLL', 'OP_DROP OP_2ROT OP_ROT OP_DROP'],
  ['OP_4 OP_ROLL OP_4 OP_ROLL OP_4 OP_ROLL', 'OP_2SWAP OP_4 OP_ROLL OP_ROT OP_ROT'],

  // Pure-stack local simplifications
  ['OP_DUP OP_ROT OP_SWAP', 'OP_TUCK'],
  ['OP_2DUP OP_SWAP OP_ROT', 'OP_2DUP'],
  ['OP_2DUP OP_ROT OP_ROT', 'OP_2DUP OP_SWAP'],
  ['OP_2DUP OP_2SWAP', 'OP_2DUP'],
  ['OP_DUP OP_2 OP_PICK', 'OP_2DUP OP_SWAP'],
  ['OP_OVER OP_2 OP_PICK', 'OP_OVER OP_DUP'],
  ['OP_SWAP OP_ROT OP_OVER', 'OP_OVER OP_2SWAP'],
  ['OP_SWAP OP_ROT OP_SWAP', 'OP_ROT OP_ROT'],

  // Altstack round-trip simplifications
  ['OP_TOALTSTACK OP_SWAP OP_FROMALTSTACK', 'OP_ROT OP_SWAP'],
  ['OP_TOALTSTACK OP_DUP OP_FROMALTSTACK', 'OP_OVER OP_SWAP'],
  ['OP_TOALTSTACK OP_2DROP OP_DROP OP_FROMALTSTACK', 'OP_NIP OP_NIP OP_NIP'],
  ['OP_TOALTSTACK OP_NIP OP_NIP OP_FROMALTSTACK', 'OP_2SWAP OP_2DROP'],
  ['OP_TOALTSTACK OP_DROP OP_NIP OP_FROMALTSTACK', 'OP_NIP OP_ROT OP_DROP'],

  // Empty branch elimination
  ['OP_ELSE OP_ENDIF', 'OP_ENDIF'],
  ['OP_IF OP_ENDIF', 'OP_DROP'],
  ['OP_NOTIF OP_ENDIF', 'OP_DROP'],

  // Dead-result non-trapping ops followed by OP_DROP
  ['OP_BIN2NUM OP_DROP', 'OP_DROP'],
  ['OP_EQUAL OP_DROP', 'OP_2DROP'],
  ['OP_REVERSEBYTES OP_DROP', 'OP_DROP'],

  // Unary op with swapped or rotated operand dropped
  ['OP_SWAP OP_1ADD OP_NIP', 'OP_DROP OP_1ADD'],
  ['OP_SWAP OP_1SUB OP_NIP', 'OP_DROP OP_1SUB'],
  ['OP_SWAP OP_NEGATE OP_NIP', 'OP_DROP OP_NEGATE'],
  ['OP_SWAP OP_ABS OP_NIP', 'OP_DROP OP_ABS'],
  ['OP_SWAP OP_NOT OP_NIP', 'OP_DROP OP_NOT'],
  ['OP_SWAP OP_0NOTEQUAL OP_NIP', 'OP_DROP OP_0NOTEQUAL'],
  ['OP_SWAP OP_SHA256 OP_NIP', 'OP_DROP OP_SHA256'],
  ['OP_SWAP OP_HASH256 OP_NIP', 'OP_DROP OP_HASH256'],
  ['OP_SWAP OP_HASH160 OP_NIP', 'OP_DROP OP_HASH160'],
  ['OP_SWAP OP_REVERSEBYTES OP_NIP', 'OP_DROP OP_REVERSEBYTES'],
  ['OP_ROT OP_1ADD OP_ROT OP_DROP', 'OP_NIP OP_SWAP OP_1ADD'],
  ['OP_ROT OP_1SUB OP_ROT OP_DROP', 'OP_NIP OP_SWAP OP_1SUB'],
  ['OP_ROT OP_NEGATE OP_ROT OP_DROP', 'OP_NIP OP_SWAP OP_NEGATE'],
  ['OP_ROT OP_BIN2NUM OP_ROT OP_DROP', 'OP_NIP OP_SWAP OP_BIN2NUM'],
  ['OP_ROT OP_ABS OP_ROT OP_DROP', 'OP_NIP OP_SWAP OP_ABS'],
  ['OP_ROT OP_NOT OP_ROT OP_DROP', 'OP_NIP OP_SWAP OP_NOT'],
  ['OP_ROT OP_0NOTEQUAL OP_ROT OP_DROP', 'OP_NIP OP_SWAP OP_0NOTEQUAL'],

  // Commutative binop with OP_ROT + OP_NIP
  ['OP_ROT OP_EQUAL OP_NIP', 'OP_NIP OP_EQUAL'],
  ['OP_ROT OP_NUMEQUAL OP_NIP', 'OP_NIP OP_NUMEQUAL'],
  ['OP_ROT OP_NUMNOTEQUAL OP_NIP', 'OP_NIP OP_NUMNOTEQUAL'],
  ['OP_ROT OP_AND OP_NIP', 'OP_NIP OP_AND'],
  ['OP_ROT OP_OR OP_NIP', 'OP_NIP OP_OR'],
  ['OP_ROT OP_XOR OP_NIP', 'OP_NIP OP_XOR'],
  ['OP_ROT OP_BOOLAND OP_NIP', 'OP_NIP OP_BOOLAND'],
  ['OP_ROT OP_BOOLOR OP_NIP', 'OP_NIP OP_BOOLOR'],
  ['OP_ROT OP_MIN OP_NIP', 'OP_NIP OP_MIN'],
  ['OP_ROT OP_MAX OP_NIP', 'OP_NIP OP_MAX'],

  // OP_DUP OP_ROT <binop> => OP_TUCK <flipped-binop>
  ['OP_DUP OP_ROT OP_GREATERTHAN', 'OP_TUCK OP_LESSTHAN'],
  ['OP_DUP OP_ROT OP_LESSTHANOREQUAL', 'OP_TUCK OP_GREATERTHANOREQUAL'],
  ['OP_DUP OP_ROT OP_GREATERTHANOREQUAL', 'OP_TUCK OP_LESSTHANOREQUAL'],
  ['OP_DUP OP_ROT OP_EQUAL', 'OP_TUCK OP_EQUAL'],
  ['OP_DUP OP_ROT OP_NUMEQUAL', 'OP_TUCK OP_NUMEQUAL'],
  ['OP_DUP OP_ROT OP_NUMNOTEQUAL', 'OP_TUCK OP_NUMNOTEQUAL'],
  ['OP_DUP OP_ROT OP_ADD', 'OP_TUCK OP_ADD'],
  ['OP_DUP OP_ROT OP_MUL', 'OP_TUCK OP_MUL'],

  // OP_ROT OP_SWAP <unary> <op> => <unary> OP_ROT <op> (reduces op count & hot-loop cost)
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_ADD', 'OP_BIN2NUM OP_ROT OP_ADD'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_MUL', 'OP_BIN2NUM OP_ROT OP_MUL'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_NUMEQUAL', 'OP_BIN2NUM OP_ROT OP_NUMEQUAL'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_NUMEQUALVERIFY', 'OP_BIN2NUM OP_ROT OP_NUMEQUALVERIFY'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_EQUAL', 'OP_BIN2NUM OP_ROT OP_EQUAL'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_EQUALVERIFY', 'OP_BIN2NUM OP_ROT OP_EQUALVERIFY'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_LESSTHAN', 'OP_BIN2NUM OP_ROT OP_GREATERTHAN'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_GREATERTHAN', 'OP_BIN2NUM OP_ROT OP_LESSTHAN'],
  ['OP_ROT OP_SWAP OP_1ADD OP_ADD', 'OP_1ADD OP_ROT OP_ADD'],
  ['OP_ROT OP_SWAP OP_1SUB OP_ADD', 'OP_1SUB OP_ROT OP_ADD'],
  ['OP_ROT OP_SWAP OP_BIN2NUM OP_SWAP', 'OP_BIN2NUM OP_ROT'],
  ['OP_ROT OP_SWAP OP_1ADD OP_SWAP', 'OP_1ADD OP_ROT'],

  // Arithmetic & boolean identities
  ['OP_EQUAL OP_0 OP_NUMEQUAL', 'OP_EQUAL OP_NOT'],
  ['OP_NUMEQUAL OP_0 OP_NUMEQUAL', 'OP_NUMNOTEQUAL'],
  ['OP_NUMNOTEQUAL OP_NOT', 'OP_NUMEQUAL'],
  ['OP_0NOTEQUAL OP_NOT', 'OP_NOT'],
  ['OP_NEGATE OP_ABS', 'OP_ABS'],
  ['OP_ABS OP_ABS', 'OP_ABS'],
  ['OP_NEGATE OP_0NOTEQUAL', 'OP_0NOTEQUAL'],
  ['OP_ABS OP_0NOTEQUAL', 'OP_0NOTEQUAL'],
  ['OP_NEGATE OP_NOT', 'OP_NOT'],
  ['OP_ABS OP_NOT', 'OP_NOT'],
  ['OP_BIN2NUM OP_BIN2NUM', 'OP_BIN2NUM'],
  ['OP_SWAP OP_SUB OP_NEGATE', 'OP_SUB'],

  // Round-2 mined Z3-verified unconditional rewrites (0 assumptions, opCost(after) <= opCost(before))
  ['OP_DUP OP_DUP OP_DUP', 'OP_DUP OP_2DUP'],
  ['OP_DUP OP_1ADD OP_OVER OP_SWAP', 'OP_DUP OP_DUP OP_1ADD'],
  ['OP_DUP OP_1SUB OP_OVER OP_SWAP', 'OP_DUP OP_DUP OP_1SUB'],
  ['OP_DUP OP_BIN2NUM OP_OVER OP_SWAP', 'OP_DUP OP_DUP OP_BIN2NUM'],
  ['OP_DUP OP_NEGATE OP_OVER OP_SWAP', 'OP_DUP OP_DUP OP_NEGATE'],
  ['OP_DUP OP_ABS OP_OVER OP_SWAP', 'OP_DUP OP_DUP OP_ABS'],
  ['OP_DUP OP_NOT OP_OVER OP_SWAP', 'OP_DUP OP_DUP OP_NOT'],
  ['OP_DUP OP_0NOTEQUAL OP_OVER OP_SWAP', 'OP_DUP OP_DUP OP_0NOTEQUAL'],
  ['OP_VERIFY OP_3 OP_ROLL OP_4 OP_ROLL OP_3 OP_ROLL', 'OP_VERIFY OP_SWAP OP_TOALTSTACK OP_2SWAP OP_SWAP OP_FROMALTSTACK'],
  ['OP_SUB OP_0 OP_NUMEQUAL', 'OP_SUB OP_NOT'],
  ['OP_ADD OP_0 OP_NUMEQUAL', 'OP_ADD OP_NOT'],
  ['OP_MUL OP_0 OP_NUMEQUAL', 'OP_MUL OP_NOT'],
  ['OP_DIV OP_0 OP_NUMEQUAL', 'OP_DIV OP_NOT'],
  ['OP_MOD OP_0 OP_NUMEQUAL', 'OP_MOD OP_NOT'],
  ['OP_NOT OP_NOT OP_NOT', 'OP_NOT'],
  ['OP_NOT OP_0NOTEQUAL', 'OP_NOT'],
  ['OP_0NOTEQUAL OP_0NOTEQUAL', 'OP_0NOTEQUAL'],
  ['OP_NOT OP_ABS', 'OP_NOT'],
  ['OP_0NOTEQUAL OP_ABS', 'OP_0NOTEQUAL'],
] as [string, string][];
