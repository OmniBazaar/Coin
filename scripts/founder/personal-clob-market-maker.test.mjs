import test from "node:test";
import assert from "node:assert/strict";
import { JsonRpcProvider, Wallet, parseUnits } from "ethers";
import {
  CANONICAL_XOM_SOURCE,
  CANONICAL_XOM_FALLBACK_SOURCE,
  DEFAULT_APPROVE_USDC,
  DEFAULT_APPROVE_XOM,
  DEFAULT_CONFIG,
  DEFAULT_MAKER,
  USDC,
  XOM,
  applyFill,
  assertAllowedSigner,
  attachProvider,
  buildOrderStruct,
  buildQuotePlan,
  computePilotPnlUsd,
  evaluateBlockers,
  gapBps,
  isAllowanceOnlyBlockers,
  priceIntToString,
  resolveApproveAmounts,
  resolveUsdcSideCap,
  toClobPriceInt,
} from "./personal-clob-market-maker.mjs";

const REF = 0.00005122;

test("1e8 CLOB price convention represents sub-cent prices", () => {
  assert.equal(toClobPriceInt(0.000079928), 7993n);
  assert.equal(toClobPriceInt(0.00005122), 5122n);
  assert.equal(toClobPriceInt(0), null);
  assert.equal(toClobPriceInt(Number.NaN), null);
  assert.equal(priceIntToString(5122n), "0.00005122");
});

test("quote plan is two-sided, capped, and non-crossing", () => {
  assert.equal(DEFAULT_CONFIG.maxUsdcBidCommit, 3);
  assert.equal(DEFAULT_CONFIG.maxUsdcAskCommit, 3);
  assert.equal(resolveUsdcSideCap(1, 3), 3);
  assert.equal(resolveUsdcSideCap(2, 3), 6);
  assert.equal(resolveUsdcSideCap(5, 3), 15);
  assert.equal(resolveUsdcSideCap(1.5, 3), 4.5);
  assert.throws(() => resolveUsdcSideCap(0, 3));
  const plan = buildQuotePlan({ referenceUsd: REF });
  assert.equal(plan.length, 6);
  const bids = plan.filter((o) => o.side === "BUY");
  const asks = plan.filter((o) => o.side === "SELL");
  assert.equal(bids.length, 3);
  assert.equal(asks.length, 3);
  const askXom = asks.reduce((s, o) => s + Number(o.baseQty), 0);
  const askUsd = asks.reduce((s, o) => s + o.notionalUsd, 0);
  const bidUsd = bids.reduce((s, o) => s + o.notionalUsd, 0);
  assert.ok(askXom <= DEFAULT_CONFIG.maxXomAskCommit);
  assert.ok(askUsd <= DEFAULT_CONFIG.maxUsdcAskCommit + 0.01);
  assert.ok(Math.abs(askUsd - DEFAULT_CONFIG.maxUsdcAskCommit) < 0.01);
  for (const a of asks) {
    assert.ok(Math.abs(a.notionalUsd - 1) < 0.01);
  }
  // Raising the cap is one config number: 3 levels × $5 = $15/side.
  const wider = buildQuotePlan({
    referenceUsd: REF,
    config: { ...DEFAULT_CONFIG, maxUsdcAskCommit: 15, maxUsdcBidCommit: 15 },
  });
  for (const o of wider) {
    assert.ok(Math.abs(o.notionalUsd - 5) < 0.01);
  }
  assert.ok(bidUsd <= DEFAULT_CONFIG.maxUsdcBidCommit + 0.01);
  for (const b of bids) for (const a of asks) {
    assert.ok(Number(b.price) < Number(a.price), "every bid strictly below every ask");
    assert.equal(b.blockedReason, null);
    assert.equal(a.blockedReason, null);
  }
  // Ask prices rise with levels; bid prices fall with levels.
  assert.ok(Number(asks[0].price) < Number(asks[1].price));
  assert.ok(Number(asks[1].price) < Number(asks[2].price));
  assert.ok(Number(bids[0].price) > Number(bids[1].price));
  assert.ok(Number(bids[1].price) > Number(bids[2].price));
});

