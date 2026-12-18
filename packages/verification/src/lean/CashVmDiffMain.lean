/-
  CashVmDiffMain.lean
  Batch differential-testing runner for `CashVmKernel.execFuel` + BCH `CLEANSTACK`.

  Reads a batch of concrete BCH_2026_05 VM test cases from a file path passed as argv[0]
  (or stdin if no argument is given), runs the exact verified `CashTokens.VM.execFuel`
  evaluator over each case, and prints one line per case:
    `<id>|ACCEPT|<stackHexCsv>`
    `<id>|REJECT|<EXEC_FAIL|CLEANSTACK_OR_FALSE>|<stackHexCsv>`

  Line format (fields separated by `|`):
    `id|activeIdx|scriptsHex|categoriesHex|inputsSpec|outputsSpec|initStackHex|scriptOps`
-/

import CashTokensModel
import CashVmKernel

open CashTokens
open CashTokens.VM

namespace CashTokens.DiffMain

private def pad32 (bs : ByteVec) : ByteVec :=
  (bs ++ List.replicate 32 0x00).take 32

private theorem pad32_len (bs : ByteVec) : (pad32 bs).length = 32 := by
  unfold pad32
  simp [List.length_take, List.length_append, List.length_replicate]

private def mkScriptBytes (s0 s1 s2 s3 s4 : ByteVec) : ScriptKind → ByteVec
  | .mintGuard => s0
  | .minter    => s1
  | .vault     => s2
  | .proof     => s3
  | .external  => s4

private def mkRuntimeEncoding (cats : Array ByteVec) (s0 s1 s2 s3 s4 : ByteVec) : Option TxEncoding :=
  if h :
      s0 ≠ s1 ∧ s0 ≠ s2 ∧ s0 ≠ s3 ∧ s0 ≠ s4 ∧
      s1 ≠ s2 ∧ s1 ≠ s3 ∧ s1 ≠ s4 ∧
      s2 ≠ s3 ∧ s2 ≠ s4 ∧
      s3 ≠ s4 then
    some
      { catBytes := fun c => pad32 (cats.getD c [])
        catLen := fun c => pad32_len (cats.getD c [])
        catInjectiveAt := fun _ => False
        catInj := fun _ _ hf _ => False.elim hf
        scriptBytes := mkScriptBytes s0 s1 s2 s3 s4
        scriptInj := fun a b hab => by
          obtain ⟨h01, h02, h03, h04, h12, h13, h14, h23, h24, h34⟩ := h
          cases a <;> cases b <;> simp [mkScriptBytes] at hab <;> first
            | rfl
            | exact absurd hab h01
            | exact absurd hab h02
            | exact absurd hab h03
            | exact absurd hab h04
            | exact absurd hab.symm h01
            | exact absurd hab h12
            | exact absurd hab h13
            | exact absurd hab h14
            | exact absurd hab.symm h02
            | exact absurd hab.symm h12
            | exact absurd hab h23
            | exact absurd hab h24
            | exact absurd hab.symm h03
            | exact absurd hab.symm h13
            | exact absurd hab.symm h23
            | exact absurd hab h34
            | exact absurd hab.symm h04
            | exact absurd hab.symm h14
            | exact absurd hab.symm h24
            | exact absurd hab.symm h34 }
  else
    none

private def hexVal (c : Char) : Option Nat :=
  if '0' ≤ c && c ≤ '9' then some (c.toNat - '0'.toNat)
  else if 'a' ≤ c && c ≤ 'f' then some (c.toNat - 'a'.toNat + 10)
  else if 'A' ≤ c && c ≤ 'F' then some (c.toNat - 'A'.toNat + 10)
  else none

private def parseHexCharsAux (acc : ByteVec) : List Char → Option ByteVec
  | [] => some acc.reverse
  | a :: b :: rest =>
    match hexVal a, hexVal b with
    | some hi, some lo => parseHexCharsAux (UInt8.ofNat (hi * 16 + lo) :: acc) rest
    | _, _ => none
  | _ => none

private def parseHexChars (cs : List Char) : Option ByteVec :=
  parseHexCharsAux [] cs

private def parseHexBytes (s : String) : Option ByteVec :=
  let trimmed := s.trim
  let body := if trimmed.startsWith "0x" then trimmed.drop 2 else trimmed
  parseHexChars body.toList

private def hexDigit (n : Nat) : Char :=
  if n < 10 then Char.ofNat ('0'.toNat + n)
  else Char.ofNat ('a'.toNat + (n - 10))

private def bytesToHex (bs : ByteVec) : String :=
  let chars := bs.foldr (fun b acc => hexDigit (b.toNat / 16) :: hexDigit (b.toNat % 16) :: acc) []
  "0x" ++ String.mk chars

