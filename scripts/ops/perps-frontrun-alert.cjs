#!/usr/bin/env node
/**
 * perps-frontrun-alert — detect the oracle-lag front-run pattern.
 *
 * The T1 plan (approved 2026-12-12) requires an explicit alert for the one
 * attack the contract cannot stop: a position opened immediately before an
 * accepted `MarkPriceSubmitted` that moves in the trader's favour, then closed
 * immediately after it. The economics guard in the deploy makes the trade
 * unprofitable; this script catches a run that happens anyway (a fee override,
 * a bug, or a market whose fee was lowered later).
 *
 * The detector is a pure function (`detectFrontRuns`) so it can be tested with
 * synthetic events. The CLI reads logs from the perps contract and prints a
 * `sentryAlert: perps.oracle_lag_frontrun` line when it finds a suspect.
 *
 * USAGE
 *   node scripts/ops/perps-frontrun-alert.cjs [--blocks 5000] [--window-blocks 2]
 *     [--rpc https://rpc.omnicoin.net] [--contract 0x...] [--json]
 *     [--fixture events.json]   (run the detector over a planted event list)
 *
 * Exit codes: 0 = no suspects, 1 = suspects found, 2 = the scan itself failed.
 * `--fixture` exists so the alert path can be proven on demand: same code path,
 * same exit code, same sentryAlert line, no waiting for a real front-run.
 * Run it from cron every 5 minutes; the scan is read-only.
 */

"use strict";

const path = require("node:path");
const fs = require("node:fs");

const DEFAULT_WINDOW_BLOCKS = 2;

/**
 * Detect the pattern in a list of perps events.
 *
 * Events are processed in block order. A position is suspect when:
 *   - it opened at most `windowBlocks` before a mark update in its market;
 *   - the update moved the mark in the position's favour;
 *   - it closed at most `windowBlocks` after that update, with a positive
 *     realised PnL;
 *   - its entry price is the pre-update mark and its exit price is the new
 *     mark (the contract fills at the mark, so this is the exact signature).
 *
 * @param events - `{ type: "mark"|"open"|"close", blockNumber, ... }`.
 * @param options - `{ windowBlocks }`.
 * @returns Suspect positions, each with the blocks and prices that matched.
 */
function detectFrontRuns(events, options = {}) {
  const windowBlocks = options.windowBlocks ?? DEFAULT_WINDOW_BLOCKS;
  const ordered = [...events].sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
    return (a.logIndex ?? 0) - (b.logIndex ?? 0);
  });

  const lastMark = new Map(); // market -> { price, blockNumber }
  const recentOpens = new Map(); // positionId -> open event
  const straddles = new Map(); // positionId -> { mark, open }
  const suspects = [];

  for (const event of ordered) {
    if (event.type === "mark") {
      const previous = lastMark.get(event.market);
      for (const [positionId, open] of recentOpens) {
        if (open.market !== event.market) continue;
        if (event.blockNumber - open.blockNumber > windowBlocks) continue;
        if (previous === undefined) continue;
        straddles.set(positionId, {
          open,
          previousPrice: previous.price,
          newPrice: event.price,
          markBlock: event.blockNumber,
        });
      }
      lastMark.set(event.market, {
        price: event.price,
        blockNumber: event.blockNumber,
      });
      continue;
    }

    if (event.type === "open") {
      recentOpens.set(event.positionId, event);
      continue;
    }

    if (event.type === "close") {
      const straddle = straddles.get(event.positionId);
      if (straddle === undefined) continue;
      if (event.blockNumber - straddle.markBlock > windowBlocks) continue;
      if (event.realizedPnl <= 0n) continue;
      const open = straddle.open;
      const priceRose = straddle.newPrice > straddle.previousPrice;
      const priceFell = straddle.newPrice < straddle.previousPrice;
      const favored = open.side === 0 ? priceRose : priceFell;
      if (!favored) continue;
      // The contract fills at the mark. Entry must be the old mark and exit the
      // new one; this removes ordinary trades that merely happened nearby.
      if (open.entryPrice !== straddle.previousPrice) continue;
      if (event.exitPrice !== straddle.newPrice) continue;
      suspects.push({
        positionId: event.positionId,
        trader: event.trader,
        market: open.market,
        side: open.side === 0 ? "long" : "short",
        openBlock: open.blockNumber,
        markBlock: straddle.markBlock,
        closeBlock: event.blockNumber,
        entryPrice: open.entryPrice.toString(),
        exitPrice: event.exitPrice.toString(),
        realizedPnl: event.realizedPnl.toString(),
      });
    }
  }

  return suspects;
}

