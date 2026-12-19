#!/usr/bin/env node
/**
 * Restore RECORDER_ROLE to the five rotated validator gas wallets.
 *
 * Measured 2026-12-07: the gateway signer keys were rotated on 2026-12-04, but
 * ValidatorActivityLedger still authorized the five OLD signer addresses.
 * Every recordEpochActivity call reverted AccessControlUnauthorizedAccount, so
 * no validator was marked active, no validator was paid, and no overflow was
 * routed. The ledger's DEFAULT_ADMIN_ROLE is the cold successor.
 *
 * 2026-12-19: the gateway gas wallets (VALIDATOR_WALLET_PRIVATE_KEY) were
 * rotated again on 2026-12-18 (CSW 3.2), and the five NEW gas wallets
 * (v1 0x32055Be4…, v2 0x35336F1a…, v3 0x5967992e…, v4 0x62ef8087…,
 * v5 0xEf718aE1…) do not hold RECORDER_ROLE. The tally now sends from the new
 * gas wallet, so every sweep reverts 0xe2517d3f (AccessControlUnauthorizedAccount)
 * and active validators dropped to 0 from epoch 11,981,347 (block 3,905,919,
 * 2026-12-18T22:07Z). This script now targets the five NEW gas wallets. The
 * old signer addresses still hold the role and can stay granted.
 *
 * RUN IT (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node restore-recorder.mjs
 *       -> dry run: prints the role state and whether each grant would pass
 *   node restore-recorder.mjs --execute
 *       -> sends the five grants and prints each transaction hash
 *
 * The successor key is chosen BY DERIVED ADDRESS across every .pk in the
 * current folder, never by file name (the names in this folder are inverted).
 * READ-ONLY without --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GAS_PRICE = BigInt(process.env.OB_GAS_PRICE_WEI || "2");

const LEDGER = "0xd87a8673f95a2ED17e13Ade4D4F88CE73b0A439e";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const RECORDER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("RECORDER_ROLE"));

const VALIDATORS = [
  "0x32055Be4f1df77E074CE85EEdd15C2ea11f6DfAD", // gateway 1 gas wallet (rotated 2026-12-18)
  "0x35336F1a7312594A8240361a18E380848c62027b", // gateway 2 gas wallet
  "0x5967992e59724797C716aA0e68eb22428b71C07e", // gateway 3 gas wallet
  "0x62ef808707741Ed893fb4FadB4c50eF2BB0fc570", // gateway 4 gas wallet
  "0xEf718aE12d8915A2c7d91782b16916c7b8b4a611", // gateway 5 gas wallet
];

const ABI = [
  "function hasRole(bytes32,address) view returns (bool)",
  "function grantRole(bytes32,address)",
];

function log(message) {
  console.log(`[recorder-roles] ${message}`);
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
  const ledger = new ethers.Contract(LEDGER, ABI, provider);

  log(`ledger ${LEDGER}`);
  log(`role ${RECORDER_ROLE}`);
  log(`admin (successor) ${SUCCESSOR}`);

  for (const validator of VALIDATORS) {
    log(
      `${validator} holds RECORDER_ROLE: ${await ledger.hasRole(
        RECORDER_ROLE,
        validator,
      )}`,
    );
  }

  for (const validator of VALIDATORS) {
    if (await ledger.hasRole(RECORDER_ROLE, validator)) continue;
    await provider.call({
      from: SUCCESSOR,
      to: LEDGER,
      data: ledger.interface.encodeFunctionData("grantRole", [
        RECORDER_ROLE,
        validator,
      ]),
    });
    log(`${validator} grant simulated OK`);
  }
  log("dry run complete");

  if (!execute) {
    log("no transaction sent; add --execute to send");
    return;
  }

  const { wallet, file } = keyByAddress(keyDir, SUCCESSOR);
  log(`using key file ${file}`);
  const signer = wallet.connect(provider);
  const writable = new ethers.Contract(LEDGER, ABI, signer);

  for (const validator of VALIDATORS) {
    if (await writable.hasRole(RECORDER_ROLE, validator)) {
      log(`${validator} already authorized — skipping`);
      continue;
    }
    const tx = await writable.grantRole(RECORDER_ROLE, validator, {
      gasPrice: GAS_PRICE,
    });
    log(`${validator} grant sent ${tx.hash}`);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) {
      throw new Error(`${validator} grant reverted in ${tx.hash}`);
    }
    if (!(await writable.hasRole(RECORDER_ROLE, validator))) {
      throw new Error(`${validator} still lacks the role after ${tx.hash}`);
    }
    log(`${validator} confirmed`);
  }
  log("all five grants confirmed");
}

main().catch((err) => {
  console.error(`[recorder-roles] ERROR: ${err.message}`);
  process.exit(1);
});
