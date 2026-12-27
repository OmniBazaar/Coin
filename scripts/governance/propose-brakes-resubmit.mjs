#!/usr/bin/env node
/**
 * propose-brakes-resubmit.mjs — unblock the stuck P-02 proposal 26 (NODE-67/68).
 *
 * WHY PROPOSAL 26 CANNOT EXECUTE
 * Proposal 26 (proposal-brakes.mjs --batch security, queued 2026-12-20) has
 * seven actions. OmniGovernance.execute(26) calls OmniTimelockController.
 * executeBatch(), which is atomic. Actions 6 and 7 revert with
 * AccessControlUnauthorizedAccount(timelock, roleAdmin):
 *   - OmniRegistration.revokeRole(VALIDATOR_ROLE, retired deployer) needs the
 *     caller to hold PROVISIONER_ROLE (the admin of VALIDATOR_ROLE). The
 *     timelock holds DEFAULT_ADMIN_ROLE on OmniRegistration, not
 *     PROVISIONER_ROLE.
 *   - ValidatorActivityLedger.revokeRole(RECORDER_ROLE, retired deployer)
 *     needs DEFAULT_ADMIN_ROLE on the ledger. The timelock does not hold it;
 *     the cold successor key 0x68d002Bb… does.
 * The retired deployer already renounced all three roles on 2026-12-15
 * (PROVISIONER_ROLE and VALIDATOR_ROLE on OmniRegistration, RECORDER_ROLE on
 * the ledger), so actions 5-7 are no-ops once authorized. OmniGovernance.execute
 * swallows the inner revert and reverts InvalidProposalState(Queued, Queued),
 * leaving state() == Queued forever.
 *
 * THE FIX (two prerequisites, then proposal 26 executes unchanged)
 *   1. SUCCESSOR (cold key on the founder laptop) calls
 *      ValidatorActivityLedger.grantRole(DEFAULT_ADMIN_ROLE, timelock).
 *      Immediate, one transaction.
 *   2. TREASURY (0x5169ce02…) submits a CRITICAL proposal:
 *      OmniRegistration.grantRole(PROVISIONER_ROLE, timelock).
 *      grantRole is a hardcoded critical selector, so the vote is 1-day delay
 *      + 4-day period and the timelock is 7 days (about 12 days total).
 *   3. Once that proposal executes, anyone calls OmniGovernance.execute(26)
 *      permissionlessly; all seven actions succeed and proposal 26 becomes
 *      Executed. No cancellation and no role-admin change are needed.
 *
 * ⚠️ Do NOT try to put OmniGovernance.cancel(26) inside a new proposal's batch:
 * execute(uint256) and cancel(uint256) are both nonReentrant on the same
 * contract, so the nested cancel always reverts when the batch is executed
 * through OmniGovernance.execute. Validated on a mainnet fork 2026-12-27.
 *
 * USAGE (Windows PowerShell, from C:\Users\rickc\ob-keys; both keys in this
 * folder — the script finds each by derived address, never by file name):
 *   node propose-brakes-resubmit.mjs --step status
 *   node propose-brakes-resubmit.mjs --step all --key-dir .
 *   node propose-brakes-resubmit.mjs --step all --key-dir . --execute
 *   node propose-brakes-resubmit.mjs --step grant-ledger --key-dir . --execute
 *   node propose-brakes-resubmit.mjs --step propose --key-dir . --execute
 *
 * After voting opens (1 day after the proposal is created), vote with:
 *   node step-proposal.mjs --id <newId> --step vote --key-dir . --execute
 * Exit codes: 0 success/dry-run; 1 error.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615fece377f17f87670eca0e0899c";
const TIMELOCK = "0x4f78386ca05e333639151fe0508b21d893cad222";
const REGISTRATION = "0x2b05cba7740ee483f6151fa40cf5d48c45a1ad88";
const LEDGER = "0xd87a8673f95a2ed17e13ade4d4f88ce73b0a439e";
const PROPOSAL_SENDER = "0x5169ce023c76f516710395bdad053d935c054aa2";
const SUCCESSOR = "0x68d002bb315e8310c1344eea707f9c36ddc33e1e";
const STUCK_ID = 26n;

const PROVISIONER_ROLE = ethers.id("PROVISIONER_ROLE");
const VALIDATOR_ROLE = ethers.id("VALIDATOR_ROLE");
const RECORDER_ROLE = ethers.id("RECORDER_ROLE");
const DEFAULT_ADMIN_ROLE = ethers.ZeroHash;

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "function proposals(uint256) view returns (address proposer, uint8 proposalType, bool executed, bool cancelled, bool queued, bytes32 descriptionHash, uint256 snapshotBlock, uint256 snapshotTotalSupply, uint256 voteStart, uint256 voteEnd, uint256 forVotes, uint256 againstVotes, uint256 abstainVotes, uint256 snapshotQuorumBps)",
  "function execute(uint256 proposalId)",
  "function votingDelay() view returns (uint256)",
  "function votingPeriod() view returns (uint256)",
];
const ACCESS_ABI = [
  "function grantRole(bytes32 role, address account)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function getRoleAdmin(bytes32 role) view returns (bytes32)",
];
const TIMELOCK_ABI = [
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
  "function getBatchRequiredDelay(bytes[] calldatas) view returns (uint256)",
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
  let step = "all";
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") continue;
    if (a === "--key-dir") keyDir = argv[++i] ?? keyDir;
    else if (a.startsWith("--key-dir=")) keyDir = a.slice("--key-dir=".length);
    else if (a === "--step") step = String(argv[++i] ?? "").toLowerCase();
    else if (a.startsWith("--step=")) step = a.slice("--step=".length).toLowerCase();
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!["status", "grant-ledger", "propose", "all"].includes(step)) {
    throw new Error("--step must be status, grant-ledger, propose or all");
  }
  return { keyDir, step, execute: argv.includes("--execute") };
}

/**
 * Read small text files in keyDir and pick the key whose derived address
 * equals `wanted`. Never reads or prints key material as an identity check.
 */
