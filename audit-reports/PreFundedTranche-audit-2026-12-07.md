# PreFundedTranche — audit report (2026-12-07)

Scope: `contracts/liquidity/PreFundedTranche.sol`,
`PreFundedTrancheFactory.sol`, `IPreFundedTrancheFactory.sol`.
Solidity 0.8.24, OpenZeppelin 5.3.0. No deployment.

Two independent passes: a static security audit and an adversarial
invariant/reentrancy review. Findings were re-verified at the source and the
fixes below are in the committed code.

## Result

- Critical: 1 found, fixed, regression-tested.
- High: 0.
- Medium: 1 found; mitigated by a settlement grace; one residual requires a
  founder decision (see F-2b).
- Low/Info: fixed or documented.
- Tests: 42 hardhat tests pass (18 functional, 24 adversarial).
- Slither: no Critical/High detector. Remaining notes are `timestamp` and
  `incorrect-equality`, both inherent to a time-based reward stream and the
  zero-value guards.
- Solhint: 0 errors.

## Findings and dispositions

| # | Severity | Finding | Status |
|---|---|---|---|
| F-1 | Critical | `startNextTranche()` priced the roll-forward from a stale `totalRewardsAllocated`, so unclaimed rewards looked unallocated and could be moved out; the resulting zero balance made `claim()` and `unstake()` revert permanently. | **Fixed.** `_updatePool()` runs before pricing; `unallocated()` uses a projected allocation; a solvency check requires `balance - budget >= outstanding credit`. Two regression tests. |
| F-2 | Medium | `unstake()` paid XOM before returning LP, so a failing XOM transfer froze principal. | **Fixed.** Rewards are credited (`credit[user]`) and withdrawn by `claim`; `unstake` no longer transfers XOM. |
| F-2b | Medium | The roll-forward can run before a capped staker settles, so their forfeited excess is not yet in `totalForfeited` and stays in the closed tranche (no sweep). | **Partly fixed.** A 7-day `SETTLEMENT_GRACE` gives time to settle. Residual is never owed to the staker and is not stolen, but it is stranded. **Open:** tranche 1 uses `perWalletCapBps = 10000` (no effective cap) or the founder accepts the residual. |
| F-3 | Low | A roll-forward below one wei/second deployed a tranche that could never open. | **Fixed.** `budget < rewardDuration` reverts `NothingToRoll`; the XOM stays in the parent. |
| F-3b | Low | `unallocated()` did not decrease after the roll and could double-count. | **Fixed.** `rolledForward` is stored and subtracted; the view returns 0 after the roll. |
| F-4 | Low | `rollForwardBps == 0` silently burned the whole unallocated budget. | **Fixed.** Constructor rejects zero. Values below 10,000 leave the remainder in the old tranche; tranche 1 uses 10,000. |
| F-4b | Low | `abort()` returned third-party donations to the funder. | **Fixed.** Returns only `totalDeposited`. |
| F-5 | Low | Cap forfeiture defers to the next tranche instead of redistributing to current stakers. | **Accepted by design.** The cap is a concentration limit; a settled forfeit rolls forward under the same allowlist. |
| F-6 | Info | Constructor did not reject `xom == lpToken`. | **Fixed.** |
| F-7 | Info | OZ 5.3.0 advisory (GHSA-9rcw-c2f9-2j55) is not reachable from these imports. | **Noted.** Bump to >=5.4.0 at the next dependency update. |
| F-8 | Info | Factory is permissionless; ROLLOVER provenance is not verifiable on-chain. | **Accepted.** The factory holds no funds. A tranche is canonical only when `allowedFunder` is a known prior tranche; `TrancheCreated` is the audit trail. |
| F-9 | Info | `OVERFLOW` funding is not literally one deposit per epoch. | **Documented** as a convention, not a limit. |
| F-10 | Info | Accumulator dust and view-vs-write dust (measured 29,156 wei in a fuzz run). | **Documented.** Dust stays unallocated and rolls forward; negligible value. |

## Invariants verified

- `sum(earned) <= totalDeposited` across staggered stakers, mid-stream joins,
  cap forfeits, and a randomised conservation fuzz.
- `balance >= claimable + rollForwardAmount()` before the roll; `unallocated()`
  returns 0 after the roll.
- No address can exceed `totalDeposited * perWalletCapBps / 10000`.
- No XOM leaves except `claim` (to the staker), `abort` (the deposited seed to
  the funder, pre-open PERSONAL only), and `startNextTranche` (to a
  factory-created tranche).
- Reentrancy via a malicious XOM and a malicious LP token is blocked on every
  entry point.
- Merkle eligibility cannot be bypassed with an empty or replayed proof.

## Open items before any deployment

1. F-2b decision: `perWalletCapBps = 10000` for tranche 1 (recommended) or
   accept the stranded-forfeit residual with the 7-day grace.
2. Founder approval of the tranche-1 parameters (budget, duration, allowlist
   root, funding source).
3. Separate deployment CSW. No transaction has been sent.
