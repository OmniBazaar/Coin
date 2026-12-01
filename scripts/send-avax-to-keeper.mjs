#!/usr/bin/env node
/**
 * send-avax-to-keeper.mjs — one-time funding of the LFJ keepalive keeper.
 *
 * The twice-monthly LFJ BridgedXOM/AVAX dust swap (keeps GeckoTerminal tracking
 * the pool) signs with a dedicated account, `0x05e1aCAC…A1b7`, whose key lives
 * in the server's sealed store as `LFJ_KEEPALIVE_KEY`. That account needs AVAX
 * on Avalanche C-Chain and nothing else. This script sends some, once.
 *
 *   node send-avax-to-keeper.mjs --key-dir .                       # dry run
 *   node send-avax-to-keeper.mjs --key-dir . --from 0x062A30E7…222C --execute
 *
 * Options
 *   --key-dir <path>   folder of key files (default: the current folder)
 *   --key-file <path>  one specific key file instead of scanning the folder
 *   --from <address>   which account pays (required when more than one holds AVAX)
 *   --amount <avax>    how much to send (default 2)
 *   --execute          actually broadcast; without it nothing is sent
 *
 * Key selection is by DERIVED ADDRESS, never by file name: the folder's names
 * have been inverted relative to the ledger before, and guessing here would
 * spend from the wrong account. Only the address and the file name are printed,
 * never the key.
 *
 * 🛑 Two guards that cannot be undone if skipped: the chain must be Avalanche
 * C-Chain (43114 — AVAX sent on OmniCoin or Fuji is gone), and the destination
 * is a constant in this file, so there is no way to make it pay anywhere else.
 */
import { ethers } from "ethers";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** The LFJ keepalive signer. Hard-coded on purpose. */
const KEEPER = "0x05e1aCAC319c869fF7a58140C10E15Ab718CA1b7";
const KEEPER_STORE_NAME = "LFJ_KEEPALIVE_KEY";
const CCHAIN_RPC = process.env.OB_CCHAIN_RPC ?? "https://api.avax.network/ext/bc/C/rpc";
const CCHAIN_ID = 43114n;
/** Below this leftover the account cannot pay gas twice; refuse to drain it. */
const MIN_GAS_RESERVE = ethers.parseEther("0.02");

const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const flag = (n) => process.argv.includes(`--${n}`);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** Accept a bare 64-hex key, with or without 0x, with or without quotes. */
function parseKeyText(raw) {
  let s = String(raw).trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim();
  if (!s.startsWith("0x")) s = "0x" + s;
  return /^0x[0-9a-fA-F]{64}$/.test(s) ? s : null;
}

/** Every key-looking file in a folder, with its derived address. */
function scanDir(dir) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    throw new Error(`cannot read the folder ${dir}`);
  }
  for (const entry of entries) {
    const path = join(dir, entry);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 4096) continue;
    let raw;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const key = parseKeyText(raw);
    if (key === null) continue;
    let address;
    try {
      address = new ethers.Wallet(key).address;
    } catch {
      continue;
    }
    found.push({ path, key, address });
  }
  return found;
}

