#!/usr/bin/env node
/**
 * personal-clob-market-maker.mjs — disclosed personal XOM/USDC CLOB market maker.
 *
 * Zero new contracts. The bot quotes two-sided resting limit orders on the
 * native OmniCoin XOM/USDC order book and signs each order with DEXSettlement
 * EIP-712 typed data (domain version 3, chainId 88008). Orders are submitted
 * through the public trustless endpoint POST /api/v1/dex/orders/submit-signed.
 *
 * SAFETY MODEL (all caps are hard, fail-closed):
 *   - Dry run is the DEFAULT. Nothing is signed-and-sent, approved, cancelled,
 *     or otherwise broadcast without --execute.
 *   - Personal wallet only (default rick 0xEFc0…873A). The protocol treasury,
 *     the compromised old deployer and the cold successor are refused.
 *   - Max ask commitment: 3 USDC notional (3 levels × $1), sized in XOM at
 *     each ask price so the sell side matches the buy wedge instead of forming
 *     a sell wall. A hard 500,000 XOM inventory ceiling backs the notional cap.
 *   - Max bid commitment: 3 USDC (3 levels × $1; founder decision 2026-12-29,
 *     halved from $2/level so users selling XOM move the USDC price down
 *     faster; previously $5/level and then $2/level, originally 125 USDC).
 *   - Easy size-cap control: `--level-usd <usd>` (or MM_LEVEL_USD) sets the
 *     USDC budget per level on BOTH sides; side cap = level × levelsPerSide.
 *     Default $1/level → $3/side; pass e.g. `--level-usd 2` to restore the
 *     prior $6/side window or `--level-usd 5` for $15/side.
 *   - Max open orders: 6 (3 per side).
 *   - Loss cap: $25 (10% of the pilot's USDC side). Stop quoting and cancel
 *     when the pilot inventory's mark-to-market drawdown exceeds the cap.
 *   - Reference price: the canonical OmniBazaar CLOB XOM/USDC 30-minute
 *     trade TWAP (or the labelled LFJ fallback while the CLOB has no settled
 *     trades) from /api/v1/prices/latest/XOM. Source must be in the allowed
 *     list, priceWei positive, and updatedAt fresh.
 *   - Stale-reference stop: canonical reference older than 600s, wrong source,
 *     or invalid payload ⇒ stop and cancel. Pool 6 is retired and not read.
 *   - No-cross check: submit-signed does NOT enforce maker-only (postOnly is
 *     not a field on that route), so the bot itself refuses any bid at/above
 *     the best ask, any ask at/below the best bid, or its own crossed book.
 *   - Kill switch: create the file at $MM_KILL_FILE (default ~/.ob-mm-kill)
 *     to stop quoting; --execute cancels open orders when it is present.
 *   - Short order deadline (900s) so an off-chain cancel leaves only a short
 *     window in which a copied signature could still be settled on-chain.
 *
 * USAGE
 *   node personal-clob-market-maker.mjs --dry-run
 *   node personal-clob-market-maker.mjs --key-dir . --dry-run
 *   node personal-clob-market-maker.mjs --key-dir . --execute
 *   node personal-clob-market-maker.mjs --key-dir . --approve --execute
 *   node personal-clob-market-maker.mjs --key-dir . --approve --approve-usdc 250 --approve-xom 2500000 --execute
 *   node personal-clob-market-maker.mjs --key-dir . --cancel-all --execute
 *   node personal-clob-market-maker.mjs --key-dir . --replace --execute
 *   node personal-clob-market-maker.mjs --key-dir . --replace --execute --auto-approve
 *   node personal-clob-market-maker.mjs --key-dir . --level-usd 5 --dry-run
 *
 * Allowance durability: `--approve` establishes a durable allowance (default
 * 2,500,000 XOM / 250 USDC, never lower than the current quote caps) rather
 * than one cycle's $3 bid cap. `--auto-approve` (used by the loop script)
 * renews that durable allowance automatically when the ONLY remaining
 * blocker is XOM_ALLOWANCE or USDC_ALLOWANCE; every other blocker still
 * stops quoting.
 *
 * The key is found by RICK_KEY_FILE / MM_KEY_FILE, MM_PRIVATE_KEY, --key-file,
 * or by deriving the address from every key file in --key-dir until one
 * matches the configured maker. A key is never printed. Run --dry-run first
 * and read the blockers.
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  Contract,
  JsonRpcProvider,
  TypedDataEncoder,
  Wallet,
  ZeroAddress,
  formatUnits,
  parseUnits,
  verifyTypedData,
} from "ethers";

export const CHAIN_ID = 88008;
export const RPC_URL = "https://rpc.omnicoin.net";
export const API_URL = process.env.MM_API_URL || "https://api.omnibazaar.com";
export const PAIR = "XOM/USDC";
export const DEX_SETTLEMENT = "0x6d846F3AD935AeBd2f245a04228B030949B6e761";
export const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
export const USDC = "0x81f4072fcca24d373ffcb34c248995dfc6c1219c";
export const MATCHING_VALIDATOR = "0x0000000000000000000000000000000000000001";
export const DEFAULT_MAKER = "0xEFc0015487b4fF046981bB427553496d14D0873A";

export const CANONICAL_XOM_SOURCE =
  "OmniBazaar CLOB XOM/USDC 30-minute trade TWAP";
export const CANONICAL_XOM_FALLBACK_SOURCE =
  "LFJ BridgedXOM/WAVAX pair, Avalanche C-Chain";
export const CANONICAL_XOM_SOURCES = [
  CANONICAL_XOM_SOURCE,
  CANONICAL_XOM_FALLBACK_SOURCE,
];

export const EIP712_DOMAIN = {
  name: "OmniCoin DEX Settlement",
  version: "3",
  chainId: CHAIN_ID,
  verifyingContract: DEX_SETTLEMENT,
};

export const ORDER_TYPES = {
  Order: [
    { name: "trader", type: "address" },
    { name: "isBuy", type: "bool" },
    { name: "tokenIn", type: "address" },
    { name: "tokenOut", type: "address" },
    { name: "amountIn", type: "uint256" },
    { name: "amountOut", type: "uint256" },
    { name: "price", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "salt", type: "bytes32" },
    { name: "matchingValidator", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "referrer", type: "address" },
    { name: "referrer2", type: "address" },
  ],
};

/** Signers that must never run this bot: compromised deployer, treasury successor, cold successor. */
export const FORBIDDEN_SIGNERS = new Set([
  "0x021868f2e3d49c059ef52b539aaa933b437e0321", // compromised old deployer
  "0x5169ce023c76f516710395bdad053d935c054aa2", // protocol treasury
  "0x68d002bb315e8310c1344eea707f9c36ddc33e1e", // cold successor deployer
  "0x4f78386ca05e333639151fe0508b21d893cad222", // timelock
]);

