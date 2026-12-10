#!/usr/bin/env node
/**
 * proposal-vote-params.mjs — P-01 of FIX_GOVERNANCE.md.
 *
 * Shortens the two vote clocks so every future action stops paying 9 days of
 * ceremony for 2 days of timelock:
 *
 *   OmniGovernance.setVotingDelay(86400)    — 2 days  -> 1 day
 *   OmniGovernance.setVotingPeriod(345600)  — 7 days  -> 4 days
 *
 * Both selectors are NON-critical (verified on chain: isCriticalSelector returns
 * false for 0x70b0f660 and 0xea0217cf), so this is a ROUTINE proposal and waits
 * only the 48-hour routine timelock. It does not need the 7-day critical delay.
 *
 * Effect when it executes:
 *   routine floor   11.0 days  ->  7.0 days   (1 + 4 + 2)
 *   critical floor  16.0 days  -> 12.0 days   (1 + 4 + 7)
 *
 * Proposals already created keep the schedule they were created with — voteStart
 * and voteEnd are written into the proposal at creation time. This changes only
 * proposals created after execution.
 *
 * USAGE (from the folder that holds your .pk files):
 *   node proposal-vote-params.mjs --key-dir C:\Users\rickc\ob-keys
 *       -> reads the chain, prints the two calls, the ETA and the threshold
 *          check; sends nothing
 *   node proposal-vote-params.mjs --key-dir C:\Users\rickc\ob-keys --execute
 *       -> submits the proposal and prints its id
 *
 * The key is selected BY DERIVED ADDRESS, never by file name (this folder's .pk
 * names are inverted relative to the ledger). The key is never printed, logged,
 * copied or written anywhere.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

/** Chain 88008 public RPC. */
const RPC_URL = process.env.OMNICOIN_RPC_URL ?? "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;

/** OmniGovernance proxy, from Coin/deployments/mainnet.json. */
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";

/** The only account that clears proposalThreshold (the operations treasury). */
const PROPOSAL_SENDER = "0x5169ce023c76f516710395bdad053d935c054aa2";

/** ProposalType.ROUTINE */
const PROPOSAL_TYPE_ROUTINE = 0;

/** Target values. */
const NEW_VOTING_DELAY = 86_400n; // 1 day
const NEW_VOTING_PERIOD = 345_600n; // 4 days

const DESCRIPTION =
  "P-01 FIX_GOVERNANCE: shorten the two vote clocks. " +
  "setVotingDelay 2 days -> 1 day and setVotingPeriod 7 days -> 4 days. " +
  "Routine floor 11 days -> 7 days; critical floor 16 days -> 12 days. " +
  "No contract code changes; both setters are routine (non-critical) selectors.";

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function votingDelay() view returns (uint256)",
  "function votingPeriod() view returns (uint256)",
  "function setVotingDelay(uint256 newDelay)",
  "function setVotingPeriod(uint256 newPeriod)",
  "function MIN_VOTING_DELAY() view returns (uint256)",
  "function MAX_VOTING_DELAY() view returns (uint256)",
  "function MIN_VOTING_PERIOD() view returns (uint256)",
  "function MAX_VOTING_PERIOD() view returns (uint256)",
];

const TIMELOCK_ABI = [
  "function ROUTINE_DELAY() view returns (uint256)",
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
];

const TIMELOCK_ADDRESS = "0x4f78386cA05E333639151fe0508b21D893CaD222";

/**
 * Parse `--key-dir <path>` / `--key-dir=<path>` and `--execute`.
 * @returns {{ keyDir: string, execute: boolean }}
 */
