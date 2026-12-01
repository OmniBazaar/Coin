#!/usr/bin/env node
/**
 * Propose restoring the perps keeper roles to replacement keys.
 *
 * WHAT HAPPENED: both perps keeper keys were in the intruder's environment dump
 * and are now worthless — they renounced their own roles on chain 88008 on
 * 2026-12-01 (tx 0x53b1e9b7… for ORACLE_ROLE, 0x7087fe04… for LIQUIDATOR_ROLE).
 * The replacements cannot be granted by a key: DEFAULT_ADMIN_ROLE on
 * PerpetualSettlement is held by OmniTimelockController, so it takes a
 * governance proposal. `grantRole` is also a CRITICAL selector, which means a
 * 7-day timelock on top of the 2-day delay and 7-day vote (~16 days end to end).
 *
 * WHAT THIS DOES: submits ONE proposal with two calls —
 *   PerpetualSettlement.grantRole(ORACLE_ROLE,     0x3c45d7ad…73b4)
 *   PerpetualSettlement.grantRole(LIQUIDATOR_ROLE, 0xa5d56937…7f06)
 * Nothing else changes. The keepers are already running these new keys and will
 * resume by themselves within an hour of the proposal executing.
 *
 * RUN IT (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-perps-roles.mjs --key-dir C:\Users\rickc\ob-keys
 *       → prints the calldata, the threshold check and the sender; sends nothing
 *   node propose-perps-roles.mjs --key-dir C:\Users\rickc\ob-keys --execute
 *       → submits the proposal and prints its id
 *
 * The treasury key is chosen BY DERIVED ADDRESS, never by file name: this folder's
 * `.pk` file names are inverted relative to the ledger, so a name proves nothing.
 * READ-ONLY without --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

/** Chain 88008 public RPC. */
const RPC_URL = "https://rpc.omnicoin.net";

/** The only account that clears proposalThreshold (628,845,037 XOM measured 2026-12-01). */
const PROPOSAL_SENDER = "0x5169ce023c76f516710395BDad053d935C054aa2";

/** Governance + settlement, from Coin/deployments/mainnet.json. */
const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const SETTLEMENT = "0x25d1DcA5909d8106cF54395763d3D221B52af5B5";

/** ProposalType.CRITICAL — grantRole is a critical selector (verified on chain). */
const PROPOSAL_TYPE_CRITICAL = 1;

/** Replacement keeper addresses (private keys already in the server's sealed store). */
const NEW_ORACLE = "0x3c45d7ad4f98db49806f662f5a2623ad631373b4";
const NEW_LIQUIDATOR = "0xa5d5693760e927dff60ef1340a2d4c4d4b8b7f06";

/** Retired addresses — refused if they ever appear as the grant target. */
const RETIRED = new Set([
  "0x982557fcd9fbc8bc239c940380c478f584ab0d48",
  "0x44146796ab8a8c796e2a970b61797ac0b1fa72c4",
]);

const DESCRIPTION =
  "Restore perps keeper roles to replacement keys (2026-12-01 credential rotation): " +
  "grant ORACLE_ROLE to 0x3c45d7ad…73b4 and LIQUIDATOR_ROLE to 0xa5d56937…7f06. " +
  "The keys that previously held these roles renounced them on 2026-12-01 after being " +
  "confirmed in the intruder's environment dump; this proposal grants the replacements. " +
  "No other authority changes.";

/** Minimal ABIs — only what this script calls. */
const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalThreshold() view returns (uint256)",
  "function getVotingPowerAt(address account, uint256 blockNumber) view returns (uint256)",
  "function proposalCount() view returns (uint256)",
];

const SETTLEMENT_ABI = [
  "function grantRole(bytes32 role, address account)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function ORACLE_ROLE() view returns (bytes32)",
  "function LIQUIDATOR_ROLE() view returns (bytes32)",
];

/**
 * Parse `--flag value`, `--flag=value` and boolean flags.
 * @returns {{ keyDir: string, execute: boolean }}
 */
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
  const { keyDir, execute } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008, {
    staticNetwork: true,
  });
  const settlement = new ethers.Contract(SETTLEMENT, SETTLEMENT_ABI, provider);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, provider);

  const [oracleRole, liquidatorRole] = await Promise.all([
    settlement.ORACLE_ROLE(),
    settlement.LIQUIDATOR_ROLE(),
  ]);
  for (const target of [NEW_ORACLE, NEW_LIQUIDATOR]) {
    if (RETIRED.has(target.toLowerCase())) {
      throw new Error(`refusing to grant a role to a retired key: ${target}`);
    }
  }

  const iface = new ethers.Interface(SETTLEMENT_ABI);
  const targets = [SETTLEMENT, SETTLEMENT];
  const values = [0n, 0n];
  const calldatas = [
    iface.encodeFunctionData("grantRole", [oracleRole, NEW_ORACLE]),
    iface.encodeFunctionData("grantRole", [liquidatorRole, NEW_LIQUIDATOR]),
  ];

  const [oracleHeld, liquidatorHeld, threshold, blockNumber] =
    await Promise.all([
      settlement.hasRole(oracleRole, NEW_ORACLE),
      settlement.hasRole(liquidatorRole, NEW_LIQUIDATOR),
      governor.proposalThreshold(),
      provider.getBlockNumber(),
    ]);
  const power = await governor.getVotingPowerAt(
    PROPOSAL_SENDER,
    blockNumber - 1,
  );

  console.log("chain            :", "88008 (OmniCoin L1)");
  console.log("governor         :", GOVERNOR);
  console.log("settlement       :", SETTLEMENT);
  console.log("proposal sender  :", PROPOSAL_SENDER);
  console.log("voting power     :", power.toString());
  console.log("threshold        :", threshold.toString());
  console.log("roles already set:", {
    oracle: oracleHeld,
    liquidator: liquidatorHeld,
  });
  console.log("\ncall 1:", "grantRole(ORACLE_ROLE, " + NEW_ORACLE + ")");
  console.log("  to      :", targets[0]);
  console.log("  calldata:", calldatas[0]);
  console.log("\ncall 2:", "grantRole(LIQUIDATOR_ROLE, " + NEW_LIQUIDATOR + ")");
  console.log("  to      :", targets[1]);
  console.log("  calldata:", calldatas[1]);

  if (oracleHeld && liquidatorHeld) {
    console.log("\nBoth roles are already granted — nothing to propose.");
    return;
  }
  if (power < threshold) {
    console.log(
      "\n🛑 The proposal account is below proposalThreshold — do not execute.",
    );
    process.exitCode = 1;
    return;
  }
  if (!execute) {
    console.log(
      "\nDRY RUN — nothing sent. Re-run with --execute to submit the proposal.",
    );
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, PROPOSAL_SENDER);
  const signer = wallet.connect(provider);
  const connected = governor.connect(signer);

  const before = await governor.proposalCount();
  const tx = await connected.propose(
    PROPOSAL_TYPE_CRITICAL,
    targets,
    values,
    calldatas,
    DESCRIPTION,
    { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n, gasLimit: 1_500_000n },
  );
  console.log(`\nsent ${tx.hash} (key file: ${file}) — waiting for the receipt…`);
  const receipt = await tx.wait();
  const id = await governor.proposalCount();
  console.log(`status ${receipt.status} in block ${receipt.blockNumber}`);
  console.log(`proposal id: ${id.toString()} (was ${before.toString()})`);
  console.log(
    "Voting opens after the 2-day delay. Send me the proposal id and I will give you the vote command.",
  );
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
