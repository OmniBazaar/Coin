#!/usr/bin/env node
/**
 * proposal-brakes.mjs — P-02 of FIX_GOVERNANCE.md.
 *
 * Ten calls in one CRITICAL proposal. It does three jobs:
 *
 *   A. Unblocks the protocol. OmniCore.ADMIN_ROLE has no holder at all; it gates
 *      pause(), _authorizeUpgrade (OmniCore cannot be upgraded by anyone today)
 *      and seven OmniBridge admin functions. One grant fixes all three.
 *
 *   B. Removes the compromised deployer key from validator economics. On
 *      OmniRegistration, PROVISIONER_ROLE is the ADMIN of VALIDATOR_ROLE, so that
 *      key can grant validator status to any address it likes. It also holds
 *      RECORDER_ROLE on ValidatorActivityLedger.
 *
 *   C. Wires and retires guardian authority: gives the veto to the guardian that
 *      points at the live timelock, gives the pause controller the one contract
 *      whose pause AND unpause share a role, repoints the bridge, and revokes the
 *      stale guardian's instant pause over two treasuries.
 *
 * Idempotent: each action is skipped when it is already in the desired state.
 * Refuses to revoke from the live guardian or the timelock.
 *
 * PREREQUISITE: PauseController deployed (deploy-pause-controller.cjs) and passed
 * with --controller, or recorded in Coin/deployments/mainnet.json.
 *
 * USAGE (from the folder that holds your .pk files):
 *   node proposal-brakes.mjs --controller 0xYourController --key-dir C:\Users\rickc\ob-keys
 *   node proposal-brakes.mjs --controller 0xYourController --key-dir C:\Users\rickc\ob-keys --execute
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

/** The guardian wired to the live timelock (Coin/deployments/emergency-guardian.json). */
const GUARDIAN = "0xe33c9718767fe77C610Ad4F7DA29dA58Ca0a85Ee";
/** The guardian whose immutable TIMELOCK() points at the superseded controller, and whose
 *  five signers are NOT the current five. */
const OLD_GUARDIAN = "0x60752E5762C4eC606730bad3806a1139825BC2e6";
/** In the intruder's November environment dump; must hold nothing. */
const COMPROMISED = "0x021868f2E3D49C059EF52B539AAa933B437e0321";

const OMNICORE = "0xa7680b25C0483E6d9E8AdD01e3FeEE33ABD43ce6";
const OMNIREGISTRATION = "0x2B05cbA7740EE483f6151Fa40CF5D48C45A1AD88";
const VALIDATOR_LEDGER = "0xd87a8673f95a2ED17e13Ade4D4F88CE73b0A439e";
const REWARD_MANAGER = "0x3138855f8EdAA2D41f1a2Ae5Cc0C0052b61e9de3";
const TREASURY_V2 = "0x17624a2DCCc71E4c35DA97d633025fE2badD3477";
const POL_MANAGER = "0xBdc9687DF650B8eF5Bc7a9d9a9ABE5A18a6DbAF8";
const BRIDGE = "0x0620F30363A64363F0BA4D05F25C6AC15f178Fe8";

const ACCESS_ABI = [
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function ADMIN_ROLE() view returns (bytes32)",
  "function PAUSER_ROLE() view returns (bytes32)",
  "function GUARDIAN_ROLE() view returns (bytes32)",
  "function VALIDATOR_ROLE() view returns (bytes32)",
  "function PROVISIONER_ROLE() view returns (bytes32)",
  "function RECORDER_ROLE() view returns (bytes32)",
];

const BRIDGE_ABI = [
  "function setEmergencyGuardian(address guardian)",
  "function emergencyGuardian() view returns (address)",
];

const TIMELOCK_ABI = [
  "function CANCELLER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
];

const GUARDIAN_ABI = [
  "function guardianCount() view returns (uint256)",
  "function isGuardian(address account) view returns (bool)",
];

const CONTROLLER_ABI = [
  "function TIMELOCK() view returns (address)",
  "function GUARDIANS() view returns (address)",
  "function UNPAUSE_THRESHOLD() view returns (uint256)",
  "function UNPAUSE_DELAY() view returns (uint256)",
];

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
];

