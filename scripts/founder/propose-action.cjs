#!/usr/bin/env node
/**
 * Propose, vote, queue and execute ONE governance action, with the duplicate
 * check and the timeline printed before anything is sent.
 *
 * WHY THIS EXISTS
 * The perps replacement moved to a new proxy, and the OLD proxy still holds
 * 1,000,000.00225625 ERC-20 XOM in its insurance fund. Getting it out needs a
 * role grant on the old proxy, and the old proxy's DEFAULT_ADMIN_ROLE is the
 * timelock — so it is a governance action, not a key holder's action. The only
 * proposal script in the repository was written for one specific guardian call,
 * so this one reads the action from flags and covers the general case.
 *
 * The action type is DERIVED, never assumed: the script asks the timelock
 * whether the selector is critical (`isCriticalSelector`) and uses that answer
 * for both the proposal type and the delay it prints. `grantRole` is critical
 * (2 d voting delay + 7 d vote + 7 d timelock); `withdrawInsurance` is not.
 *
 * COMMANDS
 *   status      read-only: chain state, the built calldata, whether an
 *               identical proposal is already in flight, and the timeline
 *   drypropose  eth_call of propose() from the treasury; nothing sent
 *   propose     send propose() (needs the treasury key in the key folder)
 *   vote        cast a for-vote on the recorded proposal
 *   queue       queue it in the timelock once voting has passed
 *   execute     execute it once the timelock delay has elapsed
 *   withdraw    after execute, send withdrawInsurance(fund) from the treasury
 *               key (dry run unless --execute is also passed)
 *
 * NAMED ACTIONS
 *   --action recover-old-proxy-fund
 *       grantRole(INSURANCE_MANAGER_ROLE, treasury) on the old PerpetualSettlement
 *       proxy. After it executes, the treasury calls
 *       withdrawInsurance(1000000002256250000000000) and the funds land at the
 *       recorded insurance treasury (0x664B…9378), not at the caller.
 *       This script prints that follow-up command for you.
 *
 * GENERIC FORM
 *   --target 0x<contract> --calldata 0x<bytes> [--description "…"]
 *
 * USAGE (PowerShell on the signing laptop)
 *   node propose-action.cjs status     --action recover-old-proxy-fund
 *   node propose-action.cjs drypropose --action recover-old-proxy-fund
 *   node propose-action.cjs propose    --action recover-old-proxy-fund
 *
 * Read-only until `propose`. The key is found by DERIVED ADDRESS, never by file
 * name, and is never printed.
 *
 * @file propose-action.cjs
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
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const OLD_PROXY = "0x25d1DcA5909d8106cF54395763d3D221B52af5B5";
const GAS_PRICE = 100n;
const SUPPORT_FOR = 1;
const STATE_FILE = path.join(process.cwd(), "action-proposal.json");
const DEFAULT_KEY_FOLDER = process.env.OB_KEY_FOLDER
  || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");

/** keccak256("INSURANCE_MANAGER_ROLE") — verified against the deployment. */
const INSURANCE_MANAGER_ROLE = "0x7be0e75a9f2f90afd9b9925c2c033fce0293bcfda671291f4b09ee840ccf2bad";

/** The old proxy's fund, in 18-decimal base units. Read live and re-checked below. */
const OLD_FUND = 1000000002256250000000000n;

const STATES = ["Pending", "Active", "Defeated", "Succeeded", "Queued", "Executed", "Cancelled", "Expired"];

const GOVERNOR_ABI = [
  "function proposalCount() view returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "function proposals(uint256) view returns (address proposer, uint8 proposalType, bool executed, bool cancelled, bool queued, bytes32 descriptionHash, uint256 snapshotBlock, uint256 snapshotTotalSupply, uint256 voteStart, uint256 voteEnd, uint256 forVotes, uint256 againstVotes, uint256 abstainVotes, uint256 snapshotQuorumBps)",
  "function getActions(uint256) view returns (address[], uint256[], bytes[], bytes32)",
  "function proposalThreshold() view returns (uint256)",
  "function votingDelay() view returns (uint256)",
  "function votingPeriod() view returns (uint256)",
  "function quorumBps() view returns (uint256)",
  "function propose(uint8,address[],uint256[],bytes[],string) returns (uint256)",
  "function castVote(uint256,uint8) returns (uint256)",
  "function queue(uint256)",
  "function execute(uint256)",
  "function hasVoted(uint256,address) view returns (bool)",
  "function getVotingPowerAt(address,uint256) view returns (uint256)",
];
const TIMELOCK_ABI = [
  "function isCriticalSelector(bytes4) view returns (bool)",
  "function getMinDelay() view returns (uint256)",
  "function CRITICAL_DELAY() view returns (uint256)",
];
const ROLE_ABI = [
  "function grantRole(bytes32,address)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function insuranceFund() view returns (uint256)",
  "function insuranceTreasury() view returns (address)",
  "function withdrawInsurance(uint256)",
];

