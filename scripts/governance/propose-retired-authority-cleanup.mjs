#!/usr/bin/env node
/**
 * Governance cleanup of retired-key authorities found by the 2026-12-21
 * blast-radius audit. Dry-run by default; nothing is sent without --execute.
 *
 * SETS
 *   routine                  (9 actions, ROUTINE 48h timelock)
 *     Bootstrap.adminBanNode(old five retired staking keys)   x5
 *     Bootstrap.adminBanNode(orphan D0F9 service node)        x1
 *     Bootstrap.adminBanNode(old zara listing node c2e3)      x1
 *     Bootstrap.adminBanNode(old omnirick listing node 213490) x1
 *     OmniFractionalNFT.setFeeVault(UnifiedFeeVault)          x1
 *
 *   critical-core            (6 actions, CRITICAL 7-day timelock)
 *     OmniCore.grantRole(ADMIN_ROLE, OmniTimelockController)
 *     OmniCore.setValidator(old staking key i, false)         x5
 *     → removes the five compromised old staking keys from
 *       OmniCore.isValidator(), closing OmniPriceOracle.submitPrice
 *       capture (minValidators = 5, and the attacker holds all five) and
 *       AVALANCHE_VALIDATOR_ROLE. The grantRole action gives the timelock
 *       ADMIN_ROLE first; later actions execute from the timelock in the same
 *       batch, so setValidator succeeds.
 *
 *   critical-registration-grant   (1 action, CRITICAL 7-day timelock)
 *     OmniRegistration.grantRole(PROVISIONER_ROLE, OmniTimelockController)
 *     → VALIDATOR_ROLE/KYC_ATTESTOR_ROLE's role admin on OmniRegistration is
 *       PROVISIONER_ROLE (held only by ValidatorProvisioner), so the timelock
 *       must hold PROVISIONER_ROLE before it can revoke them.
 *
 *   critical-registration-revoke  (10 actions, CRITICAL 7-day timelock)
 *     OmniRegistration.revokeRole(VALIDATOR_ROLE, old key i)       x5
 *     OmniRegistration.revokeRole(KYC_ATTESTOR_ROLE, old key i)    x5
 *     → dormant roles today (their only legacy handlers revert retired),
 *       cleanup / defense in depth. Submit only after the grant proposal
 *       above has executed.
 *
 * RUN IT (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-retired-authority-cleanup.mjs --set routine
 *   node propose-retired-authority-cleanup.mjs --set routine --key-dir . --execute
 *   (same for critical-core / critical-registration)
 *
 * The treasury key is selected by DERIVED ADDRESS, never by filename; no key
 * material is printed. The proposal id is read back from proposalCount().
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const PROPOSAL_SENDER = "0x5169ce023c76f516710395BDad053d935C054aa2";
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const BOOTSTRAP = "0xB7317dF915464eD08b287843b67cD750966e79F8";
const OMNI_CORE = "0xa7680b25C0483E6d9E8AdD01e3FeEE33ABD43ce6";
const OMNI_REGISTRATION = "0x2B05cbA7740EE483f6151Fa40CF5D48C45A1AD88";
const FRACTIONAL_NFT = "0x2d7015a142ee161969f060C9011d490C3c294456";
const UNIFIED_FEE_VAULT = "0xf702f60683c5AFd2351d0b0941c0AADEa62015e1";

const OLD_STAKING = [
  "0xA1E8114f119568F544b17E971B8E385D51e6Ec94",
  "0x70578755D55734155720295D89E5d5B8a0cB1e53",
  "0xde1292e1d0dA189B97E5dcBfa030A5E402748C3A",
  "0xE7CDD15C675594C0B21f9E50C73E6D33288A90d1",
  "0x1eba49E6dD1D52663339aB071BF770F97fFd8a3C",
];
const EXTRA_BANS = [
  "0xD0F9115e4a95b1d57F3fAb95e812F195c8989c8a", // orphan compromised wallet, active computation node
  "0xc2e3cc12dB165879d9686C4Ab485cB82Bd77243E", // retired zara listing node
  "0x213490a7C0E1681ad4239FBbE829994aeEecd193", // retired omnirick listing node
];

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
];
const TIMELOCK_ABI = [
  "function isCriticalSelector(bytes4 selector) view returns (bool)",
  "function getBatchRequiredDelay(bytes[] calldatas) view returns (uint256)",
];
const BOOTSTRAP_ABI = ["function adminBanNode(address nodeAddress)"];
const CORE_ABI = [
  "function ADMIN_ROLE() view returns (bytes32)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function getRoleAdmin(bytes32 role) view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "function setValidator(address validator, bool active)",
];
const REG_ABI = [
  "function PROVISIONER_ROLE() view returns (bytes32)",
  "function VALIDATOR_ROLE() view returns (bytes32)",
  "function KYC_ATTESTOR_ROLE() view returns (bytes32)",
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
];
const FRACTIONAL_ABI = ["function setFeeVault(address newFeeVault)"];

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = ".";
  let set = "";
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") continue;
    if (a === "--key-dir") keyDir = argv[++i] ?? keyDir;
    else if (a.startsWith("--key-dir=")) keyDir = a.slice(10);
    else if (a === "--set") set = argv[++i] ?? "";
    else if (a.startsWith("--set=")) set = a.slice(6);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (
    ![
      "routine",
      "critical-core",
      "critical-registration-grant",
      "critical-registration-revoke",
    ].includes(set)
  ) {
    throw new Error(
      "pass --set routine|critical-core|critical-registration-grant|critical-registration-revoke",
    );
  }
  return { keyDir, set, execute: argv.includes("--execute") };
}

function resolveKeyByAddress(keyDir, wanted) {
  const entries = fs.readdirSync(keyDir).filter((n) => n.toLowerCase().endsWith(".pk"));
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

async function buildSet(set, provider) {
  if (set === "routine") {
    const boot = new ethers.Interface(BOOTSTRAP_ABI);
    const frac = new ethers.Interface(FRACTIONAL_ABI);
    const banned = [...OLD_STAKING, ...EXTRA_BANS];
    const targets = [...banned.map(() => BOOTSTRAP), FRACTIONAL_NFT];
    const calldatas = [
      ...banned.map((a) => boot.encodeFunctionData("adminBanNode", [a])),
      frac.encodeFunctionData("setFeeVault", [UNIFIED_FEE_VAULT]),
    ];
    const description =
      "Retired-key cleanup (routine): ban the five retired 2026-11-15 staking keys and three " +
      "compromised/retired node addresses (orphan D0F9 service node, old zara and old omnirick " +
      "listing nodes) in Bootstrap so they cannot be active or re-register, and repoint " +
      "OmniFractionalNFT.feeVault from the compromised deployer to UnifiedFeeVault. No funds move.";
    return { targets, calldatas, description, proposalType: 0, label: "ROUTINE" };
  }
  if (set === "critical-core") {
    const core = new ethers.Interface(CORE_ABI);
    const adminRole = await provider.call({
      to: OMNI_CORE,
      data: core.encodeFunctionData("ADMIN_ROLE"),
    });
    const adminRoleVal = core.decodeFunctionResult("ADMIN_ROLE", adminRole)[0];
    const targets = [OMNI_CORE, ...OLD_STAKING.map(() => OMNI_CORE)];
    const calldatas = [
      core.encodeFunctionData("grantRole", [adminRoleVal, TIMELOCK]),
      ...OLD_STAKING.map((a) => core.encodeFunctionData("setValidator", [a, false])),
    ];
    const description =
      "Retired-key cleanup (critical): grant OmniCore.ADMIN_ROLE to the timelock and setValidator(false) " +
      "for the five retired 2026-11-15 staking keys. Removes them from OmniCore.isValidator(), closing " +
      "OmniPriceOracle.submitPrice capture and AVALANCHE_VALIDATOR_ROLE. No funds move.";
    return { targets, calldatas, description, proposalType: 1, label: "CRITICAL" };
  }
  const reg = new ethers.Interface(REG_ABI);
  if (set === "critical-registration-grant") {
    // OmniRegistration does not expose a PROVISIONER_ROLE() getter; the role
    // id is keccak256("PROVISIONER_ROLE") (matches getRoleAdmin(VALIDATOR_ROLE)
    // = 0x7670093c…46df on chain).
    const provRole = ethers.id("PROVISIONER_ROLE");
    return {
      targets: [OMNI_REGISTRATION],
      calldatas: [
        reg.encodeFunctionData("grantRole", [provRole, TIMELOCK]),
      ],
      description:
        "Retired-key cleanup (critical, step 1 of 2): grant OmniRegistration.PROVISIONER_ROLE to the " +
        "timelock so it can revoke the dormant VALIDATOR_ROLE and KYC_ATTESTOR_ROLE from the five " +
        "retired 2026-11-15 staking keys in a following proposal. Role handlers already revert as " +
        "retired. No funds move.",
      proposalType: 1,
      label: "CRITICAL",
    };
  }
  const [validatorRole, kycRole] = await Promise.all([
    provider.call({ to: OMNI_REGISTRATION, data: reg.encodeFunctionData("VALIDATOR_ROLE") }),
    provider.call({ to: OMNI_REGISTRATION, data: reg.encodeFunctionData("KYC_ATTESTOR_ROLE") }),
  ]);
  const vRole = reg.decodeFunctionResult("VALIDATOR_ROLE", validatorRole)[0];
  const kRole = reg.decodeFunctionResult("KYC_ATTESTOR_ROLE", kycRole)[0];
  const targets = OLD_STAKING.map(() => OMNI_REGISTRATION).concat(OLD_STAKING.map(() => OMNI_REGISTRATION));
  const calldatas = [
    ...OLD_STAKING.map((a) => reg.encodeFunctionData("revokeRole", [vRole, a])),
    ...OLD_STAKING.map((a) => reg.encodeFunctionData("revokeRole", [kRole, a])),
  ];
  const description =
    "Retired-key cleanup (critical, step 2 of 2): revoke the dormant VALIDATOR_ROLE and KYC_ATTESTOR_ROLE " +
    "from the five retired 2026-11-15 staking keys on OmniRegistration. Requires the timelock to hold " +
    "PROVISIONER_ROLE from the step 1 proposal. No funds move.";
  return { targets, calldatas, description, proposalType: 1, label: "CRITICAL" };
}

async function main() {
  const { keyDir, set, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) throw new Error(`RPC chain ${network.chainId} != ${CHAIN_ID}`);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);

  const built = await buildSet(set, provider);
  if (built.targets.length > 10) throw new Error(`MAX_ACTIONS is 10; got ${built.targets.length}`);

  const criticalFlags = [];
  for (const data of built.calldatas) {
    const selector = data.slice(0, 10);
    criticalFlags.push({ selector, critical: await timelock.isCriticalSelector(selector) });
  }
  const batchDelay = await timelock.getBatchRequiredDelay(built.calldatas);
  const block = await provider.getBlock("latest");
  const [threshold, power, proposalCount] = await Promise.all([
    governor.proposalThreshold(),
    governor.getVotingPowerAt(PROPOSAL_SENDER, block.number - 1),
    governor.proposalCount(),
  ]);

  console.log("set                   :", set, `(${built.label})`);
  console.log("actions               :", built.targets.length);
  console.log("batch delay (seconds) :", batchDelay.toString(), `(${Number(batchDelay) / 3600}h)`);
  console.log("proposal type         :", built.proposalType);
  console.log("proposal sender       :", PROPOSAL_SENDER);
  console.log("voting power          :", power.toString());
  console.log("threshold             :", threshold.toString());
  console.log("proposal count        :", proposalCount.toString(), `→ expected id ${(BigInt(proposalCount) + 1n).toString()}`);
  console.log("description           :", built.description);
  for (let i = 0; i < built.targets.length; i += 1) {
    const { selector, critical } = criticalFlags[i];
    let sim = "OK";
    try {
      await provider.call({ from: TIMELOCK, to: built.targets[i], data: built.calldatas[i] });
    } catch (error) {
      sim = "REVERT " + (error instanceof Error ? error.message.slice(0, 80) : String(error));
    }
    console.log(
      `  [${i}] ${built.targets[i]} ${selector} critical=${critical} sim-from-timelock=${sim}`,
    );
  }
  const needsCritical = criticalFlags.some((f) => f.critical) || Number(batchDelay) > 48 * 3600;
  if (needsCritical && built.proposalType !== 1) {
    throw new Error("this set has a critical selector / >48h delay but was built as ROUTINE");
  }
  if (!needsCritical && built.proposalType !== 0) {
    throw new Error("this set has no critical action but was built as CRITICAL");
  }
  if (power < threshold) throw new Error("proposal account is below proposalThreshold — do not execute.");
  if (set === "critical-core") {
    console.log(
      "note: setValidator simulations revert until action [0] grants ADMIN_ROLE to the timelock in the same batch (expected).",
    );
  }
  if (set === "critical-registration-revoke") {
    console.log(
      "note: revokeRole simulations revert until the step-1 proposal has granted PROVISIONER_ROLE to the timelock (expected).",
    );
  }

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to submit the proposal.");
    return;
  }
  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = governor.connect(wallet.connect(provider));
  const before = await governor.proposalCount();
  const tx = await connected.propose(
    built.proposalType,
    built.targets,
    built.targets.map(() => 0n),
    built.calldatas,
    built.description,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 3_500_000n },
  );
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for receipt…`);
  const receipt = await tx.wait();
  const id = await governor.proposalCount();
  console.log(`status ${receipt.status} block ${receipt.blockNumber}`);
  console.log(`proposal id: ${id.toString()} (was ${before.toString()})`);
  console.log(
    `Next: node step-proposal.mjs --id ${id.toString()} --step vote|queue|execute --execute`,
  );
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
