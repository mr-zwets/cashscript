// Unit tests for packed structs (#27) and inline `asm function` bodies in @cashscript/analysis.
import { ConstrainedEntry, FunctionSummary, renderSummaryText, summarizeString, SummaryOptions } from '../src/index.js';
import { constrained, input, output, statusOf } from './helpers.js';

const summarise = (code: string, options: SummaryOptions = {}): FunctionSummary =>
  summarizeString(code, options).functions[0];

describe('packed structs (#27)', () => {
  it('analyses multi-field struct reading, .with(), destructuring, int32/int64, and covenant checks with 0 notAnalysed', () => {
    const code = `
      struct VaultState {
        int32 nonce;
        int64 balance;
        bytes20 owner;
      }

      contract Vault(bytes32 expectedCat) {
        function update(int delta) {
          require(this.activeInputIndex == 0);
          require(tx.outputs.length == 1);
          VaultState cur = VaultState.check(tx.inputs[0].nftCommitment);
          VaultState { nonce, balance, owner } = cur;
          require(delta > 0);
          require(owner != 0x0000000000000000000000000000000000000000);
          VaultState next = cur.with({ nonce: nonce + 1, balance: balance + delta });
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == expectedCat + 0x01);
          require(tx.outputs[0].value == tx.inputs[0].value + delta);
          require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);
          require(tx.outputs[0].nftCommitment == next);
        }
      }
    `;

    const summary = summarizeString(code);
    const f = summary.functions[0];

    expect(f.accounting.complete).toBe(true);
    expect(f.accounting.notAnalysed).toBe(0);
    expect(f.notAnalysed).toEqual([]);
    expect(f.activeInputIndex).toEqual({ kind: 'fixed', index: 0 });
    expect(f.outputCount.exact).toBe(1);

    // Safe struct cast injects a 32-byte length check on in[0].nftCommitment
    const inCommit = constrained(input(f, '0'), 'nftCommitment');
    expect(inCommit.some((e) => e.projection === '.length' && e.operator === '==' && 'value' in e && e.value === '32')).toBe(
      true,
    );
    // Destructured owner field (last field at offset 12) maps to bytes [12:] of in[0].nftCommitment
    expect(inCommit.some((e) => e.projection === '[12:]' && e.operator === '!=')).toBe(true);

    // Covenant output constraints are all recognised
    expect(constrained(output(f, '0'), 'lockingBytecode')[0]).toMatchObject({
      strength: 'copiedFromInput',
      copiedFrom: '0',
    });
    expect(constrained(output(f, '0'), 'tokenCategory')[0]).toMatchObject({
      operator: '==',
      strength: 'constant',
    });
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({
      operator: '==',
      strength: 'functionArgument',
    });
    expect(constrained(output(f, '0'), 'nftCommitment')[0]).toMatchObject({
      operator: '==',
      value: 'next',
    });

    // No synthetic compiler temporaries (`($struct_0)`) leaked into definitions or rendered text
    expect(Object.keys(f.definitions).some((name) => name.startsWith('($'))).toBe(false);
    expect(renderSummaryText(summary)).not.toContain('($struct_');
  });

  it('analyses nested structs, dynamic-tail structs, struct literals, and unsafe casts', () => {
    const code = `
      struct Header {
        int32 version;
        bytes4 tag;
      }

      struct Envelope {
        Header header;
        int64 amount;
        bytes memo;
      }

      contract Relay() {
        function forward(Envelope extra) {
          require(this.activeInputIndex == 0);
          Envelope env = Envelope.unsafe(tx.inputs[0].nftCommitment);
          require(env.header.version == 1);
          require(env.amount >= 1000);
          Header nextHeader = Header({ version: env.header.version + 1, tag: env.header.tag });
          Envelope nextEnv = env.with({ header: nextHeader, memo: extra.memo });
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].value == tx.inputs[0].value);
          require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
          require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);
          require(tx.outputs[0].nftCommitment == nextEnv);
        }
      }
    `;

    const enforced = summarise(code, { enforceFunctionParameterTypes: true });
    expect(enforced.accounting.complete).toBe(true);
    expect(enforced.accounting.notAnalysed).toBe(0);
    expect(enforced.notAnalysed).toEqual([]);

    // Dynamic-tail struct parameter receives a runtime minimum-length check when parameter types are enforced
    expect(enforced.otherChecks.some((c) => c.expression === 'extra.length >= 16')).toBe(true);

    // Unsafe cast does NOT inject a length check on in[0].nftCommitment
    const inCommit = constrained(input(enforced, '0'), 'nftCommitment');
    expect(inCommit.some((e) => e.projection === '.length')).toBe(false);
    // Nested field access composes to a single range projection: int([0:4]) and int([8:16])
    expect(
      inCommit.some((e) => e.projection === 'int([0:4])' && e.operator === '==' && 'value' in e && e.value === '1'),
    ).toBe(true);
    expect(
      inCommit.some((e) => e.projection === 'int([8:16])' && e.operator === '>=' && 'value' in e && e.value === '1000'),
    ).toBe(true);

    // Without parameter type enforcement, the dynamic-tail param length guard is absent
    const unenforced = summarise(code, { enforceFunctionParameterTypes: false });
    expect(unenforced.accounting.complete).toBe(true);
    expect(unenforced.accounting.notAnalysed).toBe(0);
    expect(unenforced.otherChecks.some((c) => c.expression === 'extra.length >= 16')).toBe(false);
  });

  it('analyses struct destructuring on unbounded bytes and enforces length check', () => {
    const code = `
      struct Pair {
        int32 left;
        int32 right;
      }

      contract Splitter() {
        function spend() {
          Pair { left, right } = Pair.check(tx.inputs[0].nftCommitment);
          require(tx.outputs[0].value == left + right);
        }
      }
    `;

    const f = summarise(code);
    expect(f.accounting.complete).toBe(true);
    expect(f.accounting.notAnalysed).toBe(0);
    expect(f.notAnalysed).toEqual([]);
    expect(constrained(input(f, '0'), 'nftCommitment')[0]).toMatchObject({
      projection: '.length',
      operator: '==',
      value: '8',
    });
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({
      operator: '==',
      value: 'left + right',
      strength: 'expression',
    });
  });

  it('analyses StructName.unsafe(), uint32 Y2038 unsigned read/write, and multi-function struct contracts with 0 notAnalysed', () => {
    const code = `
      struct Schedule {
        uint32 unlockAt;
        bytes20 beneficiary;
      }

      contract TimelockVault() {
        function extend(int delta) {
          require(this.activeInputIndex == 0);
          require(delta > 0);
          Schedule s = Schedule.unsafe(tx.inputs[0].nftCommitment);
          require(s.unlockAt >= 2500000000);
          Schedule next = s.with({ unlockAt: s.unlockAt + delta });
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].value == tx.inputs[0].value);
          require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
          require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);
          require(tx.outputs[0].nftCommitment == next);
        }

        function claim() {
          require(this.activeInputIndex == 0);
          Schedule { unlockAt, beneficiary } = Schedule.check(tx.inputs[0].nftCommitment);
          require(tx.time >= unlockAt);
          require(tx.outputs[0].lockingBytecode == new LockingBytecodeP2PKH(beneficiary));
          require(tx.outputs[0].value >= 1000);
        }
      }
    `;

    const summary = summarizeString(code);
    expect(summary.functions).toHaveLength(2);

    const [extendFn, claimFn] = summary.functions;

    // extend(): StructName.unsafe() emits no length guard; uint32 write emits a range check and 0 notAnalysed
    expect(extendFn.accounting.complete).toBe(true);
    expect(extendFn.accounting.notAnalysed).toBe(0);
    expect(extendFn.notAnalysed).toEqual([]);
    const inCommit = constrained(input(extendFn, '0'), 'nftCommitment');
    expect(inCommit.some((e) => e.projection === '.length')).toBe(false);
    expect(constrained(output(extendFn, '0'), 'nftCommitment')[0]).toMatchObject({
      operator: '==',
      value: 'next',
    });

    // claim(): destructuring unbounded bytes enforces length == 24, checks tx.time >= unlockAt, pays beneficiary
    expect(claimFn.accounting.complete).toBe(true);
    expect(claimFn.accounting.notAnalysed).toBe(0);
    expect(claimFn.notAnalysed).toEqual([]);
    expect(constrained(input(claimFn, '0'), 'nftCommitment')[0]).toMatchObject({
      projection: '.length',
      operator: '==',
      value: '24',
    });
    expect(claimFn.timeChecks.some((t) => t.expression.includes('tx.time >='))).toBe(true);
    expect(constrained(output(claimFn, '0'), 'lockingBytecode')[0]).toMatchObject({
      operator: '==',
      strength: 'expression',
    });
  });

  it('analyses StructName.check() on dynamic-tail structs and Unlock 1 bare destructuring with 0 notAnalysed', () => {
    const code = `
      struct Receipt {
        byte tag;
        int32 amount;
        bytes memo;
      }

      contract ReceiptVault() {
        function checkedPartial() {
          Receipt { tag } = Receipt.check(tx.inputs[0].nftCommitment);
          require(tag == 0x01);
        }

        function unlockOneDestructure() {
          Receipt { tag, amount } = tx.inputs[0].nftCommitment;
          require(tag == 0x01);
          require(amount > 0);
        }
      }
    `;

    const summary = summarizeString(code);
    const [checkedFn, unlockOneFn] = summary.functions;

    expect(checkedFn.accounting.complete).toBe(true);
    expect(checkedFn.accounting.notAnalysed).toBe(0);
    expect(
      constrained(input(checkedFn, '0'), 'nftCommitment').some(
        (e) => e.projection === '.length' && e.operator === '>=' && 'value' in e && e.value === '5',
      ),
    ).toBe(true);

    expect(unlockOneFn.accounting.complete).toBe(true);
    expect(unlockOneFn.accounting.notAnalysed).toBe(0);
    expect(constrained(input(unlockOneFn, '0'), 'nftCommitment').some((e) => e.projection === '.length')).toBe(false);
  });
});