async function main() {
  const dir = resolve(arg("key-dir") ?? ".");
  const oneFile = arg("key-file");
  const from = arg("from");
  const amount = ethers.parseEther(String(arg("amount") ?? "2"));
  const execute = flag("execute");

  const walletFiles = oneFile !== undefined
    ? [{ path: resolve(oneFile), key: (() => {
        const k = parseKeyText(readFileSync(resolve(oneFile), "utf8"));
        if (k === null) throw new Error(`${oneFile} is not a private key file`);
        return k;
      })() }]
        .map((f) => ({ ...f, address: new ethers.Wallet(f.key).address }))
    : scanDir(dir);

  if (walletFiles.length === 0) {
    console.error(`no key files found in ${oneFile === undefined ? dir : oneFile}`);
    process.exit(2);
  }

  const provider = new ethers.JsonRpcProvider(CCHAIN_RPC);

  // 🛑 Wrong chain is unrecoverable, so it is checked before anything else —
  // and checked with a raw eth_chainId, not ethers' configured network, which a
  // static/offline provider would happily echo back without asking the node.
  const reported = BigInt(await provider.send("eth_chainId", []));
  if (reported !== CCHAIN_ID) {
    console.error(`refusing: ${CCHAIN_RPC} answered chainId ${reported}, expected 43114 (Avalanche C-Chain)`);
    process.exit(1);
  }

  const gasPrice = (await provider.getFeeData()).gasPrice ?? 25_000_000_000n;
  const gasCost = 21000n * gasPrice;
  const need = amount + gasCost + MIN_GAS_RESERVE;

  const rows = [];
  for (const w of walletFiles) {
    rows.push({ ...w, balance: await provider.getBalance(w.address) });
  }
  rows.sort((a, b) => (b.balance > a.balance ? 1 : -1));

  console.log(`Avalanche C-Chain (43114) → LFJ keepalive keeper ${KEEPER}`);
  console.log(`keeper key store name: ${KEEPER_STORE_NAME}   amount: ${ethers.formatEther(amount)} AVAX + gas ${ethers.formatEther(gasCost)}\n`);
  console.log("key files found (address derived from the file, never the name):");
  for (const r of rows) {
    console.log(`  ${r.address}  ${ethers.formatEther(r.balance).padStart(12)} AVAX  ${r.path}`);
  }

  let payer;
  if (from !== undefined) {
    payer = rows.find((r) => same(r.address, from));
    if (payer === undefined) {
      console.error(`\nrefusing: none of those key files derives ${from}`);
      process.exit(1);
    }
  } else {
    const funded = rows.filter((r) => r.balance >= need);
    if (funded.length === 0) {
      console.error(`\nrefusing: no key in there holds ${ethers.formatEther(need)} AVAX (amount + gas + 0.02 reserve)`);
      process.exit(1);
    }
    if (funded.length > 1) {
      console.error("\nrefusing: more than one key can pay — say which with --from <address>");
      process.exit(1);
    }
    payer = funded[0];
  }

  if (same(payer.address, KEEPER)) {
    console.error("refusing: the paying key IS the keeper — nothing to do");
    process.exit(1);
  }
  if (payer.balance < need) {
    console.error(
      `\nrefusing: ${payer.address} holds ${ethers.formatEther(payer.balance)} AVAX, needs ${ethers.formatEther(need)}`,
    );
    process.exit(1);
  }

  console.log(`\npaying with: ${payer.address}  (${payer.path})`);
  console.log(`             ${ethers.formatEther(payer.balance)} AVAX → after this transfer ${ethers.formatEther(payer.balance - amount - gasCost)} AVAX`);

  if (!execute) {
    console.log("\nDRY RUN — nothing sent. Re-run the same command with --execute to broadcast.");
    return;
  }

  const wallet = new ethers.Wallet(payer.key, provider);
  const tx = await wallet.sendTransaction({ to: KEEPER, value: amount, gasLimit: 21000n, gasPrice });
  console.log(`\nsent ${tx.hash}\nwaiting for the receipt…`);
  const receipt = await tx.wait();
  if (receipt === null || receipt.status !== 1) {
    console.error(`FAILED: ${tx.hash} did not succeed`);
    process.exit(1);
  }
  const after = await provider.getBalance(KEEPER);
  console.log(`confirmed in block ${receipt.blockNumber}, gas used ${receipt.gasUsed}`);
  console.log(`keeper balance now ${ethers.formatEther(after)} AVAX`);
  console.log("\nDone. The keepalive swaps automatically on the 1st and 15th at 04:00Z — nothing further to run.");
}

main().catch((err) => {
  console.error(err?.shortMessage ?? err?.message ?? String(err));
  process.exit(1);
});
