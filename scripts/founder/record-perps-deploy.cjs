#!/usr/bin/env node
/**
 * Record a PerpetualSettlement deployment that was made from the standalone
 * (founder laptop) path into `deployments/mainnet.json`.
 *
 * WHY THIS EXISTS
 * The laptop deploy deliberately does not write the manifest: there is no
 * repository there, and a write failure after the proxy is live is worse than
 * no record. This command runs on a host that has the repository, verifies the
 * live addresses against the compiled artifact, and then writes the same record
 * the in-repo deploy would have written, including provenance.
 *
 * WHAT IT CHECKS BEFORE WRITING
 *   - the proxy has code and its ERC-1967 implementation slot equals --impl;
 *   - the implementation has code, is within EIP-170, and belongs to the
 *     compiled `PerpetualSettlement` artifact (build-info job match);
 *   - the accounting library the implementation links has code.
 *
 * USAGE
 *   node scripts/founder/record-perps-deploy.cjs \
 *     --proxy 0x… --impl 0x… --library 0x…
 *
 * Refuses to overwrite an existing different PerpetualSettlementV2 record.
 *
 * @file record-perps-deploy.cjs
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const hre = require("hardhat");
const { buildProvenance } = require("../lib/provenance.cjs");

const COIN_ROOT = path.join(__dirname, "..", "..");
const MANIFEST = path.join(COIN_ROOT, "deployments", "mainnet.json");
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const EIP170_LIMIT = 24576;
const CHAIN_ID = 88008;

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}

/**
 * Read parameters the new proxy must agree with the live old contract on.
 * @param proxy - An ethers Contract on the new proxy.
 * @returns The initialized values.
 */
async function readInit(proxy) {
  return {
    collateralToken: await proxy.collateralToken(),
    insuranceTreasury: await proxy.insuranceTreasury(),
    committeeVerifier: await proxy.committeeVerifier(),
    maxPriceAge: (await proxy.maxPriceAge()).toString(),
    maintenanceMarginBps: (await proxy.maintenanceMarginBps()).toString(),
    initialMarginBps: (await proxy.initialMarginBps()).toString(),
    maxLeverage: (await proxy.maxLeverage()).toString(),
    unpauseDelay: (await proxy.unpauseDelay()).toString(),
  };
}

