// cspell:ignore paryon paryonusd Tokensidecar
import { fileURLToPath } from 'node:url';
import { renderText, verify, type VerificationResult } from '../../src/index.js';

// The worked example: the public ParyonUSD v1 system (@paryonusd/contracts 1.1.0), at the bound its own verification
// project uses (9 inputs x 11 outputs). Opt in: VERIFY_EXAMPLE=1 and Z3_BIN (a run takes minutes).
//  - published.kinds.json: the origin-proof NFT is single use, and the published price contract lets a borrow keep it:
//    a counterexample;
//  - guarded.kinds.json: every price thread on PriceContractGuarded, which refuses that borrow: proved;
//  - in both, the authority NFTs (mutable and minting) of the system's categories stay on their contracts: proved.

const ENABLED = process.env.VERIFY_EXAMPLE === '1' && process.env.Z3_BIN !== undefined;
const BOUND = { inputs: 9, outputs: 11 };
const ORIGIN_PROOF = 'consumed:LoanKeyOriginProof:loanKeyFactory immutable';
const AUTHORITY = ['placement:paryon', 'placement:pool', 'placement:redeemer'];
// the origin proof leaks by every rule that names it: it sits off its holder, away from its enforcer, and survives
const ORIGIN_PROOF_RULES = [ORIGIN_PROOF, 'placement:loanKeyFactory', 'paired:LoanKeyOriginProof'];

const file = (name: string): string => fileURLToPath(new URL(`./${name}`, import.meta.url));
const statusOf = (result: VerificationResult, id: string): string | undefined =>
  result.properties.find((property) => property.id === id)?.status;

if (!ENABLED) console.warn('worked example skipped: set VERIFY_EXAMPLE=1 and Z3_BIN to run it');

describe.skipIf(!ENABLED)('ParyonUSD v1 (public), the worked example', () => {
  it('published contracts: a borrow can keep its origin proof; the authority NFTs cannot leave', async () => {
    const result = await verify(file('published.kinds.json'), { ...BOUND, timeoutSeconds: 600, allowJsArtifacts: true });
    console.info(renderText(result));
    for (const id of ORIGIN_PROOF_RULES) expect(statusOf(result, id), id).toBe('COUNTEREXAMPLE');
    const runs = result.properties
      .find((property) => property.id === ORIGIN_PROOF)
      ?.counterexample?.inputs.flatMap((input) => input.runs);
    expect(runs).toEqual(expect.arrayContaining(['Borrowing.borrow', 'LoanKeyOriginProof.attach']));
    for (const id of AUTHORITY) expect(statusOf(result, id), id).toBe('PROVED');
    const others = result.properties.filter((property) => !ORIGIN_PROOF_RULES.includes(property.id));
    expect(others.every((property) => property.status === 'PROVED')).toBe(true);
  }, 3_600_000);

  it('every price thread on PriceContractGuarded: the origin proof is single use', async () => {
    const result = await verify(file('guarded.kinds.json'), { ...BOUND, timeoutSeconds: 600, allowJsArtifacts: true });
    console.info(renderText(result));
    // everything else declared holds too: every property of the manifest is proved
    expect(
      result.properties.map((property) => `${property.id} ${property.status}`).filter((line) => !line.endsWith('PROVED')),
    ).toEqual([]);
    expect(statusOf(result, ORIGIN_PROOF)).toBe('PROVED');
  }, 3_600_000);
});
