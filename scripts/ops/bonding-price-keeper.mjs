#!/usr/bin/env node
/**
 * OmniBondingV2 price keeper.
 *
 * Keeps fixedXomPrice tracking the canonical XOM/USD reference: the
 * 30-minute TWAP of the OmniCoin L1 XOM/USDC pair, served by
 * GET /api/v1/prices/latest/XOM. The keeper also reads the L1 pair spot
 * directly on chain and refuses to act when the two differ by more than
 * 500 bps.
 *
 * Safety:
 *   - reference freshness ≤300 s and canonical source required;
 *   - L1 spot sanity within 500 bps of the canonical reference;
 *   - deadband: no tx while within 100 bps of reference;
 *   - contract-enforced cooldown (5 minutes) and max single move (10%);
 *     this script caps each step at 9.5% and walks toward the reference over
 *     successive runs;
 *   - when a downward move is blocked by DOWNWARD_COOLDOWN but the stored
 *     price is stale, sends the unchanged current price to reset
 *     lastPriceUpdateTime (contract allows a same-price update after the
 *     general 5-minute cooldown);
 *   - absolute bounds MIN_XOM_PRICE..MAX_XOM_PRICE;
 *   - refuses to sign if the signer is not an authorized priceUpdater;
 *   - never prints key material; reads GOV_EXEC_GAS_KEY through the sealed
 *     store (`sudo -n /usr/local/sbin/ob-agent env get GOV_EXEC_GAS_KEY`) or
 *     from --key-file/BONDING_PRICE_KEEPER_KEY for local testing;
 *   - dry-run by default; --execute broadcasts.
 *
 * Usage:
 *   node scripts/ops/bonding-price-keeper.mjs --contract 0x<newBonding> [--execute]
 *   BONDING_V2_ADDRESS=0x... node scripts/ops/bonding-price-keeper.mjs --execute
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const REFERENCE_API_URL =
  process.env.BONDING_REFERENCE_API_URL || "https://api.omnibazaar.com";
const XOM_USDC_PAIR_L1 = "0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5";
const XOM_L1 = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const USDC_L1 = "0x81f4072fCca24d373FFCB34c248995DFC6c1219C";
const REQUIRE_SOURCE = "OmniCoin L1 XOM/USDC pair 30-minute TWAP";
const MAX_REFERENCE_AGE_SECONDS = 300;
const MAX_SPOT_GAP_BPS = 500n;
const FUTURE_CLOCK_SKEW_SECONDS = 60;
const DEADBAND_BPS = 100n;
const MAX_STEP_BPS = 950n; // below the contract's 10% limit
const MIN_PRICE = 10n ** 9n;
const MAX_PRICE = 100n * 10n ** 18n;
const PRICE_COOLDOWN = 300n;
const PRICE_MAX_AGE = 7200n;
const REFRESH_MARGIN = 3600n; // refresh the stored price once it is within 1h of stale

const ABI = [
  "function fixedXomPrice() view returns (uint256)",
  "function lastPriceUpdateTime() view returns (uint256)",
  "function lastPriceDecreaseTime() view returns (uint256)",
  "function DOWNWARD_COOLDOWN() view returns (uint256)",
  "function priceFloor() view returns (uint256)",
  "function priceCeiling() view returns (uint256)",
  "function priceUpdaters(address) view returns (bool)",
  "function setXomPrice(uint256 newPrice)",
];

export function computeNextPrice(current, reference, opts = {}) {
  const deadbandBps = opts.deadbandBps ?? DEADBAND_BPS;
  const maxStepBps = opts.maxStepBps ?? MAX_STEP_BPS;
  const minPrice = opts.minPrice ?? MIN_PRICE;
  const maxPrice = opts.maxPrice ?? MAX_PRICE;
  if (current <= 0n || reference <= 0n) return current;
  const diff = reference > current ? reference - current : current - reference;
  if ((diff * 10_000n) / current <= deadbandBps) return current;
  const maxStep = (current * maxStepBps) / 10_000n;
  let target = reference;
  if (reference > current + maxStep) target = current + maxStep;
  if (reference < current - maxStep) target = current - maxStep;
  if (target < minPrice) target = minPrice;
  if (target > maxPrice) target = maxPrice;
  return target;
}

export function planPriceAction({ current, reference, now, lastUpdate, lastDecrease, downwardCooldown, priceFloor, priceCeiling }) {
  const target = computeNextPrice(current, reference, { minPrice: priceFloor, maxPrice: priceCeiling });
  const needsRefresh = now >= lastUpdate + PRICE_MAX_AGE - REFRESH_MARGIN;
  if (target === current && !needsRefresh) {
    return { target, needsRefresh, sendPrice: null, reason: "within deadband or already at target — no action" };
  }
  if (now < lastUpdate + PRICE_COOLDOWN) {
    return { target, needsRefresh, sendPrice: null, reason: `cooldown active until ${lastUpdate + PRICE_COOLDOWN} — no action` };
  }
  if (target < current && now < lastDecrease + downwardCooldown) {
    if (!needsRefresh) {
      return { target, needsRefresh, sendPrice: null, reason: `downward cooldown active until ${lastDecrease + downwardCooldown} — no action` };
    }
    // A same-price update is allowed by the contract: it skips the downward
    // branch and only resets lastPriceUpdateTime, preventing staleness.
    return {
      target,
      needsRefresh,
      sendPrice: current,
      reason: `downward cooldown active until ${lastDecrease + downwardCooldown} — refreshing lastPriceUpdateTime with unchanged price`,
    };
  }
  return {
    target,
    needsRefresh,
    sendPrice: target,
    reason: target === current ? "refreshing lastPriceUpdateTime with unchanged price" : `updating price to ${target}`,
  };
}

function log(m) { console.log(`[bonding-price-keeper] ${m}`); }
function assert(cond, msg) { if (!cond) throw new Error(`STOP: ${msg}`); }

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  return {
    execute: argv.includes("--execute"),
    contract: get("--contract") || process.env.BONDING_V2_ADDRESS,
    keyFile: get("--key-file") || process.env.BONDING_PRICE_KEEPER_KEY_FILE,
    rpcUrl: get("--rpc-url") || RPC_URL,
    referenceApiUrl: get("--reference-api-url") || REFERENCE_API_URL,
  };
}

/** USD-per-XOM in 18-decimal wei from L1 pair reserves (XOM 18 dec, USDC 6 dec). */
export function computeL1SpotPriceWei(xomReserveWei, usdcReserveWei) {
  if (xomReserveWei <= 0n || usdcReserveWei <= 0n) return 0n;
  return (usdcReserveWei * 10n ** 30n) / xomReserveWei;
}

