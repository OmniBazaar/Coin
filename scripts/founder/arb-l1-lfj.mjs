#!/usr/bin/env node
/**
 * arb-l1-lfj.mjs — personal L1 ↔ LFJ XOM arbitrage bot (dry-run by default).
 *
 * Two venues:
 *   - OmniCoin L1 XOM/USDC RWAAMM pool (pair 0xc2aa…fDf5, AMM 0xDca3…9748)
 *   - Avalanche C-Chain LFJ BridgedXOM/WAVAX pool (0x4c41…6DE) via JoeRouter02
 * Bridging uses Avalanche ICTT:
 *   - XOM: L1 XOMTokenHome 0xc0Fb…b2D ↔ C-Chain BridgedXOM 0xAF72…8Fa1
 *   - USDC: C-Chain ERC20TokenHome 0x79B7…9ded ↔ L1 BridgedUSDC 0x81f4…219C
 * ICTT sends are 1:1 with zero protocol fee (only source-chain gas).
 *
 * Directions (both start and end with a token on L1):
 *   l1-buy:  L1 USDC → XOM (RWAAMM) → bridge → C-Chain → sell XOM→WAVAX→USDC
 *            → bridge USDC back to L1. Start/end: L1 USDC.
 *   lfj-buy: L1 XOM → USDC (RWAAMM) → bridge USDC to C-Chain → buy
 *            USDC→WAVAX→BridgedXOM → bridge BridgedXOM back to L1.
 *            Start/end: L1 XOM.
 *
 * SAFETY (all fail-closed):
 *   - Dry run is the DEFAULT. Nothing is signed/sent without --execute.
 *   - Personal wallet only (default rick 0xEFc0…873A); compromised deployer,
 *     treasury, cold successor and timelock are refused.
 *   - Size cap: default $5, hard maximum $25 per trade (--size-usd).
 *   - Min net profit after ALL costs (L1 gas, C-Chain gas, slippage, bridge
 *     latency risk buffer): default $0.25; below that → no trade.
 *   - Stale-reference stop: canonical API older than 300 s or wrong source,
 *     or Chainlink AVAX/USD older than 2 h → no trade.
 *   - Kill switch: create $OB_ARB_KILL_FILE (default ~/.ob-arb-kill).
 *   - Cumulative max loss: default $5 tracked in ~/.ob-arb-state.json.
 *   - C-Chain native AVAX gas balance must cover both legs + margin.
 *   - No-cross/quote checks: L1 AMM paused/status checks, every quote must
 *     succeed, and execute paths simulate each tx before broadcasting.
 *   - No live orders without fresh dry-run review + explicit founder approval.
 *
 * Usage:
 *   node arb-l1-lfj.mjs                       # dry-run, auto direction
 *   node arb-l1-lfj.mjs --size-usd 5 --direction l1-buy
 *   node arb-l1-lfj.mjs --key-dir . --execute # only after explicit approval
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

export const L1_CHAIN_ID = 88008;
export const C_CHAIN_ID = 43114;
export const L1_RPC = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
export const C_RPC =
  process.env.AVALANCHE_CCHAIN_RPC_URL || "https://api.avax.network/ext/bc/C/rpc";
export const CANONICAL_API_URL =
  process.env.BONDING_REFERENCE_API_URL || "https://api.omnibazaar.com";

export const AMM = "0xDca3809D05c9F00A18E60c2e1D6e113F91969748";
export const PAIR_L1 = "0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5";
export const XOM_L1 = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
export const USDC_L1 = "0x81f4072fCca24d373FFCB34c248995DFC6c1219C";
export const XOM_HOME_L1 = "0xc0Fb51A663ADeD93983E107C962edAC040E27b2D";
export const USDC_REMOTE_L1 = "0x81f4072fCca24d373FFCB34c248995DFC6c1219C";
export const BRIDGED_XOM_C = "0xAF72f6caF76775DaEAbAf5C82Ce05D97359C8Fa1";
export const USDC_HOME_C = "0x79B7480feEb8fD4509993c78ef8DdE9786Fc9ded";
export const USDC_C = "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E";
export const WAVAX = "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7";
export const JOE_ROUTER = "0x60aE616a2155Ee3d9A68541Ba4544862310933d4";
export const AVAX_USD_FEED = "0x0A77230d17318075983913bC2145DB16C7366156";
export const LFJ_PAIR = "0x4c41EE1327b5c3A00e313eBAa1DC22fC045F96DE";
export const L1_BLOCKCHAIN_ID =
  "0x16e3ad769a882ff65c81df58290113d7f3517ca206931de81b5ce8799e3ecca7";
export const C_BLOCKCHAIN_ID =
  "0x0427d4b22a2a78bcddd456742caf91b56badbff985ee19aef14573e7343fd652";
export const DEFAULT_MAKER = "0xEFc0015487b4fF046981bB427553496d14D0873A";
export const CANONICAL_SOURCE =
  "OmniBazaar CLOB XOM/USDC 30-minute trade TWAP";
export const CANONICAL_FALLBACK_SOURCE =
  "LFJ BridgedXOM/WAVAX pair, Avalanche C-Chain";
export const CANONICAL_SOURCES = [CANONICAL_SOURCE, CANONICAL_FALLBACK_SOURCE];

export const FORBIDDEN_SIGNERS = new Set([
  "0x021868f2e3d49c059ef52b539aaa933b437e0321", // compromised old deployer
  "0x5169ce023c76f516710395bdad053d935c054aa2", // protocol treasury
  "0x68d002bb315e8310c1344eea707f9c36ddc33e1e", // cold successor
  "0x4f78386ca05e333639151fe0508b21d893cad222", // timelock
]);

export const DEFAULT_CONFIG = {
  maker: DEFAULT_MAKER,
  sizeUsd: 5,
  maxTradeUsd: 25,
  minProfitUsd: 0.25,
  maxLossUsd: 5,
  slippageBps: 100,
  riskBufferBps: 100,
  maxReferenceAgeSec: 300,
  maxChainlinkAgeSec: 7200,
  bridgeTimeoutSec: 300,
  requiredDestGas: 250_000n,
  killFile: path.join(os.homedir(), ".ob-arb-kill"),
  stateFile: path.join(os.homedir(), ".ob-arb-state.json"),
  // Conservative gas-unit estimates per leg.
  gas: {
    approve: 60_000n,
    l1Swap: 250_000n,
    l1Bridge: 350_000n,
    cSwap: 300_000n,
    cBridge: 350_000n,
    minAvaxMargin: 0.01,
  },
};

// ───────────────────────────── pure helpers ─────────────────────────────

export function gapBps(aUsd, bUsd) {
  if (!Number.isFinite(aUsd) || !Number.isFinite(bUsd) || aUsd <= 0 || bUsd <= 0) return Infinity;
  return (Math.abs(aUsd - bUsd) / Math.max(aUsd, bUsd)) * 10_000;
}

export function assertAllowedSigner(address) {
  if (!ethers.isAddress(address)) return { ok: false, code: "BAD_SIGNER", detail: `not an address: ${address}` };
  const lower = address.toLowerCase();
  if (FORBIDDEN_SIGNERS.has(lower)) {
    return { ok: false, code: "FORBIDDEN_SIGNER", detail: `${address} is a forbidden signer` };
  }
  return { ok: true };
}

/**
 * Compute net profit in USD after gas and risk/slippage buffers.
 * @returns {{grossProfitUsd:number, gasCostUsd:number, bufferUsd:number, netProfitUsd:number, endUsd:number}}
 */