/**
 * Read `--flag value` from argv.
 * @param flag - Flag name including the dashes.
 * @returns The value, or null.
 */
function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}

/**
 * Find the key file whose address derives `expected`. Prints file names and
 * derived addresses only.
 * @param folder - The key directory.
 * @param expected - The required signer address.
 * @returns The 64-hex key without 0x.
 */
function discoverKey(folder, expected) {
  if (!fs.existsSync(folder)) throw new Error(`key folder does not exist: ${folder}`);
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
    throw new Error("refusing to sign; nothing was sent");
  }
  console.log(`key file     : ${match.file} (derives the treasury)`);
  return match.hex;
}

/**
 * Build the proposal payload from the named action or the generic flags.
 * @param provider - Ethers provider.
 * @param args - Parsed CLI values.
 * @returns `{ targets, values, calldatas, description, followUp }`.
 */
async function buildPayload(provider, args) {
  if (args.action === "recover-old-proxy-fund") {
    const old = new ethers.Contract(OLD_PROXY, ROLE_ABI, provider);
    const [fund, treasuryAddress] = await Promise.all([
      old.insuranceFund(),
      old.insuranceTreasury(),
    ]);
    if (fund === 0n) throw new Error("the old proxy's insurance fund is already zero; nothing to recover");
    const iface = new ethers.Interface(ROLE_ABI);
    return {
      targets: [OLD_PROXY],
      values: [0n],
      calldatas: [iface.encodeFunctionData("grantRole", [INSURANCE_MANAGER_ROLE, TREASURY])],
      description:
        "Recover the retired PerpetualSettlement proxy's insurance fund: grant "
        + "INSURANCE_MANAGER_ROLE to the recovery treasury so it can call "
        + "withdrawInsurance and return the stranded XOM to the protocol insurance treasury. "
        + "The role is granted on the retired proxy only; no live contract changes.",
      followUp: {
        fund,
        treasuryAddress,
        calldata: iface.encodeFunctionData("withdrawInsurance", [fund]),
      },
    };
  }

  const target = arg("--target");
  const calldata = arg("--calldata");
  if (target === null || calldata === null) {
    throw new Error(
      "pass --action recover-old-proxy-fund, or --target 0x… --calldata 0x…",
    );
  }
  if (!ethers.isAddress(target)) throw new Error(`not an address: ${target}`);
  if (!/^0x[0-9a-fA-F]{8,}$/.test(calldata)) throw new Error("calldata must be 0x + at least a selector");
  return {
    targets: [ethers.getAddress(target)],
    values: [0n],
    calldatas: [calldata],
    description: arg("--description") || `Governance action on ${target}: ${calldata.slice(0, 10)}`,
    followUp: null,
  };
}

/**
 * Scan every proposal for one that already calls this exact target+calldata.
 * @param governor - Governor contract.
 * @param payload - The built payload.
 * @returns The matching proposal id, or null.
 */
async function findExisting(governor, payload) {
  const count = Number(await governor.proposalCount());
  const wantedTarget = payload.targets[0].toLowerCase();
  const wantedData = payload.calldatas[0].toLowerCase();
  for (let id = count; id >= 1; id--) {
    let actions;
    try {
      actions = await governor.getActions(id);
    } catch {
      continue;
    }
    for (let i = 0; i < actions[0].length; i++) {
      if (actions[0][i].toLowerCase() !== wantedTarget) continue;
      if (actions[2][i].toLowerCase() !== wantedData) continue;
      const state = STATES[Number(await governor.state(id))];
      // A defeated/cancelled/expired proposal is not "in flight" — a new one is
      // legitimate. Everything else means: do not create a duplicate.
      if (state === "Defeated" || state === "Cancelled" || state === "Expired") continue;
      return { id, state };
    }
  }
  return null;
}

