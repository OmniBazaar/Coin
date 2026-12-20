#!/usr/bin/env node
/**
 * bonding-price-monitor.mjs — out-of-process on-chain watchdog for the
 * OmniBondingV2 contract's price freshness and pause state.
 *
 * OmniBondingV2.bond() fails closed once `fixedXomPrice` is older than
 * PRICE_MAX_AGE (2 hours). The price keeper runs every 2 minutes and refreshes
 * the price before that boundary, but a broken keeper, a missing updater role,
 * a paused contract or an RPC outage must page before the 2-hour window closes.
 *
 * Signals checked on chain 88008:
 *   1. stored price age approaching PRICE_MAX_AGE (the keeper refreshes from
 *      1 hour old / 3600s, so warning is at 90 minutes old / 5400s and
 *      critical at 105 minutes / 6300s — still 15-30 minutes before the
 *      contract stops bonds);
 *   2. stored price outside the contract's priceFloor..priceCeiling band;
 *   3. contract paused.
 *
 * Exit: 0 healthy, 1 alert emitted/active, 2 monitor could not read chain.
 *
 * Env overrides (all optional; defaults are production):
 *   BONDING_MONITOR_RPC_URL       RPC endpoint
 *   BONDING_MONITOR_CONTRACT      OmniBondingV2 address
 *   BONDING_MONITOR_WARN_AGE_SEC  warning age (default 3600)
 *   BONDING_MONITOR_CRIT_AGE_SEC  critical age (default 5400)
 *   BONDING_MONITOR_REEMIT_SEC    repeat page interval (default 3600)
 *   BONDING_MONITOR_STATE         state file path
 *   BONDING_MONITOR_LOG_ONLY=1    print, do not call logger (tests)
 *   BONDING_MONITOR_NOW_MS        override current time (tests)
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ethers } from "ethers";

const CHAIN_ID = 88008;
const RPC_URL = process.env.BONDING_MONITOR_RPC_URL || "https://rpc.omnicoin.net";
const CONTRACT =
  process.env.BONDING_MONITOR_CONTRACT ||
  "0x74C85dC607ea3a495da139d5E2e5b74fe6D96315";
const WARN_AGE_SEC = Number(process.env.BONDING_MONITOR_WARN_AGE_SEC || "5400");
const CRIT_AGE_SEC = Number(process.env.BONDING_MONITOR_CRIT_AGE_SEC || "6300");
const REEMIT_SEC = Number(process.env.BONDING_MONITOR_REEMIT_SEC || "3600");
const STATE_FILE =
  process.env.BONDING_MONITOR_STATE ||
  "/home/omnirick/OmniBazaar/Validator/backups/.bonding_price_state";
const LOG_ONLY = process.env.BONDING_MONITOR_LOG_ONLY === "1";
const TAG = "omnibazaar-bonding-monitor";

const ABI = [
  "function fixedXomPrice() view returns (uint256)",
  "function lastPriceUpdateTime() view returns (uint256)",
  "function priceFloor() view returns (uint256)",
  "function priceCeiling() view returns (uint256)",
  "function PRICE_MAX_AGE() view returns (uint256)",
  "function paused() view returns (bool)",
];

function emit(key, priority, message) {
  const line = `sentryAlert: ${key} - ${message}`;
  if (LOG_ONLY) {
    console.log(`[${priority}] ${key} - ${message}`);
    return;
  }
  const result = spawnSync("logger", ["-t", TAG, "-p", `user.${priority}`, line], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    console.error(`logger failed: ${result.stderr || result.error}`);
  }
  console.log(`${new Date().toISOString()} ${key} - ${message}`);
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { alerts: {} };
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error(`could not write state file: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Pure evaluation of a collected snapshot into active alert objects.
 * @param {object} snapshot - Chain snapshot.
 * @returns {Array<{key: string, priority: string, message: string}>} Active alerts.
 */