export const DEFAULT_CONFIG = {
  maker: DEFAULT_MAKER,
  pilotXom: 5_000_000,
  pilotUsdc: 250,
  maxUsdcAskCommit: 3, // ask notional budget: 3 levels × $1
  maxXomAskCommit: 500_000, // hard inventory ceiling (≈$25 at current reference)
  maxUsdcBidCommit: 3, // bid notional budget: 3 levels × $1
  maxOpenOrders: 6,
  levelsPerSide: 3,
  spreadBps: 300, // first level is ±3% from reference
  levelStepBps: 150, // next levels ±4.5%, ±6%
  orderTtlSeconds: 900,
  maxReferenceAgeSec: 600,
  maxLossUsd: 25,
  minOrderXom: 1,
};

// Durable approval targets. One allowance approval must survive many fill
// cycles, otherwise every few fills leaves allowance below the per-cycle bid
// cap and --replace cancels the book and refuses to quote (the block seen on
// 2026-12-26 after 182 fills consumed the original 125 USDC approval).
export const DEFAULT_APPROVE_XOM = 2_500_000;
export const DEFAULT_APPROVE_USDC = 250;

// ───────────────────────────── pure helpers ─────────────────────────────

/**
 * Resolve the allowance amounts `--approve` should establish. These are
 * intentionally larger than one cycle's quote cap: the per-cycle caps in
 * DEFAULT_CONFIG still bound every order; the ERC-20 allowance is the
 * spending permit that must not run dry after one fill.
 * @param opts - optional config override and CLI/env raw values.
 * @returns Human-readable exact XOM and USDC approval targets.
 */
export function resolveApproveAmounts({ config = DEFAULT_CONFIG, approveXom, approveUsdc } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const parsePositive = (raw, fallback, label) => {
    const value = raw === undefined || raw === null || raw === "" ? fallback : Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`${label} must be a positive number (got ${JSON.stringify(raw)})`);
    }
    return value;
  };
  const xom = parsePositive(
    approveXom,
    Math.max(DEFAULT_APPROVE_XOM, cfg.maxXomAskCommit),
    "--approve-xom / MM_APPROVE_XOM",
  );
  const usdc = parsePositive(
    approveUsdc,
    Math.max(DEFAULT_APPROVE_USDC, cfg.maxUsdcBidCommit),
    "--approve-usdc / MM_APPROVE_USDC",
  );
  if (xom < cfg.maxXomAskCommit) {
    throw new Error(`--approve-xom ${xom} < max ask commitment ${cfg.maxXomAskCommit}`);
  }
  if (usdc < cfg.maxUsdcBidCommit) {
    throw new Error(`--approve-usdc ${usdc} < max bid commitment ${cfg.maxUsdcBidCommit}`);
  }
  return { xom: String(xom), usdc: String(usdc) };
}

/**
 * Attach the JSON-RPC provider to a loaded wallet so execute-mode contract
 * calls (approve, invalidateNonce) can send transactions. Ethers v6 throws
 * "missing provider" when a Wallet is connected to a Contract without one.
 * @param wallet - ethers Wallet or null (dry run).
 * @param provider - ethers Provider.
 * @returns The wallet with a provider attached, or the original null wallet.
 */
export function attachProvider(wallet, provider) {
  if (!wallet || !provider) return wallet;
  return wallet.provider ? wallet : wallet.connect(provider);
}

/** True when blockers exist and every one is an allowance shortfall. */
export function isAllowanceOnlyBlockers(blockers) {
  return (
    Array.isArray(blockers) &&
    blockers.length > 0 &&
    blockers.every(
      (b) => b?.code === "USDC_ALLOWANCE" || b?.code === "XOM_ALLOWANCE",
    )
  );
}

/**
 * Resolve a per-side USDC commitment cap from a per-level budget.
 * `--level-usd` / `MM_LEVEL_USD` use this so raising or lowering the size cap
 * is one number in one place on both sides.
 * @param levelUsd - USDC budget per level (positive number).
 * @param levelsPerSide - Number of quote levels on each side.
 * @returns Total USDC cap for one side, rounded to USDC 6-decimal precision.
 */
export function resolveUsdcSideCap(
  levelUsd,
  levelsPerSide = DEFAULT_CONFIG.levelsPerSide,
) {
  const perLevel = Number(levelUsd);
  const levels = Number(levelsPerSide);
  if (!Number.isFinite(perLevel) || perLevel <= 0) {
    throw new Error(`--level-usd must be a positive number (got ${JSON.stringify(levelUsd)})`);
  }
  if (!Number.isFinite(levels) || !Number.isInteger(levels) || levels <= 0) {
    throw new Error(`levelsPerSide must be a positive integer (got ${JSON.stringify(levelsPerSide)})`);
  }
  return Number((perLevel * levels).toFixed(6));
}

/** Convert USD-per-XOM into the signed CLOB integer (1e8 units). */
export function toClobPriceInt(usdPerXom) {
  if (!Number.isFinite(usdPerXom) || usdPerXom <= 0) return null;
  const parsed = parseUnits(usdPerXom.toFixed(8), 8);
  return parsed > 0n ? parsed : null;
}

/** Convert a 1e8-scaled price integer to the 8-decimal human string. */
export function priceIntToString(priceInt) {
  return Number(formatUnits(priceInt, 8)).toFixed(8);
}

/** Basis-point gap between two positive prices. */
export function gapBps(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return Infinity;
  return (Math.abs(a - b) / Math.max(a, b)) * 10_000;
}

