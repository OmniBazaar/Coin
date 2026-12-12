#!/usr/bin/env node
/**
 * Seed the insurance fund of a PerpetualSettlement proxy.
 *
 * WHY THIS EXISTS
 * `depositInsurance` is permissionless but there was no command for it: the
 * deploy script prints "fund the book" and stops. Without a funded book every
 * winner is capped to zero, and `--configure` refuses to activate the market
 * until `fund >= maxGapBps/10000 * sum(maxOpenInterest)`.
 *
 * The collateral is the ERC-20 XOM token, not the native gas coin, so this
 * approves the proxy and then deposits. Two different assets are both called
 * XOM on chain 88008; the script reads the token address from the proxy rather
 * than assuming it.
 *
 * SAFETY
 *   - dry run by default: prints balances and the two calls, sends nothing;
 *   - `--broadcast` is required to send;
 *   - the signing key is discovered by DERIVED ADDRESS in the key folder, never
 *     taken as an argument or an environment variable, and never printed;
 *   - refuses a proxy with no code and any chain other than 88008.
 *
 * USAGE (PowerShell on the signing laptop, Node 18+ and `ethers` only)
 *   node seed-perps-fund.cjs --proxy 0x<new perps proxy> --amount 1000000 \
 *     --signer 0x062A30E755cC3633EeCd3cDa505725aa50ef222C
 *   node seed-perps-fund.cjs --proxy 0x<new perps proxy> --amount 1000000 \
 *     --signer 0x062A30E755cC3633EeCd3cDa505725aa50ef222C --broadcast
 *
 * `--signer` defaults to the successor deployer 0x68d002Bb…, which holds no
 * XOM ERC-20 at the time of writing; pass the address that actually holds the
 * tokens (the president account holds them).
 *
 * @file seed-perps-fund.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEFAULT_KEY_FOLDER =
  process.env.OB_KEY_FOLDER ||
  (process.platform === "win32"
    ? "C:\\Users\\rickc\\ob-keys"
    : path.join(os.homedir(), "ob-keys"));

const PROXY_ABI = [
  "function collateralToken() view returns (address)",
  "function insuranceTreasury() view returns (address)",
  // The first return word is the fund balance on both the old and the new
  // implementation, so a single uint256 keeps this script usable before and
  // after the replacement without decoding a struct that changed shape.
  "function getInsuranceFund() view returns (uint256)",
  "function depositInsurance(uint256)",
];
const TOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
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
 * Find the file whose key derives `expected`. Prints file names and derived
 * addresses only, never the key.
 * @param folder - Directory of candidate key files.
 * @param expected - The address the signer must derive.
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
  const match = found.find(
    (candidate) => candidate.address.toLowerCase() === expected.toLowerCase(),
  );
  if (match === undefined) {
    console.log(`No file in ${folder} derives ${expected}.`);
    console.log("Candidate key files (file name -> derived address):");
    if (found.length === 0) console.log("  (none: no 64-hex key in *.pk, *.key, *.txt or extensionless files)");
    for (const candidate of found) console.log(`  ${candidate.file}  ->  ${candidate.address}`);
    fail("refusing to sign; nothing was sent");
  }
  console.log(`key file          ${match.file} (derives the intended signer)`);
  return match.hex;
}

async function main() {
  const proxyArg = arg("--proxy");
  const amountArg = arg("--amount");
  const signerArg = arg("--signer") || SUCCESSOR;
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const broadcast = has("--broadcast");

  if (proxyArg === null) fail("--proxy <address> is required");
  if (amountArg === null) fail("--amount <XOM, decimal> is required");
  if (!ethers.isAddress(proxyArg)) fail(`--proxy is not an address: ${proxyArg}`);
  if (!ethers.isAddress(signerArg)) fail(`--signer is not an address: ${signerArg}`);

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const chainId = (await provider.getNetwork()).chainId;
  if (chainId !== BigInt(CHAIN_ID)) fail(`wrong chain: ${chainId}, expected ${CHAIN_ID}`);

  const code = await provider.getCode(proxyArg);
  if (code === "0x" || code === "0x0") fail(`no contract at ${proxyArg} on chain ${CHAIN_ID}`);

  const proxy = new ethers.Contract(proxyArg, PROXY_ABI, provider);
  const tokenAddress = await proxy.collateralToken();
  const token = new ethers.Contract(tokenAddress, TOKEN_ABI, provider);
  const decimals = Number(await token.decimals());
  let symbol = "XOM";
  try {
    symbol = await token.symbol();
  } catch {
    /* keep the default label */
  }

  let amount;
  try {
    amount = ethers.parseUnits(String(amountArg), decimals);
  } catch {
    fail(`--amount is not a decimal number: ${amountArg}`);
  }
  if (amount <= 0n) fail("--amount must be greater than zero");

  const [balance, allowance, fund] = await Promise.all([
    token.balanceOf(signerArg),
    token.allowance(signerArg, proxyArg),
    proxy.getInsuranceFund(),
  ]);

  console.log("=== perps insurance fund seed ===");
  console.log(`mode        : ${broadcast ? "BROADCAST" : "DRY RUN (no transaction sent)"}`);
  console.log(`chain       : ${chainId}`);
  console.log(`proxy       : ${proxyArg}`);
  console.log(`collateral  : ${tokenAddress} (${symbol}, ${decimals} decimals)`);
  console.log(`signer      : ${signerArg}`);
  console.log(`fund now    : ${ethers.formatUnits(fund, decimals)} ${symbol}`);
  console.log(`signer bal  : ${ethers.formatUnits(balance, decimals)} ${symbol}`);
  console.log(`allowance   : ${ethers.formatUnits(allowance, decimals)} ${symbol}`);
  console.log(`deposit     : ${ethers.formatUnits(amount, decimals)} ${symbol}`);

  if (balance < amount) {
    fail(
      `signer holds ${ethers.formatUnits(balance, decimals)} ${symbol}, less than the ` +
        `${ethers.formatUnits(amount, decimals)} deposit. Fund that address first.`,
    );
  }

  const needApprove = allowance < amount;
  if (needApprove) {
    console.log(`\n1. approve(${proxyArg}, ${amount}) on ${symbol}`);
  }
  console.log(`${needApprove ? "2" : "1"}. depositInsurance(${amount})`);

  if (!broadcast) {
    console.log("\nDRY RUN — nothing was sent. Add --broadcast to send.");
    return;
  }

  const hex = discoverKey(keyFolder, signerArg);
  const signer = new ethers.Wallet(`0x${hex}`, provider);
  if (signer.address.toLowerCase() !== signerArg.toLowerCase()) {
    fail("discovered key does not derive the intended signer; refusing to sign");
  }

  const tokenWritable = token.connect(signer);
  if (needApprove) {
    const approveTx = await tokenWritable.approve(proxyArg, amount);
    const approveReceipt = await approveTx.wait(1);
    console.log(`approve       tx ${approveReceipt.hash} status ${approveReceipt.status}`);
  }
  const proxyWritable = proxy.connect(signer);
  const depositTx = await proxyWritable.depositInsurance(amount);
  const depositReceipt = await depositTx.wait(1);
  console.log(`deposit       tx ${depositReceipt.hash} status ${depositReceipt.status}`);

  const after = await proxy.getInsuranceFund();
  console.log(`\nfund after  : ${ethers.formatUnits(after, decimals)} ${symbol}`);
  if (after < amount) fail("fund balance did not increase by the deposit");
  console.log("SEED OK");
}

main().catch((error) => {
  console.error(`[seed-perps-fund] FAILED: ${error.message}`);
  process.exitCode = 1;
});
