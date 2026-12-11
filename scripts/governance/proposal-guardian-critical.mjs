#!/usr/bin/env node
/**
 * proposal-guardian-critical.mjs — make guardian roster edits critical.
 *
 * The guardian roster is the root of unpause authority. Today addGuardian()
 * (0xa526d83b) and removeGuardian() (0x71404156) are ROUTINE (48-hour) timelock
 * actions. This proposal calls the timelock's own addCriticalSelector() for
 * both, so future roster edits take the 7-day CRITICAL path.
 *
 * addCriticalSelector() is itself a hardcoded critical selector, so this
 * proposal is CRITICAL and the timelock delay is 7 days. The call is a
 * self-call: the timelock schedules a transaction whose target is the timelock,
 * and when it executes, msg.sender == address(this), which is the function's
 * only allowed caller.
 *
 * Idempotent: a selector that is already critical is skipped.
 *
 * USAGE (from the folder that holds your .pk files):
 *   node proposal-guardian-critical.mjs --key-dir C:\Users\rickc\ob-keys
 *   node proposal-guardian-critical.mjs --key-dir C:\Users\rickc\ob-keys --execute
 *
 * Read-only without --execute. The key is chosen BY DERIVED ADDRESS and never
 * printed.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL ?? "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const PROPOSAL_SENDER = "0x5169ce023c76f516710395bdad053d935c054aa2";
const PROPOSAL_TYPE_CRITICAL = 1;

const ADD_GUARDIAN = "0xa526d83b"; // addGuardian(address)
const REMOVE_GUARDIAN = "0x71404156"; // removeGuardian(address)

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
];

const TIMELOCK_ABI = [
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
  "function addCriticalSelector(bytes4 selector)",
  "function getMinDelay() view returns (uint256)",
];

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = "C:\\Users\\rickc\\ob-keys";
  let sender = PROPOSAL_SENDER;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") continue;
    if (arg === "--key-dir") {
      keyDir = argv[i + 1] ?? keyDir;
      i += 1;
    } else if (arg.startsWith("--key-dir=")) {
      keyDir = arg.slice("--key-dir=".length);
    } else if (arg === "--sender") {
      sender = argv[i + 1] ?? sender;
      i += 1;
    } else if (arg.startsWith("--sender=")) {
      sender = arg.slice("--sender=".length);
    } else {
      throw new Error(`unknown argument: ${arg} (use --key-dir <path> [--sender <addr>] [--execute])`);
    }
  }
  return { keyDir, sender, execute: argv.includes("--execute") };
}

function resolveKeyByAddress(keyDir, wanted) {
  const entries = fs
    .readdirSync(keyDir)
    .filter((name) => name.toLowerCase().endsWith(".pk"));
  const found = [];
  for (const name of entries) {
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim();
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    found.push(wallet.address.toLowerCase());
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives to ${wanted}. ` +
      `Addresses present: ${found.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

async function main() {
  const { keyDir, sender, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, {
    staticNetwork: true,
  });
  const gov = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);

  const [addCritical, removeCritical, minDelay] = await Promise.all([
    timelock.isCriticalSelector(ADD_GUARDIAN),
    timelock.isCriticalSelector(REMOVE_GUARDIAN),
    timelock.getMinDelay(),
  ]);

  const actions = [];
  if (!addCritical) {
    actions.push({
      label: "addGuardian(address) -> critical",
      selector: ADD_GUARDIAN,
      data: timelock.interface.encodeFunctionData("addCriticalSelector", [ADD_GUARDIAN]),
    });
  }
  if (!removeCritical) {
    actions.push({
      label: "removeGuardian(address) -> critical",
      selector: REMOVE_GUARDIAN,
      data: timelock.interface.encodeFunctionData("addCriticalSelector", [REMOVE_GUARDIAN]),
    });
  }

  console.log("chain                 :", CHAIN_ID);
  console.log("governor              :", GOVERNOR);
  console.log("timelock              :", TIMELOCK);
  console.log("proposal sender       :", sender);
  console.log("routine delay         :", minDelay.toString(), "seconds");
  console.log("critical delay        : 604800 seconds (7 days)");
  console.log("addGuardian critical  :", addCritical);
  console.log("removeGuardian critical:", removeCritical);

  if (actions.length === 0) {
    console.log("\nBoth selectors are already critical — nothing to propose.");
    return;
  }

  const blockNumber = await provider.getBlockNumber();
  const [threshold, power] = await Promise.all([
    gov.proposalThreshold(),
    gov.getVotingPowerAt(sender, blockNumber - 1),
  ]);
  console.log("");
  console.log("voting power (prior blk):", power.toString());
  console.log("proposal threshold      :", threshold.toString());
  if (power < threshold) {
    console.log("\n🛑 The proposal account is below proposalThreshold — do not execute.");
    process.exitCode = 1;
    return;
  }

  const DESCRIPTION =
    "P-06 FIX_GOVERNANCE: make guardian roster edits critical. " +
    "Call addCriticalSelector for addGuardian(address) 0xa526d83b and " +
    "removeGuardian(address) 0x71404156 on the timelock, so future roster " +
    "changes take the 7-day CRITICAL path instead of the routine 48-hour path. " +
    "The roster is the root of unpause authority; this must execute before the " +
    "PauseController is granted any pause role. No funds move; no contract code changes.";

  console.log("");
  for (const a of actions) console.log("  -", a.label);

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to submit the proposal.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, sender);
  const connected = gov.connect(wallet.connect(provider));
  const before = await gov.proposalCount();
  const tx = await connected.propose(
    PROPOSAL_TYPE_CRITICAL,
    actions.map(() => TIMELOCK),
    actions.map(() => 0n),
    actions.map((a) => a.data),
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
