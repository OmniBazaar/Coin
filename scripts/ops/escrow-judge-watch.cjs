#!/usr/bin/env node
/**
 * escrow-judge-watch — alert on VerdictJudgeUpdated events from EscrowV2.
 *
 * THE FAILURE THIS EXISTS FOR (FIX_SECURITY Part 20 item 4 / R-09)
 * `setVerdictJudge(judge, true)` adds a verdict judge IMMEDIATELY on
 * EscrowV2, while removal is delayed 48 hours. A compromised/abusive admin can
 * stuff the roster with colluding judges; the per-dispute random draw makes
 * that probabilistic rather than deterministic, so the residual risk is roster
 * growth. The contract patch (symmetric delay + roster cap) ships with the
 * next escrow deployment; until then every addition must page.
 *
 * WHAT IT CHECKS
 *   escrow.judge.added     VerdictJudgeUpdated(judge, true) observed
 *   escrow.judge.removed   VerdictJudgeUpdated(judge, false) observed
 *
 * USAGE
 *   node escrow-judge-watch.cjs [--lookback 5000] [--state /var/tmp/escrow-judge-watch-state.json]
 *     [--fixture <json-file>] [--json]
 *
 * `--fixture` reads a JSON array of events (or {logs:[...]}) and runs the same
 * alert path against it, so the monitor is testable without touching a chain.
 * Exit codes: 0 = quiet, 1 = at least one alert fired, 2 = the check failed.
 *
 * @file escrow-judge-watch.cjs
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const DEPLOYMENTS_DIR = path.resolve(__dirname, "..", "..", "deployments");
const DEFAULT_LOOKBACK = 500;
const DEFAULT_STATE = "/var/tmp/escrow-judge-watch-state.json";
// Some public RPCs cap eth_getLogs at 100 blocks per request.
const MAX_CHUNK_BLOCKS = 100;
// A chain that has been unreadable for days (the Avalanche RPC was 429ing for
// 284 consecutive runs) would otherwise resume from a weeks-old block and need
// thousands of 100-block calls. Cap a single catch-up at this many blocks and
// log the skipped range; recent events are still scanned. publicnode allows
// 5,000-block getLogs on Avalanche, so the catch-up is ~10 requests.
const MAX_CATCHUP_BLOCKS = Number(process.env.ESCROW_WATCH_MAX_CATCHUP || 50000);

/** Chains with a deployed EscrowV2, and the deployment file that records it. */
const CHAIN_TARGETS = [
  { key: "omnicoin", chainId: 88008, file: "mainnet.json", rpc: "https://rpc.omnicoin.net" },
  { key: "ethereum", chainId: 1, file: "ethereum-mainnet.json", rpc: "https://ethereum-rpc.publicnode.com" },
  { key: "arbitrum", chainId: 42161, file: "arbitrum.json", rpc: "https://arb1.arbitrum.io/rpc" },
  // api.avax.network returns Cloudflare 1015/429 from this host on every tick
  // (the scan never succeeded; Avalanche stayed unwatched). publicnode is the
  // endpoint the founder judge-roster script uses and answers reliably.
  { key: "avalanche", chainId: 43114, file: "avalanche.json", rpc: "https://avalanche-c-chain-rpc.publicnode.com", chunkBlocks: 5000 },
  { key: "bsc", chainId: 56, file: "bsc.json", rpc: "https://bsc-rpc.publicnode.com" },
  { key: "polygon", chainId: 137, file: "polygon.json", rpc: "https://polygon-bor-rpc.publicnode.com" },
  { key: "base", chainId: 8453, file: "base.json", rpc: "https://base-rpc.publicnode.com" },
];

const ABI = [
  "event VerdictJudgeUpdated(address indexed judge, bool allowed)",
];
const IFACE = new ethers.Interface(ABI);
const TOPIC = IFACE.getEvent("VerdictJudgeUpdated").topicHash;

