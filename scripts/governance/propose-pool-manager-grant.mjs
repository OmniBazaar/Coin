#!/usr/bin/env node
/**
 * Minimal governance proposal: grant POOL_MANAGER_ROLE on the L1
 * LiquidityOverflowPool to the timelock.
 *
 * Why: no account holds POOL_MANAGER_ROLE today. It was granted to the
 * deployer at deployment and revoked at block 3,172,303. Until it is
 * regranted, `setPoolActive` and `setPoolWeight` revert, so pool 6 cannot be
 * retired and an ELP v2 pool cannot be weighted.
 *
 * The grant is a CRITICAL timelock action (7 days). The proposer is the
 * recovery treasury 0x5169…, whose key is cold and lives on the founder's
 * machine. This script never prints or stores a secret.
 *
 * Commands:
 *   drypropose   (default) simulate the proposal from the treasury; no key
 *   calldata     print the raw governor calldata for a wallet
 *   propose      send the proposal (needs the treasury key)
 *
 * Key lookup: --key-file <path>, else TREASURY_KEY_FILE, else
 *   ~/.avalanche-cli/key/treasury.pk
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GAS_PRICE = BigInt(process.env.OB_GAS_PRICE_WEI || "2");

const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const POOL = "0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8";

const PROPOSAL_TYPE_CRITICAL = 1;
const POOL_MANAGER_ROLE = ethers.keccak256(
  ethers.toUtf8Bytes("POOL_MANAGER_ROLE"),
);

const DESCRIPTION =
  "P1: grant POOL_MANAGER_ROLE on LiquidityOverflowPool " +
  `${POOL} to the timelock ${TIMELOCK}. ` +
  "No upgrade, no value moves, no ledger change. This lets the timelock " +
  "retire pool 6 and weight an ELP v2 pool through 48-hour routine actions.";

const GOVERNOR_ABI = [
  "function proposalCount() view returns (uint256)",
  "function getActions(uint256) view returns (address[] targets, uint256[] values, bytes[] calldatas)",
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
];
const POOL_ABI = [
  "function hasRole(bytes32,address) view returns (bool)",
  "function grantRole(bytes32,address)",
];

function log(message) {
  console.log(`[pool-manager-grant] ${message}`);
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
}

function keyFile() {
  return (
    argValue("--key-file") ||
    process.env.TREASURY_KEY_FILE ||
    process.env.GOV_KEY_FILE ||
    path.join(os.homedir(), ".avalanche-cli", "key", "treasury.pk")
  ).replace(/^~/, os.homedir());
}

function build() {
  const pool = new ethers.Interface(POOL_ABI);
  return {
    targets: [POOL],
    values: [0n],
    calldatas: [
      pool.encodeFunctionData("grantRole", [POOL_MANAGER_ROLE, TIMELOCK]),
    ],
  };
}

async function main() {
  const command = process.argv[2] ?? "drypropose";
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008);
  const pool = new ethers.Contract(POOL, POOL_ABI, provider);
  const bundle = build();

  log(`pool ${POOL}`);
  log(`role ${POOL_MANAGER_ROLE}`);
  log(`grantee (timelock) ${TIMELOCK}`);
  log(`already held: ${await pool.hasRole(POOL_MANAGER_ROLE, TIMELOCK)}`);

  if (command === "calldata") {
    const governor = new ethers.Interface(GOVERNOR_ABI);
    const data = governor.encodeFunctionData("propose", [
      PROPOSAL_TYPE_CRITICAL,
      bundle.targets,
      bundle.values,
      bundle.calldatas,
      DESCRIPTION,
    ]);
    console.log(
      JSON.stringify(
        { to: GOVERNOR, value: "0", data, chainId: 88008 },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "drypropose") {
    const governor = new ethers.Interface(GOVERNOR_ABI);
    const data = governor.encodeFunctionData("propose", [
      PROPOSAL_TYPE_CRITICAL,
      bundle.targets,
      bundle.values,
      bundle.calldatas,
      DESCRIPTION,
    ]);
    const returned = await provider.call({
      from: TREASURY,
      to: GOVERNOR,
      data,
    });
    const id = BigInt(returned);
    log(`drypropose passed; next proposal id would be ${id.toString()}`);
    log("no transaction sent");
    return;
  }

  if (command !== "propose") {
    throw new Error(`unknown command ${command}; use drypropose|calldata|propose`);
  }

  const file = keyFile();
  if (!fs.existsSync(file)) {
    throw new Error(
      `treasury key file not found at ${file}. ` +
        "Run this on the machine that holds the cold key, or pass --key-file.",
    );
  }
  const raw = fs
    .readFileSync(file, "utf8")
    .trim()
    .replace(/^["']|["']$/g, "");
  const wallet = new ethers.Wallet(
    raw.startsWith("0x") ? raw : `0x${raw}`,
    provider,
  );
  if (wallet.address.toLowerCase() !== TREASURY.toLowerCase()) {
    throw new Error(
      `the key derives ${wallet.address}, expected ${TREASURY}. Nothing sent.`,
    );
  }

  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, wallet);
  const before = await governor.proposalCount();
  const tx = await governor.propose(
    PROPOSAL_TYPE_CRITICAL,
    bundle.targets,
    bundle.values,
    bundle.calldatas,
    DESCRIPTION,
    { gasPrice: GAS_PRICE },
  );
  log(`propose sent ${tx.hash}`);
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`propose reverted in ${tx.hash}`);
  }
  const id = before + 1n;
  const actions = await governor.getActions(id);
  if (actions.targets.length !== 1 || actions.targets[0] !== POOL) {
    throw new Error("proposal action read-back mismatch");
  }
  log(`proposal ${id.toString()} created and read back`);
  log(`vote after the 2-day delay, then queue and execute after 7 days`);
}

main().catch((err) => {
  console.error(`[pool-manager-grant] ERROR: ${err.message}`);
  process.exit(1);
});
