#!/usr/bin/env node
/**
 * upgrade-oracle-stale-breaker.cjs — prepare the governance/timelock upgrade of
 * the live OmniPriceOracle proxy to the stale-aware circuit-breaker build.
 *
 * WHY THIS EXISTS
 * The live proxy's DEFAULT_ADMIN_ROLE is the governance timelock, so neither
 * the cold successor key nor the treasury key can call the proxy directly. The
 * upgrade has two timelocked stages:
 *   1. a routine governance proposal calls scheduleUpgrade(newImplementation)
 *      on the proxy (2 d vote delay + 7 d vote + 2 d timelock, then the oracle
 *      records pendingImplementation and its own 48 h UPGRADE_DELAY starts);
 *   2. after the 48 h UPGRADE_DELAY, a critical proposal calls
 *      upgradeToAndCall(newImplementation, "0x") (2 d + 7 d + 7 d timelock).
 *
 * COMMANDS
 *   plan [--implementation 0x…]
 *       Read-only. Confirms the live proxy implementation and timelock admin,
 *       checks the compiled artifact, and (with --implementation) prints the
 *       exact calldata and simulates scheduleUpgrade from the timelock.
 *   deploy [--broadcast] [--key-folder <dir>] [--out <file>]
 *       Deploy the new OmniPriceOracle implementation from the successor key.
 *       Dry run unless --broadcast. Writes the implementation address to
 *       oracle-stale-breaker-upgrade.json on success.
 *   calls --implementation 0x…
 *       Print the exact scheduleUpgrade / upgradeToAndCall calldata and the
 *       exact propose-action.cjs commands for both governance proposals.
 *
 * The signer key is selected by derived address (successor), never printed.
 * No transaction is sent without --broadcast (deploy only; governance steps use
 * propose-action.cjs and its own dry-run/propose commands).
 *
 * @file upgrade-oracle-stale-breaker.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const PROXY = "0xB4Fc75e626f39a86E4BB023bC6f654964f354c3e";
const OLD_IMPL = "0xa605141A21BA93C4d2B2A09B45a67a492B630c83";
const RECORDED_IMPL = "0x606F8604A749B1301679e41d7C2801143E96dFC0";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEPLOYER = "0x021868f2E3D49C059EF52B539AAa933B437e0321";
const ARBITER = "0x5169ce023c76f516710395BDad053d935C054aa2";
const GAS_PRICE = 100n;
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const DEFAULT_KEY_FOLDER =
  process.env.OB_KEY_FOLDER ||
  (process.platform === "win32"
    ? "C:\\Users\\rickc\\ob-keys"
    : path.join(os.homedir(), "ob-keys"));

const ARTIFACT_PATHS = [
  path.join(__dirname, "oracle-stale-breaker-artifacts.json"),
  path.join(__dirname, "..", "..", "artifacts", "contracts", "oracle", "OmniPriceOracle.sol", "OmniPriceOracle.json"),
];

const ORACLE_ABI = [
  "function pendingImplementation() view returns (address)",
  "function upgradeScheduledAt() view returns (uint256)",
  "function UPGRADE_DELAY() view returns (uint256)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function minValidators() view returns (uint256)",
  "function consensusTolerance() view returns (uint256)",
  "function stalenessThreshold() view returns (uint256)",
  "function circuitBreakerThreshold() view returns (uint256)",
  "function minimumSources() view returns (uint256)",
  "function latestConsensusPrice(address) view returns (uint256)",
  "function lastUpdateTimestamp(address) view returns (uint256)",
  "function isStale(address) view returns (bool)",
  "function scheduleUpgrade(address)",
  "function upgradeToAndCall(address,bytes) payable",
];
const GOV_ABI = [
  "function votingDelay() view returns (uint256)",
  "function votingPeriod() view returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
];
const TIMELOCK_ABI = [
  "function getMinDelay() view returns (uint256)",
  "function CRITICAL_DELAY() view returns (uint256)",
  "function isCriticalSelector(bytes4) view returns (bool)",
];

const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}

function fail(message) {
  console.error(`\nSTOP: ${message}`);
  process.exit(1);
}

/** Find the file whose key derives `expected`; never print the key. */
function discoverKey(folder, expected) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    const full = path.join(folder, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 65536) continue;
    let raw;
    try {
      raw = fs.readFileSync(full, "utf8").trim();
    } catch {
      continue;
    }
    const match = raw.match(/(?:0x)?[0-9a-fA-F]{64}/);
    if (!match) continue;
    const hex = match[0].startsWith("0x") ? match[0] : `0x${match[0]}`;
    try {
      const wallet = new ethers.Wallet(hex);
      found.push({ file: name, address: wallet.address });
      if (wallet.address.toLowerCase() === expected.toLowerCase()) {
        return { file: name, address: wallet.address, key: hex };
      }
    } catch {
      /* not a key */
    }
  }
  fail(
    `no key in ${folder} derives ${expected}. Found: ${
      found.map((f) => `${f.file} -> ${f.address}`).join(", ") || "(none)"
    }`,
  );
}

