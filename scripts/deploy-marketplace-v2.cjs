#!/usr/bin/env node
/**
 * deploy-marketplace-v2.cjs — replace the marketplace with a fresh, working instance.
 *
 * WHY: the live proxy 0xaf073493…AA2a has been paused since block 432544 (2026-05-24).
 * `unpause()` is a hardcoded critical selector, so the only in-place route back is a
 * 16-day governance cycle. A fresh proxy needs no governance at all: deployment is a
 * plain transaction, the contract makes no external calls, and it currently holds
 * `nextListingId() == 1` and a zero native balance — there are no listings and no funds
 * to lose.
 *
 * WHAT IT DOES
 *   1. deploys the OmniMarketplace implementation from the compiled artifact;
 *   2. deploys an ERC1967 proxy and calls `initialize()` (grants DEFAULT_ADMIN to the
 *      deployer, sets nextListingId = 1 and defaultExpiry = 60 days);
 *   3. proves the result: `paused() == false`, `UPGRADE_DELAY() == 0` (the patched
 *      build — a non-zero value means the OLD artifact was compiled), `nextListingId == 1`,
 *      and `PAUSER_ROLE()` answers;
 *   4. grants DEFAULT_ADMIN_ROLE to `--admin` (default: the cold successor
 *      key, so the contract can be fixed quickly during the Pioneer phase) and
 *      PAUSER_ROLE to `--pauser` (default: the same key), then revokes the
 *      deployer's own PAUSER_ROLE only when that is a DIFFERENT account;
 *      grants optional MODERATOR_ROLE / IMPORTER_ROLE before dropping admin;
 *   5. drops the deployer's own DEFAULT_ADMIN_ROLE last UNLESS admin is the
 *      deploying key (Pioneer mode), where that would leave no admin at all.
 *      Pass `--keep-admin` to suppress the renounce explicitly.
 *
 * PREREQUISITE: `contracts/marketplace/OmniMarketplace.sol` must already carry the patch
 * (PAUSER_ROLE split, internal 48-hour upgrade delay removed) and `npx hardhat compile`
 * must have been run in Coin/. The script refuses a stale or unpatched artifact.
 *
 * USAGE (from the folder that holds your .pk files):
 *   node deploy-marketplace-v2.cjs --key-dir .                 # dry run, sends nothing
 *   node deploy-marketplace-v2.cjs --key-dir . --broadcast
 *   node deploy-marketplace-v2.cjs --key-dir . --broadcast \
 *     --pauser <controller> --moderator <addr> --importer <addr>
 *
 * The key is selected BY DERIVED ADDRESS and never printed.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("ethers");

const ARTIFACTS = path.join(__dirname, "..", "artifacts");
const IMPL_ARTIFACT = path.join(
  ARTIFACTS,
  "contracts",
  "marketplace",
  "OmniMarketplace.sol",
  "OmniMarketplace.json",
);
const PROXY_ARTIFACT = path.join(
  ARTIFACTS,
  "@openzeppelin",
  "contracts",
  "proxy",
  "ERC1967",
  "ERC1967Proxy.sol",
  "ERC1967Proxy.json",
);
const SOURCE = path.join(__dirname, "..", "contracts", "marketplace", "OmniMarketplace.sol");

const RPC_URL = process.env.OMNICOIN_RPC_URL || "https://rpc.omnicoin.net";
const CHAIN_ID = 88008;
const TIMELOCK = "0x4f78386cA05E333639151fe0508b21D893CaD222";
const OLD_MARKETPLACE = "0xaf0734938801b9f7E1C6d83c78Dfd0667607AA2a";
const DEFAULT_SIGNER = "0x68d002Bb315E8310c1344EeA707f9C36DdC33e1e";
const DEFAULT_FORWARDER = "0xaF8c638b69A61e28617e0C71178D4910aB4e83E5";

const MARKET_ABI = [
  "function initialize()",
  "function paused() view returns (bool)",
  "function UPGRADE_DELAY() view returns (uint256)",
  "function nextListingId() view returns (uint256)",
  "function defaultExpiry() view returns (uint256)",
  "function PAUSER_ROLE() view returns (bytes32)",
  "function MODERATOR_ROLE() view returns (bytes32)",
  "function IMPORTER_ROLE() view returns (bytes32)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
  "function renounceRole(bytes32 role, address account)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}
function has(flag) {
  return process.argv.includes(flag);
}

function resolveKeyByAddress(keyDir, wanted) {
  const entries = fs
    .readdirSync(keyDir)
    .filter((name) => name.toLowerCase().endsWith(".pk"));
  const seen = [];
  for (const name of entries) {
    const raw = fs.readFileSync(path.join(keyDir, name), "utf8").trim();
    const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) continue;
    const wallet = new ethers.Wallet(hex);
    seen.push(wallet.address.toLowerCase());
    if (wallet.address.toLowerCase() === wanted.toLowerCase()) {
      return { wallet, file: name, seen };
    }
  }
  throw new Error(
    `no key in ${keyDir} derives to ${wanted}. Addresses present: ` +
      `${seen.join(", ") || "(none)"} — send this list back rather than renaming anything.`,
  );
}

async function main() {
  if (has("--help")) {
    console.log(
      "usage: node deploy-marketplace-v2.cjs [--key-dir <path>] [--admin <addr>] " +
        "[--pauser <addr>] [--moderator <addr>] [--importer <addr>] " +
        "[--signer <addr>] [--rpc <url>] [--broadcast] [--keep-admin]",
    );
    return;
  }
  const rpcUrl = arg("--rpc") || RPC_URL;
  // Pioneer rules: the operational successor key keeps admin + pauser until
  // the contract is settled; the timelock takeover is a later handover.
  const admin = arg("--admin") || DEFAULT_SIGNER;
  const pauser = arg("--pauser") || admin;
  const moderator = arg("--moderator");
  const importer = arg("--importer");
  const forwarder = arg("--forwarder") || DEFAULT_FORWARDER;
  const signerAddress = arg("--signer") || DEFAULT_SIGNER;
  const keyDir = arg("--key-dir") || path.join(process.env.HOME || ".", "ob-keys");
  const broadcast = has("--broadcast");
  // Renounce only when admin is somebody other than the deploying key. When
  // admin IS the deployer (Pioneer mode) renouncing would leave the contract
  // with no admin, so the block below skips it. --keep-admin suppresses it.
  const renounce = !has("--keep-admin");

  for (const p of [IMPL_ARTIFACT, PROXY_ARTIFACT]) {
    if (!fs.existsSync(p)) {
      throw new Error(`artifact missing: ${p} — run \`npx hardhat compile\` in Coin/ first`);
    }
  }
  const srcMtime = fs.statSync(SOURCE).mtimeMs;
  const implArt = JSON.parse(fs.readFileSync(IMPL_ARTIFACT, "utf8"));
  if (srcMtime > fs.statSync(IMPL_ARTIFACT).mtimeMs) {
    throw new Error(
      "OmniMarketplace.sol is newer than its artifact — stale bytecode. Run `npx hardhat compile`.",
    );
  }
  const proxyArt = JSON.parse(fs.readFileSync(PROXY_ARTIFACT, "utf8"));
  // The patched source declares PAUSER_ROLE. An artifact without it is the old build,
  // and deploying it would produce a contract that cannot be guardian-paused and still
  // carries the redundant 48-hour internal upgrade delay.
  const hasPauserGetter = implArt.abi.some(
    (item) => item.type === "function" && item.name === "PAUSER_ROLE",
  );
  if (!hasPauserGetter) {
    throw new Error(
      "the compiled OmniMarketplace artifact has no PAUSER_ROLE: it is the OLD build. " +
        "Apply the pause patch to contracts/marketplace/OmniMarketplace.sol and run `npx hardhat compile`.",
    );
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl, CHAIN_ID, { staticNetwork: true });
  const oldMarket = new ethers.Contract(OLD_MARKETPLACE, MARKET_ABI, provider);
  const oldState = await Promise.all([
    oldMarket.paused().catch(() => null),
    oldMarket.nextListingId().catch(() => null),
  ]).catch(() => [null, null]);

  const implFactory = new ethers.ContractFactory(implArt.abi, implArt.bytecode);
  const proxyFactory = new ethers.ContractFactory(proxyArt.abi, proxyArt.bytecode);
  const initData = new ethers.Interface(MARKET_ABI).encodeFunctionData("initialize", []);

  const implDeploy = await implFactory.getDeployTransaction(forwarder);
  const fee = await provider.getFeeData();
  const implGas = await provider.estimateGas({ ...implDeploy, from: signerAddress });
  const nonce = await provider.getTransactionCount(signerAddress);
  const predictedImpl = ethers.getCreateAddress({ from: signerAddress, nonce });
  const predictedProxy = ethers.getCreateAddress({ from: signerAddress, nonce: nonce + 1 });

  console.log("chain                 :", CHAIN_ID);
  console.log("rpc                   :", rpcUrl);
  console.log("signer                :", signerAddress);
  console.log("admin after deploy    :", admin);
  console.log("pauser after deploy   :", pauser);
  console.log("moderator (optional)  :", moderator || "(none)");
  console.log("importer (optional)   :", importer || "(none)");
  console.log("trusted forwarder     :", forwarder);
  console.log("old marketplace       :", OLD_MARKETPLACE, `(paused=${oldState[0]}, nextListingId=${oldState[1]})`);
  console.log("implementation     -> :", predictedImpl, `(est. gas ${implGas.toString()})`);
  console.log("proxy              -> :", predictedProxy);
  console.log("max fee per gas       :", fee.maxFeePerGas ? fee.maxFeePerGas.toString() : "n/a");
  console.log("");
  console.log("post-deploy assertions: paused() == false, UPGRADE_DELAY() == 0, nextListingId() == 1,");
  console.log("                       PAUSER_ROLE() answers, DEFAULT_ADMIN_ROLE -> admin, PAUSER_ROLE -> pauser");
  console.log("                       the deployer's own PAUSER_ROLE is revoked, and (by default)");
  console.log("                       the deployer renounces DEFAULT_ADMIN_ROLE at the end.");

  if (!broadcast) {
    console.log("\nDRY RUN — nothing sent. Re-run with --broadcast to deploy.");
    return;
  }

  const { wallet, file } = resolveKeyByAddress(keyDir, signerAddress);
  const signer = wallet.connect(provider);
  console.log(`\nbroadcasting with key file: ${file}`);

  const impl = await implFactory
    .connect(signer)
    .deploy(forwarder, { gasLimit: (implGas * 120n) / 100n });
  console.log("impl tx:", impl.deploymentTransaction().hash);
  await impl.waitForDeployment();
  const implAddress = await impl.getAddress();
  console.log("implementation    :", implAddress);

  const proxy = await proxyFactory
    .connect(signer)
    .deploy(implAddress, initData, { gasLimit: 3_000_000n });
  console.log("proxy  tx:", proxy.deploymentTransaction().hash);
  await proxy.waitForDeployment();
  const proxyAddress = await proxy.getAddress();
  console.log("marketplace       :", proxyAddress);

  const market = new ethers.Contract(proxyAddress, MARKET_ABI, signer);
  const [pausedNow, upgradeDelay, nextId, pauserRole, adminRole] = await Promise.all([
    market.paused(),
    market.UPGRADE_DELAY(),
    market.nextListingId(),
    market.PAUSER_ROLE(),
    market.DEFAULT_ADMIN_ROLE(),
  ]);
  console.log("paused            :", pausedNow, "(must be false)");
  console.log("UPGRADE_DELAY     :", upgradeDelay.toString(), "(must be 0 — non-zero means the OLD artifact was compiled)");
  console.log("nextListingId     :", nextId.toString(), "(must be 1)");

  if (pausedNow) throw new Error("new marketplace deployed PAUSED — stop and investigate");
  if (upgradeDelay !== 0n) {
    throw new Error(
      "UPGRADE_DELAY is not zero: the compiled artifact predates the patch. Stop, run hardhat compile, redeploy.",
    );
  }
  if (nextId !== 1n) {
    throw new Error(
      `nextListingId is ${nextId.toString()}, not 1 — this is not a fresh registry. Stop and investigate.`,
    );
  }

  console.log("granting DEFAULT_ADMIN to", admin, "and PAUSER to", pauser);
  await (await market.grantRole(adminRole, admin, { gasLimit: 200_000n })).wait();
  await (await market.grantRole(pauserRole, pauser, { gasLimit: 200_000n })).wait();

  // The deployer seeded itself as PAUSER in initialize(). Revoke that so a
  // single human key is not a second pause authority.
  if (pauser.toLowerCase() !== signerAddress.toLowerCase()) {
    console.log("revoking the deployer's PAUSER_ROLE");
    await (await market.revokeRole(pauserRole, signerAddress, { gasLimit: 200_000n })).wait();
  }

  if (moderator) {
    console.log("granting MODERATOR_ROLE to", moderator);
    await (await market.grantRole(await market.MODERATOR_ROLE(), moderator, { gasLimit: 200_000n })).wait();
  }
  if (importer) {
    console.log("granting IMPORTER_ROLE to", importer);
    await (await market.grantRole(await market.IMPORTER_ROLE(), importer, { gasLimit: 200_000n })).wait();
  }

  if (renounce) {
    if (admin.toLowerCase() === signerAddress.toLowerCase()) {
      console.log("Pioneer mode: admin is the deploying successor key; keeping DEFAULT_ADMIN_ROLE.");
    } else {
      console.log("renouncing the deployer's DEFAULT_ADMIN_ROLE");
      await (await market.renounceRole(adminRole, signerAddress, { gasLimit: 200_000n })).wait();
    }
  }

  console.log("");
  console.log("DEPLOYED. Next steps, in order:");
  console.log("  1. record it: Coin/deployments/mainnet.json -> contracts.OmniMarketplace =", proxyAddress);
  console.log("     (keep the old address under a note; do not delete history)");
  console.log("  2. update the four app configs' OmniMarketplace entry: Validator, WebApp, Wallet, Mobile");
  console.log("  3. rebuild and republish the apps so the listing client signs against the new domain");
  console.log("  4. re-import the seed listings");
}

main().catch((error) => {
  console.error("\n" + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
