#!/usr/bin/env node
/**
 * proposal20.cjs — status check and one-command execution for OmniGovernance
 * proposal 20 (the UpdateRegistry repair: grant DEFAULT_ADMIN to the successor,
 * then rotate the signer set).
 *
 * WHY THIS EXISTS
 * Every release attestation is frozen while the registry's only signer is the
 * retired deployer EOA. Governance already passed the repair; it sits in the
 * timelock until 2026-12-12T14:00:06Z. EXECUTOR_ROLE is address(0), so anyone
 * may execute it once it is ready — but "anyone" still needs a funded key, and
 * this host has none. This script does two jobs:
 *
 *   --status   read-only. Prints state, eta, readiness, and the current signer
 *              set. Exits 3 and emits a sentryAlert line when the proposal is
 *              READY but still queued (i.e. the repair is late).
 *   --execute  sends OmniGovernance.execute(20) from a key given in
 *              MAINNET_DEPLOYER_PRIVATE_KEY (or --key-file), then re-reads the
 *              registry and prints the new signers and threshold.
 *
 * USAGE
 *   node scripts/governance/proposal20.cjs --status
 *   MAINNET_DEPLOYER_PRIVATE_KEY=0x... node scripts/governance/proposal20.cjs --execute
 *
 * This script never prints a key and never writes it anywhere.
 */
"use strict";

const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { JsonRpcProvider, Wallet, Contract, keccak256, solidityPacked, AbiCoder, ZeroHash } = require("ethers");

const RPC = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const REGISTRY = "0xd8E2a242dd344BE4A61c3DdD4332717766EB648B";
const PROPOSAL_ID = 20n;

// The governor defines its own enum order, which is NOT the OpenZeppelin one:
// 0 Pending, 1 Active, 2 Defeated, 3 Succeeded, 4 Queued, 5 Executed,
// 6 Cancelled, 7 Expired  (OmniGovernance.sol:72-82).
const STATES = ["Pending", "Active", "Defeated", "Succeeded", "Queued", "Executed", "Cancelled", "Expired"];

const govAbi = [
  "function state(uint256) view returns (uint8)",
  "function getActions(uint256) view returns (address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash)",
  "function execute(uint256 proposalId)",
];
const timelockAbi = [
  "function getTimestamp(bytes32) view returns (uint256)",
  "function isOperationReady(bytes32) view returns (bool)",
  "function isOperationDone(bytes32) view returns (bool)",
];
const registryAbi = [
  "function getSigners() view returns (address[])",
  "function signerThreshold() view returns (uint256)",
  // UpdateRegistry.getLatestVersion returns the version string only
  // (contracts/UpdateRegistry.sol:610-615) — not the tuple an earlier draft
  // assumed, which is why the decode failed on 2026-12-10.
  "function getLatestVersion(string component) view returns (string)",
];

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const keyFileArg = args.indexOf("--key-file");
const keyFile = keyFileArg >= 0 ? args[keyFileArg + 1] : undefined;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function alert(msg) {
  try {
    execFileSync("logger", ["-t", "ob-detect", `sentryAlert: ${msg}`], { stdio: "ignore" });
  } catch {
    /* logger is best effort; the exit code still fails the unit */
  }
}

async function readState(provider) {
  const gov = new Contract(GOVERNOR, govAbi, provider);
  const timelock = new Contract(TIMELOCK, timelockAbi, provider);
  const registry = new Contract(REGISTRY, registryAbi, provider);

  const state = Number(await gov.state(PROPOSAL_ID));
  const actions = await gov.getActions(PROPOSAL_ID);
  const targets = [...actions[0]];
  const values = [...actions[1]];
  const calldatas = [...actions[2]];
  const salt = keccak256(solidityPacked(["string", "uint256"], ["OmniGov", PROPOSAL_ID]));
  const operationId = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["address[]", "uint256[]", "bytes[]", "bytes32", "bytes32"],
      [targets, values, calldatas, ZeroHash, salt],
    ),
  );
  const eta = await timelock.getTimestamp(operationId);
  const ready = await timelock.isOperationReady(operationId);
  const done = await timelock.isOperationDone(operationId);
  const signers = await registry.getSigners();
  const threshold = await registry.signerThreshold();
  let versions = [];
  for (const component of ["wallet", "mobile", "webapp"]) {
    try {
      versions.push(`${component}=${await registry.getLatestVersion(component)}`);
    } catch {
      versions.push(`${component}=?`);
    }
  }

  const now = (await provider.getBlock(await provider.getBlockNumber())).timestamp;
  return { state, eta, ready, done, signers, threshold, versions, now, operationId };
}

(async () => {
  const provider = new JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const s = await readState(provider);

  log(`proposal ${PROPOSAL_ID} state      : ${STATES[s.state] ?? s.state}`);
  log(`timelock eta               : ${s.eta > 0n ? new Date(Number(s.eta) * 1000).toISOString() : "none"}`);
  log(`operation ready / done     : ${s.ready} / ${s.done}`);
  log(`registry signers / threshold: [${s.signers.join(", ")}] / ${s.threshold}`);
  log(`latest versions            : ${s.versions.join(" ")}`);

  if (!execute) {
    if (s.state === 5) {
      log("already executed; nothing to do");
      return;
    }
    if (s.ready) {
      alert(
        `governance.prop20_ready - proposal 20 is executable and still ${STATES[s.state]}; ` +
          "release attestations stay frozen until it executes",
      );
      log("READY but not executed — a funded key must send execute(20)");
      process.exit(3);
    }
    const wait = s.eta > 0n ? Number(s.eta) - Number(s.now) : 0;
    log(`not ready yet${wait > 0 ? ` (${Math.ceil(wait / 3600)} h)` : ""}`);
    return;
  }

  // ---- execute ----
  if (s.state === 5) {
    log("already executed; refusing to send");
    return;
  }
  if (!s.ready) {
    throw new Error(`operation is not ready (eta ${s.eta}); refusing to send`);
  }

  let pk = (process.env.MAINNET_DEPLOYER_PRIVATE_KEY || "").trim();
  if (pk === "" && keyFile) pk = readFileSync(keyFile, "utf8").trim();
  if (pk === "") throw new Error("no key: set MAINNET_DEPLOYER_PRIVATE_KEY or pass --key-file");
  if (/^[0-9a-fA-F]{64}$/.test(pk)) pk = "0x" + pk;

  const wallet = new Wallet(pk, provider);
  const gov = new Contract(GOVERNOR, govAbi, wallet);
  const balance = await provider.getBalance(wallet.address);
  log(`sender                     : ${wallet.address} (${balance} wei)`);
  if (balance === 0n) throw new Error("sender has no native balance for gas");

  // Simulate first: a revert here costs nothing.
  await gov.execute.staticCall(PROPOSAL_ID);
  log("simulation OK; broadcasting");

  const tx = await gov.execute(PROPOSAL_ID, { gasLimit: 2_000_000n, gasPrice: 2n });
  log(`tx                         : ${tx.hash}`);
  const receipt = await tx.wait();
  log(`mined in block ${receipt.blockNumber}, status ${receipt.status}`);

  const after = await readState(provider);
  log(`after: state ${STATES[after.state] ?? after.state}`);
  log(`after: signers [${after.signers.join(", ")}] threshold ${after.threshold}`);
})().catch((err) => {
  console.error("FAILED:", err.shortMessage || err.message);
  process.exit(1);
});
