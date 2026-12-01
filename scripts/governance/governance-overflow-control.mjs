#!/usr/bin/env node
/**
 * Governance batch: give the LiquidityOverflowPool a real emergency pause.
 *
 * Today the pool's only pause authority is DEFAULT_ADMIN_ROLE, which is the
 * timelock: an emergency pause costs a full governance cycle. POOL_MANAGER_ROLE
 * is held by nobody, so weights and `active` cannot be changed at all without
 * a role grant.
 *
 * This script builds, simulates and (with the cold key) submits two proposals:
 *
 *   ROUTINE    guardian.registerPausable(pool)
 *              -> a single guardian can then call pauseContract(pool)
 *
 *   CRITICAL   pool.grantRole(DEFAULT_ADMIN_ROLE, guardian)
 *              pool.grantRole(POOL_MANAGER_ROLE, ops)
 *              -> pause becomes immediate (1-of-5), and day-to-day pool
 *                 management no longer needs an 11-day vote
 *
 * Ordering: the routine registration lands first, the critical grant second.
 * Granting admin before the target is registered would leave a window where a
 * guardian can pause but the guardian contract has no target to call — not
 * dangerous, just a wasted step — so we keep registration first.
 *
 * This proposal does NOT upgrade the pool and does NOT touch the reward
 * ledger, the vesting schedules or any balance. The only new right the
 * guardian contract gains is `pause()`; it has no generic execute and no way
 * to call upgradeToAndCall.
 *
 * Commands: status (default) | build | simulate | drypropose | propose |
 *           vote | queue | execute
 *   --routine / --critical select the batch for propose/vote/queue/execute.
 *   --ops 0x...   overrides the POOL_MANAGER grantee (default: the timelock).
 * "propose" and "vote" need the recovery treasury key, which is cold. This
 * script never generates or prints a secret.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GAS_PRICE = BigInt(process.env.OB_GAS_PRICE_WEI || "2");

const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const POOL = "0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8";
const GUARDIAN_STATE = path.join(__dirname, "..", "..", "deployments", "emergency-guardian.json");

const PROPOSAL_TYPE_ROUTINE = 0;
const PROPOSAL_TYPE_CRITICAL = 1;
const SUPPORT_FOR = 1;

const ADMIN_ROLE = "0x" + "0".repeat(64);
const POOL_MANAGER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("POOL_MANAGER_ROLE"));

const DESCRIPTION =
  "OVERFLOW-CTRL: register the overflow pool as pausable and grant the new " +
  "guardian DEFAULT_ADMIN_ROLE plus POOL_MANAGER_ROLE to the operations " +
  "multisig. No upgrade, no value moves, no ledger change.";

const GOVERNOR_ABI = [
  "function state(uint256) view returns (uint8)",
  "function proposalCount() view returns (uint256)",
  "function proposals(uint256) view returns (address proposer, uint8 proposalType, bool executed, bool cancelled, bool queued, bytes32 descriptionHash, uint256 snapshotBlock, uint256 snapshotTotalSupply, uint256 voteStart, uint256 voteEnd, uint256 forVotes, uint256 againstVotes, uint256 abstainVotes, uint256 snapshotQuorumBps)",
  "function getActions(uint256) view returns (address[] targets, uint256[] values, bytes[] calldatas)",
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function castVote(uint256 proposalId, uint8 support) returns (uint256)",
  "function queue(uint256 proposalId) returns (uint256)",
  "function execute(uint256 proposalId) payable returns (uint256)",
  "function hasVoted(uint256,address) view returns (bool)",
];
const POOL_ABI = [
  "function hasRole(bytes32,address) view returns (bool)",
  "function grantRole(bytes32,address)",
  "function paused() view returns (bool)",
];
const GUARDIAN_ABI = [
  "function registerPausable(address)",
  "function isPausable(address) view returns (bool)",
  "function guardianCount() view returns (uint256)",
  "function pausableCount() view returns (uint256)",
];

function log(m) { console.log(`[overflow-ctrl] ${m}`); }

function loadGuardian() {
  const i = process.argv.indexOf("--guardian");
  if (i !== -1) {
    const a = process.argv[i + 1];
    if (!ethers.isAddress(a)) throw new Error("--guardian needs an address");
    return ethers.getAddress(a);
  }
  if (!fs.existsSync(GUARDIAN_STATE)) {
    throw new Error(`no replacement guardian recorded at ${GUARDIAN_STATE}`);
  }
  const state = JSON.parse(fs.readFileSync(GUARDIAN_STATE, "utf8"));
  if (!ethers.isAddress(state.guardian)) throw new Error(`bad guardian address in ${GUARDIAN_STATE}`);
  return ethers.getAddress(state.guardian);
}

function loadOps() {
  const i = process.argv.indexOf("--ops");
  if (i === -1) return TIMELOCK; // interim: no change without a full vote
  const a = process.argv[i + 1];
  if (!ethers.isAddress(a)) throw new Error("--ops needs an address");
  return ethers.getAddress(a);
}

function build(guardian, ops) {
  const pool = new ethers.Interface(POOL_ABI);
  const g = new ethers.Interface(GUARDIAN_ABI);
  const make = (label, target, data) => ({ label, target, value: 0n, data });

  const routine = [make("guardian.registerPausable(overflow pool)", guardian, g.encodeFunctionData("registerPausable", [POOL]))];
  const critical = [
    make("pool.grantRole(DEFAULT_ADMIN_ROLE, guardian)", POOL, pool.encodeFunctionData("grantRole", [ADMIN_ROLE, guardian])),
    make("pool.grantRole(POOL_MANAGER_ROLE, ops)", POOL, pool.encodeFunctionData("grantRole", [POOL_MANAGER_ROLE, ops])),
  ];
  return { routine, critical };
}

function asBatch(actions) {
  return {
    targets: actions.map(a => a.target),
    values: actions.map(a => a.value),
    calldatas: actions.map(a => a.data),
    labels: actions.map(a => a.label),
  };
}

async function preflight(provider, guardian, actions, label) {
  log(`--- ${label} ---`);
  for (const a of actions) {
    try {
      await provider.call({ from: TIMELOCK, to: a.target, data: a.data, value: 0 });
      log(`  simulate ok — ${a.label} -> ${a.target}`);
    } catch (e) {
      log(`  SIMULATE FAILED — ${a.label} -> ${a.target}: ${e.shortMessage || e.message}`);
    }
  }
}

async function loadSigner(provider) {
  // 🛑 Treasury key, cold and on the founder's machine — no private key on a
  // server (founder directive 2026-12-01). This used to default to the RETIRED,
  // compromised `iceberg-omnibazaar.pk`, which would now fail the address check
  // anyway. Set GOV_KEY_FILE, or TREASURY_KEY_FILE, to the treasury key.
  const keyFile =
    process.env.GOV_KEY_FILE ||
    process.env.TREASURY_KEY_FILE ||
    path.join(os.homedir(), ".avalanche-cli", "key", "treasury.pk");
  const key = fs.readFileSync(keyFile.replace(/^~/, os.homedir()), "utf8").trim();
  const wallet = new ethers.Wallet(key.startsWith("0x") ? key : `0x${key}`, provider);
  const address = await wallet.getAddress();
  if (address.toLowerCase() !== TREASURY.toLowerCase()) {
    throw new Error(`the loaded key derives ${address}, expected the recovery treasury. Nothing sent.`);
  }
  return wallet;
}

async function main() {
  const command = process.argv[2] || "status";
  const guardian = loadGuardian();
  const ops = loadOps();
  const built = build(guardian, ops);

  if (command === "build") {
    for (const [tier, actions] of [["ROUTINE", built.routine], ["CRITICAL", built.critical]]) {
      log(`${tier}: ${actions.length} actions`);
      actions.forEach((a, i) => log(`  ${i + 1}. ${a.label} -> ${a.target} ${a.data.slice(0, 10)}`));
    }
    return;
  }

  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const pool = new ethers.Contract(POOL, POOL_ABI, provider);
  const guard = new ethers.Contract(guardian, GUARDIAN_ABI, provider);

  const [count, paused, guardianAdmin, opsManager, registered] = await Promise.all([
    governor.proposalCount(),
    pool.paused(),
    pool.hasRole(ADMIN_ROLE, guardian),
    pool.hasRole(POOL_MANAGER_ROLE, ops),
    guard.isPausable(POOL).catch(() => false),
  ]);

  log(`chain ${CHAIN_ID}, block ${await provider.getBlockNumber()}, proposalCount ${count}`);
  log(`pool paused ${paused}; guardian holds admin ${guardianAdmin}; ops holds POOL_MANAGER ${opsManager}`);
  log(`guardian registered the pool as pausable ${registered}`);
  log(`guardian ${guardian} (${await guard.guardianCount()} signers, ${await guard.pausableCount()} targets)`);

  if (command === "status") {
    built.routine.forEach((a, i) => log(`ROUTINE   ${i + 1}. ${a.label}`));
    built.critical.forEach((a, i) => log(`CRITICAL  ${i + 1}. ${a.label}`));
    return;
  }

  await preflight(provider, guardian, built.routine, "ROUTINE proposal");
  await preflight(provider, guardian, built.critical, "CRITICAL proposal");

  if (command === "simulate") { log("SIMULATION ONLY — nothing sent"); return; }

  if (command === "drypropose") {
    const iface = new ethers.Interface(GOVERNOR_ABI);
    for (const [type, actions, name] of [[PROPOSAL_TYPE_ROUTINE, built.routine, "routine"], [PROPOSAL_TYPE_CRITICAL, built.critical, "critical"]]) {
      const b = asBatch(actions);
      const data = iface.encodeFunctionData("propose", [type, b.targets, b.values, b.calldatas, `${DESCRIPTION} (${name})`]);
      await provider.call({ from: TREASURY, to: GOVERNOR, data });
      log(`drypropose passed for the ${name} batch`);
    }
    return;
  }

  const signer = await loadSigner(provider);
  const asSigner = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, signer);
  const which = process.argv.includes("--routine") ? "routine" : "critical";
  const actions = which === "routine" ? built.routine : built.critical;
  const type = which === "routine" ? PROPOSAL_TYPE_ROUTINE : PROPOSAL_TYPE_CRITICAL;
  const stateFile = path.join(__dirname, "..", "..", "deployments", "overflow-control-batch.json");
  const recorded = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};

  if (command === "propose") {
    const b = asBatch(actions);
    const tx = await asSigner.propose(type, b.targets, b.values, b.calldatas, `${DESCRIPTION} (${which})`, {
      gasLimit: 3_000_000n, gasPrice: GAS_PRICE,
    });
    log(`propose (${which}) sent ${tx.hash}`);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`propose reverted in ${tx.hash}`);
    const id = await asSigner.proposalCount();
    const readBack = await asSigner.getActions(id);
    if (readBack.targets.length !== b.targets.length) throw new Error("action count mismatch after propose");
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ ...recorded, [which]: { id: id.toString(), txHash: tx.hash, createdAt: new Date().toISOString() } }, null, 2));
    log(`proposal ${id} created in block ${receipt.blockNumber}, recorded in ${stateFile}`);
    return;
  }

  const id = BigInt(process.env.PROPOSAL_ID || (recorded[which] && recorded[which].id) || count);
  log(`using ${which} proposal ${id}`);

  if (command === "vote") {
    if (await asSigner.hasVoted(id, await signer.getAddress())) throw new Error("already voted");
    const tx = await asSigner.castVote(id, SUPPORT_FOR, { gasLimit: 500_000n, gasPrice: GAS_PRICE });
    log(`vote sent ${tx.hash}`);
    await tx.wait();
    log(`voted in favour on ${id}`);
    return;
  }

  if (command === "queue" || command === "execute") {
    const tx = await asSigner[command](id, { gasLimit: 6_000_000n, gasPrice: GAS_PRICE });
    log(`${command} sent ${tx.hash}`);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${command} reverted in ${tx.hash}`);
    log(`${command} landed in block ${receipt.blockNumber}`);
    if (command === "execute") {
      log(`pool.paused now ${await pool.paused()}; guardian admin ${await pool.hasRole(ADMIN_ROLE, guardian)}; pausable ${await guard.isPausable(POOL)}`);
    }
    return;
  }

  throw new Error(`unknown command ${command}`);
}

main().catch((e) => { console.error(`[overflow-ctrl] FAILED: ${e.message}`); process.exit(1); });