/**
 * Parse `--key-dir <path>`, `--controller <addr>`, `--execute`.
 * @returns {{ keyDir: string, controller: string|null, execute: boolean }}
 */
function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = "C:\\Users\\rickc\\ob-keys";
  let controller = null;
  let batch = "all";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") continue;
    if (arg === "--batch") {
      batch = argv[i + 1] ?? batch;
      i += 1;
    } else if (arg.startsWith("--batch=")) {
      batch = arg.slice("--batch=".length);
    } else if (arg === "--key-dir") {
      keyDir = argv[i + 1] ?? keyDir;
      i += 1;
    } else if (arg.startsWith("--key-dir=")) {
      keyDir = arg.slice("--key-dir=".length);
    } else if (arg === "--controller") {
      controller = argv[i + 1] ?? null;
      i += 1;
    } else if (arg.startsWith("--controller=")) {
      controller = arg.slice("--controller=".length);
    } else {
      throw new Error(
        `unknown argument: ${arg} (use --controller <addr> --key-dir <path> [--execute])`,
      );
    }
  }
  if (!["all", "security", "pause"].includes(batch)) {
    throw new Error(`--batch must be all, security or pause (got ${batch})`);
  }
  return { keyDir, controller, batch, execute: argv.includes("--execute") };
}

