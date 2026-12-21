#!/usr/bin/env node
/**
 * Propose rotating LegacyBalanceClaim's authorized validator set.
 *
 * WHAT HAPPENED: LegacyBalanceClaim still authorizes the five gateway validator
 * staking keys that were copied on 2026-11-15 and retired. The gateway gas
 * wallets were rotated on 2026-12-18 (v1 0x32055Be4…, v2 0x35336F1a…,
 * v3 0x5967992e…, v4 0x62ef8087…, v5 0xEf718aE1…), and
 * LegacyMigrationService now signs claim proofs with
 * VALIDATOR_WALLET_PRIVATE_KEY. Every /api/v1/migration/claim-with-signature
 * call therefore reverts InvalidSigner(old-or-new?) — the contract reports the
 * first recovered signer, the new wallet 0x32055Be4…, as unauthorized.
 *
 * WHAT THIS DOES: submits ONE ROUTINE proposal (updateValidatorSet is not a
 * critical selector on the timelock) that calls:
 *
 *   LegacyBalanceClaim.updateValidatorSet(
 *     [current five gateway gas wallets],
 *     4
 *   )
 *
 * The contract owner is OmniTimelockController, so this cannot be sent by a
 * key directly. After the proposal passes, is queued and the 48-hour routine
 * timelock matures, execute it with step-proposal.mjs.
 *
 * RUN IT (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-legacy-claim-validators.mjs --key-dir C:\Users\rickc\ob-keys
 *       -> prints current/new validators, calldata, owner, criticality and
 *          simulates the call from the timelock; sends nothing
 *   node propose-legacy-claim-validators.mjs --key-dir C:\Users\rickc\ob-keys --execute
 *       -> submits the proposal and prints its id
 *
 * The treasury key is chosen BY DERIVED ADDRESS, never by file name.
 * READ-ONLY without --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const PROPOSAL_SENDER = "0x5169ce023c76f516710395BDad053d935C054aa2";
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const LEGACY_CLAIM = "0xa47dC07a3608646605DFAaC392eaE90bfc750a7B";
const PROPOSAL_TYPE_ROUTINE = 0;

/** The five current gateway gas wallets (VALIDATOR_WALLET_PRIVATE_KEY). */
const NEW_VALIDATORS = [
  "0x32055Be4f1df77E074CE85EEdd15C2ea11f6DfAD", // gateway 1
  "0x35336F1a7312594A8240361a18E380848c62027b", // gateway 2
  "0x5967992e59724797C716aA0e68eb22428b71C07e", // gateway 3
  "0x62ef808707741Ed893fb4FadB4c50eF2BB0fc570", // gateway 4
  "0xEf718aE12d8915A2c7d91782b16916c7b8b4a611", // gateway 5
];
const REQUIRED_SIGNATURES = 4;

const DESCRIPTION =
  "Rotate LegacyBalanceClaim validator set to the five current gateway validator wallets " +
  "(2026-12-18 rotation) and keep the 4-of-5 threshold. The contract still authorizes the " +
  "five old staking keys retired on 2026-11-15, so every legacy claim reverts InvalidSigner. " +
  "No balance, owner, pause state or other contract parameter changes.";

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
];
const TIMELOCK_ABI = ["function isCriticalSelector(bytes4 selector) view returns (bool)"];
const LEGACY_ABI = [
  "function owner() view returns (address)",
  "function validators(uint256) view returns (address)",
  "function requiredSignatures() view returns (uint256)",
  "function isValidator(address) view returns (bool)",
  "function updateValidatorSet(address[] calldata _validators, uint256 _requiredSigs)",
];

