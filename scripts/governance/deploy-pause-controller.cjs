#!/usr/bin/env node
/**
 * deploy-pause-controller.cjs — deploy PauseController for FIX_GOVERNANCE (P-02 prerequisite).
 *
 * PauseController is the only pause authority after this program: one guardian
 * pauses instantly, three distinct guardians must approve to unpause, a one-hour
 * challenge window follows, then anyone may execute. The OmniTimelockController
 * keeps forcePause / forceUnpause as the governance backstop.
 *
 * It is a plain deployment: no proxy, no funds, no roles, no upgrade path. It
 * holds nothing until a governance proposal grants it a pause role on a target.
 *
 * PREFLIGHT (all read-only, refuses on failure):
 *   - the timelock argument has code on chain
 *   - the guardian argument has code on chain and reports guardianCount >= 3
 *   - the guardian answers isGuardian() for the address zero probe (the
 *     constructor relies on that getter)
 *   - derived address of the signing key is printed, never the key
 *
 * USAGE (from the folder that holds your .pk files):
 *   node deploy-pause-controller.cjs --key-dir C:\Users\rickc\ob-keys
 *       -> prints the constructor arguments, the deployment cost estimate and
 *          the expected contract address; sends nothing
 *   node deploy-pause-controller.cjs --key-dir C:\Users\rickc\ob-keys --broadcast
 *       -> deploys and prints the address plus the exact next command
 *
 * Defaults are the live pair: timelock 0x4f78386c…, guardian 0xe33c9718…
 * (Coin/deployments/emergency-guardian.json is the authority for the guardian —
 * Coin/deployments/mainnet.json still names the retired one).
 *
 * The key is chosen BY DERIVED ADDRESS and is never printed, logged, copied or
 * written to disk.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const ARTIFACT = path.join(
  __dirname,
  "..",
  "..",
  "artifacts",
  "contracts",
  "PauseController.sol",
  "PauseController.json",
);
const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const DEFAULT_GUARDIAN = "0xe33c9718767fe77C610Ad4F7DA29dA58Ca0a85Ee";
const DEFAULT_SIGNER = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";

const GUARDIAN_ABI = [
  "function guardianCount() view returns (uint256)",
  "function isGuardian(address account) view returns (bool)",
];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}
function has(flag) {
  return process.argv.includes(flag);
}

/**
 * Find the key file whose derived address is `wanted`, ignoring file names.
 * @param keyDir - Folder holding the .pk files
 * @param wanted - Address the caller must sign with
 * @returns The Wallet and the file it came from
 */
