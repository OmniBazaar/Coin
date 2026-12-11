#!/usr/bin/env node
"use strict";
/**
 * Manifest provenance check (CSW 7, approved 2026-12-10).
 *
 * Two questions, both cheap and both answerable without a compiler or a chain:
 *
 *   1. Is every provenance block in the manifest WELL-FORMED? The eight fields
 *      are what make a deploy reproducible; a block that says
 *      `sourceCommit: "unknown"` is worse than no block, because it looks like
 *      evidence and proves nothing.
 *   2. Does every contract that a manifest-writing script deploys HAVE one?
 *      Today five entries predate this gate and are recorded, name AND address,
 *      in deployments/provenance-baseline.json; every contract added or moved
 *      from now on must carry its block.
 *
 * Usage
 *   node scripts/check-manifest-provenance.cjs                 # mainnet.json, gated
 *   node scripts/check-manifest-provenance.cjs other.json ...  # any manifest
 *   node scripts/check-manifest-provenance.cjs --require-all   # EVERY address needs
 *                                                              # provenance (the CSW's
 *                                                              # final rule; red today
 *                                                              # for the ~120 addresses
 *                                                              # written by other scripts)
 *   node scripts/check-manifest-provenance.cjs --strict        # ignore the baseline
 *   node scripts/check-manifest-provenance.cjs --verbose       # list every unprovenanced
 *                                                              # address, not just the count
 *
 * Exit 0 = clean. Exit 1 = at least one problem, printed with the exact key.
 * No dependencies: it loads only the provenance module's validation helpers
 * (which pull no third-party package at require time), so CI needs no install.
 */

const fs = require("node:fs");
const path = require("node:path");
const { REQUIRED_FIELDS, validateProvenance } = require("./lib/provenance.cjs");

const COIN_ROOT = path.join(__dirname, "..");
const DEFAULT_MANIFEST = path.join(COIN_ROOT, "deployments", "mainnet.json");
const DEFAULT_BASELINE = path.join(COIN_ROOT, "deployments", "provenance-baseline.json");

/**
 * Contracts this repository deploys through a manifest-writing script. Each one
 * must carry `<Name>Provenance`. Keep this list in step with the scripts:
 * deploy-escrowv2.cjs, finish-escrowv2.cjs, deploy-arbitration-panel.cjs and
 * scripts/lib/perps-v2-deploy.cjs.
 */
const KNOWN_DEPLOYED = Object.freeze([
  "EscrowV2",
  "EscrowFeeRouter",
  "EscrowSignatureLib",
  "OmniArbitration",
  "OmniArbitrationImplementation",
  "PerpetualSettlementV2",
]);

/** Provenance keys are the contract name plus this suffix. */
const SUFFIX = "Provenance";

const isAddress = (value) => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);