private def stackToCsv (stk : List ByteVec) : String :=
  match stk with
  | [] => "-"
  | _  => String.intercalate "," (stk.map bytesToHex)

private def parseScriptKind (s : String) : Option ScriptKind :=
  match s.trim with
  | "0" | "mintGuard" => some .mintGuard
  | "1" | "minter"    => some .minter
  | "2" | "vault"     => some .vault
  | "3" | "proof"     => some .proof
  | "4" | "external"  => some .external
  | _                 => none

private def parseCapability (s : String) : Option (Option Capability) :=
  match s.trim with
  | "none" => some none
  | "imm"  => some (some .immutable)
  | "mut"  => some (some .mutable)
  | "mint" => some (some .minting)
  | _      => none

private def parseIntStr (s : String) : Option Int :=
  let t := s.trim
  if t.startsWith "-" then
    (t.drop 1).toNat?.map (fun n => -(n : Int))
  else
    t.toNat?.map (fun n => (n : Int))

private def parseTokenSpec (tokStr : String) : Option (Option TokenData) :=
  let t := tokStr.trim
  if t == "none" then
    some none
  else
    match t.splitOn ";" with
    | [catStr, amtStr, capStr] => do
      let cat ← catStr.trim.toNat?
      let amt ← amtStr.trim.toNat?
      let cap ← parseCapability capStr
      some (some { category := cat, ftAmount := amt, nftCap := cap })
    | [catStr, amtStr, capStr, commitStr] => do
      let cat ← catStr.trim.toNat?
      let amt ← amtStr.trim.toNat?
      let cap ← parseCapability capStr
      let commit ← if commitStr.trim == "-" then some [] else parseHexBytes commitStr
      some (some { category := cat, ftAmount := amt, nftCap := cap, nftCommitment := commit })
    | _ => none

private def parseUtxo (s : String) : Option Utxo := do
  let parts := s.trim.splitOn ":"
  match parts with
  | [skStr, valStr, tokStr] =>
    let sk ← parseScriptKind skStr
    let val ← valStr.trim.toNat?
    let tok ← parseTokenSpec tokStr
    some { script := sk, value := val, token := tok }
  | [skStr, valStr, tokStr, txidStr, voutStr, seqStr] =>
    let sk ← parseScriptKind skStr
    let val ← valStr.trim.toNat?
    let tok ← parseTokenSpec tokStr
    let txid ← if txidStr.trim == "-" then some [] else parseHexBytes txidStr
    let vout ← voutStr.trim.toNat?
    let seq ← seqStr.trim.toNat?
    some { script := sk, value := val, token := tok, outpointTxid := txid, outpointVout := vout, sequence := seq }
  | _ => none

private def parseUtxoList (s : String) : Option (List Utxo) :=
  let t := s.trim
  if t == "-" || t.isEmpty then some []
  else (t.splitOn ",").mapM parseUtxo

private def parseHexList (s : String) : Option (List ByteVec) :=
  let t := s.trim
  if t == "-" || t.isEmpty then some []
  else (t.splitOn ",").mapM parseHexBytes

