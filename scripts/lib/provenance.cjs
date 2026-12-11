"use strict";
/**
 * Deploy provenance — WHICH BUILD an address in a deployment manifest came from
 * (CSW 7, approved 2026-12-10).
 *
 * Why this exists: `deployments/mainnet.json` used to record addresses and
 * nothing else. Verified source, optimizer setting, compiler version and the
 * exact runtime bytecode are what an auditor needs to reproduce a deploy; an
 * address alone cannot be re-derived and cannot be checked against a build.
 *
 * The one rule: NEVER GUESS. Every field comes from a file on disk, from git, or
 * from the chain. If any of them is unavailable the caller is refused before it
 * writes — a manifest entry with `sourceCommit: "unknown"` is worse than no
 * entry, because it looks like provenance and proves nothing.
 *
 * Sources of each field
 *   sourceCommit                 `git rev-parse HEAD` in the Coin repository
 *   solc / optimizerRuns /       artifacts/build-info/<id>.json, the compilation
 *   viaIR / evmVersion /         job that produced the artifact byte-for-byte
 *   bytecodeHash
 *   implementationBytecodeKeccak keccak256 of the deployed runtime code
 *                                (eth_getCode) — or of the artifact bytecode when
 *                                no address is available (dry runs only)
 *   deployedAt                   the moment the record is built, or the caller's
 *                                timestamp when it has a better one
 *
 * Usage (deploy script, after the contract has an address):
 *
 *   const { buildProvenance, formatProvenance } = require("./lib/provenance.cjs");
 *   const artifact = await hre.artifacts.readArtifact("EscrowV2");
 *   const provenance = await buildProvenance({
 *     artifact,
 *     deployedCode: await ethers.provider.getCode(address),
 *     provider: ethers.provider,
 *   });
 *   manifest.contracts.EscrowV2Provenance = provenance;   // throws before this if unknown
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

/** Repository root of the module that owns the artifacts and the manifests. */
const COIN_ROOT = path.join(__dirname, "..", "..");

/** Hardhat's compilation jobs, one JSON file per job. */
const BUILD_INFO_DIR = path.join(COIN_ROOT, "artifacts", "build-info");

/**
 * The fields every provenance block must carry. A block missing any of these is
 * not provenance; `validateProvenance()` reports exactly what is wrong so the
 * manifest checker and the writers use ONE definition.
 */
const REQUIRED_FIELDS = Object.freeze([
  "sourceCommit",
  "solc",
  "optimizerRuns",
  "viaIR",
  "evmVersion",
  "bytecodeHash",
  "implementationBytecodeKeccak",
  "deployedAt",
]);

/** Values solc accepts for `metadata.bytecodeHash`. */
const BYTECODE_HASH_VALUES = Object.freeze(["ipfs", "bzzr1", "none"]);

const GIT_SHA = /^[0-9a-f]{40}$/;
const KECCAK = /^0x[0-9a-f]{64}$/;
const SOLC_VERSION = /^\d+\.\d+\.\d+$/;

function fail(message) {
  throw new Error(`provenance: ${message}`);
}

/** Resolved build jobs, so three contracts in one deploy parse the tree once. */
const jobCache = new Map();

/** "does this build-info mention this source at all" answers, by file+source. */
const mentionsCache = new Map();

/**
 * Cheap pre-filter for a 128 MB build-info file: every key of `input.sources` is
 * written as `"<sourceName>": {`, so a raw byte search answers "is this file
 * even a candidate" without parsing it. A hit is always confirmed by the full
 * parse in `findBuildJob`.
 */
function mentionsSource(full, sourceName) {
  const key = `${full}|${sourceName}`;
  const cached = mentionsCache.get(key);
  if (cached !== undefined) return cached;
  const needle = Buffer.from(`"${sourceName}":`, "utf8");
  const found = fs.readFileSync(full).includes(needle);
  mentionsCache.set(key, found);
  return found;
}

