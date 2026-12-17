#!/usr/bin/env node
/**
 * Send an ERC-20 token from a key file to one address.
 *
 * WHY THIS EXISTS
 * The liquidation keeper posts its 10% bond in ERC-20 XOM, not the native gas
 * coin, and the keeper auto-approves the settlement proxy at liquidation time.
 * There was no command to move the collateral to it.
 *
 * The bond is `liquidatedSize * liquidatorBondBps / 10000` (collateral-token
 * units), so a full 200,000-XOM position bonds 20,000 XOM, and the whole
 * 1,000,000-XOM book bonds 100,000 XOM. This script prints both balances of
 * the recipient so the two assets called XOM cannot be confused.
 *
 * SAFETY
 *   - dry run by default; `--broadcast` is required to send;
 *   - the key is discovered by DERIVED ADDRESS, never taken as an argument;
 *   - refuses a chain other than 88008.
 *
 * USAGE (PowerShell on the signing laptop)
 *   node send-token.cjs --to 0xa5d5693760E927dff60ef1340a2d4c4d4B8B7F06 --amount 100 --signer 0x062A30E755cC3633EeCd3cDa505725aa50ef222C
 *   node send-token.cjs --to 0xa5d5693760E927dff60ef1340a2d4c4d4B8B7F06 --amount 100 --signer 0x062A30E755cC3633EeCd3cDa505725aa50ef222C --broadcast
 *
 * @file send-token.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_TOKEN = "0x1eE61487F08F715055358A1F020A86c9E571ED78"; // ERC-20 XOM
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEFAULT_KEY_FOLDER = process.env.OB_KEY_FOLDER
  || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");

const TOKEN_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}
function has(flag) {
  return process.argv.includes(flag);
}
function fail(message) {
  throw new Error(message);
}

/**
 * Find the file whose key derives `expected`.
 * @param folder - Key directory.
 * @param expected - Required signer address.
 * @returns The 64-hex key without 0x.
 */
function discoverKey(folder, expected) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    let stat;
    try {
      stat = fs.statSync(path.join(folder, name));
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 4096) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext !== ".pk" && ext !== ".key" && ext !== ".txt" && ext !== "") continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(folder, name), "utf8").trim();
    } catch {
      continue;
    }
    const hex = raw.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) continue;
    try {
      found.push({ file: name, address: ethers.computeAddress(`0x${hex}`), hex });
    } catch {
      /* not a key */
    }
  }
  const match = found.find((c) => c.address.toLowerCase() === expected.toLowerCase());
  if (match === undefined) {
    console.log(`No file in ${folder} derives ${expected}.`);
    for (const c of found) console.log(`  ${c.file}  ->  ${c.address}`);
    fail("refusing to sign; nothing was sent");
  }
  console.log(`key file          ${match.file} (derives the intended signer)`);
  return match.hex;
}

async function main() {
  const to = arg("--to");
  const amountArg = arg("--amount");
  const tokenAddress = ethers.getAddress(arg("--token") || DEFAULT_TOKEN);
  const signerArg = arg("--signer") || SUCCESSOR;
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const broadcast = has("--broadcast");

  if (to === null || !ethers.isAddress(to)) fail("--to <address> is required");
  if (amountArg === null) fail("--amount <token units, decimal> is required");
  if (!ethers.isAddress(signerArg)) fail(`--signer is not an address: ${signerArg}`);

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) fail(`wrong chain, expected ${CHAIN_ID}`);

  const token = new ethers.Contract(tokenAddress, TOKEN_ABI, provider);
  const decimals = Number(await token.decimals());
  let symbol = "XOM";
  try {
    symbol = await token.symbol();
  } catch {
    /* keep the default label */
  }
  const amount = ethers.parseUnits(String(amountArg), decimals);
  if (amount <= 0n) fail("--amount must be greater than zero");

  const [fromBalance, toBalance, native] = await Promise.all([
    token.balanceOf(signerArg),
    token.balanceOf(to),
    provider.getBalance(to),
  ]);

  console.log("=== ERC-20 transfer ===");
  console.log(`mode        : ${broadcast ? "BROADCAST" : "DRY RUN (no transaction sent)"}`);
  console.log(`chain       : ${CHAIN_ID}`);
  console.log(`token       : ${tokenAddress} (${symbol}, ${decimals} decimals)`);
  console.log(`from        : ${signerArg}`);
  console.log(`to          : ${to}`);
  console.log(`amount      : ${ethers.formatUnits(amount, decimals)} ${symbol}`);
  console.log(`from balance: ${ethers.formatUnits(fromBalance, decimals)} ${symbol}`);
  console.log(`to balance  : ${ethers.formatUnits(toBalance, decimals)} ${symbol} (before)`);
  console.log(`to native   : ${ethers.formatEther(native)} XOM (gas coin, untouched)`);

  if (fromBalance < amount) {
    fail(`signer holds ${ethers.formatUnits(fromBalance, decimals)} ${symbol}, less than the amount`);
  }

  if (!broadcast) {
    console.log("\nDRY RUN — nothing was sent. Add --broadcast to send.");
    return;
  }

  const hex = discoverKey(keyFolder, signerArg);
  const signer = new ethers.Wallet(`0x${hex}`, provider);
  if (signer.address.toLowerCase() !== signerArg.toLowerCase()) {
    fail("discovered key does not derive the intended signer; refusing to sign");
  }

  // Explicit gas limit: Subnet-EVM's default estimate under-reports the
  // reentrancy-sentry path (reverts around 85k); 300,000 is the tested floor.
  const sent = await token.connect(signer).transfer(to, amount, {
    gasLimit: 300_000n,
  });
  const receipt = await sent.wait(1);
  console.log(`\ntx          : ${receipt.hash}`);
  console.log(`block       : ${receipt.blockNumber}, status ${receipt.status}`);
  const after = await token.balanceOf(to);
  console.log(`to balance  : ${ethers.formatUnits(after, decimals)} ${symbol} (after)`);
  if (after < toBalance + amount) fail("recipient balance did not increase by the sent amount");
  console.log("SEND OK");
}

main().catch((error) => {
  console.error(`[send-token] FAILED: ${error.message}`);
  process.exitCode = 1;
});
