#!/usr/bin/env node
/**
 * rewards-liveness-monitor.mjs — out-of-process on-chain check that validator
 * activity, epoch processing and overflow routing are alive.
 *
 * Why this exists: on 2026-12-18 a validator gas-wallet rotation dropped
 * RECORDER_ROLE, every `recordEpochActivity` reverted, activeValidators became
 * 0, and the reward contract silently processed epochs with zero active
 * validators — no validator pay and no OverflowRouted for 22.5 hours. Nothing
 * watched the chain for that state. This monitor runs from cron, independent of
 * the gateways, and emits the same `sentryAlert:` journald line the other
 * monitors use (journald -> Vector -> Sentry).
 *
 * Signals checked on chain 88008:
 *   1. activeValidators == 0 (or no active epoch) for more than N minutes;
 *   2. epoch processing stalled (currentEpoch - lastProcessedEpoch);
 *   3. OverflowRouted stopped while overflow routing is enabled and expected
 *      overflow > 0 (governance can intentionally disable routing with
 *      setOverflowEnabled(false); that is not a stall);
 *   4. reward contract paused.
 *
 * Exit: 0 healthy, 1 alert emitted/active, 2 monitor could not read chain.
 *
 * Env overrides (all optional; defaults are production):
 *   REWARDS_MONITOR_RPC_URL          RPC endpoint
 *   REWARDS_MONITOR_LOOKBACK_BLOCKS  log scan window (default 900 ~ 45-60 min)
 *   REWARDS_MONITOR_ACTIVE_ZERO_SEC  active-zero threshold (default 300)
 *   REWARDS_MONITOR_EPOCH_LAG_MAX    pending epoch threshold (default 60)
 *   REWARDS_MONITOR_OVERFLOW_LAG_EPOCHS  default 180
 *   REWARDS_MONITOR_REEMIT_SEC       repeat page interval (default 3600)
 *   REWARDS_MONITOR_STATE            state file path
 *   REWARDS_MONITOR_LOG_ONLY=1       print, do not call logger (tests)
 *   REWARDS_MONITOR_NOW_MS           override current time (tests)
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ethers } from "ethers";

const CHAIN_ID = 88008;
const RPC_URL = process.env.REWARDS_MONITOR_RPC_URL || "https://rpc.omnicoin.net";
const REWARDS = "0x6974F8c7712a4f294A1f66Efc16EC678AAB7b7F2";
const POOL = "0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8";
const LOOKBACK = Number(process.env.REWARDS_MONITOR_LOOKBACK_BLOCKS || "900");
const ACTIVE_ZERO_SEC = Number(process.env.REWARDS_MONITOR_ACTIVE_ZERO_SEC || "300");
const EPOCH_LAG_MAX = Number(process.env.REWARDS_MONITOR_EPOCH_LAG_MAX || "60");
const OVERFLOW_LAG_EPOCHS = Number(process.env.REWARDS_MONITOR_OVERFLOW_LAG_EPOCHS || "180");
const REEMIT_SEC = Number(process.env.REWARDS_MONITOR_REEMIT_SEC || "3600");
const STATE_FILE = process.env.REWARDS_MONITOR_STATE || "/home/omnirick/OmniBazaar/Validator/backups/.rewards_liveness_state";
const LOG_ONLY = process.env.REWARDS_MONITOR_LOG_ONLY === "1";
const TAG = "omnibazaar-rewards-monitor";

const REWARDS_ABI = [
  "function paused() view returns (bool)",
  "function overflowEnabled() view returns (bool)",
  "function activityLedger() view returns (address)",
  "function gatewayRewardCap() view returns (uint256)",
  "function lastProcessedEpoch() view returns (uint256)",
  "function getCurrentEpoch() view returns (uint256)",
  "function calculateBlockReward() view returns (uint256)",
  "function epochActiveValidators(uint256) view returns (uint256)",
  "event EpochProcessed(uint256 indexed epoch, uint256 indexed totalReward, uint256 indexed activeValidators)",
  "event OverflowRouted(uint256 indexed epoch, uint256 indexed overflowAmount, uint256 indexed cumulativeOverflow)",
];

function emit(key, priority, message) {
  const line = `sentryAlert: ${key} - ${message}`;
  if (LOG_ONLY) {
    console.log(`[${priority}] ${key} - ${message}`);
    return;
  }
  const result = spawnSync("logger", ["-t", TAG, "-p", `user.${priority}`, line], { encoding: "utf8" });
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

function findLastByBlock(logs) {
  let last = null;
  for (const l of logs) {
    if (!last || l.blockNumber > last.blockNumber) last = l;
  }
  return last;
}

/** Pure evaluation of a collected snapshot -> list of active alert objects. */
export function evaluateSnapshot(snapshot) {
  const alerts = [];
  const {
    nowSec,
    paused,
    overflowEnabled,
    currentEpoch,
    lastProcessedEpoch,
    activeAtLast,
    lastActiveEpoch,
    lastActiveTs,
    expectedOverflow,
    lastOverflowEpoch,
    lastOverflowTs,
    lookbackBlocks,
  } = snapshot;

  if (paused) {
    alerts.push({
      key: "rewards.contract.paused",
      message: `OmniValidatorRewards paused=true (lastProcessedEpoch=${lastProcessedEpoch})`,
    });
  }
  if (currentEpoch - lastProcessedEpoch > EPOCH_LAG_MAX) {
    alerts.push({
      key: "rewards.epoch.processing_stalled",
      message: `currentEpoch=${currentEpoch} lastProcessedEpoch=${lastProcessedEpoch} pending=${currentEpoch - lastProcessedEpoch} > ${EPOCH_LAG_MAX}`,
    });
  }
  // Only page once the last active epoch is older than the threshold. A
  // single transient activeAtLast == 0 epoch (e.g. a short RootPublished /
  // attestation gap) must NOT page immediately — the message states the
  // threshold, so honor it; otherwise every 10-90 s attestation gap becomes a
  // bogus alert even though activity resumes within the same minute.
  const activeAgeSec =
    lastActiveTs == null ? null : Math.max(0, nowSec - lastActiveTs);
  if (activeAgeSec == null || activeAgeSec > ACTIVE_ZERO_SEC) {
    const age = activeAgeSec == null ? "none in lookback" : `${activeAgeSec}s`;
    alerts.push({
      key: "rewards.activity.active_zero",
      message: `activeAtLast=${activeAtLast} lastActiveEpoch=${lastActiveEpoch ?? "none"} lastActiveAge=${age} lastProcessedEpoch=${lastProcessedEpoch} (threshold ${ACTIVE_ZERO_SEC}s, lookback ${lookbackBlocks} blocks)`,
    });
  }
  // Overflow routing can be switched off on purpose by governance
  // (OmniValidatorRewards.setOverflowEnabled(false)). When it is off the
  // contract's _routeOverflow returns early and no OverflowRouted events are
  // expected, even though blockReward - caps is still > 0. Only page when
  // routing is enabled (undefined = legacy caller/tests => enabled).
  if (overflowEnabled !== false && expectedOverflow > 0) {
    if (lastOverflowEpoch == null) {
      alerts.push({
        key: "rewards.overflow.stalled",
        message: `expectedOverflow=${Number(expectedOverflow).toFixed(5)} XOM/epoch but no OverflowRouted in lookback ${lookbackBlocks} blocks (lastProcessedEpoch=${lastProcessedEpoch})`,
      });
    } else if (lastProcessedEpoch - lastOverflowEpoch > OVERFLOW_LAG_EPOCHS) {
      alerts.push({
        key: "rewards.overflow.stalled",
        message: `expectedOverflow=${Number(expectedOverflow).toFixed(5)} XOM/epoch; lastOverflowEpoch=${lastOverflowEpoch} lags lastProcessedEpoch=${lastProcessedEpoch} by ${lastProcessedEpoch - lastOverflowEpoch} epochs > ${OVERFLOW_LAG_EPOCHS}`,
      });
    } else if (lastOverflowTs != null && nowSec - lastOverflowTs > ACTIVE_ZERO_SEC) {
      alerts.push({
        key: "rewards.overflow.stalled",
        message: `expectedOverflow=${Number(expectedOverflow).toFixed(5)} XOM/epoch; last OverflowRouted ${Math.max(0, nowSec - lastOverflowTs)}s ago`,
      });
    }
  }
  return alerts;
}