/**
 * Build a two-sided resting quote plan from the reference price.
 * Returns orders with exact signed amounts and 1e8 price integers.
 */
export function buildQuotePlan({
  referenceUsd,
  config = DEFAULT_CONFIG,
  bestBidUsd = null,
  bestAskUsd = null,
}) {
  if (!Number.isFinite(referenceUsd) || referenceUsd <= 0) {
    throw new Error("buildQuotePlan requires a positive reference price");
  }
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const orders = [];

  // Equal split of the ask and bid USDC budgets across levels (6 decimals).
  const askUsdcPerLevel = Math.floor((cfg.maxUsdcAskCommit * 1e6) / cfg.levelsPerSide) / 1e6;
  const bidUsdcPerLevel = Math.floor((cfg.maxUsdcBidCommit * 1e6) / cfg.levelsPerSide) / 1e6;

  for (let i = 0; i < cfg.levelsPerSide; i += 1) {
    const offsetBps = cfg.spreadBps + i * cfg.levelStepBps;

    // Bid level.
    const bidUsd = referenceUsd * (1 - offsetBps / 10_000);
    const bidPriceInt = toClobPriceInt(bidUsd);
    if (bidPriceInt !== null && bidPriceInt > 0n) {
      const bidPriceStr = priceIntToString(bidPriceInt);
      const bidPriceNum = Number(bidPriceStr);
      // base XOM quantity = budget / price, truncated to 6 decimals
      const rawQty = Math.floor((bidUsdcPerLevel / bidPriceNum) * 1e6) / 1e6;
      const qtyStr = rawQty.toFixed(6);
      const baseUnits = parseUnits(qtyStr, 18);
      // Quote USDC units from exact integer price: base(18) * (priceInt/1e8) -> USDC(6).
      // Round UP for a BUY (maker pays USDC): the signed amountIn/amountOut
      // ratio must not sit below the displayed bid price, or a taker selling
      // at that displayed price cannot satisfy DEXSettlement's maker-rate
      // proportionality check in integer units. Rounding up stays <= budget
      // because baseQty = floor(budget / price * 1e6) / 1e6.
      const quoteUnits =
        (baseUnits * bidPriceInt + 10n ** 20n - 1n) / 10n ** 20n;
      const crosses = bestAskUsd !== null && Number.isFinite(bestAskUsd) && bidPriceNum >= bestAskUsd;
      if (baseUnits > 0n && quoteUnits > 0n) {
        orders.push({
          side: "BUY",
          level: i,
          priceInt: bidPriceInt,
          price: bidPriceStr,
          baseQty: qtyStr,
          baseUnits,
          quoteUnits,
          quoteAmount: formatUnits(quoteUnits, 6),
          notionalUsd: Number(formatUnits(quoteUnits, 6)),
          blockedReason: crosses ? "would_cross_best_ask" : null,
        });
      }
    }

    // Ask level.
    const askUsd = referenceUsd * (1 + offsetBps / 10_000);
    const askPriceInt = toClobPriceInt(askUsd);
    if (askPriceInt !== null && askPriceInt > 0n) {
      const askPriceStr = priceIntToString(askPriceInt);
      const askPriceNum = Number(askPriceStr);
      // base XOM quantity = budget / ask price, truncated to 6 decimals
      const rawQty = Math.floor((askUsdcPerLevel / askPriceNum) * 1e6) / 1e6;
      const qtyStr = rawQty.toFixed(6);
      const baseUnits = parseUnits(qtyStr, 18);
      const quoteUnits = (baseUnits * askPriceInt) / 10n ** 20n;
      const crosses = bestBidUsd !== null && Number.isFinite(bestBidUsd) && askPriceNum <= bestBidUsd;
      if (baseUnits > 0n && quoteUnits > 0n) {
        orders.push({
          side: "SELL",
          level: i,
          priceInt: askPriceInt,
          price: askPriceStr,
          baseQty: qtyStr,
          baseUnits,
          quoteUnits,
          quoteAmount: formatUnits(quoteUnits, 6),
          notionalUsd: Number(formatUnits(quoteUnits, 6)),
          blockedReason: crosses ? "would_cross_best_bid" : null,
        });
      }
    }
  }

  // Internal no-cross invariant: every bid must be strictly below every ask.
  const bids = orders.filter((o) => o.side === "BUY");
  const asks = orders.filter((o) => o.side === "SELL");
  for (const b of bids) {
    const lowestAsk = asks.reduce((m, a) => (BigInt(a.priceInt) < m ? BigInt(a.priceInt) : m), 2n ** 255n);
    if (BigInt(b.priceInt) >= lowestAsk) b.blockedReason = b.blockedReason || "self_cross";
  }
  return orders;
}

/** Convert an order plan entry into the EIP-712 settlement struct. */
export function buildOrderStruct(order, { maker, nonce, deadline, salt }) {
  const isBuy = order.side === "BUY";
  return {
    trader: maker,
    isBuy,
    tokenIn: isBuy ? USDC : XOM,
    tokenOut: isBuy ? XOM : USDC,
    amountIn: (isBuy ? order.quoteUnits : order.baseUnits).toString(),
    amountOut: (isBuy ? order.baseUnits : order.quoteUnits).toString(),
    price: order.priceInt.toString(),
    deadline: String(deadline),
    salt,
    matchingValidator: MATCHING_VALIDATOR,
    nonce: String(nonce),
    referrer: ZeroAddress,
    referrer2: ZeroAddress,
  };
}

/**
 * Pure risk/blocker evaluation. Any returned blocker stops quoting.
 * `orders` are the planned orders; `openOrders` are our existing open orders.
 */
