#!/usr/bin/env node
/**
 * Vote on an OmniGovernance proposal from the treasury account.
 *
 * Written for proposal 21 (perps keeper role grants) but generic: pass any id.
 * It refuses to send when the proposal is not `Active`, so a run before voting
 * opens cannot waste a transaction or produce a confusing revert.
 *
 * RUN IT (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node vote-proposal.mjs --id 21                     → prints state + power, sends nothing
 *   node vote-proposal.mjs --id 21 --execute           → votes FOR
 *   node vote-proposal.mjs --id 21 --support against --execute
 *
 * The treasury key is chosen BY DERIVED ADDRESS across every `.pk` in the folder,
 * never by file name (this folder's names are inverted relative to the ledger).
 * READ-ONLY without --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = "https://rpc.omnicoin.net";
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const PROPOSAL_SENDER = "0x5169ce023c76f516710395BDad053d935C054aa2";

/** ProposalState enum order, as the contract declares it. */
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

/** VoteType: Against=0, For=1, Abstain=2. */
const SUPPORT = { against: 0, for: 1, abstain: 2 };

const ABI = [
  "function state(uint256 proposalId) view returns (uint8)",
  "function castVote(uint256 proposalId, uint8 support)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  // Field order copied from the deployed contract's own artifact. The earlier
  // form put voteStart right after `executed`, which is where `cancelled` sits,
  // so any read of this tuple would have reported the wrong numbers while still
  // decoding without error.
  "function proposals(uint256 proposalId) view returns (address proposer, uint8 proposalType, bool executed, bool cancelled, bool queued, bytes32 descriptionHash, uint256 snapshotBlock, uint256 snapshotTotalSupply, uint256 voteStart, uint256 voteEnd, uint256 forVotes, uint256 againstVotes, uint256 abstainVotes)",
];

/** Parse the flags this script accepts. */
function parseArgs() {
  const argv = process.argv.slice(2);
  const out = {
    keyDir: "C:\\Users\\rickc\\ob-keys",
    id: undefined,
    support: SUPPORT.for,
    execute: argv.includes("--execute"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") continue;
    if (arg === "--key-dir") {
      out.keyDir = argv[i + 1] ?? out.keyDir;
      i += 1;
    } else if (arg.startsWith("--key-dir=")) {
      out.keyDir = arg.slice("--key-dir=".length);
    } else if (arg === "--id") {
      out.id = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--id=")) {
      out.id = Number(arg.slice("--id=".length));
    } else if (arg === "--support") {
      out.support = SUPPORT[String(argv[i + 1]).toLowerCase()];
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(out.id) || out.id <= 0) {
    throw new Error("pass the proposal id, e.g. --id 21");
  }
  if (out.support === undefined) {
    throw new Error("--support must be for, against or abstain");
  }
  return out;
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
  const seen = [];
  for (const name of entries) {
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim();
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    seen.push(wallet.address.toLowerCase());
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives to the treasury address ${wanted}. Addresses present: ` +
      `${seen.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

async function main() {
  const { keyDir, id, support, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008, {
    staticNetwork: true,
  });
  const governor = new ethers.Contract(GOVERNOR, ABI, provider);

  const stateCode = Number(await governor.state(id));
  const stateName = STATE[stateCode] ?? `unknown(${stateCode})`;
  const blockNumber = await provider.getBlockNumber();
  const power = await governor.getVotingPowerAt(
    PROPOSAL_SENDER,
    blockNumber - 1,
  );

  console.log("proposal     :", id);
  console.log("state        :", stateName);
  console.log("voting power :", power.toString());
  console.log(
    "support      :",
    Object.keys(SUPPORT).find((k) => SUPPORT[k] === support),
  );

  if (stateName !== "Active") {
    console.log(
      `\nNothing sent: a vote only counts while the proposal is Active (it is ${stateName}).`,
    );
    if (stateName === "Pending") {
      console.log(
        "Voting opens after the 2-day voting delay; re-run this command then.",
      );
    }
    return;
  }
  if (!execute) {
    console.log(
      "\nDRY RUN — the proposal is Active and a vote would be accepted. Re-run with --execute.",
    );
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const tx = await governor
    .connect(wallet.connect(provider))
    .castVote(id, support, {
      maxFeePerGas: 100n,
      maxPriorityFeePerGas: 1n,
      gasLimit: 500_000n,
    });
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for the receipt…`);
  const receipt = await tx.wait();
  console.log(`status ${receipt.status} in block ${receipt.blockNumber}`);
  console.log(`state now: ${STATE[Number(await governor.state(id))] ?? "?"}`);
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
