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
 *
 * TWO WAYS TO RUN:
 *   (a) The founder's desktop: `deploy-safe.cjs` sits next to
 *       `safe-artifacts.json` (ABI + creation bytecode, with a keccak of each
 *       bytecode). Only Node 18+ and the `ethers` package are required — no
 *       Hardhat, no repo checkout, no compile step. The bundle is integrity
 *       checked on load.
 *   (b) In the repo: build the vendored sources once with
 *       `npx hardhat --config hardhat.safe.config.js compile`; this script falls
 *       back to `artifacts-safe/` when the bundle is absent.
 *
 * USAGE
 *   # local self-test (five Hardhat accounts, threshold 3)
 *   SAFE_LOCAL=1 npx hardhat run scripts/deploy-safe.cjs --network hardhat
 *
 *   # dry run on mainnet (reads only, no key; prints the predicted addresses)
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

/**
 * Find the `ethers` package without assuming the script sits inside a repo. The
 * founder's copy lives on the Desktop while `ethers` is installed next to his
 * key folder (`C:\Users\rickc\ob-keys`), and Node resolves modules relative to
 * the script, not the working directory. Try every plausible root, then the
 * normal resolution.
 */
function loadEthers() {
  const tried = [];
  const kfFlag = (() => {
    const i = process.argv.indexOf("--key-folder");
    return i === -1 ? null : process.argv[i + 1];
  })();
  const candidates = [__dirname, process.cwd(), path.join(__dirname, "..")];
  if (kfFlag) candidates.push(kfFlag);
  if (process.env.OB_KEY_FOLDER) candidates.push(process.env.OB_KEY_FOLDER);
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home) candidates.push(path.join(home, "ob-keys"));
  for (const c of candidates) {
    try {
      return require(require.resolve("ethers", { paths: [c] }));
    } catch {
      tried.push(c);
    }
  }
  try {
    return require("ethers");
  } catch {
    /* fall through to the message */
  }
  throw new Error(
    "cannot find the ethers package. Install it once, in PowerShell:\n" +
      "  cd $env:USERPROFILE\\ob-keys\n" +
      "  npm init -y\n" +
      "  npm install ethers@6\n" +
      `Searched: ${tried.join(", ")}`,
  );
}

const { ethers } = loadEthers();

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

/**
 * The self-contained bundle for a machine that has no Hardhat build. Looked up
 * next to the script (the founder's download folder) and in the repo's
 * `scripts/founder/` directory. Each bytecode carries its own keccak so a
 * truncated or edited bundle is refused rather than deployed.
 */
function loadBundle() {
  const candidates = [
    path.join(__dirname, "safe-artifacts.json"),
    path.join(__dirname, "founder", "safe-artifacts.json"),
    path.join(__dirname, "..", "scripts", "founder", "safe-artifacts.json"),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      return { path: p, data: JSON.parse(fs.readFileSync(p, "utf8")) };
    } catch (error) {
      fail(`artifact bundle ${p} is not valid JSON: ${error.message}`);
    }
  }
  return null;
}

const BUNDLE = loadBundle();

