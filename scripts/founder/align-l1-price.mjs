#!/usr/bin/env node
/**
 * align-l1-price.mjs — RETIRED as a recurring price-alignment subsidy
 * (founder decision 2026-12-20). The canonical XOM reference now follows the
 * OmniCoin L1 XOM/USDC pair's 30-minute TWAP; --execute is refused on purpose.
 * Dry-run output is kept for historical reference only.
 *
 * align-l1-price.mjs — one-way USDC -> XOM swap on the L1 RWAAMM to move the
 * thin XOM/USDC AMM price up toward the live public reference. Personal funds
 * only (default maker: rick 0xEFc0…873A). Dry run by default; --execute signs.
 *
 * WHY THIS EXISTS
 * The L1 XOM/USDC pair 0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5 sits below
 * the LFJ/Chainlink reference (gap > 4,500 bps). The personal CLOB market-maker
 * refuses to quote while that gap exceeds 500 bps, so this swap is the alignment
 * step before the pilot can start. It spends only personal USDC and sends the
 * XOM to the same personal wallet.
 *
 * WHAT IT DOES
 *   1. reads the live RWAAMM quote for the exact USDC amount;
 *   2. computes amountOutMin from the quote and --slippage-bps (default 100);
 *   3. if the USDC allowance to RWAAMM is short, approves exactly the amount;
 *   4. simulates swap(...) via eth_call before sending;
 *   5. sends swap(USDC, XOM, amountIn, amountOutMin, deadline, address(0))
 *      (onBehalfOf MUST be zero for a direct EOA call; RWAAMM reverts
 *      UnauthorizedOnBehalfOf if a non-trusted caller passes itself);
 *   6. verifies the receipt, the balance deltas and the post-swap L1 price.
 *
 * RUN (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node align-l1-price.mjs
 *       -> dry run: prints quote, minOut, balances, allowances, planned calls
 *   node align-l1-price.mjs --execute
 *       -> approves (if needed), swaps, prints tx hashes and post-swap price
 *
 * Options:
 *   --key-dir <dir>      folder of .pk files; signer is found by derived address
 *                        (default: current directory; file names are ignored)
 *   --maker <address>    expected signer (default: rick 0xEFc0…873A)
 *   --amount-usdc <n>    USDC to spend (default 43.5318; at the 2026-12-20
 *                        17:27 UTC reserves this lands the AMM at the live
 *                        reference. Re-run the dry run and read the projected
 *                        post-swap gap before executing — 69.046366 USDC now
 *                        overshoots the reference by ~2,059 bps.)
 *   --slippage-bps <n>   max slippage from live quote (default 100 = 1%)
 *   --deadline-secs <n>  tx deadline from now (default 600)
 *
 * The key is read only when --execute is passed and is never printed.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const AMM = "0xDca3809D05c9F00A18E60c2e1D6e113F91969748";
const PAIR = "0xc2aab143574099d7420A7a4cE4dc6c91a2a0fDf5";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const USDC = "0x81f4072fcca24d373ffcb34c248995dfc6c1219c";
const DEFAULT_MAKER = "0xEFc0015487b4fF046981bB427553496d14D0873A";
const ZERO = "0x0000000000000000000000000000000000000000";
const FORBIDDEN = new Set([
  "0x021868f2e3d49c059ef52b539aaa933b437e0321", // compromised old deployer
  "0x5169ce023c76f516710395bdad053d935c054aa2", // protocol treasury
  "0x68d002bb315e8310c1344eea707f9c36ddc33e1e", // cold successor
  "0x4f78386ca05e333639151fe0508b21d893cad222", // timelock
]);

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
  "event Swap(address indexed user,address indexed tokenIn,address indexed tokenOut,uint256 amountIn,uint256 amountOut,uint256 fee)",
];

const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
}
function has(name) { return argv.includes(name); }
function log(msg) { console.log(`[align-l1] ${msg}`); }

function findKeyForAddress(keyDir, wanted) {
  for (const name of fs.readdirSync(keyDir)) {
    if (!name.toLowerCase().endsWith(".pk")) continue;
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim().replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const w = new ethers.Wallet(hex);
    if (w.address.toLowerCase() === wanted.toLowerCase()) return { wallet: w, file: name };
  }
  return null;
}

function makeWallet(keyDir, maker) {
  const a = maker.toLowerCase();
  if (FORBIDDEN.has(a)) throw new Error(`refusing forbidden signer ${maker}`);
  const found = findKeyForAddress(keyDir, maker);
  if (!found) throw new Error(`no .pk in ${keyDir} derives ${maker}`);
  log(`signer loaded from ${found.file} for ${found.wallet.address} (key not printed)`);
  return found.wallet;
}

async function fetchReference() {
  try {
    const resp = await fetch("https://api.omnibazaar.com/api/v1/prices/latest/XOM");
    if (!resp.ok) return null;
    const body = await resp.json();
    const p = Number(body?.priceUSD);
    return Number.isFinite(p) && p > 0 ? { priceUsd: p, updatedAt: body.updatedAt ?? null } : null;
  } catch {
    return null;
  }
}

async function freshNonce(provider, address) {
  const hex = await provider.send("eth_getTransactionCount", [address, "pending"]);
  return Number(BigInt(hex));
}

async function main() {
  const execute = has("--execute");
  if (execute) {
    throw new Error(
      "RETIRED as a recurring price-alignment subsidy (founder decision 2026-12-20): " +
        "the canonical XOM reference now follows the L1 XOM/USDC 30-minute TWAP. " +
        "Do not run alignment swaps; dry-run remains read-only.",
    );
  }
  const keyDir = arg("--key-dir", process.cwd());
  const maker = arg("--maker", DEFAULT_MAKER);
  if (!/^0x[0-9a-fA-F]{40}$/.test(maker)) throw new Error(`invalid --maker ${maker}`);
  const amountUsdc = ethers.parseUnits(arg("--amount-usdc", "43.5318"), 6);
  const slippageBps = BigInt(arg("--slippage-bps", "100"));
  const deadlineSecs = Number(arg("--deadline-secs", "600"));
  if (slippageBps < 0n || slippageBps > 1000n) throw new Error("--slippage-bps must be between 0 and 1000");
  if (!Number.isInteger(deadlineSecs) || deadlineSecs < 60) throw new Error("--deadline-secs must be >= 60");

  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(CHAIN_ID)) throw new Error(`wrong chain: expected ${CHAIN_ID}, got ${net.chainId}`);
  const block = await provider.getBlock("latest");
  const blockNow = await provider.getBlockNumber();
  log(`chain ${CHAIN_ID} block ${blockNow} at ${new Date(block.timestamp * 1000).toISOString()}`);
  log(`mode ${execute ? "EXECUTE" : "DRY-RUN"} maker ${maker}`);

  const amm = new ethers.Contract(AMM, AMM_ABI, provider);
  const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);
  const xom = new ethers.Contract(XOM, ERC20_ABI, provider);

  const [paused, feeBps, poolId, quote] = await Promise.all([
    amm.isGloballyPaused(),
    amm.protocolFeeBps(),
    amm.getPoolId(XOM, USDC),
    amm.getQuote(USDC, XOM, amountUsdc),
  ]);
  if (paused) throw new Error("RWAAMM is globally paused — refusing to swap");
  const pool = await amm.getPool(poolId);
  const poolStatus = Number(pool.status ?? pool[6]);
  if (poolStatus !== 0) throw new Error(`XOM/USDC pool status ${poolStatus} (expected 0 ACTIVE)`);

  const [balUsdc, balXom, allowUsdc, pairXom, pairUsdc, ref] = await Promise.all([
    usdc.balanceOf(maker),
    xom.balanceOf(maker),
    usdc.allowance(maker, AMM),
    xom.balanceOf(PAIR),
    usdc.balanceOf(PAIR),
    fetchReference(),
  ]);

  const quoteOut = BigInt(quote.amountOut);
  const minOut = (quoteOut * (10000n - slippageBps)) / 10000n;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSecs);

  log(`AMM protocolFeeBps=${feeBps.toString()} globallyPaused=${paused} poolStatus=${poolStatus}`);
  log(`reserves before: ${ethers.formatUnits(pairXom, 18)} XOM / ${ethers.formatUnits(pairUsdc, 6)} USDC = $${(Number(ethers.formatUnits(pairUsdc, 6)) / Number(ethers.formatUnits(pairXom, 18))).toExponential(6)}`);
  if (ref) log(`reference API: $${ref.priceUsd.toExponential(6)} (updated ${ref.updatedAt})`);
  log(`amountIn: ${ethers.formatUnits(amountUsdc, 6)} USDC`);
  log(`quote: ${ethers.formatUnits(quoteOut, 18)} XOM (protocolFee ${ethers.formatUnits(quote.protocolFee, 6)} USDC, priceImpact ${quote.priceImpact} bps)`);
  let projectedGapBps = null;
  if (pairXom > quoteOut && pairUsdc > 0n) {
    const postXom = Number(ethers.formatUnits(pairXom - quoteOut, 18));
    const postUsdc = Number(ethers.formatUnits(pairUsdc + amountUsdc - quote.protocolFee, 6));
    const postPrice = postUsdc / postXom;
    projectedGapBps = ref ? Math.round(Math.abs((postPrice - ref.priceUsd) / ref.priceUsd) * 10000) : null;
    log(`projected post-swap price: $${postPrice.toExponential(6)}${projectedGapBps !== null ? ` (gap vs reference ${projectedGapBps} bps; bot gate 500 bps)` : ""}`);
  }
  if (execute && projectedGapBps !== null && projectedGapBps > 500) {
    throw new Error(`projected post-swap gap ${projectedGapBps} bps exceeds the 500 bps gate — re-run the dry run and adjust --amount-usdc`);
  }
  log(`minOut: ${ethers.formatUnits(minOut, 18)} XOM (slippage ${slippageBps} bps)`);
  log(`deadline: ${new Date(Number(deadline) * 1000).toISOString()}`);
  log(`maker balances: ${ethers.formatUnits(balUsdc, 6)} USDC, ${ethers.formatUnits(balXom, 18)} XOM, native ${ethers.formatEther(await provider.getBalance(maker))} XOM`);
  log(`USDC allowance to AMM: ${ethers.formatUnits(allowUsdc, 6)}`);

  if (balUsdc < amountUsdc) {
    throw new Error(`insufficient USDC: have ${ethers.formatUnits(balUsdc, 6)}, need ${ethers.formatUnits(amountUsdc, 6)}`);
  }

  const approveNeeded = allowUsdc < amountUsdc;
  const swapData = amm.interface.encodeFunctionData("swap", [
    USDC, XOM, amountUsdc, minOut, deadline, ZERO,
  ]);
  log(`swap uses onBehalfOf=${ZERO} (direct EOA call)`);
  log(`swap calldata selector ${swapData.slice(0, 10)} length ${(swapData.length - 2) / 2} bytes`);

  // Verify the approve call encodes and would succeed from the maker.
  const approveData = usdc.interface.encodeFunctionData("approve", [AMM, amountUsdc]);
  if (approveNeeded) {
    const approveSim = await provider.call({ from: maker, to: USDC, data: approveData });
    log(`approve(${AMM}, ${ethers.formatUnits(amountUsdc, 6)}) eth_call OK: ${approveSim}`);
  }

  // Simulate the swap only when the current allowance already covers it;
  // otherwise the real approval in --execute makes the next simulation valid.
  let simulatedOut = null;
  if (!approveNeeded) {
    const sim = await provider.call({ from: maker, to: AMM, data: swapData });
    const decoded = amm.interface.decodeFunctionResult("swap", sim);
    const result = decoded[0];
    simulatedOut = BigInt(result.amountOut ?? result[1]);
    log(`swap eth_call simulation OK: amountOut ${ethers.formatUnits(simulatedOut, 18)} XOM`);
    if (simulatedOut < minOut) throw new Error("simulated amountOut below minOut");
  } else {
    log("swap simulation deferred: USDC approval must land first (--execute does approve then simulate)");
  }

  if (!execute) {
    if (approveNeeded) log(`DRY-RUN would approve ${ethers.formatUnits(amountUsdc, 6)} USDC to ${AMM}`);
    log("DRY-RUN would send swap(USDC, XOM, amountIn, amountOutMin, deadline, 0)");
    log("DRY-RUN complete — nothing was signed, approved, or sent.");
    return;
  }

  const wallet = makeWallet(keyDir, maker).connect(provider);
  log(`signer verified: ${wallet.address}`);

  if (approveNeeded) {
    const nonce = await freshNonce(provider, maker);
    const tx = await usdc.connect(wallet).approve(AMM, amountUsdc, { gasPrice: 2n, nonce });
    log(`USDC approve tx ${tx.hash}`);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error("USDC approve reverted");
    log(`USDC approve confirmed in block ${receipt.blockNumber}`);
    const nowAllow = await usdc.allowance(maker, AMM);
    if (nowAllow < amountUsdc) throw new Error(`allowance still short after approve: ${ethers.formatUnits(nowAllow, 6)}`);
    log(`USDC allowance now ${ethers.formatUnits(nowAllow, 6)}`);
  }

  // Simulate again after approval, immediately before sending.
  const sim = await provider.call({ from: maker, to: AMM, data: swapData });
  const decoded = amm.interface.decodeFunctionResult("swap", sim);
  const result = decoded[0];
  const expectedOut = BigInt(result.amountOut ?? result[1]);
  if (expectedOut < minOut) throw new Error("post-approval simulation below minOut — refusing to send");
  log(`simulation OK: expected ${ethers.formatUnits(expectedOut, 18)} XOM`);

  const nonce = await freshNonce(provider, maker);
  const tx = await amm.connect(wallet).swap(USDC, XOM, amountUsdc, minOut, deadline, ZERO, { gasPrice: 2n, nonce });
  log(`swap tx ${tx.hash}`);
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error(`swap tx ${tx.hash} reverted`);
  log(`swap confirmed in block ${receipt.blockNumber} gasUsed ${receipt.gasUsed}`);

  const [afterUsdc, afterXom, afterPairXom, afterPairUsdc] = await Promise.all([
    usdc.balanceOf(maker), xom.balanceOf(maker), xom.balanceOf(PAIR), usdc.balanceOf(PAIR),
  ]);
  const spent = balUsdc - afterUsdc;
  const received = afterXom - balXom;
  log(`maker USDC spent: ${ethers.formatUnits(spent, 6)} (now ${ethers.formatUnits(afterUsdc, 6)})`);
  log(`maker XOM received: ${ethers.formatUnits(received, 18)} (now ${ethers.formatUnits(afterXom, 18)})`);
  log(`reserves after: ${ethers.formatUnits(afterPairXom, 18)} XOM / ${ethers.formatUnits(afterPairUsdc, 6)} USDC`);
  const postPrice = Number(ethers.formatUnits(afterPairUsdc, 6)) / Number(ethers.formatUnits(afterPairXom, 18));
  log(`L1 AMM price after: $${postPrice.toExponential(6)}`);
  const refAfter = await fetchReference();
  if (refAfter) {
    const gap = Math.abs(refAfter.priceUsd - postPrice) / refAfter.priceUsd * 10000;
    log(`reference after: $${refAfter.priceUsd.toExponential(6)}; L1/reference gap ${gap.toFixed(0)} bps`);
  }
  if (received !== expectedOut) log(`WARN: received ${received} vs simulated ${expectedOut}`);
  log("DONE.");
}

main().catch((err) => {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