test("no-cross filter blocks bid at/above best ask and ask at/below best bid", () => {
  const plan = buildQuotePlan({ referenceUsd: REF, bestAskUsd: 0.00004000, bestBidUsd: 0.00007000 });
  const bids = plan.filter((o) => o.side === "BUY");
  const asks = plan.filter((o) => o.side === "SELL");
  assert.ok(bids.every((b) => b.blockedReason === "would_cross_best_ask"));
  assert.ok(asks.every((a) => a.blockedReason === "would_cross_best_bid"));
});

test("order struct uses L1 tokens, 1e8 price, and exact amounts", () => {
  const plan = buildQuotePlan({ referenceUsd: REF });
  const buy = plan.find((o) => o.side === "BUY");
  const sell = plan.find((o) => o.side === "SELL");
  const sBuy = buildOrderStruct(buy, {
    maker: DEFAULT_MAKER,
    nonce: "42",
    deadline: 2000000000,
    salt: `0x${"22".repeat(32)}`,
  });
  const sSell = buildOrderStruct(sell, {
    maker: DEFAULT_MAKER,
    nonce: "42",
    deadline: 2000000000,
    salt: `0x${"33".repeat(32)}`,
  });
  assert.equal(sBuy.isBuy, true);
  assert.equal(sBuy.tokenIn, USDC);
  assert.equal(sBuy.tokenOut, XOM);
  assert.equal(sBuy.amountIn, buy.quoteUnits.toString());
  assert.equal(sBuy.amountOut, buy.baseUnits.toString());
  assert.equal(sBuy.price, buy.priceInt.toString());
  assert.equal(sBuy.matchingValidator, "0x0000000000000000000000000000000000000001");
  assert.equal(sSell.isBuy, false);
  assert.equal(sSell.tokenIn, XOM);
  assert.equal(sSell.tokenOut, USDC);
  assert.equal(sSell.amountIn, sell.baseUnits.toString());
  assert.equal(sSell.amountOut, sell.quoteUnits.toString());
  // SELL ask rounds its quote leg DOWN (effective ask <= displayed price);
  // BUY bid rounds its quote leg UP (effective bid >= displayed price) so
  // integer settlement proportionality can satisfy both signed orders.
  const sellFloor = (sell.baseUnits * sell.priceInt) / 10n ** 20n;
  assert.equal(sell.quoteUnits, sellFloor);
  const buyCeil =
    (buy.baseUnits * buy.priceInt + 10n ** 20n - 1n) / 10n ** 20n;
  assert.equal(buy.quoteUnits, buyCeil);
  assert.ok(buy.quoteUnits >= (buy.baseUnits * buy.priceInt) / 10n ** 20n);
  assert.ok(sell.quoteUnits <= (sell.baseUnits * sell.priceInt) / 10n ** 20n);
});