function resolveKeyByAddress(keyDir, wanted) {
  let names;
  try {
    names = fs.readdirSync(keyDir);
  } catch (error) {
    throw new Error(`cannot read key directory ${keyDir}: ${error.message}`);
  }
  const found = [];
  for (const name of names) {
    const full = path.join(keyDir, name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 65536) continue;
    let text;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const match = text.match(/(?:0x)?[0-9a-fA-F]{64}/);
    if (!match) continue;
    const hex = match[0].startsWith("0x") ? match[0] : `0x${match[0]}`;
    let wallet;
    try {
      wallet = new ethers.Wallet(hex);
    } catch {
      continue;
    }
    found.push(wallet.address);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives ${wanted}. Addresses present: ${
      found.join(", ") || "(none)"
    } — send this list back rather than renaming anything.`,
  );
}

async function readState(provider) {
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  const registration = new ethers.Contract(REGISTRATION, ACCESS_ABI, provider);
  const ledger = new ethers.Contract(LEDGER, ACCESS_ABI, provider);

  const [
    stuckState,
    validatorAdmin,
    timelockHasProvisioner,
    timelockHasRegAdmin,
    recorderAdmin,
    timelockHasLedgerAdmin,
    successorHasLedgerAdmin,
  ] = await Promise.all([
    governor.state(STUCK_ID),
    registration.getRoleAdmin(VALIDATOR_ROLE),
    registration.hasRole(PROVISIONER_ROLE, TIMELOCK),
    registration.hasRole(DEFAULT_ADMIN_ROLE, TIMELOCK),
    ledger.getRoleAdmin(RECORDER_ROLE),
    ledger.hasRole(DEFAULT_ADMIN_ROLE, TIMELOCK),
    ledger.hasRole(DEFAULT_ADMIN_ROLE, SUCCESSOR),
  ]);

  let executeSimulation;
  if (Number(stuckState) === 4) {
    try {
      await governor.execute.staticCall(STUCK_ID, { from: PROPOSAL_SENDER });
      executeSimulation = "OK";
    } catch (error) {
      executeSimulation =
        error?.data ?? error?.shortMessage ?? String(error);
    }
  } else {
    executeSimulation = `skipped (proposal ${STUCK_ID} is ${STATE[Number(stuckState)] ?? stuckState})`;
  }

  return {
    governor,
    timelock,
    registration,
    ledger,
    stuckState: Number(stuckState),
    validatorAdmin,
    timelockHasProvisioner,
    timelockHasRegAdmin,
    recorderAdmin,
    timelockHasLedgerAdmin,
    successorHasLedgerAdmin,
    executeSimulation,
  };
}

function printStatus(s) {
  console.log("chain                       : 88008 (OmniCoin L1)");
  console.log("governor                    :", GOVERNOR);
  console.log("timelock                    :", TIMELOCK);
  console.log(
    `proposal ${STUCK_ID} state         :`,
    STATE[s.stuckState] ?? s.stuckState,
  );
  console.log("prerequisites:");
  console.log(
    "  OmniRegistration role admin of VALIDATOR_ROLE == PROVISIONER_ROLE :",
    s.validatorAdmin.toLowerCase() === PROVISIONER_ROLE.toLowerCase(),
  );
  console.log(
    "  timelock has OmniRegistration.PROVISIONER_ROLE                    :",
    s.timelockHasProvisioner,
  );
  console.log(
    "  timelock has OmniRegistration.DEFAULT_ADMIN_ROLE (can grant)      :",
    s.timelockHasRegAdmin,
  );
  console.log(
    "  ValidatorActivityLedger role admin of RECORDER_ROLE == DEFAULT_ADMIN:",
    s.recorderAdmin.toLowerCase() === DEFAULT_ADMIN_ROLE.toLowerCase(),
  );
  console.log(
    "  timelock has ValidatorActivityLedger.DEFAULT_ADMIN_ROLE            :",
    s.timelockHasLedgerAdmin,
  );
  console.log(
    "  successor holds ValidatorActivityLedger.DEFAULT_ADMIN_ROLE (can grant):",
    s.successorHasLedgerAdmin,
  );
  console.log(`execute(${STUCK_ID}) simulation     :`, s.executeSimulation);
}

async function runGrantLedger(provider, s, keyDir, execute) {
  if (s.timelockHasLedgerAdmin) {
    console.log("\nledger grant: already done — timelock holds DEFAULT_ADMIN_ROLE");
    return;
  }
  if (!s.successorHasLedgerAdmin) {
    throw new Error(
      "successor does not hold ValidatorActivityLedger.DEFAULT_ADMIN_ROLE — cannot grant",
    );
  }
  const data = s.ledger.interface.encodeFunctionData("grantRole", [
    DEFAULT_ADMIN_ROLE,
    TIMELOCK,
  ]);
  await provider.call({ from: SUCCESSOR, to: LEDGER, data });
  console.log(
    "\nledger grant: successor grants DEFAULT_ADMIN_ROLE to the timelock (simulation OK)",
  );
  if (!execute) {
    console.log("  DRY RUN — would send ValidatorActivityLedger.grantRole(DEFAULT_ADMIN_ROLE, timelock)");
    return;
  }
  const { wallet, file } = resolveKeyByAddress(keyDir, SUCCESSOR);
  const ledger = s.ledger.connect(wallet.connect(provider));
  const tx = await ledger.grantRole(DEFAULT_ADMIN_ROLE, TIMELOCK, {
    maxFeePerGas: 100n,
    maxPriorityFeePerGas: 1n,
    gasLimit: 200_000n,
  });
  console.log(`  sent ${tx.hash} (key file: ${file}) — waiting for receipt…`);
  const receipt = await tx.wait();
  if (receipt.status !== 1) {
    throw new Error(`ledger grant tx failed (status ${receipt.status})`);
  }
  const held = await s.ledger.hasRole(DEFAULT_ADMIN_ROLE, TIMELOCK);
  if (!held) throw new Error("ledger grant mined but timelock still lacks the role");
  console.log(
    `  status ${receipt.status} block ${receipt.blockNumber}; timelock DEFAULT_ADMIN_ROLE on ledger = true`,
  );
}

async function runPropose(provider, s, keyDir, execute) {
  if (s.timelockHasProvisioner) {
    console.log("\nproposal: already done — timelock holds OmniRegistration.PROVISIONER_ROLE");
    return;
  }
  if (s.stuckState !== 4) {
    throw new Error(
      `proposal ${STUCK_ID} is ${STATE[s.stuckState] ?? s.stuckState}, expected Queued`,
    );
  }
  if (!s.timelockHasRegAdmin) {
    throw new Error(
      "timelock does not hold OmniRegistration.DEFAULT_ADMIN_ROLE — cannot grant PROVISIONER_ROLE",
    );
  }
  if (s.validatorAdmin.toLowerCase() !== PROVISIONER_ROLE.toLowerCase()) {
    throw new Error(
      `OmniRegistration role admin of VALIDATOR_ROLE is ${s.validatorAdmin}, expected PROVISIONER_ROLE ${PROVISIONER_ROLE}`,
    );
  }

  const data = s.registration.interface.encodeFunctionData("grantRole", [
    PROVISIONER_ROLE,
    TIMELOCK,
  ]);
  await provider.call({ from: TIMELOCK, to: REGISTRATION, data });
  const critical = await s.timelock.isCriticalSelector("0x2f2ff15d");
  const batchDelay = await s.timelock.getBatchRequiredDelay([data]);
  if (!critical || Number(batchDelay) !== 7 * 24 * 3600) {
    throw new Error(
      `expected grantRole to be CRITICAL (7 days); selectorCritical=${critical} delay=${batchDelay}`,
    );
  }

  const block = await provider.getBlock("latest");
  const [threshold, power, proposalCount, votingDelay, votingPeriod] =
    await Promise.all([
      s.governor.proposalThreshold(),
      s.governor.getVotingPowerAt(PROPOSAL_SENDER, block.number - 1),
      s.governor.proposalCount(),
      s.governor.votingDelay(),
      s.governor.votingPeriod(),
    ]);
  if (power < threshold) {
    throw new Error("proposal account is below proposalThreshold — do not execute");
  }

  const description =
    `Unblock proposal ${STUCK_ID}: grant OmniRegistration.PROVISIONER_ROLE to the ` +
    "OmniTimelockController. Proposal 26 action 6 calls " +
    "OmniRegistration.revokeRole(VALIDATOR_ROLE, retired deployer), whose role " +
    "admin is PROVISIONER_ROLE; the timelock holds DEFAULT_ADMIN_ROLE but not " +
    "PROVISIONER_ROLE, so executeBatch reverts and execute(26) reverts " +
    "InvalidProposalState(Queued, Queued). The retired deployer already renounced " +
    "PROVISIONER_ROLE and VALIDATOR_ROLE on 2026-12-15, so the revoke is a no-op " +
    "once authorized. The matching ValidatorActivityLedger.DEFAULT_ADMIN_ROLE grant " +
    "is made directly by the cold successor. No funds move; no code changes.";

  console.log("\nproposal: CRITICAL (1-day vote delay, 4-day vote, 7-day timelock)");
  console.log("  action: OmniRegistration.grantRole(PROVISIONER_ROLE, timelock)");
  console.log("  preflight from timelock: OK");
  console.log("  voting power (prior block) :", power.toString());
  console.log("  proposal threshold         :", threshold.toString());
  console.log(
    "  proposal count             :",
    proposalCount.toString(),
    `→ expected id ${(BigInt(proposalCount) + 1n).toString()}`,
  );
  console.log(
    "  expected vote window       :",
    new Date((block.timestamp + Number(votingDelay)) * 1000).toISOString(),
    "→",
    new Date(
      (block.timestamp + Number(votingDelay) + Number(votingPeriod)) * 1000,
    ).toISOString(),
  );
  console.log(
    "  earliest timelock ready    :",
    new Date(
      (block.timestamp + Number(votingDelay) + Number(votingPeriod) + 7 * 86400) *
        1000,
    ).toISOString(),
  );
  console.log("  description:", description);

  if (!execute) {
    console.log("  DRY RUN — would submit the CRITICAL proposal from", PROPOSAL_SENDER);
    return;
  }
  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = s.governor.connect(wallet.connect(provider));
  const before = await s.governor.proposalCount();
  const tx = await connected.propose(
    1, // CRITICAL
    [REGISTRATION],
    [0n],
    [data],
    description,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 3_500_000n },
  );
  console.log(`  sent ${tx.hash} (key file: ${file}) — waiting for receipt…`);
  const receipt = await tx.wait();
  if (receipt.status !== 1) {
    throw new Error(`propose tx failed (status ${receipt.status})`);
  }
  const id = await s.governor.proposalCount();
  if (id !== before + 1n) {
    throw new Error(`proposalCount is ${id}, expected ${before + 1n}`);
  }
  const p = await s.governor.proposals(id);
  console.log(`  status ${receipt.status} block ${receipt.blockNumber}`);
  console.log(`  new proposal id: ${id.toString()} (was ${before.toString()})`);
  console.log(
    `  vote opens ${new Date(Number(p.voteStart) * 1000).toISOString()} → closes ${new Date(
      Number(p.voteEnd) * 1000,
    ).toISOString()}`,
  );
  console.log(
    `  Next after vote opens: node step-proposal.mjs --id ${id.toString()} --step vote --key-dir . --execute`,
  );
}

async function main() {
  const { keyDir, step, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, {
    staticNetwork: true,
  });
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) {
    throw new Error(`RPC chain ${network.chainId} != ${CHAIN_ID}`);
  }
  const s = await readState(provider);
  printStatus(s);

  if (step === "status") return;
  if (step === "grant-ledger" || step === "all") {
    await runGrantLedger(provider, s, keyDir, execute);
    // Refresh after the transaction so the proposal step sees new state.
    Object.assign(s, await readState(provider));
  }
  if (step === "propose" || step === "all") {
    await runPropose(provider, s, keyDir, execute);
  }
  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to send the step(s).");
  }
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