/** Strip `0x` and lowercase; return "" when the value is not plain hex. */
function normalizeHex(value) {
  if (typeof value !== "string" || value === "") return "";
  const body = value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;
  return /^[0-9a-fA-F]*$/.test(body) ? body.toLowerCase() : "";
}

/**
 * Bytecode as solc and Hardhat write it, for COMPARISON only. Unlike
 * `normalizeHex` this tolerates library placeholders (`__$…$__`), which appear
 * identically on both sides when a contract links an external library.
 */
function normalizeForCompare(value) {
  if (typeof value !== "string" || value === "") return "";
  return (value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value)
    .trim()
    .toLowerCase();
}

/**
 * List the compilation jobs Hardhat wrote, refusing loudly when there are none.
 * @param {string} [dir] build-info directory (overridable for tests).
 * @returns {Array<{file: string, full: string}>}
 */
function listBuildInfoFiles(dir = BUILD_INFO_DIR) {
  if (!fs.existsSync(dir)) {
    fail(
      `no build-info directory at ${dir}. The compiler settings cannot be recovered ` +
        `without it — run \`npx hardhat compile\` and retry. Refusing to write a ` +
        `manifest entry whose build is unknown.`,
    );
  }
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (files.length === 0) {
    fail(
      `build-info directory ${dir} holds no compilation jobs. Run \`npx hardhat compile\` ` +
        `and retry — refusing to write a manifest entry whose build is unknown.`,
    );
  }
  return files.map((file) => ({ file, full: path.join(dir, file) }));
}

/**
 * Find the compilation job that produced this artifact.
 *
 * Matching is on the artifact's OWN bytecode, not just on the source file name:
 * a source may appear in several jobs (as a dependency of other contracts), and
 * only one of them actually emitted this artifact. A byte-for-byte match is what
 * makes the recorded settings the settings of the shipped code.
 *
 * Cost note: artifacts/build-info is ~500 MB here, and fully parsing it for
 * every contract would add ~7 s per provenance record to a deploy. Two caches
 * keep it to one cheap scan plus one parse per contract: a per-file "does this
 * file even mention the source" pre-filter (raw byte search, verified by the
 * parse when it hits) and the resolved answer per artifact bytecode.
 *
 * @param {object} artifact Hardhat artifact (`sourceName`, `contractName`, `deployedBytecode`).
 * @param {string} [dir] build-info directory (overridable for tests).
 * @returns {{file: string, job: object}}
 */
