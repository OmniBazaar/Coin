#!/usr/bin/env node
/**
 * proposal-marketplace.cjs — get the marketplace back online.
 *
 * The live proxy 0xaf0734938801b9f7E1C6d83c78Dfd0667607AA2a has been PAUSED since
 * block 432544 (2026-05-24), paused by the retired deployer key. Every listing path
 * reverts with EnforcedPause() today, and the WebApp's listing client resolves this
 * exact address, so listing creation is dead. `unpause()` is a hardcoded CRITICAL
 * selector on OmniTimelockController, so there is no path faster than one governance
 * cycle.
 *
 * TWO MODES
 *
 *   --unpause-only                     1 action. Unpauses the contract as it stands.
 *                                      Leaves no guardian-pause capability and leaves
 *                                      the redundant 48-hour internal upgrade delay.
 *
 *   --impl 0x<implementation>          2 actions. Swaps in the patched implementation
 *                                      (pause split onto PAUSER_ROLE, 48-hour internal
 *                                      upgrade delay removed), seeds the pause role on
 *                                      the timelock, and unpauses — one cycle. Requires
 *                                      the new implementation deployed first.
 *
 * The unpause is deliberately SECOND, not last: `initializeV2(pauser)` seeds
 * PAUSER_ROLE on the timelock, so the timelock itself can unpause in the same batch.
 * Handing the role to the PauseController first would push reopening out by three
 * guardian approvals plus the one-hour challenge.
 *
 * USAGE (from the folder that holds your .pk files):
 *   node proposal-marketplace.cjs --unpause-only --key-dir .
 *   node proposal-marketplace.cjs --unpause-only --key-dir . --execute
 *   node proposal-marketplace.cjs --impl 0xNewImpl --key-dir .
 *   node proposal-marketplace.cjs --impl 0xNewImpl --key-dir . --execute
 *
 * Read-only without --execute. The key is selected BY DERIVED ADDRESS and never printed.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const MARKETPLACE = "0xaf0734938801b9f7E1C6d83c78Dfd0667607AA2a";
const PROPOSAL_SENDER = "0x5169ce023c76f516710395bdad053d935c054aa2";
const PROPOSAL_TYPE_CRITICAL = 1;

const govAbi = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function votingDelay() view returns (uint256)",
  "function votingPeriod() view returns (uint256)",
];
const marketAbi = [
  "function paused() view returns (bool)",
  "function unpause()",
  "function UPGRADE_DELAY() view returns (uint256)",
  "function pendingImplementation() view returns (address)",
  "function upgradeToAndCall(address newImplementation, bytes data) payable",
];
const timelockAbi = [
  "function CRITICAL_DELAY() view returns (uint256)",
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
];

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = "C:\\Users\\rickc\\ob-keys";
  let impl = null;
  let unpauseOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") continue;
    if (arg === "--unpause-only") {
      unpauseOnly = true;
    } else if (arg === "--key-dir") {
      keyDir = argv[i + 1] ?? keyDir;
      i += 1;
    } else if (arg.startsWith("--key-dir=")) {
      keyDir = arg.slice("--key-dir=".length);
    } else if (arg === "--impl") {
      impl = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith("--impl=")) {
      impl = arg.slice("--impl=".length);
    } else {
      throw new Error(
        `unknown argument: ${arg} (use --unpause-only | --impl 0x… , with --key-dir <path> [--execute])`,
      );
    }
  }
  if (!unpauseOnly && !impl) {
    throw new Error("choose a mode: --unpause-only, or --impl 0x<new implementation>");
  }
  if (unpauseOnly && impl) {
    throw new Error("--unpause-only and --impl are mutually exclusive");
  }
  return { keyDir, impl, unpauseOnly, execute: argv.includes("--execute") };
}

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

const human = (s) => {
  const n = Number(s);
  const d = Math.floor(n / 86400);
  const h = Math.floor((n % 86400) / 3600);
  return [d ? `${d}d` : "", h ? `${h}h` : ""].filter(Boolean).join(" ") || "0h";
};

async function main() {
  const { keyDir, impl, unpauseOnly, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const gov = new ethers.Contract(GOVERNOR, govAbi, provider);
  const market = new ethers.Contract(MARKETPLACE, marketAbi, provider);
  const timelock = new ethers.Contract(TIMELOCK, timelockAbi, provider);

  const [paused, upgradeDelay, pendingImpl, criticalDelay, unpauseCritical, upgradeCritical] =
    await Promise.all([
      market.paused(),
      market.UPGRADE_DELAY(),
      market.pendingImplementation(),
      timelock.CRITICAL_DELAY(),
      timelock.isCriticalSelector("0x3f4ba83a"),
      timelock.isCriticalSelector("0x4f1ef286"),
    ]);

  if (!paused) {
    console.log("The marketplace is already unpaused — nothing to propose.");
    return;
  }
  if (!unpauseCritical) {
    throw new Error("unpause() is not critical on the timelock — this script's assumption is wrong, stop.");
  }
  if (pendingImpl !== ethers.ZeroAddress) {
    console.log(`note: the marketplace already has a pending implementation ${pendingImpl}`);
  }

  const marketIface = new ethers.Interface(marketAbi);
  const calls = [];

  if (!unpauseOnly) {
    if (!ethers.isAddress(impl) || impl === ethers.ZeroAddress) {
      throw new Error(`invalid --impl address: ${impl}`);
    }
    if ((await provider.getCode(impl)) === "0x") {
      throw new Error(`${impl} has no code on chain ${CHAIN_ID} — deploy the implementation first.`);
    }
    if (!upgradeCritical) {
      throw new Error("upgradeToAndCall is not critical on the timelock — stop, the assumption is wrong.");
    }
    // initializeV2(address) seeds PAUSER_ROLE on the address passed.
    const initData = ethers.concat([
      ethers.id("initializeV2(address)").slice(0, 10),
      ethers.zeroPadValue(TIMELOCK, 32),
    ]);
    calls.push({
      label: `upgradeToAndCall(${impl}, initializeV2(timelock))`,
      target: MARKETPLACE,
      data: marketIface.encodeFunctionData("upgradeToAndCall", [impl, initData]),
    });
  }

  calls.push({
    label: "unpause() — reopen listings",
    target: MARKETPLACE,
    data: marketIface.encodeFunctionData("unpause"),
  });

  const [delay, period, threshold, blockNumber] = await Promise.all([
    gov.votingDelay(),
    gov.votingPeriod(),
    gov.proposalThreshold(),
    provider.getBlockNumber(),
  ]);
  const power = await gov.getVotingPowerAt(PROPOSAL_SENDER, blockNumber - 1);

  console.log("chain            : 88008 (OmniCoin L1)");
  console.log("marketplace      :", MARKETPLACE);
  console.log("currently paused :", paused, `(internal UPGRADE_DELAY ${human(upgradeDelay)})`);
  console.log("mode             :", unpauseOnly ? "UNPAUSE ONLY" : `UPGRADE + UNPAUSE (impl ${impl})`);
  console.log("timelock delay   :", human(criticalDelay), "(critical)");
  console.log("");
  calls.forEach((c, i) => {
    console.log(`call ${i + 1}: ${c.label}`);
    console.log("  to      :", c.target);
    console.log("  calldata:", c.data);
  });

  const now = BigInt(Math.floor(Date.now() / 1000));
  const voteStart = now + delay;
  const voteEnd = voteStart + period;
  const executable = voteEnd + criticalDelay;
  const fmt = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");
  console.log("");
  console.log("schedule if submitted now:");
  console.log("  voting opens :", fmt(voteStart));
  console.log("  voting closes:", fmt(voteEnd));
  console.log("  executable   :", fmt(executable));
  console.log("");
  console.log("voting power     :", power.toString());
  console.log("threshold        :", threshold.toString());

  if (power < threshold) {
    console.log("\n🛑 The proposal account is below proposalThreshold — do not execute.");
    process.exitCode = 1;
    return;
  }

  const DESCRIPTION = unpauseOnly
    ? "Marketplace: unpause. The live marketplace proxy has been paused since block 432544 (2026-05-24), paused by the retired deployer key; every listing path reverts with EnforcedPause and listing creation in the WebApp is dead. This proposal calls unpause() and changes nothing else."
    : `Marketplace: upgrade to ${impl} and unpause in one batch. Installs the patched implementation (pause split onto PAUSER_ROLE so a guardian can stop it and three can restart it, redundant 48-hour internal upgrade delay removed), seeds PAUSER_ROLE on the timelock via initializeV2, then reopens listings. The contract has been paused since block 432544 (2026-05-24).`;

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to submit.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = gov.connect(wallet.connect(provider));
  const before = await gov.proposalCount();
  const tx = await connected.propose(
    PROPOSAL_TYPE_CRITICAL,
    calls.map((c) => c.target),
    calls.map(() => 0n),
    calls.map((c) => c.data),
    DESCRIPTION,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 1_500_000n },
  );
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for the receipt…`);
  const receipt = await tx.wait();
  const id = await gov.proposalCount();
  console.log(`status ${receipt.status} in block ${receipt.blockNumber}`);
  console.log(`proposal id: ${id.toString()} (was ${before.toString()})`);
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