export function spotGapBps(referenceWei, spotWei) {
  if (referenceWei <= 0n || spotWei <= 0n) return 10n ** 6n;
  const diff = referenceWei > spotWei ? referenceWei - spotWei : spotWei - referenceWei;
  return (diff * 10_000n) / referenceWei;
}

/**
 * Validate the canonical reference API response.
 * Requires the canonical source, a fresh updatedAt (≤300 s old), and a
 * positive priceWei. Returns { priceWei, asOfMs, source }.
 */
export function validateCanonicalReference(body, nowMs = Date.now()) {
  assert(body && typeof body === "object", "reference API returned no body");
  const source = typeof body.source === "string" ? body.source : "";
  assert(
    source === REQUIRE_SOURCE || source.includes("OmniCoin L1 XOM/USDC pair 30-minute TWAP"),
    `unexpected reference source: ${JSON.stringify(source)}`,
  );
  const asOfMs = Date.parse(body.updatedAt);
  assert(Number.isFinite(asOfMs), `reference updatedAt invalid: ${JSON.stringify(body.updatedAt)}`);
  const ageSeconds = Math.floor(nowMs / 1000) - Math.floor(asOfMs / 1000);
  assert(
    ageSeconds <= MAX_REFERENCE_AGE_SECONDS,
    `reference is stale (${ageSeconds}s old, max ${MAX_REFERENCE_AGE_SECONDS}s)`,
  );
  assert(
    ageSeconds >= -FUTURE_CLOCK_SKEW_SECONDS,
    `reference timestamp is in the future (${ageSeconds}s)`,
  );
  assert(body.priceWei !== undefined && body.priceWei !== null, "reference response lacks priceWei");
  const priceWei = BigInt(body.priceWei);
  assert(priceWei > 0n, "reference priceWei <= 0");
  const priceUSD = Number(body.priceUSD);
  assert(Number.isFinite(priceUSD) && priceUSD > 0, "reference priceUSD <= 0");
  return { priceWei, asOfMs, source };
}

async function readCanonicalReference(apiUrl, nowMs = Date.now()) {
  const url = `${apiUrl.replace(/\/+$/, "")}/api/v1/prices/latest/XOM`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  assert(resp.ok, `reference API HTTP ${resp.status}`);
  const body = await resp.json();
  return validateCanonicalReference(body, nowMs);
}

async function readL1SpotPriceWei(provider) {
  const pair = new ethers.Contract(
    XOM_USDC_PAIR_L1,
    [
      "function getReserves() view returns (uint112,uint112,uint32)",
      "function token0() view returns (address)",
      "function token1() view returns (address)",
    ],
    provider,
  );
  const [[r0, r1], token0, token1] = await Promise.all([
    pair.getReserves(),
    pair.token0(),
    pair.token1(),
  ]);
  const t0 = token0.toLowerCase();
  const t1 = token1.toLowerCase();
  let xomReserveWei;
  let usdcReserveWei;
  if (t0 === XOM_L1.toLowerCase() && t1 === USDC_L1.toLowerCase()) {
    xomReserveWei = BigInt(r0);
    usdcReserveWei = BigInt(r1);
  } else if (t1 === XOM_L1.toLowerCase() && t0 === USDC_L1.toLowerCase()) {
    xomReserveWei = BigInt(r1);
    usdcReserveWei = BigInt(r0);
  } else {
    throw new Error(`XOM/USDC pair token order mismatch (${t0}/${t1})`);
  }
  const spot = computeL1SpotPriceWei(xomReserveWei, usdcReserveWei);
  assert(spot > 0n, "L1 XOM/USDC pair has an empty reserve");
  return spot;
}

