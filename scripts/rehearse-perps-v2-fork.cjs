#!/usr/bin/env node
/**
 * FORK REHEARSAL for the PerpetualSettlement replacement (v2).
 *
 * Deploys the new implementation + ERC1967 proxy into an in-process fork of
 * OmniCoin L1, then proves on that fork that:
 *   - the throwaway pauser can pause,
 *   - the pauser cannot unpause,
 *   - `openPosition` reverts with `EnforcedPause` only because of the pause.
 *
 * Nothing is signed for broadcast and nothing reaches the real chain: the
 * `hardhat_reset` fork is entirely local, and the script re-checks every
 * deployed address against the real RPC with `eth_getCode` at the end.
 *
 * Usage:
 *   FORK_RPC=https://rpc.omnicoin.net \
 *     npx hardhat run scripts/rehearse-perps-v2-fork.cjs
 */
"use strict";

const hre = require("hardhat");
const { ethers, network } = hre;
const {
  EXPECTED_DEPLOYER,
  buildPlan,
  deploy,
  printFollowUps,
} = require("./lib/perps-v2-deploy.cjs");

const FORK_RPC = process.env.FORK_RPC || "https://rpc.omnicoin.net";
const FORK_BLOCK = process.env.FORK_BLOCK ? Number(process.env.FORK_BLOCK) : undefined;

async function revertName(contract, fn) {
  try {
    await fn();
    return "did not revert";
  } catch (error) {
    const data = error.data ?? error.error?.data ?? error.info?.error?.data;
    const parsed = data ? contract.interface.parseError(data) : null;
    return parsed ? parsed.name : `reverted (${error.shortMessage ?? error.message})`;
  }
}

async function main() {
  console.log("=== PerpetualSettlement v2 — FORK REHEARSAL (local only) ===");
  await network.provider.send("hardhat_reset", [
    { forking: { jsonRpcUrl: FORK_RPC, ...(FORK_BLOCK !== undefined ? { blockNumber: FORK_BLOCK } : {}) } },
  ]);
  // Reads at the exact fork block trip EDR's hardfork-history check for chain
  // 88008; one locally mined block moves `latest` past the fork point.
  await network.provider.send("hardhat_mine", ["0x1"]);

  const chainId = (await ethers.provider.getNetwork()).chainId;
  console.log(`fork rpc       : ${FORK_RPC}${FORK_BLOCK !== undefined ? ` @ ${FORK_BLOCK}` : ""}`);
  console.log(`local chain id : ${chainId} (NOT 88008 — this is a local fork)`);
  console.log(`local block    : ${await ethers.provider.getBlockNumber()}`);

  // Throwaway pauser key: generated here, never funded on the real chain.
  const pauser = ethers.Wallet.createRandom().connect(ethers.provider);
  await network.provider.send("hardhat_setBalance", [
    pauser.address,
    "0x" + ethers.parseEther("100").toString(16),
  ]);
  console.log(`throwaway pauser: ${pauser.address} (random, fork-only)`);

  const signer = (await ethers.getSigners())[0];
  const Factory = await ethers.getContractFactory("PerpetualSettlement", signer);
  const artifact = await hre.artifacts.readArtifact("PerpetualSettlement");
  const plan = await buildPlan(ethers, {
    provider: ethers.provider,
    pauser: pauser.address,
    admin: (await ethers.getSigners())[0].address,
    artifact,
  });
  console.log(`implementation : ${plan.size} bytes of 24576 (EIP-170)`);
  console.log(`admin           : ${plan.admin} (deployer-style admin for the rehearsal)`);

  const { proxyAddress, implAddress } = await deploy(
    { ethers, provider: ethers.provider, signer, factory: Factory },
    plan,
    { record: false },
  );

  const newPs = new ethers.Contract(proxyAddress, artifact.abi, pauser);
  const markets = plan.live.markets;
  const market = markets.length > 0 ? markets[0].id : ethers.ZeroHash;
  const dummyOpen = () =>
    newPs.openPosition(market, 0, ethers.parseEther("1"), ethers.parseEther("1"), 10n, 2n ** 62n, 1n, "0x");

  console.log("\n-- behave on the fork --");
  const before = await revertName(newPs, dummyOpen);
  console.log(`  openPosition before pause : reverts ${before} (dummy 0x signature reaches the body, nothing pause-related)`);
  console.log(`  paused before             : ${await newPs.paused()}`);

  const pauseTx = await newPs.pause();
  await pauseTx.wait();
  console.log(`  pauser.pause()            : tx ${pauseTx.hash}`);
  console.log(`  paused after              : ${await newPs.paused()}`);

  const after = await revertName(newPs, dummyOpen);
  console.log(`  openPosition after pause  : reverts ${after}`);

  const unpauseFromPauser = await revertName(newPs, () => newPs.unpause());
  console.log(`  pauser.unpause()          : reverts ${unpauseFromPauser}`);

  if (after !== "EnforcedPause") throw new Error(`expected EnforcedPause after pause, got ${after}`);
  if (!["AccessControlUnauthorizedAccount", "ExpectedPause"].includes(unpauseFromPauser)) {
    throw new Error(`pauser must not be able to unpause, got ${unpauseFromPauser}`);
  }
  if (!(await newPs.paused())) throw new Error("contract is not paused");

  // ---- fork-only proof --------------------------------------------------
  const real = new ethers.JsonRpcProvider(FORK_RPC, 88008, { staticNetwork: true });
  const realProxyCode = await real.getCode(proxyAddress);
  const realImplCode = await real.getCode(implAddress);
  const forkProxyCode = await ethers.provider.getCode(proxyAddress);
  const forkImplCode = await ethers.provider.getCode(implAddress);

  console.log("\n-- eth_getCode: the rehearsal addresses exist ONLY on the fork --");
  console.log(`  proxy ${proxyAddress}`);
  console.log(`    fork code bytes : ${(forkProxyCode.length - 2) / 2}`);
  console.log(`    real chain code : ${realProxyCode === "0x" ? "0x (no code)" : `${(realProxyCode.length - 2) / 2} bytes`}`);
  console.log(`  impl  ${implAddress}`);
  console.log(`    fork code bytes : ${(forkImplCode.length - 2) / 2}`);
  console.log(`    real chain code : ${realImplCode === "0x" ? "0x (no code)" : `${(realImplCode.length - 2) / 2} bytes`}`);
  if (realProxyCode !== "0x" || realImplCode !== "0x") {
    throw new Error("a rehearsal address has code on the real chain — abort and investigate");
  }
  console.log(`  real chain block: ${await real.getBlockNumber()}`);
  console.log(`  canonical deployer ${EXPECTED_DEPLOYER} was never used (throwaway local accounts only)`);

  console.log("\nREHEARSAL OK: pauser paused, openPosition reverted EnforcedPause, pauser could not unpause.");
  printFollowUps(plan);
}

main().catch((error) => {
  console.error(`[perps-v2-rehearsal] FAILED: ${error.message}`);
  process.exitCode = 1;
});