function findBuildJob(artifact, dir = BUILD_INFO_DIR) {
  const sourceName = artifact && artifact.sourceName;
  const contractName = artifact && artifact.contractName;
  if (!sourceName || !contractName) {
    fail(
      "the artifact has no sourceName/contractName. Pass the object from " +
        "`hre.artifacts.readArtifact(name)`, not a contract factory.",
    );
  }
  const artifactCode = normalizeForCompare(artifact.deployedBytecode);
  if (artifactCode === "") {
    fail(`the artifact for ${sourceName}:${contractName} carries no deployed bytecode`);
  }

  const cacheKey = [dir, sourceName, contractName, artifactCode.length, artifactCode.slice(0, 32), artifactCode.slice(-32)].join("|");
  if (jobCache.has(cacheKey)) return jobCache.get(cacheKey);

  // Only the validated settings are kept per candidate: a parsed 128 MB job is
  // hundreds of megabytes of JS objects, and three contracts in one deploy must
  // not hold three of them.
  const candidates = [];
  for (const { file, full } of listBuildInfoFiles(dir)) {
    if (!mentionsSource(full, sourceName)) continue;
    let job;
    try {
      job = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (err) {
      fail(`build-info ${file} is not readable JSON (${err.message})`);
    }
    const sources = job.input && job.input.sources;
    if (!sources || !sources[sourceName]) continue;
    const contracts = job.output && job.output.contracts && job.output.contracts[sourceName];
    if (!contracts || !contracts[contractName]) continue;
    const emitted = contracts[contractName].evm && contracts[contractName].evm.deployedBytecode;
    const emittedCode = normalizeForCompare(emitted && emitted.object);
    if (emittedCode !== artifactCode) continue;
    candidates.push({ file, settings: settingsOf(job, file) });
  }

  if (candidates.length === 0) {
    fail(
      `no compilation job in ${dir} produced the current artifact for ` +
        `${sourceName}:${contractName} byte-for-byte. The artifacts are stale — run ` +
        `\`npx hardhat compile\` and retry. Refusing to record settings from a ` +
        `different build than the one that will be deployed.`,
    );
  }

  // Identical bytecode from two jobs must also carry identical settings, or the
  // record would depend on which file happened to be read first.
  const first = JSON.stringify(candidates[0].settings);
  for (const candidate of candidates.slice(1)) {
    if (JSON.stringify(candidate.settings) !== first) {
      fail(
        `artifact ${sourceName}:${contractName} matches two compilation jobs with ` +
          `different compiler settings (${candidates.map((c) => c.file).join(", ")}). ` +
          `Refusing to pick one.`,
      );
    }
  }
  const chosen = { file: candidates[0].file, settings: candidates[0].settings };
  jobCache.set(cacheKey, chosen);
  return chosen;
}

/**
 * Extract and validate the compiler settings a provenance record must carry.
 * Defaults are recorded only where solc documents them (missing `viaIR` means
 * via-IR off; missing `metadata.bytecodeHash` means "ipfs"). `evmVersion` has no
 * version-independent default, so its absence is a refusal.
 *
 * @param {object} job Parsed build-info entry.
 * @param {string} file Build-info file name, for error messages.
 * @returns {{solc: string, optimizerRuns: number, viaIR: boolean, evmVersion: string, bytecodeHash: string}}
 */
function settingsOf(job, file) {
  const solc = job.solcVersion;
  if (typeof solc !== "string" || !SOLC_VERSION.test(solc)) {
    fail(`build-info ${file} records no usable solcVersion (${JSON.stringify(job.solcVersion)})`);
  }
  const settings = (job.input && job.input.settings) || {};

  const optimizer = settings.optimizer;
  if (!optimizer || optimizer.enabled !== true || !Number.isInteger(optimizer.runs)) {
    fail(
      `build-info ${file} has no usable optimizer setting ` +
        `(enabled=${JSON.stringify(optimizer && optimizer.enabled)}, ` +
        `runs=${JSON.stringify(optimizer && optimizer.runs)}). An unoptimized or ` +
        `unrecorded build cannot be reproduced from this record.`,
    );
  }

  if (typeof settings.evmVersion !== "string" || settings.evmVersion === "") {
    fail(
      `build-info ${file} does not record evmVersion, and solc's default depends on the ` +
        `compiler version. Refusing to guess.`,
    );
  }

  const viaIR = settings.viaIR === undefined ? false : settings.viaIR;
  if (typeof viaIR !== "boolean") {
    fail(`build-info ${file} records viaIR as ${JSON.stringify(settings.viaIR)}, not a boolean`);
  }

  const bytecodeHash =
    (settings.metadata && settings.metadata.bytecodeHash) || "ipfs";
  if (!BYTECODE_HASH_VALUES.includes(bytecodeHash)) {
    fail(
      `build-info ${file} records metadata.bytecodeHash ${JSON.stringify(bytecodeHash)}; ` +
        `expected one of ${BYTECODE_HASH_VALUES.join(", ")}`,
    );
  }

  return { solc, optimizerRuns: optimizer.runs, viaIR, evmVersion: settings.evmVersion, bytecodeHash };
}

/**
 * Read the commit the build came from: the commit that was HEAD when the
 * artifact file was written.
 *
 * Not the current HEAD — those differ as soon as anyone commits after a build,
 * and recording today's HEAD would claim the deployed bytecode came from code it
 * never saw. `git rev-list -1 --before=<artifact mtime>` answers "what was HEAD
 * then", which is the question an auditor is actually asking.
 *
 * A dirty build tree cannot be detected after the fact: the record says which
 * commit was HEAD at build time, and `workingTreeDirtyAtRecord` says whether the
 * tree had uncommitted changes when the record was written. Never "unknown".
 *
 * @param {object} artifact Hardhat artifact used to locate the artifact file.
 * @returns {{commit: string, head: string, dirty: boolean, builtAtMs: number}}
 */
function readSourceCommit(artifact) {
  const artifactFile = path.join(
    COIN_ROOT,
    "artifacts",
    artifact.sourceName,
    `${artifact.contractName}.json`,
  );
  let builtAtMs;
  try {
    builtAtMs = fs.statSync(artifactFile).mtimeMs;
  } catch {
    fail(
      `cannot find the artifact file ${artifactFile} to date the build. Without it the ` +
        `source commit cannot be established — refusing to record one that may be wrong.`,
    );
  }

  const run = (args) =>
    execFileSync("git", args, {
      cwd: COIN_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

  let head;
  try {
    head = run(["rev-parse", "HEAD"]).toLowerCase();
  } catch {
    fail(
      `cannot read the source commit from ${COIN_ROOT} (git rev-parse HEAD failed). ` +
        `Deploy from a git checkout, or the build cannot be tied to a commit.`,
    );
  }
  if (!GIT_SHA.test(head)) {
    fail(`git rev-parse HEAD returned "${head}", which is not a 40-character commit id`);
  }

  let commit;
  try {
    commit = run(["rev-list", "-1", `--before=${Math.ceil(builtAtMs / 1000)}`, "HEAD"]).toLowerCase();
  } catch (err) {
    fail(`git rev-list could not date the build from ${artifactFile} (${err.message})`);
  }
  if (!GIT_SHA.test(commit)) {
    fail(
      `no commit in this repository predates the artifact (written ` +
        `${new Date(builtAtMs).toISOString()}), so the build does not come from this ` +
        `checkout's history. Refusing to name a source commit that would be a guess.`,
    );
  }

  let dirty = false;
  try {
    dirty = run(["status", "--porcelain"]) !== "";
  } catch {
    // A tree we cannot inspect is reported as dirty rather than quietly as clean.
    dirty = true;
  }
  return { commit, head, dirty, builtAtMs };
}

/**
 * Resolve the runtime bytecode the keccak is taken over.
 *
 * Order: the caller's `deployedCode` (an eth_getCode result), then `address` +
 * `provider`, then the artifact. The artifact is only legitimate for a dry run:
 * for a library-linked contract it still contains `__$…$__` placeholders, whose
 * hash is not the hash of anything on chain.
 *
 * @returns {{code: string, source: "chain"|"artifact"|"artifact-unlinked"}}
 */
async function resolveDeployedCode({ artifact, deployedCode, provider, address }) {
  if (typeof deployedCode === "string" && deployedCode !== "") {
    const code = normalizeHex(deployedCode);
    if (code === "" || code.length <= 2) {
      fail(`deployedCode is not runtime bytecode (${JSON.stringify(String(deployedCode).slice(0, 24))})`);
    }
    return { code: `0x${code}`, source: "chain" };
  }
  if (address && provider) {
    const raw = await provider.getCode(address);
    const code = normalizeHex(raw);
    if (code === "" || code.length <= 2) {
      fail(
        `eth_getCode(${address}) returned no code. A deploy record can only carry the ` +
          `hash of the code that is actually on chain; refusing to substitute the artifact.`,
      );
    }
    return { code: `0x${code}`, source: "chain" };
  }

  const raw = artifact && artifact.deployedBytecode;
  const code = normalizeHex(raw);
  if (code === "") {
    const placeholders = typeof raw === "string" ? (raw.match(/__\$[0-9a-fA-F]{34}\$__/g) || []) : [];
    if (placeholders.length > 0) return { code: String(raw), source: "artifact-unlinked" };
    fail("the artifact carries no usable deployed bytecode to hash");
  }
  if (code.length <= 2) fail("the artifact carries no deployed bytecode to hash");
  return { code: `0x${code}`, source: "artifact" };
}

/** keccak256 over a hex string, without loading ethers until it is needed. */
function keccakOfHex(code) {
  const { keccak256 } = require("ethers");
  return keccak256(code).toLowerCase();
}

/**
 * keccak256 over unlinked artifact bytecode, which still contains `__$…$__`
 * library placeholders and is therefore not valid hex. The digest identifies
 * the build artifact; it is NOT the hash of any deployed contract, which is why
 * `bytecodeSource` travels with it.
 */
function keccakOfText(text) {
  const { keccak256, toUtf8Bytes } = require("ethers");
  return keccak256(toUtf8Bytes(text)).toLowerCase();
}

/**
 * Report every way a provenance block is malformed. Empty array means valid.
 * @param {unknown} block
 * @param {string} [label] prefix for each problem (e.g. the manifest key).
 * @returns {string[]}
 */
function validateProvenance(block, label = "") {
  const at = label ? `${label}: ` : "";
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return [`${at}provenance is not an object`];
  }
  const problems = [];
  for (const field of REQUIRED_FIELDS) {
    if (block[field] === undefined || block[field] === null || block[field] === "") {
      problems.push(`${at}missing ${field}`);
    }
  }
  if (typeof block.sourceCommit === "string" && !GIT_SHA.test(block.sourceCommit)) {
    problems.push(`${at}sourceCommit "${block.sourceCommit}" is not a 40-character git commit id`);
  }
  if (block.solc !== undefined && !SOLC_VERSION.test(String(block.solc))) {
    problems.push(`${at}solc "${block.solc}" is not a compiler version like 0.8.24`);
  }
  if (block.optimizerRuns !== undefined && !Number.isInteger(block.optimizerRuns)) {
    problems.push(`${at}optimizerRuns ${JSON.stringify(block.optimizerRuns)} is not an integer`);
  }
  if (block.viaIR !== undefined && typeof block.viaIR !== "boolean") {
    problems.push(`${at}viaIR ${JSON.stringify(block.viaIR)} is not a boolean`);
  }
  if (block.evmVersion !== undefined && typeof block.evmVersion !== "string") {
    problems.push(`${at}evmVersion ${JSON.stringify(block.evmVersion)} is not a string`);
  }
  if (block.bytecodeHash !== undefined && !BYTECODE_HASH_VALUES.includes(block.bytecodeHash)) {
    problems.push(
      `${at}bytecodeHash ${JSON.stringify(block.bytecodeHash)} is not one of ` +
        BYTECODE_HASH_VALUES.join("/"),
    );
  }
  if (
    block.implementationBytecodeKeccak !== undefined &&
    !KECCAK.test(String(block.implementationBytecodeKeccak))
  ) {
    problems.push(
      `${at}implementationBytecodeKeccak ${JSON.stringify(block.implementationBytecodeKeccak)} ` +
        `is not a 32-byte 0x-prefixed hash`,
    );
  }
  if (block.deployedAt !== undefined) {
    const when = Date.parse(String(block.deployedAt));
    if (Number.isNaN(when)) {
      problems.push(`${at}deployedAt ${JSON.stringify(block.deployedAt)} is not an ISO timestamp`);
    }
  }
  return problems;
}

/**
 * Build the provenance record for one deployment, or throw.
 *
 * @param {object} input
 * @param {object} input.artifact Hardhat artifact of the contract that was deployed.
 * @param {string} [input.deployedCode] eth_getCode result for the deployed address.
 * @param {object} [input.provider] Ethers provider, used only with `address`.
 * @param {string} [input.address] Deployed address, used only with `provider`.
 * @param {string} [input.deployedAt] ISO timestamp (defaults to now).
 * @param {boolean} [input.allowUnlinkedArtifact] Permit hashing an artifact that
 *   still contains library placeholders. Dry runs only — never a manifest write.
 * @param {string} [input.buildInfoDir] Override for tests.
 * @returns {Promise<Record<string, unknown>>}
 */
async function buildProvenance({
  artifact,
  deployedCode,
  provider,
  address,
  deployedAt,
  allowUnlinkedArtifact = false,
  buildInfoDir = BUILD_INFO_DIR,
} = {}) {
  if (!artifact || typeof artifact !== "object") {
    fail("buildProvenance needs the Hardhat artifact of the deployed contract");
  }

  const { file, settings } = findBuildJob(artifact, buildInfoDir);
  const { commit, head, dirty, builtAtMs } = readSourceCommit(artifact);
  const resolved = await resolveDeployedCode({ artifact, deployedCode, provider, address });

  if (resolved.source === "artifact-unlinked" && !allowUnlinkedArtifact) {
    fail(
      `${artifact.sourceName}:${artifact.contractName} still has library placeholders in its ` +
        `artifact bytecode, so its hash is not the hash of any deployed contract. Pass the ` +
        "deployed code (eth_getCode) — or `allowUnlinkedArtifact` for a dry run that writes nothing.",
    );
  }

  const when = deployedAt === undefined ? new Date().toISOString() : String(deployedAt);
  if (Number.isNaN(Date.parse(when))) fail(`deployedAt ${JSON.stringify(when)} is not an ISO timestamp`);

  const record = {
    sourceCommit: commit,
    solc: settings.solc,
    optimizerRuns: settings.optimizerRuns,
    viaIR: settings.viaIR,
    evmVersion: settings.evmVersion,
    bytecodeHash: settings.bytecodeHash,
    implementationBytecodeKeccak: /^0x[0-9a-f]*$/.test(resolved.code)
      ? keccakOfHex(resolved.code)
      : keccakOfText(resolved.code),
    deployedAt: when,
    // Additive audit fields (the eight above are the contract).
    contract: `${artifact.sourceName}:${artifact.contractName}`,
    buildInfo: file,
    artifactWrittenAt: new Date(builtAtMs).toISOString(),
    headAtRecord: head,
    workingTreeDirtyAtRecord: dirty,
    bytecodeSource: resolved.source,
  };

  const problems = validateProvenance(record);
  if (problems.length > 0) {
    fail(`refusing to return an incomplete record: ${problems.join("; ")}`);
  }
  return record;
}

/**
 * Render a provenance record for a terminal, one field per line.
 * @param {Record<string, unknown>} provenance
 * @returns {string}
 */
function formatProvenance(provenance) {
  const order = [
    ...REQUIRED_FIELDS,
    "contract",
    "buildInfo",
    "artifactWrittenAt",
    "headAtRecord",
    "workingTreeDirtyAtRecord",
    "bytecodeSource",
  ];
  const lines = [];
  for (const field of order) {
    if (provenance[field] === undefined) continue;
    lines.push(`  ${`${field}:`.padEnd(31)} ${String(provenance[field])}`);
  }
  for (const field of Object.keys(provenance)) {
    if (order.includes(field)) continue;
    lines.push(`  ${`${field}:`.padEnd(31)} ${JSON.stringify(provenance[field])}`);
  }
  return lines.join("\n");
}

module.exports = {
  REQUIRED_FIELDS,
  BYTECODE_HASH_VALUES,
  COIN_ROOT,
  BUILD_INFO_DIR,
  buildProvenance,
  findBuildJob,
  formatProvenance,
  listBuildInfoFiles,
  resolveDeployedCode,
  settingsOf,
  validateProvenance,
};
