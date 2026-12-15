#!/usr/bin/env node
/**
 * Advance one OmniGovernance proposal: read state, vote FOR, queue, or execute.
 *
 * Voting needs the treasury's voting weight, so ALL three signing steps use the
 * treasury key (`0x5169ce02…`) selected BY DERIVED ADDRESS from the key folder.
 * queue() and execute() are permissionless on chain; signing them with the
 * treasury key is purely for convenience on the founder's signing laptop.
 *
 * USAGE (PowerShell from C:\Users\rickc\ob-keys):
 *   node step-proposal.mjs --id 29 --step status
 *   node step-proposal.mjs --id 29 --step vote --execute
 *   node step-proposal.mjs --id 29 --step queue --execute
 *   node step-proposal.mjs --id 29 --step execute --execute
 *
 * Without --execute nothing is sent. The key is never printed.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL ?? "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const PROPOSAL_SENDER = "0x5169ce023c76f516710395BDad053d935C054aa2";
const SUPPORT_FOR = 1;
const STATES = ["Pending", "Active", "Defeated", "Succeeded", "Queued", "Executed", "Cancelled", "Expired"];

const GOVERNOR_ABI = [
  "function state(uint256 proposalId) view returns (uint8)",
  "function proposals(uint256 proposalId) view returns (address proposer, uint8 proposalType, bool executed, bool cancelled, bool queued, bytes32 descriptionHash, uint256 snapshotBlock, uint256 snapshotTotalSupply, uint256 voteStart, uint256 voteEnd, uint256 forVotes, uint256 againstVotes, uint256 abstainVotes)",
  "function getActions(uint256 proposalId) view returns (address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function hasVoted(uint256 proposalId, address account) view returns (bool)",
  "function castVote(uint256 proposalId, uint8 support)",
  "function queue(uint256 proposalId)",
  "function execute(uint256 proposalId)",
];
const TIMELOCK_ABI = ["function getTimestamp(bytes32 id) view returns (uint256)"];

function fail(msg) {
  console.error("\n🛑 STOP: " + msg);
  process.exit(1);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

function parseArgs() {
  const argv = process.argv.slice(2);
  const out = {
    id: null,
    step: null,
    keyDir: "C:\\Users\\rickc\\ob-keys",
    execute: argv.includes("--execute"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--execute") continue;
    if (a === "--id") out.id = Number(argv[++i]);
    else if (a.startsWith("--id=")) out.id = Number(a.slice("--id=".length));
    else if (a === "--step") out.step = String(argv[++i] ?? "").toLowerCase();
    else if (a.startsWith("--step=")) out.step = a.slice("--step=".length).toLowerCase();
    else if (a === "--key-dir") out.keyDir = argv[++i] ?? out.keyDir;
    else if (a.startsWith("--key-dir=")) out.keyDir = a.slice("--key-dir=".length);
    else fail(`unknown argument: ${a} (use --id <n> --step status|vote|queue|execute [--key-dir <path>] [--execute])`);
  }
  if (!Number.isInteger(out.id) || out.id <= 0) fail("pass --id <proposalId>");
  if (!["status", "vote", "queue", "execute"].includes(out.step)) {
    fail("pass --step status|vote|queue|execute");
  }
  return out;
}

function resolveKeyByAddress(keyDir, wanted) {
  let names;
  try {
    names = fs.readdirSync(keyDir);
  } catch (e) {
    fail(`cannot read key directory ${keyDir}: ${e.message}`);
  }
  const seen = [];
  for (const name of names) {
    const full = path.join(keyDir, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 65536) continue;
    let text;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const m = text.match(/(?:0x)?[0-9a-fA-F]{64}/);
    if (!m) continue;
    const hex = m[0].startsWith("0x") ? m[0] : "0x" + m[0];
    let wallet;
    try {
      wallet = new ethers.Wallet(hex);
    } catch {
      continue;
    }
    seen.push(wallet.address);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  fail(
    `no key in ${keyDir} derives to ${wanted}. Addresses present: ${seen.join(", ") || "(none)"} — ` +
      "send this list back rather than renaming anything.",
  );
}

async function timelockIdFor(governor, id) {
  const [targets, values, calldatas] = await governor.getActions(id);
  const salt = ethers.keccak256(ethers.solidityPacked(["string", "uint256"], ["OmniGov", id]));
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["address[]", "uint256[]", "bytes[]", "bytes32", "bytes32"],
      [targets, values, calldatas, ethers.ZeroHash, salt],
    ),
  );
}

async function main() {
  const { id, step, keyDir, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  assert(net.chainId === BigInt(CHAIN_ID), `RPC is chain ${net.chainId}, expected ${CHAIN_ID}`);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);

  const stateCode = Number(await governor.state(id));
  const stateName = STATES[stateCode] ?? `unknown(${stateCode})`;
  const [p, voted, block] = await Promise.all([
    governor.proposals(id),
    governor.hasVoted(id, PROPOSAL_SENDER),
    provider.getBlock("latest"),
  ]);
  const now = BigInt(block.timestamp);
  console.log(`proposal ${id}: state=${stateName} proposer=${p.proposer} type=${p.proposalType}`);
  console.log(`votes: for=${p.forVotes} against=${p.againstVotes} abstain=${p.abstainVotes}; treasury voted=${voted}`);
  console.log(`voting: ${new Date(Number(p.voteStart) * 1000).toISOString()} -> ${new Date(Number(p.voteEnd) * 1000).toISOString()}`);

  let eta = null;
  if (stateName === "Queued" || stateName === "Executed") {
    const tid = await timelockIdFor(governor, id);
    eta = await timelock.getTimestamp(tid);
    console.log(`timelock id=${tid} readyAt=${Number(eta) ? new Date(Number(eta) * 1000).toISOString() : "unset"} (${eta.toString()})`);
  }

  if (step === "status") return;

  if (step === "vote") {
    assert(stateName === "Active", `cannot vote: state is ${stateName}, expected Active`);
    assert(!voted, "treasury has already voted on this proposal");
    const power = await governor.getVotingPowerAt(PROPOSAL_SENDER, p.snapshotBlock);
    console.log(`treasury voting power at snapshot block ${p.snapshotBlock}: ${power.toString()}`);
    if (!execute) {
      console.log("\nDRY RUN — vote FOR would be accepted. Re-run with --execute.");
      return;
    }
    const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
    const tx = await governor.connect(wallet.connect(provider)).castVote(id, SUPPORT_FOR, {
      maxFeePerGas: 100n,
      maxPriorityFeePerGas: 1n,
      gasLimit: 500_000n,
    });
    console.log(`sent vote ${tx.hash} (key file: ${file}) — waiting…`);
    const receipt = await tx.wait();
    assert(receipt.status === 1, `vote tx failed (status ${receipt.status})`);
    console.log(`status ${receipt.status} block ${receipt.blockNumber}; state now ${STATES[Number(await governor.state(id))]}`);
    return;
  }

  if (step === "queue") {
    assert(stateName === "Succeeded", `cannot queue: state is ${stateName}, expected Succeeded`);
    if (!execute) {
      console.log("\nDRY RUN — proposal is Succeeded and can be queued. Re-run with --execute.");
      return;
    }
    const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
    const tx = await governor.connect(wallet.connect(provider)).queue(id, {
      maxFeePerGas: 100n,
      maxPriorityFeePerGas: 1n,
      gasLimit: 1_000_000n,
    });
    console.log(`sent queue ${tx.hash} (key file: ${file}) — waiting…`);
    const receipt = await tx.wait();
    assert(receipt.status === 1, `queue tx failed (status ${receipt.status})`);
    const tid = await timelockIdFor(governor, id);
    const readyAt = await timelock.getTimestamp(tid);
    console.log(`status ${receipt.status} block ${receipt.blockNumber}; state now ${STATES[Number(await governor.state(id))]}`);
    console.log(`timelock ready at ${new Date(Number(readyAt) * 1000).toISOString()} (${readyAt.toString()})`);
    return;
  }

  // step === "execute"
  assert(stateName === "Queued", `cannot execute: state is ${stateName}, expected Queued`);
  if (now < eta) {
    fail(`timelock not ready until ${new Date(Number(eta) * 1000).toISOString()} (${eta.toString()}); wait until then`);
  }
  if (!execute) {
    console.log("\nDRY RUN — timelock is ready and execute would be accepted. Re-run with --execute.");
    return;
  }
  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const tx = await governor.connect(wallet.connect(provider)).execute(id, {
    maxFeePerGas: 100n,
    maxPriorityFeePerGas: 1n,
    gasLimit: 3_000_000n,
  });
  console.log(`sent execute ${tx.hash} (key file: ${file}) — waiting…`);
  const receipt = await tx.wait();
  assert(receipt.status === 1, `execute tx failed (status ${receipt.status})`);
  console.log(`status ${receipt.status} block ${receipt.blockNumber}; state now ${STATES[Number(await governor.state(id))]}`);
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
