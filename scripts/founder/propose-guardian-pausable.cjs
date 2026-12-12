#!/usr/bin/env node
/**
 * Propose, vote, queue and execute ONE routine governance action: register a
 * contract as a guardian-pausable target.
 *
 * WHY THIS EXISTS
 * `EmergencyGuardian.registerPausable` is `onlyTimelock`, so the perps v2 proxy
 * cannot be paused by the guardian until the timelock calls it. The repository
 * has a batch script for the treasury/POL/reward-manager targets, but nothing
 * for a single new target, and the selector is ROUTINE (not critical), so the
 * path is 48 h voting delay + 7 d vote + 48 h timelock.
 *
 * The proposal must be signed by the account that holds the voting power at the
 * prior block. On 2026-12-12 that is the recovery treasury alone (631.5M); the
 * president, the successor deployer and the Safe hold zero delegated power.
 *
 * COMMANDS
 *   status      read-only: guardian state, whether the target is already
 *               pausable, and whether an in-flight proposal already adds it
 *   drypropose  eth_call of propose() from the treasury; nothing sent, no key
 *   propose     send propose() (needs the treasury key in the key folder)
 *   vote        cast a for-vote on the recorded proposal
 *   queue       queue it in the timelock once voting has passed
 *   execute     execute it once the timelock delay has elapsed
 *
 * USAGE (PowerShell on the signing laptop)
 *   node propose-guardian-pausable.cjs status
 *   node propose-guardian-pausable.cjs drypropose --target 0xEE4Ad4c8…
 *   node propose-guardian-pausable.cjs propose    --target 0xEE4Ad4c8…
 *
 * @file propose-guardian-pausable.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const GUARDIAN = "0xe33c9718767fe77C610Ad4F7DA29dA58Ca0a85Ee";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const PERPS_V2 = "0xEE4Ad4c818c70F809Da8051E750335e599ACc355";
const GAS_PRICE = 100n;
const ROUTINE = 0;
const SUPPORT_FOR = 1;
const STATE_FILE = path.join(process.cwd(), "guardian-pausable-proposal.json");
const DEFAULT_KEY_FOLDER = process.env.OB_KEY_FOLDER
  || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");

const STATES = ["Pending", "Active", "Defeated", "Succeeded", "Queued", "Executed", "Cancelled", "Expired"];

const GOVERNOR_ABI = [
  "function proposalCount() view returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "function proposals(uint256) view returns (address proposer, uint8 proposalType, uint256 voteStart, uint256 voteEnd, uint256 forVotes, uint256 againstVotes, bool canceled, bool executed)",
  "function getActions(uint256) view returns (address[], uint256[], bytes[], bytes32)",
  "function proposalThreshold() view returns (uint256)",
  "function votingDelay() view returns (uint256)",
  "function votingPeriod() view returns (uint256)",
  "function propose(uint8,address[],uint256[],bytes[],string) returns (uint256)",
  "function castVote(uint256,uint8) returns (uint256)",
  "function queue(uint256)",
  "function execute(uint256)",
  "function hasVoted(uint256,address) view returns (bool)",
  "function getVotingPowerAt(address,uint256) view returns (uint256)",
];
const GUARDIAN_ABI = [
  "function pausableCount() view returns (uint256)",
  "function isPausable(address) view returns (bool)",
  "function TIMELOCK() view returns (address)",
  "function registerPausable(address)",
];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}
function fail(message) {
  throw new Error(message);
}

/**
 * Find the file whose key derives `expected`. Prints file names and derived
 * addresses only.
 * @param folder - Key directory.
 * @param expected - Required signer address.
 * @returns The 64-hex key without 0x.
 */
