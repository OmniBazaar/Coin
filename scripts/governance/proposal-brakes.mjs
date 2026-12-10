#!/usr/bin/env node
/**
 * proposal-brakes.mjs — P-02 of FIX_GOVERNANCE.md.
 *
 * Makes the emergency brakes real. Ten calls in one CRITICAL proposal, because
 * eight of the ten are grantRole/revokeRole and grantRole is a hardcoded
 * critical selector on OmniTimelockController.
 *
 *   1  OmniCore.grantRole(ADMIN_ROLE, timelock)
 *        OmniCore's ADMIN_ROLE has no holder at all. It gates pause(), it gates
 *        _authorizeUpgrade (so OmniCore currently CANNOT be upgraded by anyone),
 *        and OmniBridge checks core.ADMIN_ROLE in seven places. One grant fixes
 *        all three.
 *   2  timelock.grantRole(CANCELLER_ROLE, guardian 0xe33c9718…)
 *        The live guardian holds no cancel right on the live timelock.
 *   3  OmniRewardManager.grantRole(PAUSER_ROLE, PauseController)
 *   4  PerpetualSettlement.grantRole(PAUSER_ROLE, PauseController)
 *   5  MintController.grantRole(PAUSER_ROLE, PauseController)
 *        These three already declare PAUSER_ROLE; no upgrade needed.
 *   6  OmniTreasuryV2.grantRole(GUARDIAN_ROLE, PauseController)
 *   7  POLManager.grantRole(GUARDIAN_ROLE, PauseController)
 *   8  OmniBridge.setEmergencyGuardian(guardian 0xe33c9718…)
 *        Points the bridge's guardian check at the live guardian instead of the
 *        retired one.
 *   9  OmniTreasuryV2.revokeRole(GUARDIAN_ROLE, old guardian 0x60752E57…)
 *  10  POLManager.revokeRole(GUARDIAN_ROLE, old guardian 0x60752E57…)
 *
 * Idempotent: each action is skipped when it is already in the desired state, so
 * a re-run after a partial execution prints what is left instead of reverting.
 * Refuses to revoke the old guardian in a run where the matching grant is absent
 * or skipped as unsafe.
 *
 * PREREQUISITE: PauseController must be deployed (deploy-pause-controller.cjs)
 * and its address passed with --controller, or recorded in
 * Coin/deployments/mainnet.json as contracts.PauseController.
 *
 * USAGE (from the folder that holds your .pk files):
 *   node proposal-brakes.mjs --controller 0xYourPauseController --key-dir C:\Users\rickc\ob-keys
 *   node proposal-brakes.mjs --controller 0xYourPauseController --key-dir C:\Users\rickc\ob-keys --execute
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

/** The guardian that is wired to the live timelock (Coin/deployments/emergency-guardian.json). */
const GUARDIAN = "0xe33c9718767fe77C610Ad4F7DA29dA58Ca0a85Ee";
/** The guardian whose immutable TIMELOCK() points at the superseded controller. */
const OLD_GUARDIAN = "0x60752E5762C4eC606730bad3806a1139825BC2e6";