export function evaluateBlockers({
  reference,
  config = DEFAULT_CONFIG,
  balances,
  allowances,
  openOrders = [],
  openOrdersReplaced = false,
  planOrders,
  killSwitch = false,
  pilotPnlUsd = 0,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const blockers = [];
  const push = (code, detail) => blockers.push({ code, detail });

  if (killSwitch) push("KILL_SWITCH", "kill-switch file is present");
  if (!reference || !Number.isFinite(reference.priceUsd) || reference.priceUsd <= 0) {
    push("REFERENCE_UNAVAILABLE", "canonical reference price unavailable");
  } else {
    if (!CANONICAL_XOM_SOURCES.includes(reference.source)) {
      push("REFERENCE_SOURCE", `unexpected reference source: ${reference.source ?? "missing"}`);
    }
    if (reference.stale) {
      push("REFERENCE_STALE", reference.staleReason || "canonical reference stale");
    } else if (reference.asOfSec && nowSec - reference.asOfSec > cfg.maxReferenceAgeSec) {
      push("REFERENCE_STALE", `reference age ${nowSec - reference.asOfSec}s > ${cfg.maxReferenceAgeSec}s`);
    } else if (reference.asOfSec && reference.asOfSec - nowSec > 60) {
      push("REFERENCE_STALE", "reference timestamp is in the future");
    }
  }
  // Existing open order commitments. In --replace mode the existing orders
  // are cancelled before the planned quotes are placed, so they must not
  // consume the order-count or commitment caps.
  const activeOpenOrders = openOrdersReplaced ? [] : openOrders;
  let openAskXom = 0;
  let openBidUsdc = 0;
  for (const o of activeOpenOrders) {
    const qty = Number(o.remaining || o.quantity || 0);
    const price = Number(o.price || 0);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    if (String(o.side).toUpperCase() === "SELL") openAskXom += qty;
    else if (String(o.side).toUpperCase() === "BUY") openBidUsdc += qty * (Number.isFinite(price) ? price : 0);
  }
  const plannedAskXom = planOrders.filter((o) => o.side === "SELL").reduce((s, o) => s + Number(o.baseQty), 0);
  const plannedAskUsdc = planOrders.filter((o) => o.side === "SELL").reduce((s, o) => s + o.notionalUsd, 0);
  const plannedBidUsdc = planOrders.filter((o) => o.side === "BUY").reduce((s, o) => s + o.notionalUsd, 0);

  if (plannedAskXom > cfg.maxXomAskCommit + 1e-6) {
    push("ASK_CAP", `planned asks ${plannedAskXom} XOM > ceiling ${cfg.maxXomAskCommit}`);
  }
  if (plannedAskUsdc > cfg.maxUsdcAskCommit + 0.01) {
    push("ASK_NOTIONAL_CAP", `planned asks $${plannedAskUsdc.toFixed(4)} > cap $${cfg.maxUsdcAskCommit}`);
  }
  if (plannedBidUsdc > cfg.maxUsdcBidCommit + 0.01) {
    push("BID_CAP", `planned bids $${plannedBidUsdc.toFixed(4)} > cap $${cfg.maxUsdcBidCommit}`);
  }
  if (activeOpenOrders.length + planOrders.length > cfg.maxOpenOrders) {
    push("ORDER_COUNT_CAP", `open ${activeOpenOrders.length} + planned ${planOrders.length} > ${cfg.maxOpenOrders}`);
  }
  // Balances are checked against planned (fresh) orders; in dry-run they are
  // informational because the bot is not placing. In execute mode they block.
  if (balances) {
    const xom = Number(balances.xom || 0);
    const usdc = Number(balances.usdc || 0);
    if (xom < plannedAskXom) push("INSUFFICIENT_XOM", `balance ${xom} < planned asks ${plannedAskXom}`);
    if (usdc < plannedBidUsdc) push("INSUFFICIENT_USDC", `balance ${usdc} < planned bids ${plannedBidUsdc}`);
  }
  if (allowances) {
    const xomAllow = Number(allowances.xom || 0);
    const usdcAllow = Number(allowances.usdc || 0);
    if (xomAllow < plannedAskXom) push("XOM_ALLOWANCE", `allowance ${xomAllow} < planned asks ${plannedAskXom}`);
    if (usdcAllow < plannedBidUsdc) push("USDC_ALLOWANCE", `allowance ${usdcAllow} < planned bids ${plannedBidUsdc}`);
  }
  if (pilotPnlUsd < -Math.abs(cfg.maxLossUsd)) {
    push("LOSS_CAP", `pilot PnL $${pilotPnlUsd.toFixed(2)} < -$${cfg.maxLossUsd}`);
  }
  return blockers;
}

/** Compute pilot mark-to-market PnL from a baseline and current pilot inventory. */
export function computePilotPnlUsd({ pilotXom, pilotUsdc, referenceUsd, baselineXom, baselineUsdc, baselinePriceUsd }) {
  if (!Number.isFinite(referenceUsd) || referenceUsd <= 0) return 0;
  const nowValue = pilotXom * referenceUsd + pilotUsdc;
  const baselineValue = baselineXom * baselinePriceUsd + baselineUsdc;
  return nowValue - baselineValue;
}

/**
 * Apply a tracked fill to pilot inventory. Used by execute-mode state tracking
 * when an order we placed disappears from the open book without a cancel.
 */
export function applyFill({ pilotXom, pilotUsdc, order }) {
  const qty = Number(order.baseQty ?? order.quantity);
  const price = Number(order.price);
  if (!Number.isFinite(qty) || !Number.isFinite(price)) return { pilotXom, pilotUsdc };
  if (String(order.side).toUpperCase() === "BUY") {
    return { pilotXom: pilotXom + qty, pilotUsdc: pilotUsdc - qty * price };
  }
  return { pilotXom: pilotXom - qty, pilotUsdc: pilotUsdc + qty * price };
}

/** Whether an address is allowed to sign for this bot. */
export function assertAllowedSigner(address, expectedMaker = DEFAULT_MAKER) {
  const a = String(address).toLowerCase();
  if (FORBIDDEN_SIGNERS.has(a)) {
    throw new Error(`refusing forbidden signer ${address} — protocol/cold/compromised keys may never run this bot`);
  }
  if (a !== String(expectedMaker).toLowerCase()) {
    throw new Error(`signer ${address} does not match configured personal maker ${expectedMaker}`);
  }
}

// ───────────────────────────── network helpers ─────────────────────────────

async function fetchJson(url, opts = {}) {
  const resp = await fetch(url, opts);
  const body = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, body };
}