test("evaluateBlockers passes clean preconditions and stops on every safety gate", () => {
  const plan = buildQuotePlan({ referenceUsd: REF });
  const nowSec = 1_800_000_000;
  const clean = {
    reference: { priceUsd: REF, asOfSec: nowSec - 10, source: CANONICAL_XOM_SOURCE },
    config: DEFAULT_CONFIG,
    balances: { xom: 10_000_000, usdc: 300 },
    allowances: { xom: 10_000_000, usdc: 300 },
    openOrders: [],
    planOrders: plan,
    killSwitch: false,
    pilotPnlUsd: 0,
    nowSec,
  };
  assert.deepEqual(evaluateBlockers(clean), []);

  const codes = (patch) =>
    evaluateBlockers({ ...clean, ...patch, config: { ...DEFAULT_CONFIG, ...(patch.config ?? {}) } }).map((b) => b.code);
  assert.ok(codes({ killSwitch: true }).includes("KILL_SWITCH"));
  assert.ok(codes({ reference: { priceUsd: REF, asOfSec: nowSec - 9999, source: CANONICAL_XOM_SOURCE } }).includes("REFERENCE_STALE"));
  assert.ok(codes({ reference: { priceUsd: REF, asOfSec: nowSec - 10, source: CANONICAL_XOM_SOURCE, stale: true, staleReason: "old" } }).includes("REFERENCE_STALE"));
  assert.ok(codes({ reference: { priceUsd: REF, asOfSec: nowSec - 10, source: "OmniCoin L1 XOM/USDC pair 30-minute TWAP" } }).includes("REFERENCE_SOURCE"));
  assert.deepEqual(codes({ reference: { priceUsd: REF, asOfSec: nowSec - 10, source: CANONICAL_XOM_FALLBACK_SOURCE } }), []);
  assert.ok(codes({ reference: { priceUsd: REF, asOfSec: nowSec + 600, source: CANONICAL_XOM_SOURCE } }).includes("REFERENCE_STALE"));
  assert.ok(codes({ balances: { xom: 0, usdc: 0 } }).includes("INSUFFICIENT_XOM"));
  assert.ok(codes({ balances: { xom: 10_000_000, usdc: 0 } }).includes("INSUFFICIENT_USDC"));
  assert.ok(codes({ allowances: { xom: 0, usdc: 300 } }).includes("XOM_ALLOWANCE"));
  assert.ok(codes({ allowances: { xom: 10_000_000, usdc: 0 } }).includes("USDC_ALLOWANCE"));
  assert.ok(codes({ pilotPnlUsd: -25.01 }).includes("LOSS_CAP"));
  assert.deepEqual(codes({ pilotPnlUsd: -24.99 }), []);

  // Caps and order-count.
  const overAsk = [{ ...plan[0], side: "SELL", baseQty: "600000", notionalUsd: 1 }];
  assert.ok(codes({ planOrders: overAsk, balances: { xom: 99e9, usdc: 999 }, allowances: { xom: 99e9, usdc: 999 } }).includes("ASK_CAP"));
  const overAskNotional = [{ ...plan[0], side: "SELL", baseQty: "100000", notionalUsd: 16 }];
  assert.ok(codes({ planOrders: overAskNotional }).includes("ASK_NOTIONAL_CAP"));
  const overBid = [{ ...plan[0], side: "BUY", baseQty: "1", notionalUsd: 16 }];
  assert.ok(codes({ planOrders: overBid, balances: { xom: 10_000_000, usdc: 999 }, allowances: { xom: 10_000_000, usdc: 999 } }).includes("BID_CAP"));
  const sevenOrders = Array.from({ length: 7 }, () => ({ ...plan[0], baseQty: "1", notionalUsd: 0.01 }));
  assert.ok(codes({ planOrders: sevenOrders }).includes("ORDER_COUNT_CAP"));
  // --replace cancels the existing book before placing, so old orders must
  // not consume the order-count cap.
  const threeOpen = Array.from({ length: 3 }, () => ({ side: "SELL", remaining: "1", price: "0.00005" }));
  assert.ok(codes({ openOrders: threeOpen }).includes("ORDER_COUNT_CAP"));
  assert.deepEqual(codes({ openOrders: threeOpen, openOrdersReplaced: true }), []);
});

test("fills and pilot PnL math", () => {
  const buy = { pilotXom: 5_000_000, pilotUsdc: 250, order: { side: "BUY", baseQty: "1000000", price: "0.00005" } };
  const afterBuy = applyFill(buy);
  assert.equal(afterBuy.pilotXom, 6_000_000);
  assert.ok(Math.abs(afterBuy.pilotUsdc - 200) < 1e-9);
  const sell = { pilotXom: 5_000_000, pilotUsdc: 250, order: { side: "SELL", baseQty: "1000000", price: "0.00005" } };
  const afterSell = applyFill(sell);
  assert.equal(afterSell.pilotXom, 4_000_000);
  assert.ok(Math.abs(afterSell.pilotUsdc - 300) < 1e-9);

  const flat = computePilotPnlUsd({
    pilotXom: 5_000_000,
    pilotUsdc: 250,
    referenceUsd: REF,
    baselineXom: 5_000_000,
    baselineUsdc: 250,
    baselinePriceUsd: REF,
  });
  assert.equal(Math.round(flat * 1e6), 0);
  const down = computePilotPnlUsd({
    pilotXom: 5_000_000,
    pilotUsdc: 250,
    referenceUsd: REF * 0.99,
    baselineXom: 5_000_000,
    baselineUsdc: 250,
    baselinePriceUsd: REF,
  });
  assert.ok(down < 0 && down > -5);
});

