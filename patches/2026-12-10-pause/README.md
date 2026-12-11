# Pause-role patches — draft 2 (2026-12-11, audit-remediated)

The upgrade half of `FIX_GOVERNANCE.md` P-03/P-04. **Not applied to any proxy and
not audited as a set.** Draft 1 was reviewed; this is the remediated set. Every
number below was measured today by compiling the patch set in a scratch tree at
`Coin 73d724d`.

Three contracts left the set since draft 1, because they are being replaced
rather than upgraded — they now carry their change in **source**:

| Was a patch | What it is now |
|---|---|
| `PerpetualSettlement.patch` | **deleted**. Perps is redeployed from `contracts/perpetual/PerpetualSettlement.sol` by `scripts/deploy-perps-v2.cjs`. The live proxy `0x25d1DcA5…f5B5` is never upgraded. |
| `PerpetualSettlement.trim.patch` | **deleted**. It only existed to pay for the ~351-byte reinitializer that an upgrade would have needed. A fresh proxy needs no reinitializer, so the trim buys nothing and the liquidation code stays untouched. The contract that will be deployed measures **24,562 bytes** (14 spare), so the same trim remains available as a ~177-byte option if that headroom is ever needed. |
| `OmniMarketplace.patch` | **deleted**: applied to source at `Coin 0b8cd2b`. A fresh proxy is deployed by `scripts/deploy-marketplace-v2.cjs`, which refuses a stale artifact by checking `UPGRADE_DELAY() == 0` and `PAUSER_ROLE()` on the new implementation. |

`UnifiedFeeVault.trim.patch` was **folded into `UnifiedFeeVault.patch`**: the
initializer seed that finding C asks for does not fit without the trim (see
below), so the two edits cannot be reviewed or applied separately.

## What is in the set now

| Patch | Contract | Change | Storage | Runtime, `HEAD` → patched | Spare |
|---|---|---|---|---|---|
| `UnifiedFeeVault.patch` | UnifiedFeeVault | PAUSER_ROLE split + seed it in `initialize` + drop a duplicate `__EIP712_init` in `initializeV2` | 52 slots, identical | 24,243 → **24,052** B | 524 |
| `OmniArbitration.patch` | OmniArbitration | PAUSER_ROLE split + `FEE_VAULT_DELAY` 48h → 0 | 44 slots, identical | 23,767 → **24,266** B | 310 |
| `PrivateDEXSettlement.patch` | PrivateDEXSettlement | PAUSER_ROLE split | 18 slots, identical | 22,596 → **23,119** B | 1,457 |
| `OmniBridge.patch` | OmniBridge | PAUSER_ROLE split; the EmergencyGuardian 1-of-N path keeps working | 22 slots, identical | 13,205 → **13,383** B | 11,193 |
| `OmniCore.patch` | OmniCore | PAUSER_ROLE split (ADMIN_ROLE keeps upgrades) | 29 slots, identical | 19,682 → **20,347** B | 4,229 |
| `StakingRewardPool.patch` | StakingRewardPool | PAUSER_ROLE split | 13 slots, identical | 9,511 → **10,111** B | 14,465 |
| `OmniValidatorRewards.patch` | OmniValidatorRewards | PAUSER_ROLE split + both 48h delays → 0 + `OPS_ADMIN_ROLE` for **`BLOCKCHAIN_ROLE` only** | 43 slots, identical | 23,439 → **24,374** B | 202 |
| `OmniValidatorRewards.unpause.patch` | OmniValidatorRewards | `unpause()` forgives an over-bound backlog; `unpauseWithBackPay()` for the timelock | 43 slots, identical | (applied on top of the row above) | 202 |
| `LiquidityOverflowPool.patch` | LiquidityOverflowPool | PAUSER_ROLE split + `OPS_ADMIN_ROLE` for `POOL_MANAGER_ROLE` | 9 slots, identical | 10,530 → **11,436** B | 13,140 |
| — (source, not a patch) | OmniMarketplace | PAUSER_ROLE split + `UPGRADE_DELAY` 48h → 0 | 11 slots, identical | 10,022 → **10,600** B | 13,976 |
| — (source, not a patch) | PerpetualSettlement | PAUSER_ROLE/UNPAUSER_ROLE split + `OPS_ADMIN_ROLE` | 35 slots, identical | **24,562** B | 14 |

Storage layouts were re-verified slot-for-slot by compiling both trees and
comparing every `(slot, offset, label, type)` tuple: identical for all ten.

## Apply order

From `~/OmniBazaar/Coin`, against `HEAD`:

    git apply patches/2026-12-10-pause/UnifiedFeeVault.patch
    git apply patches/2026-12-10-pause/OmniArbitration.patch
    git apply patches/2026-12-10-pause/PrivateDEXSettlement.patch
    git apply patches/2026-12-10-pause/OmniBridge.patch
    git apply patches/2026-12-10-pause/OmniCore.patch
    git apply patches/2026-12-10-pause/StakingRewardPool.patch
    git apply patches/2026-12-10-pause/OmniValidatorRewards.patch
    git apply patches/2026-12-10-pause/OmniValidatorRewards.unpause.patch
    git apply patches/2026-12-10-pause/LiquidityOverflowPool.patch