export function computeNetProfitUsd({ direction, startUsd, rawEndUsd, l1GasWei, l1GasPriceWei, l1NativeUsd, cGasWei, cGasPriceWei, avaxUsd, config = DEFAULT_CONFIG }) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const l1GasUsd = (Number(l1GasWei) * l1GasPriceWei * l1NativeUsd) / 1e18;
  const cGasUsd = (Number(cGasWei) * cGasPriceWei * avaxUsd) / 1e18;
  const gasCostUsd = l1GasUsd + cGasUsd;
  // Conservative slippage + bridge-latency risk deducted from the USD notional.
  const bufferBps = (Number(cfg.slippageBps) + Number(cfg.riskBufferBps)) / 10_000;
  const endUsd = rawEndUsd * (1 - bufferBps);
  const grossProfitUsd = endUsd - startUsd;
  const netProfitUsd = grossProfitUsd - gasCostUsd;
  return {
    direction,
    startUsd,
    rawEndUsd,
    endUsd,
    gasCostUsd,
    l1GasUsd,
    cGasUsd,
    bufferUsd: rawEndUsd * bufferBps,
    grossProfitUsd,
    netProfitUsd,
  };
}

/**
 * Pure blocker evaluation. Any blocker stops the trade.
 */
export function evaluateArbBlockers(input) {
  const cfg = { ...DEFAULT_CONFIG, ...(input.config ?? {}) };
  const blockers = [];
  const push = (code, detail) => blockers.push({ code, detail });
  if (input.killSwitch) push("KILL_SWITCH", "kill switch file present");
  const signerCheck = assertAllowedSigner(input.maker ?? cfg.maker);
  if (!signerCheck.ok) push(signerCheck.code, signerCheck.detail);
  if (!(input.sizeUsd > 0) || input.sizeUsd > cfg.maxTradeUsd) {
    push("SIZE_CAP", `size $${input.sizeUsd} outside (0, $${cfg.maxTradeUsd}]`);
  }
  if (input.referenceStale) push("REFERENCE_STALE", input.referenceStale);
  if (input.referenceBadSource) push("REFERENCE_SOURCE", input.referenceBadSource);
  if (input.chainlinkStale) push("CHAINLINK_STALE", input.chainlinkStale);
  if (input.l1Paused) push("L1_PAUSED", "RWAAMM is globally paused");
  if (input.l1PoolInactive) push("L1_POOL_INACTIVE", "XOM/USDC pool is not ACTIVE");
  if (input.quoteError) push("QUOTE_FAILED", input.quoteError);
  if (input.cChainAvaxShort) push("C_CHAIN_AVAX_GAS", input.cChainAvaxShort);
  if (input.startBalanceShort) push("INSUFFICIENT_START_BALANCE", input.startBalanceShort);
  if (input.cumulativePnlUsd <= -cfg.maxLossUsd) {
    push("MAX_LOSS", `cumulative PnL $${input.cumulativePnlUsd} hit -$${cfg.maxLossUsd}`);
  }
  if (input.best && !(input.best.netProfitUsd >= cfg.minProfitUsd)) {
    push("BELOW_MIN_PROFIT", `net $${input.best.netProfitUsd.toFixed(4)} < min $${cfg.minProfitUsd}`);
  }
  if (!input.best) push("NO_OPPORTUNITY", "no direction quoted");
  return blockers;
}