/** Read contracts.PauseController from the manifest when --controller is absent. */
function controllerFromManifest() {
  const manifest = path.join(
    path.dirname(new URL(import.meta.url).pathname),
    "..",
    "..",
    "deployments",
    "mainnet.json",
  );
  try {
    const json = JSON.parse(fs.readFileSync(manifest, "utf8"));
    return json?.contracts?.PauseController ?? null;
  } catch {
    return null;
  }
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

async function main() {
  const { keyDir, controller: controllerArg, batch, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, {
    staticNetwork: true,
  });

  const needsController = batch !== "security";
  let controller = controllerArg ?? controllerFromManifest();
  // In the security batch the controller is never used, but ethers refuses to
  // encode a null address in the array we build anyway; fall back to a real one.
  if (!needsController && !controller) controller = TIMELOCK;
  if (needsController) {
    if (!controller) {
      throw new Error(
        "no PauseController address: pass --controller 0x… (deploy it first with deploy-pause-controller.cjs), or use --batch security which needs no controller.",
      );
    }
    if (!ethers.isAddress(controller) || controller === ethers.ZeroAddress) {
      throw new Error(`invalid --controller address: ${controller}`);
    }
    if ((await provider.getCode(controller)) === "0x") {
      throw new Error(`${controller} has no code on chain ${CHAIN_ID} — deploy PauseController first.`);
    }
  }

  const gov = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  const guardian = new ethers.Contract(GUARDIAN, GUARDIAN_ABI, provider);
  const bridge = new ethers.Contract(BRIDGE, BRIDGE_ABI, provider);

  // The controller must be a PauseController wired to THIS timelock and THIS
  // guardian. Probing the getters catches a wrong address before any proposal.
  let ctlTimelock = null;
  let ctlGuardians = null;
  let ctlThreshold = null;
  let ctlDelay = null;
  if (needsController) {
    const ctl = new ethers.Contract(controller, CONTROLLER_ABI, provider);
    try {
      [ctlTimelock, ctlGuardians, ctlThreshold, ctlDelay] = await Promise.all([
        ctl.TIMELOCK(),
        ctl.GUARDIANS(),
        ctl.UNPAUSE_THRESHOLD(),
        ctl.UNPAUSE_DELAY(),
      ]);
    } catch (error) {
      throw new Error(
        `${controller} does not answer the PauseController getters ` +
          `(TIMELOCK/GUARDIANS/UNPAUSE_THRESHOLD/UNPAUSE_DELAY): ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (ctlTimelock.toLowerCase() !== TIMELOCK.toLowerCase()) {
      throw new Error(
        `controller TIMELOCK() is ${ctlTimelock}, expected ${TIMELOCK} — refusing to grant pause rights to a controller the live timelock cannot force-pause.`,
      );
    }
    if (ctlGuardians.toLowerCase() !== GUARDIAN.toLowerCase()) {
      throw new Error(
        `controller GUARDIANS() is ${ctlGuardians}, expected ${GUARDIAN} — refusing to wire a controller that reads a different guardian set.`,
      );
    }
  }

  const ac = (address) => new ethers.Contract(address, ACCESS_ABI, provider);
  const core = ac(OMNICORE);
  const registration = ac(OMNIREGISTRATION);
  const ledger = ac(VALIDATOR_LEDGER);
  const rewards = ac(REWARD_MANAGER);
  const treasury = ac(TREASURY_V2);
  const pol = ac(POL_MANAGER);

  /** Role getter with a keccak fallback when the contract does not expose it. */
  const roleOf = async (contract, name) => {
    try {
      return await contract[name]();
    } catch {
      return ethers.keccak256(ethers.toUtf8Bytes(name));
    }
  };

  const [
    coreAdmin,
    rewardsPauser,
    treasuryGuardian,
    polGuardian,
    cancellerRole,
    validatorRole,
    provisionerRole,
    recorderRole,
  ] = await Promise.all([
    roleOf(core, "ADMIN_ROLE"),
    roleOf(rewards, "PAUSER_ROLE"),
    roleOf(treasury, "GUARDIAN_ROLE"),
    roleOf(pol, "GUARDIAN_ROLE"),
    roleOf(timelock, "CANCELLER_ROLE"),
    roleOf(registration, "VALIDATOR_ROLE"),
    roleOf(registration, "PROVISIONER_ROLE"),
    roleOf(ledger, "RECORDER_ROLE"),
  ]);

  const [
    coreAdminHeld,
    cancellerHeld,
    cancellerOldHeld,
    rewardsHeld,
    treasuryOldHeld,
    polOldHeld,
    regValidatorHeld,
    regProvisionerHeld,
    ledgerRecorderHeld,
    guardianCount,
    currentBridgeGuardian,
  ] = await Promise.all([
    core.hasRole(coreAdmin, TIMELOCK),
    timelock.hasRole(cancellerRole, GUARDIAN),
    timelock.hasRole(cancellerRole, OLD_GUARDIAN),
    rewards.hasRole(rewardsPauser, controller),
    treasury.hasRole(treasuryGuardian, OLD_GUARDIAN),
    pol.hasRole(polGuardian, OLD_GUARDIAN),
    registration.hasRole(validatorRole, COMPROMISED),
    registration.hasRole(provisionerRole, COMPROMISED),
    ledger.hasRole(recorderRole, COMPROMISED),
    guardian.guardianCount(),
    bridge.emergencyGuardian(),
  ]);

  if (guardianCount < 3n) {
    throw new Error(
      `guardian ${GUARDIAN} reports guardianCount=${guardianCount}; refuse to wire a guardian set that cannot reach 3 approvals.`,
    );
  }

  const ifaceAccess = new ethers.Interface(ACCESS_ABI);
  const ifaceBridge = new ethers.Interface(BRIDGE_ABI);

  /** @type {{label: string, target: string, data: string, skip: boolean}[]} */
  const securityActions = [
    {
      label: "OmniCore.grantRole(ADMIN_ROLE, timelock) — unblocks pause, upgrades and the bridge admin surface",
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
      label: "timelock.revokeRole(CANCELLER_ROLE, old guardian) — its cancel call targets the dead controller",
      target: TIMELOCK,
      data: ifaceAccess.encodeFunctionData("revokeRole", [cancellerRole, OLD_GUARDIAN]),
      skip: !cancellerOldHeld,
    },
    {
      label: "OmniBridge.setEmergencyGuardian(live guardian) — moves the bridge off the stale set",
      target: BRIDGE,
      data: ifaceBridge.encodeFunctionData("setEmergencyGuardian", [GUARDIAN]),
      skip: currentBridgeGuardian.toLowerCase() === GUARDIAN.toLowerCase(),
    },
    {
      label: "OmniRegistration.revokeRole(PROVISIONER_ROLE, compromised key) — it is the ADMIN of VALIDATOR_ROLE",
      target: OMNIREGISTRATION,
      data: ifaceAccess.encodeFunctionData("revokeRole", [provisionerRole, COMPROMISED]),
      skip: !regProvisionerHeld,
    },
    {
      label: "OmniRegistration.revokeRole(VALIDATOR_ROLE, compromised key)",
      target: OMNIREGISTRATION,
      data: ifaceAccess.encodeFunctionData("revokeRole", [validatorRole, COMPROMISED]),
      skip: !regValidatorHeld,
    },
    {
      label: "ValidatorActivityLedger.revokeRole(RECORDER_ROLE, compromised key)",
      target: VALIDATOR_LEDGER,
      data: ifaceAccess.encodeFunctionData("revokeRole", [recorderRole, COMPROMISED]),
      skip: !ledgerRecorderHeld,
    },
  ];

  const pauseActions = needsController ? [
    {
      label: "OmniRewardManager.grantRole(PAUSER_ROLE, PauseController) — pause and unpause share this role",
      target: REWARD_MANAGER,
      data: ifaceAccess.encodeFunctionData("grantRole", [rewardsPauser, controller ?? TIMELOCK]),
      skip: rewardsHeld,
    },
    {
      label: "OmniTreasuryV2.revokeRole(GUARDIAN_ROLE, old guardian) — five unknown keys hold an instant pause",
      target: TREASURY_V2,
      data: ifaceAccess.encodeFunctionData("revokeRole", [treasuryGuardian, OLD_GUARDIAN]),
      skip: !treasuryOldHeld,
    },
    {
      label: "POLManager.revokeRole(GUARDIAN_ROLE, old guardian)",
      target: POL_MANAGER,
      data: ifaceAccess.encodeFunctionData("revokeRole", [polGuardian, OLD_GUARDIAN]),
      skip: !polOldHeld,
    },
  ] : [];

  const actions =
    batch === "security"
      ? securityActions
      : batch === "pause"
        ? pauseActions
        : [...securityActions, ...pauseActions];

  // Safety: never revoke from the live guardian or the timelock itself.
  for (const a of actions) {
    if (a.skip || !a.label.includes("revokeRole")) continue;
    for (const [who, name] of [
      [GUARDIAN, "the live guardian"],
      [TIMELOCK, "the timelock"],
      [GOVERNOR, "OmniGovernance"],
    ]) {
      if (a.data.toLowerCase().includes(who.slice(2).toLowerCase())) {
        throw new Error(`refusing to revoke a role from ${name}: ${a.label}`);
      }
    }
  }

  const live = actions.filter((a) => !a.skip);

  console.log("chain                   : 88008 (OmniCoin L1)");
  console.log("governor                :", GOVERNOR);
  console.log("timelock                :", TIMELOCK);
  console.log("pause controller        :", controller || "(not used in this batch)");
  console.log("live guardian           :", GUARDIAN, `(guardianCount=${guardianCount})`);
  console.log("retired guardian        :", OLD_GUARDIAN);
  if (needsController) {
    console.log(
      "controller wiring       :",
      `timelock=${ctlTimelock} guardians=${ctlGuardians} unpauseThreshold=${ctlThreshold} unpauseDelay=${Number(ctlDelay) / 3600}h`,
    );
  }
  console.log("proposal type           : CRITICAL (7-day timelock)");
  console.log("");
  console.log("current state:");
  console.log("  OmniCore ADMIN_ROLE -> timelock        :", coreAdminHeld);
  console.log("  timelock CANCELLER -> live guardian    :", cancellerHeld);
  console.log("  timelock CANCELLER -> old guardian     :", cancellerOldHeld);
  console.log("  RewardManager PAUSER -> controller     :", rewardsHeld);
  console.log("  Registration VALIDATOR -> compromised  :", regValidatorHeld);
  console.log("  Registration PROVISIONER -> compromised:", regProvisionerHeld);
  console.log("  Ledger RECORDER -> compromised         :", ledgerRecorderHeld);
  console.log("  TreasuryV2 GUARDIAN -> old guardian    :", treasuryOldHeld);
  console.log("  POLManager GUARDIAN -> old guardian    :", polOldHeld);
  console.log("  bridge emergencyGuardian               :", currentBridgeGuardian);
  console.log("");
  console.log(`actions to include: ${live.length} of ${actions.length} (max 10)`);
  actions.forEach((a, i) => {
    console.log(`  ${String(i + 1).padStart(2)} ${a.skip ? "skip" : "SEND"}  ${a.label}`);
  });

  if (live.length === 0) {
    console.log("\nEverything is already in the desired state — nothing to propose.");
    return;
  }
  if (live.length > 10) {
    throw new Error(
      `MAX_ACTIONS is 10; this batch would need ${live.length}. Split it and re-run.`,
    );
  }

  // 🛑 Every action must succeed when the timelock calls it as msg.sender.
  // OmniGovernance.execute swallows the inner revert as
  // InvalidProposalState(Queued, Queued) and state() stays Queued forever, so a
  // batch with one uncallable action (e.g. revokeRole whose role-admin the
  // timelock lacks — proposal 26, NODE-68) sits paging execute-due hourly and
  // can never execute. Prove each call before proposing.
  let reverted = 0;
  for (const a of live) {
    try {
      await provider.call({ from: TIMELOCK, to: a.target, data: a.data });
    } catch (error) {
      reverted += 1;
      console.error(
        `  PREFLIGHT REVERT ${a.label}: ${
          error instanceof Error ? error.message.slice(0, 160) : String(error)
        }`,
      );
    }
  }
  if (reverted > 0) {
    throw new Error(
      `refusing to propose: ${reverted} action(s) revert when called by the timelock`,
    );
  }
  console.log("preflight: every live action succeeds from the timelock");

  // The compromised-key revokes are pointless if any of them is dropped for space.
  for (const must of ["PROVISIONER_ROLE, compromised", "VALIDATOR_ROLE, compromised", "RECORDER_ROLE, compromised"]) {
    const a = actions.find((x) => x.label.includes(must));
    if (!a) throw new Error(`internal: missing action for ${must}`);
    if (a.skip) {
      console.log(`\nnote: ${must} is already clear on chain`);
    }
  }

  const blockNumber = await provider.getBlockNumber();
  const [threshold, power] = await Promise.all([
    gov.proposalThreshold(),
    gov.getVotingPowerAt(PROPOSAL_SENDER, blockNumber - 1),
  ]);
  console.log("");
  console.log("voting power (prior blk) :", power.toString());
  console.log("proposal threshold       :", threshold.toString());
  if (power < threshold) {
    console.log("\n🛑 The proposal account is below proposalThreshold — do not execute.");
    process.exitCode = 1;
    return;
  }

  const DESCRIPTION =
    "P-02 FIX_GOVERNANCE: brakes and compromised-key cleanup. " +
    "Grant OmniCore ADMIN_ROLE to the timelock (unblocks pause, upgrades and the bridge admin surface); " +
    `grant CANCELLER_ROLE to the live guardian ${GUARDIAN} and revoke it from the retired guardian ${OLD_GUARDIAN}; ` +
    `grant pause authority to PauseController ${controller} on the reward manager; repoint the bridge guardian; ` +
    `revoke VALIDATOR_ROLE, PROVISIONER_ROLE and RECORDER_ROLE from the compromised deployer key ${COMPROMISED}; ` +
    `revoke GUARDIAN_ROLE from the retired guardian on the treasury and the POL manager. No code changes; no funds move.`;

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to submit the proposal.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = gov.connect(wallet.connect(provider));
  const before = await gov.proposalCount();
  const tx = await connected.propose(
    PROPOSAL_TYPE_CRITICAL,
    live.map((a) => a.target),
    live.map(() => 0n),
    live.map((a) => a.data),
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
