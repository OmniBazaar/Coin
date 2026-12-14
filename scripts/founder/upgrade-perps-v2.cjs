#!/usr/bin/env node
/**
 * Upgrade the live PerpetualSettlement proxy (chain 88008) to the
 * unit-accounting implementation, in place, through
 *   upgradeToAndCall(newImplementation, "0x")
 * signed by the cold successor key (DEFAULT_ADMIN_ROLE).
 *
 * DRY RUN BY DEFAULT — prints the exact plan and the live pre-upgrade state,
 * sends nothing. `--broadcast` is required for the deploy + upgrade.
 *
 * USAGE (PowerShell on the signing laptop, inside perps-deploy)
 *   node upgrade-perps-v2.cjs
 *   node upgrade-perps-v2.cjs --check-key
 *   node upgrade-perps-v2.cjs --broadcast
 *
 * The key is found by DERIVED ADDRESS (successor), never by file name, and is
 * never printed. The library and implementation the script deploys are the
 * frozen, hash-bound artifacts in lib/perps-v2-artifacts.json.
 *
 * @file upgrade-perps-v2.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Works both in the repository (scripts/founder -> ../lib) and where the
// installer puts it on the signing laptop (perps-deploy -> ./lib).
const libDir = fs.existsSync(path.join(__dirname, "lib", "hre-standalone.cjs"))
  ? path.join(__dirname, "lib")
  : path.join(__dirname, "..", "lib");

let hre;
try {
  hre = require("hardhat");
} catch (error) {
  const absent =
    error !== null &&
    typeof error === "object" &&
    error.code === "MODULE_NOT_FOUND";
  const notAProject =
    error !== null &&
    typeof error === "object" &&
    typeof error.message === "string" &&
    error.message.includes("HH1");
  if (!absent && !notAProject) throw error;
  hre = require(path.join(libDir, "hre-standalone.cjs"));
  console.error("hardhat is not usable here; running from the frozen artifact bundle");
}

const { ethers } = hre;
const {
  buildUpgradePlan,
  assertPlanReady,
  executeUpgrade,
  plain,
} = require(path.join(libDir, "perps-upgrade.cjs"));
const {
  SUCCESSOR_ADMIN,
  COMPROMISED_LEGACY_DEPLOYER,
  MAINNET_CHAIN_ID,
  fail,
} = require(path.join(libDir, "perps-v2-deploy.cjs"));

const DEFAULT_KEY_FOLDER =
  process.env.OB_KEY_FOLDER ||
  (process.platform === "win32"
    ? "C:\\Users\\rickc\\ob-keys"
    : path.join(os.homedir(), "ob-keys"));
const RPC = arg("--rpc") || process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";

function arg(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? null : process.argv[index + 1];
}

/**
 * Find the file whose key derives `expected`. Prints file names and derived
 * addresses only, never the key.
 * @param folder - Key folder.
 * @param expected - Expected signer address.
 * @returns The 64-hex key (without 0x).
 */
function discoverKey(folder, expected) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    let st;
    try {
      st = fs.statSync(path.join(folder, name));
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 4096) continue;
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
      found.push({ file: name, address: ethers.computeAddress("0x" + hex), hex });
    } catch {
      /* not a key */
    }
  }
  const match = found.find((x) => x.address.toLowerCase() === expected.toLowerCase());
  if (!match) {
    console.log(`No file in ${folder} derives ${expected}.`);
    console.log("Candidate key files (file name -> derived address):");
    if (found.length === 0) {
      console.log("  (none found: no 64-hex key in *.pk, *.key, *.txt or extensionless files)");
    } else {
      for (const x of found) console.log(`  ${x.file}  ->  ${x.address}`);
    }
    fail("refusing to sign; nothing was sent");
  }
  console.log(`key file          ${match.file} (derives the intended signer)`);
  return match.hex;
}

