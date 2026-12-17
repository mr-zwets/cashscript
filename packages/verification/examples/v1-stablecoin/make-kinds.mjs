// cspell:ignore paryon paryonusd Tokensidecar
// Writes the two kinds files of the worked example (the published v1 system, and the same with every price thread on
// PriceContractGuarded). Run once with node; the kinds files are checked in.
import fs from 'node:fs';
import path from 'node:path';
const A = (file) => `@paryonusd/contracts/dist/artifacts/${file}.js`;
const fn = (file, commitment, category, parameters = {}) => ({ artifact: A(file), parameters, holds: { category, capability: 'none', commitment } });
const system = (price, priceFile) => ({
  schemaVersion: 1,
  $comment: 'ParyonUSD v1 (@paryonusd/contracts 1.1.0, public), the worked example of @cashscript/verification',
  categories: {
    paryon: { closed: true },
    pool: { closed: true },
    redeemer: {},
    loanKeyFactory: {},
  },
  // The only claim about immutable NFTs: a 1-byte immutable NFT of paryon or pool is one of the declared function NFTs
  // (the contracts accept a function NFT by category and length alone). Every other immutable NFT of the two categories
  // (empty commitments, stake receipts of 4 bytes and more, anything of 2 bytes or more) is declared free.
  userTokens: {
    emptyParyonNft: { category: 'paryon', capability: 'none', commitment: '' },
    longerParyonNft: { category: 'paryon', capability: 'none', commitmentMinLength: 2 },
    emptyPoolNft: { category: 'pool', capability: 'none', commitment: '' },
    longerPoolNft: { category: 'pool', capability: 'none', commitmentMinLength: 2 },
  },
  contracts: {
    Loan: { artifact: A('Loan'), holds: { category: 'paryon', capability: 'mutable', commitmentPrefix: '01' }, companion: 'LoanTokenSidecar' },
    LoanTokenSidecar: { artifact: A('LoanSidecar') },
    [price]: {
      artifact: A(priceFile),
      holds: { category: 'paryon', capability: 'mutable', commitmentPrefix: '00' },
      excludeFunctions: { migrateContract: 'the oracle migration key may move the price state to new code by design (an admin trust assumption of the system)' },
    },
    Borrowing: {
      artifact: A('Borrowing'),
      parameters: {
        loanLockingScript: 'lockingBytecode:Loan',
        loanTokensidecarLockingScript: 'lockingBytecode:LoanTokenSidecar',
        loanKeyOriginEnforcerLockingScript: 'lockingBytecode:LoanKeyOriginEnforcer',
      },
      holds: { category: 'paryon', capability: 'minting' },
    },
    liquidateLoan: fn('liquidate', '01', 'paryon', { stabilityPoolTokenId: 'category:pool' }),
    manageLoan: fn('manage', '02', 'paryon'),
    redeemLoan: fn('redeem', '03', 'paryon', { redemptionTokenId: 'category:redeemer' }),
    startRedemption: fn('startRedemption', '04', 'paryon', { redeemerTokenId: 'category:redeemer' }),
    swapInRedemption: fn('swapInRedemption', '05', 'paryon', { redemptionTokenId: 'category:redeemer' }),
    swapOutRedemption: fn('swapOutRedemption', '06', 'paryon', { redemptionTokenId: 'category:redeemer' }),
    payInterest: fn('payInterest', '07', 'paryon', { stabilityPoolTokenId: 'category:pool' }),
    changeInterest: fn('changeInterest', '08', 'paryon'),
    StabilityPool: { artifact: A('StabilityPool'), holds: { category: 'pool', capability: 'minting' }, companion: 'StabilityPoolSidecar' },
    StabilityPoolSidecar: { artifact: A('StabilityPoolSidecar'), parameters: { paryonTokenId: 'category:paryon' } },
    Payout: { artifact: A('Payout'), holds: { category: 'pool', capability: 'minting' } },
    Collector: { artifact: A('Collector'), parameters: { paryonTokenId: 'category:paryon' }, holds: { category: 'pool', capability: 'mutable' } },
    AddLiquidity: fn('AddLiquidity', '01', 'pool', { paryonTokenId: 'category:paryon' }),
    LiquidateLoan: fn('LiquidateLoan', '02', 'pool', { paryonTokenId: 'category:paryon' }),
    NewPeriodPool: fn('NewPeriodPool', '03', 'pool', { payoutLockingScript: 'lockingBytecode:Payout', collectorLockingScript: 'lockingBytecode:Collector' }),
    WithdrawFromPool: fn('WithdrawFromPool', '04', 'pool'),
    Redeemer: {
      artifact: A('Redeemer'),
      parameters: { paryonTokenId: 'category:paryon', redemptionLockingScript: 'lockingBytecode:Redemption', tokenSidecarLockingScript: 'lockingBytecode:RedemptionSidecar' },
      holds: { category: 'redeemer', capability: 'minting' },
    },
    Redemption: { artifact: A('Redemption'), parameters: { paryonTokenId: 'category:paryon' }, holds: { category: 'redeemer', capability: 'mutable' }, companion: 'RedemptionSidecar' },
    RedemptionSidecar: { artifact: A('RedemptionSidecar') },
    LoanKeyFactory: {
      artifact: A('LoanKeyFactory'),
      parameters: { loanKeyOriginEnforcerLockingScript: 'lockingBytecode:LoanKeyOriginEnforcer', loanKeyOriginProofLockingScript: 'lockingBytecode:LoanKeyOriginProof' },
      holds: { category: 'loanKeyFactory', capability: 'minting' },
    },
    LoanKeyOriginEnforcer: { artifact: A('LoanKeyOriginEnforcer'), parameters: { loanKeyFactoryTokenId: 'category:loanKeyFactory', paryonTokenId: 'category:paryon' } },
    // the factory creates each origin proof right after the enforcer it vouches for, which attach relies on
    LoanKeyOriginProof: {
      artifact: A('LoanKeyOriginProof'),
      holds: { category: 'loanKeyFactory', capability: 'none', singleUse: true },
      companion: { contract: 'LoanKeyOriginEnforcer', offset: -1 },
    },
  },
});
fs.writeFileSync(
  path.join(import.meta.dirname, 'published.kinds.json'),
  `${JSON.stringify(system('PriceContract', 'PriceContract'), null, 2)}\n`,
);
fs.writeFileSync(
  path.join(import.meta.dirname, 'guarded.kinds.json'),
  `${JSON.stringify(system('PriceContractGuarded', 'PriceContractGuarded'), null, 2)}\n`,
);