function artifact(name) {
  if (BUNDLE && BUNDLE.data.contracts && BUNDLE.data.contracts[name]) {
    const a = BUNDLE.data.contracts[name];
    if (!a.abi || !a.bytecode || !a.bytecode.startsWith("0x")) {
      fail(`artifact bundle ${BUNDLE.path} has an incomplete ${name} entry`);
    }
    if (a.creationKeccak) {
      const got = ethers.keccak256(a.bytecode);
      if (got.toLowerCase() !== String(a.creationKeccak).toLowerCase()) {
        fail(`artifact bundle is corrupt: ${name} creation bytecode is ${got}, bundle says ${a.creationKeccak}`);
      }
    }
    return a;
  }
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
  const networkName = process.env.SAFE_LOCAL === "1" ? runtimeNetwork || "hardhat" : arg("--network") || "mainnet";
  // Local mode must be explicit: plain `node` also loads the Hardhat runtime
  // with its default in-process network, and the founder's run must target
  // OmniCoin, not a throwaway chain. Hardhat rejects task-specific flags, so
  // the switch is the SAFE_LOCAL environment variable.
  const local = process.env.SAFE_LOCAL === "1";
  const broadcast = has("--broadcast");
  const threshold = Number(arg("--threshold") || "3");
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

  // Deterministic salt: the same owner set and threshold always produce the
  // same salt, so the dry run can predict the exact proxy address the broadcast
  // will create. An explicit --salt-nonce still wins.
  const saltNonce = BigInt(
    arg("--salt-nonce") || BigInt(ethers.id(`omni-safe:${owners.join(",").toLowerCase()}:${threshold}`).slice(0, 18)),
  );

  console.log("=== Safe v1.4.1 deployment ===");
  console.log(`mode        : ${local ? "LOCAL SELF-TEST" : broadcast ? "BROADCAST" : "DRY RUN (no transaction)"}`);
  console.log(`network     : ${networkName} (chain id ${(await provider.getNetwork()).chainId})`);
  console.log(`owners (${owners.length}) :`);
  for (const o of owners) console.log(`  ${o}`);
  console.log(`threshold   : ${threshold} of ${owners.length}`);
  console.log(`salt nonce  : ${saltNonce}`);
  console.log(`key folder  : ${local ? "(local Hardhat signer)" : keyFolder}`);
  console.log(`signer      : ${local ? signer.address : `${signerExpected} (discovered by address)`}`);

  // Read-only key discovery check. Never deploys, never prints the key.
  if (has("--key-check") && !local) {
    console.log(`\nChecking ${keyFolder} for a file that derives ${signerExpected} ...`);
    const hex = discoverKey(keyFolder, signerExpected);
    console.log(`OK: the key file above derives ${ethers.computeAddress("0x" + hex)}. Nothing was sent.`);
    return;
  }

  // One canonical setup payload, used for the prediction and the broadcast.
  const safeArtifact = artifact("Safe");
  const safeInterface = new ethers.Interface(safeArtifact.abi);
  const setupData = safeInterface.encodeFunctionData("setup", [
    owners,
    threshold,
    ethers.ZeroAddress, // no delegatecall at setup
    "0x",
    ethers.ZeroAddress, // no fallback handler
    ethers.ZeroAddress, // no payment token
    0,
    ethers.ZeroAddress, // no payment receiver
  ]);

  // Predict the four addresses this run will create. The three contracts are
  // CREATE from the signer's current nonce; the proxy is CREATE2 from the
  // factory with salt keccak256(abi.encodePacked(keccak256(setupData), nonce)).
  // A dry run therefore shows the exact Safe address, and the broadcast checks
  // the prediction against what actually landed.
  const deployFrom = local ? signer.address : signerExpected;
  let predicted = null;
  try {
    const nonce = await provider.getTransactionCount(deployFrom);
    const singletonPred = ethers.getCreateAddress({ from: deployFrom, nonce });
    const factoryPred = ethers.getCreateAddress({ from: deployFrom, nonce: nonce + 1 });
    const multiSendPred = ethers.getCreateAddress({ from: deployFrom, nonce: nonce + 2 });
    const deploymentData = ethers.concat([
      artifact("SafeProxy").bytecode,
      ethers.zeroPadValue(singletonPred, 32),
    ]);
    const salt = ethers.keccak256(
      ethers.solidityPacked(["bytes32", "uint256"], [ethers.keccak256(setupData), saltNonce]),
    );
    predicted = {
      nonce,
      singleton: singletonPred,
      factory: factoryPred,
      multiSend: multiSendPred,
      proxy: ethers.getCreate2Address(factoryPred, salt, ethers.keccak256(deploymentData)),
    };
    console.log(`signer nonce: ${predicted.nonce} (predicts the addresses below)`);
    console.log("predicted addresses:");
    console.log(`  Safe singleton     ${predicted.singleton}`);
    console.log(`  Safe proxy factory ${predicted.factory}`);
    console.log(`  MultiSendCallOnly  ${predicted.multiSend}`);
    console.log(`  Safe proxy         ${predicted.proxy}   <-- the treasury Safe`);
  } catch (error) {
    console.log(`(address prediction unavailable: ${error.message})`);
  }
  if (BUNDLE) console.log(`artifacts   : ${BUNDLE.data.upstream}, ${BUNDLE.data.solc} (bundle ${BUNDLE.path})`);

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

  const deploy = async (name, args, predictedAddress) => {
    const a = artifact(name);
    const factory = new ethers.ContractFactory(a.abi, a.bytecode, signer);
    const c = await factory.deploy(...args);
    await c.waitForDeployment();
    const address = await c.getAddress();
    const receipt = await c.deploymentTransaction().wait();
    const predictedNote =
      predictedAddress && predictedAddress.toLowerCase() !== address.toLowerCase()
        ? `  [WARNING: predicted ${predictedAddress}]`
        : predictedAddress
          ? "  [matches the dry-run prediction]"
          : "";
    console.log(`${name.padEnd(20)} ${address}  (tx ${receipt.hash})${predictedNote}`);
    return { address, abi: a.abi };
  };

  const singleton = await deploy("Safe", [], predicted && predicted.singleton);
  const factory = await deploy("SafeProxyFactory", [], predicted && predicted.factory);
  const multiSend = await deploy("MultiSendCallOnly", [], predicted && predicted.multiSend);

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
  if (predicted && predicted.proxy.toLowerCase() !== proxyAddress.toLowerCase()) {
    console.log(`WARNING: the dry run predicted ${predicted.proxy}; the deployed proxy is ${proxyAddress}.`);
    console.log("         Use the deployed address printed above, and the read-back below as the proof.");
  } else if (predicted) {
    console.log("Safe proxy          matches the dry-run prediction");
  }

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

  // Persist the addresses when this copy sits inside the repo. The founder's
  // desktop copy has no manifest; the printed addresses and read-back are the
  // record there, and the server-side sync writes the manifest after he sends
  // them back.
  if (!fs.existsSync(MANIFEST)) {
    console.log("\nNo deployments/mainnet.json next to this script (founder desktop copy).");
    console.log("Addresses to record on the server:");
    console.log(`  Safe: ${proxyAddress}`);
    console.log(`  SafeSingleton: ${singleton.address}`);
    console.log(`  SafeProxyFactory: ${factory.address}`);
    console.log(`  SafeMultiSendCallOnly: ${multiSend.address}`);
    console.log(`  owners: ${owners.join(",")}`);
    console.log(`  threshold: ${threshold}`);
    return;
  }

  // Source commit is the Coin repo HEAD at run time.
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
    viaIR: false,
    evmVersion: "berlin",
    // 0.7.6 has no `bytecodeHash: none`; the Safe build uses default ipfs
    // metadata from hardhat.safe.config.js.
    bytecodeHash: "ipfs",
    implementationBytecodeKeccak: ethers.keccak256(await provider.getCode(singleton.address)),
    singletonBytecodeKeccak: ethers.keccak256(await provider.getCode(singleton.address)),
    deployedAt: new Date().toISOString(),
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