async function collectSnapshot() {
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(CHAIN_ID)) throw new Error(`wrong chain ${net.chainId}`);
  const headBlock = await provider.getBlockNumber();
  const head = await provider.getBlock(headBlock);
  const rewards = new ethers.Contract(REWARDS, REWARDS_ABI, provider);

  const [paused, overflowEnabled, activityLedger, gatewayRewardCap, lastProcessedEpoch, currentEpoch, blockReward] = await Promise.all([
    rewards.paused(),
    rewards.overflowEnabled(),
    rewards.activityLedger(),
    rewards.gatewayRewardCap(),
    rewards.lastProcessedEpoch(),
    rewards.getCurrentEpoch(),
    rewards.calculateBlockReward(),
  ]);
  const activeAtLast = await rewards.epochActiveValidators(lastProcessedEpoch);
  const fromBlock = Math.max(0, headBlock - LOOKBACK);
  const [epochLogs, overflowLogs] = await Promise.all([
    rewards.queryFilter(rewards.filters.EpochProcessed(), fromBlock, headBlock),
    rewards.queryFilter(rewards.filters.OverflowRouted(), fromBlock, headBlock),
  ]);
  const activeLogs = epochLogs.filter((l) => l.args[2] > 0n);
  const lastActive = findLastByBlock(activeLogs);
  const lastOverflow = findLastByBlock(overflowLogs);
  const blockTimeCache = new Map();
  async function blockTs(blockNumber) {
    if (!blockTimeCache.has(blockNumber)) {
      const b = await provider.getBlock(blockNumber);
      blockTimeCache.set(blockNumber, b ? b.timestamp : null);
    }
    return blockTimeCache.get(blockNumber);
  }
  const lastActiveTs = lastActive ? await blockTs(lastActive.blockNumber) : null;
  const lastOverflowTs = lastOverflow ? await blockTs(lastOverflow.blockNumber) : null;
  // Expected overflow assumes the five active gateways; it is > 0 whenever
  // block reward exceeds 5 * gatewayRewardCap -- but only while routing is
  // enabled. A governance disable sets this to zero so the stalled check
  // cannot page for a deliberately stopped stream.
  const expectedOverflow = overflowEnabled
    ? blockReward - gatewayRewardCap * 5n
    : 0n;
  const nowMs = process.env.REWARDS_MONITOR_NOW_MS ? Number(process.env.REWARDS_MONITOR_NOW_MS) : Date.now();
  return {
    headBlock,
    headTs: head ? head.timestamp : null,
    nowSec: Math.floor(nowMs / 1000),
    paused,
    overflowEnabled,
    activityLedger,
    gatewayRewardCap,
    currentEpoch: Number(currentEpoch),
    lastProcessedEpoch: Number(lastProcessedEpoch),
    activeAtLast: Number(activeAtLast),
    epochLogs: epochLogs.length,
    overflowLogs: overflowLogs.length,
    lastActiveEpoch: lastActive ? Number(lastActive.args[0]) : null,
    lastActiveTs,
    lastOverflowEpoch: lastOverflow ? Number(lastOverflow.args[0]) : null,
    lastOverflowAmount: lastOverflow ? ethers.formatUnits(lastOverflow.args[1], 18) : null,
    lastOverflowTs,
    expectedOverflow,
    lookbackBlocks: LOOKBACK,
  };
}

