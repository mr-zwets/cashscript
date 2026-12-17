import { readKindsFile } from '../../src/kinds/kinds.js';
import type { Counterexample, ModelToken } from '../../src/verify/result.js';
import { kindsFile } from '../support/corpus.js';
import { replay } from './replay.js';

// Two variants written as leak-free controls do leak: the verifier's abstract counterexamples on them did not replay as
// they were (their commitments are abstracted), and these hand-completed versions of the same transactions are accepted
// by the mock VM and break the kinds. No solver is needed: this is the VM and the judge only.

const token = (
  category: string,
  capability: ModelToken['capability'],
  length: number,
  reading: string,
  fungible = '0',
): ModelToken =>
  capability === 'fungible-only'
    ? { category, capability, fungible }
    : { category, capability, commitment: { length, firstByte: Number(reading) & 0xff, reading }, fungible };

const counterexample = (inputs: Counterexample['inputs'], outputs: Counterexample['outputs']): Counterexample => ({
  evidence: 'model',
  inputs,
  outputs,
  violation: 'hand-completed',
  note: '',
});

describe('leaks the corpus did not record', () => {
  it('u07 (fixed): a vote token parked on the Dao UTXO, plus a second one read as the vote, survives', async () => {
    const outcome = await replay(
      readKindsFile(kindsFile('u07-dao-vote-omission--fixed')),
      counterexample(
        [
          {
            index: 0,
            satoshis: '100000',
            lockedBy: 'Dao',
            runs: ['Dao.vote'],
            argumentLengths: {},
            token: token('vote', 'none', 4, '0'),
            outpoint: { tx: 0, index: 0 },
          },
          {
            index: 1,
            satoshis: '100000',
            lockedBy: 'attacker',
            runs: [],
            argumentLengths: {},
            token: token('vote', 'none', 4, '1'),
            outpoint: { tx: 1, index: 0 },
          },
        ],
        [
          { index: 0, satoshis: '1000', lockedBy: 'Dao', token: token('vote', 'none', 4, '1') },
          { index: 1, satoshis: '1000', lockedBy: 'attacker' },
        ],
      ),
    );
    expect(outcome).toMatchObject({
      accepted: true,
      invalidInputs: [],
      violations: ['output 0: single-use vote token survives'],
    });
  });

  it("u08 (fixed): the vote NFT's fungible tokens satisfy the OP_RETURN check and the NFT goes to the attacker", async () => {
    const outcome = await replay(
      readKindsFile(kindsFile('u08-dao-vote-op-return--fixed')),
      counterexample(
        [
          {
            index: 0,
            satoshis: '100000',
            lockedBy: 'Dao',
            runs: ['Dao.vote'],
            argumentLengths: {},
            token: token('foreign', 'minting', 4, '0'),
            outpoint: { tx: 0, index: 0 },
          },
          {
            index: 1,
            satoshis: '100000',
            lockedBy: 'attacker',
            runs: [],
            argumentLengths: {},
            token: token('vote', 'none', 0, '0', '2'),
            outpoint: { tx: 1, index: 0 },
          },
        ],
        [
          { index: 0, satoshis: '1000', lockedBy: 'Dao', token: token('foreign', 'minting', 4, '1') },
          { index: 1, satoshis: '0', lockedBy: 'burn', token: token('vote', 'fungible-only', 0, '0', '1') },
          { index: 2, satoshis: '1000', lockedBy: 'attacker', token: token('vote', 'none', 0, '0', '1') },
        ],
      ),
    );
    expect(outcome).toMatchObject({
      accepted: true,
      invalidInputs: [],
      violations: ['output 2: single-use vote token survives'],
    });
  });
});
