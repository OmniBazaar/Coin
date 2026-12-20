import assert from "node:assert/strict";
import { computeNextPrice } from "./bonding-price-keeper.mjs";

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
console.log("bonding-price-keeper computeNextPrice: 6/6 assertions passed");
