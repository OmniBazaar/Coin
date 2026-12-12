#!/usr/bin/env node
/**
 * attest-release.mjs — publish every component of one release to UpdateRegistry
 * in a single run, on the operator's key machine.
 *
 * Why this exists: a release is not one record. 1.0.18 needs ten of them —
 * wallet, wallet-edge, wallet-firefox, wallet-source, wallet-crx, mobile,
 * webapp, validator, service-node, listing-node — each with its own binaryHash,
 * each needing a fresh 2-of-3 signature set because publishing advances the
 * replay nonce. Done by hand that is twenty commands with twenty chances to
 * pair the wrong hash with the wrong component.
 *
 * This is orchestration only. It shells out to `publish-release-direct.mjs`
 * (same folder) for every signature and every transaction, so there is one
 * implementation of the signing scheme and one place where keys are handled.
 * Nothing here holds a key or builds calldata of its own.
 *
 * Usage (PowerShell or bash, from the folder holding the script and your keys):
 *
 *   node attest-release.mjs status --set releases/1.0.18.json
 *   node attest-release.mjs run    --set releases/1.0.18.json --key-dir . --execute
 *
 *   # without --execute it stops after the first simulated transaction, so the
 *   # whole set can be checked before anything is broadcast.
 *
 * Behaviour worth knowing:
 *   - A component already published at this version is SKIPPED, so re-running
 *     after a partial failure is safe.
 *   - Every component is simulated (eth_call) before it is sent.
 *   - The run aborts if a component cannot collect the threshold signatures or
 *     if no key in the folder holds DEFAULT_ADMIN.
 *   - Each component is read back off chain afterwards; the run exits non-zero
 *     if any published version or hash differs from the set.
 *
 * The set file is `{ version, components: [{ component, hash }] }`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const HERE = dirname(fileURLToPath(import.meta.url));
const SIGNER_SCRIPT_NAME = "publish-release-direct.mjs";
const SIGNER_SCRIPT_URL =
  "https://raw.githubusercontent.com/OmniBazaar/Coin/main/scripts/governance/publish-release-direct.mjs";
const RPC = process.env.OB_L1_RPC ?? "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const REGISTRY_FALLBACK = "0xd8E2a242dd344BE4A61c3DdD4332717766EB648B";

const ABI = [
  "function operationNonce() view returns (uint256)",
  "function signerThreshold() view returns (uint256)",
  "function getSigners() view returns (address[])",
  "function getLatestVersion(string component) view returns (string)",
  "function getRelease(string component, string version) view returns (tuple(uint256 publishedAt, bytes32 binaryHash, address publishedBy, bool revoked, string version_, string minimumVersion, string revokeReason, string changelogCID))",
];

/** Read `--flag value` from argv (no value when the next token is a flag). */
function arg(flag) {
  const i = process.argv.indexOf(flag);
  if (i === -1) return undefined;
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith("--") ? undefined : next;
}

function flag(name) {
  return process.argv.includes(`--${name}`);
}

/**
 * Locate `publish-release-direct.mjs`. It normally sits beside this file in the
 * repository, but the operator runs this from a key folder that holds only what
 * was downloaded — so look there first and say exactly what to fetch when it is
 * missing.
 */
function signerScript() {
  const explicit = arg("--signer");
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`--signer ${explicit} does not exist`);
    return resolve(explicit);
  }
  const candidates = [
    resolve(HERE, SIGNER_SCRIPT_NAME),
    resolve(process.cwd(), SIGNER_SCRIPT_NAME),
    resolve(HERE, "..", "Coin", "scripts", "governance", SIGNER_SCRIPT_NAME),
    resolve(process.cwd(), "..", "Coin", "scripts", "governance", SIGNER_SCRIPT_NAME),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) {
    throw new Error(
      `${SIGNER_SCRIPT_NAME} is not next to this script or in the folder you ran it from.\n` +
        `Download it into this folder with:\n\n` +
        `  curl.exe -fsSL -o ${SIGNER_SCRIPT_NAME} ${SIGNER_SCRIPT_URL}\n\n` +
        `or point at it with --signer <path>. Nothing was signed or sent.`,
    );
  }
  return found;
}

function registryAddress() {
  const fromEnv = process.env.OB_UPDATE_REGISTRY;
  if (fromEnv && /^0x[0-9a-fA-F]{40}$/.test(fromEnv)) return fromEnv;
  const file =
    process.env.OB_DEPLOYMENT_FILE ??
    resolve(HERE, "..", "..", "deployments", "mainnet.json");
  if (existsSync(file)) {
    try {
      const addr = JSON.parse(readFileSync(file, "utf8"))?.contracts?.UpdateRegistry;
      if (typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr)) return addr;
    } catch {
      // fall through to the pinned address
    }
  }
  return REGISTRY_FALLBACK;
}

function readSet(file) {
  if (!file) throw new Error("pass --set <path to the release set JSON>");
  const set = JSON.parse(readFileSync(file, "utf8"));
  if (typeof set.version !== "string" || !Array.isArray(set.components)) {
    throw new Error(`${file} must be { version, components: [{ component, hash }] }`);
  }
  for (const entry of set.components) {
    if (typeof entry.component !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(entry.hash ?? "")) {
      throw new Error(
        `${file}: "${entry.component}" needs a hash of 0x + 64 hex characters`,
      );
    }
    entry.hash = entry.hash.toLowerCase();
  }
  return set;
}