function resolveKeyByAddress(keyDir, wanted) {
  const entries = fs
    .readdirSync(keyDir)
    .filter((name) => name.toLowerCase().endsWith(".pk"));
  const seen = [];
  for (const name of entries) {
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim();
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    seen.push(wallet.address.toLowerCase());
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name, seen };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives to ${wanted}. Addresses present: ` +
      `${seen.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

async function main() {
  if (has("--help")) {
    console.log(
      "usage: node deploy-pause-controller.cjs [--key-dir <path>] [--timelock <addr>] " +
        "[--guardian <addr>] [--signer <addr>] [--rpc <url>] [--broadcast]",
    );
    return;
  }
  const timelock = arg("--timelock") || DEFAULT_TIMELOCK;
  const guardian = arg("--guardian") || DEFAULT_GUARDIAN;
  const signerAddress = arg("--signer") || DEFAULT_SIGNER;
  const rpcUrl = arg("--rpc") || RPC_URL;
  const keyDir = arg("--key-dir") || path.join(process.env.HOME || ".", "ob-keys");
  const broadcast = has("--broadcast");

  if (!fs.existsSync(ARTIFACT)) {
    throw new Error(
      `artifact missing: ${ARTIFACT} — run \`npx hardhat compile\` in Coin/ first`,
    );
  }
  const SOURCE = path.join(__dirname, "..", "..", "contracts", "PauseController.sol");
  if (fs.existsSync(SOURCE)) {
    const srcMtime = fs.statSync(SOURCE).mtimeMs;
    const artMtime = fs.statSync(ARTIFACT).mtimeMs;
    if (srcMtime > artMtime) {
      throw new Error(
        "PauseController.sol is newer than its compiled artifact — the bytecode is stale. " +
          "Run `npx hardhat compile` in Coin/ and re-run this script.",
      );
    }
  }
  const artifact = JSON.parse(fs.readFileSync(ARTIFACT, "utf8"));
  if (!artifact.bytecode || artifact.bytecode === "0x") {
    throw new Error("artifact has no creation bytecode");
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl, CHAIN_ID, {
    staticNetwork: true,
  });
  for (const [label, address] of [
    ["timelock", timelock],
    ["guardian", guardian],
  ]) {
    if (!ethers.isAddress(address)) throw new Error(`invalid ${label}: ${address}`);
    const code = await provider.getCode(address);
    if (code === "0x") {
      throw new Error(`${label} ${address} has no code on this chain — refusing to wire a dead pointer`);
    }
  }

  const guardianContract = new ethers.Contract(guardian, GUARDIAN_ABI, provider);
  let guardianCount;
  let zeroIsGuardian;
  try {
    [guardianCount, zeroIsGuardian] = await Promise.all([
      guardianContract.guardianCount(),
      guardianContract.isGuardian(ethers.ZeroAddress),
    ]);
  } catch (error) {
    throw new Error(
      `${guardian} does not answer guardianCount()/isGuardian(): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (guardianCount < 5n) {
    throw new Error(
      `guardianCount is ${guardianCount}; PauseController.MIN_GUARDIANS is 5 (it mirrors EmergencyGuardian.MIN_GUARDIANS), so the constructor would refuse this set`,
    );
  }
  if (zeroIsGuardian) {
    throw new Error(
      "guardian contract reports isGuardian(0x0) = true — it is not a real guardian set",
    );
  }

  const factory = new ethers.ContractFactory(
    artifact.abi,
    artifact.bytecode,
  );
  const deployTx = await factory.getDeployTransaction(timelock, guardian);
  const estimatedGas = await provider.estimateGas(deployTx);
  const fee = await provider.getFeeData();

  console.log("chain            :", CHAIN_ID, "(OmniCoin L1)");
  console.log("rpc              :", rpcUrl);
  console.log("timelock arg     :", timelock);
  console.log("guardian arg     :", guardian, `(guardianCount=${guardianCount})`);
  console.log("artifact         :", ARTIFACT);
  console.log("estimated gas    :", estimatedGas.toString());
  console.log("max fee per gas  :", fee.maxFeePerGas ? fee.maxFeePerGas.toString() : "n/a");
  console.log("estimated cost   :", fee.maxFeePerGas ? ethers.formatEther(estimatedGas * fee.maxFeePerGas) + " native" : "n/a");

  const preview = ethers.getCreateAddress({
    from: signerAddress,
    nonce: await provider.getTransactionCount(signerAddress),
  });
  console.log("expected address :", preview, `(if ${signerAddress} broadcasts next)`);

  if (!broadcast) {
    console.log("\nDRY RUN — nothing sent. Re-run with --broadcast to deploy.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, signerAddress);
  const connected = wallet.connect(provider);
  console.log(`\nbroadcasting with key file: ${file} (address ${wallet.address})`);
  const contract = await factory.connect(connected).deploy(timelock, guardian, {
    gasLimit: (estimatedGas * 120n) / 100n,
  });
  console.log("tx:", contract.deploymentTransaction().hash);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log("deployed         :", address);
  console.log("block            :", (await contract.deploymentTransaction().wait()).blockNumber);
  console.log("");
  console.log("next steps:");
  console.log("  1. add to Coin/deployments/mainnet.json -> contracts.PauseController =", address);
  console.log("  2. node scripts/governance/proposal-brakes.mjs --controller", address, "--key-dir", keyDir);
  console.log("  3. that script's dry run must print controller wiring timelock=" + timelock + " guardians=" + guardian);
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
