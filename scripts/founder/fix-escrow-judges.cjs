#!/usr/bin/env node
/**
 * fix-escrow-judges.cjs — make every EscrowV2 roster match the canonical three
 * judges, from Windows PowerShell in the founder key folder.
 *
 * WHY THIS EXISTS
 * Live reads 2026-12-18:
 *   - OmniCoin L1 (0x7144B011…5864) has the canonical three judges:
 *       rick       0xEFc0015487b4fF046981bB427553496d14D0873A
 *       president  0x062A30E755cC3633EeCd3cDa505725aa50ef222C
 *       marketing  0x824b6b38E7ab95d3Cb6B132481985BAc9BD52683
 *   - The six EVM-chain EscrowV2 contracts still list the two compromised
 *     2026-11-15 keys (0x213490a7… and 0xB475206e…) plus 0x824b6b38…, so a
 *     disputed escrow there can draw the compromised judges.
 *
 * Live deployed EscrowV2 contracts are the pre-e4a0e54 build:
 *   - setVerdictJudge(judge, true) adds a judge IMMEDIATELY;
 *   - setVerdictJudge(judge, false) proposes a removal with a 48-hour delay;
 *   - only ONE removal can be pending per escrow; acceptJudgeRemoval() lands it
 *     once judgeRemovalAt has passed.
 *
 * WHAT EACH RUN DOES, PER CHAIN
 *   1. Verifies admin() == the cold successor 0x68d002Bb… and finds the key
 *      deriving that address in --key-dir (by address, never by file name).
 *   2. Adds any missing canonical judge immediately (adds are not delayed).
 *   3. Advances compromised-judge removals one step:
 *        - pending & mature -> acceptJudgeRemoval(), then propose the next one;
 *        - pending & not mature -> report the exact time, change nothing;
 *        - none pending & compromised judge still seated -> propose removal.
 *   4. Re-reads and prints the final roster.
 * Running it again after 48 hours completes the second compromised judge. It is
 * idempotent and never removes a canonical judge; it refuses if the roster would
 * drop below three.
 *
 * USAGE (PowerShell, from C:\Users\rickc\ob-keys)
 *   node .\fix-escrow-judges.cjs --key-dir .              (dry run, no key)
 *   node .\fix-escrow-judges.cjs --key-dir . --execute    (send the writes)
 * Optional: --chain <id> to limit to one chain.
 *
 * @file fix-escrow-judges.cjs
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const SUCCESSOR = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const ZERO = "0x0000000000000000000000000000000000000000";
const GAS_LIMIT = 400_000n;

const CANONICAL = [
  "0xEFc0015487b4fF046981bB427553496d14D0873A", // rick
  "0x062A30E755cC3633EeCd3cDa505725aa50ef222C", // president
  "0x824b6b38E7ab95d3Cb6B132481985BAc9BD52683", // omnibazaar_marketing
].map((a) => ethers.getAddress(a));

/** 2026-11-15 compromised keys: must be removed from every EVM escrow. */
const COMPROMISED = [
  "0x213490a7C0E1681ad4239FBbE829994aeEecd193",
  "0xB475206e51E99a4D4905751a02A12eA5E052B94d",
].map((a) => ethers.getAddress(a));