async function fetchCanonicalReference() {
  try {
    const { ok, status, body } = await fetchJson(`${API_URL}/api/v1/prices/latest/XOM`);
    if (!ok) return { priceUsd: 0, source: null, stale: true, staleReason: `HTTP ${status}` };
    const source = String(body.source ?? "");
    const priceUsd = Number(body.priceUSD);
    const updatedAtMs = Date.parse(String(body.updatedAt ?? ""));
    const nowMs = Date.now();
    const ageSec = Number.isFinite(updatedAtMs) ? Math.floor((nowMs - updatedAtMs) / 1000) : Infinity;
    let priceWeiOk = false;
    try {
      priceWeiOk = BigInt(String(body.priceWei ?? "")) > 0n;
    } catch {
      priceWeiOk = false;
    }
    const reasons = [];
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) reasons.push("priceUSD invalid");
    if (!CANONICAL_XOM_SOURCES.includes(source)) reasons.push(`source mismatch: ${source || "missing"}`);
    if (!Number.isFinite(ageSec)) reasons.push("missing updatedAt");
    else if (ageSec > DEFAULT_CONFIG.maxReferenceAgeSec) reasons.push(`age ${ageSec}s > ${DEFAULT_CONFIG.maxReferenceAgeSec}s`);
    else if (ageSec < -60) reasons.push("timestamp in future");
    if (!priceWeiOk) reasons.push("priceWei invalid");
    return {
      priceUsd,
      source,
      updatedAt: body.updatedAt ?? null,
      asOfSec: Number.isFinite(updatedAtMs) ? Math.floor(updatedAtMs / 1000) : 0,
      ageSec,
      stale: reasons.length > 0,
      staleReason: reasons.join("; "),
    };
  } catch (e) {
    return { priceUsd: 0, source: null, stale: true, staleReason: e instanceof Error ? e.message : String(e) };
  }
}

async function sendAllowanceApprovals({ wallet, provider, maker, approveAmounts, execute }) {
  const signer = attachProvider(wallet, provider);
  const erc20Abi = [
    "function allowance(address,address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
  ];
  const targets = [
    { token: "XOM", address: XOM, decimals: 18, amount: parseUnits(String(approveAmounts.xom), 18) },
    { token: "USDC", address: USDC, decimals: 6, amount: parseUnits(String(approveAmounts.usdc), 6) },
  ];
  for (const t of targets) {
    const c = new Contract(t.address, erc20Abi, provider);
    const current = await c.allowance(maker, DEX_SETTLEMENT);
    if (current >= t.amount) {
      log(`${t.token} allowance already sufficient: ${formatUnits(current, t.decimals)} (target ${formatUnits(t.amount, t.decimals)})`);
      continue;
    }
    log(`${t.token} allowance ${formatUnits(current, t.decimals)} < target ${formatUnits(t.amount, t.decimals)}`);
    if (!execute) {
      log(`DRY-RUN approve: would approve ${formatUnits(t.amount, t.decimals)} ${t.token} to DEXSettlement`);
      continue;
    }
    const tx = await c.connect(signer).approve(DEX_SETTLEMENT, t.amount, { gasPrice: 2n });
    log(`${t.token} approve tx ${tx.hash}`);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${t.token} approve reverted`);
    log(`${t.token} approve confirmed in block ${receipt.blockNumber}`);
  }
  if (!execute) log("DRY-RUN approve: nothing sent (add --execute to send)");
}

async function readBalancesAndAllowances(provider, owner) {
  const erc20 = [
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address,address) view returns (uint256)",
  ];
  const xom = new Contract(XOM, erc20, provider);
  const usdc = new Contract(USDC, erc20, provider);
  const [xomBal, usdcBal, xomAllow, usdcAllow, nativeBal] = await Promise.all([
    xom.balanceOf(owner),
    usdc.balanceOf(owner),
    xom.allowance(owner, DEX_SETTLEMENT),
    usdc.allowance(owner, DEX_SETTLEMENT),
    provider.getBalance(owner),
  ]);
  return {
    balances: { xom: Number(formatUnits(xomBal, 18)), usdc: Number(formatUnits(usdcBal, 6)), nativeXom: Number(formatUnits(nativeBal, 18)) },
    allowances: { xom: Number(formatUnits(xomAllow, 18)), usdc: Number(formatUnits(usdcAllow, 6)) },
  };
}

function normalizeOpenOrders(raw) {
  const list = Array.isArray(raw) ? raw : (raw?.data ?? raw?.orders ?? []);
  return list.filter((o) => String(o.status ?? "").toUpperCase() === "OPEN");
}

async function fetchOpenOrders(maker) {
  const { ok, body } = await fetchJson(`${API_URL}/api/v1/dex/orders/open?pair=${encodeURIComponent(PAIR)}`);
  if (!ok) return [];
  return normalizeOpenOrders(body).filter(
    (o) => String(o.userId ?? o.trader ?? "").toLowerCase() === maker.toLowerCase(),
  );
}

async function fetchOrderBook() {
  const { ok, body } = await fetchJson(`${API_URL}/api/v1/dex/orderbook/${encodeURIComponent(PAIR)}`);
  if (!ok) return { bids: [], asks: [] };
  // The encoded-slash route wraps its snapshot in `{ success, data }`;
  // the unencoded route returns the levels at top level. Accept both so the
  // bot's no-cross guard actually sees the live book.
  const payload = body?.data ?? body;
  return { bids: Array.isArray(payload?.bids) ? payload.bids : [], asks: Array.isArray(payload?.asks) ? payload.asks : [] };
}

async function fetchNonce(address) {
  const { ok, body } = await fetchJson(`${API_URL}/api/v1/dex/orders/nonce/${encodeURIComponent(address)}`);
  if (!ok) throw new Error(`nonce endpoint HTTP ${body?.error ?? ""}`);
  const nonce = body?.data?.nonce ?? body?.nonce;
  if (nonce === undefined || nonce === null) throw new Error("nonce endpoint returned no nonce");
  return String(nonce);
}

async function submitSigned({ order, signature, orderHash, quantity, price }) {
  const { ok, status, body } = await fetchJson(`${API_URL}/api/v1/dex/orders/submit-signed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      order,
      signature,
      orderHash,
      pair: PAIR,
      quantity,
      price,
      timeInForce: "GTC",
    }),
  });
  return { ok, status, body };
}