function discoverKey(folder, expected) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    let stat;
    try {
      stat = fs.statSync(path.join(folder, name));
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 4096) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext !== ".pk" && ext !== ".key" && ext !== ".txt" && ext !== "") continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(folder, name), "utf8").trim();
    } catch {
      continue;
    }
    const hex = raw.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) continue;
    try {
      found.push({ file: name, address: ethers.computeAddress(`0x${hex}`), hex });
    } catch {
      /* not a key */
    }
  }
  const match = found.find((c) => c.address.toLowerCase() === expected.toLowerCase());
  if (match === undefined) {
    console.log(`No file in ${folder} derives ${expected}.`);
    for (const c of found) console.log(`  ${c.file}  ->  ${c.address}`);
    fail("refusing to sign; nothing was sent");
  }
  console.log(`key file          ${match.file} (derives the treasury)`);
  return match.hex;
}

/**
 * Build the single-action proposal payload.
 * @param target - Contract to register as pausable.
 * @param description - Proposal description (hashed on chain).
 * @returns `{ targets, values, calldatas, description }`.
 */
function build(target, description) {
  const iface = new ethers.Interface(GUARDIAN_ABI);
  return {
    targets: [GUARDIAN],
    values: [0n],
    calldatas: [iface.encodeFunctionData("registerPausable", [target])],
    description,
  };
}

/**
 * Scan the last `depth` proposals for one that already calls
 * registerPausable(target), so a second proposal is not created.
 * @param governor - Governor contract.
 * @param target - The target address.
 * @param depth - How many proposals back to look.
 * @returns The matching proposal id, or null.
 */
async function findExisting(governor, target, depth) {
  const iface = new ethers.Interface(GUARDIAN_ABI);
  const count = Number(await governor.proposalCount());
  for (let id = count; id > Math.max(0, count - depth); id--) {
    let actions;
    try {
      actions = await governor.getActions(id);
    } catch {
      continue;
    }
    for (let i = 0; i < actions[0].length; i++) {
      if (actions[0][i].toLowerCase() !== GUARDIAN.toLowerCase()) continue;
      const data = actions[2][i];
      if (!data.toLowerCase().startsWith("0x3d503caf")) continue;
      const parsed = iface.parseTransaction({ data });
      if (parsed !== null && String(parsed.args[0]).toLowerCase() === target.toLowerCase()) return id;
    }
  }
  return null;
}