function loadKey(args) {
  let raw = "";
  if (process.env.BONDING_PRICE_KEEPER_KEY) raw = process.env.BONDING_PRICE_KEEPER_KEY;
  else if (args.keyFile) raw = fs.readFileSync(args.keyFile, "utf8");
  else {
    raw = execFileSync(
      "sudo",
      ["-n", "/usr/local/sbin/ob-agent", "env", "get", "GOV_EXEC_GAS_KEY"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  }
  raw = raw.trim().replace(/^["']|["']$/g, "");
  const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
  assert(/^0x[0-9a-fA-F]{64}$/.test(hex), "keeper key is not a 32-byte hex key");
  const wallet = new ethers.Wallet(hex);
  assert(
    wallet.address.toLowerCase() !== "0x021868f2e3d49c059ef52b539aaa933b437e0321",
    "refusing compromised deployer key",
  );
  return wallet;
}

export async function main() {
  const args = parseArgs();
  assert(args.contract && ethers.isAddress(args.contract), "pass --contract 0x<OmniBondingV2> or set BONDING_V2_ADDRESS");
  const contractAddr = ethers.getAddress(args.contract);
  const provider = new ethers.JsonRpcProvider(args.rpcUrl, CHAIN_ID, { staticNetwork: true });
  const network = await provider.getNetwork();
  assert(Number(network.chainId) === CHAIN_ID, `wrong chain ${network.chainId}`);
  const block = await provider.getBlock("latest");
  const contract = new ethers.Contract(contractAddr, ABI, provider);
  const current = await contract.fixedXomPrice();
  const lastUpdate = await contract.lastPriceUpdateTime();
  const lastDecrease = await contract.lastPriceDecreaseTime();
  const downwardCooldown = await contract.DOWNWARD_COOLDOWN();
  const priceFloor = await contract.priceFloor();
  const priceCeiling = await contract.priceCeiling();
  let reference;
  let referenceSource;
  try {
    const ref = await readCanonicalReference(args.referenceApiUrl);
    reference = ref.priceWei;
    referenceSource = ref.source;
    const spot = await readL1SpotPriceWei(provider);
    const sanityBps = spotGapBps(reference, spot);
    log(`canonical reference ${reference} source="${referenceSource}" L1 spot ${spot} gap ${sanityBps} bps`);
    assert(
      sanityBps <= MAX_SPOT_GAP_BPS,
      `reference vs L1 spot gap ${sanityBps} bps exceeds ${MAX_SPOT_GAP_BPS} bps`,
    );
  } catch (error) {
    log(`reference unavailable or rejected (${error.shortMessage || error.message || error}) — no action`);
    return;
  }
  const now = BigInt(block.timestamp);
  const plan = planPriceAction({
    current,
    reference,
    now,
    lastUpdate,
    lastDecrease,
    downwardCooldown,
    priceFloor,
    priceCeiling,
  });
  const gapBps = current > 0n
    ? ((reference > current ? reference - current : current - reference) * 10_000n) / current
    : 0n;
  log(`block ${block.number} contract ${contractAddr}`);
  log(`current ${current} reference ${reference} gap ${gapBps} bps target ${plan.target} needsRefresh=${plan.needsRefresh}`);
  if (plan.sendPrice === null) {
    log(plan.reason);
    return;
  }
  if (!args.execute) {
    log(`${plan.reason} — DRY RUN would send ${plan.sendPrice} (add --execute to broadcast)`);
    return;
  }
  const wallet = loadKey(args);
  const authorized = await contract.priceUpdaters(wallet.address);
  assert(authorized === true, `signer ${wallet.address} lacks priceUpdater role on ${contractAddr}`);
  log(`signing with ${wallet.address} (authorized priceUpdater)`);
  const signer = wallet.connect(provider);
  const tx = await new ethers.Contract(contractAddr, ABI, signer).setXomPrice(plan.sendPrice, {
    gasPrice: 2n,
    gasLimit: 300_000,
  });
  const receipt = await tx.wait();
  assert(receipt && receipt.status === 1, "setXomPrice reverted");
  log(`updated price to ${plan.sendPrice} tx ${tx.hash} block ${receipt.blockNumber}`);
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((e) => {
    console.error(`[bonding-price-keeper] FAIL ${e.shortMessage || e.message || e}`);
    process.exitCode = 1;
  });
}
