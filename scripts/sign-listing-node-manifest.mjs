#!/usr/bin/env node
/**
 * Sign a listing-node per-platform artifact manifest with the publisher key.
 *
 * The node's `verify --archive` (macOS/Windows) and macOS self-update verify the
 * exact UTF-8 text of `listing-node-artifacts.json` with EIP-191 personal_sign and
 * require the recovered signer to equal the on-chain `publishedBy` address for the
 * `listing-node` release. This script finds that key by DERIVED ADDRESS in a folder
 * of private-key files (never by file name), signs the exact manifest text, writes
 * `<manifest>.sig`, and verifies its own output. The private key is never printed,
 * logged, or passed on the command line.
 *
 * The key folder on the publisher laptop is `C:\Users\rickc\ob-keys`, which also has
 * `ethers` installed. Nothing here broadcasts a transaction.
 *
 * Usage:
 *   node sign-listing-node-manifest.mjs \
 *     --manifest listing-node-artifacts.json \
 *     --key-dir C:\Users\rickc\ob-keys
 *
 * Optional:
 *   --expected-address 0x...   signer address (default: on-chain publishedBy for
 *                               this manifest version, or latest listing-node)
 *   --out <path>               signature output path (default: <manifest>.sig)
 *   --rpc <url>                OmniCoin RPC (default: https://rpc.omnicoin.net)
 *   --registry <0x...>         UpdateRegistry address (default pinned)
 *
 * Exit codes: 0 success, 1 failure, 2 bad usage.
 */
import { createHash } from "node:crypto";
import {
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ethers } from "ethers";

const DEFAULT_RPC = process.env.OB_L1_RPC ?? "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_REGISTRY = "0xd8E2a242dd344BE4A61c3DdD4332717766EB648B";
const REGISTRY_ABI = [
  "function getLatestVersion(string component) view returns (string)",
  "function getRelease(string component, string version) view returns (tuple(uint256 publishedAt, bytes32 binaryHash, address publishedBy, bool revoked, string version_, string minimumVersion, string revokeReason, string changelogCID))",
];

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const value = process.argv[i + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}
function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}
function same(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/**
 * Parse a file's contents as a 32-byte hex private key. Returns null for any
 * non-key file (README, certificate, encrypted blob, etc.).
 */
function parseKeyText(raw) {
  let s = String(raw).trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  if (!s.startsWith("0x")) s = `0x${s}`;
  return /^0x[0-9a-fA-F]{64}$/.test(s) ? s : null;
}

/** Every parseable private key in a directory, keyed by derived address only. */
function scanKeyDir(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(dir, entry.name);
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
    if (!key) continue;
    try {
      found.push({ path, address: new ethers.Wallet(key).address });
    } catch {
      // Not a valid secp256k1 key; ignore.
    }
  }
  return found;
}

async function onChainPublisher(version, rpcUrl, registryAddress) {
  const provider = new ethers.JsonRpcProvider(rpcUrl, CHAIN_ID, {
    staticNetwork: true,
  });
  try {
    const registry = new ethers.Contract(registryAddress, REGISTRY_ABI, provider);
    try {
      const rec = await registry.getRelease("listing-node", version);
      const address = ethers.getAddress(rec.publishedBy);
      if (!/^0x0{40}$/i.test(address)) return address;
    } catch {
      // This version is not published yet; use the latest listing-node publisher.
    }
    const latest = await registry.getLatestVersion("listing-node");
    if (!latest) throw new Error("no listing-node release exists on chain");
    const rec = await registry.getRelease("listing-node", latest);
    return ethers.getAddress(rec.publishedBy);
  } finally {
    provider.destroy();
  }
}

async function main() {
  const manifestPath = arg("manifest");
  const keyDir = arg("key-dir");
  if (!manifestPath) fail("missing --manifest <path>", 2);
  if (!keyDir) fail("missing --key-dir <folder>", 2);
  const manifestAbs = resolve(manifestPath);
  const keyDirAbs = resolve(keyDir);
  let manifestText;
  try {
    manifestText = readFileSync(manifestAbs, "utf8");
  } catch (error) {
    fail(`Could not read manifest ${manifestAbs}: ${error.message}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    fail(`Manifest ${manifestAbs} is not valid JSON: ${error.message}`);
  }
  if (typeof manifest.version !== "string" || manifest.version === "") {
    fail("Manifest has no version string.");
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    fail("Manifest has no artifacts array.");
  }

  let expected = arg("expected-address");
  if (!expected) {
    try {
      expected = await onChainPublisher(
        manifest.version,
        arg("rpc") ?? DEFAULT_RPC,
        arg("registry") ?? DEFAULT_REGISTRY,
      );
    } catch (error) {
      fail(
        `Could not read the on-chain listing-node publisher: ${error.message}. ` +
          `Pass --expected-address <on-chain publishedBy> or check the RPC connection.`,
      );
    }
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(expected)) {
    fail(`Expected publisher is not an address: ${expected}`);
  }

  let keys;
  try {
    keys = scanKeyDir(keyDirAbs);
  } catch (error) {
    fail(`Could not read key folder ${keyDirAbs}: ${error.message}`);
  }
  const matches = keys.filter((entry) => same(entry.address, expected));
  if (matches.length === 0) {
    fail(
      `No key in ${keyDirAbs} derives to the expected publisher ${ethers.getAddress(expected)}. ` +
        `Nothing was signed.`,
    );
  }
  if (matches.length > 1) {
    fail(
      `More than one key in ${keyDirAbs} derives to ${ethers.getAddress(expected)}. ` +
        `Refusing to guess; nothing was signed.`,
    );
  }

  const wallet = new ethers.Wallet(
    parseKeyText(readFileSync(matches[0].path, "utf8")),
  );
  if (!same(wallet.address, expected)) fail("Derived address changed; nothing signed.");
  const signature = await wallet.signMessage(manifestText);
  const recovered = ethers.verifyMessage(manifestText, signature);
  if (!same(recovered, wallet.address)) {
    fail("Self-check failed: signature does not recover to the selected publisher key.");
  }
  const outPath = arg("out") ?? `${manifestAbs}.sig`;
  writeFileSync(outPath, `${signature}\n`, "utf8");
  const manifestDigest = createHash("sha256")
    .update(Buffer.from(manifestText, "utf8"))
    .digest("hex");
  process.stdout.write(
    JSON.stringify(
      {
        manifest: manifestAbs,
        manifestSha256: manifestDigest,
        version: manifest.version,
        signer: wallet.address,
        signatureFile: resolve(outPath),
        verified: true,
      },
      null,
      2,
    ) + "\n",
  );
}

main().catch((error) => fail(error?.stack ?? String(error)));