private def parseOp (tok : String) : Option Op :=
  if tok.startsWith "PUSH:" then do
    let bs ← parseHexBytes (tok.drop 5)
    some (.OP_PUSHBYTES bs)
  else
    match tok with
    | "OP_0" | "OP_FALSE"       => some .OP_0
    | "OP_1NEGATE"              => some .OP_1NEGATE
    | "OP_1" | "OP_TRUE"        => some .OP_1
    | "OP_2"                    => some .OP_2
    | "OP_3"                    => some .OP_3
    | "OP_4"                    => some .OP_4
    | "OP_5"                    => some .OP_5
    | "OP_6"                    => some .OP_6
    | "OP_7"                    => some .OP_7
    | "OP_8"                    => some .OP_8
    | "OP_9"                    => some .OP_9
    | "OP_10"                   => some .OP_10
    | "OP_11"                   => some .OP_11
    | "OP_12"                   => some .OP_12
    | "OP_13"                   => some .OP_13
    | "OP_14"                   => some .OP_14
    | "OP_15"                   => some .OP_15
    | "OP_16"                   => some .OP_16
    | "OP_DUP"                  => some .OP_DUP
    | "OP_DROP"                 => some .OP_DROP
    | "OP_2DROP"                => some .OP_2DROP
    | "OP_SWAP"                 => some .OP_SWAP
    | "OP_OVER"                 => some .OP_OVER
    | "OP_ROT"                  => some .OP_ROT
    | "OP_NIP"                  => some .OP_NIP
    | "OP_TUCK"                 => some .OP_TUCK
    | "OP_PICK"                 => some .OP_PICK
    | "OP_ROLL"                 => some .OP_ROLL
    | "OP_DEPTH"                => some .OP_DEPTH
    | "OP_TOALTSTACK"           => some .OP_TOALTSTACK
    | "OP_FROMALTSTACK"         => some .OP_FROMALTSTACK
    | "OP_CAT"                    => some .OP_CAT
    | "OP_SPLIT"                  => some .OP_SPLIT
    | "OP_NUM2BIN"                => some .OP_NUM2BIN
    | "OP_BIN2NUM"                => some .OP_BIN2NUM
    | "OP_SIZE"                   => some .OP_SIZE
    | "OP_REVERSEBYTES"           => some .OP_REVERSEBYTES
    | "OP_INVERT"                 => some .OP_INVERT
    | "OP_AND"                    => some .OP_AND
    | "OP_OR"                     => some .OP_OR
    | "OP_XOR"                    => some .OP_XOR
    | "OP_LSHIFTNUM"              => some .OP_LSHIFTNUM
    | "OP_RSHIFTNUM"              => some .OP_RSHIFTNUM
    | "OP_LSHIFTBIN"              => some .OP_LSHIFTBIN
    | "OP_RSHIFTBIN"              => some .OP_RSHIFTBIN
    | "OP_1ADD"                   => some .OP_1ADD
    | "OP_1SUB"                   => some .OP_1SUB
    | "OP_NEGATE"                 => some .OP_NEGATE
    | "OP_ABS"                    => some .OP_ABS
    | "OP_ADD"                    => some .OP_ADD
    | "OP_SUB"                    => some .OP_SUB
    | "OP_MUL"                    => some .OP_MUL
    | "OP_DIV"                    => some .OP_DIV
    | "OP_MOD"                    => some .OP_MOD
    | "OP_MIN"                    => some .OP_MIN
    | "OP_MAX"                    => some .OP_MAX
    | "OP_WITHIN"                 => some .OP_WITHIN
    | "OP_NOT"                    => some .OP_NOT
    | "OP_0NOTEQUAL"              => some .OP_0NOTEQUAL
    | "OP_BOOLAND"                => some .OP_BOOLAND
    | "OP_BOOLOR"                 => some .OP_BOOLOR
    | "OP_EQUAL"                  => some .OP_EQUAL
    | "OP_EQUALVERIFY"            => some .OP_EQUALVERIFY
    | "OP_NUMEQUAL"               => some .OP_NUMEQUAL
    | "OP_NUMEQUALVERIFY"         => some .OP_NUMEQUALVERIFY
    | "OP_NUMNOTEQUAL"            => some .OP_NUMNOTEQUAL
    | "OP_LESSTHAN"               => some .OP_LESSTHAN
    | "OP_GREATERTHAN"            => some .OP_GREATERTHAN
    | "OP_LESSTHANOREQUAL"        => some .OP_LESSTHANOREQUAL
    | "OP_GREATERTHANOREQUAL"     => some .OP_GREATERTHANOREQUAL
    | "OP_VERIFY"                 => some .OP_VERIFY
    | "OP_INPUTINDEX"             => some .OP_INPUTINDEX
    | "OP_TXVERSION"              => some .OP_TXVERSION
    | "OP_TXINPUTCOUNT"           => some .OP_TXINPUTCOUNT
    | "OP_TXOUTPUTCOUNT"          => some .OP_TXOUTPUTCOUNT
    | "OP_TXLOCKTIME"             => some .OP_TXLOCKTIME
    | "OP_UTXOVALUE"              => some .OP_UTXOVALUE
    | "OP_UTXOBYTECODE"           => some .OP_UTXOBYTECODE
    | "OP_OUTPOINTTXHASH"         => some .OP_OUTPOINTTXHASH
    | "OP_OUTPOINTINDEX"          => some .OP_OUTPOINTINDEX
    | "OP_INPUTSEQUENCENUMBER"    => some .OP_INPUTSEQUENCENUMBER
    | "OP_OUTPUTVALUE"            => some .OP_OUTPUTVALUE
    | "OP_OUTPUTBYTECODE"         => some .OP_OUTPUTBYTECODE
    | "OP_UTXOTOKENCATEGORY"      => some .OP_UTXOTOKENCATEGORY
    | "OP_UTXOTOKENCOMMITMENT"    => some .OP_UTXOTOKENCOMMITMENT
    | "OP_UTXOTOKENAMOUNT"        => some .OP_UTXOTOKENAMOUNT
    | "OP_OUTPUTTOKENCATEGORY"    => some .OP_OUTPUTTOKENCATEGORY
    | "OP_OUTPUTTOKENCOMMITMENT"  => some .OP_OUTPUTTOKENCOMMITMENT
    | "OP_OUTPUTTOKENAMOUNT"      => some .OP_OUTPUTTOKENAMOUNT
    | "OP_DEFINE"                 => some .OP_DEFINE
    | "OP_INVOKE"                 => some .OP_INVOKE
    | "OP_IF"                     => some .OP_IF
    | "OP_NOTIF"                  => some .OP_NOTIF
    | "OP_ELSE"                   => some .OP_ELSE
    | "OP_ENDIF"                  => some .OP_ENDIF
    | "OP_BEGIN"                  => some .OP_BEGIN
    | "OP_UNTIL"                  => some .OP_UNTIL
    | _                           => none

