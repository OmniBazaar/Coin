#!/usr/bin/env node
/**
 * Build `scripts/lib/perps-v2-artifacts.json` — the self-contained bundle that
 * lets the founder run the perps deploy on a machine with Node and `ethers`
 * only (no repository, no Hardhat, no compile step).
 *
 * WHY THIS EXISTS
 * The founder's signing workstation has Node plus an installed `ethers` in
 * `C:\Users\rickc\ob-keys` and no checkout of this repository (the same reason
 * `deploy-safe.cjs` carries its own artifact bundle). `deploy-perps-v2.cjs`
 * otherwise requires `hardhat`, `artifacts/`, and a sibling `Validator/` tree to
 * read the two addresses. This generator freezes the exact bytecode, ABI, link
 * references and static provenance fields so the shim
 * (`scripts/lib/hre-standalone.cjs`) can serve them to the unchanged deploy
 * logic.
 *
 * WHAT IT RECORDS
 *   - creation and runtime bytecode of PerpetualAccounting (the linked library),
 *     PerpetualSettlement (the implementation, with the library placeholder) and
 *     ERC1967Proxy (the proxy);
 *   - each artifact's ABI plus `linkReferences` (offset-based, so linking is
 *     exact rather than a string replace);
 *   - keccak256 of every creation bytecode, so a truncated or edited bundle is
 *     refused instead of deployed;
 *   - the STATIC provenance fields (commit, solc, optimizer, evmVersion,
 *     bytecode hash). The runtime keccak is deliberately NOT recorded here: the
 *     implementation embeds the library address, which is chosen at deploy time,
 *     so the deploy computes the keccak from the chain after the transaction.
 *   - the two addresses the deploy script would otherwise read from the private
 *     Validator config, so no second repository is needed on the laptop.
 *
 * RUN (on a host that has this repository and compiled artifacts):
 *   node scripts/founder/build-perps-artifacts.cjs
 *
 * The output is committed to the PUBLIC Coin repository so the founder can
 * download it over HTTPS. It contains no key material and no secret.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const hre = require("hardhat");
const {
  buildProvenance,
  validateProvenance,
} = require("../lib/provenance.cjs");

const COIN_ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(COIN_ROOT, "scripts", "lib", "perps-v2-artifacts.json");
const INTEGRATION = path.join(
  COIN_ROOT, "..", "Validator", "src", "config", "omnicoin-integration.ts",
);

/** The three contracts the deploy needs, by Hardhat artifact name. */
const CONTRACTS = ["PerpetualAccounting", "PerpetualSettlement", "ERC1967Proxy"];

/**
 * Read one `Key: "0x..."` literal out of the Validator integration config.
 * @param source - The TypeScript source text.
 * @param key - The property name.
 * @returns The address literal.
 */
function readIntegrationAddress(source, key) {
  const match = source.match(new RegExp(`${key}\\s*:\\s*["'](0x[0-9a-fA-F]{40})["']`));
  if (match === null) throw new Error(`omnicoin-integration.ts has no ${key} address`);
  return match[1];
}

/**
 * Reduce a full provenance record to the fields that do not depend on the
 * deployed address, and assert the record is otherwise complete.
 * @param record - Output of buildProvenance for the unlinked artifact.
 * @returns The static subset.
 */
function staticProvenance(record) {
  const problems = validateProvenance(record);
  if (problems.length > 0) {
    throw new Error(`provenance is incomplete: ${problems.join("; ")}`);
  }
  return {
    sourceCommit: record.sourceCommit,
    solc: record.solc,
    optimizerRuns: record.optimizerRuns,
    viaIR: record.viaIR,
    evmVersion: record.evmVersion,
    bytecodeHash: record.bytecodeHash,
    contract: record.contract,
    buildInfo: record.buildInfo,
    artifactWrittenAt: record.artifactWrittenAt,
    headAtRecord: record.headAtRecord,
    workingTreeDirtyAtRecord: record.workingTreeDirtyAtRecord,
  };
}

/**
 * Strip solc's numeric type ids (e.g. `t_struct(Account)1234_storage` ->
 * `t_struct(Account)_storage`) so the layout hash is stable across compiles.
 * Primitive names like t_uint256 are left untouched.
 */
function normalizeTypeId(type) {
  return String(type).replace(/(t_(?:struct|enum|contract)\([^)]*\))\d+/g, "$1");
}

/**
 * Normalize a solc storageLayout to the invariants an upgrade must preserve:
 * slot/offset/label per variable and the member layout of every struct type.
 * AST node ids are dropped because they shift whenever source code elsewhere
 * changes even when the storage layout is identical.
 * @param layout - solc storageLayout object.
 * @returns Deterministic plain object.
 */
