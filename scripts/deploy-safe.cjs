#!/usr/bin/env node
/**
 * Deploy the official Safe v1.4.1 (singleton + proxy factory + MultiSendCallOnly)
 * to OmniCoin and create a threshold-N proxy.
 *
 * THIS SCRIPT IS RUN BY THE FOUNDER, not by the agent host: the broadcast key
 * is his. It follows the key-discovery rule — it scans the key folder, derives
 * the address of every candidate key file, and selects the file whose address
 * is the intended signer. It never prints, logs, copies or temp-files the key,
 * never takes it as an argument, and never prompts for it.
 *
 * The Safe contracts are vendored unmodified from
 * safe-global/safe-smart-account v1.4.1 under `Coin/contracts-safe/` and built
 * with `hardhat.safe.config.js` (solc 0.7.6, optimizer 200, evm target berlin).
 * Build them once with:
 *   npx hardhat --config hardhat.safe.config.js compile
 *
 * USAGE
 *   # local self-test (five Hardhat accounts, threshold 3)
 *   SAFE_LOCAL=1 npx hardhat run scripts/deploy-safe.cjs --network hardhat
 *
 *   # dry run on mainnet (reads only, no key)
 *   node scripts/deploy-safe.cjs --owners 0xA,0xB,0xC,0xD,0xE --threshold 3
 *
 *   # broadcast (the script discovers the successor key by address)
 *   node scripts/deploy-safe.cjs --owners 0xA,0xB,0xC,0xD,0xE --threshold 3 --broadcast
 *
 * The owner set is changeable later by a 3-of-5 Safe transaction. A Safe whose
 * five keys are all one person adds delay, not separation; name five distinct
 * human-held addresses.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const ARTIFACTS = path.join(__dirname, "..", "artifacts-safe", "contracts-safe");
const MANIFEST = path.join(__dirname, "..", "deployments", "mainnet.json");
const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_SIGNER = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEFAULT_KEY_FOLDER =
  process.env.OB_KEY_FOLDER || (process.platform === "win32" ? "C:\\Users\\rickc\\ob-keys" : path.join(process.env.HOME || ".", "ob-keys"));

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

const ARTIFACT_PATHS = {
  Safe: "Safe.sol/Safe.json",
  SafeProxyFactory: "proxies/SafeProxyFactory.sol/SafeProxyFactory.json",
  SafeProxy: "proxies/SafeProxy.sol/SafeProxy.json",
  MultiSendCallOnly: "libraries/MultiSendCallOnly.sol/MultiSendCallOnly.json",
};

function artifact(name) {
  const rel = ARTIFACT_PATHS[name];
  if (!rel) fail(`unknown artifact ${name}`);
  const p = path.join(ARTIFACTS, rel);
  if (!fs.existsSync(p)) {
    fail(
      `missing artifact ${p}. Build the vendored Safe first:\n` +
        `  npx hardhat --config hardhat.safe.config.js compile`,
    );
  }
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

/** List candidate key files: *.pk, *.key, *.txt, extensionless. */
function candidateFiles(folder) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const out = [];
  for (const name of fs.readdirSync(folder)) {
    let st;
    try {
      st = fs.statSync(path.join(folder, name));
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 4096) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext === ".pk" || ext === ".key" || ext === ".txt" || ext === "") out.push(name);
  }
  return out;
}

/**
 * Find the file whose key derives `expected`. Prints file names and derived
 * addresses only (addresses are not secret), never the key.
 * @returns The 64-hex key (without 0x).
 */