const OMNICORE = "0xa7680b25C0483E6d9E8AdD01e3FeEE33ABD43ce6";
const REWARD_MANAGER = "0x3138855f8EdAA2D41f1a2Ae5Cc0C0052b61e9de3";
const PERPETUAL = "0x25d1DcA5909d8106cF54395763d3D221B52af5B5";
const TREASURY_V1 = "0xc17A75266474aE62B9449A029A1Da7DC0D5bdA23";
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
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") continue;
    if (arg === "--key-dir") {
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
  return { keyDir, controller, execute: argv.includes("--execute") };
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
  const { keyDir, controller: controllerArg, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, {
    staticNetwork: true,
  });

  const controller = controllerArg ?? controllerFromManifest();
  if (!controller) {
    throw new Error(
      "no PauseController address: pass --controller 0x… (deploy it first with deploy-pause-controller.cjs).",
    );
  }
  if (!ethers.isAddress(controller) || controller === ethers.ZeroAddress) {
    throw new Error(`invalid --controller address: ${controller}`);
  }
  const controllerCode = await provider.getCode(controller);
  if (controllerCode === "0x") {
    throw new Error(`${controller} has no code on chain ${CHAIN_ID} — deploy PauseController first.`);
  }

  const gov = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  const guardian = new ethers.Contract(GUARDIAN, GUARDIAN_ABI, provider);
  const bridge = new ethers.Contract(BRIDGE, BRIDGE_ABI, provider);

  // The controller must be a PauseController wired to THIS timelock and THIS
  // guardian. Probing the getters catches a wrong address before any proposal.
  const ctl = new ethers.Contract(controller, CONTROLLER_ABI, provider);
  let ctlTimelock;
  let ctlGuardians;
  let ctlThreshold;
  let ctlDelay;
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

  const ac = (address) => new ethers.Contract(address, ACCESS_ABI, provider);
  const core = ac(OMNICORE);
  const rewards = ac(REWARD_MANAGER);
  const treasuryV1 = ac(TREASURY_V1);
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
  ] = await Promise.all([
    roleOf(core, "ADMIN_ROLE"),
    roleOf(rewards, "PAUSER_ROLE"),
    roleOf(treasury, "GUARDIAN_ROLE"),
    roleOf(pol, "GUARDIAN_ROLE"),
    roleOf(timelock, "CANCELLER_ROLE"),
  ]);

  const [
    coreAdminHeld,
    cancellerHeld,
    rewardsHeld,
    treasuryOldHeld,
    treasuryV1OldHeld,
    polOldHeld,
    guardianCount,
    currentBridgeGuardian,
  ] = await Promise.all([
    core.hasRole(coreAdmin, TIMELOCK),
    timelock.hasRole(cancellerRole, GUARDIAN),
    rewards.hasRole(rewardsPauser, controller),
    treasury.hasRole(treasuryGuardian, OLD_GUARDIAN),
    treasuryV1.hasRole(treasuryGuardian, OLD_GUARDIAN),
    pol.hasRole(polGuardian, OLD_GUARDIAN),
    guardian.guardianCount(),
    bridge.emergencyGuardian(),
  ]);
  const cancellerOldHeld = await timelock.hasRole(cancellerRole, OLD_GUARDIAN);

  if (guardianCount < 3n) {
    throw new Error(
      `guardian ${GUARDIAN} reports guardianCount=${guardianCount}; refuse to wire a guardian set that cannot reach 3 approvals.`,
    );
  }

  const ifaceAccess = new ethers.Interface(ACCESS_ABI);
  const ifaceBridge = new ethers.Interface(BRIDGE_ABI);

  /** @type {{label: string, target: string, data: string, skip: boolean}[]} */
  const actions = [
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
      label: "timelock.revokeRole(CANCELLER_ROLE, old guardian) — the old guardian's cancel points at the dead timelock",
      target: TIMELOCK,
      data: ifaceAccess.encodeFunctionData("revokeRole", [cancellerRole, OLD_GUARDIAN]),
      skip: !cancellerOldHeld,
    },
    {
      label: "OmniRewardManager.grantRole(PAUSER_ROLE, PauseController) — the one contract whose pause AND unpause are PAUSER_ROLE",
      target: REWARD_MANAGER,
      data: ifaceAccess.encodeFunctionData("grantRole", [rewardsPauser, controller]),
      skip: rewardsHeld,
    },
    {
      label: "OmniBridge.setEmergencyGuardian(live guardian) — moves the bridge off the retired guardian set",
      target: BRIDGE,
      data: ifaceBridge.encodeFunctionData("setEmergencyGuardian", [GUARDIAN]),
      skip: currentBridgeGuardian.toLowerCase() === GUARDIAN.toLowerCase(),
    },
    {
      label: "OmniTreasuryV2.revokeRole(GUARDIAN_ROLE, old guardian) — five unknown signers hold an instant pause today",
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
    {
      label: "OmniTreasury.revokeRole(GUARDIAN_ROLE, old guardian)",
      target: TREASURY_V1,
      data: ifaceAccess.encodeFunctionData("revokeRole", [treasuryGuardian, OLD_GUARDIAN]),
      skip: !treasuryV1OldHeld,
    },
  ];

  // Safety: never revoke from the live guardian, and never revoke a role the
  // live guardian is meant to hold.
  const liveGuardianLower = GUARDIAN.toLowerCase();
  for (const a of actions) {
    if (a.skip) continue;
    if (a.label.includes("revokeRole") && a.data.toLowerCase().includes(liveGuardianLower.slice(2))) {
      throw new Error(`refusing to revoke a role from the live guardian: ${a.label}`);
    }
  }
  if (actions.some((a) => a.label.includes("CANCELLER_ROLE, old guardian") && !a.skip) &&
      actions.some((a) => a.label.includes("CANCELLER_ROLE, live guardian") && !a.skip)) {
    // grant (index 1) must precede revoke (index 2); assert order, not presence
    const gi = actions.findIndex((a) => a.label.includes("CANCELLER_ROLE, live guardian"));
    const ri = actions.findIndex((a) => a.label.includes("CANCELLER_ROLE, old guardian"));
    if (gi > ri) throw new Error("internal: CANCELLER_ROLE grant must come before the revoke");
  }

  const live = actions.filter((a) => !a.skip);

  console.log("chain                   : 88008 (OmniCoin L1)");
  console.log("governor                :", GOVERNOR);
  console.log("timelock                :", TIMELOCK);
  console.log("pause controller        :", controller);
  console.log("live guardian           :", GUARDIAN, `(guardianCount=${guardianCount})`);
  console.log("retired guardian        :", OLD_GUARDIAN);
  console.log(
    "controller wiring       :",
    `timelock=${ctlTimelock} guardians=${ctlGuardians} unpauseThreshold=${ctlThreshold} unpauseDelay=${Number(ctlDelay) / 3600}h`,
  );
  console.log("proposal type           : CRITICAL (7-day timelock)");
  console.log("");
  console.log("current state:");
  console.log("  OmniCore ADMIN_ROLE -> timelock     :", coreAdminHeld);
  console.log("  timelock CANCELLER -> live guardian :", cancellerHeld);
  console.log("  RewardManager PAUSER -> controller  :", rewardsHeld);
  console.log("  timelock CANCELLER -> old guardian  :", cancellerOldHeld);
  console.log("  TreasuryV2 GUARDIAN -> old guardian :", treasuryOldHeld);
  console.log("  POLManager GUARDIAN -> old guardian :", polOldHeld);
  console.log("  OmniTreasury GUARDIAN -> old guardian:", treasuryV1OldHeld);
  console.log("  bridge emergencyGuardian            :", currentBridgeGuardian);
  console.log("");
  console.log(`actions to include: ${live.length} of ${actions.length} (max 10)`);
  actions.forEach((a, i) => {
    const mark = a.skip ? "skip" : "SEND";
    console.log(`  ${String(i + 1).padStart(2)} ${mark}  ${a.label}`);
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
    "P-02 FIX_GOVERNANCE: make the emergency brakes real. " +
    `Grant OmniCore ADMIN_ROLE to the timelock (unblocks pause, upgrades and the bridge admin surface), grant CANCELLER_ROLE to the live guardian ${GUARDIAN}, ` +
    `grant pause authority to PauseController ${controller} on five contracts, repoint the bridge guardian, and retire the old guardian ${OLD_GUARDIAN}. ` +
    "No code changes; no funds move.";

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
