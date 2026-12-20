import assert from "node:assert/strict";
import {
  computeL1SpotPriceWei,
  computeNextPrice,
  planPriceAction,
  spotGapBps,
  validateCanonicalReference,
} from "./bonding-price-keeper.mjs";

const P = 50_500_000_000_000n; // $0.0000505
// Within deadband -> unchanged
assert.equal(computeNextPrice(P, (P * 10_050n) / 10_000n), P);
// Larger move capped at 9.5%
const up = computeNextPrice(P, (P * 12_000n) / 10_000n);
assert.equal(up, (P * 10_950n) / 10_000n);
const down = computeNextPrice(P, (P * 5_000n) / 10_000n);
assert.equal(down, (P * 9_050n) / 10_000n);
// Within 9.5% but outside deadband -> moves exactly to reference
const small = (P * 10_200n) / 10_000n;
assert.equal(computeNextPrice(P, small), small);
// Bounds respected
assert.equal(computeNextPrice(10n ** 9n, 1n), 10n ** 9n);
assert.equal(computeNextPrice(100n * 10n ** 18n, 10n ** 30n), 100n * 10n ** 18n);
// Stale refresh while a downward move is blocked by DOWNWARD_COOLDOWN:
// send the unchanged current price so lastPriceUpdateTime resets.
const now = 1_000_000n;
const lowerRef = (P * 9_600n) / 10_000n; // ~4% below, outside deadband
{
  const plan = planPriceAction({
    current: P,
    reference: lowerRef,
    now,
    lastUpdate: now - 6_000n, // within 1h stale margin (needsRefresh true)
    lastDecrease: now - 1_000n, // downward cooldown still active
    downwardCooldown: 21_600n,
    priceFloor: 10n ** 9n,
    priceCeiling: 100n * 10n ** 18n,
  });
  assert.equal(plan.needsRefresh, true);
  assert.equal(plan.target, lowerRef);
  assert.equal(plan.sendPrice, P, "must send unchanged price to refresh freshness");
}
// Not stale yet and downward cooldown active -> no action.
{
  const plan = planPriceAction({
    current: P,
    reference: lowerRef,
    now,
    lastUpdate: now - 1_000n,
    lastDecrease: now - 1_000n,
    downwardCooldown: 21_600n,
    priceFloor: 10n ** 9n,
    priceCeiling: 100n * 10n ** 18n,
  });
  assert.equal(plan.needsRefresh, false);
  assert.equal(plan.sendPrice, null);
}
// Stale refresh still respects the general 5-minute cooldown.
{
  const plan = planPriceAction({
    current: P,
    reference: lowerRef,
    now,
    lastUpdate: now - 120n, // recent update, cannot refresh
    lastDecrease: now - 1_000n,
    downwardCooldown: 21_600n,
    priceFloor: 10n ** 9n,
    priceCeiling: 100n * 10n ** 18n,
  });
  assert.equal(plan.needsRefresh, false);
  assert.equal(plan.sendPrice, null);
}
// Plain refresh (within deadband or at target) sends unchanged price.
{
  const plan = planPriceAction({
    current: P,
    reference: P,
    now,
    lastUpdate: now - 6_000n,
    lastDecrease: now - 100_000n,
    downwardCooldown: 21_600n,
    priceFloor: 10n ** 9n,
    priceCeiling: 100n * 10n ** 18n,
  });
  assert.equal(plan.sendPrice, P);
}
// Normal decrease with no downward cooldown moves to target.
{
  const plan = planPriceAction({
    current: P,
    reference: lowerRef,
    now,
    lastUpdate: now - 6_000n,
    lastDecrease: now - 100_000n,
    downwardCooldown: 21_600n,
    priceFloor: 10n ** 9n,
    priceCeiling: 100n * 10n ** 18n,
  });
  assert.equal(plan.sendPrice, lowerRef);
}
// Canonical reference API validation: source, freshness (≤300s), priceWei.
{
  const now = 1_800_000_000_000;
  const good = {
    source: "OmniCoin L1 XOM/USDC pair 30-minute TWAP",
    updatedAt: new Date(now - 30_000).toISOString(),
    priceWei: "50749690837450",
    priceUSD: 0.00005074969083745,
  };
  const ok = validateCanonicalReference(good, now);
  assert.equal(ok.priceWei, 50749690837450n);
  // Stale beyond 300s -> rejected.
  assert.throws(() =>
    validateCanonicalReference({ ...good, updatedAt: new Date(now - 301_000).toISOString() }, now),
  );
  // LFJ/legacy source -> rejected.
  assert.throws(() =>
    validateCanonicalReference({ ...good, source: "LFJ BridgedXOM/WAVAX pair, Avalanche C-Chain" }, now),
  );
  // Missing priceWei -> rejected.
  assert.throws(() => validateCanonicalReference({ ...good, priceWei: undefined }, now));
  // L1 spot formula + gap sanity (same reserves as live 23:12 UTC).
  const spot = computeL1SpotPriceWei(5123725721115653946319706n, 259664405n);
  assert.equal(spot, 50678826138152n);
  assert.equal(spotGapBps(50749690837450n, spot), 13n);
  // A >500 bps gap is detected.
  assert.ok(spotGapBps(50678826138152n, (spot * 106n) / 100n) > 500n);
}
console.log("bonding-price-keeper: 6 computeNextPrice + 11 planPriceAction + 9 canonical-reference assertions passed");