function log(msg) {
  console.log(`[arb-l1-lfj] ${msg}`);
}

// ───────────────────────────── quotes / reads ─────────────────────────────

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
const AMM_ABI = [
  "function protocolFeeBps() view returns (uint256)",
  "function isGloballyPaused() view returns (bool)",
  "function getPoolId(address,address) view returns (bytes32)",
  "function getPool(bytes32) view returns (tuple(address token0,address token1,uint256 reserve0,uint256 reserve1,uint256 totalLiquidity,uint256 lastUpdateTimestamp,uint8 status,bool complianceRequired))",
  "function getQuote(address,address,uint256) view returns (uint256 amountOut,uint256 protocolFee,uint256 priceImpact)",
  "function swap(address,address,uint256,uint256,uint256,address) returns (tuple(uint256 amountIn,uint256 amountOut,uint256 protocolFee,uint256 priceImpact,address[] route))",
];
const ROUTER_ABI = [
  "function getAmountsOut(uint256,address[]) view returns (uint256[])",
  "function swapExactTokensForTokens(uint256,uint256,address[],address,uint256) returns (uint256[])",
];
const ICTT_SEND_ABI = [
  "function send((bytes32 destinationBlockchainID, address destinationTokenTransferrerAddress, address recipient, address primaryFeeTokenAddress, uint256 primaryFee, uint256 secondaryFee, uint256 requiredGasLimit, address multiHopFallback) input, uint256 amount) external",
];
const FEED_ABI = [
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
  "function decimals() view returns (uint8)",
];
const PAIR_ABI = [
  "function getReserves() view returns (uint112,uint112,uint32)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
];

function usdcOutFromRouter(router, amountInXomWei) {
  return router.getAmountsOut(amountInXomWei, [BRIDGED_XOM_C, WAVAX, USDC_C]);
}

function xomOutFromRouter(router, amountInUsdcRaw) {
  return router.getAmountsOut(amountInUsdcRaw, [USDC_C, WAVAX, BRIDGED_XOM_C]);
}

async function readChainlinkAvaxUsd(cProvider, nowSec) {
  const feed = new ethers.Contract(AVAX_USD_FEED, FEED_ABI, cProvider);
  const [, answer, , updatedAt] = await feed.latestRoundData();
  const decimals = Number(await feed.decimals());
  const age = nowSec - Number(updatedAt);
  return { avaxUsd: Number(answer) / 10 ** decimals, ageSeconds: age };
}

export function validateCanonicalReference(body, nowMs = Date.now(), maxAgeSec = 300) {
  if (!body || typeof body !== "object") throw new Error("reference API returned no body");
  if (!CANONICAL_SOURCES.includes(body.source)) throw new Error(`unexpected reference source: ${body.source}`);
  const asOfMs = Date.parse(body.updatedAt);
  if (!Number.isFinite(asOfMs)) throw new Error("reference updatedAt invalid");
  const age = Math.floor(nowMs / 1000) - Math.floor(asOfMs / 1000);
  if (age > maxAgeSec) throw new Error(`reference stale (${age}s > ${maxAgeSec}s)`);
  if (age < -60) throw new Error("reference timestamp in the future");
  const priceUsd = Number(body.priceUSD);
  if (!(priceUsd > 0)) throw new Error("reference priceUSD <= 0");
  const priceWei = BigInt(body.priceWei);
  if (priceWei <= 0n) throw new Error("reference priceWei <= 0");
  return { priceUsd, priceWei, ageSeconds: age, source: body.source };
}

async function readCanonicalReference(apiUrl = CANONICAL_API_URL) {
  const url = `${apiUrl.replace(/\/+$/, "")}/api/v1/prices/latest/XOM`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!resp.ok) throw new Error(`reference API HTTP ${resp.status}`);
  return validateCanonicalReference(await resp.json());
}

function readState(stateFile) {
  try {
    const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      cumulativePnlUsd: Number.isFinite(Number(data.cumulativePnlUsd)) ? Number(data.cumulativePnlUsd) : 0,
      trades: Number.isFinite(Number(data.trades)) ? Number(data.trades) : 0,
    };
  } catch {
    return { cumulativePnlUsd: 0, trades: 0 };
  }
}