async function main() {
  const broadcast = process.argv.includes("--broadcast");
  const bundle = hre.__bundle || require(path.join(libDir, "perps-v2-artifacts.json"));
  const proxyArg = arg("--proxy");
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const expectedSigner = arg("--signer") || SUCCESSOR_ADMIN;
  if (expectedSigner.toLowerCase() === COMPROMISED_LEGACY_DEPLOYER.toLowerCase()) {
    fail("refusing the compromised legacy deployer address");
  }

  if (process.argv.includes("--check-key")) {
    const hex = discoverKey(keyFolder, expectedSigner);
    console.log(`check-key OK: a file derives ${ethers.computeAddress("0x" + hex)}`);
    return;
  }

  const provider = new ethers.JsonRpcProvider(RPC, Number(MAINNET_CHAIN_ID), {
    staticNetwork: true,
  });
  const network = await provider.getNetwork();
  if (network.chainId !== MAINNET_CHAIN_ID) {
    fail(`RPC ${RPC} is chain ${network.chainId}, expected ${MAINNET_CHAIN_ID}`);
  }
  const blockNumber = await provider.getBlockNumber();
  const artifact = await hre.artifacts.readArtifact("PerpetualSettlement");

  console.log("=== PerpetualSettlement upgrade (unit-accounting fix) ===");
  console.log(`rpc               : ${RPC}`);
  console.log(`chain             : ${network.chainId} @ block ${blockNumber}`);
  console.log(`mode              : ${broadcast ? "BROADCAST" : "dry run (nothing sent)"}`);

  const plan = await buildUpgradePlan({ ethers, provider, bundle, artifact, proxyArg });
  console.log(`proxy             : ${plan.proxyAddress}`);
  console.log(`current impl      : ${plan.expectedImplementation}`);
  console.log(`current library   : ${plan.expectedLibrary}`);
  console.log(`canonical fwd     : ${plan.forwarder}`);
  console.log(`new runtime bytes : ${plan.runtimeSize} / 24576`);
  console.log(`storage layout    : ${plan.storageLayoutKeccak}`);
  console.log(`upgrade selector  : ${plan.upgradeSelector} (upgradeToAndCall(newImpl, "0x"))`);
  console.log(`successor admin   : ${plan.successorAdmin} (${plan.successorAddress})`);
  console.log(`trusted forwarder : ${plan.forwarderOk}, non-forwarder ${plan.nonForwarderOk}`);
  console.log(
    `market(s)         : ${plan.before.markets
      .map((m) => `${m.id} active=${m.config.active} maxLev=${m.config.maxLeverage}`)
      .join("; ")}`,
  );
  console.log(`insurance fund    : ${plan.before.fund.balance}`);
  console.log(`paused            : ${plan.before.paused}`);
  assertPlanReady(plan);

  if (!broadcast) {
    console.log("\nDry run complete. Re-run with --broadcast to deploy the new library + implementation and upgrade.");
    return;
  }

  const hex = discoverKey(keyFolder, expectedSigner);
  const signer = new ethers.Wallet("0x" + hex, provider);
  const signerAddress = await signer.getAddress();
  if (signerAddress.toLowerCase() !== expectedSigner.toLowerCase()) {
    fail("discovered key does not derive the intended signer; refusing to sign");
  }
  console.log(`signer            : ${signerAddress}`);

  const result = await executeUpgrade({
    ethers,
    provider,
    signer,
    bundle,
    artifact,
    plan,
    strictState: false,
  });
  console.log("\n=== upgrade complete ===");
  console.log(JSON.stringify(
    {
      libraryAddress: result.libraryAddress,
      libraryTx: result.libraryTx,
      implementationAddress: result.implementationAddress,
      implementationTx: result.implementationTx,
      upgradeTx: result.upgradeTx,
      block: result.block,
      runtimeSize: result.runtimeSize,
      storageLayoutKeccak: result.storageLayoutKeccak,
      postUpgrade: {
        implementation: result.after.implementation,
        trustedForwarder: result.after.trustedForwarder,
        paused: result.after.paused,
        fundBalance: result.after.fund.balance,
        marketCount: result.after.markets.length,
      },
    },
    null,
    2,
  ));
  console.log(
    "\nRecord the new addresses in Coin/deployments/mainnet.json (or run the deploy\n" +
      "recorder on the repository host) and re-pin the installer if the bundle changed.",
  );
}

main().catch((error) => {
  console.error(`[perps-upgrade] FAILED: ${error.message}`);
  process.exitCode = 1;
});
