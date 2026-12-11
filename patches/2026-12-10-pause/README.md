# Pause-role patches — draft 1 (2026-12-10)

All ten upgrades in `FIX_GOVERNANCE.md` P-03/P-04, drafted and
storage-checked. **Not applied, not merged, not audited.** They are here so the
work is reviewable and survives a session boundary.

| Patch | Changes | Storage | Runtime |
|---|---|---|---|
| `UnifiedFeeVault.patch` | PAUSER_ROLE split | 52 slots, identical | 24,257 → 24,432 B |
| `OmniArbitration.patch` | PAUSER_ROLE split + `FEE_VAULT_DELAY` 48h → 0 | 44 slots, identical | 23,781 → 24,280 B |
| `PrivateDEXSettlement.patch` | PAUSER_ROLE split | 18 slots, identical | 22,610 → 23,133 B |
| `PerpetualSettlement.patch` | PAUSER_ROLE split (pause only) + `OPS_ADMIN_ROLE` | 35 slots, identical | 23,805 → 24,233 B |
| `OmniBridge.patch` | PAUSER_ROLE split (pause also keeps the guardian path) | 22 slots, identical | 13,219 → 13,397 B |
| `OmniCore.patch` | PAUSER_ROLE split (ADMIN_ROLE keeps upgrades) | 75 slots, identical | 19,682 → 20,347 B |
| `OmniMarketplace.patch` | PAUSER_ROLE split + `UPGRADE_DELAY` 48h → 0 | 60 slots, identical | 10,022 → 10,600 B |
| `StakingRewardPool.patch` | PAUSER_ROLE split | 75 slots, identical | 9,511 → 10,111 B |
| `OmniValidatorRewards.patch` | PAUSER_ROLE split + both 48h delays → 0 + OPS_ADMIN for BLOCKCHAIN/PENALTY/ROLE_MANAGER | 43 slots, identical | 23,439 → 24,377 B (199 B spare) |
| `LiquidityOverflowPool.patch` | PAUSER_ROLE split + OPS_ADMIN for POOL_MANAGER | 9 slots, identical | 10,530 → 11,436 B |
| `UnifiedFeeVault.trim.patch` | trim only: drop the duplicate `__EIP712_init` in `initializeV2` | 52 slots, identical | −191 B (684 B headroom after the pause patch) |
| `PerpetualSettlement.trim.patch` | trim only: route three copies of the liquidation predicate through `_liquidationActive()` | 35 slots, identical | −177 B (534 B headroom, enough for the reinitializer) |

Apply with `git apply patches/2026-12-10-pause/<name>.patch` from `Coin/`.

## The EIP-170 constraint, and how it is now solved

`UnifiedFeeVault` and `PerpetualSettlement` sat 16 and 8 bytes under the 24,576-byte
limit, so neither could take the ~351-byte reinitializer that seeds the new role.
Two trim patches fix that without changing behaviour:

- **UnifiedFeeVault −191 B**: `initializeV2` called `__EIP712_init("OmniBazaar","1")`
  a second time; `initialize` had already done it, and `initializeV2`'s own
  `NotInitialized` guard on `stakingPool`/`protocolTreasury` proves `initialize`
  ran first. Headroom after the pause patch: 684 B.
- **PerpetualSettlement −177 B**: three sites open-coded the negation of
  `_liquidationActive()`; they now call it. Same inputs, same reverts, same returns.
  Headroom after the pause patch: 534 B — enough for the reinitializer, so its
  `OPS_ADMIN_ROLE` routing can now run at upgrade time instead of only on a fresh
  deploy.

Apply order: either patch order works; the trim and the pause patch touch disjoint
code and converge to identical trees.

## Blast radius of setting the validator-rewards delays to zero

- `Coin/scripts/governance-ovr-v6.ts` and `Coin/scripts/ovr-v6-gov-autopilot.cjs`
  encode the two-round `proposeUpgrade` → wait 48h → `upgradeToAndCall` flow and must
  be collapsed into one batch.