function parseArgs(argv) {
  const out = { manifests: [], strict: false, requireAll: false, verbose: false, baseline: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict") out.strict = true;
    else if (arg === "--require-all") out.requireAll = true;
    else if (arg === "--verbose") out.verbose = true;
    else if (arg === "--baseline") {
      out.baseline = path.resolve(argv[i + 1] || "");
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option ${arg}`);
    } else out.manifests.push(path.resolve(arg));
  }
  if (out.manifests.length === 0) out.manifests.push(DEFAULT_MANIFEST);
  if (out.baseline === null && !out.strict && fs.existsSync(DEFAULT_BASELINE)) {
    out.baseline = DEFAULT_BASELINE;
  }
  return out;
}

/** Read the baseline exception list, or an empty one.
 *
 * Shape: { pendingProvenance: { "<manifest file>": { "<name>": "<address>" } } }.
 * The manifest name is part of the key because one contract name has a different
 * address on every chain, and a mainnet exemption must never cover a Polygon
 * deploy.
 */
function readBaseline(file) {
  const empty = { file: null, byManifest: new Map() };
  if (!file) return empty;
  if (!fs.existsSync(file)) throw new Error(`baseline file not found: ${file}`);
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  const entries = doc.pendingProvenance;
  if (entries === undefined) return { file, byManifest: new Map() };
  if (entries === null || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error(
      `baseline ${file}: pendingProvenance must be an object of ` +
        `{ manifest file: { contract name: address } }`,
    );
  }
  const byManifest = new Map();
  for (const [manifestName, perContract] of Object.entries(entries)) {
    if (!perContract || typeof perContract !== "object" || Array.isArray(perContract)) {
      throw new Error(`baseline ${file}: pendingProvenance["${manifestName}"] must be an object`);
    }
    const names = new Map();
    for (const [name, address] of Object.entries(perContract)) {
      if (typeof address !== "string" || !isAddress(address)) {
        throw new Error(
          `baseline ${file}: pendingProvenance["${manifestName}"].${name} is not an address`,
        );
      }
      names.set(name, address.toLowerCase());
    }
    byManifest.set(manifestName, names);
  }
  return { file, byManifest };
}

/**
 * Check one manifest. Returns { problems, notes, counts } — never throws for
 * content problems, so a single run reports everything.
 */
function checkManifest(manifestPath, baseline, options) {
  const problems = [];
  const notes = [];
  const counts = { blocks: 0, covered: 0, unprovenanced: 0 };
  const bare = [];
  const base = path.basename(manifestPath);
  const grandfatheredForManifest = baseline.byManifest.get(base) || new Map();

  if (!fs.existsSync(manifestPath)) {
    problems.push(`${manifestPath}: file not found`);
    return { problems, notes, counts, bare };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    problems.push(`${manifestPath}: not valid JSON (${err.message})`);
    return { problems, notes, counts, bare };
  }
  const contracts = manifest && manifest.contracts;
  if (!contracts || typeof contracts !== "object") {
    problems.push(`${manifestPath}: no "contracts" object`);
    return { problems, notes, counts, bare };
  }

  // 1. Every block that IS present must be well-formed.
  const blocks = new Map();
  for (const [key, value] of Object.entries(contracts)) {
    if (!key.endsWith(SUFFIX) || value === null || typeof value !== "object") continue;
    counts.blocks += 1;
    blocks.set(key, value);
    for (const problem of validateProvenance(value, key)) {
      problems.push(`${path.basename(manifestPath)} contracts.${problem}`);
    }
    // `contract` and `bytecodeSource` are additive audit fields; when present
    // they must still be sane, or the block is only pretending to be provenance.
    if (value.contract !== undefined && typeof value.contract !== "string") {
      problems.push(`${path.basename(manifestPath)} contracts.${key}: contract is not a string`);
    }
    if (
      value.bytecodeSource !== undefined &&
      !["chain", "artifact", "artifact-unlinked"].includes(value.bytecodeSource)
    ) {
      problems.push(
        `${path.basename(manifestPath)} contracts.${key}: bytecodeSource ` +
          `${JSON.stringify(value.bytecodeSource)} is not chain/artifact/artifact-unlinked`,
      );
    }
    if (value.bytecodeSource === "artifact-unlinked") {
      problems.push(
        `${path.basename(manifestPath)} contracts.${key}: bytecodeSource is ` +
          `"artifact-unlinked" — the recorded hash is over placeholder bytecode, not deployed code`,
      );
    }
  }

  // 2. Every contract we deploy must have one. `--require-all` widens this to
  // every address in the manifest (the CSW's final rule, once the scripts this
  // change did not touch start recording provenance too).
  for (const [name, address] of Object.entries(contracts)) {
    if (name.endsWith(SUFFIX)) continue;
    if (!isAddress(address)) continue; // escrowV2Superseded-style nested records
    const known = KNOWN_DEPLOYED.includes(name);
    if (!known && !options.requireAll) continue;

    const blockKey = `${name}${SUFFIX}`;
    if (blocks.has(blockKey)) {
      counts.covered += 1;
      if (grandfatheredForManifest.has(name)) {
        notes.push(
          `${base} ${name} now has provenance — remove it from ${path.basename(baseline.file)}`,
        );
      }
      continue;
    }

    counts.unprovenanced += 1;
    bare.push(name);
    const grandfathered = grandfatheredForManifest.get(name);
    if (grandfathered !== undefined && grandfathered === address.toLowerCase()) {
      if (known) {
        notes.push(
          `${base} ${name}: grandfathered by ${path.basename(baseline.file)} (no provenance yet)`,
        );
      }
      continue;
    }
    if (grandfathered !== undefined) {
      problems.push(
        `${path.basename(manifestPath)} contracts.${name}: address changed from ` +
          `${grandfathered} to ${address} but no ${blockKey} block was recorded — a ` +
          `re-deploy must not inherit an old exemption`,
      );
      continue;
    }
    problems.push(
      `${path.basename(manifestPath)} contracts.${name} (${address}): no ${blockKey} block — ` +
        `the address cannot be tied to a build`,
    );
  }

  for (const key of Object.keys(blocks)) {
    const name = key.slice(0, -SUFFIX.length);
    if (!KNOWN_DEPLOYED.includes(name) && !(name in contracts)) {
      notes.push(`${key}: describes ${name}, which this manifest does not list`);
    }
  }

  return { problems, notes, counts, bare };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const baseline = readBaseline(options.baseline);

  const allProblems = [];
  let blocks = 0;
  let covered = 0;
  let unprovenanced = 0;

  for (const manifestPath of options.manifests) {
    const result = checkManifest(manifestPath, baseline, options);
    allProblems.push(...result.problems);
    blocks += result.counts.blocks;
    covered += result.counts.covered;
    unprovenanced += result.counts.unprovenanced;
    for (const note of result.notes) console.log(`  note: ${note}`);
    console.log(
      `${path.basename(manifestPath)}: ${result.counts.blocks} provenance block(s) well-formed, ` +
        `${result.counts.covered} address(es) with provenance, ` +
        `${result.counts.unprovenanced} without` +
        (options.verbose && result.bare.length > 0
          ? `:\n    ${result.bare.sort().join("\n    ")}`
          : ""),
    );
    if (!options.requireAll && result.counts.unprovenanced > result.counts.covered) {
      console.log(
        "  (run with --require-all to fail on addresses written by scripts that do not " +
          "record provenance yet)",
      );
    }
  }

  for (const problem of allProblems) console.error(`  FAIL ${problem}`);

  console.log(
    `\nrequired fields: ${REQUIRED_FIELDS.join(", ")}` +
      (baseline.file
        ? `\nbaseline: ${path.relative(COIN_ROOT, baseline.file)}`
        : "\nbaseline: none (strict)") +
      `\nmode: ${options.requireAll ? "every address must have provenance" : "known deployed contracts must have provenance"}`,
  );

  if (allProblems.length > 0) {
    console.error(`\nFAILED: ${allProblems.length} provenance problem(s) in ${blocks} block(s).`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `\nOK: ${blocks} provenance block(s) well-formed; ${covered} address(es) tied to a build.`,
  );
}

try {
  main();
} catch (err) {
  console.error(`check-manifest-provenance: ${err.message}`);
  process.exitCode = 1;
}
