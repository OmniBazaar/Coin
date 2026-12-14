#!/usr/bin/env node
/**
 * FORK REHEARSAL for the PerpetualSettlement in-place upgrade (2026-12-14).
 *
 * Runs entirely on an in-process fork of OmniCoin L1 (nothing is signed for
 * broadcast and nothing reaches the real chain):
 *   1. reproduces the unit mismatch on the OLD implementation (1 XOM position
 *      at 10x opened with a sub-millisatoshi XOM margin because USD notional
 *      was compared to XOM collateral), then closes and withdraws so the
 *      proxy is flat;
 *   2. runs the REAL upgrade path (`executeUpgrade` from perps-upgrade.cjs):
 *      pause -> deploy new library + linked implementation -> verify flatness
 *      -> upgradeToAndCall(newImpl, "0x") as DEFAULT_ADMIN_ROLE -> unpause ->
 *      verify raw slots 0..63, roles, market, fund, mark, pause and forwarder;
 *   3. opens/closes a 1 XOM position on the NEW implementation and proves the
 *      margin is 0.1 XOM (10 x 10%) and PnL/fees are token-denominated.
 *
 * Usage:
 *   FORK_RPC=https://rpc.omnicoin.net npx hardhat run scripts/rehearse-perps-upgrade-fork.cjs
 */
"use strict";

const hre = require("hardhat");
const { ethers, network } = hre;
const {
  UPGRADE_ABI,
  buildUpgradePlan,
  assertPlanReady,
  executeUpgrade,
  snapshotState,
  readImplementation,
  IMPLEMENTATION_SLOT,
} = require("./lib/perps-upgrade.cjs");
const { SUCCESSOR_ADMIN, EIP170_LIMIT } = require("./lib/perps-v2-deploy.cjs");
const bundle = require("./lib/perps-v2-artifacts.json");

const FORK_RPC = process.env.FORK_RPC || "https://rpc.omnicoin.net";
const BPS = 10_000n;

function assert(condition, message) {
  if (!condition) throw new Error(`REHEARSAL ASSERTION FAILED: ${message}`);
}