The two OmniValidatorRewards patches are a chain: `.unpause.patch` applies only
on top of `.patch`, in that order. Every other patch is independent (different
files), so the other seven may be applied in any order; the list above is the
order that was verified. All nine pass `git apply --check` in that order against
a `git archive HEAD` extraction.

## UnifiedFeeVault: the grant rides in the upgrade call

This vault has **no initializer to hook**. `initialize` ran at deployment, so a
post-upgrade reinitializer would be the only place to seed the new role — and a
reinitializer costs ~350 bytes, which this contract does not have. Measured:

| State | Runtime | Spare |
|---|---|---|
| `HEAD` | 24,243 | 333 |
| pause split alone | 24,418 | 158 |
| pause split + `_grantRole(PAUSER_ROLE, admin)` in `initialize` | 24,578 | **−2 (undeployable)** |
| pause split + seed + drop the duplicate `__EIP712_init` | **24,052** | 524 |

So the seed costs 160 bytes and only fits after the trim, which is why the two
are one patch. The duplicate `__EIP712_init("OmniBazaar","1")` in
`initializeV2` is provably redundant: `initialize` already called it, and
`initializeV2` reverts `NotInitialized` unless `stakingPool`/`protocolTreasury`
are set, which only `initialize` does.

Two ways the role gets held, and they are different:

- **Fresh deployment** — `initialize` seeds `PAUSER_ROLE` on `admin`, so the
  vault is pausable from block one.
- **The live proxy (an upgrade)** — `initialize` never runs again. The grant must
  be the **calldata of the upgrade itself**:

      upgradeToAndCall(impl, abi.encodeCall(AccessControlUpgradeable.grantRole,
                                            (PAUSER_ROLE, controller)))

  That call runs in **proxy context** with the proxy's roles, and the caller is
  the timelock, which holds `DEFAULT_ADMIN_ROLE`, so the grant succeeds inside
  the transaction that installs the code. No separate action, and no block in
  which the new implementation is live and nobody can pause it.

## OmniMarketplace: reopen first, move the pause role second

If the live marketplace proxy is upgraded rather than replaced, the batch is
exactly this, in this order:

    upgradeToAndCall(impl, initializeV2(timelock))
    unpause()
    grantRole(PAUSER_ROLE, controller)
    revokeRole(PAUSER_ROLE, timelock)

Why the order is load-bearing: `unpause()` is a hardcoded **CRITICAL** selector
on `OmniTimelockController`, and the contract **is paused on chain today** (since
block 432544, 2026-05-24 — every listing path reverts `EnforcedPause`). Only a
`PAUSER_ROLE` holder can unpause after the upgrade, and `initializeV2(timelock)`
seeds that role on the timelock, so the timelock can reopen in the same batch.
Any recipe that hands the role to the controller **before** reopening pushes the
reopen out by three guardian approvals plus the one-hour challenge, on top of
another governance cycle. Revoking the timelock's own `PAUSER_ROLE` afterwards
locks nobody out: `DEFAULT_ADMIN_ROLE` administers the role and can re-grant it.

`scripts/governance/proposal-marketplace.cjs --impl <impl> --controller <addr>`
now emits those four calls in that order (dry run by default). Note that the
marketplace is also being replaced by a fresh proxy
(`scripts/deploy-marketplace-v2.cjs`); a fresh proxy starts **unpaused**, so on
that path there is nothing to reopen and the ordering above does not arise.

## OmniValidatorRewards: what the guardian can and cannot do

Finding E was that a guardian could pause this contract but not lift its own
pause: `PauseController.executeUnpause` calls the fixed `unpause()` selector
(`0x3f4ba83a`), so it could never reach a separately-named recovery function.
The remediated patch removes the asymmetry inside `unpause()` itself rather than
adding a controller route:

- `unpause()` — `PAUSER_ROLE`. If more than `MAX_UNSKIPPED_PENDING_EPOCHS`
  epochs are pending, it first fast-forwards `lastProcessedEpoch` past them
  (same bookkeeping and `EpochSkipped` event as `skipToEpoch`, **paying
  nothing**), then resumes. So the controller's fixed selector lifts a pause of
  any length. The earlier draft's `unpauseAfterBacklog()` is gone.
- `unpauseWithBackPay()` — `DEFAULT_ADMIN_ROLE` only, so on the proxy it is the
  timelock. This is the policy switch for paying a backlog, and it must never be
  granted to, or made reachable by, `PAUSER_ROLE` or `PauseController`.

Runbook consequence, plainly: **three guardian approvals pause it instantly;
three guardian approvals plus one hour unpause it, at any pause length**, and a
pause longer than 24 hours resumes with the missed epochs forgiven, never paid.
No governance cycle is needed to un-pause this contract.