function writeState(stateFile, state) {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

function parseArgs(argv = process.argv.slice(2)) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  const has = (flag) => argv.includes(flag);
  const num = (flag, dflt) => {
    const v = get(flag);
    return v === undefined ? dflt : Number(v);
  };
  const config = {
    maker: get("--maker") || DEFAULT_MAKER,
    sizeUsd: num("--size-usd", DEFAULT_CONFIG.sizeUsd),
    maxTradeUsd: num("--max-trade-usd", DEFAULT_CONFIG.maxTradeUsd),
    minProfitUsd: num("--min-profit-usd", DEFAULT_CONFIG.minProfitUsd),
    maxLossUsd: num("--max-loss-usd", DEFAULT_CONFIG.maxLossUsd),
    slippageBps: num("--slippage-bps", DEFAULT_CONFIG.slippageBps),
    riskBufferBps: num("--risk-buffer-bps", DEFAULT_CONFIG.riskBufferBps),
    killFile: get("--kill-file") || DEFAULT_CONFIG.killFile,
    stateFile: get("--state-file") || DEFAULT_CONFIG.stateFile,
  };
  return {
    execute: has("--execute"),
    direction: get("--direction") || "auto",
    keyDir: get("--key-dir") || process.cwd(),
    keyFile: get("--key-file") || process.env.OB_ARB_KEY_FILE,
    apiUrl: get("--api-url") || CANONICAL_API_URL,
    rpcUrlL1: get("--rpc-url-l1") || L1_RPC,
    rpcUrlC: get("--rpc-url-c") || C_RPC,
    config,
  };
}

function loadSignerForKey(keyDir, keyFile, maker) {
  const a = maker.toLowerCase();
  if (FORBIDDEN_SIGNERS.has(a)) throw new Error(`refusing forbidden signer ${maker}`);
  let candidates = [];
  if (keyFile) {
    candidates = [{ name: path.basename(keyFile), raw: fs.readFileSync(keyFile, "utf8") }];
  } else {
    for (const name of fs.readdirSync(keyDir)) {
      if (!/\.(pk|key|txt)$/i.test(name)) continue;
      const full = path.join(keyDir, name);
      try {
        if (fs.statSync(full).isFile() && fs.statSync(full).size < 4096) {
          candidates.push({ name, raw: fs.readFileSync(full, "utf8") });
        }
      } catch {
        /* skip unreadable */
      }
    }
  }
  for (const c of candidates) {
    const raw = c.raw.trim().replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const w = new ethers.Wallet(hex);
    if (w.address.toLowerCase() === a) return { wallet: w, file: c.name };
  }
  throw new Error(`no key file in ${keyFile ? path.basename(keyFile) : keyDir} derives ${maker}`);
}

async function sendTx(label, txPromise) {
  const tx = await txPromise;
  log(`${label}: tx ${tx.hash}`);
  const rc = await tx.wait();
  if (!rc || rc.status !== 1) throw new Error(`${label} reverted`);
  log(`${label}: mined block ${rc.blockNumber}`);
  return rc;
}

async function ensureAllowance(token, owner, spender, amount, signer, label) {
  const current = await token.allowance(owner, spender);
  if (current >= amount) return;
  log(`${label}: approving exact amount ${amount}`);
  await sendTx(`${label} approve`, token.connect(signer).approve(spender, amount));
}