async function cancelOrderApi(wallet, orderId) {
  const timestamp = Date.now();
  const signedPayload = JSON.stringify({ action: "CANCEL_DEX_ORDER", orderId, timestamp });
  const signature = await wallet.signMessage(signedPayload);
  const { ok, status, body } = await fetchJson(`${API_URL}/api/v1/dex/orders/${encodeURIComponent(orderId)}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signature, timestamp, signedPayload }),
  });
  return { ok, status, body };
}

function normalizeKey(raw) {
  const trimmed = String(raw).trim().replace(/^["']|["']$/g, "");
  const hex = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  return /^0x[0-9a-fA-F]{64}$/.test(hex) ? hex : null;
}

function loadKeyFromEnvOrFile({ keyFile = "", keyDir = "", expectedMaker = DEFAULT_MAKER } = {}) {
  const file = keyFile || process.env.RICK_KEY_FILE || process.env.MM_KEY_FILE || "";
  if (file && existsSync(file)) {
    const key = normalizeKey(readFileSync(file, "utf8"));
    if (!key) throw new Error(`${file} does not contain a bare 64-hex private key`);
    return { key, source: path.basename(file) };
  }
  const value = process.env.MM_PRIVATE_KEY || "";
  const envKey = normalizeKey(value);
  if (envKey) return { key: envKey, source: "MM_PRIVATE_KEY" };
  if (keyDir) {
    let names = [];
    try {
      names = readdirSync(keyDir);
    } catch (e) {
      throw new Error(`cannot read --key-dir ${keyDir}: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const name of names) {
      if (!/\.(pk|key|txt)$/i.test(name)) continue;
      const full = path.join(keyDir, name);
      try {
        if (!statSync(full).isFile() || statSync(full).size >= 4096) continue;
        const key = normalizeKey(readFileSync(full, "utf8"));
        if (!key) continue;
        if (new Wallet(key).address.toLowerCase() === String(expectedMaker).toLowerCase()) {
          return { key, source: name };
        }
      } catch {
        /* skip unreadable or non-key file */
      }
    }
    throw new Error(`no key file in ${keyDir} derives ${expectedMaker}`);
  }
  return null;
}

