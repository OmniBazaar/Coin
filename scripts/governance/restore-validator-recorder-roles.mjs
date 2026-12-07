#!/usr/bin/env node
/**
 * Restore RECORDER_ROLE to the five rotated validator signers.
 *
 * Measured 2026-12-07: the gateway signer keys were rotated on 2026-12-04, but
 * ValidatorActivityLedger still authorizes the five OLD signer addresses.
 * Every recordEpochActivity call reverts AccessControlUnauthorizedAccount, so
 * no validator is marked active, no validator is paid, and no overflow is
 * routed. The ledger's DEFAULT_ADMIN_ROLE is the cold successor.
 *
 * RUN IT (Windows PowerShell, from C:\Users\rickc\ob-keys):
 *   node restore-recorder.cjs
 *       -> dry run: prints the role state and whether each grant would pass
 *   node restore-recorder.cjs --execute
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
  "0xBbA5f6e6A4043e900ca00C985539bCAF3e98c744", // gateway 1
  "0x00a3854d7C2e3Fba7bB2629a8C35f98726E10f88", // gateway 2
  "0x7644d6e04dD108E1dC83b08c89526F9D4046edB9", // gateway 3
  "0xb5801a3ef729F142fc8a7A3610B594e2555CFB3E", // gateway 4
  "0x45580E16Ef40dc032f1ec181FD495B9A073aD3d2", // gateway 5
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