async function main() {
  const command = process.argv[2] || "status";
  const action = arg("--action");
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) {
    throw new Error(`wrong chain, expected ${CHAIN_ID}`);
  }
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);

  const payload = await buildPayload(provider, { action });
  const selector = payload.calldatas[0].slice(0, 10);
  const critical = await timelock.isCriticalSelector(selector);
  const proposalType = critical ? 1 : 0;

  const [existing, votingDelay, votingPeriod, threshold, quorumBps, blockNumber] = await Promise.all([
    findExisting(governor, payload),
    governor.votingDelay(),
    governor.votingPeriod(),
    governor.proposalThreshold(),
    governor.quorumBps(),
    provider.getBlockNumber(),
  ]);
  const power = await governor.getVotingPowerAt(TREASURY, blockNumber - 1);
  const criticalDelay = await timelock.CRITICAL_DELAY().catch(() => 0n);
  const minDelay = await timelock.getMinDelay();
  const timelockDelay = critical ? criticalDelay : minDelay;

  const days = (s) => `${Number(s) / 86400} d`;
  const totalDays = Number(votingDelay + votingPeriod + timelockDelay) / 86400;

  console.log("=== governance action ===");
  console.log(`chain        : ${CHAIN_ID}, block ${blockNumber}`);
  console.log(`governor     : ${GOVERNOR}`);
  console.log(`timelock     : ${TIMELOCK}`);
  console.log(`proposer     : ${TREASURY} (voting power ${ethers.formatUnits(power, 18)}, threshold ${ethers.formatUnits(threshold, 18)})`);
  console.log(`quorum       : ${quorumBps} bps`);
  console.log("");
  console.log(`target       : ${payload.targets[0]}`);
  console.log(`selector     : ${selector} (${critical ? "CRITICAL" : "routine"})`);
  console.log(`calldata     : ${payload.calldatas[0]}`);
  console.log(`type         : ${critical ? "CRITICAL (1)" : "ROUTINE (0)"}`);
  console.log(`timeline     : ${days(votingDelay)} delay + ${days(votingPeriod)} vote + ${days(timelockDelay)} timelock = about ${totalDays} d`);
  console.log(`in flight    : ${existing === null ? "none — no other proposal carries this action" : `#${existing.id} (${existing.state})`}`);

  if (payload.followUp !== null) {
    console.log("");
    console.log("after that proposal executes, the treasury sends this second transaction:");
    console.log(`  to   : ${OLD_PROXY}`);
    console.log(`  data : ${payload.followUp.calldata}`);
    console.log(`  fund : ${ethers.formatUnits(payload.followUp.fund, 18)} XOM lands at ${payload.followUp.treasuryAddress}`);
    if (payload.followUp.fund !== OLD_FUND) {
      console.log(`  note : the fund read differs from the documented 1,000,000.00225625; the script uses the live number.`);
    }
  }

  if (power < threshold) {
    throw new Error(`${TREASURY} is below proposalThreshold; it cannot propose right now`);
  }

  if (command === "status") return;

  if (command === "withdraw") {
    if (action !== "recover-old-proxy-fund") {
      throw new Error("withdraw is only implemented for --action recover-old-proxy-fund");
    }
    const old = new ethers.Contract(OLD_PROXY, ROLE_ABI, provider);
    const fund = await old.insuranceFund();
    const held = await old.hasRole(INSURANCE_MANAGER_ROLE, TREASURY);
    console.log(`\ntreasury holds INSURANCE_MANAGER_ROLE: ${held}`);
    console.log(`old insurance fund: ${ethers.formatUnits(fund, 18)} XOM`);
    if (!held) {
      throw new Error("treasury does not hold INSURANCE_MANAGER_ROLE on the old proxy yet; execute proposal 28 first");
    }
    if (fund === 0n) throw new Error("the old proxy's insurance fund is already zero; nothing to withdraw");
    if (!process.argv.includes("--execute")) {
      console.log("dry run — pass --execute to send withdrawInsurance(fund) from the treasury");
      return;
    }
    const hex = discoverKey(keyFolder, TREASURY);
    const signer = new ethers.Wallet(`0x${hex}`, provider);
    if (signer.address.toLowerCase() !== TREASURY.toLowerCase()) {
      throw new Error("discovered key does not derive the treasury; refusing to sign");
    }
    const oldWithSigner = new ethers.Contract(OLD_PROXY, ROLE_ABI, signer);
    const tx = await oldWithSigner.withdrawInsurance(fund, {
      gasLimit: 300_000n,
      maxFeePerGas: GAS_PRICE,
      maxPriorityFeePerGas: 1n,
    });
    const receipt = await tx.wait(1);
    if (receipt.status !== 1) throw new Error(`withdrawInsurance reverted in ${receipt.hash}`);
    const after = await old.insuranceFund();
    console.log(`withdraw tx   : ${receipt.hash}, block ${receipt.blockNumber}`);
    console.log(`old fund after: ${ethers.formatUnits(after, 18)} XOM (was ${ethers.formatUnits(fund, 18)})`);
    if (after !== 0n) throw new Error(`old insurance fund is still ${ethers.formatUnits(after, 18)} XOM after withdraw`);
    return;
  }

  if (command === "drypropose") {
    if (existing !== null) {
      throw new Error(`#${existing.id} (${existing.state}) already carries this exact action; do not duplicate`);
    }
    const iface = new ethers.Interface(GOVERNOR_ABI);
    const data = iface.encodeFunctionData("propose", [
      proposalType, payload.targets, payload.values, payload.calldatas, payload.description,
    ]);
    await provider.call({ from: TREASURY, to: GOVERNOR, data });
    console.log("\ndrypropose passed: the governor accepts this action from the treasury");
    return;
  }

  const hex = discoverKey(keyFolder, TREASURY);
  const signer = new ethers.Wallet(`0x${hex}`, provider);
  if (signer.address.toLowerCase() !== TREASURY.toLowerCase()) {
    throw new Error("discovered key does not derive the treasury; refusing to sign");
  }
  const asSigner = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, signer);
  const recorded = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {};
  const id = BigInt(arg("--id") || recorded.id || 0);

  if (command === "propose") {
    if (existing !== null) {
      throw new Error(`#${existing.id} (${existing.state}) already carries this exact action; use --id ${existing.id} with vote/queue/execute`);
    }
    const tx = await asSigner.propose(
      proposalType, payload.targets, payload.values, payload.calldatas, payload.description,
      { gasLimit: 3_000_000n, maxFeePerGas: GAS_PRICE, maxPriorityFeePerGas: 1n },
    );
    const receipt = await tx.wait(1);
    if (receipt.status !== 1) throw new Error(`propose reverted in ${receipt.hash}`);
    const newId = Number(await governor.proposalCount());
    const p = await governor.proposals(newId);
    fs.writeFileSync(STATE_FILE, `${JSON.stringify({
      id: newId, txHash: receipt.hash, action: action || "generic",
      target: payload.targets[0], selector, critical, createdAt: new Date().toISOString(),
    }, null, 2)}\n`);
    console.log(`\nproposal ${newId} created in block ${receipt.blockNumber}`);
    console.log(`tx           : ${receipt.hash}`);
    console.log(`voting opens : ${new Date(Number(p.voteStart) * 1000).toISOString()}`);
    console.log(`voting ends  : ${new Date(Number(p.voteEnd) * 1000).toISOString()}`);
    console.log(`recorded in  : ${STATE_FILE}`);
    return;
  }

  if (id === 0n) throw new Error("no proposal id: pass --id or run `propose` first");
  console.log(`\nusing proposal ${id} (${STATES[Number(await governor.state(id))]})`);

  if (command === "vote") {
    if (await asSigner.hasVoted(id, TREASURY)) throw new Error(`the treasury has already voted on ${id}`);
    const tx = await asSigner.castVote(id, SUPPORT_FOR, { gasLimit: 500_000n, maxFeePerGas: GAS_PRICE, maxPriorityFeePerGas: 1n });
    const receipt = await tx.wait(1);
    console.log(`vote tx      : ${receipt.hash}, status ${receipt.status}`);
    return;
  }

  if (command === "queue" || command === "execute") {
    const tx = await asSigner[command](id, { gasLimit: 6_000_000n, maxFeePerGas: GAS_PRICE, maxPriorityFeePerGas: 1n });
    const receipt = await tx.wait(1);
    if (receipt.status !== 1) throw new Error(`${command} reverted in ${receipt.hash}`);
    console.log(`${command} tx   : ${receipt.hash}, block ${receipt.blockNumber}`);
    if (command === "execute" && action === "recover-old-proxy-fund") {
      const iface = new ethers.Interface(ROLE_ABI);
      console.log(`role held now: ${await new ethers.Contract(OLD_PROXY, ROLE_ABI, provider).hasRole(INSURANCE_MANAGER_ROLE, TREASURY)}`);
      console.log(`next         : send the withdrawInsurance call printed above from the treasury`);
      console.log(`               data ${iface.encodeFunctionData("withdrawInsurance", [payload.followUp.fund])}`);
    }
    return;
  }

  throw new Error(`unknown command ${command}`);
}

main().catch((error) => {
  console.error(`[propose-action] FAILED: ${error.message}`);
  process.exitCode = 1;
});
