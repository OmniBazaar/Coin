import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG,
  assertAllowedSigner,
  computeNetProfitUsd,
  evaluateArbBlockers,
  gapBps,
  validateCanonicalReference,
} from "./arb-l1-lfj.mjs";

test("forbidden signers are refused", () => {
  assert.equal(assertAllowedSigner(DEFAULT_CONFIG.maker).ok, true);
  assert.equal(assertAllowedSigner("0x021868f2E3D49C059EF52B539AAa933B437e0321").ok, false);
  assert.equal(assertAllowedSigner("0x1111111111111111111111111111111111111111").ok, true);
  assert.equal(assertAllowedSigner("0x5169ce023c76f516710395bdad053d935c054aa2").ok, false);
  assert.equal(assertAllowedSigner("0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e").ok, false);
  assert.equal(assertAllowedSigner("0x4f78386cA05E333639151fe0508b21D893CaD222").ok, false);
  assert.equal(assertAllowedSigner("not-an-address").ok, false);
});

test("net profit deducts gas, slippage and latency buffer", () => {
  const res = computeNetProfitUsd({
    direction: "l1-buy",
    startUsd: 5,
    rawEndUsd: 5.5,
    l1GasWei: 500_000n,
    l1GasPriceWei: 2e9,
    l1NativeUsd: 0.00005,
    cGasWei: 800_000n,
    cGasPriceWei: 25e9,
    avaxUsd: 30,
    config: { ...DEFAULT_CONFIG, slippageBps: 100, riskBufferBps: 100 },
  });
  // 2% of 5.5 = 0.11 buffer → 5.39; net profit = (5.39 - 5) - gasCostUsd.
  assert.ok(Math.abs(res.bufferUsd - 0.11) < 1e-9);
  assert.ok(Math.abs(res.netProfitUsd - (5.5 * 0.98 - 5 - res.gasCostUsd)) < 1e-9);
  assert.ok(res.gasCostUsd > 0);
  const losing = computeNetProfitUsd({
    direction: "l1-buy",
    startUsd: 5,
    rawEndUsd: 5.02,
    l1GasWei: 500_000n,
    l1GasPriceWei: 2e9,
    l1NativeUsd: 0.00005,
    cGasWei: 800_000n,
    cGasPriceWei: 25e9,
    avaxUsd: 30,
  });
  assert.ok(losing.netProfitUsd < 0, "fees/buffer make a tiny gap unprofitable");
});

test("blockers stop on every guard", () => {
  const cleanBest = { direction: "l1-buy", netProfitUsd: 1 };
  const base = { config: DEFAULT_CONFIG, maker: DEFAULT_CONFIG.maker, sizeUsd: 5, best: cleanBest, cumulativePnlUsd: 0 };
  assert.deepEqual(evaluateArbBlockers(base), []);
  const codes = (patch) => evaluateArbBlockers({ ...base, ...patch }).map((b) => b.code);
  assert.ok(codes({ killSwitch: true }).includes("KILL_SWITCH"));
  assert.ok(codes({ maker: "0x021868f2E3D49C059EF52B539AAa933B437e0321" }).includes("FORBIDDEN_SIGNER"));
  assert.ok(codes({ sizeUsd: 0 }).includes("SIZE_CAP"));
  assert.ok(codes({ sizeUsd: 26 }).includes("SIZE_CAP"));
  assert.ok(codes({ referenceStale: "old" }).includes("REFERENCE_STALE"));
  assert.ok(codes({ referenceBadSource: "LFJ" }).includes("REFERENCE_SOURCE"));
  assert.ok(codes({ chainlinkStale: "old" }).includes("CHAINLINK_STALE"));
  assert.ok(codes({ l1Paused: true }).includes("L1_PAUSED"));
  assert.ok(codes({ l1PoolInactive: true }).includes("L1_POOL_INACTIVE"));
  assert.ok(codes({ quoteError: "boom" }).includes("QUOTE_FAILED"));
  assert.ok(codes({ cChainAvaxShort: "0 AVAX" }).includes("C_CHAIN_AVAX_GAS"));
  assert.ok(codes({ startBalanceShort: "0 USDC" }).includes("INSUFFICIENT_START_BALANCE"));
  assert.ok(codes({ cumulativePnlUsd: -5 }).includes("MAX_LOSS"));
  assert.ok(codes({ best: { direction: "l1-buy", netProfitUsd: 0.1 } }).includes("BELOW_MIN_PROFIT"));
  assert.ok(codes({ best: null }).includes("NO_OPPORTUNITY"));
});

test("gapBps and canonical reference validation", () => {
  assert.equal(gapBps(100, 101), 99.00990099009901);
  const now = 1_800_000_000_000;
  const good = {
    source: "OmniBazaar CLOB XOM/USDC 30-minute trade TWAP",
    updatedAt: new Date(now - 30_000).toISOString(),
    priceUSD: 0.00005,
    priceWei: "50000000000000",
  };
  assert.equal(validateCanonicalReference(good, now).priceUsd, 0.00005);
  assert.equal(validateCanonicalReference(good, now).source, good.source);
  assert.throws(() => validateCanonicalReference({ ...good, source: "OmniCoin L1 XOM/USDC pair 30-minute TWAP" }, now));
  assert.equal(validateCanonicalReference({ ...good, source: "LFJ BridgedXOM/WAVAX pair, Avalanche C-Chain" }, now).priceUsd, 0.00005);
  assert.throws(() => validateCanonicalReference({ ...good, updatedAt: new Date(now - 301_000).toISOString() }, now));
  assert.throws(() => validateCanonicalReference({ ...good, priceWei: "0" }, now));
});