async function main() {
  const state = loadState();
  const nowSec = Math.floor((process.env.REWARDS_MONITOR_NOW_MS ? Number(process.env.REWARDS_MONITOR_NOW_MS) : Date.now()) / 1000);
  let snapshot;
  try {
    snapshot = await collectSnapshot();
  } catch (err) {
    emit("rewards.monitor.failed", "warning", `could not read chain: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  const alerts = evaluateSnapshot(snapshot);
  const next = { alerts: {} };
  for (const a of alerts) {
    const last = state.alerts?.[a.key] ?? 0;
    if (nowSec - last >= REEMIT_SEC) {
      emit(a.key, "warning", a.message);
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
  console.log(JSON.stringify({
    headBlock: snapshot.headBlock,
    currentEpoch: snapshot.currentEpoch,
    lastProcessedEpoch: snapshot.lastProcessedEpoch,
    activeAtLast: snapshot.activeAtLast,
    lastActiveEpoch: snapshot.lastActiveEpoch,
    lastOverflowEpoch: snapshot.lastOverflowEpoch,
    overflowEnabled: snapshot.overflowEnabled,
    expectedOverflow: ethers.formatUnits(snapshot.expectedOverflow > 0n ? snapshot.expectedOverflow : 0n, 18),
    alerts: alerts.map((a) => a.key),
  }));
  process.exit(alerts.length > 0 ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  main().catch((err) => {
    emit("rewards.monitor.failed", "warning", err instanceof Error ? err.message : String(err));
    process.exit(2);
  });
}
