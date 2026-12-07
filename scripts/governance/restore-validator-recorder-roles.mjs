#!/usr/bin/env node
/**
 * Restore RECORDER_ROLE to the five rotated validator signers.
 *
 * Measured 2026-12-07: the five gateway validators run with new signer keys
 * (the 2026-12-04 rotation), but ValidatorActivityLedger still authorizes the
 * five OLD signer addresses. Every `recordEpochActivity` call therefore reverts
 * with AccessControlUnauthorizedAccount, so no validator is marked active, so
 * OmniValidatorRewards pays nobody and routes no overflow.
 *
 * The ledger's DEFAULT_ADMIN_ROLE is the cold successor
 * 0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e. This script dry-runs or sends
 * the five `grantRole` calls. It never prints or stores a secret.
 *
 * Commands:
 *   dryrun   (default) simulate all five grants from the successor; no key
 *   send     send the five grants (needs the successor key)
 *
 * Key lookup: --key-file <path>, else SUCCESSOR_KEY_FILE, else
 *   ~/.avalanche-cli/key/deployer.pk
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const GAS_PRICE = BigInt(process.env.OB_GAS_PRICE_WEI || "2");

const LEDGER = "0xd87a8673f95a2ED17e13Ade4D4F88CE73b0A439e";
const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const RECORDER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("RECORDER_ROLE"));

const VALIDATORS = [
  "0xBbA5f6e6A4043e900ca00C985539bCAF3e98c744", // gateway 1
  "0x00a3854d7C2e3Fba7bB2629a8C35f98726E10f88", // gateway 2
  "0x7644d6e04dD108E1dC83b08c89526F9D4046edB9", // gateway 3
  "0xb5801a3ef729F142fc8a7A3610B594e2555CFB3E", // gateway 4
  "0x45580E16Ef40dc032f1ec181FD495B9A073aD3d2", // gateway 5
];

const LEDGER_ABI = [
  "function hasRole(bytes32,address) view returns (bool)",
  "function grantRole(bytes32,address)",
];

function log(message) {
  console.log(`[recorder-roles] ${message}`);
}

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
}

function keyFile() {
  return (
    argValue("--key-file") ||
    process.env.SUCCESSOR_KEY_FILE ||
    process.env.GOV_KEY_FILE ||
    path.join(os.homedir(), ".avalanche-cli", "key", "deployer.pk")
  ).replace(/^~/, os.homedir());
}

async function main() {
  const command = process.argv[2] ?? "dryrun";
  const provider = new ethers.JsonRpcProvider(RPC_URL, 88008);
  const ledger = new ethers.Contract(LEDGER, LEDGER_ABI, provider);

  log(`ledger ${LEDGER}`);
  log(`role ${RECORDER_ROLE}`);
  log(`admin ${SUCCESSOR}`);

  for (const validator of VALIDATORS) {
    const held = await ledger.hasRole(RECORDER_ROLE, validator);
    log(`${validator} holds RECORDER_ROLE: ${held}`);
  }

  if (command === "dryrun") {
    for (const validator of VALIDATORS) {
      if (await ledger.hasRole(RECORDER_ROLE, validator)) {
        log(`${validator} already authorized — skipping simulation`);
        continue;
      }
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
    log("dryrun complete; no transaction sent");
    return;
  }

  if (command !== "send") {
    throw new Error(`unknown command ${command}; use dryrun|send`);
  }

  const file = keyFile();
  if (!fs.existsSync(file)) {
    throw new Error(
      `successor key file not found at ${file}. Run on the machine that holds ` +
        "the cold successor key, or pass --key-file.",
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
  if (wallet.address.toLowerCase() !== SUCCESSOR.toLowerCase()) {
    throw new Error(
      `the key derives ${wallet.address}, expected ${SUCCESSOR}. Nothing sent.`,
    );
  }

  const writable = new ethers.Contract(LEDGER, LEDGER_ABI, wallet);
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