/** Resolved once per run, before any component is touched. */
let signerPath;

function direct(args) {
  try {
    return execFileSync(process.execPath, [signerPath ?? signerScript(), ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    // Surface what the child printed. A bare "Command failed" hides the one
    // line that says why (a signature that does not recover, a simulation that
    // reverted, a key folder the script could not read).
    const stderr = err?.stderr ? String(err.stderr).trim() : "";
    const stdout = err?.stdout ? String(err.stdout).trim() : "";
    throw new Error(
      `publish-release-direct.mjs ${args[0]} failed:\n${stderr || stdout || err?.message || String(err)}`,
    );
  }
}

async function connect() {
  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CHAIN_ID) {
    throw new Error(`wrong chain: expected ${CHAIN_ID}, got ${net.chainId}`);
  }
  return provider;
}

/** Published versions/hashes already on chain for this release. */
async function inspect(registry, set) {
  const rows = [];
  for (const entry of set.components) {
    // `getRelease` reverts (ReleaseNotFound) until the version exists, so an
    // un-attested component is a caught revert, not a zero-valued record.
    let rec;
    try {
      rec = await registry.getRelease(entry.component, set.version);
    } catch {
      rec = undefined;
    }
    const published = rec !== undefined && Number(rec.publishedAt) !== 0;
    const hashMatches =
      published && rec.binaryHash.toLowerCase() === entry.hash.toLowerCase();
    rows.push({
      component: entry.component,
      hash: entry.hash,
      published,
      hashMatches,
      latest: await registry.getLatestVersion(entry.component),
    });
  }
  return rows;
}

function printStatus(rows, set) {
  console.log(`=== ${set.version}: ${rows.length} component(s) ===\n`);
  for (const row of rows) {
    const state = !row.published
      ? "NOT PUBLISHED"
      : row.hashMatches
        ? "published, hash matches"
        : "published with a DIFFERENT hash";
    console.log(
      `  ${row.component.padEnd(15)} ${state}\n` +
        `  ${" ".repeat(15)} hash ${row.hash}  (latest on chain: ${row.latest || "(none)"})`,
    );
  }
  const done = rows.filter((r) => r.hashMatches).length;
  console.log(`\n${done} of ${rows.length} already published with the set's hash.`);
}

async function main() {
  const command = process.argv[2] ?? "status";
  const set = readSet(arg("--set"));
  const provider = await connect();
  const registry = new ethers.Contract(registryAddress(), ABI, provider);
  const rows = await inspect(registry, set);

  if (command === "status") {
    printStatus(rows, set);
    return;
  }
  if (command !== "run") throw new Error(`unknown command "${command}" (use status or run)`);

  const keyDir = arg("--key-dir");
  if (!keyDir) throw new Error("pass --key-dir <the folder holding your .pk files>");
  const sigDir = arg("--sig-dir") ?? resolve(keyDir, "signatures");
  const execute = flag("execute");

  // Resolve the signing script before touching any component, so a missing
  // download fails on its own line instead of after a component header.
  signerPath = signerScript();

  const threshold = Number(await registry.signerThreshold());
  const nonceBefore = Number(await registry.operationNonce());
  console.log(
    `registry ${registryAddress()}  nonce ${nonceBefore}  threshold ${threshold}\n`,
  );

  const pending = rows.filter((r) => !r.hashMatches);
  if (pending.length === 0) {
    console.log("Every component of this release is already published. Nothing to do.");
    return;
  }

  for (const row of pending) {
    const already = row.published && !row.hashMatches;
    if (already) {
      throw new Error(
        `${row.component} ${set.version} is already published with a different hash. ` +
          "Publishing the same version again reverts (DuplicateVersion). Decide whether the " +
          "existing record is the right artifact before touching this component.",
      );
    }
    console.log(`\n─── ${row.component} ${set.version} ───`);
    const common = [
      "--component", row.component,
      "--version", set.version,
      "--hash", row.hash,
      "--key-dir", keyDir,
      "--sig-dir", sigDir,
    ];
    const signed = direct(["sign", ...common]);
    const written = /(\d+) of (\d+) required signatures/.exec(signed);
    console.log(signed.trim().split("\n").slice(-3).join("\n"));
    if (!written || Number(written[1]) < threshold) {
      throw new Error(
        `${row.component}: only ${written ? written[1] : 0} of ${threshold} signatures could be ` +
          "produced from this key folder. Stop here; nothing was broadcast for this component.",
      );
    }
    const simulated = direct(["publish", ...common]);
    console.log(simulated.trim().split("\n").slice(-3).join("\n"));
    if (!execute) {
      console.log("\nDry run: the first pending component simulated cleanly and --execute was not passed.");
      return;
    }
    const sent = direct(["publish", ...common, "--execute"]);
    const line = sent
      .trim()
      .split("\n")
      .filter((l) => /^(sent|confirmed):/.test(l.trim()))
      .join("  ");
    console.log(line || sent.trim().split("\n").slice(-4).join("\n"));
  }

  // Read every record back off chain. A run is only done when the chain agrees.
  const after = await inspect(registry, set);
  printStatus(after, set);
  const bad = after.filter((r) => !r.hashMatches);
  if (bad.length > 0) {
    throw new Error(
      `these components did not land as published with the set's hash: ${bad
        .map((b) => b.component)
        .join(", ")}`,
    );
  }
  console.log("\nAll components published and verified on chain.");
}

main().catch((err) => {
  console.error(`\nattest-release: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