function discoverKey(folder, expected) {
  const found = [];
  for (const file of candidateFiles(folder)) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(folder, file), "utf8").trim();
    } catch {
      continue;
    }
    const hex = raw.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) continue;
    try {
      found.push({ file, address: ethers.computeAddress("0x" + hex), hex });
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
  // Hardhat consumes `--network` before the script sees argv, so read the
  // runtime network name first and fall back to the flag then mainnet.
  let runtimeNetwork = null;
  try {
    runtimeNetwork = require("hardhat").network?.name ?? null;
  } catch {
    /* plain node invocation: no Hardhat runtime */
  }
  const networkName = runtimeNetwork || arg("--network") || "mainnet";
  // Local mode must be explicit: plain `node` also loads the Hardhat runtime
  // with its default in-process network, and the founder's run must target
  // OmniCoin, not a throwaway chain. Hardhat rejects task-specific flags, so
  // the switch is the SAFE_LOCAL environment variable.
  const local = process.env.SAFE_LOCAL === "1";
  const broadcast = has("--broadcast");
  const threshold = Number(arg("--threshold") || "3");
  const saltNonce = BigInt(arg("--salt-nonce") || String(Date.now()));
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const signerExpected = arg("--signer") || DEFAULT_SIGNER;

  let owners = (arg("--owners") || "").split(",").map((s) => s.trim()).filter(Boolean);
  let provider;
  let signer;
  if (local) {
    // Self-test: use the Hardhat accounts. Works when run through
    // `npx hardhat run --network hardhat`.
    const hre = require("hardhat");
    provider = hre.ethers.provider;
    const signers = await hre.ethers.getSigners();
    signer = signers[0];
    if (owners.length === 0) owners = signers.slice(0, 5).map((s) => s.address);
  } else {
    provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  }

  if (owners.length < threshold) fail(`need at least ${threshold} owners, got ${owners.length}`);
  for (const o of owners) {
    if (!ethers.isAddress(o)) fail(`owner is not an address: ${o}`);
  }
  if (new Set(owners.map((o) => o.toLowerCase())).size !== owners.length) {
    fail("owners must be distinct addresses");
  }
  if (threshold < 1 || threshold > owners.length) fail("threshold must be between 1 and the owner count");

  console.log("=== Safe v1.4.1 deployment ===");
  console.log(`mode        : ${local ? "LOCAL SELF-TEST" : broadcast ? "BROADCAST" : "DRY RUN (no transaction)"}`);
  console.log(`network     : ${networkName} (chain id ${(await provider.getNetwork()).chainId})`);
  console.log(`owners (${owners.length}) :`);
  for (const o of owners) console.log(`  ${o}`);
  console.log(`threshold   : ${threshold} of ${owners.length}`);
  console.log(`salt nonce  : ${saltNonce}`);
  console.log(`key folder  : ${local ? "(local Hardhat signer)" : keyFolder}`);
  console.log(`signer      : ${local ? signer.address : `${signerExpected} (discovered by address)`}`);

  if (!local && !broadcast) {
    console.log("\nDRY RUN — nothing deployed. Re-run with --broadcast to send.");
    console.log("The script will discover the signer key by deriving addresses in the key folder.");
    return;
  }

  if (!local) {
    process.env.OB_PK = discoverKey(keyFolder, signerExpected);
    signer = new ethers.Wallet("0x" + process.env.OB_PK, provider);
    delete process.env.OB_PK;
    if (signer.address.toLowerCase() !== signerExpected.toLowerCase()) {
      fail("discovered key does not derive the intended signer; refusing to sign");
    }
  }

  const deploy = async (name, args) => {
    const a = artifact(name);
    const factory = new ethers.ContractFactory(a.abi, a.bytecode, signer);
    const c = await factory.deploy(...args);
    await c.waitForDeployment();
    const address = await c.getAddress();
    const receipt = await c.deploymentTransaction().wait();
    console.log(`${name.padEnd(20)} ${address}  (tx ${receipt.hash})`);
    return { address, abi: a.abi };
  };

  const singleton = await deploy("Safe", []);
  const factory = await deploy("SafeProxyFactory", []);
  const multiSend = await deploy("MultiSendCallOnly", []);

  const safe = new ethers.Contract(singleton.address, singleton.abi, signer);
  const setupData = safe.interface.encodeFunctionData("setup", [
    owners,
    threshold,
    ethers.ZeroAddress, // no delegatecall at setup
    "0x",
    ethers.ZeroAddress, // no fallback handler
    ethers.ZeroAddress, // no payment token
    0,
    ethers.ZeroAddress, // no payment receiver
  ]);

  const factoryContract = new ethers.Contract(factory.address, factory.abi, signer);
  const tx = await factoryContract.createProxyWithNonce(singleton.address, setupData, saltNonce);
  const receipt = await tx.wait();
  const creation = receipt.logs
    .map((log) => {
      try {
        return factoryContract.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((e) => e && e.name === "ProxyCreation");
  if (!creation) fail("ProxyCreation event not found in the factory receipt");
  const proxyAddress = creation.args[0];
  console.log(`Safe proxy          ${proxyAddress}  (tx ${receipt.hash})`);

  // The factory's ProxyCreation event carries the singleton address; the
  // proxy delegates getOwners/getThreshold to it.
  const proxy = new ethers.Contract(proxyAddress, singleton.abi, provider);
  const [readOwners, readThreshold] = await Promise.all([
    proxy.getOwners(),
    proxy.getThreshold(),
  ]);
  const readSingleton = creation.args[1];
  console.log("-- read-back --");
  console.log(`  owners    : ${readOwners.join(", ")}`);
  console.log(`  threshold : ${readThreshold}`);
  console.log(`  singleton : ${readSingleton}`);

  if (readSingleton.toLowerCase() !== singleton.address.toLowerCase()) fail("singleton read-back mismatch");
  if (BigInt(readThreshold) !== BigInt(threshold)) fail("threshold read-back mismatch");
  if (
    readOwners.length !== owners.length ||
    readOwners.some((o, i) => o.toLowerCase() !== owners[i].toLowerCase())
  ) {
    fail("owner read-back mismatch");
  }

  if (local) {
    console.log("\nLOCAL SELF-TEST OK: singleton, factory, MultiSendCallOnly and a");
    console.log("threshold proxy were deployed and read back correctly.");
    return;
  }

  // Persist the addresses. Source commit is the Coin repo HEAD at run time.
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  let sourceCommit = "unknown";
  try {
    sourceCommit = require("node:child_process")
      .execSync("git rev-parse HEAD", { cwd: path.join(__dirname, "..") })
      .toString().trim();
  } catch {
    /* leave unknown */
  }
  manifest.contracts.Safe = proxyAddress;
  manifest.contracts.SafeSingleton = singleton.address;
  manifest.contracts.SafeProxyFactory = factory.address;
  manifest.contracts.SafeMultiSendCallOnly = multiSend.address;
  manifest.contracts.SafeDeployedAt = new Date().toISOString();
  manifest.contracts.SafeDeployTx = receipt.hash;
  manifest.contracts.SafeOwners = owners;
  manifest.contracts.SafeThreshold = threshold;
  manifest.contracts.SafeProvenance = {
    sourceCommit,
    upstream: "safe-global/safe-smart-account v1.4.1",
    solc: "0.7.6",
    optimizerRuns: 200,
    evmVersion: "berlin",
    singletonBytecodeKeccak: ethers.keccak256(await provider.getCode(singleton.address)),
  };
  fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\nmanifest: Safe addresses written to ${MANIFEST}`);
  console.log("\nNEXT:");
  console.log("  1. node scripts/sync-contract-addresses.js mainnet");
  console.log(`  2. deploy perps with --unpauser ${proxyAddress}`);
  console.log("  3. after the perps deploy, the Safe's owners can requestUnpause();");
  console.log("     ADMIN can still unpause immediately (the Safe is the delayed path).");
}

main().catch((error) => {
  console.error(`[deploy-safe] FAILED: ${error.message}`);
  process.exitCode = 1;
});
