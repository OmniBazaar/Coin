#!/usr/bin/env node
/**
 * Read or update the OmniPriceOracle consensus parameters.
 *
 * WHY THIS EXISTS
 * `OmniPriceOracle.updateParameters(uint256 _minValidators,uint256
 * _consensusTolerance,uint256 _stalenessThreshold,uint256
 * _circuitBreakerThreshold)` is `onlyRole(DEFAULT_ADMIN_ROLE)`. The current
 * DEFAULT_ADMIN_ROLE holder is the governance timelock
 * (`0x4f78386cA05E333639151fe0508b21D893CaD222`), not the cold successor key.
 * This tool validates the bounds exactly as the contract does, prints the
 * before/after values, and either:
 *   - simulates and (with --broadcast) sends a direct transaction when the
 *     cold successor key holds DEFAULT_ADMIN_ROLE, or
 *   - routes the action through the existing governance proposal lifecycle
 *     (`propose-action.cjs`) when the timelock holds the role.
 *
 * It NEVER sets the circuit breaker to zero: an omitted parameter is passed
 * as 0, which the contract treats as "skip this field" — the breaker cannot
 * be disabled through updateParameters. The maximum breaker value is 2000 bps
 * (20%).
 *
 * USAGE (PowerShell on the signing laptop, from the install folder)
 *   node update-oracle-params.cjs --circuit-breaker 2000
 *   node update-oracle-params.cjs --circuit-breaker 2000 --governance drypropose
 *   node update-oracle-params.cjs --circuit-breaker 2000 --governance propose
 *   node update-oracle-params.cjs --circuit-breaker 2000 --governance vote --id N
 *   node update-oracle-params.cjs --circuit-breaker 2000 --governance queue --id N
 *   node update-oracle-params.cjs --circuit-breaker 2000 --governance execute --id N
 *
 * Flags (all optional; omit a flag to leave that parameter unchanged):
 *   --min-validators N       5..50 and >= minimumSources
 *   --consensus-tolerance N  1..500 bps
 *   --staleness N            300..86400 seconds
 *   --circuit-breaker N      1..2000 bps (20% max)
 *   --proxy ADDRESS          override the oracle proxy
 *   --admin ADDRESS          override the expected direct signer
 *   --key-folder PATH        folder containing key files (direct signer or treasury)
 *   --broadcast              send a direct transaction when the direct signer is admin
 *   --governance CMD         status | drypropose | propose | vote | queue | execute
 *   --id N                   proposal id for vote/queue/execute
 *
 * Read-only unless --broadcast (direct admin) or --governance propose/vote/
 * queue/execute is passed. Keys are found by derived address and never printed.
 *
 * @file update-oracle-params.cjs
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ethers } = require("ethers");

const RPC = process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const DEFAULT_PROXY = "0xB4Fc75e626f39a86E4BB023bC6f654964f354c3e";
const DEFAULT_ADMIN = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const GAS_PRICE = 100n;
const DEFAULT_KEY_FOLDER = process.env.OB_KEY_FOLDER
  || path.join(process.env.USERPROFILE || os.homedir(), "ob-keys");

const MIN_VALIDATORS_FLOOR = 5;
const MAX_SUBMISSIONS_PER_ROUND = 50;
const MAX_CONSENSUS_TOLERANCE = 500;
const MIN_STALENESS = 300;
const MAX_STALENESS = 86_400;
const MAX_CIRCUIT_BREAKER = 2000;

const ORACLE_ABI = [
  "function minValidators() view returns (uint256)",
  "function consensusTolerance() view returns (uint256)",
  "function stalenessThreshold() view returns (uint256)",
  "function circuitBreakerThreshold() view returns (uint256)",
  "function minimumSources() view returns (uint256)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function updateParameters(uint256,uint256,uint256,uint256)",
];

/**
 * Read `--flag value` from argv.
 * @param flag - Flag name including the dashes.
 * @returns The value, or null.
 */
function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}

/**
 * Read a boolean flag.
 * @param flag - Flag name including the dashes.
 * @returns True when present.
 */
function has(flag) {
  return process.argv.includes(flag);
}

/**
 * Parse an optional integer flag. Returns 0 (contract "skip") when absent.
 * @param flag - Flag name.
 * @param label - Human label for error messages.
 * @returns The value or 0.
 */
