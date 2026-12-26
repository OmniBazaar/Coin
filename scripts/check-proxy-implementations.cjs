#!/usr/bin/env node
"use strict";
/**
 * Proxy implementation check.
 *
 * Reads a deployment manifest, takes every pair `<Name>` (a proxy address) and
 * `<Name>Implementation`, and compares the manifest's implementation with the
 * live EIP-1967 implementation slot read from the chain. Fails when they differ.
 *
 * Added 2026-12-26 after four entries in `deployments/mainnet.json` pointed at
 * superseded implementations (OmniCore, StakingRewardPool, OmniParticipation,
 * OmniValidatorRewards). Uses only Node builtins (fetch), so CI needs no install.
 *
 * Usage:
 *   node scripts/check-proxy-implementations.cjs
 *   node scripts/check-proxy-implementations.cjs deployments/mainnet.json
 *   OMNICOIN_RPC_URL=https://rpc.omnicoin.net node scripts/check-proxy-implementations.cjs
 */
const fs = require("node:fs");
const path = require("node:path");

const COIN_ROOT = path.join(__dirname, "..");
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const RPC = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const isAddress = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

async function main() {
  const files = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const manifests = files.length
    ? files
    : [path.join(COIN_ROOT, "deployments", "mainnet.json")];

  let checked = 0;
  const problems = [];
  const skipped = [];

  for (const file of manifests) {
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    const c = manifest.contracts || {};
    for (const [key, impl] of Object.entries(c)) {
      if (!key.endsWith("Implementation")) continue;
      const base = key.slice(0, -"Implementation".length);
      const proxy = c[base];
      if (!isAddress(proxy) || !isAddress(impl)) {
        skipped.push(`${base}: no proxy/implementation pair in ${path.basename(file)}`);
        continue;
      }
      const raw = await rpc("eth_getStorageAt", [proxy, IMPL_SLOT, "latest"]);
      if (typeof raw !== "string" || raw.length < 42) {
        skipped.push(`${base}: slot unreadable (${raw})`);
        continue;
      }
      const live = "0x" + raw.slice(-40);
      checked += 1;
      if (live.toLowerCase() !== impl.toLowerCase()) {
        problems.push(`${base} (${proxy}): manifest ${impl} != live ${live}`);
      } else {
        console.log(`OK   ${base} ${proxy} -> ${live}`);
      }
    }
  }

  for (const s of skipped) console.log(`SKIP ${s}`);

  if (problems.length) {
    console.error(`\nFAIL: ${problems.length} of ${checked} proxy implementations differ:`);
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`\nOK: ${checked} proxy implementation(s) match the manifest; RPC ${RPC}`);
}

main().catch((err) => {
  console.error(`proxy implementation check failed: ${err.message}`);
  process.exit(2);
});
