#!/usr/bin/env node
// generate-builder-keys.mjs — make the two replacement builder EOAs on the signing laptop.
//
// WHY ON THE LAPTOP
//   The old HL_BUILDER_PRIVATE_KEY and ASTER_BUILDER_PRIVATE_KEY were recorded in a server log
//   (error7.log, 2026-12-04) and must be retired. A builder address IS its EVM key: Hyperliquid
//   and Aster have no "rotate the key behind an address" operation. So the replacement is a new
//   EOA per venue. Key generation must happen on the founder's own machine, offline, never on the
//   server (same rule as scripts/key-ceremony/README.md).
//
// WHAT IT DOES
//   Dry run by default: prints the plan and creates nothing.
//   `--generate` creates TWO random ethers v6 wallets and writes their 0x-prefixed keys to:
//       <key-folder>\hl-builder.pk
//       <key-folder>\aster-builder.pk
//   It prints ONLY the two public addresses. It refuses to overwrite existing files.
//
// NEXT (see the rotation runbook):
//   1. Keep the laptop disconnected until you have copied each key to the server sealed store:
//      PowerShell:  $k = (Get-Content "$env:USERPROFILE\ob-keys\hl-builder.pk" -Raw).Trim()
//                   $k | Set-Clipboard ; $k.Length ; Remove-Variable k
//      Server root: read -rsp 'paste key (no echo): ' v && printf '%s' "$v" | sudo /usr/local/bin/ob-env set HL_BUILDER_PRIVATE_KEY && unset v && echo
//   2. Encrypt/back up the .pk files offline and remove the plaintext copies when untethered.
//
// Requires only ethers v6 (already installed in C:\Users\rickc\ob-keys).
//
// Usage (PowerShell on the signing laptop):
//   node generate-builder-keys.mjs --dry-run
//   node generate-builder-keys.mjs --generate
//   node generate-builder-keys.mjs --generate --out-dir C:\Users\rickc\ob-keys

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Wallet, version as ethersVersion } from "ethers";

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log("usage: node generate-builder-keys.mjs [--dry-run | --generate] [--out-dir DIR]");
  process.exit(0);
}
const dryRun = !argv.includes("--generate");
if (argv.includes("--dry-run") && argv.includes("--generate")) {
  console.error("choose one: --dry-run or --generate");
  process.exit(2);
}
const outIdx = argv.indexOf("--out-dir");
const outDirArg = outIdx === -1 ? null : argv[outIdx + 1];
if (outIdx !== -1 && (!outDirArg || outDirArg.startsWith("--"))) {
  console.error("--out-dir needs a directory");
  process.exit(2);
}
const keyFolder =
  outDirArg ??
  (process.env.OB_KEY_FOLDER ||
    (process.env.USERPROFILE
      ? join(process.env.USERPROFILE, "ob-keys")
      : join(homedir(), "ob-keys")));

if (typeof ethersVersion !== "string" || !ethersVersion.startsWith("6.") || typeof Wallet.createRandom !== "function") {
  console.error(`This script needs ethers 6.x; resolved version is ${String(ethersVersion)}.`);
  console.error("Run it in the folder that has node_modules with ethers@6 installed.");
  process.exit(1);
}

const resolvedDir = resolve(keyFolder);
const cloudMarkers = ["onedrive", "dropbox", "google drive", "googledrive", "icloud drive", "box sync"];
const syncMarker = cloudMarkers.find((m) => resolvedDir.toLowerCase().includes(m));
if (syncMarker) {
  console.error(`This folder looks cloud-synced (${syncMarker}): ${resolvedDir}`);
  console.error("Use a plain local folder such as C:\\Users\\rickc\\ob-keys.");
  process.exit(1);
}

const files = [
  { name: "hl-builder.pk", role: "Hyperliquid builder EOA" },
  { name: "aster-builder.pk", role: "Aster builder EOA" },
];

if (dryRun) {
  console.log("");
  console.log("Dry run — no keys generated, no files written.");
  console.log(`Target folder: ${resolvedDir}`);
  for (const f of files) {
    console.log(`  would create ${join(resolvedDir, f.name)}  (${f.role}, 66-char 0x hex key)`);
  }
  console.log("");
  console.log("When you are ready (network off is recommended):");
  console.log("  node generate-builder-keys.mjs --generate");
  console.log("It prints ONLY the two public addresses. Keep the .pk files local; never paste a key into a command line or a server file.");
  process.exit(0);
}

mkdirSync(resolvedDir, { recursive: true });
for (const f of files) {
  const p = join(resolvedDir, f.name);
  if (existsSync(p)) {
    console.error(`Refusing to overwrite existing file: ${p}`);
    process.exit(1);
  }
}

const created = [];
for (const f of files) {
  const w = Wallet.createRandom();
  const p = join(resolvedDir, f.name);
  writeFileSync(p, `${w.privateKey}\n`, { mode: 0o600 });
  created.push({ role: f.role, file: p, address: w.address, chars: w.privateKey.length });
}

console.log("");
console.log("Builder keys created — public addresses only:");
for (const c of created) {
  console.log(`  ${c.address}  ${c.role}`);
  console.log(`    key file: ${c.file}  (${c.chars} chars; never printed, never send it in a message)`);
}
console.log("");
console.log("Keep these two .pk files on the laptop only. Paste each key into the server's sealed store with");
console.log("  /usr/local/bin/ob-env set NAME   (stdin; no echo), then encrypt/back up and shred the plaintext copies.");
process.exit(0);