## `OPS_ADMIN_ROLE` on OmniValidatorRewards administers one role

It administers `BLOCKCHAIN_ROLE` only. `PENALTY_ROLE`
(`setRewardMultiplier`, down to 1% of a validator's rewards for up to 30 days)
and `ROLE_MANAGER_ROLE` (`setRoleMultiplier`, the 1.0x–1.5x payout weight) both
change how much money a validator receives, so both stay with
`DEFAULT_ADMIN_ROLE` behind the timelock's critical delay. `reinitializeV6` never
makes `OPS_ADMIN_ROLE` the admin of `DEFAULT_ADMIN_ROLE`, `PAUSER_ROLE` or
itself.

## Governance-batch prerequisite: revoke the successor key on PrivateDEXSettlement

Read from chain at block **3,714,556**, on the live proxy
`0xa07899F3bC247fB2AEb36BF6c4849342116277D4` (the privacy settlement contract):

- `DEFAULT_ADMIN_ROLE` held by the governance timelock: **true**
- `DEFAULT_ADMIN_ROLE` held by the cold successor key: **true**
- `DEFAULT_ADMIN_ROLE` held by the compromised old deployer: **false**

So the same governance batch that installs this implementation must also carry:

    revokeRole(DEFAULT_ADMIN_ROLE, <the cold successor key>)

`DEFAULT_ADMIN_ROLE` is the role that can replace the contract's code, and the
successor key is an ordinary account, so leaving it in place keeps a single
human key able to bypass the timelock on this contract. `revokeRole` never
removes the caller's own admin (the timelock's grant is a separate member).

## Blast radius of setting the validator-rewards delays to zero

- `Coin/scripts/governance-ovr-v6.ts` and `Coin/scripts/ovr-v6-gov-autopilot.cjs`
  encode the two-round `proposeUpgrade` → wait 48h → `upgradeToAndCall` flow and
  must be collapsed into one batch.
- `Coin/test/OmniValidatorRewards.test.ts` pins the 48-hour wait locally
  (`const CONTRACT_UPDATE_DELAY = 48 * 60 * 60`), so those cases must change with
  it.
- `Coin/test/OmniValidatorRewards.v5.test.ts` calls `pause()` 17 times on a fresh
  `deployProxy`, which never runs `reinitializeV6`; the fixture needs
  `grantRole(PAUSER_ROLE, …)` first.
- No code in Validator, WebApp, Wallet or Mobile reads either constant
  (`grep -rl` over `Validator/src WebApp/src Wallet/src Mobile/src`: no hits).

## Reinitializer versions used

| Contract | Version | Why |
|---|---|---|
| UnifiedFeeVault | none | no initializer to hook; the grant rides in the upgrade call |
| OmniMarketplace | `initializeV2` @ 2 | `initializer(1)` took version 1 |
| StakingRewardPool | `initializeV2` @ 2 | same |
| OmniBridge | `initializeV2` @ 2 | same |
| OmniArbitration | `initializeV3` @ 3 | `initialize` 1, `initializeV2` 2 |
| PrivateDEXSettlement | `initializeV3` @ 3 | same |
| LiquidityOverflowPool | `reinitializeV2` @ 2 | `initialize` 1 |
| OmniCore | `reinitializeV5` @ 5 | 2, 3 and 4 are already taken |
| OmniValidatorRewards | `reinitializeV6` @ 6 | 2–5 are already taken |

Every reinitializer is declared `onlyRole(...) reinitializer(n)`, `onlyRole`
first, matching `OmniCore`, `OmniMarketplace`, `StakingRewardPool`,
`OmniValidatorRewards` and `LiquidityOverflowPool`. (`OmniArbitration`'s and
`UnifiedFeeVault`'s pre-existing `initializeV2` keep the older order; they are
not part of this set.)

## Open items this draft does not settle

1. **PerpetualSettlement `OPS_ADMIN_ROLE` administers `INSURANCE_MANAGER_ROLE`.**
   The audit asked for `ORACLE_ROLE` and `LIQUIDATOR_ROLE` only, arguing that
   `withdrawInsurance` moves real collateral. The source does the opposite under
   an explicit founder directive (2026-12-11): `OPS_ADMIN_ROLE` administers
   `ORACLE_ROLE`, `LIQUIDATOR_ROLE` **and** `INSURANCE_MANAGER_ROLE`, and the ops
   Safe also holds `INSURANCE_MANAGER_ROLE` directly from `initialize`. Reverting
   to two roles is a one-line edit (delete the
   `_setRoleAdmin(INSURANCE_MANAGER_ROLE, OPS_ADMIN_ROLE)` call) and frees ~68
   bytes of the 14 this contract has; it does not by itself stop the ops Safe
   from withdrawing insurance, because the direct grant stays. Founder's call.
2. **PerpetualSettlement has 14 bytes of headroom** (24,562 of 24,576). Any
   further change to that file needs logic moved into `PerpetualAccounting`.