async function main() {
  const proxyAddress = arg("--proxy");
  const implAddress = arg("--impl");
  const libraryAddress = arg("--library");
  for (const [name, value] of [["--proxy", proxyAddress], ["--impl", implAddress], ["--library", libraryAddress]]) {
    if (value === null || !hre.ethers.isAddress(value)) {
      throw new Error(`${name} <address> is required`);
    }
  }

  const { ethers } = hre;
  const provider = new ethers.JsonRpcProvider(
    process.env.MAINNET_RPC_URL || "https://rpc.omnicoin.net",
    CHAIN_ID,
    { staticNetwork: true },
  );

  const proxyCode = await provider.getCode(proxyAddress);
  if (proxyCode === "0x") throw new Error(`no code at proxy ${proxyAddress}`);
  const slot = await provider.getStorage(proxyAddress, IMPL_SLOT);
  const slotAddress = ethers.getAddress(`0x${slot.slice(-40)}`);
  if (slotAddress.toLowerCase() !== implAddress.toLowerCase()) {
    throw new Error(`proxy implementation slot is ${slotAddress}, not ${implAddress}`);
  }

  const implCode = await provider.getCode(implAddress);
  if (implCode === "0x") throw new Error(`no code at implementation ${implAddress}`);
  const implSize = (implCode.length - 2) / 2;
  if (implSize > EIP170_LIMIT) throw new Error(`implementation is ${implSize} bytes, over EIP-170`);

  const libCode = await provider.getCode(libraryAddress);
  if (libCode === "0x") throw new Error(`no code at accounting library ${libraryAddress}`);

  const artifact = await hre.artifacts.readArtifact("PerpetualSettlement");
  const provenance = {
    ...(await buildProvenance({ artifact, deployedCode: implCode })),
    library: libraryAddress,
  };

  const proxy = new ethers.Contract(proxyAddress, [
    "function collateralToken() view returns (address)",
    "function insuranceTreasury() view returns (address)",
    "function committeeVerifier() view returns (address)",
    "function maxPriceAge() view returns (uint256)",
    "function maintenanceMarginBps() view returns (uint256)",
    "function initialMarginBps() view returns (uint256)",
    "function maxLeverage() view returns (uint256)",
    "function unpauseDelay() view returns (uint256)",
    "function paused() view returns (bool)",
    "function getMarketCount() view returns (uint256)",
    "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
    "function ADMIN_ROLE() view returns (bytes32)",
    "function PAUSER_ROLE() view returns (bytes32)",
    "function UNPAUSER_ROLE() view returns (bytes32)",
    "function OPS_ADMIN_ROLE() view returns (bytes32)",
    "function hasRole(bytes32,address) view returns (bool)",
  ], provider);

  const init = await readInit(proxy);
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  if (
    typeof manifest.contracts.PerpetualSettlementV2 === "string" &&
    manifest.contracts.PerpetualSettlementV2.toLowerCase() !== proxyAddress.toLowerCase()
  ) {
    throw new Error(
      `manifest already records PerpetualSettlementV2 ${manifest.contracts.PerpetualSettlementV2}; ` +
        "refusing to overwrite a different deployment",
    );
  }

  const admin = await proxy.DEFAULT_ADMIN_ROLE();
  const holders = [];
  for (const candidate of [arg("--admin"), arg("--pauser"), arg("--unpauser"), arg("--ops-admin")]) {
    if (candidate === null) continue;
    if (!ethers.isAddress(candidate)) throw new Error(`not an address: ${candidate}`);
    for (const [role, getter] of [
      ["DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE"], ["ADMIN_ROLE", "ADMIN_ROLE"],
      ["PAUSER_ROLE", "PAUSER_ROLE"], ["UNPAUSER_ROLE", "UNPAUSER_ROLE"],
      ["OPS_ADMIN_ROLE", "OPS_ADMIN_ROLE"],
    ]) {
      if (await proxy.hasRole(await proxy[getter](), candidate)) holders.push(`${role}:${candidate}`);
    }
  }
  void admin;

  // The deployment time is the block time of the proxy transaction, not the
  // moment this record is written. Fall back to now only when no tx is given.
  const deployTx = arg("--tx");
  let deployedAt = new Date().toISOString();
  let deployBlock = null;
  if (deployTx !== null) {
    const receipt = await provider.getTransactionReceipt(deployTx);
    if (receipt !== null) {
      const block = await provider.getBlock(receipt.blockNumber);
      if (block !== null) {
        deployedAt = new Date(Number(block.timestamp) * 1000).toISOString();
        deployBlock = receipt.blockNumber;
      }
    }
  }

  const record = {
    PerpetualSettlementV2: proxyAddress,
    PerpetualSettlementV2Implementation: implAddress,
    PerpetualSettlementV2DeployedAt: deployedAt,
    PerpetualSettlementV2DeployTx: deployTx,
    ...(deployBlock !== null && { PerpetualSettlementV2DeployBlock: deployBlock }),
    PerpetualSettlementV2AccountingLibrary: libraryAddress,
    PerpetualSettlementV2Provenance: provenance,
    PerpetualSettlementV2InitializedWith: {
      collateralToken: init.collateralToken,
      insuranceTreasury: init.insuranceTreasury,
      committeeVerifier: init.committeeVerifier,
      maxPriceAge: init.maxPriceAge,
      maintenanceMarginBps: init.maintenanceMarginBps,
      initialMarginBps: init.initialMarginBps,
      maxLeverage: init.maxLeverage,
      unpauseDelay: init.unpauseDelay,
    },
    PerpetualSettlementV2RoleHoldersAtRecord: holders,
    PerpetualSettlementV2PausedAtRecord: await proxy.paused(),
    PerpetualSettlementV2MarketCountAtRecord: (await proxy.getMarketCount()).toString(),
  };
  if (record.PerpetualSettlementV2DeployTx === null) delete record.PerpetualSettlementV2DeployTx;
  record.PerpetualSettlementV2RoleHoldersAtRecord = [...new Set(holders)];

  Object.assign(manifest.contracts, record);
  manifest.lastUpdated = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(`recorded ${proxyAddress} in ${MANIFEST}`);
  console.log(`  implementation ${implAddress} (${implSize} bytes)`);
  console.log(`  library        ${libraryAddress}`);
  console.log(`  provenance     commit ${provenance.sourceCommit}, solc ${provenance.solc}, keccak ${provenance.implementationBytecodeKeccak}`);
  console.log(`  roles          ${holders.join(", ") || "(none matched)"}`);
  console.log(`  paused ${record.PerpetualSettlementV2PausedAtRecord}, markets ${record.PerpetualSettlementV2MarketCountAtRecord}`);
}

main().catch((error) => {
  console.error(`[record-perps] FAILED: ${error.message}`);
  process.exitCode = 1;
});
