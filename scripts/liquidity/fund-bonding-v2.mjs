#!/usr/bin/env node
/**
 * Fund and activate the initial seller (rick) on a freshly deployed
 * OmniBondingV2.
 *
 * Uses two keys from the founder's folder, each selected by DERIVED ADDRESS:
 *   - rick 0xEFc0015487b4fF046981bB427553496d14D0873A: approves BridgedUSDC?
 *     no — approves XOM and calls depositXom(amount);
 *   - cold successor 0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e (still the
 *     current owner while timelock acceptance is pending): setActiveSeller(rick).
 *
 * Refuses the compromised deployer key. Never prints key material.
 * Dry-run by default; requires --execute to broadcast.
 *
 * Usage (founder laptop, PowerShell, from the folder holding the .pk keys):
 *   node .\fund-bonding-v2.mjs --contract 0x<newBonding> --amount-xom 5000000
 *   node .\fund-bonding-v2.mjs --contract 0x<newBonding> --amount-xom 5000000 --execute
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
const RICK = "0xEFc0015487b4fF046981bB427553496d14D0873A";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const COMPROMISED = "0x021868f2E3D49C059EF52B539AAa933B437e0321";

const ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function activeSeller() view returns (address)",
  "function getSellerInfo(address seller) view returns (tuple(bool exists, bool active, address payout, uint256 xomAvailable, uint256 xomOutstanding, uint256 totalXomDispensed, uint256 totalValueReceived))",
  "function depositXom(uint256 amount)",
  "function setActiveSeller(address seller)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];

function log(m) { console.log(`[bonding-v2-fund] ${m}`); }
function assert(cond, msg) { if (!cond) throw new Error(`STOP: ${msg}`); }

function parseArgs() {
  const argv = process.argv.slice(2);
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  const amount = get("--amount-xom");
  assert(amount && /^[0-9]+(\.[0-9]+)?$/.test(amount), "pass --amount-xom <whole XOM, e.g. 5000000>");
  return {
    execute: argv.includes("--execute"),
    contract: get("--contract"),
    amount: ethers.parseEther(amount),
    keyDir: get("--key-dir") || process.cwd(),
    rpcUrl: get("--rpc-url") || RPC_URL,
  };
}

function findKeys(keyDir) {
  const out = {};
  const seen = [];
  for (const name of fs.readdirSync(keyDir)) {
    if (!name.toLowerCase().endsWith(".pk")) continue;
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim().replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    const lower = wallet.address.toLowerCase();
    seen.push(wallet.address);
    if (lower === COMPROMISED.toLowerCase()) throw new Error("refusing compromised deployer key");
    if (lower === RICK.toLowerCase()) out.rick = { wallet, file: name };
    if (lower === SUCCESSOR.toLowerCase()) out.successor = { wallet, file: name };
  }
  assert(out.rick, `no key in ${keyDir} derives rick ${RICK}; present: ${seen.join(", ")}`);
  assert(out.successor, `no key in ${keyDir} derives successor ${SUCCESSOR}; present: ${seen.join(", ")}`);
  return out;
}

async function main() {
  const args = parseArgs();
  assert(args.contract && ethers.isAddress(args.contract), "pass --contract 0x<OmniBondingV2>");
  const contractAddr = ethers.getAddress(args.contract);
  const provider = new ethers.JsonRpcProvider(args.rpcUrl, CHAIN_ID, { staticNetwork: true });
  const network = await provider.getNetwork();
  assert(Number(network.chainId) === CHAIN_ID, `wrong chain ${network.chainId}`);
  const c = new ethers.Contract(contractAddr, ABI, provider);
  const xom = new ethers.Contract(XOM, ERC20_ABI, provider);
  const owner = await c.owner();
  const pending = await c.pendingOwner();
  const active = await c.activeSeller();
  const seller = await c.getSellerInfo(RICK);
  const rickBal = await xom.balanceOf(RICK);
  const rickAllowance = await xom.allowance(RICK, contractAddr);
  log(`block ${(await provider.getBlock("latest")).number} contract ${contractAddr}`);
  log(`owner ${owner} pendingOwner ${pending} activeSeller ${active}`);
  log(`rick XOM ${ethers.formatEther(rickBal)} allowance ${ethers.formatEther(rickAllowance)}`);
  log(`seller rick exists=${seller.exists} active=${seller.active} available=${ethers.formatEther(seller.xomAvailable)}`);
  assert(seller.exists, "rick is not a seller on this contract");
  assert(rickBal >= args.amount, `rick XOM balance ${ethers.formatEther(rickBal)} < ${ethers.formatEther(args.amount)}`);
  assert(owner.toLowerCase() === SUCCESSOR.toLowerCase(), `owner is ${owner}, expected cold successor ${SUCCESSOR}; cannot activate without governance`);
  assert(active === ethers.ZeroAddress || active.toLowerCase() === RICK.toLowerCase(), "another seller is already active");
  const { rick, successor } = findKeys(args.keyDir);
  log(`keys matched by derived address: rick (${rick.file}), successor (${successor.file})`);
  log(`plan: rick approves ${ethers.formatEther(args.amount)} XOM -> depositXom -> successor setActiveSeller(rick)`);
  if (!args.execute) {
    log("DRY RUN — nothing sent. Add --execute from the founder laptop after CSW approval.");
    return;
  }

  const rickSigner = rick.wallet.connect(provider);
  let rickNonce = await provider.getTransactionCount(rick.wallet.address, "pending");
  if (rickAllowance < args.amount) {
    const tx = await xom.connect(rickSigner).approve(contractAddr, args.amount, { gasPrice: 2n, gasLimit: 200_000, nonce: rickNonce });
    const r = await tx.wait();
    assert(r && r.status === 1, "approve reverted");
    rickNonce += 1;
    log(`approve tx ${tx.hash} block ${r.blockNumber}`);
  }
  {
    const tx = await c.connect(rickSigner).depositXom(args.amount, { gasPrice: 2n, gasLimit: 400_000, nonce: rickNonce });
    const r = await tx.wait();
    assert(r && r.status === 1, "depositXom reverted");
    rickNonce += 1;
    log(`depositXom tx ${tx.hash} block ${r.blockNumber}`);
  }

  if (active === ethers.ZeroAddress) {
    const successorSigner = successor.wallet.connect(provider);
    const successorNonce = await provider.getTransactionCount(successor.wallet.address, "pending");
    const tx = await c.connect(successorSigner).setActiveSeller(RICK, { gasPrice: 2n, gasLimit: 300_000, nonce: successorNonce });
    const r = await tx.wait();
    assert(r && r.status === 1, "setActiveSeller reverted");
    log(`setActiveSeller tx ${tx.hash} block ${r.blockNumber}`);
  }

  const after = await c.getSellerInfo(RICK);
  assert(after.active === true, "seller not active after execution");
  assert(after.xomAvailable === seller.xomAvailable + args.amount, "seller available balance mismatch");
  assert((await c.activeSeller()).toLowerCase() === RICK.toLowerCase(), "activeSeller mismatch");
  log(`POST-FUND CHECKS PASS: rick seller active with ${ethers.formatEther(after.xomAvailable)} XOM available`);
}

main().catch((err) => {
  console.error(`[bonding-v2-fund] FAIL ${err.shortMessage || err.message || err}`);
  process.exitCode = 1;
});
