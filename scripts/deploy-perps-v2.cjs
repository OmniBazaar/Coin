#!/usr/bin/env node
/**
 * Deploy the PerpetualSettlement REPLACEMENT (v2) as a fresh proxy (2026-12-08).
 *
 * WHY A FRESH PROXY: the live proxy `0x25d1DcA5…f5B5` runs an implementation
 * that credits a trader-signed `exitPrice` into withdrawable collateral (fork
 * PoC drained 999,999.99999 XOM with zero capital, `security/perps-poc.md`).
 * The fix is in HEAD, but the live contract has no ORACLE_ROLE /
 * LIQUIDATOR_ROLE / INSURANCE_MANAGER_ROLE holder and `pause()` is ADMIN_ROLE
 * only, so nobody can operate it. This deploys the fixed code as a new instance
 * with an operational PAUSER_ROLE and `admin` = the OmniTimelockController.
 *
 * INPUTS
 *   - collateral token, fee/margin parameters, insurance treasury, market list
 *     and committee verifier: read from the LIVE proxy on chain at run time
 *     (they are storage, not deploy arguments, and deployments/mainnet.json
 *     does not record them);
 *   - OmniForwarder + PerpsCommitteeVerifier: Validator/src/config/omnicoin-integration.ts;
 *   - admin: `--admin <address>`, default the successor deployer
 *     (0x68d002Bb…). The signing key MUST equal the admin: initialize makes the
 *     admin the only role grantor, so any other signer reverts after the proxy
 *     is already mined. `--admin <timelock>` is refused for that reason;
 *   - pauser: `--pauser <address>` (required) — instant pause only. Do NOT use
 *     0x60752E57…: its pauseContract() requires the target to be registered and
 *     that registration is onlyTimelock on a dead timelock. Use the guardian
 *     0xe33c9718767fe77C610Ad4F7DA29dA58Ca0a85Ee (registration is a routine
 *     48-hour governance action) or the PauseController;
 *   - unpauser: `--unpauser <address>` (required) — the ops Safe (2-of-3).
 *     Deploy grants UNPAUSER_ROLE right after the proxy is created; that account
 *     may only requestUnpause(), then unpause() after the 1-hour default delay;
 *   - ops admin: `--ops-admin <address>`, default the unpauser Safe. initialize
 *     grants it OPS_ADMIN_ROLE (admin of ORACLE/LIQUIDATOR) and
 *     INSURANCE_MANAGER_ROLE, so hot-key rotation is a routine ops action
 *     rather than a ~12-day timelock proposal, and the fund has an exit. The
 *     insurance role's admin stays DEFAULT_ADMIN_ROLE (the timelock), so
 *     governance can revoke a compromised Safe's withdrawal authority in one
 *     action without taking away normal day-to-day withdrawals.
 *
 * SAFETY
 *   - dry run by default: prints the plan and every value, sends nothing;
 *   - `--broadcast` is required to deploy anything;
 *   - on chain 88008 the signer must be the canonical deployer, and only then
 *     is a NEW manifest record written (PerpetualSettlementV2…). The existing
 *     PerpetualSettlement / PerpetualSettlementImplementation entries are never
 *     modified;
 *   - refuses if the implementation exceeds the 24,576-byte EIP-170 limit.
 *
 * T1 ECONOMICS (approved 2026-12-12)
 *   - `--taker-fee-bps <n>` overrides every market's taker fee (0..1000).
 *   - `--max-deviation-bps <n>` sets the submit deviation via setOracleParams
 *     during `--configure` (100..2000).
 *   - `--max-gap-bps <n>` is the largest gap the fund must survive (default
 *     2000 = 20%); `--configure` refuses to activate unless
 *     `insuranceFund.balance >= maxGapBps/10000 * sum(maxOpenInterest)`.
 *   - `--max-open-interest <wei>` and `--max-account-notional <wei>` replace
 *     the live per-position placeholder caps, so the book can be sized to the
 *     fund (`OI <= fund * 10000 / maxGapBps`). `--max-position-size <wei>` is
 *     optional; the three are reconciled to `OI >= size, account` because
 *     `configureMarket` reverts otherwise.
 *   - the deploy refuses a fee whose round trip (`2 * fee`) is below the
 *     deviation, because that leaves a risk-free one-step front-run. Pass
 *     `--allow-frontrun-exposure` only to record a deliberate exception.
 *
 * USAGE (plain node, because Hardhat 2's `run` task rejects script flags):
 *
 *   # dry run — reads only, needs no key
 *   node scripts/deploy-perps-v2.cjs --network mainnet \
 *     --pauser 0xe33c9718…85Ee --unpauser 0x<ops-safe> \
 *     --taker-fee-bps 55 --max-deviation-bps 100 [--initial-price 0x<median>]
 *
 *   # broadcast (the script discovers the successor key by derived address;
 *   # --key-folder defaults to C:\Users\rickc\ob-keys on Windows)
 *   node scripts/deploy-perps-v2.cjs --network mainnet \
 *     --pauser 0xe33c9718…85Ee --unpauser 0x<ops-safe> --broadcast
 *
 * The fork rehearsal uses `npx hardhat run scripts/rehearse-perps-v2-fork.cjs`.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The founder's signing workstation has Node and `ethers` but no repository and
// no Hardhat (same constraint as deploy-safe.cjs). When `hardhat` cannot be
// resolved, fall back to the frozen artifact bundle so the SAME deploy logic
// runs there. Nothing changes on a host where Hardhat is installed.
let hre;
try {
  hre = require("hardhat");
} catch (error) {
  // Two legitimate reasons to fall back: the package is absent (the founder's
  // laptop) or it is installed but resolves outside a Hardhat project (HH1).
  // Any other error is a real failure and must surface.
  const absent =
    error !== null &&
    typeof error === "object" &&
    error.code === "MODULE_NOT_FOUND";
  const notAProject =
    error !== null &&
    typeof error === "object" &&
    typeof error.message === "string" &&
    error.message.includes("HH1");
  if (!absent && !notAProject) throw error;
  hre = require("./lib/hre-standalone.cjs");
  console.error("hardhat is not usable here; running from the frozen artifact bundle");
}
const {
  EIP170_LIMIT,
  COMPROMISED_LEGACY_DEPLOYER,
  MAINNET_CHAIN_ID,
  SUCCESSOR_ADMIN,
  buildPlan,
  configure,
  deploy,
  printFollowUps,
  fail,
} = require("./lib/perps-v2-deploy.cjs");

function arg(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? null : process.argv[index + 1];
}

const DEFAULT_KEY_FOLDER =
  process.env.OB_KEY_FOLDER ||
  (process.platform === "win32"
    ? "C:\\Users\\rickc\\ob-keys"
    : path.join(os.homedir(), "ob-keys"));

/**
 * Find the file whose key derives `expected`. Prints file names and derived
 * addresses only (addresses are not secret), never the key. Same pattern as
 * the Safe deploy and the pool-6 claim script.
 * @returns The 64-hex key (without 0x).
 */