function loadState(stateFile) {
  if (!stateFile || !existsSync(stateFile)) return null;
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

function saveState(stateFile, state) {
  if (!stateFile) return;
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

function hasFlag(argv, flag) {
  return argv.includes(flag);
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const argv = process.argv.slice(2);
  const execute = hasFlag(argv, "--execute");
  const cancelAll = hasFlag(argv, "--cancel-all");
  const approve = hasFlag(argv, "--approve");
  const autoApprove = hasFlag(argv, "--auto-approve");
  const replace = hasFlag(argv, "--replace");
  const keyDir = argValue(argv, "--key-dir") || process.env.MM_KEY_DIR || "";
  const keyFile = argValue(argv, "--key-file") || "";
  const killFile = process.env.MM_KILL_FILE || path.join(os.homedir(), ".ob-mm-kill");
  const stateFile = argValue(argv, "--state-file") || process.env.MM_STATE_FILE || path.join(os.homedir(), ".ob-mm-state.json");
  const config = {
    ...DEFAULT_CONFIG,
    maker: argValue(argv, "--maker") || process.env.MM_MAKER || DEFAULT_CONFIG.maker,
  };
  const levelUsdRaw =
    argValue(argv, "--level-usd") ?? process.env.MM_LEVEL_USD;
  let levelUsd = DEFAULT_CONFIG.maxUsdcBidCommit / DEFAULT_CONFIG.levelsPerSide;
  if (levelUsdRaw !== undefined && levelUsdRaw !== "") {
    levelUsd = Number(levelUsdRaw);
    if (!Number.isFinite(levelUsd) || levelUsd <= 0 || levelUsd > 1000) {
      throw new Error(`--level-usd / MM_LEVEL_USD must be a positive number up to 1000 (got ${JSON.stringify(levelUsdRaw)})`);
    }
    const sideCap = resolveUsdcSideCap(levelUsd, config.levelsPerSide);
    config.maxUsdcAskCommit = sideCap;
    config.maxUsdcBidCommit = sideCap;
  }
  const approveAmounts = resolveApproveAmounts({
    config,
    approveXom: argValue(argv, "--approve-xom") ?? process.env.MM_APPROVE_XOM,
    approveUsdc: argValue(argv, "--approve-usdc") ?? process.env.MM_APPROVE_USDC,
  });
  const killSwitch = existsSync(killFile);

  log(`mode=${execute ? "EXECUTE" : "DRY-RUN"}${cancelAll ? " cancel-all" : ""}${replace ? " replace" : ""}${autoApprove ? " auto-approve" : ""} maker=${config.maker} api=${API_URL} levelUsd=$${levelUsd} sideCap=$${config.maxUsdcBidCommit}`);
  log(`USDC cap: $${levelUsd} per level × ${config.levelsPerSide} levels = $${config.maxUsdcBidCommit} per side (use --level-usd to change both sides)`);
  if (killSwitch) log(`KILL SWITCH PRESENT: ${killFile}`);

  // 1. Signer/key (optional in dry-run).
  let wallet = null;
  let maker = config.maker;
  const loaded = loadKeyFromEnvOrFile({ keyFile, keyDir, expectedMaker: config.maker });
  if (loaded) {
    wallet = new Wallet(loaded.key);
    assertAllowedSigner(wallet.address, config.maker);
    maker = wallet.address;
    log(`signer loaded and verified for ${maker} from ${loaded.source} (key not printed)`);
  } else if (execute) {
    throw new Error("--execute requires --key-dir, --key-file, RICK_KEY_FILE / MM_KEY_FILE, or MM_PRIVATE_KEY");
  } else {
    log("no key loaded (read-only dry run; pass --key-dir to verify signature recovery)");
  }

  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  // Connect the signer to the provider for every execute-mode contract write
  // (approve, invalidateNonce). Read-only dry runs have wallet=null here.
  wallet = attachProvider(wallet, provider);
  const settlement = new Contract(DEX_SETTLEMENT, [
    "function hashOrder((address trader,bool isBuy,address tokenIn,address tokenOut,uint256 amountIn,uint256 amountOut,uint256 price,uint256 deadline,bytes32 salt,address matchingValidator,uint256 nonce,address referrer,address referrer2) order) view returns (bytes32)",
    "function paused() view returns (bool)",
    "function emergencyStop() view returns (bool)",
    "function invalidateNonce(uint256 nonce)",
  ], provider);

  const latest = await provider.getBlock("latest");
  log(`chain ${CHAIN_ID} block ${latest.number} at ${new Date(latest.timestamp * 1000).toISOString()}`);
  const paused = await settlement.paused().catch(() => null);
  if (paused === true) throw new Error("DEXSettlement is paused — refusing to quote");
  log(`DEXSettlement ${DEX_SETTLEMENT} paused=${paused}`);

  if (approve) {
    if (!wallet) throw new Error("--approve requires a loaded key (RICK_KEY_FILE / MM_KEY_FILE / MM_PRIVATE_KEY)");
    log(`durable approval targets: XOM=${approveAmounts.xom} USDC=${approveAmounts.usdc} (override with --approve-xom / --approve-usdc)`);
    await sendAllowanceApprovals({ wallet, provider, maker, approveAmounts, execute });
    return;
  }

  // 2. Existing open orders.
  const openOrders = await fetchOpenOrders(maker);
  log(`open orders for ${maker}: ${openOrders.length}`);

  // 3. Cancel-all path (still dry-run unless --execute).
  if (cancelAll) {
    for (const o of openOrders) {
      log(`cancel ${o.id} ${o.side} ${o.remaining ?? o.quantity} @ ${o.price}`);
      if (!execute) continue;
      const result = await cancelOrderApi(wallet, o.id);
      log(`  cancel ${o.id}: HTTP ${result.status} ${result.body?.success ? "ok" : JSON.stringify(result.body?.error ?? result.body)}`);
      const nonce = o.settlementNonce ?? o.nonce;
      if (result.body?.success && nonce !== undefined && nonce !== null) {
        try {
          const tx = await settlement.connect(wallet).invalidateNonce(BigInt(nonce), { gasPrice: 2n });
          log(`  invalidateNonce(${nonce}) tx ${tx.hash}`);
          await tx.wait();
        } catch (e) {
          log(`  invalidateNonce warn: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    if (!execute) log("dry-run cancel-all: nothing sent");
    return;
  }

  // 4. Reference price: canonical CLOB trade TWAP (LFJ fallback accepted
  // while the CLOB has no settled fills). Pool 6 is retired and not read.
  const reference = await fetchCanonicalReference();
  log(`reference canonical CLOB TWAP: $${reference.priceUsd ?? "n/a"} source="${reference.source ?? "n/a"}" (${reference.stale ? `STALE ${reference.staleReason}` : "fresh"})`);

  // 5. Domain proof (must match the settlement contract).
  const samplePlan = buildQuotePlan({ referenceUsd: reference?.priceUsd ?? 0.00005, config });
  const sampleStruct = buildOrderStruct(samplePlan[0], {
    maker,
    nonce: "1",
    deadline: Math.floor(Date.now() / 1000) + config.orderTtlSeconds,
    salt: `0x${"11".repeat(32)}`,
  });
  const onchainHash = await settlement.hashOrder(sampleStruct);
  const localHash = TypedDataEncoder.hash(EIP712_DOMAIN, ORDER_TYPES, sampleStruct);
  if (onchainHash.toLowerCase() !== localHash.toLowerCase()) {
    throw new Error(`EIP-712 digest mismatch — contract ${onchainHash}, local ${localHash}; refusing to sign anything`);
  }
  log(`EIP-712 domain/Order struct verified against DEXSettlement (${localHash})`);

  // 6. Plan + no-cross check.
  const book = await fetchOrderBook();
  const bestBidUsd = book.bids.length ? Number(book.bids[0].price) : null;
  const bestAskUsd = book.asks.length ? Number(book.asks[0].price) : null;
  const plan = buildQuotePlan({
    referenceUsd: reference?.priceUsd ?? 0.00005,
    config,
    bestBidUsd,
    bestAskUsd,
  });
  log(`order book best bid=${bestBidUsd ?? "none"} best ask=${bestAskUsd ?? "none"}`);
  log(`planned quotes (${plan.length}):`);
  for (const o of plan) {
    log(`  ${o.side} ${o.baseQty} XOM @ ${o.price} ($${(o.notionalUsd).toFixed(4)}${o.side === "SELL" ? " ask" : " bid"})${o.blockedReason ? ` BLOCKED:${o.blockedReason}` : ""}`);
  }
  const executablePlan = plan.filter((o) => o.blockedReason === null);
  if (executablePlan.length !== plan.length) {
    log(`no-cross filter removed ${plan.length - executablePlan.length} crossing order(s)`);
  }

  // 7. Balances, allowances and state/loss cap.
  let { balances, allowances } = await readBalancesAndAllowances(provider, maker);
  log(`balances: XOM=${balances.xom.toFixed(6)} USDC=${balances.usdc.toFixed(6)} nativeXOM=${balances.nativeXom.toFixed(6)}`);
  log(`allowance to DEXSettlement: XOM=${allowances.xom.toFixed(6)} USDC=${allowances.usdc.toFixed(6)}`);

  const state = loadState(stateFile);
  const baseline = state?.baseline ?? {
    xom: config.pilotXom,
    usdc: config.pilotUsdc,
    priceUsd: reference?.priceUsd ?? 0,
  };
  let pilotXom = state?.pilotXom ?? baseline.xom;
  let pilotUsdc = state?.pilotUsdc ?? baseline.usdc;
  // Detect fills of orders we placed in previous cycles (execute mode only).
  if (execute && state?.placedOrders && Array.isArray(state.placedOrders)) {
    const openIds = new Set(openOrders.map((o) => String(o.id)));
    for (const tracked of state.placedOrders) {
      if (!openIds.has(String(tracked.orderId)) && !tracked.cancelled) {
        const filled = applyFill({ pilotXom, pilotUsdc, order: tracked });
        pilotXom = filled.pilotXom;
        pilotUsdc = filled.pilotUsdc;
        log(`tracked order ${tracked.orderId} no longer open — assumed filled: pilot XOM=${pilotXom.toFixed(2)} USDC=${pilotUsdc.toFixed(2)}`);
      }
    }
  }
  const pilotPnlUsd = computePilotPnlUsd({
    pilotXom,
    pilotUsdc,
    referenceUsd: reference?.priceUsd ?? 0,
    baselineXom: baseline.xom,
    baselineUsdc: baseline.usdc,
    baselinePriceUsd: baseline.priceUsd || reference?.priceUsd || 0,
  });
  log(`pilot inventory: ${pilotXom.toFixed(2)} XOM + ${pilotUsdc.toFixed(2)} USDC; mark-to-market PnL vs baseline: $${pilotPnlUsd.toFixed(2)} (loss cap $${config.maxLossUsd})`);

  let blockers = evaluateBlockers({
    reference,
    config,
    balances,
    allowances,
    openOrders,
    openOrdersReplaced: replace,
    planOrders: executablePlan,
    killSwitch,
    pilotPnlUsd: pilotPnlUsd,
  });

  // In dry-run, missing USDC/allowance is expected; still report as blockers.
  if (blockers.length > 0) {
    for (const b of blockers) log(`BLOCKER ${b.code}: ${b.detail}`);
  } else {
    log("no blockers");
  }

  if (!execute) {
    if (autoApprove && isAllowanceOnlyBlockers(blockers)) {
      log(`DRY-RUN auto-approve: would approve XOM=${approveAmounts.xom} USDC=${approveAmounts.usdc} and clear these allowance blockers on --execute`);
    }
    // Optional signature/recovery proof (no broadcast).
    if (wallet) {
      const nonce = await fetchNonce(maker).catch(() => "1");
      const orderStruct = buildOrderStruct(executablePlan[0] ?? samplePlan[0], {
        maker,
        nonce,
        deadline: Math.floor(Date.now() / 1000) + config.orderTtlSeconds,
        salt: `0x${randomBytes(32).toString("hex")}`,
      });
      const signature = await wallet.signTypedData(EIP712_DOMAIN, ORDER_TYPES, orderStruct);
      const recovered = verifyTypedData(EIP712_DOMAIN, ORDER_TYPES, orderStruct, signature);
      log(`signature self-check: recovered ${recovered} ${recovered.toLowerCase() === maker.toLowerCase() ? "OK" : "MISMATCH"}`);
    }
    log("DRY-RUN complete — nothing was signed, approved, sent, or cancelled");
    return;
  }

  // EXECUTE path.
  if (killSwitch) {
    log("kill switch present — cancelling open orders and stopping");
    for (const o of openOrders) {
      const r = await cancelOrderApi(wallet, o.id);
      log(`cancel ${o.id}: HTTP ${r.status} ${r.body?.success ? "ok" : JSON.stringify(r.body?.error ?? r.body)}`);
    }
    return;
  }
  if (autoApprove && isAllowanceOnlyBlockers(blockers)) {
    log(`auto-approve: only allowance blockers remain (${blockers.map((b) => b.code).join(", ")}); approving durable targets XOM=${approveAmounts.xom} USDC=${approveAmounts.usdc}`);
    try {
      await sendAllowanceApprovals({ wallet, provider, maker, approveAmounts, execute: true });
      const refreshed = await readBalancesAndAllowances(provider, maker);
      balances = refreshed.balances;
      allowances = refreshed.allowances;
      log(`allowance to DEXSettlement after auto-approve: XOM=${allowances.xom.toFixed(6)} USDC=${allowances.usdc.toFixed(6)}`);
      blockers = evaluateBlockers({
        reference,
        config,
        balances,
        allowances,
        openOrders,
        openOrdersReplaced: replace,
        planOrders: executablePlan,
        killSwitch,
        pilotPnlUsd: pilotPnlUsd,
      });
      if (blockers.length > 0) {
        for (const b of blockers) log(`BLOCKER after auto-approve ${b.code}: ${b.detail}`);
      } else {
        log("no blockers after auto-approve");
      }
    } catch (e) {
      log(`auto-approve failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (openOrders.length > 0 && !replace) {
    log("existing open orders present; pass --replace to cancel and replace them (nothing sent)");
    return;
  }
  if (openOrders.length > 0 && replace) {
    for (const o of openOrders) {
      const r = await cancelOrderApi(wallet, o.id);
      log(`cancel ${o.id}: HTTP ${r.status} ${r.body?.success ? "ok" : JSON.stringify(r.body?.error ?? r.body)}`);
    }
  }
  if (blockers.length > 0) {
    log("refusing to place orders while blockers exist (nothing sent)");
    return;
  }

  const placedOrders = [];
  for (const order of executablePlan) {
    const nonce = await fetchNonce(maker);
    const orderStruct = buildOrderStruct(order, {
      maker,
      nonce,
      deadline: Math.floor(Date.now() / 1000) + config.orderTtlSeconds,
      salt: `0x${randomBytes(32).toString("hex")}`,
    });
    const signature = await wallet.signTypedData(EIP712_DOMAIN, ORDER_TYPES, orderStruct);
    const orderHash = TypedDataEncoder.hash(EIP712_DOMAIN, ORDER_TYPES, orderStruct);
    const result = await submitSigned({
      order: orderStruct,
      signature,
      orderHash,
      quantity: order.baseQty,
      price: order.price,
    });
    if (!result.ok || result.body?.success !== true) {
      log(`FAILED ${order.side} ${order.baseQty} @ ${order.price}: HTTP ${result.status} ${JSON.stringify(result.body?.error ?? result.body)}`);
      continue;
    }
    const orderId = result.body?.data?.orderId;
    log(`PLACED ${order.side} ${order.baseQty} @ ${order.price} -> orderId ${orderId} hash ${orderHash}`);
    placedOrders.push({
      orderId,
      side: order.side,
      baseQty: order.baseQty,
      price: order.price,
      nonce,
      placedAt: Date.now(),
    });
  }
  saveState(stateFile, {
    baseline,
    pilotXom,
    pilotUsdc,
    placedOrders,
    updatedAt: Date.now(),
  });
  log(`state saved to ${stateFile}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
