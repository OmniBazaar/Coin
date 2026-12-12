#!/usr/bin/env node
/**
 * Send one Safe transaction from owner keys on this machine.
 *
 * The perps deployment hands ORACLE_ROLE and LIQUIDATOR_ROLE administration to
 * the 3-of-5 Safe. This is the command that can exercise it: it discovers the
 * owner keys present in the key folder, refuses unless at least `threshold` are
 * found, signs the Safe transaction hash, simulates it, and only then sends.
 *
 * Dry run by default. Nothing is signed into a transaction and nothing is sent
 * without `--broadcast`; the dry run still proves the signatures are accepted
 * by calling `execTransaction` through `eth_call`.
 *
 * The Safe itself needs no native balance: `gasPrice` is zero, so the owner that
 * submits the outer transaction pays the gas. The script picks the owner key
 * with the largest native balance and prints the cost.
 *
 * USAGE (PowerShell on the signing laptop, Node 18+ and `ethers` only)
 *   node safe-exec.cjs --safe 0x8333D140… --to 0x<perps proxy> \
 *     --data 0x2f2ff15d… --check
 *   node safe-exec.cjs --safe 0x8333D140… --to 0x<perps proxy> \
 *     --data 0x2f2ff15d… --broadcast
 *
 * @file safe-exec.cjs
 */
"use strict";

const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

/**
 * Load the shared library from either layout: beside this script (`lib/`, the
 * way the founder's folder is installed) or one level up (`../lib`, the
 * repository's scripts/lib).
 * @returns The safe-tx module.
 */
function loadSafeTx() {
  for (const candidate of ["./lib/safe-tx.cjs", "../lib/safe-tx.cjs"]) {
    try {
      return require(candidate);
    } catch (error) {
      if (error === null || typeof error !== "object" || error.code !== "MODULE_NOT_FOUND") {
        throw error;
      }
    }
  }
  throw new Error("safe-tx.cjs not found beside this script or in ../lib");
}

const { readSafe, signAndExecute, discoverOwnerKeys } = loadSafeTx();

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_KEY_FOLDER = process.env.OB_KEY_FOLDER
  || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");

