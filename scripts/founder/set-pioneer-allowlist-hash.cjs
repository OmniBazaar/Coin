#!/usr/bin/env node
/**
 * Re-pin the Pioneer founder allowlist hash on OmniCoin (chain 88008).
 *
 * WHY THIS EXISTS
 * `PioneerAllowlist.setHash(bytes32)` is `onlyAdmin`, and the admin is the
 * cold successor `0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e` whose key lives
 * on the signing laptop, not the server. Every validator verifies its local
 * `PIONEER_FOUNDER_ALLOWLIST` against this on-chain hash at boot and fails
 * closed on a mismatch, so a list change needs this transaction between the
 * server computing the new hash and the gateways being restarted.
 *
 * SAFETY
 *   - dry run by default; `--broadcast` is required to send;
 *   - the key is discovered by DERIVED ADDRESS in the key folder, never taken
 *     as an argument, never printed;
 *   - refuses a chain other than 88008, an admin that is not the successor,
 *     a malformed or zero hash, and a hash already pinned;
 *   - reads the pinned hash back after the receipt and fails unless it moved.
 *
 * USAGE (PowerShell on the signing laptop)
 *   node set-pioneer-allowlist-hash.cjs --hash 0x<64-hex-hash>
 *   node set-pioneer-allowlist-hash.cjs --hash 0x<64-hex-hash> --broadcast
 *   node set-pioneer-allowlist-hash.cjs --hash 0x<...> --key-folder <dir>
 *
 * @file set-pioneer-allowlist-hash.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const PIN = "0xcC123970D1b5E3161D0CD5A4fFD34d9B16dC281d";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const MAX_FEE_WEI = 100n;
const DEFAULT_KEY_FOLDER =
  process.env.OB_KEY_FOLDER || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");

const ABI = [
  "function allowlistHash() view returns (bytes32)",
  "function admin() view returns (address)",
  "function setHash(bytes32 newHash)",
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
  if (has("--help") || has("-h")) {
    console.log("usage: node set-pioneer-allowlist-hash.cjs --hash 0x<bytes32> [--broadcast] [--key-folder DIR]");
    process.exit(0);
  }
  const hashArg = arg("--hash");
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const broadcast = has("--broadcast");

  if (hashArg === null) fail("--hash 0x<64-hex bytes32> is required");
  if (!/^0x[0-9a-fA-F]{64}$/.test(hashArg)) fail("--hash must be 0x followed by 64 hex characters");
  const newHash = hashArg.toLowerCase();
  if (/^0x0+$/.test(newHash)) fail("refusing to pin the zero hash (that unpins the allowlist for everyone)");

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) fail(`wrong chain: got ${net.chainId}, expected ${CHAIN_ID}`);

  const contract = new ethers.Contract(PIN, ABI, provider);
  const [admin, currentHash] = await Promise.all([contract.admin(), contract.allowlistHash()]);
  console.log(`network           OmniCoin chain ${net.chainId}`);
  console.log(`pin contract      ${PIN}`);
  console.log(`admin             ${admin}`);
  console.log(`current hash      ${currentHash}`);
  console.log(`new hash          ${newHash}`);

  if (admin.toLowerCase() !== SUCCESSOR.toLowerCase()) {
    fail(`contract admin is ${admin}, not the expected successor ${SUCCESSOR}; refusing to sign`);
  }
  if (currentHash.toLowerCase() === newHash) {
    console.log("already pinned — nothing to send");
    process.exit(0);
  }

  const keyHex = discoverKey(keyFolder, admin);
  const wallet = new ethers.Wallet(keyHex, provider);
  if (wallet.address.toLowerCase() !== admin.toLowerCase()) {
    fail(`derived signer ${wallet.address} does not match admin ${admin}`);
  }

  const data = contract.interface.encodeFunctionData("setHash", [newHash]);
  const nonce = await provider.getTransactionCount(wallet.address, "pending");
  const balance = await provider.getBalance(wallet.address);
  const block = await provider.getBlock("latest");
  const baseFee = block && block.baseFeePerGas !== null ? block.baseFeePerGas : 1n;
  const maxFeePerGas = baseFee > MAX_FEE_WEI ? baseFee : MAX_FEE_WEI;
  let gasLimit;
  try {
    const estimated = await provider.estimateGas({ from: wallet.address, to: PIN, data });
    gasLimit = (estimated * 120n) / 100n;
  } catch (error) {
    fail(`estimateGas refused setHash: ${error.shortMessage || error.message}`);
  }
  const fee = gasLimit * maxFeePerGas;

  console.log(`from              ${wallet.address}  (successor)`);
  console.log(`to                ${PIN}`);
  console.log(`selector          ${data.slice(0, 10)}  setHash(bytes32)`);
  console.log(`nonce             ${nonce}`);
  console.log(`native balance    ${ethers.formatEther(balance)} XOM`);
  console.log(`gas               ${gasLimit} at max ${maxFeePerGas} wei = ${ethers.formatEther(fee)} XOM`);

  if (balance < fee) fail("not enough native XOM for gas (token XOM cannot pay for a transaction)");

  const tx = {
    type: 2,
    chainId: CHAIN_ID,
    to: PIN,
    value: 0n,
    nonce,
    gasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas: 0n,
    data,
  };

  const signed = await wallet.signTransaction(tx);
  if (!broadcast) {
    console.log(`\nDRY RUN: signed ${(signed.length - 2) / 2} bytes, nothing broadcast.`);
    console.log("Re-run the same command with --broadcast to send it.");
    process.exit(0);
  }

  const response = await provider.broadcastTransaction(signed);
  console.log(`\nbroadcast         ${response.hash}`);
  console.log("waiting for the receipt...");
  for (let i = 0; i < 60; i++) {
    const rc = await provider.getTransactionReceipt(response.hash);
    if (rc) {
      if (rc.status !== 1) fail(`FAILED: status ${rc.status} in block ${rc.blockNumber}`);
      const after = await contract.allowlistHash();
      if (after.toLowerCase() !== newHash) {
        fail(`receipt succeeded but on-chain allowlistHash is ${after}, expected ${newHash}`);
      }
      console.log(`confirmed         block ${rc.blockNumber}, gasUsed ${rc.gasUsed}`);
      console.log(`pinned hash       ${after}  (read back from chain)`);
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail("no receipt after 60 s — check the transaction hash before retrying");
}

main().catch((error) => {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
});