const CHAINS = [
  { name: "OmniCoin", chainId: 88008, rpc: "https://rpc.omnicoin.net", escrow: "0x7144B011ce241eecA38CD0c4948777B761985864" },
  { name: "Avalanche", chainId: 43114, rpc: "https://avalanche-c-chain-rpc.publicnode.com", escrow: "0xbC657fF4a6E27B3ABB8cB5AFa6a659A45CEb6eD1" },
  { name: "Ethereum", chainId: 1, rpc: "https://ethereum.publicnode.com", escrow: "0x10eAB8AB3dF628eDb6bF3B3B0Fff4B3e17e2CdF6" },
  { name: "Arbitrum One", chainId: 42161, rpc: "https://arb1.arbitrum.io/rpc", escrow: "0x9317b5c995271FE5008C8bd295f1D750Ed962664" },
  { name: "Base", chainId: 8453, rpc: "https://mainnet.base.org", escrow: "0x006B3b87f8340B76576261003Dd716495d401679" },
  { name: "Polygon", chainId: 137, rpc: "https://polygon.drpc.org", escrow: "0x1F57034C41B330014C6560056833B2F9c9cDce51" },
  { name: "BNB Smart Chain", chainId: 56, rpc: "https://bsc-dataseed.binance.org", escrow: "0xf97F133b7a135212Dff206ca3CcFEFF72a72643C" },
];

const ABI = [
  "function admin() view returns (address)",
  "function verdictJudgeCount() view returns (uint256)",
  "function verdictJudge(address) view returns (bool)",
  "function getVerdictJudges(uint256 offset, uint256 limit) view returns (address[])",
  "function pendingJudgeRemoval() view returns (address)",
  "function judgeRemovalAt() view returns (uint256)",
  "function setVerdictJudge(address judge, bool allowed)",
  "function acceptJudgeRemoval()",
];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}

function fail(message) {
  console.error(`\nSTOP: ${message}`);
  process.exit(1);
}

function same(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function discoverKey(folder, wanted) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    const full = path.join(folder, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 65536) continue;
    let raw;
    try {
      raw = fs.readFileSync(full, "utf8").trim();
    } catch {
      continue;
    }
    const m = raw.match(/(?:0x)?[0-9a-fA-F]{64}/);
    if (!m) continue;
    const hex = m[0].startsWith("0x") ? m[0] : `0x${m[0]}`;
    try {
      const wallet = new ethers.Wallet(hex);
      found.push({ file: name, address: wallet.address });
      if (same(wallet.address, wanted)) return { file: name, address: wallet.address, key: hex };
    } catch {
      /* not a key */
    }
  }
  fail(
    `no key in ${folder} derives the escrow admin ${wanted}. Found: ${
      found.map((f) => `${f.file} -> ${f.address}`).join(", ") || "(none)"
    }`,
  );
}

async function readState(escrow, provider) {
  const [admin, count, roster, pending, removalAt, block] = await Promise.all([
    escrow.admin(),
    escrow.verdictJudgeCount(),
    escrow.getVerdictJudges(0, 100),
    escrow.pendingJudgeRemoval(),
    escrow.judgeRemovalAt(),
    provider.getBlock("latest"),
  ]);
  return {
    admin: ethers.getAddress(admin),
    count: Number(count),
    roster: Array.from(roster).map((a) => ethers.getAddress(a)),
    pending: ethers.getAddress(pending),
    removalAt: Number(removalAt),
    now: Number(block.timestamp),
  };
}