test("signer allowlist refuses protocol/cold/compromised keys and wrong personal key", () => {
  assert.doesNotThrow(() => assertAllowedSigner(DEFAULT_MAKER));
  assert.throws(() => assertAllowedSigner("0x021868f2E3D49C059EF52B539AAa933B437e0321"));
  assert.throws(() => assertAllowedSigner("0x5169ce023c76f516710395BDad053d935C054aa2"));
  assert.throws(() => assertAllowedSigner("0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e"));
  assert.throws(() => assertAllowedSigner("0x0000000000000000000000000000000000000002"));
});

test("gapBps sanity", () => {
  assert.ok(Math.abs(gapBps(0.00005122, 0.00002777) - 4579.3) < 5);
});

test("durable approval targets survive many fill cycles and cannot be set below the quote caps", () => {
  const defaults = resolveApproveAmounts();
  assert.equal(defaults.xom, String(DEFAULT_APPROVE_XOM));
  assert.equal(defaults.usdc, String(DEFAULT_APPROVE_USDC));
  assert.ok(Number(defaults.usdc) > DEFAULT_CONFIG.maxUsdcBidCommit);
  assert.ok(Number(defaults.xom) > DEFAULT_CONFIG.maxXomAskCommit);
  const custom = resolveApproveAmounts({ approveUsdc: "125", approveXom: "3000000" });
  assert.equal(custom.usdc, "125");
  assert.equal(custom.xom, "3000000");
  assert.throws(() => resolveApproveAmounts({ approveUsdc: "1" }));
  assert.throws(() => resolveApproveAmounts({ approveXom: "100" }));
  assert.throws(() => resolveApproveAmounts({ approveUsdc: "0" }));
  assert.throws(() => resolveApproveAmounts({ approveXom: "abc" }));
  // Higher --level-usd widens both sides; default USDC target still at least one cycle.
  const wide = resolveApproveAmounts({
    config: { ...DEFAULT_CONFIG, maxUsdcBidCommit: 3000, maxUsdcAskCommit: 3000 },
  });
  assert.ok(Number(wide.usdc) >= 3000);
});

test("execute-mode wallet is connected to the provider before contract writes", async () => {
  const wallet = Wallet.createRandom();
  assert.equal(wallet.provider, null);
  const provider = new JsonRpcProvider("http://127.0.0.1:1", 88008, { staticNetwork: true });
  const connected = attachProvider(wallet, provider);
  assert.ok(connected.provider);
  assert.equal(connected.address, wallet.address);
  assert.equal(attachProvider(null, provider), null);
  // Sending now reaches the provider (would fail with missing provider before).
  await assert.rejects(
    () => connected.sendTransaction({ to: connected.address, value: 0 }),
    (err) => err.code !== "UNSUPPORTED_OPERATION",
  );
});

test("auto-approve only runs when every blocker is an allowance shortfall", () => {
  assert.equal(isAllowanceOnlyBlockers([{ code: "USDC_ALLOWANCE" }]), true);
  assert.equal(
    isAllowanceOnlyBlockers([{ code: "USDC_ALLOWANCE" }, { code: "XOM_ALLOWANCE" }]),
    true,
  );
  assert.equal(
    isAllowanceOnlyBlockers([{ code: "USDC_ALLOWANCE" }, { code: "REFERENCE_STALE" }]),
    false,
  );
  assert.equal(isAllowanceOnlyBlockers([]), false);
  assert.equal(isAllowanceOnlyBlockers([{ code: "KILL_SWITCH" }]), false);
});