function discoverKey(ethers, folder, expected) {
  if (!fs.existsSync(folder)) fail(`key folder does not exist: ${folder}`);
  const found = [];
  for (const name of fs.readdirSync(folder)) {
    let st;
    try {
      st = fs.statSync(path.join(folder, name));
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 4096) continue;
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
      found.push({ file: name, address: ethers.computeAddress("0x" + hex), hex });
    } catch {
      /* not a key */
    }
  }
  const match = found.find((x) => x.address.toLowerCase() === expected.toLowerCase());
  if (!match) {
    console.log(`No file in ${folder} derives ${expected}.`);
    console.log("Candidate key files (file name -> derived address):");
    if (found.length === 0) {
      console.log("  (none found: no 64-hex key in *.pk, *.key, *.txt or extensionless files)");
    } else {
      for (const x of found) console.log(`  ${x.file}  ->  ${x.address}`);
    }
    fail("refusing to sign; nothing was sent");
  }
  console.log(`key file          ${match.file} (derives the intended signer)`);
  return match.hex;
}

/**
 * Build the provider/signer/factory triple for the selected network.
 * `hardhat`/`localhost` use the HRE's own signers (fork rehearsal, local node);
 * a JSON-RPC network uses its configured url and first account.
 */
async function main() {
  const { ethers } = hre;
  const networkName = arg("--network") || hre.network.name;
  const broadcast = process.argv.includes("--broadcast");
  const pauserArg = arg("--pauser");
  const unpauserArg = arg("--unpauser");
  const adminArg = arg("--admin");
  const opsAdminArg = arg("--ops-admin");
  const oracleArg = arg("--oracle");
  const liquidatorArg = arg("--liquidator");
  const initialPriceArg = arg("--initial-price");
  const configureOnly = process.argv.includes("--configure");
  const proxyArg = arg("--proxy");
  const takerFeeArg = arg("--taker-fee-bps");
  const deviationArg = arg("--max-deviation-bps");
  const maxGapArg = arg("--max-gap-bps");
  const maxOpenInterestArg = arg("--max-open-interest");
  const maxAccountNotionalArg = arg("--max-account-notional");
  const maxPositionSizeArg = arg("--max-position-size");
  const allowFrontrunExposure = process.argv.includes("--allow-frontrun-exposure");

  // Diagnostic: prove the key folder contains a file that derives the signer,
  // without touching the chain or requiring the deploy arguments.
  if (process.argv.includes("--check-key")) {
    const hex = discoverKey(
      ethers,
      arg("--key-folder") || DEFAULT_KEY_FOLDER,
      arg("--signer") || SUCCESSOR_ADMIN,
    );
    console.log(`check-key OK: a file derives ${ethers.computeAddress("0x" + hex)}`);
    return;
  }

  if (!pauserArg && !configureOnly) fail("--pauser <address> is required");
  if (!unpauserArg && !configureOnly) fail("--unpauser <address> is required (the 3-of-5 unpause Safe)");
  if (configureOnly && !proxyArg) fail("--configure needs --proxy <address>");

  const netConfig = hre.config.networks[networkName];
  if (!netConfig) fail(`unknown network ${networkName}`);

  let provider;
  let signer = null;
  if (networkName === "hardhat" || networkName === "localhost") {
    provider = ethers.provider;
    signer = (await ethers.getSigners())[0] ?? null;
  } else {
    if (!netConfig.url) fail(`network ${networkName} has no url in hardhat.config.js`);
    provider = new ethers.JsonRpcProvider(netConfig.url, netConfig.chainId, { staticNetwork: true });
  }

  const chainId = (await provider.getNetwork()).chainId;

  const keyFolder = arg("--key-folder") || DEFAULT_KEY_FOLDER;
  const expectedSigner = arg("--signer") || SUCCESSOR_ADMIN;

  if (!signer && broadcast) {
    // Mainnet/localhost JSON-RPC: the key is discovered by address, never
    // taken from an environment variable or a pasted value.
    const hex = discoverKey(ethers, keyFolder, expectedSigner);
    signer = new ethers.Wallet("0x" + hex, provider);
    if (signer.address.toLowerCase() !== expectedSigner.toLowerCase()) {
      fail("discovered key does not derive the intended signer; refusing to sign");
    }
  } else if (signer && chainId === MAINNET_CHAIN_ID && signer.address.toLowerCase() !== expectedSigner.toLowerCase()) {
    fail(`the configured signer ${signer.address} is not the intended ${expectedSigner}; refusing to sign`);
  }
  const artifact = await hre.artifacts.readArtifact("PerpetualSettlement");
  const plan = await buildPlan(ethers, {
    provider,
    pauser: pauserArg || (proxyArg && "0x0000000000000000000000000000000000000001"),
    unpauser: unpauserArg || (proxyArg && "0x0000000000000000000000000000000000000002"),
    admin: adminArg,
    opsAdmin: opsAdminArg,
    initialPrice: initialPriceArg,
    artifact,
    takerFeeBps: takerFeeArg,
    maxDeviationBps: deviationArg,
    maxGapBps: maxGapArg,
    maxOpenInterest: maxOpenInterestArg,
    maxAccountNotional: maxAccountNotionalArg,
    maxPositionSize: maxPositionSizeArg,
    allowFrontrunExposure,
  });

  if (configureOnly) {
    if (!broadcast) fail("--configure sends transactions; add --broadcast to confirm");
    console.log(`=== configure ${proxyArg} (admin ${plan.admin}) ===`);
    const sent = await configure({
      ethers, proxyAddress: proxyArg, signer, plan,
      oracle: oracleArg || null, liquidator: liquidatorArg || null, unpauser: unpauserArg || null,
    });
    console.log(`\n${sent.length} transaction(s) sent against ${proxyArg}`);
    return;
  }

  console.log("=== PerpetualSettlement v2 (fresh proxy + implementation) ===");
  console.log(`mode           : ${broadcast ? "BROADCAST" : "DRY RUN (no transaction sent)"}`);
  console.log(`network        : ${networkName} (chain id ${chainId})`);
  console.log(`signer         : ${signer ? signer.address : "(none — dry run reads only)"}`);
  console.log(`live proxy     : ${plan.liveProxy}`);
  console.log(`implementation : ${plan.size} bytes of ${EIP170_LIMIT} (EIP-170)`);
  console.log(`t1 economics   : fee ${plan.takerFeeBps === null ? "live" : `${plan.takerFeeBps} bps`}, ` +
    `deviation ${plan.effectiveDeviationBps} bps, max gap ${plan.maxGapBps} bps` +
    `${plan.maxOpenInterest === null ? "" : `, max OI ${plan.maxOpenInterest}`}`);
  console.log("\n-- initialize() arguments --");
  console.log(`  collateralToken      : ${plan.initArgs[0]}`);
  console.log(`  admin                : ${plan.initArgs[1]} (--admin, default successor deployer)`);
  console.log(`  insuranceTreasury    : ${plan.initArgs[2]}`);
  console.log(`  maintenanceMarginBps : ${plan.initArgs[3]}`);
  console.log(`  initialMarginBps     : ${plan.initArgs[4]}`);
  console.log(`  maxLeverage          : ${plan.initArgs[5]}`);
  console.log(`  pauser               : ${plan.initArgs[6]}`);
  console.log(`  committeeVerifier    : ${plan.initArgs[7]}`);
  console.log(`  challengeWindow      : ${plan.initArgs[8]}`);
  console.log(`  bondBps              : ${plan.initArgs[9]}`);
  console.log(`  opsAdmin (OPS_ADMIN_ROLE: administers ORACLE/LIQUIDATOR; holds INSURANCE_MANAGER directly): ${plan.initArgs[10]}`);
  console.log("\n-- granted right after proxy creation --");
  console.log(`  unpauser (UNPAUSER_ROLE, granted after creation): ${plan.unpauser}`);
  console.log("\n-- copied from the live contract (post-init wiring) --");
  console.log(`  committeeVerifier    : ${plan.live.committeeVerifier}`);
  console.log(`  challengeWindow      : ${plan.live.liquidationChallengeWindow}`);
  console.log(`  liquidatorBondBps    : ${plan.live.liquidatorBondBps}`);
  for (const m of plan.live.markets) {
    console.log(`  market ${m.name} (${m.id}): maxLeverage ${m.maxLeverage}, maxSize ${m.maxPositionSize}, maxOI ${m.maxOpenInterest}, maxAccount ${m.maxAccountNotional}`);
  }
  console.log(`  initial mark anchor  : ${plan.initialPrice > 0n ? plan.initialPrice : "(not set — pass --initial-price <fresh median>)"}`);

  if (!broadcast) {
    console.log("\n-- plan (nothing was deployed) --");
    console.log("  1. deploy PerpetualSettlement(trustedForwarder = OmniForwarder)");
    console.log("  2. deploy ERC1967Proxy(implementation, initialize(...)) — arguments above");
    console.log("  3. verify admin/pauser/unpauser roles, collateral token and paused == false");
    console.log("  4. write a NEW PerpetualSettlementV2 record into deployments/mainnet.json");
    printFollowUps(plan);
    console.log("\nrerun with --broadcast to send these transactions");
    return;
  }

  // The old deployer is compromised; this deploy must be signed by the
  // successor only.
  if (chainId === MAINNET_CHAIN_ID && signer.address.toLowerCase() !== SUCCESSOR_ADMIN.toLowerCase()) {
    fail(
      `refusing to broadcast on mainnet: signer ${signer.address} is not the successor ` +
        `${SUCCESSOR_ADMIN}. The old deployer ${COMPROMISED_LEGACY_DEPLOYER} is compromised.`,
    );
  }

  const { proxyAddress, implAddress } = await deploy(
    { ethers, provider, signer },
    plan,
    { record: chainId === MAINNET_CHAIN_ID && hre.__bundle === undefined },
  );
  console.log(`\nNEW PROXY:          ${proxyAddress}`);
  console.log(`NEW IMPLEMENTATION: ${implAddress}`);
  if (hre.__bundle !== undefined) {
    console.log(
      "\nstandalone mode: deployments/mainnet.json was NOT written (no repository here)." +
        "\nReport the two addresses above; they are recorded from this host, which verifies" +
        "\nthe deployed bytecode against the same artifact bundle before writing the manifest.",
    );
  }
  printFollowUps(plan);
  console.log(`\nnext: node scripts/deploy-perps-v2.cjs --network ${networkName} --configure --broadcast \\`);
  console.log(`        --proxy ${proxyAddress}${oracleArg ? ` --oracle ${oracleArg}` : ""}${liquidatorArg ? ` --liquidator ${liquidatorArg}` : ""}${unpauserArg ? ` --unpauser ${unpauserArg}` : ""}` +
    `${takerFeeArg ? ` --taker-fee-bps ${takerFeeArg}` : ""}${deviationArg ? ` --max-deviation-bps ${deviationArg}` : ""}${maxGapArg ? ` --max-gap-bps ${maxGapArg}` : ""}` +
    `${maxOpenInterestArg ? ` --max-open-interest ${maxOpenInterestArg}` : ""}${maxAccountNotionalArg ? ` --max-account-notional ${maxAccountNotionalArg}` : ""}` +
    `${maxPositionSizeArg ? ` --max-position-size ${maxPositionSizeArg}` : ""}`);
}

main().catch((error) => {
  console.error(`[perps-v2] FAILED: ${error.message}`);
  process.exitCode = 1;
});
