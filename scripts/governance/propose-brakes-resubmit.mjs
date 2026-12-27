#!/usr/bin/env node
/**
 * proposal-brakes-resubmit.mjs — replace the stuck P-02 proposal 26 (NODE-67/68).
 *
 * WHAT HAPPENED: proposal 26 (proposal-brakes.mjs security batch, queued
 * 2026-12-20) contains seven actions. Its execute reverted at 2026-12-27
 * 00:50Z because three of them (OmniRegistration.revokeRole(VALIDATOR_ROLE,
 * compromised), ValidatorActivityLedger.revokeRole(RECORDER_ROLE, compromised),
 * and the already-no-op PROVISIONER_ROLE revoke) require the timelock to hold
 * the roles that administer them — it holds neither PROVISIONER_ROLE on
 * OmniRegistration nor DEFAULT_ADMIN_ROLE on ValidatorActivityLedger. The
 * outer OmniGovernance.execute swallows the inner revert as
 * InvalidProposalState(Queued, Queued), and OmniGovernance.state() returns
 * Queued forever for a queued proposal, so the monitor pages execute-due
 * hourly while the batch can never succeed.
 *
 * The compromised key no longer holds any of those roles on chain
 * (hasRole(..., 0x021868f2) is false for all three), so the revokes are
 * unnecessary. The four actions still needed are:
 *   1. OmniGovernance.cancel(26) — remove the stuck proposal from Queued
 *      (caller is the timelock, which holds OmniGovernance DEFAULT_ADMIN_ROLE;
 *      cancelling on the timelock also uses OmniGovernance's CANCELLER_ROLE).
 *   2. OmniCore.grantRole(ADMIN_ROLE, timelock) — unblocks pause/upgrade/bridge admin.
 *   3. timelock.grantRole(CANCELLER_ROLE, live guardian).
 *   4. timelock.revokeRole(CANCELLER_ROLE, old guardian).
 *   5. OmniBridge.setEmergencyGuardian(live guardian).
 *
 * Each action is skipped when it is already satisfied, simulated from the
 * timelock before anything is proposed, and the batch is CRITICAL (7-day
 * timelock). Dry-run by default; nothing is sent without --execute.
 *
 * RUN (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-brakes-resubmit.mjs --key-dir .
 *   node propose-brakes-resubmit.mjs --key-dir . --execute
 *
 * The treasury key is chosen by DERIVED ADDRESS (0x5169ce02…), never by file
 * name; no key material is printed.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const PROPOSAL_SENDER = "0x5169ce023c76f516710395BDad053d935C054aa2";
const GUARDIAN = "0xe33c9718767fe77C610Ad4F7DA29dA58Ca0a85Ee";
const OLD_GUARDIAN = "0x60752E5762C4eC606730bad3806a1139825BC2e6";
const OMNICORE = "0xa7680b25C0483E6d9E8AdD01e3FeEE33ABD43ce6";
const BRIDGE = "0x0620F30363A64363F0BA4D05F25C6AC15f178Fe8";
const STUCK_ID = 26n;

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "function cancel(uint256 proposalId)",
];
const ACCESS_ABI = [
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function ADMIN_ROLE() view returns (bytes32)",
];
const BRIDGE_ABI = [
  "function setEmergencyGuardian(address guardian)",
  "function emergencyGuardian() view returns (address)",
];
const TIMELOCK_ABI = [
  "function CANCELLER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function getBatchRequiredDelay(bytes[] calldatas) view returns (uint256)",
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
];

const STATE = [
  "Pending",
  "Active",
  "Defeated",
  "Succeeded",
  "Queued",
  "Executed",
  "Cancelled",
  "Expired",
];

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = ".";
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") continue;
    if (a === "--key-dir") keyDir = argv[++i] ?? keyDir;
    else if (a.startsWith("--key-dir=")) keyDir = a.slice("--key-dir=".length);
    else throw new Error(`unknown argument: ${a}`);
  }
  return { keyDir, execute: argv.includes("--execute") };
}

function resolveKeyByAddress(keyDir, wanted) {
  const entries = fs
    .readdirSync(keyDir)
    .filter((n) => n.toLowerCase().endsWith(".pk"));
  const found = [];
  for (const name of entries) {
    const raw = fs
      .readFileSync(path.join(keyDir, name), "utf8")
      .trim()
      .replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    found.push(wallet.address.toLowerCase());
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives ${wanted}. Addresses present: ${found.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

async function main() {
  const { keyDir, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, {
    staticNetwork: true,
  });
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) {
    throw new Error(`RPC chain ${network.chainId} != ${CHAIN_ID}`);
  }

  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  const core = new ethers.Contract(OMNICORE, ACCESS_ABI, provider);
  const bridge = new ethers.Contract(BRIDGE, BRIDGE_ABI, provider);

  const [stuckState, cancellerRole, coreAdmin] = await Promise.all([
    governor.state(STUCK_ID),
    timelock.CANCELLER_ROLE(),
    core.ADMIN_ROLE(),
  ]);
  const [
    coreAdminHeld,
    cancellerHeld,
    cancellerOldHeld,
    currentBridgeGuardian,
  ] = await Promise.all([
    core.hasRole(coreAdmin, TIMELOCK),
    timelock.hasRole(cancellerRole, GUARDIAN),
    timelock.hasRole(cancellerRole, OLD_GUARDIAN),
    bridge.emergencyGuardian(),
  ]);

  const ifaceGov = new ethers.Interface(GOVERNOR_ABI);
  const ifaceAccess = new ethers.Interface(ACCESS_ABI);
  const ifaceBridge = new ethers.Interface(BRIDGE_ABI);

  const stuckCleared = stuckState === 5 || stuckState === 6; // Executed or Cancelled
  const actions = [
    {
      label: `OmniGovernance.cancel(${STUCK_ID}) — clear the stuck proposal`,
      target: GOVERNOR,
      data: ifaceGov.encodeFunctionData("cancel", [STUCK_ID]),
      skip: stuckCleared,
    },
    {
      label: "OmniCore.grantRole(ADMIN_ROLE, timelock) — unblocks pause, upgrades and bridge admin",
      target: OMNICORE,
      data: ifaceAccess.encodeFunctionData("grantRole", [coreAdmin, TIMELOCK]),
      skip: coreAdminHeld,
    },
    {
      label: "timelock.grantRole(CANCELLER_ROLE, live guardian) — gives the veto a working holder",
      target: TIMELOCK,
      data: ifaceAccess.encodeFunctionData("grantRole", [cancellerRole, GUARDIAN]),
      skip: cancellerHeld,
    },
    {
      label: "timelock.revokeRole(CANCELLER_ROLE, old guardian)",
      target: TIMELOCK,
      data: ifaceAccess.encodeFunctionData("revokeRole", [cancellerRole, OLD_GUARDIAN]),
      skip: !cancellerOldHeld,
    },
    {
      label: "OmniBridge.setEmergencyGuardian(live guardian)",
      target: BRIDGE,
      data: ifaceBridge.encodeFunctionData("setEmergencyGuardian", [GUARDIAN]),
      skip: currentBridgeGuardian.toLowerCase() === GUARDIAN.toLowerCase(),
    },
  ];

  const live = actions.filter((a) => !a.skip);
  const batchDelay = await timelock.getBatchRequiredDelay(live.map((a) => a.data));

  console.log("chain                    : 88008 (OmniCoin L1)");
  console.log("governor                 :", GOVERNOR);
  console.log("timelock                 :", TIMELOCK);
  console.log(`proposal ${STUCK_ID} state      :`, STATE[stuckState] ?? stuckState);
  console.log("current state:");
  console.log("  OmniCore ADMIN_ROLE -> timelock   :", coreAdminHeld);
  console.log("  timelock CANCELLER -> live guardian:", cancellerHeld);
  console.log("  timelock CANCELLER -> old guardian :", cancellerOldHeld);
  console.log("  bridge emergencyGuardian          :", currentBridgeGuardian);
  console.log("batch delay (seconds)    :", batchDelay.toString());
  console.log(`actions to include: ${live.length} of ${actions.length}`);
  actions.forEach((a, i) => {
    console.log(`  ${String(i + 1).padStart(2)} ${a.skip ? "skip" : "SEND"}  ${a.label}`);
  });

  if (live.length === 0) {
    console.log("\nNothing left to do.");
    return;
  }

  // Preflight: every action must succeed from the timelock. If one reverts the
  // whole executeBatch reverts (that is what killed proposal 26), so never
  // propose a batch without proving every call first.
  let failed = 0;
  for (let i = 0; i < live.length; i += 1) {
    const a = live[i];
    try {
      await provider.call({ from: TIMELOCK, to: a.target, data: a.data });
      console.log(`  preflight [${i + 1}] OK  ${a.label}`);
    } catch (error) {
      failed += 1;
      console.log(
        `  preflight [${i + 1}] REVERT ${a.label}: ${
          error instanceof Error ? error.message.slice(0, 160) : String(error)
        }`,
      );
    }
  }
  if (failed > 0) {
    throw new Error(
      `refusing to propose: ${failed} action(s) revert when called by the timelock`,
    );
  }

  const block = await provider.getBlock("latest");
  const [threshold, power, proposalCount] = await Promise.all([
    governor.proposalThreshold(),
    governor.getVotingPowerAt(PROPOSAL_SENDER, block.number - 1),
    governor.proposalCount(),
  ]);
  console.log("voting power (prior blk) :", power.toString());
  console.log("proposal threshold       :", threshold.toString());
  console.log(
    "proposal count           :",
    proposalCount.toString(),
    `→ expected id ${(BigInt(proposalCount) + 1n).toString()}`,
  );
  if (power < threshold) {
    throw new Error("proposal account is below proposalThreshold — do not execute.");
  }

  const description =
    `Retired-key cleanup (critical) resubmit of proposal 26: cancel stuck proposal ${STUCK_ID} ` +
    "and apply its four valid remaining actions — grant OmniCore.ADMIN_ROLE to the timelock, " +
    "grant timelock.CANCELLER_ROLE to the live guardian, revoke it from the retired guardian, " +
    "and point OmniBridge.emergencyGuardian at the live guardian. The compromised deployer's " +
    "OmniRegistration VALIDATOR_ROLE and ValidatorActivityLedger RECORDER_ROLE are already " +
    "clear on chain; the old batch's revoke calls reverted because the timelock does not hold " +
    "their admin roles, which is why proposal 26 could never execute. No funds move.";

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to submit the proposal.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = governor.connect(wallet.connect(provider));
  const before = await governor.proposalCount();
  const tx = await connected.propose(
    1, // CRITICAL
    live.map((a) => a.target),
    live.map(() => 0n),
    live.map((a) => a.data),
    description,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 3_500_000n },
  );
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for receipt…`);
  const receipt = await tx.wait();
  const id = await governor.proposalCount();
  console.log(`status ${receipt.status} block ${receipt.blockNumber}`);
  console.log(`proposal id: ${id.toString()} (was ${before.toString()})`);
  console.log(
    `Next: node step-proposal.mjs --id ${id.toString()} --step status`,
  );
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