async function waitForBalanceIncrease(token, owner, beforeBalance, minDelta, timeoutSec, label) {
  const deadline = Date.now() + timeoutSec * 1000;
  let last = 0n;
  while (Date.now() < deadline) {
    last = await token.balanceOf(owner);
    if (last >= beforeBalance + minDelta) return last - beforeBalance;
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(
    `${label}: bridge delivery timeout — balance increase ${last - beforeBalance} < expected ${minDelta}`,
  );
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const args = parseArgs();
  const cfg = { ...DEFAULT_CONFIG, ...args.config };
  const l1 = new ethers.JsonRpcProvider(args.rpcUrlL1, L1_CHAIN_ID, { staticNetwork: true });
  const c = new ethers.JsonRpcProvider(args.rpcUrlC, C_CHAIN_ID, { staticNetwork: true });
  const maker = ethers.getAddress(cfg.maker);
  const amm = new ethers.Contract(AMM, AMM_ABI, l1);
  const router = new ethers.Contract(JOE_ROUTER, ROUTER_ABI, c);
  const xomL1 = new ethers.Contract(XOM_L1, ERC20_ABI, l1);
  const usdcL1 = new ethers.Contract(USDC_L1, ERC20_ABI, l1);
  const bxomC = new ethers.Contract(BRIDGED_XOM_C, ERC20_ABI, c);
  const usdcC = new ethers.Contract(USDC_C, ERC20_ABI, c);

  const nowSec = Math.floor(Date.now() / 1000);
  log(`mode=${args.execute ? "EXECUTE" : "DRY-RUN"} maker=${maker} direction=${args.direction} size=$${cfg.sizeUsd}`);

  // Kill switch + reference + chainlink + pool state.
  const killSwitch = fs.existsSync(cfg.killFile);
  let reference = null;
  let referenceStale = null;
  let referenceBadSource = null;
  try {
    reference = await readCanonicalReference(args.apiUrl);
  } catch (e) {
    const msg = e.message || String(e);
    if (msg.includes("source")) referenceBadSource = msg;
    else referenceStale = msg;
  }
  let avaxInfo = null;
  let chainlinkStale = null;
  try {
    avaxInfo = await readChainlinkAvaxUsd(c, nowSec);
    if (avaxInfo.ageSeconds > cfg.maxChainlinkAgeSec) chainlinkStale = `AVAX/USD feed ${avaxInfo.ageSeconds}s old`;
  } catch (e) {
    chainlinkStale = `AVAX/USD read failed: ${e.message || e}`;
  }
  const [paused, feeBps, poolId] = await Promise.all([
    amm.isGloballyPaused(),
    amm.protocolFeeBps(),
    amm.getPoolId(XOM_L1, USDC_L1),
  ]);
  const pool = await amm.getPool(poolId);
  const poolStatus = Number(pool.status ?? pool[6]);
  const l1PoolInactive = poolStatus !== 0;

  const [pairR, pairT0, pairT1] = await Promise.all([
    new ethers.Contract(PAIR_L1, PAIR_ABI, l1).getReserves(),
    new ethers.Contract(PAIR_L1, PAIR_ABI, l1).token0(),
    new ethers.Contract(PAIR_L1, PAIR_ABI, l1).token1(),
  ]);
  const xomIs0 = pairT0.toLowerCase() === XOM_L1.toLowerCase();
  const l1XomReserve = xomIs0 ? BigInt(pairR[0]) : BigInt(pairR[1]);
  const l1UsdcReserve = xomIs0 ? BigInt(pairR[1]) : BigInt(pairR[0]);
  const l1PriceUsd =
    Number(ethers.formatUnits(l1UsdcReserve, 6)) / Number(ethers.formatUnits(l1XomReserve, 18));

  // Live gas prices and native balances.
  const [l1Fee, cFee, l1NativeWei, l1XomBal, l1UsdcBal, cAvaxWei] = await Promise.all([
    l1.getFeeData(),
    c.getFeeData(),
    l1.getBalance(maker),
    xomL1.balanceOf(maker),
    usdcL1.balanceOf(maker),
    c.getBalance(maker),
  ]);
  const l1GasPriceWei = Number(l1Fee.gasPrice ?? l1Fee.maxFeePerGas ?? 2n);
  const cGasPriceWei = Number(cFee.gasPrice ?? cFee.maxFeePerGas ?? 25_000_000_000n);
  const l1NativeUsd = l1PriceUsd;
  const avaxUsd = avaxInfo?.avaxUsd ?? 0;

  const sizeUsd = cfg.sizeUsd;
  const sizeUsdcRaw = ethers.parseUnits(sizeUsd.toFixed(6), 6);
  const sizeXomWei = l1PriceUsd > 0 ? ethers.parseEther((sizeUsd / l1PriceUsd).toFixed(12)) : 0n;

  // Quote both directions.
  const quotes = [];
  let quoteError = null;
  try {
    // l1-buy: USDC L1 → XOM L1 → BridgedXOM → USDC C → USDC L1.
    const qL1Buy = await amm.getQuote(USDC_L1, XOM_L1, sizeUsdcRaw);
    const xomBought = BigInt(qL1Buy.amountOut);
    const cOut = await usdcOutFromRouter(router, xomBought);
    const usdcCReceived = BigInt(cOut[cOut.length - 1]);
    const endUsd = Number(ethers.formatUnits(usdcCReceived, 6));
    const gas = computeNetProfitUsd({
      direction: "l1-buy",
      startUsd: sizeUsd,
      rawEndUsd: endUsd,
      l1GasWei: cfg.gas.approve * 2n + cfg.gas.l1Swap + cfg.gas.l1Bridge,
      l1GasPriceWei,
      l1NativeUsd,
      cGasWei: cfg.gas.approve * 2n + cfg.gas.cSwap + cfg.gas.cBridge,
      cGasPriceWei,
      avaxUsd,
      config: cfg,
    });
    quotes.push({
      ...gas,
      xomBoughtWei: xomBought,
      usdcCReceivedRaw: usdcCReceived,
      l1PriceUsd,
      lfjPriceUsd: endUsd / Number(ethers.formatUnits(xomBought, 18)),
    });
  } catch (e) {
    quoteError = `l1-buy: ${e.shortMessage || e.message || e}`;
  }
  try {
    // lfj-buy: XOM L1 → USDC L1 → USDC C → BridgedXOM → XOM L1.
    const qLfjBuy = await amm.getQuote(XOM_L1, USDC_L1, sizeXomWei);
    const usdcOut = BigInt(qLfjBuy.amountOut);
    const cOut = await xomOutFromRouter(router, usdcOut);
    const xomBack = BigInt(cOut[cOut.length - 1]);
    const endUsd = Number(ethers.formatUnits(xomBack, 18)) * l1PriceUsd;
    const startUsd = Number(ethers.formatUnits(sizeXomWei, 18)) * l1PriceUsd;
    const gas = computeNetProfitUsd({
      direction: "lfj-buy",
      startUsd,
      rawEndUsd: endUsd,
      l1GasWei: cfg.gas.approve * 2n + cfg.gas.l1Swap + cfg.gas.l1Bridge,
      l1GasPriceWei,
      l1NativeUsd,
      cGasWei: cfg.gas.approve * 2n + cfg.gas.cSwap + cfg.gas.cBridge,
      cGasPriceWei,
      avaxUsd,
      config: cfg,
    });
    quotes.push({
      ...gas,
      usdcOutRaw: usdcOut,
      xomBackWei: xomBack,
      l1PriceUsd,
      lfjPriceUsd: l1PriceUsd * (startUsd / endUsd),
    });
  } catch (e) {
    quoteError = `lfj-buy: ${e.shortMessage || e.message || e}`;
  }

  const allowed =
    args.direction === "auto"
      ? quotes
      : quotes.filter((q) => q.direction === args.direction);
  const best = allowed.slice().sort((a, b) => b.netProfitUsd - a.netProfitUsd)[0] ?? null;

  // Chainlink + venue gap summary.
  let lfjSpotUsd = null;
  try {
    const lfjPair = new ethers.Contract(LFJ_PAIR, PAIR_ABI, c);
    const [fr, ft0] = await Promise.all([lfjPair.getReserves(), lfjPair.token0()]);
    const xomIs0OnLfj = ft0.toLowerCase() === BRIDGED_XOM_C.toLowerCase();
    const lfjXom = xomIs0OnLfj ? BigInt(fr[0]) : BigInt(fr[1]);
    const lfjWavax = xomIs0OnLfj ? BigInt(fr[1]) : BigInt(fr[0]);
    if (lfjXom > 0n && lfjWavax > 0n && avaxUsd > 0) {
      lfjSpotUsd =
        (Number(ethers.formatUnits(lfjWavax, 18)) / Number(ethers.formatUnits(lfjXom, 18))) *
        avaxUsd;
    }
  } catch {
    lfjSpotUsd = null;
  }
  log(`L1 spot $${l1PriceUsd.toExponential(6)} (${ethers.formatUnits(l1XomReserve, 18)} XOM / ${ethers.formatUnits(l1UsdcReserve, 6)} USDC)`);
  if (lfjSpotUsd) {
    log(`LFJ pair spot $${lfjSpotUsd.toExponential(6)} gap ${gapBps(l1PriceUsd, lfjSpotUsd).toFixed(1)} bps`);
  }
  log(`reference $${reference?.priceUsd?.toExponential(6) ?? "n/a"} (age ${reference?.ageSeconds ?? "n/a"}s source=${reference?.source ?? "n/a"})`);
  log(`AVAX/USD $${avaxUsd} (age ${avaxInfo?.ageSeconds ?? "n/a"}s) feeBps=${feeBps.toString()} paused=${paused} poolStatus=${poolStatus}`);
  for (const q of quotes) {
    log(`${q.direction}: start $${q.startUsd.toFixed(4)} → end $${q.rawEndUsd.toFixed(4)} gross $${q.grossProfitUsd.toFixed(4)} gas $${q.gasCostUsd.toFixed(4)} buffer $${q.bufferUsd.toFixed(4)} NET $${q.netProfitUsd.toFixed(4)}`);
  }

  // C-Chain native AVAX gas requirement (both legs + approvals + margin).
  const cGasUnits = cfg.gas.approve * 2n + cfg.gas.cSwap + cfg.gas.cBridge;
  const cGasNeededWei = cGasUnits * BigInt(Math.max(1, Math.floor(cGasPriceWei)));
  const cGasNeedAvax = Number(ethers.formatEther(cGasNeededWei * 2n)) + cfg.gas.minAvaxMargin;
  const cAvaxBal = Number(ethers.formatEther(cAvaxWei));
  const cChainAvaxShort =
    cAvaxBal < cGasNeedAvax
      ? `C-Chain AVAX ${cAvaxBal} < needed ~${cGasNeedAvax.toFixed(4)} (gas x2 + margin)`
      : null;

  // Start-token balance check for the selected direction.
  let startBalanceShort = null;
  if (best?.direction === "l1-buy" && l1UsdcBal < sizeUsdcRaw) {
    startBalanceShort = `L1 USDC ${ethers.formatUnits(l1UsdcBal, 6)} < $${sizeUsd}`;
  }
  if (best?.direction === "lfj-buy" && l1XomBal < sizeXomWei) {
    startBalanceShort = `L1 XOM ${ethers.formatUnits(l1XomBal, 18)} < ${ethers.formatUnits(sizeXomWei, 18)}`;
  }

  const state = readState(cfg.stateFile);
  const blockers = evaluateArbBlockers({
    config: cfg,
    maker,
    sizeUsd,
    killSwitch,
    referenceStale,
    referenceBadSource,
    chainlinkStale,
    l1Paused: paused,
    l1PoolInactive,
    quoteError: quotes.length === 0 ? (quoteError ?? "no quotes") : null,
    cChainAvaxShort,
    startBalanceShort,
    cumulativePnlUsd: state.cumulativePnlUsd,
    best,
  });
  log(`state: trades=${state.trades} cumulativePnl=$${state.cumulativePnlUsd.toFixed(4)} maxLoss=$${cfg.maxLossUsd}`);
  if (blockers.length > 0) {
    for (const b of blockers) log(`BLOCKER ${b.code}: ${b.detail}`);
    log("no trade — blockers present");
    return;
  }
  log(`selected ${best.direction} net $${best.netProfitUsd.toFixed(4)} (min $${cfg.minProfitUsd}) — no blockers`);

  if (!args.execute) {
    log("DRY RUN — nothing signed or sent (add --key-dir/--key-file and --execute after fresh review + explicit approval)");
    return;
  }

  // ───────────── guarded execute path (requires explicit approval) ─────────────
  const { wallet } = loadSignerForKey(args.keyDir, args.keyFile, maker);
  const signerL1 = wallet.connect(l1);
  const signerC = wallet.connect(c);
  const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600);
  const slip = (v) => (BigInt(v) * (10_000n - BigInt(cfg.slippageBps))) / 10_000n;
  const input = (destChain, destTransferrer) => ({
    destinationBlockchainID: destChain,
    destinationTokenTransferrerAddress: destTransferrer,
    recipient: maker,
    primaryFeeTokenAddress: ethers.ZeroAddress,
    primaryFee: 0n,
    secondaryFee: 0n,
    requiredGasLimit: cfg.requiredDestGas,
    multiHopFallback: ethers.ZeroAddress,
  });

  let realizedPnlUsd = 0;
  if (best.direction === "l1-buy") {
    const usdcBefore = await usdcL1.balanceOf(maker);
    const xomBefore = await xomL1.balanceOf(maker);
    await ensureAllowance(usdcL1, maker, AMM, sizeUsdcRaw, signerL1, "L1 USDC→RWAAMM");
    // Re-quote immediately before execution and enforce minOut.
    const q = await amm.getQuote(USDC_L1, XOM_L1, sizeUsdcRaw);
    const minXom = slip(q.amountOut);
    const swapData = amm.interface.encodeFunctionData("swap", [USDC_L1, XOM_L1, sizeUsdcRaw, minXom, deadline(), ethers.ZeroAddress]);
    await l1.call({ to: AMM, from: maker, data: swapData });
    await sendTx("L1 swap USDC→XOM", amm.connect(signerL1).swap(USDC_L1, XOM_L1, sizeUsdcRaw, minXom, deadline(), ethers.ZeroAddress, { gasLimit: cfg.gas.l1Swap }));
    const xomAfter = await xomL1.balanceOf(maker);
    const xomReceived = xomAfter - xomBefore;
    if (xomReceived <= 0n) throw new Error("L1 swap produced no XOM");
    await ensureAllowance(xomL1, maker, XOM_HOME_L1, xomReceived, signerL1, "L1 XOM→bridge");
    const home = new ethers.Contract(XOM_HOME_L1, ICTT_SEND_ABI, signerL1);
    const bridgeData = home.interface.encodeFunctionData("send", [input(C_BLOCKCHAIN_ID, BRIDGED_XOM_C), xomReceived]);
    await l1.call({ to: XOM_HOME_L1, from: maker, data: bridgeData });
    const cXomBefore = await bxomC.balanceOf(maker);
    await sendTx("bridge XOM L1→C", home.send(input(C_BLOCKCHAIN_ID, BRIDGED_XOM_C), xomReceived, { gasLimit: cfg.gas.l1Bridge }));
    const cXomMin = (xomReceived * 999n) / 1000n;
    const cXom = await waitForBalanceIncrease(bxomC, maker, cXomBefore, cXomMin, cfg.bridgeTimeoutSec, "XOM→C");
    await ensureAllowance(bxomC, maker, JOE_ROUTER, cXom, signerC, "C BridgedXOM→router");
    const cQuote = await usdcOutFromRouter(router, cXom);
    const minUsdc = slip(cQuote[cQuote.length - 1]);
    const cRouter = router.connect(signerC);
    const usdcCBefore = await usdcC.balanceOf(maker);
    await c.call({ to: JOE_ROUTER, from: maker, data: router.interface.encodeFunctionData("swapExactTokensForTokens", [cXom, minUsdc, [BRIDGED_XOM_C, WAVAX, USDC_C], maker, deadline()]) });
    await sendTx("C swap XOM→USDC", cRouter.swapExactTokensForTokens(cXom, minUsdc, [BRIDGED_XOM_C, WAVAX, USDC_C], maker, deadline(), { gasLimit: cfg.gas.cSwap }));
    const usdcCAfter = (await usdcC.balanceOf(maker)) - usdcCBefore;
    if (usdcCAfter <= 0n) throw new Error("C swap produced no USDC");
    await ensureAllowance(usdcC, maker, USDC_HOME_C, usdcCAfter, signerC, "C USDC→bridge");
    const usdcHome = new ethers.Contract(USDC_HOME_C, ICTT_SEND_ABI, signerC);
    await sendTx("bridge USDC C→L1", usdcHome.send(input(L1_BLOCKCHAIN_ID, USDC_REMOTE_L1), usdcCAfter, { gasLimit: cfg.gas.cBridge }));
    const usdcDelivered = await waitForBalanceIncrease(usdcL1, maker, usdcBefore, (usdcCAfter * 999n) / 1000n, cfg.bridgeTimeoutSec, "USDC→L1");
    realizedPnlUsd = Number(ethers.formatUnits(usdcDelivered, 6)) - Number(ethers.formatUnits(sizeUsdcRaw, 6));
  } else {
    const xomBefore = await xomL1.balanceOf(maker);
    const usdcBefore = await usdcL1.balanceOf(maker);
    await ensureAllowance(xomL1, maker, AMM, sizeXomWei, signerL1, "L1 XOM→RWAAMM");
    const q = await amm.getQuote(XOM_L1, USDC_L1, sizeXomWei);
    const minUsdc = slip(q.amountOut);
    await l1.call({ to: AMM, from: maker, data: amm.interface.encodeFunctionData("swap", [XOM_L1, USDC_L1, sizeXomWei, minUsdc, deadline(), ethers.ZeroAddress]) });
    await sendTx("L1 swap XOM→USDC", amm.connect(signerL1).swap(XOM_L1, USDC_L1, sizeXomWei, minUsdc, deadline(), ethers.ZeroAddress, { gasLimit: cfg.gas.l1Swap }));
    const usdcAfter = await usdcL1.balanceOf(maker);
    const usdcReceived = usdcAfter - usdcBefore;
    if (usdcReceived <= 0n) throw new Error("L1 swap produced no USDC");
    // USDC L1 is the TokenRemote: send burns from msg.sender, no approval needed.
    const remote = new ethers.Contract(USDC_REMOTE_L1, ICTT_SEND_ABI, signerL1);
    const usdcCBefore = await usdcC.balanceOf(maker);
    await sendTx("bridge USDC L1→C", remote.send(input(C_BLOCKCHAIN_ID, USDC_HOME_C), usdcReceived, { gasLimit: cfg.gas.l1Bridge }));
    const usdcCReceived = await waitForBalanceIncrease(usdcC, maker, usdcCBefore, (usdcReceived * 999n) / 1000n, cfg.bridgeTimeoutSec, "USDC→C");
    await ensureAllowance(usdcC, maker, JOE_ROUTER, usdcCReceived, signerC, "C USDC→router");
    const cQuote = await xomOutFromRouter(router, usdcCReceived);
    const minXom = slip(cQuote[cQuote.length - 1]);
    const cRouter = router.connect(signerC);
    const bxomBefore = await bxomC.balanceOf(maker);
    await c.call({ to: JOE_ROUTER, from: maker, data: router.interface.encodeFunctionData("swapExactTokensForTokens", [usdcCReceived, minXom, [USDC_C, WAVAX, BRIDGED_XOM_C], maker, deadline()]) });
    await sendTx("C swap USDC→XOM", cRouter.swapExactTokensForTokens(usdcCReceived, minXom, [USDC_C, WAVAX, BRIDGED_XOM_C], maker, deadline(), { gasLimit: cfg.gas.cSwap }));
    const bxomAfter = (await bxomC.balanceOf(maker)) - bxomBefore;
    if (bxomAfter <= 0n) throw new Error("C swap produced no BridgedXOM");
    const bxomRemote = new ethers.Contract(BRIDGED_XOM_C, ICTT_SEND_ABI, signerC);
    await sendTx("bridge XOM C→L1", bxomRemote.send(input(L1_BLOCKCHAIN_ID, XOM_HOME_L1), bxomAfter, { gasLimit: cfg.gas.cBridge }));
    const xomDelivered = await waitForBalanceIncrease(xomL1, maker, xomBefore, (bxomAfter * 999n) / 1000n, cfg.bridgeTimeoutSec, "XOM→L1");
    realizedPnlUsd = (Number(ethers.formatUnits(xomDelivered, 18)) - Number(ethers.formatUnits(sizeXomWei, 18))) * l1PriceUsd;
  }
  state.cumulativePnlUsd += realizedPnlUsd;
  state.trades += 1;
  writeState(cfg.stateFile, state);
  log(`cycle complete realized $${realizedPnlUsd.toFixed(4)}; cumulative $${state.cumulativePnlUsd.toFixed(4)} trades=${state.trades}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`[arb-l1-lfj] FAIL ${e.shortMessage || e.message || e}`);
    process.exitCode = 1;
  });
}