function optionalInt(flag, label) {
  const raw = arg(flag);
  if (raw === null) return 0;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${label} must be a non-negative integer (got "${raw}")`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${label} is too large`);
  }
  return n;
}

/**
 * Find the key file whose derived address matches `expected`.
 * Prints file names and derived addresses only, never the key material.
 * @param folder - Directory holding candidate key files.
 * @param expected - Address that must sign.
 * @returns The 64-hex key without 0x.
 */
function discoverKey(folder, expected) {
  if (!fs.existsSync(folder)) {
    throw new Error(`key folder does not exist: ${folder} (pass --key-folder)`);
  }
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    let stat;
    try {
      stat = fs.statSync(path.join(folder, name));
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 4096) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext !== ".pk" && ext !== ".key" && ext !== ".txt" && ext !== "") continue;
    let raw;
    try {
      raw = fs.readFileSync(path.join(folder, name), "utf8").trim();
    } catch {
      continue;
    }
    const hex = raw.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) continue;
    try {
      found.push({ file: name, address: ethers.computeAddress(`0x${hex}`), hex });
    } catch {
      /* not a key */
    }
  }
  const match = found.find((c) => c.address.toLowerCase() === expected.toLowerCase());
  if (match === undefined) {
    console.log(`No file in ${folder} derives ${expected}.`);
    for (const c of found) console.log(`  ${c.file}  ->  ${c.address}`);
    throw new Error("refusing to sign; nothing was sent");
  }
  console.log(`key file     : ${match.file} (derives ${expected})`);
  return match.hex;
}

/**
 * Validate requested parameters against the contract's own bounds.
 * @param provider - Ethers provider.
 * @param oracle - Oracle contract instance.
 * @param want - Requested values (0 = leave unchanged).
 * @returns The live values and the effective requested values.
 */
async function readAndValidate(provider, oracle, want) {
  const [current, minimumSources, adminRole] = await Promise.all([
    Promise.all([
      oracle.minValidators(),
      oracle.consensusTolerance(),
      oracle.stalenessThreshold(),
      oracle.circuitBreakerThreshold(),
    ]),
    oracle.minimumSources(),
    oracle.DEFAULT_ADMIN_ROLE(),
  ]);

  const [curMin, curTol, curStale, curBreaker] = current;
  const effMin = want.minValidators === 0 ? curMin : BigInt(want.minValidators);
  const effTol = want.consensusTolerance === 0 ? curTol : BigInt(want.consensusTolerance);
  const effStale = want.staleness === 0 ? curStale : BigInt(want.staleness);
  const effBreaker = want.circuitBreaker === 0 ? curBreaker : BigInt(want.circuitBreaker);

  if (want.minValidators !== 0) {
    if (want.minValidators < MIN_VALIDATORS_FLOOR || want.minValidators > MAX_SUBMISSIONS_PER_ROUND) {
      throw new Error(
        `minValidators must be between ${MIN_VALIDATORS_FLOOR} and ${MAX_SUBMISSIONS_PER_ROUND} (got ${want.minValidators})`,
      );
    }
    if (effMin < minimumSources) {
      throw new Error(`minValidators ${effMin} is below minimumSources ${minimumSources}`);
    }
  }
  if (want.consensusTolerance !== 0 && (want.consensusTolerance < 1 || want.consensusTolerance > MAX_CONSENSUS_TOLERANCE)) {
    throw new Error(`consensusTolerance must be 1..${MAX_CONSENSUS_TOLERANCE} bps (got ${want.consensusTolerance})`);
  }
  if (want.staleness !== 0 && (want.staleness < MIN_STALENESS || want.staleness > MAX_STALENESS)) {
    throw new Error(`stalenessThreshold must be ${MIN_STALENESS}..${MAX_STALENESS} seconds (got ${want.staleness})`);
  }
  if (want.circuitBreaker !== 0 && (want.circuitBreaker < 1 || want.circuitBreaker > MAX_CIRCUIT_BREAKER)) {
    throw new Error(`circuitBreakerThreshold must be 1..${MAX_CIRCUIT_BREAKER} bps (got ${want.circuitBreaker})`);
  }

  return {
    adminRole,
    minimumSources,
    current: {
      minValidators: curMin,
      consensusTolerance: curTol,
      stalenessThreshold: curStale,
      circuitBreakerThreshold: curBreaker,
    },
    effective: {
      minValidators: effMin,
      consensusTolerance: effTol,
      stalenessThreshold: effStale,
      circuitBreakerThreshold: effBreaker,
    },
    callArgs: [
      BigInt(want.minValidators),
      BigInt(want.consensusTolerance),
      BigInt(want.staleness),
      BigInt(want.circuitBreaker),
    ],
  };
}