function normalizeStorageLayout(layout) {
  const storage = layout.storage.map((entry) => ({
    label: entry.label,
    slot: String(entry.slot),
    offset: Number(entry.offset),
    type: normalizeTypeId(entry.type),
  }));
  const types = {};
  for (const key of Object.keys(layout.types || {}).sort((a, b) =>
    normalizeTypeId(a).localeCompare(normalizeTypeId(b)),
  )) {
    const t = layout.types[key];
    const out = {
      encoding: t.encoding,
      label: t.label,
      numberOfBytes: t.numberOfBytes,
    };
    if (Array.isArray(t.members)) {
      out.members = t.members.map((m) => ({
        label: m.label,
        slot: String(m.slot),
        offset: Number(m.offset),
        type: normalizeTypeId(m.type),
      }));
    }
    types[normalizeTypeId(key)] = out;
  }
  return { storage, types };
}

/**
 * Find the solc storageLayout for a contract in artifacts/build-info.
 * @param sourceName - Contract source path key in build-info output.
 * @param contractName - Contract name.
 * @returns The storageLayout object, or null when absent.
 */
function findStorageLayout(sourceName, contractName) {
  const dir = path.join(COIN_ROOT, "artifacts", "build-info");
  const files = fs.readdirSync(dir)
    .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const f of files) {
    let info;
    try {
      info = JSON.parse(fs.readFileSync(path.join(dir, f.name), "utf8"));
    } catch {
      continue;
    }
    const contract = info.output?.contracts?.[sourceName]?.[contractName];
    if (contract?.storageLayout) return contract.storageLayout;
  }
  return null;
}

async function main() {
  const integrationSource = fs.readFileSync(INTEGRATION, "utf8");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(COIN_ROOT, "deployments", "mainnet.json"), "utf8"),
  );
  const bundle = {
    _format: "perps-v2-artifacts/1",
    generatedAt: new Date().toISOString(),
    chainId: 88008,
    note:
      "Generated by scripts/founder/build-perps-artifacts.cjs. Bytecode is frozen; " +
      "each creation bytecode carries its keccak so an edited bundle is refused.",
    integration: {
      OmniForwarder: readIntegrationAddress(integrationSource, "OmniForwarder"),
      PerpsCommitteeVerifier: readIntegrationAddress(integrationSource, "PerpsCommitteeVerifier"),
    },
    // Snapshot of the live manifest so the standalone path can validate the
    // trusted forwarder and read the live proxy without the repository.
    manifest,
    contracts: {},
  };

  for (const name of CONTRACTS) {
    const artifact = await hre.artifacts.readArtifact(name);
    const entry = {
      contractName: artifact.contractName,
      sourceName: artifact.sourceName,
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      deployedBytecode: artifact.deployedBytecode,
      linkReferences: artifact.linkReferences,
      deployedLinkReferences: artifact.deployedLinkReferences,
      // The creation bytecode contains a library placeholder, which is not a
      // valid hex value, so the integrity hash is over its UTF-8 text.
      creationKeccak: hre.ethers.keccak256(hre.ethers.toUtf8Bytes(artifact.bytecode)),
    };
    const layout = findStorageLayout(artifact.sourceName, artifact.contractName);
    if (layout !== null) {
      const normalized = normalizeStorageLayout(layout);
      entry.storageLayout = normalized;
      entry.storageLayoutKeccak = hre.ethers.keccak256(
        hre.ethers.toUtf8Bytes(JSON.stringify(normalized)),
      );
    }
    if (name === "PerpetualSettlement") {
      entry.provenanceTemplate = staticProvenance(
        await buildProvenance({ artifact, allowUnlinkedArtifact: true }),
      );
      if (layout === null) {
        throw new Error("PerpetualSettlement storageLayout not found in build-info");
      }
    }
    bundle.contracts[name] = entry;
  }

  fs.writeFileSync(OUT, `${JSON.stringify(bundle, null, 2)}\n`);

  const settlement = bundle.contracts.PerpetualSettlement;
  const size = (settlement.deployedBytecode.length - 2) / 2;
  console.log(`wrote ${OUT}`);
  console.log(`  settlement runtime: ${size} bytes of 24576 (EIP-170)`);
  console.log(`  settlement creation keccak: ${settlement.creationKeccak}`);
  console.log(`  forwarder: ${bundle.integration.OmniForwarder}`);
  console.log(`  verifier : ${bundle.integration.PerpsCommitteeVerifier}`);
  console.log(`  settlement storageLayout keccak: ${settlement.storageLayoutKeccak}`);
  console.log(
    `  provenance: commit ${settlement.provenanceTemplate.sourceCommit}, ` +
      `solc ${settlement.provenanceTemplate.solc}, ` +
      `dirty-at-build ${settlement.provenanceTemplate.workingTreeDirtyAtRecord}`,
  );
}

main().catch((error) => {
  console.error(`[perps-artifacts] FAILED: ${error.message}`);
  process.exitCode = 1;
});