private def parseOps (s : String) : Option (List Op) :=
  let t := s.trim
  if t == "-" || t.isEmpty then some []
  else
    let toks := (t.splitOn " ").filter (fun x => !x.isEmpty)
    toks.mapM parseOp

private def evalCaseFields
    (id idxStr scriptsStr catsStr insStr outsStr initStkStr opsStr verStr lockStr : String) : String :=
  match (do
    let activeIdx ← idxStr.trim.toNat?
    let scripts ← parseHexList scriptsStr
    let cats ← parseHexList catsStr
    let ins ← parseUtxoList insStr
    let outs ← parseUtxoList outsStr
    let initStk ← parseHexList initStkStr
    let ops ← parseOps opsStr
    let ver ← parseIntStr verStr
    let lock ← parseIntStr lockStr
    let s0 := scripts.getD 0 (canonicalScriptBytes .mintGuard)
    let s1 := scripts.getD 1 (canonicalScriptBytes .minter)
    let s2 := scripts.getD 2 (canonicalScriptBytes .vault)
    let s3 := scripts.getD 3 (canonicalScriptBytes .proof)
    let s4 := scripts.getD 4 (canonicalScriptBytes .external)
    pure (cats.toArray, s0, s1, s2, s3, s4, activeIdx, ins, outs, initStk, ops, ver, lock)) with
  | none => s!"{id}|ERROR|PARSE_FAILED|-|0"
  | some (catsArr, s0, s1, s2, s3, s4, activeIdx, ins, outs, initStk, ops, ver, lock) =>
    match mkRuntimeEncoding catsArr s0 s1 s2 s3 s4 with
    | none => s!"{id}|ERROR|DUPLICATE_SCRIPT_BYTES|-|0"
    | some enc =>
      let tx : Tx := { genesisCategory := 9999, inputs := ins, outputs := outs, version := ver, locktime := lock }
      let ctx : EvalCtx := { enc := enc, tx := tx, activeIdx := activeIdx }
      match execFuel 20000 ctx ops { stack := initStk } with
      | none => s!"{id}|REJECT|EXEC_FAIL|-|0"
      | some st =>
        if acceptsStack st.stack then
          s!"{id}|ACCEPT|{stackToCsv st.stack}|{st.opCost}"
        else
          s!"{id}|REJECT|CLEANSTACK_OR_FALSE|{stackToCsv st.stack}|{st.opCost}"

private def evalCaseLine (line : String) : String :=
  let parts := line.splitOn "|"
  match parts with
  | [id, idxStr, scriptsStr, catsStr, insStr, outsStr, initStkStr, opsStr] =>
    evalCaseFields id idxStr scriptsStr catsStr insStr outsStr initStkStr opsStr "2" "0"
  | [id, idxStr, scriptsStr, catsStr, insStr, outsStr, initStkStr, opsStr, verStr, lockStr] =>
    evalCaseFields id idxStr scriptsStr catsStr insStr outsStr initStkStr opsStr verStr lockStr
  | _ => s!"UNKNOWN|ERROR|BAD_FIELD_COUNT|-|0"

end CashTokens.DiffMain

private partial def readAllStdin (stdin : IO.FS.Stream) (acc : String := "") : IO String := do
  let line ← stdin.getLine
  if line.isEmpty then pure acc
  else readAllStdin stdin (acc ++ line)

def main (args : List String) : IO UInt32 := do
  let content ←
    match args with
    | path :: _ => IO.FS.readFile path
    | [] => readAllStdin (← IO.getStdin)
  for rawLine in content.splitOn "\n" do
    let line := rawLine.trim
    if !line.isEmpty && !line.startsWith "#" then
      IO.println (CashTokens.DiffMain.evalCaseLine line)
  pure 0