/**
 * Print one before/after row.
 * @param label - Human label.
 * @param before - Current value.
 * @param after - Requested value.
 * @param format - Formatter.
 * @returns Formatted line.
 */
function row(label, before, after, format = String) {
  const changed = before === after;
  return `${label.padEnd(26)} ${format(before)}${changed ? "  (unchanged)" : `  -> ${format(after)}`}`;
}

async function main() {
  const proxy = ethers.getAddress(arg("--proxy") || DEFAULT_PROXY);
  const admin = ethers.getAddress(arg("--admin") || DEFAULT_ADMIN);
  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const broadcast = has("--broadcast");
  const governance = arg("--governance");

  const want = {
    minValidators: optionalInt("--min-validators", "minValidators"),
    consensusTolerance: optionalInt("--consensus-tolerance", "consensusTolerance"),
    staleness: optionalInt("--staleness", "stalenessThreshold"),
    circuitBreaker: optionalInt("--circuit-breaker", "circuitBreakerThreshold"),
  };

  const provider = new ethers.JsonRpcProvider(RPC, CHAIN_ID, { staticNetwork: true });
  if ((await provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) {
    throw new Error(`wrong chain, expected ${CHAIN_ID}`);
  }
  if ((await provider.getCode(proxy)) === "0x") {
    throw new Error(`no contract at ${proxy}`);
  }

  const oracle = new ethers.Contract(proxy, ORACLE_ABI, provider);
  const state = await readAndValidate(provider, oracle, want);

  console.log("=== OmniPriceOracle updateParameters ===");
  console.log(`chain        : ${CHAIN_ID}, block ${await provider.getBlockNumber()}`);
  console.log(`proxy        : ${proxy}`);
  console.log(`direct signer: ${admin} (DEFAULT_ADMIN_ROLE: ${await oracle.hasRole(state.adminRole, admin)})`);
  console.log(`timelock     : ${TIMELOCK} (DEFAULT_ADMIN_ROLE: ${await oracle.hasRole(state.adminRole, TIMELOCK)})`);
  console.log(`minimumSources: ${state.minimumSources}`);
  console.log("");
  console.log(row("minValidators", state.current.minValidators, state.effective.minValidators));
  console.log(row("consensusTolerance", state.current.consensusTolerance, state.effective.consensusTolerance, (v) => `${v} bps`));
  console.log(row("stalenessThreshold", state.current.stalenessThreshold, state.effective.stalenessThreshold, (v) => `${v} s`));
  console.log(row("circuitBreakerThreshold", state.current.circuitBreakerThreshold, state.effective.circuitBreakerThreshold, (v) => `${v} bps`));

  const unchanged = state.current.minValidators === state.effective.minValidators
    && state.current.consensusTolerance === state.effective.consensusTolerance
    && state.current.stalenessThreshold === state.effective.stalenessThreshold
    && state.current.circuitBreakerThreshold === state.effective.circuitBreakerThreshold;
  if (unchanged) {
    console.log("\nnothing to change: all requested values already match the live state");
    return;
  }

  const iface = new ethers.Interface(ORACLE_ABI);
  const data = iface.encodeFunctionData("updateParameters", state.callArgs);
  console.log("");
  console.log(`calldata     : ${data}`);

  const directAdmin = await oracle.hasRole(state.adminRole, admin);
  const timelockAdmin = await oracle.hasRole(state.adminRole, TIMELOCK);

  if (governance !== null) {
    if (!timelockAdmin) {
      throw new Error(`timelock ${TIMELOCK} does not hold DEFAULT_ADMIN_ROLE on ${proxy}; governance does not apply`);
    }
    const cmd = String(governance);
    if (!["status", "drypropose", "propose", "vote", "queue", "execute"].includes(cmd)) {
      throw new Error("--governance must be status | drypropose | propose | vote | queue | execute");
    }
    const description = arg("--description")
      || `Update OmniPriceOracle parameters to ${JSON.stringify({
        minValidators: state.effective.minValidators.toString(),
        consensusTolerance: state.effective.consensusTolerance.toString(),
        stalenessThreshold: state.effective.stalenessThreshold.toString(),
        circuitBreakerThreshold: state.effective.circuitBreakerThreshold.toString(),
      })} — the circuit breaker stays enabled (max 2000 bps).`;
    const script = path.join(__dirname, "propose-action.cjs");
    const forwarded = [
      script,
      cmd,
      "--target", proxy,
      "--calldata", data,
      "--description", description,
      "--key-folder", keyFolder,
    ];
    const id = arg("--id");
    if (id !== null) forwarded.push("--id", id);
    const res = spawnSync(process.execPath, forwarded, { stdio: "inherit" });
    process.exitCode = res.status === null ? 1 : res.status;
    return;
  }

  if (directAdmin) {
    // Simulate from the direct admin address; proves the bounds/role pass.
    await provider.call({ from: admin, to: proxy, data });
    console.log("dry run      : the proxy accepts updateParameters from the direct admin (eth_call ok)");
    if (state.effective.circuitBreakerThreshold === 0n) {
      throw new Error("refusing to leave the circuit breaker at zero");
    }
    if (!broadcast) {
      console.log("\nNo transaction sent. Re-run the same line with --broadcast to send it.");
      return;
    }
    const hex = discoverKey(keyFolder, admin);
    const signer = new ethers.Wallet(`0x${hex}`, provider);
    if (signer.address.toLowerCase() !== admin.toLowerCase()) {
      throw new Error("discovered key does not derive the admin; refusing to sign");
    }
    const tx = await signer.sendTransaction({
      to: proxy,
      data,
      gasLimit: 200_000n,
      maxFeePerGas: GAS_PRICE,
      maxPriorityFeePerGas: 1n,
    });
    console.log(`\nsent         : ${tx.hash} — waiting for the receipt…`);
    const receipt = await tx.wait(1);
    if (receipt.status !== 1) throw new Error(`updateParameters reverted in ${receipt.hash}`);
    const after = await Promise.all([
      oracle.minValidators(),
      oracle.consensusTolerance(),
      oracle.stalenessThreshold(),
      oracle.circuitBreakerThreshold(),
    ]);
    console.log(`confirmed    : block ${receipt.blockNumber}, tx ${receipt.hash}`);
    console.log(row("minValidators", state.effective.minValidators, after[0]));
    console.log(row("consensusTolerance", state.effective.consensusTolerance, after[1]));
    console.log(row("stalenessThreshold", state.effective.stalenessThreshold, after[2]));
    console.log(row("circuitBreakerThreshold", state.effective.circuitBreakerThreshold, after[3]));
    return;
  }

  if (timelockAdmin) {
    // Simulate the timelock call itself (the timelock is a contract; this
    // proves the encoded parameters satisfy the contract's own bounds).
    await provider.call({ from: TIMELOCK, to: proxy, data });
    console.log("dry run      : updateParameters succeeds from the timelock (eth_call ok)");
    console.log(`direct signer ${admin} does NOT hold DEFAULT_ADMIN_ROLE, so the cold successor key cannot sign this call.`);
    console.log("governance is required; the timelock is the admin.");
    console.log("");
    console.log("Next dry run (read-only):");
    console.log(`  node update-oracle-params.cjs ${process.argv.slice(2).filter((a) => !a.startsWith("--governance") && a !== "--broadcast").join(" ")} --governance drypropose`);
    console.log("Then create the proposal with --governance propose (uses the treasury key), then vote/queue/execute when the timeline allows.");
    if (broadcast) {
      throw new Error("refusing --broadcast: the direct signer is not admin; use --governance propose");
    }
    return;
  }

  throw new Error(
    `neither ${admin} nor timelock ${TIMELOCK} holds DEFAULT_ADMIN_ROLE on ${proxy}; find the role holder first`,
  );
}

main().catch((error) => {
  console.error(`[update-oracle-params] FAILED: ${error.message}`);
  process.exitCode = 1;
});