function parseArgs() {
  const argv = process.argv.slice(2);
  let keyDir = "C:\\Users\\rickc\\ob-keys";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") continue;
    if (arg === "--key-dir") {
      keyDir = argv[i + 1] ?? keyDir;
      i += 1;
    } else if (arg.startsWith("--key-dir=")) {
      keyDir = arg.slice("--key-dir=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { keyDir, execute: argv.includes("--execute") };
}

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
      return { wallet, file: name };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives to the treasury address ${wanted}. ` +
      `Addresses present: ${found.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

async function main() {
  const { keyDir, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) {
    throw new Error(`RPC is chain ${network.chainId}, expected ${CHAIN_ID}`);
  }
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);
  const timelock = new ethers.Contract(TIMELOCK, TIMELOCK_ABI, provider);
  const claim = new ethers.Contract(LEGACY_CLAIM, LEGACY_ABI, provider);

  const owner = ethers.getAddress(await claim.owner());
  if (owner.toLowerCase() !== TIMELOCK.toLowerCase()) {
    throw new Error(
      `LegacyBalanceClaim owner is ${owner}, not the timelock ${TIMELOCK}; do not continue.`,
    );
  }
  const required = Number(await claim.requiredSignatures());
  const current = [];
  for (let i = 0; ; i += 1) {
    try {
      current.push(ethers.getAddress(await claim.validators(i)));
    } catch {
      break;
    }
  }
  for (const target of NEW_VALIDATORS) {
    if (!ethers.isAddress(target)) throw new Error(`invalid new validator address: ${target}`);
  }
  if (new Set(NEW_VALIDATORS.map((a) => a.toLowerCase())).size !== NEW_VALIDATORS.length) {
    throw new Error("duplicate address in NEW_VALIDATORS");
  }

  const iface = new ethers.Interface(LEGACY_ABI);
  const selector = iface.getFunction("updateValidatorSet").selector;
  const calldata = iface.encodeFunctionData("updateValidatorSet", [
    NEW_VALIDATORS,
    REQUIRED_SIGNATURES,
  ]);
  const isCritical = await timelock.isCriticalSelector(selector);

  const block = await provider.getBlock("latest");
  const [threshold, power, proposalCount] = await Promise.all([
    governor.proposalThreshold(),
    governor.getVotingPowerAt(PROPOSAL_SENDER, block.number - 1),
    governor.proposalCount(),
  ]);

  console.log("chain                 :", `${CHAIN_ID} (OmniCoin L1)`);
  console.log("governor              :", GOVERNOR);
  console.log("timelock (owner)      :", TIMELOCK);
  console.log("legacy claim          :", LEGACY_CLAIM);
  console.log("proposal sender       :", PROPOSAL_SENDER);
  console.log("voting power          :", power.toString());
  console.log("threshold             :", threshold.toString());
  console.log("proposal count        :", proposalCount.toString());
  console.log("updateValidatorSet sel:", selector, "critical:", isCritical);
  console.log("current validators    :", current.length, current.join(", "));
  console.log("current requiredSigs  :", required);
  console.log("new validators        :", NEW_VALIDATORS.join(", "));
  console.log("new requiredSigs      :", REQUIRED_SIGNATURES);
  console.log("calldata              :", calldata);

  const already = NEW_VALIDATORS.every((a) => current.some((c) => c.toLowerCase() === a.toLowerCase()));
  if (already && required === REQUIRED_SIGNATURES) {
    console.log("\nAlready rotated — nothing to propose.");
    return;
  }
  if (isCritical) {
    throw new Error(
      `updateValidatorSet (${selector}) is a CRITICAL selector; this ROUTINE-only script must be re-planned.`,
    );
  }
  if (power < threshold) {
    throw new Error("proposal account is below proposalThreshold — do not execute.");
  }

  // Prove the call would succeed from the timelock before proposing it.
  await provider.call({ from: TIMELOCK, to: LEGACY_CLAIM, data: calldata });
  console.log("simulation from owner : OK");

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run with --execute to submit the ROUTINE proposal.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const connected = governor.connect(wallet.connect(provider));
  const before = await governor.proposalCount();
  const tx = await connected.propose(
    PROPOSAL_TYPE_ROUTINE,
    [LEGACY_CLAIM],
    [0n],
    [calldata],
    DESCRIPTION,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 1_500_000n },
  );
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for the receipt…`);
  const receipt = await tx.wait();
  const id = await governor.proposalCount();
  console.log(`status ${receipt.status} in block ${receipt.blockNumber}`);
  console.log(`proposal id: ${id.toString()} (was ${before.toString()})`);
  console.log(
    "Next on the signing laptop: vote after voting opens, then queue and execute with " +
      `node step-proposal.mjs --id ${id.toString()} --step vote|queue|execute --execute`,
  );
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
