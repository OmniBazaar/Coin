#!/usr/bin/env node
/**
 * Minimal governance proposal: grant POOL_MANAGER_ROLE on the L1
 * LiquidityOverflowPool to the successor deployer.
 *
 * Why the successor, not the timelock: the pool will need more changes
 * (add the ELP v2 pool, set its weight, retire pool 6). Putting those behind
 * the timelock costs a 2-day delay + 7-day vote + 7-day timelock every time.
 * The successor can hold POOL_MANAGER_ROLE now and hand it to the timelock
 * later, once the design has settled. This is the founder's preferred pattern
 * for any contract that will need further changes in the near future.
 *
 * The grant itself is still a CRITICAL timelock action (7 days), because the
 * pool's DEFAULT_ADMIN_ROLE is the timelock. This is the last governance cycle
 * needed for pool management.
 *
 * RUN IT (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node propose-pm-grant.mjs
 *       -> dry run: prints the next proposal id; sends nothing
 *   node propose-pm-grant.mjs --execute
 *       -> sends the proposal; prints the id and transaction hash
 *
 * The treasury key is chosen BY DERIVED ADDRESS across every .pk in the
 * current folder, never by file name (the names in this folder are inverted).
 * READ-ONLY without --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GAS_PRICE = BigInt(process.env.OB_GAS_PRICE_WEI || "2");

const GOVERNOR = "0xa812904860c615FeCE377F17F87670EcA0E0899c";
const POOL = "0x3e3FB3416236fCab0dB9A45171c5532Aff665EC8";
const TREASURY = "0x5169ce023c76f516710395BDad053d935C054aa2";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";

const PROPOSAL_TYPE_CRITICAL = 1;
const POOL_MANAGER_ROLE = ethers.keccak256(
  ethers.toUtf8Bytes("POOL_MANAGER_ROLE"),
);

const DESCRIPTION =
  "P1: grant POOL_MANAGER_ROLE on LiquidityOverflowPool " +
  `${POOL} to the successor deployer ${SUCCESSOR}. ` +
  "This lets the successor add the ELP v2 pool, set its weight, and retire " +
  "pool 6 without a 16-day governance cycle. The role can be moved to the " +
  "timelock later, once the design has settled. No upgrade, no value moves.";

const GOVERNOR_ABI = [
  "function propose(uint8 proposalType, address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
  "function proposalCount() view returns (uint256)",
  "function getActions(uint256) view returns (address[] targets, uint256[] values, bytes[] calldatas)",
];
const POOL_ABI = [
  "function hasRole(bytes32,address) view returns (bool)",
  "function grantRole(bytes32,address)",
];

function log(message) {
  console.log(`[pool-manager-grant] ${message}`);
}

function parseArgs() {
  const argv = process.argv.slice(2);
  return {
    execute: argv.includes("--execute"),
    keyDir:
      argv.find((a) => a.startsWith("--key-dir="))?.slice("--key-dir=".length) ??
      (argv.includes("--key-dir")
        ? argv[argv.indexOf("--key-dir") + 1]
        : process.cwd()),
  };
}

/** Find the key whose derived address is `wanted`; ignore file names. */
function keyByAddress(keyDir, wanted) {
  for (const name of fs.readdirSync(keyDir)) {
    if (!name.toLowerCase().endsWith(".pk")) continue;
    const raw = fs
      .readFileSync(path.join(keyDir, name), "utf8")
      .trim()
      .replace(/^["']|["']$/g, "");
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name };
    }
  }
  throw new Error(`no .pk in ${keyDir} derives ${wanted}`);
}

async function main() {
  const { execute, keyDir } = parseArgs();
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008);
  const pool = new ethers.Contract(POOL, POOL_ABI, provider);
  const poolInterface = new ethers.Interface(POOL_ABI);
  const governorInterface = new ethers.Interface(GOVERNOR_ABI);

  const target = [POOL];
  const values = [0n];
  const calldatas = [
    poolInterface.encodeFunctionData("grantRole", [
      POOL_MANAGER_ROLE,
      SUCCESSOR,
    ]),
  ];
  const description = DESCRIPTION;

  log(`pool ${POOL}`);
  log(`role ${POOL_MANAGER_ROLE}`);
  log(`grantee (successor) ${SUCCESSOR}`);
  log(`already held: ${await pool.hasRole(POOL_MANAGER_ROLE, SUCCESSOR)}`);
  log(`treasury proposer ${TREASURY}`);

  const data = governorInterface.encodeFunctionData("propose", [
    PROPOSAL_TYPE_CRITICAL,
    target,
    values,
    calldatas,
    description,
  ]);
  const returned = await provider.call({
    from: TREASURY,
    to: GOVERNOR,
    data,
  });
  const nextId = BigInt(returned);
  log(`dry run passed; next proposal id would be ${nextId.toString()}`);

  if (!execute) {
    log("no transaction sent; add --execute to send");
    return;
  }

  const { wallet, file } = keyByAddress(keyDir, TREASURY);
  log(`using key file ${file}`);
  const signer = wallet.connect(provider);
  const governor = new ethers.Contract(GOVERNOR, GOVERNOR_ABI, signer);
  const before = await governor.proposalCount();
  const tx = await governor.propose(
    PROPOSAL_TYPE_CRITICAL,
    target,
    values,
    calldatas,
    description,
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
  log("vote after the 2-day delay, then queue and execute after 7 days");
}

main().catch((err) => {
  console.error(`[pool-manager-grant] ERROR: ${err.message}`);
  process.exit(1);
});
