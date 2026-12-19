#!/usr/bin/env node
/**
 * approve-clob-pilot.mjs — approve the personal CLOB market-maker pilot's hard
 * caps to DEXSettlement: 2,500,000 XOM and 125 USDC. Personal wallet only
 * (default maker: rick 0xEFc0…873A). Dry run by default; --execute signs.
 *
 * This is the approval step for the personal pilot documented in
 * tasks/liquidity-v2/PERSONAL_MARKET_MAKER_DISCLOSURE.md. It approves exactly
 * the per-order-side caps enforced by the bot:
 *   - max XOM committed to ask orders: 2,500,000 XOM
 *   - max USDC committed to bid orders: 125 USDC
 * Nothing is swapped, transferred, or signed without --execute. The key is
 * found by derived address across *.pk in --key-dir and is never printed.
 *
 * RUN (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node approve-clob-pilot.mjs
 *       -> dry run: prints balances, current allowances, planned approvals
 *   node approve-clob-pilot.mjs --execute
 *       -> sends any missing approval and prints each tx hash
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEX_SETTLEMENT = "0x6d846F3AD935AeBd2f245a04228B030949B6e761";
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const USDC = "0x81f4072fcca24d373ffcb34c248995dfc6c1219c";
const DEFAULT_MAKER = "0xEFc0015487b4fF046981bB427553496d14D0873A";
const FORBIDDEN = new Set([
  "0x021868f2e3d49c059ef52b539aaa933b437e0321",
  "0x5169ce023c76f516710395bdad053d935c054aa2",
  "0x68d002bb315e8310c1344eea707f9c36ddc33e1e",
  "0x4f78386ca05e333639151fe0508b21d893cad222",
]);
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];

const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
}
function has(name) { return argv.includes(name); }
function log(msg) { console.log(`[clob-approve] ${msg}`); }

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

async function main() {
  const execute = has("--execute");
  const keyDir = arg("--key-dir", process.cwd());
  const maker = arg("--maker", DEFAULT_MAKER);
  if (!/^0x[0-9a-fA-F]{40}$/.test(maker)) throw new Error(`invalid --maker ${maker}`);
  if (FORBIDDEN.has(maker.toLowerCase())) throw new Error(`refusing forbidden signer ${maker}`);

  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(CHAIN_ID)) throw new Error(`wrong chain: expected ${CHAIN_ID}, got ${net.chainId}`);
  const block = await provider.getBlockNumber();
  log(`chain ${CHAIN_ID} block ${block}`);
  log(`mode ${execute ? "EXECUTE" : "DRY-RUN"} maker ${maker}`);
  log(`DEXSettlement ${DEX_SETTLEMENT}`);

  const targets = [
    { symbol: "XOM", address: XOM, decimals: 18, amount: ethers.parseUnits("2500000", 18) },
    { symbol: "USDC", address: USDC, decimals: 6, amount: ethers.parseUnits("125", 6) },
  ];

  let wallet = null;
  if (execute) {
    const found = findKeyForAddress(keyDir, maker);
    if (!found) throw new Error(`no .pk in ${keyDir} derives ${maker}`);
    wallet = found.wallet.connect(provider);
    log(`signer loaded from ${found.file} for ${wallet.address} (key not printed)`);
  }

  for (const t of targets) {
    const c = new ethers.Contract(t.address, ERC20_ABI, provider);
    const [bal, allow, native] = await Promise.all([
      c.balanceOf(maker), c.allowance(maker, DEX_SETTLEMENT), provider.getBalance(maker),
    ]);
    log(`${t.symbol}: balance ${ethers.formatUnits(bal, t.decimals)}, allowance to DEXSettlement ${ethers.formatUnits(allow, t.decimals)}, target ${ethers.formatUnits(t.amount, t.decimals)}`);
    if (t.symbol === "USDC" && bal < t.amount) {
      log(`WARN: ${maker} holds less USDC than the 125 USDC bid cap; the bot will stay blocked on INSUFFICIENT_USDC`);
    }
    if (allow >= t.amount) {
      log(`${t.symbol} allowance already sufficient — no approval needed`);
      continue;
    }
    const approveData = c.interface.encodeFunctionData("approve", [DEX_SETTLEMENT, t.amount]);
    const sim = await provider.call({ from: maker, to: t.address, data: approveData });
    log(`${t.symbol} approve(${DEX_SETTLEMENT}, ${ethers.formatUnits(t.amount, t.decimals)}) eth_call OK: ${sim}`);
    if (!execute) {
      log(`DRY-RUN would approve ${ethers.formatUnits(t.amount, t.decimals)} ${t.symbol}`);
      continue;
    }
    const nonceHex = await provider.send("eth_getTransactionCount", [maker, "pending"]);
    const nonce = Number(BigInt(nonceHex));
    const tx = await c.connect(wallet).approve(DEX_SETTLEMENT, t.amount, { gasPrice: 2n, nonce });
    log(`${t.symbol} approve tx ${tx.hash}`);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${t.symbol} approve reverted`);
    log(`${t.symbol} approve confirmed in block ${receipt.blockNumber}`);
    const after = await c.allowance(maker, DEX_SETTLEMENT);
    if (after < t.amount) throw new Error(`${t.symbol} allowance still short after approve`);
    log(`${t.symbol} allowance now ${ethers.formatUnits(after, t.decimals)}`);
  }

  if (!execute) log("DRY-RUN complete — nothing was signed, approved, or sent.");
  else log("DONE.");
}

main().catch((err) => {
  console.error(`STOPPED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