async function send(writer, provider, wallet, nonceRef, label, fn, ...args) {
  const method = fn.split(".").pop();
  const data = writer.interface.encodeFunctionData(method, args);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const nonce = nonceRef.value ?? (await provider.getTransactionCount(wallet.address, "latest"));
    const populated = await wallet.populateTransaction({
      to: await writer.getAddress(),
      data,
      gasLimit: GAS_LIMIT,
      nonce,
    });
    const raw = await wallet.signTransaction(populated);
    const hash = ethers.keccak256(raw);
    console.log(`    sending ${label} (nonce ${nonce}, tx ${hash})…`);
    let broadcastOk = false;
    try {
      await provider.broadcastTransaction(raw);
      broadcastOk = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/already known|already imported|already exists/i.test(message)) {
        broadcastOk = true;
      } else {
        nonceRef.value = undefined;
        if (attempt === 2) throw error;
        console.log(`    ${label} broadcast failed (${message}); refreshing nonce and retrying…`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        continue;
      }
    }
    if (!broadcastOk) continue;
    let receipt = null;
    for (let waitAttempt = 0; waitAttempt < 4 && receipt === null; waitAttempt += 1) {
      try {
        receipt = await provider.waitForTransaction(hash, 1, 60000);
      } catch (error) {
        console.log(`    ${label} wait failed (${error instanceof Error ? error.message : String(error)}); still waiting for ${hash}…`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
    if (!receipt) throw new Error(`${label} not confirmed after broadcast: ${hash}`);
    if (receipt.status !== 1) throw new Error(`${label} reverted in ${hash}`);
    nonceRef.value = nonce + 1;
    console.log(`    ${label} ok — block ${receipt.blockNumber} tx ${hash}`);
    return;
  }
}
async function processChain(chain, keyInfo, execute) {
  const provider = new ethers.JsonRpcProvider(chain.rpc, chain.chainId, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== chain.chainId) fail(`${chain.name}: RPC chain ${net.chainId}, expected ${chain.chainId}`);
  const reader = new ethers.Contract(chain.escrow, ABI, provider);
  let state = await readState(reader, provider);
  console.log(`\n== ${chain.name} (${chain.chainId}) ${chain.escrow}`);
  console.log(`  admin ${state.admin} | roster (${state.roster.length}): ${state.roster.join(", ")}`);
  if (!same(state.admin, SUCCESSOR)) {
    throw new Error(`${chain.name}: admin is ${state.admin}, expected successor ${SUCCESSOR}`);
  }
  if (state.pending !== ZERO) {
    console.log(
      `  pending removal ${state.pending} at ${new Date(state.removalAt * 1000).toISOString()} (${
        state.removalAt <= state.now ? "MATURE" : `${Math.ceil((state.removalAt - state.now) / 3600)} h away`
      })`,
    );
  }

  const missingCanonical = CANONICAL.filter((j) => !state.roster.some((r) => same(r, j)));
  const seatedCompromised = COMPROMISED.filter((j) => state.roster.some((r) => same(r, j)));
  if (missingCanonical.length === 0 && seatedCompromised.length === 0 && state.pending === ZERO) {
    console.log("  already canonical — nothing to do");
    return { chain: chain.name, canonical: true, pendingUntil: null };
  }

  if (!execute) {
    console.log("  DRY RUN plan:");
    for (const j of missingCanonical) console.log(`    add canonical judge ${j} (immediate on live contract)`);
    if (state.pending !== ZERO) {
      if (!COMPROMISED.some((c) => same(c, state.pending))) {
        console.log(`    REFUSE removal work: pending removal ${state.pending} is not a compromised judge`);
      } else if (state.removalAt <= state.now) {
        console.log(`    accept mature removal of ${state.pending}, then propose next compromised judge if any`);
      } else {
        console.log(`    wait until ${new Date(state.removalAt * 1000).toISOString()} to accept removal of ${state.pending}`);
      }
    } else if (seatedCompromised.length > 0) {
      console.log(`    propose removal of ${seatedCompromised[0]} (48 h delay starts)`);
    }
    return { chain: chain.name, canonical: false, pendingUntil: null };
  }

  const wallet = new ethers.Wallet(keyInfo.key, provider);
  const writer = new ethers.Contract(chain.escrow, ABI, wallet);
  const nonceRef = { value: undefined };

  // 1) Add canonical judges first (immediate on the live contracts).
  for (const judge of missingCanonical) {
    if (await reader.verdictJudge(judge)) continue;
    await send(writer, provider, wallet, nonceRef, `setVerdictJudge(${judge}, true)`, "setVerdictJudge", judge, true);
  }
  state = await readState(reader, provider);
  if (CANONICAL.some((j) => !state.roster.some((r) => same(r, j)))) {
    throw new Error(`${chain.name}: canonical judge still missing after adds; refusing removals`);
  }

  // 2) Advance removals, one pending at a time per chain.
  if (state.pending !== ZERO) {
    if (!COMPROMISED.some((c) => same(c, state.pending))) {
      console.log(`  refusing to touch pending removal of non-compromised judge ${state.pending}`);
      return { chain: chain.name, canonical: false, pendingUntil: state.removalAt };
    }
    if (state.removalAt > state.now) {
      console.log(
        `  removal of ${state.pending} is pending until ${new Date(state.removalAt * 1000).toISOString()}; no transaction sent`,
      );
      return { chain: chain.name, canonical: false, pendingUntil: state.removalAt };
    }
    await send(writer, provider, wallet, nonceRef, "acceptJudgeRemoval()", "acceptJudgeRemoval");
    state = await readState(reader, provider);
  }

  // 3) Propose the next compromised removal only if it leaves >= 3 judges.
  while (state.pending === ZERO) {
    const stillThere = COMPROMISED.filter((j) => state.roster.some((r) => same(r, j)));
    if (stillThere.length === 0) break;
    if (state.roster.length - 1 < 3) {
      throw new Error(`${chain.name}: refusing removal — roster ${state.roster.length} would drop below 3`);
    }
    await send(writer, provider, wallet, nonceRef, `setVerdictJudge(${stillThere[0]}, false)`, "setVerdictJudge", stillThere[0], false);
    state = await readState(reader, provider);
    break; // one proposal per chain per run; the 48 h clock is now running
  }

  const final = await readState(reader, provider);
  console.log(`  final roster (${final.roster.length}): ${final.roster.join(", ")}`);
  if (final.pending !== ZERO) {
    console.log(
      `  pending removal ${final.pending}, legal at ${new Date(final.removalAt * 1000).toISOString()}`,
    );
  }
  const canonical =
    CANONICAL.every((j) => final.roster.some((r) => same(r, j))) &&
    COMPROMISED.every((j) => !final.roster.some((r) => same(r, j))) &&
    final.roster.length === CANONICAL.length;
  return { chain: chain.name, canonical, pendingUntil: final.pending !== ZERO ? final.removalAt : null };
}

async function main() {
  const execute = process.argv.includes("--execute");
  const keyDir = arg("--key-dir") || ".";
  const only = arg("--chain") !== null ? Number(arg("--chain")) : undefined;
  const chains = only === undefined ? CHAINS : CHAINS.filter((c) => c.chainId === only);
  if (chains.length === 0) fail(`no configured chain with id ${only}`);

  let keyInfo = null;
  if (execute) {
    keyInfo = discoverKey(keyDir, SUCCESSOR);
    console.log(`signer: ${keyInfo.address} (${keyInfo.file}) — escrow admin`);
  } else {
    console.log("DRY RUN — nothing sent; add --execute to write.");
  }

  const results = [];
  let failures = 0;
  for (const chain of chains) {
    try {
      results.push(await processChain(chain, keyInfo, execute));
    } catch (error) {
      failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`  ${chain.name}: FAILED — ${message}`);
      results.push({ chain: chain.name, canonical: false, pendingUntil: null, error: message });
    }
  }

  console.log("\n=== summary ===");
  let nextAt = null;
  for (const r of results) {
    console.log(`  ${r.chain.padEnd(16)} canonical=${r.canonical}${r.pendingUntil ? ` pending-removal-legal-at=${new Date(r.pendingUntil * 1000).toISOString()}` : ""}${r.error ? ` FAILED=${r.error}` : ""}`);
    if (r.pendingUntil && (nextAt === null || r.pendingUntil > nextAt)) nextAt = r.pendingUntil;
  }
  if (nextAt !== null) {
    console.log(`\nNext run (after ${new Date(nextAt * 1000).toISOString()}): node .\\fix-escrow-judges.cjs --key-dir . --execute`);
  } else if (results.length > 0 && results.every((r) => r.canonical)) {
    console.log("\nAll seven EscrowV2 rosters are now the canonical three judges.");
  }
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[fix-escrow-judges] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
