#!/usr/bin/env node
/**
 * perps-watch — page when the XOM-USD perp market goes quietly unusable.
 *
 * THE FAILURE THIS EXISTS FOR
 * Every open and close reverts `PriceStale` once the mark is older than
 * `maxPriceAge` (3,600 s on the live proxy). If the oracle keeper stops, that is
 * the *only* symptom anyone gets: trading stops working, the API keeps
 * answering 200 with the frozen price, and nothing pages. This script is the
 * page.
 *
 * WHAT IT CHECKS (each one has its own sentryAlert key)
 *   perps.mark.missing          mark price reads 0 — the keeper never ran, or
 *                               the market id is wrong
 *   perps.mark.stale            mark age past 80% of maxPriceAge — trading is
 *                               about to start reverting
 *   perps.mark.round_frozen     no new round in `--round-window` seconds even
 *                               though the price is not yet stale
 *   perps.oracle.update_failures  three or more "pin failed" /
 *                               "perps-oracle market update failed" lines in the
 *                               journal window — the keeper is running and
 *                               failing, which is the pre-stale symptom
 *
 * MEASURED ON 2026-12-14 (why the round check uses a window, not an interval):
 * 956 rounds over 73,558 s averaged 77 s apart, arriving in a repeating 5-tick
 * burst (183, 39, 25, 27, 26 = one 300 s keeper cycle) because all five
 * validators take the aggregator lock in turn and each submits a round. So a
 * healthy round gap is tens of seconds, and a two-minute freeze is already
 * abnormal. The window is set well above that to avoid paging on noise.
 *
 * USAGE
 *   node perps-watch.cjs [--proxy 0x…] [--market XOMUSD] [--round-window 1800]
 *     [--journal-window 30] [--state /var/tmp/perps-watch-state.json] [--json]
 *     [--simulate-age <seconds>]
 *
 * `--simulate-age` is a TEST HOOK: it replaces the measured mark age so the
 * stale path can be proven without waiting an hour. The cron line never passes
 * it.
 *
 * Exit codes: 0 = quiet, 1 = at least one alert, 2 = the check itself failed.
 * Every alert line is written to stderr as `sentryAlert: <key> - <json>` so the
 * cron wrapper can hand it to `logger` for the Vector → Sentry forwarder.
 *
 * @file perps-watch.cjs
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_PROXY = "0xEE4Ad4c818c70F809Da8051E750335e599ACc355";
const DEFAULT_MARKET = "XOMUSD";
const DEFAULT_ROUND_WINDOW_S = 1800;
const DEFAULT_JOURNAL_WINDOW_MIN = 30;
const DEFAULT_STATE = "/var/tmp/perps-watch-state.json";
/** Re-alert at most this often for the same key, so a 5-minute cron cannot spam. */
const COOLDOWN_S = 1800;

const ABI = [
  "function getMarkPrice(bytes32) view returns (uint256 price, uint256 timestamp, uint256 round)",
  "function maxPriceAge() view returns (uint256)",
  "function paused() view returns (bool)",
  "function getInsuranceFund() view returns (uint256)",
  "function getMarketCount() view returns (uint256)",
  "function marketList(uint256) view returns (bytes32)",
];

/**
 * Read `--flag value` from argv.
 * @param flag - Flag name including the dashes.
 * @param fallback - Value when the flag is absent.
 * @returns The value.
 */
function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? fallback : process.argv[i + 1];
}

/**
 * Count journal lines matching a pattern over a window.
 * Never throws: a journal that cannot be read yields null, which the caller
 * treats as "unknown", not as "no failures".
 * @param windowMin - Minutes back to read.
 * @param pattern - Regular expression source.
 * @returns Count and match times, or null when the journal is unreadable.
 */
function countJournal(windowMin, pattern) {
  const units = [1, 2, 3, 4, 5].flatMap((n) => ["-u", `omnicoin-validator-${n}`]);
  try {
    const out = execFileSync(
      "journalctl",
      // -n caps the read: five gateways are chatty, and a maxBuffer throw
      // would turn this check into silence, which is the failure mode it
      // exists to prevent.
      [
        ...units, "--since", `-${windowMin} min`, "--no-pager", "-q",
        "-o", "cat", "-n", "40000",
      ],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 30_000 },
    );
    const re = new RegExp(pattern, "i");
    const hits = out.split("\n").filter((line) => re.test(line));
    return { count: hits.length, sample: hits.slice(0, 3) };
  } catch {
    return null;
  }
}

/**
 * Load the previous run's state.
 * @param file - State path.
 * @returns Parsed state, or an empty object.
 */
function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Persist state, ignoring a read-only filesystem.
 * @param file - State path.
 * @param state - State to write.
 * @returns Nothing.
 */
function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    /* state is an optimisation; never fail the check because of it */
  }
}