/** Minimal event surface for the three logs. */
const EVENT_ABI = [
  "event MarkPriceSubmitted(bytes32 indexed market, uint256 price, uint256 round)",
  "event PositionOpened(bytes32 indexed positionId, address indexed trader, bytes32 indexed market, uint8 side, uint256 size, uint256 entryPrice, uint256 leverage)",
  "event PositionClosed(bytes32 indexed positionId, address indexed trader, int256 realizedPnL, uint256 exitPrice)",
];

function arg(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? fallback : process.argv[index + 1];
}

function defaultContract() {
  const manifest = path.join(
    __dirname,
    "..",
    "..",
    "deployments",
    "mainnet.json",
  );
  const parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
  return (
    parsed.contracts.PerpetualSettlementV2 ??
    parsed.contracts.PerpetualSettlement
  );
}

async function main() {
  const { ethers } = require("ethers");
  const rpc = arg("--rpc", "https://rpc.omnicoin.net");
  const contractAddress = arg("--contract", defaultContract());
  const blocks = Number(arg("--blocks", "5000"));
  const windowBlocks = Number(
    arg("--window-blocks", String(DEFAULT_WINDOW_BLOCKS)),
  );
  if (!Number.isInteger(windowBlocks) || windowBlocks <= 0) {
    throw new Error("--window-blocks must be a positive integer");
  }

  // `--fixture <file>` runs the detector over a planted event list instead of
  // the chain. It exists so the alert path can be proven on demand (and in CI)
  // without waiting for a real front-run: the CLI contract, the exit code and
  // the sentryAlert line are identical either way.
  const fixture = arg("--fixture", null);
  let events;
  let head;
  let fromBlock;
  let suspects;

  if (fixture !== null) {
    events = JSON.parse(fs.readFileSync(fixture, "utf8"));
    if (!Array.isArray(events)) {
      throw new Error("--fixture must contain a JSON array of events");
    }
    const blocksSeen = events.map((e) => Number(e.blockNumber) || 0);
    head = Math.max(0, ...blocksSeen);
    fromBlock = Math.min(...blocksSeen);
    suspects = detectFrontRuns(events, { windowBlocks });
  } else {
    if (!ethers.isAddress(contractAddress)) {
      throw new Error(`not an address: ${contractAddress}`);
    }
    if (!Number.isInteger(blocks) || blocks <= 0 || blocks > 100_000) {
      throw new Error("--blocks must be an integer 1..100000");
    }
    const provider = new ethers.JsonRpcProvider(rpc, undefined, {
      staticNetwork: true,
    });
    const contract = new ethers.Contract(contractAddress, EVENT_ABI, provider);
    head = await provider.getBlockNumber();
    fromBlock = Math.max(0, head - blocks + 1);

    const [marks, opens, closes] = await Promise.all([
      contract.queryFilter(
        contract.filters.MarkPriceSubmitted(),
        fromBlock,
        head,
      ),
      contract.queryFilter(contract.filters.PositionOpened(), fromBlock, head),
      contract.queryFilter(contract.filters.PositionClosed(), fromBlock, head),
    ]);

    events = [];
    for (const log of marks) {
      events.push({
        type: "mark",
        blockNumber: log.blockNumber,
        logIndex: log.index,
        market: log.args.market,
        price: log.args.price,
      });
    }
    for (const log of opens) {
      events.push({
        type: "open",
        blockNumber: log.blockNumber,
        logIndex: log.index,
        positionId: log.args.positionId,
        trader: log.args.trader,
        market: log.args.market,
        side: Number(log.args.side),
        entryPrice: log.args.entryPrice,
      });
    }
    for (const log of closes) {
      events.push({
        type: "close",
        blockNumber: log.blockNumber,
        logIndex: log.index,
        positionId: log.args.positionId,
        trader: log.args.trader,
        realizedPnl: log.args.realizedPnL,
        exitPrice: log.args.exitPrice,
      });
    }
    suspects = detectFrontRuns(events, { windowBlocks });
  }
  const report = {
    contract: contractAddress,
    fromBlock,
    toBlock: head,
    windowBlocks,
    scanned: events.length,
    count: suspects.length,
    suspects,
  };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else if (suspects.length === 0) {
    console.log(
      `perps-frontrun-alert: no suspects in ${events.length} events ` +
        `(${fromBlock}..${head}, window ${windowBlocks})`,
    );
  } else {
    console.error(
      JSON.stringify({
        sentryAlert: "perps.oracle_lag_frontrun",
        ...report,
      }),
    );
  }
  return suspects.length === 0 ? 0 : 1;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`perps-frontrun-alert: ${error.message}`);
      process.exitCode = 2;
    });
}

module.exports = { detectFrontRuns, DEFAULT_WINDOW_BLOCKS };