function readArtifact() {
  const artifactPath = arg("--artifact") || ARTIFACT_PATHS.find((p) => fs.existsSync(p));
  if (!artifactPath || !fs.existsSync(artifactPath)) {
    fail("compiled artifact not found; run `npx hardhat compile` in Coin first");
  }
  const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  if (!artifact.bytecode || artifact.bytecode === "0x") fail(`artifact has no bytecode: ${artifactPath}`);
  const runtime = artifact.deployedBytecode || artifact.bytecode;
  return {
    artifactPath,
    abi: artifact.abi,
    bytecode: artifact.bytecode,
    runtimeBytes: (runtime.length - 2) / 2,
    runtimeKeccak: ethers.keccak256(runtime),
    bytecodeKeccak: ethers.keccak256(artifact.bytecode),
  };
}

async function main() {
  const command = process.argv[2] || "plan";
  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (net.chainId !== BigInt(CHAIN_ID)) fail(`RPC is chain ${net.chainId}, expected ${CHAIN_ID}`);
  const block = await provider.getBlock("latest");
  const oracle = new ethers.Contract(PROXY, ORACLE_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  const gov = new ethers.Contract("0xa812904860c615FeCE377F17F87670EcA0E0899c", GOV_ABI, provider);
  const liveImpl = ethers.getAddress(
    `0x${(await provider.getStorage(PROXY, IMPL_SLOT)).slice(-40)}`,
  );

  if (command === "plan" || command === "calls") {
    const artifact = readArtifact();
    const params = await Promise.all([
      oracle.minValidators(),
      oracle.consensusTolerance(),
      oracle.stalenessThreshold(),
      oracle.circuitBreakerThreshold(),
      oracle.minimumSources(),
      oracle.pendingImplementation(),
      oracle.upgradeScheduledAt(),
      oracle.UPGRADE_DELAY(),
      oracle.latestConsensusPrice(XOM),
      oracle.lastUpdateTimestamp(XOM),
      oracle.isStale(XOM),
    ]);
    const adminRole = await oracle.DEFAULT_ADMIN_ROLE();
    const [timelockAdmin, successorAdmin, votingDelay, votingPeriod, minDelay, criticalDelay] =
      await Promise.all([
        oracle.hasRole(adminRole, TIMELOCK),
        oracle.hasRole(adminRole, SUCCESSOR),
        gov.votingDelay(),
        gov.votingPeriod(),
        timelock.getMinDelay(),
        timelock.CRITICAL_DELAY(),
      ]);

    console.log("=== OmniPriceOracle stale-breaker upgrade plan ===");
    console.log(`chain            : ${CHAIN_ID}, block ${block.number}`);
    console.log(`proxy            : ${PROXY}`);
    console.log(`live impl slot   : ${liveImpl}`);
    console.log(`expected old impl: ${OLD_IMPL} (equal: ${liveImpl.toLowerCase() === OLD_IMPL.toLowerCase()})`);
    console.log(`manifest record  : ${RECORDED_IMPL} (never activated; live slot is authoritative)`);
    console.log(`timelock admin   : ${timelockAdmin}`);
    console.log(`successor admin  : ${successorAdmin} (must be false; governance only)`);
    console.log(`timelock delays  : routine ${Number(minDelay) / 86400} d, critical ${Number(criticalDelay) / 86400} d`);
    console.log(`governance       : ${Number(votingDelay) / 86400} d delay + ${Number(votingPeriod) / 86400} d vote`);
    console.log(`parameters       : minValidators=${params[0]} tolerance=${params[1]} bps staleness=${params[2]} s breaker=${params[3]} bps minimumSources=${params[4]}`);
    console.log(`pending upgrade  : ${params[5]} at ${params[6]} (delay ${Number(params[7]) / 3600} h)`);
    console.log(`XOM consensus    : ${params[8]} lastUpdate=${params[9]} (${new Date(Number(params[9]) * 1000).toISOString()}) stale=${params[10]}`);
    console.log(`artifact         : ${artifact.artifactPath}`);
    console.log(`runtime size     : ${artifact.runtimeBytes} / 24576 bytes`);
    console.log(`runtime keccak   : ${artifact.runtimeKeccak}`);
    console.log(`bytecode keccak  : ${artifact.bytecodeKeccak}`);
    if (artifact.runtimeBytes > 24576) fail("compiled runtime exceeds EIP-170 24576-byte limit");

    if (liveImpl.toLowerCase() !== OLD_IMPL.toLowerCase()) {
      fail(`live implementation is ${liveImpl}, expected the recorded ${OLD_IMPL}; reconcile before upgrading`);
    }
    if (!timelockAdmin) fail("timelock does not hold DEFAULT_ADMIN_ROLE on the proxy");
    if (successorAdmin) fail("successor unexpectedly holds DEFAULT_ADMIN_ROLE; plan assumes timelock-only governance");

    const implementation = arg("--implementation");
    if (implementation !== null) {
      if (!ethers.isAddress(implementation)) fail(`--implementation is not an address: ${implementation}`);
      const impl = ethers.getAddress(implementation);
      const implCode = await provider.getCode(impl);
      if (implCode === "0x") fail(`no contract at implementation ${impl}`);
      const implRuntimeBytes = (implCode.length - 2) / 2;
      if (implRuntimeBytes !== artifact.runtimeBytes) {
        fail(`implementation runtime is ${implRuntimeBytes} bytes, artifact expects ${artifact.runtimeBytes}`);
      }
      const iface = new ethers.Interface(ORACLE_ABI);
      const scheduleData = iface.encodeFunctionData("scheduleUpgrade", [impl]);
      const upgradeData = iface.encodeFunctionData("upgradeToAndCall", [impl, "0x"]);
      console.log("");
      console.log(`implementation   : ${impl}`);
      console.log(`scheduleUpgrade  : ${scheduleData}`);
      const scheduleCritical = await timelock.isCriticalSelector(scheduleData.slice(0, 10));
      const upgradeCritical = await timelock.isCriticalSelector(upgradeData.slice(0, 10));
      console.log(`  critical?      : ${scheduleCritical} (${scheduleCritical ? "CRITICAL" : "routine"})`);
      console.log(`upgradeToAndCall : ${upgradeData}`);
      console.log(`  critical?      : ${upgradeCritical} (${upgradeCritical ? "CRITICAL" : "routine"})`);
      try {
        await provider.call({ from: TIMELOCK, to: PROXY, data: scheduleData });
        console.log("simulate scheduleUpgrade from timelock: OK");
      } catch (error) {
        fail(`scheduleUpgrade simulation failed: ${error.shortMessage || error.message}`);
      }
      console.log("");
      console.log("Proposal 1 (routine, scheduleUpgrade, ~11 days):");
      console.log(
        `  node scripts/founder/propose-action.cjs drypropose --target ${PROXY} --calldata ${scheduleData} --description "Oracle stale-breaker upgrade: scheduleUpgrade(${impl}) -- breaker treats a consensus older than stalenessThreshold as no previous price; governance timelock 48h starts after execution"`,
      );
      console.log(
        `  node scripts/founder/propose-action.cjs propose --target ${PROXY} --calldata ${scheduleData} --description "Oracle stale-breaker upgrade: scheduleUpgrade(${impl}) -- breaker treats a consensus older than stalenessThreshold as no previous price; governance timelock 48h starts after execution"`,
      );
      console.log("  then vote / queue / execute with the same --target/--calldata/--description and --id <id>");
      console.log("Proposal 2 (critical, upgradeToAndCall, only after Proposal 1 executes + 48h UPGRADE_DELAY):");
      console.log(
        `  node scripts/founder/propose-action.cjs propose --target ${PROXY} --calldata ${upgradeData} --description "Oracle stale-breaker upgrade: execute upgradeToAndCall(${impl}, 0x) after 48h UPGRADE_DELAY"`,
      );
      console.log("  then vote / queue / execute; after execute verify live EIP-1967 slot = implementation and all five gateways resume submissions.");
    } else {
      console.log("\nPass --implementation <address> after `deploy --broadcast` to print calldata and simulate.");
    }
    return;
  }

  if (command === "deploy") {
    const artifact = readArtifact();
    if (artifact.runtimeBytes > 24576) fail("compiled runtime exceeds EIP-170 24576-byte limit");
    const broadcast = process.argv.includes("--broadcast");
    const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
    const outFile = arg("--out") || path.join(process.cwd(), "oracle-stale-breaker-upgrade.json");
    console.log("=== deploy OmniPriceOracle implementation ===");
    console.log(`proxy            : ${PROXY}`);
    console.log(`live impl        : ${liveImpl}`);
    console.log(`runtime size     : ${artifact.runtimeBytes} / 24576`);
    console.log(`runtime keccak   : ${artifact.runtimeKeccak}`);
    console.log(`mode             : ${broadcast ? "BROADCAST" : "dry run (nothing sent)"}`);
    const found = discoverKey(keyFolder, SUCCESSOR);
    console.log(`signer           : ${found.address} (${found.file})`);
    if (found.address.toLowerCase() === DEPLOYER.toLowerCase()) fail("refusing compromised deployer key");
    const signer = new ethers.Wallet(found.key, provider);
    const balance = await provider.getBalance(signer.address);
    console.log(`signer balance   : ${ethers.formatEther(balance)} XOM`);
    // Estimate the creation gas from the live chain. A fixed 3,000,000 limit was
    // too low: the 2026-12-26 broadcast used exactly 3,000,000 gas and reverted
    // (tx 0x9197b67e…1a8a, block 4106003); eth_estimateGas returns ~3,132,460.
    let estimate;
    try {
      estimate = await provider.estimateGas({ from: signer.address, data: artifact.bytecode });
    } catch (e) {
      fail(`deployment gas estimate failed: ${e.shortMessage || e.message}`);
    }
    const gasLimit = (estimate * 125n) / 100n + 50_000n;
    console.log(`estimated deploy gas  : ${estimate.toString()} (gasLimit ${gasLimit.toString()}, gas price ${GAS_PRICE} wei)`);
    if (!broadcast) {
      const feeData = await provider.getFeeData().catch(() => null);
      console.log(`fee data available    : ${feeData ? "yes" : "no"}`);
      console.log("\nDry run complete — re-run with --broadcast to deploy the implementation.");
      return;
    }
    const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
    const contract = await factory.deploy({
      gasLimit,
      maxFeePerGas: GAS_PRICE,
      maxPriorityFeePerGas: 1n,
    });
    const tx = contract.deploymentTransaction();
    console.log(`sent             : ${tx.hash}`);
    await contract.waitForDeployment();
    const address = await contract.getAddress();
    const receipt = await tx.wait(1);
    if (!receipt || receipt.status !== 1) fail(`deployment failed in ${tx.hash}`);
    const runtime = await provider.getCode(address);
    const runtimeKeccak = ethers.keccak256(runtime);
    console.log(`implementation   : ${address}`);
    console.log(`block            : ${receipt.blockNumber}`);
    console.log(`runtime keccak   : ${runtimeKeccak}`);
    if (fs.existsSync(outFile)) fail(`refusing to overwrite existing ${outFile}; pass --out <file>`);
    fs.writeFileSync(
      outFile,
      `${JSON.stringify(
        {
          proxy: PROXY,
          previousImplementation: liveImpl,
          implementation: address,
          deployTx: tx.hash,
          block: receipt.blockNumber,
          runtimeKeccak,
          artifactRuntimeKeccak: artifact.runtimeKeccak,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
    console.log(`recorded         : ${outFile}`);
    console.log(`next             : node scripts/founder/upgrade-oracle-stale-breaker.cjs plan --implementation ${address}`);
    return;
  }

  fail(`unknown command ${command} (use plan | deploy | calls)`);
}

main().catch((error) => {
  console.error(`[upgrade-oracle-stale-breaker] FAILED: ${error.message}`);
  process.exit(1);
});