- `Coin/test/OmniValidatorRewards.test.ts:747-753` ("should reject apply before timelock
  elapses") will fail by design and must be removed with the change.
- No code in Validator, WebApp, Wallet or Mobile reads either constant.

## The validator-rewards pause hazard, and the two unpause paths

A pause held longer than 24 hours used to make `unpause` revert
`PendingBacklogTooLarge`. The guard existed because `processEpoch` is permissionless:
lifting a pause with the whole backlog intact makes every missed epoch payable in the
next transaction, and the 2026-07-04 founder decision is that missed epochs are never
back-paid. But the refusal was itself a trap — the only way past it was `skipToEpoch`
on `DEFAULT_ADMIN_ROLE`, a ~12-day governance action on a timelock-owned proxy, so the
key that imposed the pause could not lift it.

`OmniValidatorRewards.unpause.patch` (apply **after** the pause patch) folds the
fast-forward into `unpause()` itself. Above the bound it performs the same
`_fastForwardEpoch(getCurrentEpoch())` bookkeeping `skipToEpoch` uses — paying nothing,
moving only `lastProcessedEpoch` — and then `_unpause()`; within the bound it is the
old function unchanged. `unpause()` keeps `PAUSER_ROLE`, so PauseController lifts a
pause it imposed through the selector it already calls (`0x3f4ba83a`). There is no
second unpause entry point: the earlier draft's `unpauseAfterBacklog()` is deleted.

Paying the backlog is a separate, deliberate choice:

    unpause()             external, PAUSER_ROLE          // 0x3f4ba83a — forgive the backlog
    unpauseWithBackPay()  external, DEFAULT_ADMIN_ROLE   // 0xff6b12e2 — pay it (policy switch)

`unpauseWithBackPay()` is the switch for the point at which validators are external
parties owed for epochs they genuinely ran through an outage: it unpauses without the
fast-forward and leaves the backlog to the permissionless `processMultipleEpochs`. It
is DEFAULT_ADMIN_ROLE only (the timelock), and it must never be granted to, or made
reachable by, the PAUSER_ROLE holder or PauseController — otherwise the pause key could
choose to pay the backlog, which is exactly the authority split the design rests on.
While every validator is an in-house node, the no-back-pay decision stands and it must
not be used.

Runtime with both patches: **24,442 B of 24,576** (134 bytes spare) — 110 bytes smaller
than the separate-function draft, because the fold removes a whole external function
and the revert encoding. It is still the tightest contract in the repo: the next change
to OmniValidatorRewards needs a trim planned with the change, not after it.

Test fallout when the patches are applied (they are not applied yet):

- `Coin/test/OmniValidatorRewards.v5.test.ts:318-333` pins the old refusal; replace it
  with "over the bound, `unpause` jumps the cursor and resumes". The ossified case at
  `:354` still passes unchanged.
- Every test that calls `pause()` on a fresh deploy needs `PAUSER_ROLE` granted to the
  caller first: the pause patch seeds that role only in `reinitializeV6()`, which a
  fresh `deployProxy` never runs, so the fixture needs
  `grantRole(PAUSER_ROLE, admin)` or a dedicated pauser signer. This is pre-existing in
  the pause patch, not caused by the fold: with only the pause patch applied, 20 of the
  195 OmniValidatorRewards tests fail for this and for the delay/constant changes.

## Not covered here

Audit and deployment. The live-source match for four of these contracts landed
2026-12-10 (see FIX_GOVERNANCE §2.7), which is what unblocked OmniCore,
OmniMarketplace and StakingRewardPool.

## Reinitializer versions used

OmniCore uses `reinitializer(5)` (2, 3 and 4 are already taken); OmniMarketplace
and StakingRewardPool use `initializeV2` at `reinitializer(2)` (both only have
`initializer(1)` today). Verified against the contracts, not assumed.