export function evaluateSnapshot(snapshot) {
  const alerts = [];
  const {
    blockTimestamp,
    paused,
    fixedXomPrice,
    lastPriceUpdateTime,
    priceFloor,
    priceCeiling,
    priceMaxAge,
    warnAgeSec = WARN_AGE_SEC,
    critAgeSec = CRIT_AGE_SEC,
  } = snapshot;
  const age = Math.max(0, Number(blockTimestamp) - Number(lastPriceUpdateTime));
  const remaining = Number(priceMaxAge) - age;

  if (paused) {
    alerts.push({
      key: "bonding.contract.paused",
      priority: "warning",
      message: `OmniBondingV2 ${CONTRACT} is paused; new bonds revert`,
    });
  }
  if (age >= Number(critAgeSec)) {
    alerts.push({
      key: "bonding.price.stale",
      priority: "warning",
      message:
        `stored price is ${age}s old (contract fails closed at ${priceMaxAge}s; ` +
        `${remaining}s remaining) — keeper not refreshing`,
    });
  } else if (age >= Number(warnAgeSec)) {
    alerts.push({
      key: "bonding.price.stale_warning",
      priority: "warning",
      message:
        `stored price is ${age}s old (${remaining}s before the ${priceMaxAge}s ` +
        `fail-closed boundary) — check the price keeper`,
    });
  }
  if (
    fixedXomPrice < priceFloor ||
    fixedXomPrice > priceCeiling ||
    fixedXomPrice <= 0n
  ) {
    alerts.push({
      key: "bonding.price.out_of_bounds",
      priority: "warning",
      message:
        `stored price ${fixedXomPrice} is outside the contract band ` +
        `${priceFloor}..${priceCeiling}`,
    });
  }
  return alerts;
}

async function collectSnapshot() {
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  try {
    const network = await provider.getNetwork();
    if (Number(network.chainId) !== CHAIN_ID) {
      throw new Error(`wrong chain ${network.chainId}`);
    }
    const block = await provider.getBlock("latest");
    const contract = new ethers.Contract(CONTRACT, ABI, provider);
    const [
      fixedXomPrice,
      lastPriceUpdateTime,
      priceFloor,
      priceCeiling,
      priceMaxAge,
      paused,
    ] = await Promise.all([
      contract.fixedXomPrice(),
      contract.lastPriceUpdateTime(),
      contract.priceFloor(),
      contract.priceCeiling(),
      contract.PRICE_MAX_AGE(),
      contract.paused(),
    ]);
    return {
      headBlock: block.number,
      blockTimestamp: Number(block.timestamp),
      paused,
      fixedXomPrice: BigInt(fixedXomPrice),
      lastPriceUpdateTime: Number(lastPriceUpdateTime),
      priceFloor: BigInt(priceFloor),
      priceCeiling: BigInt(priceCeiling),
      priceMaxAge: Number(priceMaxAge),
    };
  } finally {
    provider.destroy();
  }
}

async function main() {
  const state = loadState();
  const nowSec = Math.floor(
    (process.env.BONDING_MONITOR_NOW_MS ? Number(process.env.BONDING_MONITOR_NOW_MS) : Date.now()) /
      1000,
  );
  let snapshot;
  try {
    snapshot = await collectSnapshot();
  } catch (err) {
    emit(
      "bonding.monitor.failed",
      "warning",
      `could not read chain: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(2);
  }
  const alerts = evaluateSnapshot(snapshot);
  const next = { alerts: {} };
  for (const a of alerts) {
    const last = state.alerts?.[a.key] ?? 0;
    if (nowSec - last >= REEMIT_SEC) {
      emit(a.key, a.priority, a.message);
      next.alerts[a.key] = nowSec;
    } else {
      next.alerts[a.key] = last;
    }
  }
  for (const k of Object.keys(state.alerts ?? {})) {
    if (!alerts.some((a) => a.key === k)) {
      emit(k, "info", "resolved");
    }
  }
  saveState(next);
  const age = snapshot.blockTimestamp - snapshot.lastPriceUpdateTime;
  console.log(
    JSON.stringify({
      headBlock: snapshot.headBlock,
      blockTimestamp: snapshot.blockTimestamp,
      ageSeconds: age,
      remainingSeconds: snapshot.priceMaxAge - age,
      paused: snapshot.paused,
      fixedXomPrice: snapshot.fixedXomPrice.toString(),
      alerts: alerts.map((a) => a.key),
    }),
  );
  process.exit(alerts.length > 0 ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  main().catch((err) => {
    emit(
      "bonding.monitor.failed",
      "warning",
      err instanceof Error ? err.message : String(err),
    );
    process.exit(2);
  });
}
