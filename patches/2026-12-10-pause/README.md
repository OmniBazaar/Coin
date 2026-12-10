# Pause-role patches — draft 1 (2026-12-10)

Eight of the ten upgrades in `FIX_GOVERNANCE.md` P-03/P-04, drafted and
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

Apply with `git apply patches/2026-12-10-pause/<name>.patch` from `Coin/`.

## Two constraints the drafts hit (EIP-170)

`UnifiedFeeVault` and `PerpetualSettlement` cannot take a reinitializer: it costs
~351 bytes and they are already within 16 and 8 bytes of the 24,576-byte limit.
Consequences:

- **UnifiedFeeVault**: grant `PAUSER_ROLE` in the same proposal as the upgrade,
  as a second action in the batch (the upgrade call itself cannot grant it).
- **PerpetualSettlement**: `_setRoleAdmin(ORACLE_ROLE/LIQUIDATOR_ROLE/
  INSURANCE_MANAGER_ROLE, OPS_ADMIN_ROLE)` runs in `initialize()` only, so on the
  live proxy the ops roles stay timelock-administered until bytecode is freed.
  Freeing 8 bytes is enough (for example replacing one revert string with a
  custom error); do that before the upgrade and the reinitializer fits.

## Not covered here

The remaining two upgrades (OmniValidatorRewards, LiquidityOverflowPool) are being
drafted separately, together with the bytecode trims that §"Two constraints" below
describes. The live-source match for four of these contracts landed 2026-12-10
(see FIX_GOVERNANCE §2.7), which is what unblocked OmniCore, OmniMarketplace and
StakingRewardPool.

## Reinitializer versions used

OmniCore uses `reinitializer(5)` (2, 3 and 4 are already taken); OmniMarketplace
and StakingRewardPool use `initializeV2` at `reinitializer(2)` (both only have
`initializer(1)` today). Verified against the contracts, not assumed.
