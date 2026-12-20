import assert from "node:assert/strict";
import { evaluateSnapshot } from "./bonding-price-monitor.mjs";

const base = {
  blockTimestamp: 10_000n,
  paused: false,
  fixedXomPrice: 50_749_690_837_450n,
  lastPriceUpdateTime: 10_000,
  priceFloor: 10_149_938_167_490n,
  priceCeiling: 1_014_993_816_749_000n,
  priceMaxAge: 7200,
  warnAgeSec: 5400,
  critAgeSec: 6300,
};

assert.deepEqual(evaluateSnapshot({ ...base, lastPriceUpdateTime: 9_000 }), []);
assert.deepEqual(evaluateSnapshot({ ...base, lastPriceUpdateTime: 6_400 }), []); // 3600s: keeper refresh window, no page
assert.deepEqual(
  evaluateSnapshot({ ...base, lastPriceUpdateTime: 4_600 }).map((a) => a.key),
  ["bonding.price.stale_warning"],
);
assert.deepEqual(
  evaluateSnapshot({ ...base, lastPriceUpdateTime: 3_700 }).map((a) => a.key),
  ["bonding.price.stale"],
);
assert.deepEqual(
  evaluateSnapshot({ ...base, paused: true }).map((a) => a.key),
  ["bonding.contract.paused"],
);
assert.deepEqual(
  evaluateSnapshot({ ...base, fixedXomPrice: 1n }).map((a) => a.key),
  ["bonding.price.out_of_bounds"],
);
console.log("bonding-price-monitor evaluateSnapshot: 5/5 assertions passed");