function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = "C:\\Users\\rickc\\ob-keys";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute" || arg === "--help" || arg === "-h") continue;
    if (arg === "--key-dir") {
      keyDir = argv[i + 1] ?? keyDir;
      i += 1;
    } else if (arg.startsWith("--key-dir=")) {
      keyDir = arg.slice("--key-dir=".length);
    } else {
      throw new Error(`unknown argument: ${arg} (use --key-dir <path> [--execute])`);
    }
  }
  return { keyDir, execute: argv.includes("--execute") };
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
  const found = [];
  for (const name of entries) {
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim();
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    found.push(wallet.address.toLowerCase());
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name, seen: found };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives to the treasury address ${wanted}. ` +
      `Addresses present: ${found.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

/** Seconds -> "1 day 4 h" style, for readable ETAs. */
function human(seconds) {
  const s = Number(seconds);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return [d ? `${d}d` : "", h ? `${h}h` : "", m ? `${m}m` : ""]
    .filter(Boolean)
    .join(" ") || "0m";
}

async function main() {
  const { keyDir, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, {
    staticNetwork: true,
  });
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK_ADDRESS, TIMELOCK_ABI, provider);

  const [
    curDelay,
    curPeriod,
    minDelay,
    maxDelay,
    minPeriod,
    maxPeriod,
    threshold,
    blockNumber,
  ] = await Promise.all([
    governor.votingDelay(),
    governor.votingPeriod(),
    governor.MIN_VOTING_DELAY(),
    governor.MAX_VOTING_DELAY(),
    governor.MIN_VOTING_PERIOD(),
    governor.MAX_VOTING_PERIOD(),
    governor.proposalThreshold(),
    provider.getBlockNumber(),
  ]);

  const iface = new ethers.Interface(GOVERNOR_ABI);
  const calldatas = [
    iface.encodeFunctionData("setVotingDelay", [NEW_VOTING_DELAY]),
    iface.encodeFunctionData("setVotingPeriod", [NEW_VOTING_PERIOD]),
  ];
  const selectors = calldatas.map((data) => data.slice(0, 10));

  const criticalFlags = await Promise.all(
    selectors.map((s) => timelock.isCriticalSelector(s)),
  );
  const routineDelay = await timelock.ROUTINE_DELAY();
  const power = await governor.getVotingPowerAt(
    PROPOSAL_SENDER,
    blockNumber - 1,
  );

  console.log("chain                  : 88008 (OmniCoin L1)");
  console.log("governor               :", GOVERNOR);
  console.log("proposal sender        :", PROPOSAL_SENDER);
  console.log("voting power (prior blk):", power.toString(), "wei-equivalent");
  console.log("proposal threshold     :", threshold.toString());
  console.log("");
  console.log("now                    : votingDelay", human(curDelay), "/ votingPeriod", human(curPeriod));
  console.log("target                 : votingDelay", human(NEW_VOTING_DELAY), "/ votingPeriod", human(NEW_VOTING_PERIOD));
  console.log("bounds                 : delay", human(minDelay), "..", human(maxDelay), "| period", human(minPeriod), "..", human(maxPeriod));
  console.log("selectors critical?    :", criticalFlags.map((x, i) => `${selectors[i]}=${x}`).join(" "));
  console.log("");
  console.log("call 1: setVotingDelay(" + NEW_VOTING_DELAY.toString() + ")  [1 day]");
  console.log("  to      :", GOVERNOR);
  console.log("  calldata:", calldatas[0]);
  console.log("call 2: setVotingPeriod(" + NEW_VOTING_PERIOD.toString() + ")  [4 days]");
  console.log("  to      :", GOVERNOR);
  console.log("  calldata:", calldatas[1]);

  if (curDelay === NEW_VOTING_DELAY && curPeriod === NEW_VOTING_PERIOD) {
    console.log("\nAlready at the target values — nothing to propose.");
    return;
  }
  if (NEW_VOTING_DELAY < minDelay || NEW_VOTING_DELAY > maxDelay) {
    console.log("\n🛑 Target voting delay is outside the contract's bounds — do not execute.");
    process.exitCode = 1;
    return;
  }
  if (NEW_VOTING_PERIOD < minPeriod || NEW_VOTING_PERIOD > maxPeriod) {
    console.log("\n🛑 Target voting period is outside the contract's bounds — do not execute.");
    process.exitCode = 1;
    return;
  }
  if (criticalFlags.some(Boolean)) {
    console.log(
      "\n🛑 A target selector is classified CRITICAL on the timelock, so a ROUTINE proposal would revert. " +
        "This script would need PROPOSAL_TYPE_CRITICAL and a 7-day timelock. Stop and tell the agent.",
    );
    process.exitCode = 1;
    return;
  }
  if (power < threshold) {
    console.log(
      "\n🛑 The proposal account is below proposalThreshold — do not execute.",
    );
    process.exitCode = 1;
    return;
  }

  const now = BigInt(Math.floor(Date.now() / 1000));
  const voteStart = now + curDelay;
  const voteEnd = voteStart + curPeriod;
  const executable = voteEnd + routineDelay;
  const fmt = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");
  console.log("");
  console.log("schedule if submitted now (the OLD clocks apply to this proposal):");
  console.log("  voting opens   :", fmt(voteStart), `(+${human(curDelay)})`);
  console.log("  voting closes  :", fmt(voteEnd), `(+${human(curPeriod)})`);
  console.log("  executable     :", fmt(executable), `(+${human(routineDelay)} routine timelock)`);

  if (!execute) {
    console.log(
      "\nDRY RUN — nothing sent. Re-run with --execute to submit the proposal.",
    );
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = governor.connect(wallet.connect(provider));

  const before = await governor.proposalCount();
  const tx = await connected.propose(
    PROPOSAL_TYPE_ROUTINE,
    [GOVERNOR, GOVERNOR],
    [0n, 0n],
    calldatas,
    DESCRIPTION,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 1_500_000n },
  );
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for the receipt…`);
  const receipt = await tx.wait();
  const id = await governor.proposalCount();
  console.log(`status ${receipt.status} in block ${receipt.blockNumber}`);
  console.log(`proposal id: ${id.toString()} (was ${before.toString()})`);
  console.log(
    "Next: vote FOR as soon as voting opens (the treasury wallet holds the only voting power that clears quorum).",
  );
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