const ACTIONS = [
  "function grantRole(bytes32,address)",
  "function revokeRole(bytes32,address)",
  "function registerPausable(address)",
  "function configureMarket(bytes32,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
  "function updateMarket(bytes32,uint256,uint256,uint256,uint256)",
  "function setOracleParams(uint256,uint256)",
  "function setInitialMarkPrice(bytes32,uint256)",
  "function depositInsurance(uint256)",
  "function withdrawInsurance(uint256)",
  "function pause()",
  "function unpause()",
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
 * Describe a known selector, so the terminal shows what is about to be done
 * rather than a hex string the operator has to trust.
 * @param data - The calldata.
 * @returns A one-line description, or the selector when unknown.
 */
function describe(data) {
  for (const fragment of ACTIONS) {
    const iface = new ethers.Interface([fragment]);
    const name = fragment.slice(fragment.indexOf("function ") + 9, fragment.indexOf("("));
    const fn = iface.getFunction(name);
    if (fn === null || !data.toLowerCase().startsWith(fn.selector.toLowerCase())) continue;
    const parsed = iface.parseTransaction({ data });
    if (parsed === null) continue;
    const args = parsed.args.map((a) => (typeof a === "bigint" ? a.toString() : String(a)));
    return `${parsed.name}(${args.join(", ")})`;
  }
  return `unknown selector ${data.slice(0, 10)} (${(data.length - 2) / 2} bytes)`;
}

async function main() {
  const safeAddress = arg("--safe");
  const to = arg("--to");
  const data = arg("--data");
  const value = BigInt(arg("--value") || "0");
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const broadcast = has("--broadcast");
  const checkOnly = has("--check");
  const executorArg = arg("--executor");

  if (safeAddress === null || !ethers.isAddress(safeAddress)) fail("--safe <address> is required");
  if (!checkOnly) {
    if (to === null || !ethers.isAddress(to)) fail("--to <address> is required");
    if (data === null || !/^0x[0-9a-fA-F]*$/.test(data)) fail("--data <0x…> is required");
    if (data.length < 10) fail("--data must contain a selector and its arguments");
  }

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) fail(`wrong chain, expected ${CHAIN_ID}`);
  if ((await provider.getCode(safeAddress)) === "0x") fail(`no Safe at ${safeAddress}`);

  const info = await readSafe(provider, safeAddress);
  const found = discoverOwnerKeys(keyFolder, info.owners);

  console.log("=== Safe transaction ===");
  console.log(`mode        : ${broadcast ? "BROADCAST" : "DRY RUN (simulated, nothing sent)"}`);
  console.log(`safe        : ${safeAddress} (v${info.version})`);
  console.log(`owners      : ${info.owners.length}, threshold ${info.threshold}`);
  console.log(`nonce       : ${info.nonce}`);
  console.log(`key folder  : ${keyFolder}`);
  console.log(`owner keys  : ${found.length} of ${info.owners.length} present`);
  for (const f of found) console.log(`  ${f.owner}  (${f.file})`);
  for (const owner of info.owners) {
    if (!found.some((f) => f.owner.toLowerCase() === owner.toLowerCase())) {
      console.log(`  ${owner}  (no key in this folder)`);
    }
  }
  if (found.length < info.threshold) {
    fail(
      `need ${info.threshold} owner keys, found ${found.length}. ` +
        "Put the missing key files in the folder (each must derive an owner address).",
    );
  }
  if (checkOnly) {
    console.log(`\nenough keys to reach ${info.threshold}-of-${info.owners.length}: yes`);
    return;
  }

  console.log(`\ntarget      : ${to}`);
  console.log(`value       : ${value.toString()} wei`);
  console.log(`action      : ${describe(data)}`);
  console.log(`calldata    : ${data}`);

  // Pick the funded owner as the executor; the Safe needs no balance because
  // gasPrice is zero and the outer sender pays.
  const wallets = [];
  for (const f of found) wallets.push(new ethers.Wallet(`0x${f.hex}`, provider));
  let executor = wallets[0];
  if (executorArg !== null) {
    executor = wallets.find((w) => w.address.toLowerCase() === executorArg.toLowerCase());
    if (executor === undefined) fail(`--executor ${executorArg} is not an owner key in this folder`);
  } else {
    let best = -1n;
    for (const w of wallets) {
      const bal = await provider.getBalance(w.address);
      if (bal > best) {
        best = bal;
        executor = w;
      }
    }
  }
  console.log(`executor    : ${executor.address} (${ethers.formatEther(await provider.getBalance(executor.address))} native XOM)`);

  const gasPrice = 100n; // the chain caps maxFeePerGas at 100 wei
  const result = await signAndExecute({
    provider,
    safeAddress,
    tx: { to, value, data },
    wallets,
    executor,
    simulateOnly: !broadcast,
    maxFeePerGas: gasPrice,
    maxPriorityFeePerGas: 1n,
  });

  console.log(`\nsafe tx hash: ${result.hash}`);
  console.log(`signers     : ${result.signed.slice(0, info.threshold).map((s) => s.owner).join(", ")}`);
  if (result.simulationOnly) {
    console.log("\nSIMULATION OK — the signature set is accepted; nothing was sent.");
    console.log("Re-run with --broadcast to send it.");
    return;
  }
  console.log(`\ntx          : ${result.txHash}`);
  console.log(`block       : ${result.receipt.blockNumber}, status ${result.receipt.status}`);
  const after = await readSafe(provider, safeAddress);
  console.log(`safe nonce  : ${after.nonce} (was ${info.nonce})`);
  if (after.nonce <= info.nonce) fail("the Safe nonce did not advance; the transaction did not execute");
  console.log("SAFE TX OK");
}

main().catch((error) => {
  console.error(`[safe-exec] FAILED: ${error.message}`);
  process.exitCode = 1;
});