async function main() {
  const command = process.argv[2] || "status";
  const target = ethers.getAddress(arg("--target") || PERPS_V2);
  const description = arg("--description")
    || `Register the Perps v2 settlement proxy ${target} as a guardian-pausable target`;
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) fail(`wrong chain, expected ${CHAIN_ID}`);

  const guardian = new ethers.Contract(GUARDIAN, GUARDIAN_ABI, provider);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);

  const guardianTimelock = await guardian.TIMELOCK();
  if (guardianTimelock.toLowerCase() !== TIMELOCK.toLowerCase()) {
    fail(`the guardian's timelock is ${guardianTimelock}, not ${TIMELOCK}; the proposal would not be executable`);
  }

  const already = await guardian.isPausable(target);
  const existing = await findExisting(governor, target, 30);

  console.log("=== guardian-pausable proposal ===");
  console.log(`chain        : ${CHAIN_ID}, block ${await provider.getBlockNumber()}`);
  console.log(`guardian     : ${GUARDIAN} (timelock ${guardianTimelock})`);
  console.log(`target       : ${target}`);
  console.log(`already pausable: ${already}`);
  console.log(`in-flight proposal: ${existing === null ? "none" : `#${existing} (${STATES[Number(await governor.state(existing))]})`}`);
  console.log(`proposal type: ROUTINE (registerPausable is not a critical selector)`);

  if (already) {
    console.log("\nnothing to do: the guardian can already pause this target");
    return;
  }

  if (command === "status") {
    const power = await governor.getVotingPowerAt(TREASURY, (await provider.getBlockNumber()) - 1);
    const threshold = await governor.proposalThreshold();
    console.log(`proposer     : ${TREASURY}`);
    console.log(`voting power : ${ethers.formatUnits(power, 18)} (threshold ${ethers.formatUnits(threshold, 18)})`);
    console.log(`timeline     : ${Number(await governor.votingDelay()) / 86400} d delay + ${Number(await governor.votingPeriod()) / 86400} d vote + 2 d timelock`);
    if (existing !== null) {
      const p = await governor.proposals(existing);
      console.log(`votes        : ${new Date(Number(p.voteStart) * 1000).toISOString()} -> ${new Date(Number(p.voteEnd) * 1000).toISOString()}`);
    }
    return;
  }

  const payload = build(target, description);

  if (command === "drypropose") {
    const iface = new ethers.Interface(GOVERNOR_ABI);
    const data = iface.encodeFunctionData("propose", [
      ROUTINE, payload.targets, payload.values, payload.calldatas, payload.description,
    ]);
    await provider.call({ from: TREASURY, to: GOVERNOR, data });
    console.log("\ndrypropose passed: the governor accepts this action from the treasury");
    return;
  }

  const hex = discoverKey(keyFolder, TREASURY);
  const signer = new ethers.Wallet(`0x${hex}`, provider);
  if (signer.address.toLowerCase() !== TREASURY.toLowerCase()) {
    fail("discovered key does not derive the treasury; refusing to sign");
  }
  const asSigner = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, signer);
  const recorded = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {};
  const id = BigInt(arg("--id") || recorded.id || 0);

  if (command === "propose") {
    if (existing !== null) {
      fail(
        `proposal #${existing} (${STATES[Number(await governor.state(existing))]}) already registers ` +
          `${target}; use --id ${existing} with vote/queue/execute instead of creating a duplicate`,
      );
    }
    const tx = await asSigner.propose(
      ROUTINE, payload.targets, payload.values, payload.calldatas, payload.description,
      { gasLimit: 3_000_000n, maxFeePerGas: GAS_PRICE, maxPriorityFeePerGas: 1n },
    );
    const receipt = await tx.wait(1);
    if (receipt.status !== 1) fail(`propose reverted in ${receipt.hash}`);
    const newId = Number(await governor.proposalCount());
    const p = await governor.proposals(newId);
    fs.writeFileSync(STATE_FILE, `${JSON.stringify({
      id: newId, txHash: receipt.hash, target, description, createdAt: new Date().toISOString(),
    }, null, 2)}\n`);
    console.log(`\nproposal ${newId} created in block ${receipt.blockNumber}`);
    console.log(`tx           : ${receipt.hash}`);
    console.log(`voting opens : ${new Date(Number(p.voteStart) * 1000).toISOString()}`);
    console.log(`voting ends  : ${new Date(Number(p.voteEnd) * 1000).toISOString()}`);
    console.log(`recorded in  : ${STATE_FILE}`);
    return;
  }

  if (id === 0n) fail("no proposal id: pass --id or run `propose` first");
  console.log(`\nusing proposal ${id} (${STATES[Number(await governor.state(id))]})`);

  if (command === "vote") {
    if (await asSigner.hasVoted(id, TREASURY)) fail(`the treasury has already voted on ${id}`);
    const tx = await asSigner.castVote(id, SUPPORT_FOR, { gasLimit: 500_000n, maxFeePerGas: GAS_PRICE, maxPriorityFeePerGas: 1n });
    const receipt = await tx.wait(1);
    console.log(`vote tx      : ${receipt.hash}, status ${receipt.status}`);
    return;
  }

  if (command === "queue" || command === "execute") {
    const tx = await asSigner[command](id, { gasLimit: 6_000_000n, maxFeePerGas: GAS_PRICE, maxPriorityFeePerGas: 1n });
    const receipt = await tx.wait(1);
    if (receipt.status !== 1) fail(`${command} reverted in ${receipt.hash}`);
    console.log(`${command} tx   : ${receipt.hash}, block ${receipt.blockNumber}`);
    if (command === "execute") {
      console.log(`pausableCount: ${await guardian.pausableCount()}`);
      console.log(`isPausable   : ${await guardian.isPausable(target)}`);
    }
    return;
  }

  fail(`unknown command ${command}`);
}

main().catch((error) => {
  console.error(`[guardian-pausable] FAILED: ${error.message}`);
  process.exitCode = 1;
});