describe('inline asm functions (asmBody)', () => {
  it('models pure single-return and multi-return asm functions symbolically with 0 notAnalysed', () => {
    const code = `
      asm function doubleHash(bytes data) returns (bytes32) {
        OP_SHA256 OP_SHA256
      }

      asm function sumAndDiff(int a, int b) returns (int, int) {
        OP_2DUP OP_ADD OP_ROT OP_ROT OP_SUB
      }

      contract AsmVault(bytes32 seed) {
        function spend(int fee) {
          require(this.activeInputIndex == 0);
          require(tx.outputs.length == 2);
          bytes32 tag = doubleHash(seed);
          (int total, int net) = sumAndDiff(tx.inputs[0].value, fee);
          require(total > 0);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
          require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);
          require(tx.outputs[0].nftCommitment == tag);
          require(tx.outputs[0].value == net);
          require(tx.outputs[1].value >= fee);
        }
      }
    `;

    const f = summarise(code);
    expect(f.accounting.complete).toBe(true);
    expect(f.accounting.notAnalysed).toBe(0);
    expect(f.notAnalysed).toEqual([]);
    expect(f.activeInputIndex).toEqual({ kind: 'fixed', index: 0 });
    expect(f.outputCount.exact).toBe(2);

    // Pure asm call on constructor param is constant-like
    const commitEntry = constrained(output(f, '0'), 'nftCommitment')[0] as ConstrainedEntry & { value: string };
    expect(commitEntry).toMatchObject({
      operator: '==',
      value: 'tag',
      strength: 'constant',
    });
    expect(f.definitions.tag).toEqual('doubleHash(seed)');

    // Multi-return pure asm call preserves tuple bindings and functionArgument strength
    const valEntry = constrained(output(f, '0'), 'value')[0] as ConstrainedEntry & { value: string };
    expect(valEntry).toMatchObject({
      operator: '==',
      value: 'net',
      strength: 'functionArgument',
    });
    expect(f.definitions.net).toEqual('sumAndDiff#1(in[0].value, fee)');
    expect(f.definitions.total).toEqual('sumAndDiff#0(in[0].value, fee)');
  });

  it('records OP_VERIFY inside an asm function honestly as notAnalysed while keeping other covenant checks analysed', () => {
    const code = `
      asm function assertPositive(int x) returns (int) {
        OP_DUP OP_0 OP_GREATERTHAN OP_VERIFY
      }

      asm function checkOutputVal(int v) {
        OP_0 OP_GREATERTHAN OP_VERIFY
      }

      contract Guarded() {
        function spend(int amount) {
          require(this.activeInputIndex == 0);
          int checked = assertPositive(amount);
          checkOutputVal(tx.outputs[1].value);
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].value == checked);
        }
      }
    `;

    const f = summarise(code);
    expect(f.accounting.complete).toBe(true);
    expect(f.accounting.checks).toBe(5);
    expect(f.accounting.analysed).toBe(3);
    expect(f.accounting.notAnalysed).toBe(2);
    expect(f.notAnalysed.map((n) => n.reason)).toEqual([
      "asm function 'assertPositive' executes OP_VERIFY which is not analysed",
      "asm function 'checkOutputVal' executes OP_VERIFY which is not analysed",
    ]);

    // Caller constraints remain fully analysed
    expect(constrained(output(f, '0'), 'lockingBytecode')[0]).toMatchObject({ strength: 'copiedFromInput' });
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({
      operator: '==',
      value: 'checked',
      strength: 'functionArgument',
    });

    // Passing tx.outputs[1].value into an unanalysed OP_VERIFY asm call marks out[1].value as notAnalysed
    expect(statusOf(output(f, '1'), 'value')).toEqual(['notAnalysed']);
  });

  it('marks impure introspection and OP_DEPTH asm functions as opaque without tainting unrelated requires', () => {
    const code = `
      asm function readOutVal(int idx) returns (int) {
        OP_OUTPUTVALUE
      }

      asm function stackDepth() returns (int) {
        OP_DEPTH
      }

      asm function enforceOut0(int expected) {
        OP_0 OP_OUTPUTVALUE OP_NUMEQUALVERIFY
      }

      contract Mixed() {
        function spend() {
          require(readOutVal(0) == 1000);
          require(stackDepth() == stackDepth());
          enforceOut0(1000);
          require(tx.outputs[1].value == 2000);
        }
      }
    `;

    const f = summarise(code);
    expect(f.accounting.complete).toBe(true);
    expect(f.accounting.checks).toBe(4);
    expect(f.accounting.analysed).toBe(1);
    expect(f.accounting.notAnalysed).toBe(3);

    // stackDepth() == stackDepth() must NOT be folded to "always true"
    expect(f.otherChecks).toEqual([]);
    expect(f.notAnalysed.some((n) => n.reason.includes('OP_OUTPUTVALUE'))).toBe(true);
    expect(f.notAnalysed.some((n) => n.reason.includes('OP_DEPTH'))).toBe(true);
    expect(f.notAnalysed.some((n) => n.reason.includes('OP_NUMEQUALVERIFY'))).toBe(true);

    // Unrelated covenant check stays analysed
    expect(constrained(output(f, '1'), 'value')[0]).toMatchObject({ operator: '==', value: '2000', strength: 'constant' });

    // Output introspection inside impure asm flags furtherOutputs value as notAnalysed
    expect(f.furtherOutputs).toMatchObject({ kind: 'notAnalysed', fields: ['value'] });
  });

  it('handles combined packed structs and pure asm function helpers together', () => {
    const code = `
      struct Counter {
        int32 step;
        bytes20 owner;
      }

      asm function bumpStep(int n) returns (int) {
        OP_1ADD
      }

      contract Combined() {
        function next() {
          require(this.activeInputIndex == 0);
          Counter c = Counter.check(tx.inputs[0].nftCommitment);
          Counter updated = c.with({ step: bumpStep(c.step) });
          require(tx.outputs[0].lockingBytecode == tx.inputs[0].lockingBytecode);
          require(tx.outputs[0].value == tx.inputs[0].value);
          require(tx.outputs[0].tokenCategory == tx.inputs[0].tokenCategory);
          require(tx.outputs[0].tokenAmount == tx.inputs[0].tokenAmount);
          require(tx.outputs[0].nftCommitment == updated);
        }
      }
    `;

    const f = summarise(code);
    expect(f.accounting.complete).toBe(true);
    expect(f.accounting.notAnalysed).toBe(0);
    expect(f.notAnalysed).toEqual([]);
    expect(f.observations).toEqual([]);
    expect(constrained(output(f, '0'), 'nftCommitment')[0]).toMatchObject({
      operator: '==',
      value: 'updated',
      strength: 'expression',
    });
  });

  it('records TIMELOCK_OPS (OP_CHECKLOCKTIMEVERIFY / OP_CHECKSEQUENCEVERIFY) in asm functions as notAnalysed', () => {
    const code = `
      asm function checkAbsTime(int t) {
        OP_CHECKLOCKTIMEVERIFY OP_DROP
      }

      asm function checkRelAge(int a) {
        OP_CHECKSEQUENCEVERIFY OP_DROP
      }

      contract AsmTimelocks() {
        function spend() {
          checkAbsTime(500000);
          checkRelAge(10);
          require(tx.outputs[0].value == 1000);
        }
      }
    `;

    const f = summarise(code);
    expect(f.accounting.complete).toBe(true);
    expect(f.accounting.checks).toBe(3);
    expect(f.accounting.analysed).toBe(1);
    expect(f.accounting.notAnalysed).toBe(2);
    expect(f.notAnalysed.some((n) => n.reason.includes('OP_CHECKLOCKTIMEVERIFY'))).toBe(true);
    expect(f.notAnalysed.some((n) => n.reason.includes('OP_CHECKSEQUENCEVERIFY'))).toBe(true);
    expect(constrained(output(f, '0'), 'value')[0]).toMatchObject({ operator: '==', value: '1000', strength: 'constant' });
  });

  it('propagates output reads from impure asm feeding verifying asm and from branch guards around verifying asm', () => {
    const impureIntoVerify = summarise(`
      asm function readOutVal(int idx) returns (int) {
        OP_OUTPUTVALUE
      }

      asm function assertPos(int x) {
        OP_0 OP_GREATERTHAN OP_VERIFY
      }

      contract T() {
        function f() {
          int v = readOutVal(0);
          assertPos(v);
          require(tx.outputs[1].value == 1000);
        }
      }
    `);

    expect(impureIntoVerify.accounting.complete).toBe(true);
    expect(impureIntoVerify.accounting.notAnalysed).toBe(1);
    expect(impureIntoVerify.furtherOutputs).toMatchObject({ kind: 'notAnalysed', fields: ['value'] });
    expect(constrained(output(impureIntoVerify, '1'), 'value')[0]).toMatchObject({ operator: '==', value: '1000' });

    const guardedVerify = summarise(`
      asm function assertPos(int x) {
        OP_0 OP_GREATERTHAN OP_VERIFY
      }

      contract T() {
        function f(int x) {
          if (tx.outputs[0].value > 500) {
            assertPos(x);
          }
          require(tx.outputs[1].value == 1000);
        }
      }
    `);

    expect(guardedVerify.accounting.complete).toBe(true);
    expect(guardedVerify.accounting.notAnalysed).toBe(1);
    expect(statusOf(output(guardedVerify, '0'), 'value')).toEqual(['notAnalysed']);
    expect(constrained(output(guardedVerify, '1'), 'value')[0]).toMatchObject({ operator: '==', value: '1000' });
  });

  it('propagates impure asm output reads appearing in if guards and for loop bounds', () => {
    const inGuard = summarise(`
      asm function readOutVal(int idx) returns (int) {
        OP_OUTPUTVALUE
      }

      contract T() {
        function f() {
          if (readOutVal(0) > 500) {
            require(tx.outputs[1].value == 1000);
          }
          require(tx.inputs.length >= 1);
        }
      }
    `);

    expect(inGuard.accounting.complete).toBe(true);
    expect(inGuard.accounting.notAnalysed).toBe(1);
    expect(inGuard.furtherOutputs).toMatchObject({ kind: 'notAnalysed', fields: ['value'] });

    const inLoopBound = summarise(`
      asm function readOutVal(int idx) returns (int) {
        OP_OUTPUTVALUE
      }

      contract T() {
        function f() {
          for (int i = 0; i < readOutVal(0); i++) {
            require(tx.outputs[i].tokenCategory == 0x);
          }
          require(tx.inputs.length >= 1);
        }
      }
    `);

    expect(inLoopBound.accounting.complete).toBe(true);
    expect(inLoopBound.accounting.notAnalysed).toBe(1);
    expect(inLoopBound.furtherOutputs.kind).toBe('notAnalysed');
    if (inLoopBound.furtherOutputs.kind === 'notAnalysed') {
      expect(inLoopBound.furtherOutputs.fields).toContain('value');
    }
  });
});
