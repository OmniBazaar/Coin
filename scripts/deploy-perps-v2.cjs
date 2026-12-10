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
 *   - admin: `--admin <address>`, default the canonical deployer (Pioneer phase:
 *     the deployer EOA is the sole admin, so unpause and market configuration
 *     need no governance round trip); `--admin <timelock>` still works;
 *   - pauser: `--pauser <address>` (required) — the EmergencyGuardian
 *     (0x60752E5762C4eC606730bad3806a1139825BC2e6), instant pause only;
 *   - unpauser: `--unpauser <address>` (required) — the 3-of-5 Safe. Deploy
 *     grants UNPAUSER_ROLE right after the proxy is created; that account may
 *     only requestUnpause(), then unpause() after the 1-hour default delay.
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
 * USAGE (plain node, because Hardhat 2's `run` task rejects script flags):
 *
 *   # dry run — reads only, needs no key
 *   node scripts/deploy-perps-v2.cjs --network mainnet \
 *     --pauser 0x<guardian> --unpauser 0x<safe> [--initial-price 0x<median>]
 *
 *   # broadcast
 *   MAINNET_DEPLOYER_PRIVATE_KEY=$(cat ~/.avalanche-cli/key/deployer.pk) \
 *     node scripts/deploy-perps-v2.cjs --network mainnet \
 *       --pauser 0x<guardian> --unpauser 0x<safe> --broadcast
 *
 * The fork rehearsal uses `npx hardhat run scripts/rehearse-perps-v2-fork.cjs`.
 */
"use strict";

const hre = require("hardhat");
const {
  EIP170_LIMIT,
  EXPECTED_DEPLOYER,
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
  const oracleArg = arg("--oracle");
  const liquidatorArg = arg("--liquidator");
  const initialPriceArg = arg("--initial-price");
  const configureOnly = process.argv.includes("--configure");
  const proxyArg = arg("--proxy");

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
    const accounts = netConfig.accounts ?? [];
    if (broadcast) {
      if (!accounts || accounts.length === 0) {
        fail(`--broadcast needs a signing key for ${networkName} in hardhat.config.js accounts`);
      }
      signer = new ethers.Wallet(accounts[0], provider);
    }
  }

  const chainId = (await provider.getNetwork()).chainId;
  const artifact = await hre.artifacts.readArtifact("PerpetualSettlement");
  const plan = await buildPlan(ethers, {
    provider,
    pauser: pauserArg || (proxyArg && "0x0000000000000000000000000000000000000001"),
    unpauser: unpauserArg || (proxyArg && "0x0000000000000000000000000000000000000002"),
    admin: adminArg,
    initialPrice: initialPriceArg,
    artifact,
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
  console.log("\n-- granted right after proxy creation --");
  console.log(`  unpauser (UNPAUSER_ROLE, delayed: requestUnpause + 1h): ${plan.unpauser}`);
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

  const allowedSigners = [EXPECTED_DEPLOYER.toLowerCase(), SUCCESSOR_ADMIN.toLowerCase()];
  if (chainId === MAINNET_CHAIN_ID && !allowedSigners.includes(signer.address.toLowerCase())) {
    fail(
      `refusing to broadcast on mainnet: signer ${signer.address} is neither the canonical deployer ` +
        `(${EXPECTED_DEPLOYER}) nor the successor (${SUCCESSOR_ADMIN})`,
    );
  }

  const { proxyAddress, implAddress } = await deploy(
    { ethers, provider, signer },
    plan,
    { record: chainId === MAINNET_CHAIN_ID },
  );
  console.log(`\nNEW PROXY:          ${proxyAddress}`);
  console.log(`NEW IMPLEMENTATION: ${implAddress}`);
  printFollowUps(plan);
  console.log(`\nnext: node scripts/deploy-perps-v2.cjs --network ${networkName} --configure --broadcast \\`);
  console.log(`        --proxy ${proxyAddress}${oracleArg ? ` --oracle ${oracleArg}` : ""}${liquidatorArg ? ` --liquidator ${liquidatorArg}` : ""}${unpauserArg ? ` --unpauser ${unpauserArg}` : ""}`);
}

main().catch((error) => {
  console.error(`[perps-v2] FAILED: ${error.message}`);
  process.exitCode = 1;
});