async function main() {
  console.log("=== PerpetualSettlement unit-accounting upgrade — FORK REHEARSAL (local only) ===");
  await network.provider.send("hardhat_reset", [
    { forking: { jsonRpcUrl: FORK_RPC } },
  ]);
  await network.provider.send("hardhat_mine", ["0x1"]);
  const provider = ethers.provider;
  const chainId = (await provider.getNetwork()).chainId;
  const blockNumber = await provider.getBlockNumber();
  console.log(`fork rpc       : ${FORK_RPC}`);
  console.log(`local chain id : ${chainId} (NOT 88008 — local fork)`);
  console.log(`local block    : ${blockNumber}`);

  const artifact = await hre.artifacts.readArtifact("PerpetualSettlement");
  const MARKET = ethers.encodeBytes32String("XOMUSD");
  const PROXY = String(bundle.manifest.contracts.PerpetualSettlement).toLowerCase();
  const XOM = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
  const OLD_PROXY = "0x25d1DcA5909d8106cF54395763d3D221B52af5B5";
  const XOM_ABI = [
    "function balanceOf(address) view returns (uint256)",
    "function transfer(address,uint256) returns (bool)",
    "function approve(address,uint256) returns (bool)",
  ];
  const PS_ABI = UPGRADE_ABI.concat([
    "function depositMargin(uint256)",
    "function withdrawMargin(uint256)",
    "function openPosition(bytes32,uint8,uint256,uint256,uint256,uint256,uint256,bytes)",
    "function closePosition(bytes32,uint256,uint256,uint256,bytes)",
    "function getUserPositions(address) view returns (bytes32[])",
    "function getPosition(bytes32) view returns (tuple(bytes32 market,address trader,uint8 side,uint256 size,uint256 entryPrice,uint256 leverage,uint256 notionalValue,uint256 initialMargin,uint256 maintenanceMargin,int256 unrealizedPnL,uint256 openedAt,uint256 lastUpdated))",
    "function getAccount(address) view returns (tuple(uint256 totalCollateral,uint256 usedMargin,uint256 availableMargin,int256 unrealizedPnL,uint256 accountValue,uint256 maintenanceMarginRequired,uint256 healthFactor,uint256 totalNotional,uint256 positionCount,uint256 lastUpdated))",
  ]);
  const xom = new ethers.Contract(XOM, XOM_ABI, provider);
  const psRead = new ethers.Contract(PROXY, PS_ABI, provider);

  const fund = async (wallet) => {
    await network.provider.send("hardhat_setBalance", [
      wallet.address,
      "0x" + ethers.parseEther("20").toString(16),
    ]);
  };
  const domain = async (proxyAddress) => ({
    name: "PerpetualSettlement",
    version: "1",
    chainId: BigInt(chainId),
    verifyingContract: proxyAddress,
  });
  const openTypes = {
    OpenPosition: [
      { name: "trader", type: "address" },
      { name: "market", type: "bytes32" },
      { name: "side", type: "uint8" },
      { name: "size", type: "uint256" },
      { name: "entryPrice", type: "uint256" },
      { name: "leverage", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "nonce", type: "uint256" },
    ],
  };
  const closeTypes = {
    ClosePosition: [
      { name: "trader", type: "address" },
      { name: "positionId", type: "bytes32" },
      { name: "exitPrice", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "nonce", type: "uint256" },
    ],
  };
  const openTrade = async (trader, size, leverage, nonce) => {
    const [mark] = await psRead.getMarkPrice(MARKET);
    const deadline = BigInt((await provider.getBlock("latest")).timestamp) + 3600n;
    const sig = await trader.signTypedData(await domain(PROXY), openTypes, {
      trader: trader.address,
      market: MARKET,
      side: 0,
      size,
      entryPrice: mark,
      leverage,
      deadline,
      nonce,
    });
    await (await new ethers.Contract(PROXY, PS_ABI, trader).openPosition(
      MARKET, 0, size, mark, leverage, deadline, nonce, sig,
    )).wait(1);
    const ids = await psRead.getUserPositions(trader.address);
    return ids[ids.length - 1];
  };
  const closeTrade = async (trader, positionId, nonce) => {
    const [mark] = await psRead.getMarkPrice(MARKET);
    const deadline = BigInt((await provider.getBlock("latest")).timestamp) + 3600n;
    const sig = await trader.signTypedData(await domain(PROXY), closeTypes, {
      trader: trader.address,
      positionId,
      exitPrice: mark,
      deadline,
      nonce,
    });
    await (await new ethers.Contract(PROXY, PS_ABI, trader).closePosition(
      positionId, mark, deadline, nonce, sig,
    )).wait(1);
  };
  const seedTrader = async (trader, amount) => {
    await fund(trader);
    // Use the old proxy's 1,000,000 XOM balance as the local fork's XOM source
    // (fork-only impersonation; nothing leaves this process).
    await network.provider.send("hardhat_impersonateAccount", [OLD_PROXY]);
    await network.provider.send("hardhat_setBalance", [
      OLD_PROXY,
      "0x" + ethers.parseEther("1").toString(16),
    ]);
    const source = await ethers.getSigner(OLD_PROXY);
    await (await xom.connect(source).transfer(trader.address, amount)).wait(1);
    await network.provider.send("hardhat_stopImpersonatingAccount", [OLD_PROXY]);
    await (await xom.connect(trader).approve(PROXY, amount)).wait(1);
  };

  // ── 1. Reproduce the unit mismatch on the OLD implementation ──────────
  const oldTrader = ethers.Wallet.createRandom().connect(provider);
  await seedTrader(oldTrader, ethers.parseEther("1"));
  const oldPs = new ethers.Contract(PROXY, PS_ABI, oldTrader);
  await (await oldPs.depositMargin(ethers.parseEther("0.02"))).wait(1);
  const oldPositionId = await openTrade(oldTrader, ethers.parseEther("1"), 10n, 1n);
  const oldPos = await psRead.getPosition(oldPositionId);
  const [oldMark] = await psRead.getMarkPrice(MARKET);
  console.log(
    `OLD open 1 XOM @10x at mark ${oldMark}: initialMargin=${oldPos.initialMargin} wei XOM ` +
      `(USD-notional formula would require ${(ethers.parseEther("1") * oldMark) / 10n / ethers.parseEther("1")} "XOM")`,
  );
  assert(
    oldPos.initialMargin < ethers.parseEther("0.001"),
    `old implementation should under-charge margin, got ${oldPos.initialMargin}`,
  );
  await closeTrade(oldTrader, oldPositionId, 2n);
  const oldAccount = await psRead.getAccount(oldTrader.address);
  if (oldAccount.totalCollateral > 0n) {
    await (await oldPs.withdrawMargin(oldAccount.totalCollateral)).wait(1);
  }
  const preState = await snapshotState(
    provider, PROXY,
    bundle.integration.OmniForwarder, "0x000000000000000000000000000000000000dEaD",
  );
  assert(BigInt(preState.totalOpenInterest) === 0n, "fork not flat: OI");
  assert(BigInt(preState.totalBondEscrowed) === 0n, "fork not flat: bonds");
  assert(BigInt(preState.totalTraderCollateral) === 0n, "fork not flat: collateral");
  console.log("old trade closed + withdrawn: proxy flat (OI/bonds/collateral = 0)");

  // ── 2. Run the real upgrade path with the successor key ───────────────
  const plan = await buildUpgradePlan({ ethers, provider, bundle, artifact });
  assertPlanReady(plan);
  assert(plan.runtimeSize <= EIP170_LIMIT, `runtime ${plan.runtimeSize} > EIP170`);
  console.log(`proxy          : ${plan.proxyAddress}`);
  console.log(`old impl       : ${plan.expectedImplementation}`);
  console.log(`old library    : ${plan.expectedLibrary}`);
  console.log(`new runtime    : ${plan.runtimeSize} bytes of ${EIP170_LIMIT}`);
  console.log(`layout keccak  : ${plan.storageLayoutKeccak}`);

  await network.provider.send("hardhat_impersonateAccount", [SUCCESSOR_ADMIN]);
  await network.provider.send("hardhat_setBalance", [
    SUCCESSOR_ADMIN,
    "0x" + ethers.parseEther("20").toString(16),
  ]);
  const admin = await ethers.getSigner(SUCCESSOR_ADMIN);
  const result = await executeUpgrade({
    ethers,
    provider,
    signer: admin,
    bundle,
    artifact,
    plan,
    strictState: true,
  });
  await network.provider.send("hardhat_stopImpersonatingAccount", [SUCCESSOR_ADMIN]);
  console.log("executeUpgrade : pause -> deploy -> upgrade -> unpause -> state checks ALL OK");

  assert(
    (await readImplementation(provider, PROXY)).toLowerCase() ===
      result.implementationAddress.toLowerCase(),
    "implementation slot did not update",
  );
  const code = await provider.getCode(result.implementationAddress);
  assert((code.length - 2) / 2 === plan.runtimeSize, "runtime size mismatch");
  const addrHex = result.libraryAddress.replace(/^0x/i, "").toLowerCase();
  for (const file of Object.keys(artifact.deployedLinkReferences || {})) {
    for (const name of Object.keys(artifact.deployedLinkReferences[file])) {
      if (name !== "PerpetualAccounting") continue;
      for (const ref of artifact.deployedLinkReferences[file][name]) {
        const got = code.slice(2 + ref.start * 2, 2 + ref.start * 2 + ref.length * 2).toLowerCase();
        assert(got === addrHex, `runtime link at ${ref.start} is ${got}, expected ${addrHex}`);
      }
    }
  }
  const implForwarder = new ethers.Contract(
    result.implementationAddress,
    ["function isTrustedForwarder(address) view returns (bool)"],
    provider,
  );
  assert(await implForwarder.isTrustedForwarder(plan.forwarder), "immutable forwarder mismatch");
  const proxiable = new ethers.Contract(
    result.implementationAddress,
    ["function proxiableUUID() view returns (bytes32)"],
    provider,
  );
  assert(
    (await proxiable.proxiableUUID()).toLowerCase() === IMPLEMENTATION_SLOT,
    "new implementation proxiableUUID mismatch",
  );
  let proxyUuidReverted = false;
  try {
    await provider.call({
      to: PROXY,
      data: new ethers.Interface(["function proxiableUUID() view returns (bytes32)"])
        .encodeFunctionData("proxiableUUID"),
    });
  } catch {
    proxyUuidReverted = true;
  }
  assert(proxyUuidReverted, "proxiableUUID through proxy should revert (OZ notDelegated)");
  console.log("proxy proxiableUUID reverts (OZ notDelegated); implementation returns the slot");

  const after = result.after;
  assert(after.paused === false, "proxy stayed paused");
  assert(
    JSON.stringify(preState.roles) === JSON.stringify(after.roles) &&
      JSON.stringify(preState.holders) === JSON.stringify(after.holders),
    "roles changed",
  );
  assert(
    JSON.stringify(preState.markets) === JSON.stringify(after.markets),
    "market/mark changed",
  );
  assert(
    JSON.stringify(preState.fund) === JSON.stringify(after.fund),
    "fund changed",
  );
  console.log("state preserved  : roles, holders, market, mark, fund, pause, forwarder all identical");

  // ── 3. New implementation behavior at the live mark ───────────────────
  const newTrader = ethers.Wallet.createRandom().connect(provider);
  await seedTrader(newTrader, ethers.parseEther("1"));
  const newPs = new ethers.Contract(PROXY, PS_ABI, newTrader);
  await (await newPs.depositMargin(ethers.parseEther("1"))).wait(1);
  const newPositionId = await openTrade(newTrader, ethers.parseEther("1"), 10n, 1n);
  const newPos = await psRead.getPosition(newPositionId);
  const [mark] = await psRead.getMarkPrice(MARKET);
  const marketCfg = await psRead.markets(MARKET);
  const expectedInitialMargin =
    (ethers.parseEther("1") * BigInt(marketCfg.initialMarginBps)) / BPS;
  console.log(
    `NEW open 1 XOM @10x at mark ${mark}: initialMargin=${newPos.initialMargin} wei XOM, ` +
      `notionalValue=${newPos.notionalValue} (expected margin ${expectedInitialMargin})`,
  );
  assert(newPos.notionalValue === ethers.parseEther("1"), "notionalValue != size");
  assert(newPos.initialMargin === expectedInitialMargin, "new margin != 10% of size");
  await closeTrade(newTrader, newPositionId, 2n);
  const account = await psRead.getAccount(newTrader.address);
  const expectedCollateral =
    ethers.parseEther("1") -
    (ethers.parseEther("1") * BigInt(marketCfg.takerFeeBps) * 2n) / BPS;
  assert(account.totalCollateral === expectedCollateral, "token-denominated fees wrong");
  assert((await psRead.getUserPositions(newTrader.address)).length === 0, "position not closed");
  console.log(
    `NEW close      : fees ${ethers.parseEther("1") - expectedCollateral} XOM total, ` +
      `collateral ${account.totalCollateral} wei XOM`,
  );

  console.log("\nREHEARSAL PASSED: upgrade path, state preservation and the unit fix all verified on the fork.");
}

main().catch((error) => {
  console.error(`REHEARSAL FAILED: ${error.message}`);
  process.exitCode = 1;
});