/**
 * Read `--flag value` from argv.
 * @param flag - Flag name including dashes.
 * @param fallback - Value when absent.
 * @returns The value.
 */
function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? fallback : process.argv[i + 1];
}

/**
 * Load the EscrowV2 address for one deployment file.
 * @param file - Deployment JSON filename.
 * @returns The address, or null when the file/contract is absent.
 */
function loadEscrowAddress(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DEPLOYMENTS_DIR, file), "utf8"));
    const contracts = raw.contracts ?? raw;
    const addr = contracts.EscrowV2;
    return typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr) ? addr : null;
  } catch {
    return null;
  }
}

/**
 * Turn raw log entries (or fixture entries) into alert descriptors.
 *
 * Accepts either an already-decoded `event: {judge, allowed}` or a raw
 * `topics`/`data` pair decoded with the VerdictJudgeUpdated ABI.
 * @param entries - Array of log-like entries.
 * @returns Normalized events with `judge`, `allowed`, `chainId`, `contract`, `blockNumber`, `txHash`, `logIndex`.
 */
function normalizeEvents(entries) {
  const out = [];
  for (const entry of entries) {
    let judge;
    let allowed;
    if (entry.event !== undefined && entry.event !== null) {
      judge = String(entry.event.judge ?? "");
      allowed = Boolean(entry.event.allowed);
    } else {
      try {
        const parsed = IFACE.parseLog({
          topics: Array.isArray(entry.topics) ? entry.topics : [],
          data: entry.data ?? "0x",
        });
        judge = String(parsed.args.judge);
        allowed = Boolean(parsed.args.allowed);
      } catch {
        continue;
      }
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(judge)) continue;
    out.push({
      chainId: Number(entry.chainId ?? 0),
      contract: String(entry.contract ?? entry.address ?? "").toLowerCase(),
      blockNumber: Number(entry.blockNumber ?? entry.block ?? 0),
      txHash: String(entry.transactionHash ?? entry.txHash ?? ""),
      logIndex: Number(entry.logIndex ?? 0),
      judge: ethers.getAddress(judge),
      allowed,
    });
  }
  return out;
}

/**
 * Build alert lines for a list of normalized events.
 * @param events - Output of normalizeEvents.
 * @returns Array of {key, detail, line}.
 */
function buildAlerts(events) {
  return events.map((e) => {
    const key = e.allowed ? "escrow.judge.added" : "escrow.judge.removed";
    const detail = {
      chainId: e.chainId,
      contract: e.contract,
      judge: e.judge,
      allowed: e.allowed,
      blockNumber: e.blockNumber,
      txHash: e.txHash,
      logIndex: e.logIndex,
    };
    return { key, detail, line: `sentryAlert: ${key} - ${JSON.stringify(detail)}` };
  });
}

/**
 * Load persisted scan state.
 * @param file - State path.
 * @returns Parsed object, or {}.
 */
function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Persist scan state (best effort).
 * @param file - State path.
 * @param state - State object.
 */
function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    /* state is an optimisation */
  }
}

/**
 * Scan one chain for VerdictJudgeUpdated logs.
 * @param target - Chain target.
 * @param address - EscrowV2 address.
 * @param fromBlock - First block.
 * @param toBlock - Last block.
 * @returns Normalized events.
 */
async function scanChain(target, address, fromBlock, toBlock) {
  const rpc = process.env[`ESCROW_WATCH_RPC_${target.chainId}`] || target.rpc;
  const provider = new ethers.JsonRpcProvider(rpc, target.chainId, { staticNetwork: true });
  const events = [];
  const chunkBlocks = target.chunkBlocks ?? MAX_CHUNK_BLOCKS;
  try {
    for (let start = fromBlock; start <= toBlock; start += chunkBlocks) {
      const end = Math.min(toBlock, start + chunkBlocks - 1);
      const logs = await Promise.race([
        provider.getLogs({
          address,
          topics: [TOPIC],
          fromBlock: start,
          toBlock: end,
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("getLogs timeout")), 15000),
        ),
      ]);
      for (const log of logs) {
        const parsed = IFACE.parseLog({ topics: log.topics, data: log.data });
        events.push({
          chainId: target.chainId,
          contract: address.toLowerCase(),
          blockNumber: log.blockNumber,
          txHash: log.transactionHash,
          logIndex: log.index,
          judge: ethers.getAddress(String(parsed.args.judge)),
          allowed: Boolean(parsed.args.allowed),
        });
      }
    }
  } finally {
    provider.destroy();
  }
  return events;
}

