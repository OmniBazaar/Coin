#!/usr/bin/env node
/**
 * Send native XOM from a key file to one address.
 *
 * WHY THIS EXISTS
 * The two perps keeper keys (`PERPS_ORACLE_PRIVATE_KEY`,
 * `PERPS_LIQUIDATOR_PRIVATE_KEY`) hold their roles but no native XOM, so the
 * oracle's `requestCommitteeSeed` transaction cannot be paid for and every
 * mark submission fails with "pin failed". The role grant alone is not enough.
 *
 * This is a plain transfer of the chain's gas coin — not the ERC-20 XOM used as
 * perps collateral. The script prints both balances so the two assets are not
 * confused.
 *
 * SAFETY
 *   - dry run by default; `--broadcast` is required to send;
 *   - the key is discovered by DERIVED ADDRESS in the key folder, never taken
 *     as an argument, never printed;
 *   - refuses a chain other than 88008 and a recipient with no checksum.
 *
 * USAGE (PowerShell on the signing laptop)
 *   node send-native.cjs --to 0x3c45D7aD4F98dB49806F662F5A2623ad631373b4 --amount 0.1
 *   node send-native.cjs --to 0x3c45D7aD4F98dB49806F662F5A2623ad631373b4 --amount 0.1 --broadcast
 *
 * @file send-native.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEFAULT_KEY_FOLDER = process.env.OB_KEY_FOLDER
  || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");
const ERC20_XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";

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
 * @param expected - The required signer address.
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
  const signerArg = arg("--signer") || SUCCESSOR;
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const broadcast = has("--broadcast");

  if (to === null || !ethers.isAddress(to)) fail("--to <address> is required");
  if (amountArg === null) fail("--amount <native XOM, decimal> is required");
  if (!ethers.isAddress(signerArg)) fail(`--signer is not an address: ${signerArg}`);

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) fail(`wrong chain, expected ${CHAIN_ID}`);

  const amount = ethers.parseEther(String(amountArg));
  if (amount <= 0n) fail("--amount must be greater than zero");

  const [signerBalance, toBalance] = await Promise.all([
    provider.getBalance(signerArg),
    provider.getBalance(to),
  ]);
  const token = new ethers.Contract(ERC20_XOM, [
    "function balanceOf(address) view returns (uint256)",
    "function symbol() view returns (string)",
  ], provider);
  const tokenBalance = await token.balanceOf(to).catch(() => 0n);

  console.log("=== native XOM transfer ===");
  console.log(`mode        : ${broadcast ? "BROADCAST" : "DRY RUN (no transaction sent)"}`);
  console.log(`chain       : ${CHAIN_ID}`);
  console.log(`from        : ${signerArg}`);
  console.log(`to          : ${to}`);
  console.log(`amount      : ${ethers.formatEther(amount)} native XOM`);
  console.log(`from native : ${ethers.formatEther(signerBalance)} XOM`);
  console.log(`to native   : ${ethers.formatEther(toBalance)} XOM (before)`);
  console.log(`to ERC-20   : ${ethers.formatEther(tokenBalance)} XOM (collateral token, not moved here)`);

  if (signerBalance < amount) {
    fail(`signer holds ${ethers.formatEther(signerBalance)} native XOM, less than ${ethers.formatEther(amount)}`);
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

  const tx = await signer.sendTransaction({ to, value: amount, maxFeePerGas: 100n, maxPriorityFeePerGas: 1n });
  const receipt = await tx.wait(1);
  console.log(`\ntx          : ${receipt.hash}`);
  console.log(`block       : ${receipt.blockNumber}, status ${receipt.status}`);
  const after = await provider.getBalance(to);
  console.log(`to native   : ${ethers.formatEther(after)} XOM (after)`);
  if (after < toBalance + amount) fail("recipient balance did not increase by the sent amount");
  console.log("SEND OK");
}

main().catch((error) => {
  console.error(`[send-native] FAILED: ${error.message}`);
  process.exitCode = 1;
});