async function main() {
  const proxy = ethers.getAddress(arg("--proxy", DEFAULT_PROXY));
  const marketArg = arg("--market", DEFAULT_MARKET);
  const roundWindow = Number(arg("--round-window", String(DEFAULT_ROUND_WINDOW_S)));
  const journalWindow = Number(arg("--journal-window", String(DEFAULT_JOURNAL_WINDOW_MIN)));
  const stateFile = arg("--state", DEFAULT_STATE);
  const asJson = process.argv.includes("--json");

  const marketId = /^0x[0-9a-fA-F]{64}$/.test(marketArg)
    ? marketArg
    : ethers.encodeBytes32String(marketArg);

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const c = new ethers.Contract(proxy, ABI, provider);

  const [marketCount, maxAge] = await Promise.all([c.getMarketCount(), c.maxPriceAge()]);
  const listed = [];
  for (let i = 0; i < Number(marketCount); i++) listed.push((await c.marketList(i)).toLowerCase());
  if (!listed.includes(marketId.toLowerCase())) {
    throw new Error(
      `market ${marketArg} is not one of the ${marketCount} listed market(s) on ${proxy}; ` +
        "use the exact bytes32 id (XOMUSD, not XOM/USDC)",
    );
  }

  const [price, stamp, round] = await c.getMarkPrice(marketId);
  const [paused, fund] = await Promise.all([c.paused(), c.getInsuranceFund()]);
  const now = Math.floor(Date.now() / 1000);
  const simulatedAge = arg("--simulate-age", null);
  const age = simulatedAge !== null
    ? Number(simulatedAge)
    : stamp === 0n
      ? null
      : now - Number(stamp);

  const state = loadState(stateFile);
  const nowMs = Date.now();
  const alerts = [];

  /**
   * Record an alert, honouring the per-key cooldown.
   * @param key - sentryAlert key.
   * @param detail - Machine-readable detail object.
   * @returns Nothing.
   */
  const alert = (key, detail) => {
    const last = Number(state.lastAlertedAt?.[key] ?? 0);
    const cooled = nowMs - last < COOLDOWN_S * 1000;
    alerts.push({ key, detail, suppressed: cooled });
    if (!cooled) {
      console.error(`sentryAlert: ${key} - ${JSON.stringify(detail)}`);
    }
  };

  if (price === 0n) {
    alert("perps.mark.missing", { proxy, market: marketArg, round: Number(round) });
  } else if (age !== null && maxAge > 0n && age * 5 > Number(maxAge) * 4) {
    alert("perps.mark.stale", {
      proxy, market: marketArg, ageSeconds: age, maxPriceAge: Number(maxAge),
      round: Number(round), price: price.toString(),
    });
  }

  // Round advance: only meaningful once we have seen a previous round.
  const previousRound = Number(state.round ?? 0);
  const previousRoundAt = Number(state.roundChangedAt ?? 0);
  if (previousRound === 0 || Number(round) > previousRound) {
    state.round = Number(round);
    state.roundChangedAt = nowMs;
  } else if (price !== 0n && previousRoundAt > 0) {
    const frozenFor = Math.round((nowMs - previousRoundAt) / 1000);
    if (frozenFor > roundWindow) {
      alert("perps.mark.round_frozen", {
        proxy, market: marketArg, round: Number(round), frozenForSeconds: frozenFor,
        roundWindowSeconds: roundWindow,
      });
    }
  }

  const journal = countJournal(
    journalWindow,
    "pin failed|perps-oracle market update failed",
  );
  if (journal !== null) {
    if (journal.count >= 3) {
      alert("perps.oracle.update_failures", {
        windowMinutes: journalWindow, count: journal.count, sample: journal.sample,
      });
    }
  }

  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  } catch {
    /* ignore */
  }
  const nextState = {
    ...state,
    round: Number(round),
    roundChangedAt: state.roundChangedAt,
    lastAlertedAt: { ...(state.lastAlertedAt ?? {}) },
    checkedAt: new Date().toISOString(),
  };
  for (const a of alerts) {
    if (!a.suppressed) nextState.lastAlertedAt[a.key] = nowMs;
  }
  saveState(stateFile, nextState);

  const summary = {
    proxy,
    market: marketArg,
    round: Number(round),
    price: price.toString(),
    ageSeconds: age,
    maxPriceAge: Number(maxAge),
    paused,
    insuranceFund: ethers.formatUnits(fund, 18),
    journalFailures: journal === null ? "unreadable" : journal.count,
    alerts: alerts.map((a) => ({ key: a.key, suppressed: a.suppressed })),
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `perps-watch: round ${summary.round}, age ${age ?? "n/a"}s, price ${summary.price}, ` +
        `paused ${paused}, journal failures ${summary.journalFailures}, alerts ${alerts.length}`,
    );
  }

  return alerts.length === 0 ? 0 : 1;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`perps-watch: FAILED ${error.message}`);
      process.exitCode = 2;
    });
}

module.exports = { COOLDOWN_S };