async function main() {
  const fixture = arg("--fixture", null);
  const stateFile = arg("--state", DEFAULT_STATE);
  const lookback = Number(arg("--lookback", String(DEFAULT_LOOKBACK)));
  const asJson = process.argv.includes("--json");
  let events = [];

  if (fixture !== null) {
    const parsed = JSON.parse(fs.readFileSync(fixture, "utf8"));
    const entries = Array.isArray(parsed) ? parsed : (parsed.logs ?? []);
    events = normalizeEvents(entries);
  } else {
    const state = loadState(stateFile);
    const lastBlocks = { ...(state.lastBlock ?? {}) };
    const chainErrors = [];
    let chainsSucceeded = 0;
    for (const target of CHAIN_TARGETS) {
      const address = loadEscrowAddress(target.file);
      if (address === null) continue;
      try {
        const rpc = process.env[`ESCROW_WATCH_RPC_${target.chainId}`] || target.rpc;
        const provider = new ethers.JsonRpcProvider(rpc, target.chainId, { staticNetwork: true });
        const latest = await Promise.race([
          provider.getBlockNumber(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("getBlockNumber timeout")), 15000),
          ),
        ]);
        provider.destroy();
        const prior = Number(lastBlocks[String(target.chainId)] ?? NaN);
        let fromBlock;
        if (!Number.isFinite(prior)) {
          fromBlock = Math.max(0, latest - lookback);
        } else if (latest - prior > MAX_CATCHUP_BLOCKS) {
          fromBlock = latest - MAX_CATCHUP_BLOCKS;
          console.error(
            `escrow-judge-watch: chain ${target.chainId} skipped ${
              fromBlock - prior - 1
            } blocks (${prior + 1}..${fromBlock - 1}) — RPC outage backlog exceeds ${MAX_CATCHUP_BLOCKS}`,
          );
        } else {
          fromBlock = Math.min(prior + 1, latest);
        }
        if (fromBlock <= latest) {
          const found = await scanChain(target, address, fromBlock, latest);
          events.push(...found);
        }
        lastBlocks[String(target.chainId)] = latest;
        chainsSucceeded++;
      } catch (error) {
        chainErrors.push({
          chainId: target.chainId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    saveState(stateFile, {
      ...state,
      lastBlock: lastBlocks,
      lastErrors: chainErrors,
      checkedAt: new Date().toISOString(),
    });
    for (const e of chainErrors) {
      console.error(`escrow-judge-watch: chain ${e.chainId} scan failed: ${e.error}`);
    }
    if (chainsSucceeded === 0) {
      throw new Error("every configured chain scan failed");
    }
  }

  const alerts = buildAlerts(events);
  for (const a of alerts) console.error(a.line);

  if (asJson) {
    console.log(JSON.stringify({ events: events.length, alerts }, null, 2));
  } else {
    console.log(
      `escrow-judge-watch: ${events.length} VerdictJudgeUpdated event(s), ${alerts.length} alert(s)`,
    );
  }
  return alerts.length === 0 ? 0 : 1;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exit(code);
    })
    .catch((error) => {
      console.error(`escrow-judge-watch: FAILED ${error.message}`);
      process.exit(2);
    });
}

module.exports = {
  ABI,
  TOPIC,
  buildAlerts,
  loadEscrowAddress,
  normalizeEvents,
  CHAIN_TARGETS,
};
