#!/usr/bin/env node
/**
 * OmniBondingV2 price keeper.
 *
 * Keeps fixedXomPrice tracking the canonical XOM/USD reference:
 *   LFJ BridgedXOM/WAVAX pool reserves on Avalanche C-Chain
 *   x Chainlink AVAX/USD (same sources as Validator XomReferencePriceService).
 *
 * Safety:
 *   - deadband: no tx while within 100 bps of reference;
 *   - contract-enforced cooldown (5 minutes) and max single move (10%);
 *     this script caps each step at 9.5% and walks toward the reference over
 *     successive runs;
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
const CCHAIN_RPC = "https://api.avax.network/ext/bc/C/rpc";
const LFJ_POOL = "0x4c41EE1327b5c3A00e313eBAa1DC22fC045F96DE";
const BRIDGED_XOM_CCHAIN = "0xAF72f6caF76775DaEAbAf5C82Ce05D97359C8Fa1";
const AVAX_USD_FEED = "0x0A77230d17318075983913bC2145DB16C7366156";
const MAX_FEED_AGE_SECONDS = 7200;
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
  };
}

async function readReferencePriceWei() {
  const cprovider = new ethers.JsonRpcProvider(CCHAIN_RPC, 43114, { staticNetwork: true });
  const pair = new ethers.Contract(
    LFJ_POOL,
    ["function getReserves() view returns (uint112,uint112,uint32)", "function token0() view returns (address)"],
    cprovider,
  );
  const [r0, r1] = await pair.getReserves();
  const token0 = (await pair.token0()).toLowerCase();
  const xomIs0 = token0 === BRIDGED_XOM_CCHAIN.toLowerCase();
  const xomReserve = xomIs0 ? r0 : r1;
  const avaxReserve = xomIs0 ? r1 : r0;
  assert(xomReserve > 0n && avaxReserve > 0n, "LFJ pool has an empty reserve");
  const feed = new ethers.Contract(
    AVAX_USD_FEED,
    ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function decimals() view returns (uint8)"],
    cprovider,
  );
  const [roundId, answer, , updatedAt, answeredInRound] = await feed.latestRoundData();
  const decimals = Number(await feed.decimals());
  const age = Math.floor(Date.now() / 1000) - Number(updatedAt);
  assert(answer > 0n, "Chainlink AVAX/USD answer <= 0");
  assert(answeredInRound >= roundId, "Chainlink AVAX/USD incomplete round");
  assert(age <= MAX_FEED_AGE_SECONDS, `Chainlink AVAX/USD stale (${age}s old)`);
  const avaxUsd18 = (BigInt(answer) * 10n ** 18n) / 10n ** BigInt(decimals);
  return (BigInt(avaxReserve) * avaxUsd18) / BigInt(xomReserve);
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
  const reference = await readReferencePriceWei();
  const priceFloor = await contract.priceFloor();
  const priceCeiling = await contract.priceCeiling();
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
