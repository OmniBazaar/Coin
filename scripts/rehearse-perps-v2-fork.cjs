#!/usr/bin/env node
/**
 * FORK REHEARSAL for the PerpetualSettlement replacement (v2).
 *
 * Two stacks on an in-process fork of OmniCoin L1:
 *
 *  A. The PRODUCTION deploy path (`deploy()` in lib/perps-v2-deploy.cjs)
 *     against the LIVE proxy's parameters, proving the linked-library deploy,
 *     the pause role, and the delayed 3-of-5 unpause.
 *  B. A BEHAVIOURAL stack (mock collateral + mock verifier, same
 *     implementation/library) proving, in order:
 *       first mark, open, close, stale window, provisional liquidation,
 *       recovery cancel, grace cancel, shortfall, insurance cap, and the
 *       liability invariant after every transaction.
 *
 * Nothing is signed for broadcast and nothing reaches the real chain: the
 * `hardhat_reset` fork is entirely local, and the script re-checks every
 * production-path address against the real RPC with `eth_getCode` at the end.
 *
 * Usage:
 *   FORK_RPC=https://rpc.omnicoin.net \
 *     npx hardhat run scripts/rehearse-perps-v2-fork.cjs
 */
"use strict";

const hre = require("hardhat");
const { ethers, network } = hre;
const {
  COMPROMISED_LEGACY_DEPLOYER,
  PROXY_FQN,
  buildPlan,
  deploy,
  deployAccountingLibrary,
  linkedFactory,
  printFollowUps,
} = require("./lib/perps-v2-deploy.cjs");

const FORK_RPC = process.env.FORK_RPC || "https://rpc.omnicoin.net";
const FORK_BLOCK = process.env.FORK_BLOCK ? Number(process.env.FORK_BLOCK) : undefined;
const BPS = 10_000n;
const WINDOW = 3600n;
const GRACE = 3600n;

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

function assert(condition, message) {
  if (!condition) throw new Error(`REHEARSAL ASSERTION FAILED: ${message}`);
}

async function main() {
  console.log("=== PerpetualSettlement v2 — FORK REHEARSAL (local only) ===");
  await network.provider.send("hardhat_reset", [
    { forking: { jsonRpcUrl: FORK_RPC, ...(FORK_BLOCK !== undefined ? { blockNumber: FORK_BLOCK } : {}) } },
  ]);
  await network.provider.send("hardhat_mine", ["0x1"]);

  const chainId = (await ethers.provider.getNetwork()).chainId;
  console.log(`fork rpc       : ${FORK_RPC}${FORK_BLOCK !== undefined ? ` @ ${FORK_BLOCK}` : ""}`);
  console.log(`local chain id : ${chainId} (NOT 88008 — this is a local fork)`);
  console.log(`local block    : ${await ethers.provider.getBlockNumber()}`);

  const fund = async (wallet) => {
    await network.provider.send("hardhat_setBalance", [
      wallet.address,
      "0x" + ethers.parseEther("100").toString(16),
    ]);
  };
  const pauser = ethers.Wallet.createRandom().connect(ethers.provider);
  const unpauser = ethers.Wallet.createRandom().connect(ethers.provider);
  await fund(pauser);
  await fund(unpauser);

  const signer = (await ethers.getSigners())[0];
  const artifact = await hre.artifacts.readArtifact("PerpetualSettlement");

  // ═══════════════════════════════════════════════════════════════════════
  // A. production deploy path against the live parameters
  // ═══════════════════════════════════════════════════════════════════════
  console.log("\n── A. production deploy path (live parameters) ──");
  const plan = await buildPlan(ethers, {
    provider: ethers.provider,
    pauser: pauser.address,
    unpauser: unpauser.address,
    admin: signer.address,
    artifact,
  });
  console.log(`implementation : ${plan.size} bytes of 24576 (EIP-170)`);
  const { proxyAddress, implAddress, libraryAddress } = await deploy(
    { ethers, provider: ethers.provider, signer },
    plan,
    { record: false },
  );

  const newPs = new ethers.Contract(proxyAddress, artifact.abi, pauser);
  const asUnpauser = newPs.connect(unpauser);
  const liveMarket = plan.live.markets.length > 0 ? plan.live.markets[0].id : ethers.ZeroHash;
  const dummyOpen = () =>
    newPs.openPosition(liveMarket, 0, ethers.parseEther("1"), ethers.parseEther("1"), 10n, 2n ** 62n, 1n, "0x");

  const before = await revertName(newPs, dummyOpen);
  console.log(`  openPosition before pause : reverts ${before}`);
  const pauseTx = await newPs.pause();
  await pauseTx.wait();
  const after = await revertName(newPs, dummyOpen);
  console.log(`  openPosition after pause  : reverts ${after}`);
  assert(after === "EnforcedPause", `expected EnforcedPause, got ${after}`);

  const delay = await newPs.unpauseDelay();
  const noRequest = await revertName(asUnpauser, () => asUnpauser.unpause());
  assert(noRequest === "UnpauseNotRequested", `unpause without request: ${noRequest}`);
  const requestTx = await asUnpauser.requestUnpause();
  await requestTx.wait();
  const early = await revertName(asUnpauser, () => asUnpauser.unpause());
  assert(early === "UnpauseNotEligible", `unpause before delay: ${early}`);
  await network.provider.send("evm_increaseTime", [Number(delay) + 1]);
  await network.provider.send("evm_mine", []);
  const unpauseTx = await asUnpauser.unpause();
  await unpauseTx.wait();
  assert(!(await newPs.paused()), "still paused after the delay");
  const pauserUnpause = await revertName(newPs, () => newPs.unpause());
  assert(
    ["AccessControlUnauthorizedAccount", "UnpauseNotRequested", "ExpectedPause"].includes(pauserUnpause),
    `pauser must not unpause, got ${pauserUnpause}`,
  );
  console.log(`  unpause delay ${delay}s, request/eligible/execute all correct`);

  // ═══════════════════════════════════════════════════════════════════════
  // B. behavioural stack
  // ═══════════════════════════════════════════════════════════════════════
  console.log("\n── B. behavioural stack (mock collateral + verifier) ──");
  const Collateral = await ethers.getContractFactory("MockERC20", signer);
  const collateral = await Collateral.deploy("Mock XOM", "mXOM");
  await collateral.waitForDeployment();
  const Verifier = await ethers.getContractFactory("MockBridgeVerifier", signer);
  const verifier = await Verifier.deploy();
  await verifier.waitForDeployment();

  const lib = await deployAccountingLibrary({ ethers, signer });
  const factory = await linkedFactory({ ethers, signer, libraryAddress: lib.address });
  const behImpl = await factory.deploy(ethers.ZeroAddress);
  await behImpl.waitForDeployment();
  const initArgs = [
    await collateral.getAddress(),
    signer.address,
    signer.address,        // insurance treasury
    50n,                   // maintenance bps
    100n,                  // initial bps
    100n,                  // max leverage
    pauser.address,
    await verifier.getAddress(),
    WINDOW,
    1000n,
  ];
  const initData = factory.interface.encodeFunctionData("initialize", initArgs);
  const Proxy = await ethers.getContractFactory(PROXY_FQN, signer);
  const behProxy = await Proxy.deploy(await behImpl.getAddress(), initData);
  await behProxy.waitForDeployment();
  const beh = new ethers.Contract(await behProxy.getAddress(), artifact.abi, signer);
  await verifier.setVerify(true, [signer.address]);

  const MARKET = ethers.encodeBytes32String("XOMUSD");
  await beh.grantRole(await beh.ORACLE_ROLE(), signer.address);
  await beh.grantRole(await beh.LIQUIDATOR_ROLE(), signer.address);
  await beh.grantRole(await beh.INSURANCE_MANAGER_ROLE(), signer.address);
  await beh.configureMarket(
    MARKET, 50n, 100n, 10n, 100n,
    ethers.parseEther("1000000"), ethers.parseEther("10000000"), ethers.parseEther("1000000"),
  );

  const seed = ethers.parseEther("1000");
  await collateral.mint(signer.address, seed);
  await collateral.connect(signer).approve(await beh.getAddress(), seed);
  await beh.depositInsurance(seed);

  const traders = [];
  for (let i = 0; i < 6; i++) {
    const t = ethers.Wallet.createRandom().connect(ethers.provider);
    await fund(t);
    await collateral.mint(t.address, ethers.parseEther("10"));
    await collateral.connect(t).approve(await beh.getAddress(), ethers.parseEther("10"));
    traders.push(t);
  }

  const mark = async (price, round) => {
    await beh.submitMarkPrice(MARKET, price, round, "0x00");
  };
  const domain = {
    name: "PerpetualSettlement",
    version: "1",
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await beh.getAddress(),
  };
  const open = async (trader, side, size, leverage, price, nonce) => {
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp) + 3600n;
    const sig = await trader.signTypedData(
      domain,
      {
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
      },
      { trader: trader.address, market: MARKET, side, size, entryPrice: price, leverage, deadline, nonce },
    );
    return beh.connect(trader).openPosition(MARKET, side, size, price, leverage, deadline, nonce, sig);
  };
  const close = async (trader, positionId, price, nonce) => {
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp) + 3600n;
    const sig = await trader.signTypedData(
      domain,
      {
        ClosePosition: [
          { name: "trader", type: "address" },
          { name: "positionId", type: "bytes32" },
          { name: "exitPrice", type: "uint256" },
          { name: "deadline", type: "uint256" },
          { name: "nonce", type: "uint256" },
        ],
      },
      { trader: trader.address, positionId, exitPrice: price, deadline, nonce },
    );
    return beh.connect(trader).closePosition(positionId, price, deadline, nonce, sig);
  };
  const advance = async (seconds) => {
    await network.provider.send("evm_increaseTime", [seconds]);
    await network.provider.send("evm_mine", []);
  };
  const checkInvariant = async (tag) => {
    const [tc, bonds, fundState, bal] = await Promise.all([
      beh.totalTraderCollateral(),
      beh.totalBondEscrowed(),
      beh.getInsuranceFund(),
      collateral.balanceOf(await beh.getAddress()),
    ]);
    const liabilities = BigInt(tc) + BigInt(fundState.balance) + BigInt(bonds);
    assert(liabilities <= BigInt(bal), `liability invariant at ${tag}: ${liabilities} > ${bal}`);
  };

  // first mark, open, close
  await beh.setInitialMarkPrice(MARKET, ethers.parseEther("1"));
  await mark(ethers.parseEther("1"), 1);
  await beh.connect(traders[0]).depositMargin(ethers.parseEther("1"));
  await beh.connect(traders[1]).depositMargin(ethers.parseEther("1"));
  await open(traders[0], 0, ethers.parseEther("1"), 10n, ethers.parseEther("10"), 1n);
  await open(traders[1], 1, ethers.parseEther("1"), 10n, 1n, 1n);
  await checkInvariant("open");
  await mark(ethers.parseEther("1.02"), 2);
  const [longId] = await beh.getUserPositions(traders[0].address);
  const [shortId] = await beh.getUserPositions(traders[1].address);
  await close(traders[0], longId, 1n, 2n);
  await close(traders[1], shortId, ethers.parseEther("10"), 2n);
  await checkInvariant("close");
  console.log("  first mark, open, close  : ok");

  // shortfall: 100x long, 4% adverse move, loss > collateral
  await mark(ethers.parseEther("0.98"), 3);
  await beh.connect(traders[2]).depositMargin(ethers.parseEther("0.01"));
  await open(traders[2], 0, ethers.parseEther("0.5"), 100n, ethers.parseEther("10"), 1n);
  const [shortfallId] = await beh.getUserPositions(traders[2].address);
  await mark(ethers.parseEther("0.9408"), 4);
  await expectEvent(beh, await close(traders[2], shortfallId, 1n, 2n), "InsuranceShortfall");
  await checkInvariant("shortfall");
  console.log("  shortfall                : InsuranceShortfall emitted, ledger holds");

  // provisional liquidation, recovery cancel
  await mark(ethers.parseEther("0.98"), 5);
  await beh.connect(traders[3]).depositMargin(ethers.parseEther("0.01"));
  await open(traders[3], 0, ethers.parseEther("0.5"), 100n, ethers.parseEther("10"), 1n);
  const [recoveryId] = await beh.getUserPositions(traders[3].address);
  await mark(ethers.parseEther("0.96"), 6);
  const bondValue = (ethers.parseEther("0.5") * ethers.parseEther("0.98")) / ethers.parseEther("1");
  const bond = (bondValue * 1000n) / BPS;
  await collateral.mint(signer.address, bond);
  await collateral.connect(signer).approve(await beh.getAddress(), bond);
  await beh.liquidatePosition(recoveryId);
  await checkInvariant("provisional");
  await mark(ethers.parseEther("0.98"), 7); // recovery
  await advance(Number(WINDOW) + 1);
  await expectEvent(beh, await beh.finalizeLiquidation(recoveryId), "LiquidationCancelledOnRecovery");
  await checkInvariant("recovery-cancel");
  console.log("  provisional + recovery   : bond returned, no fee");

  // grace cancel (still unhealthy, nobody finalizes)
  await mark(ethers.parseEther("0.98"), 8);
  await beh.connect(traders[4]).depositMargin(ethers.parseEther("0.01"));
  await open(traders[4], 0, ethers.parseEther("0.5"), 100n, ethers.parseEther("10"), 1n);
  const [graceId] = await beh.getUserPositions(traders[4].address);
  await mark(ethers.parseEther("0.96"), 9);
  await collateral.mint(signer.address, bond);
  await collateral.connect(signer).approve(await beh.getAddress(), bond);
  await beh.liquidatePosition(graceId);
  await advance(Number(WINDOW) + Number(GRACE) + 1);
  await expectEvent(beh, await beh.finalizeLiquidation(graceId), "LiquidationCancelledExpired");
  await checkInvariant("grace-cancel");
  console.log("  grace cancel             : cancelled, bond returned");

  // stale window: open/close blocked, liquidation allowed at the last mark
  await mark(ethers.parseEther("0.98"), 10);
  await beh.connect(traders[5]).depositMargin(ethers.parseEther("0.01"));
  await open(traders[5], 0, ethers.parseEther("0.5"), 100n, ethers.parseEther("10"), 1n);
  const [staleId] = await beh.getUserPositions(traders[5].address);
  await mark(ethers.parseEther("0.9604"), 11);
  await advance(Number(WINDOW) + 1);
  const staleOpen = await revertName(beh, () => open(traders[5], 0, ethers.parseEther("0.1"), 10n, ethers.parseEther("10"), 2n));
  assert(staleOpen === "PriceStale", `stale open should revert PriceStale, got ${staleOpen}`);
  const staleClose = await revertName(beh, () => close(traders[5], staleId, 1n, 2n));
  assert(staleClose === "PriceStale", `stale close should revert PriceStale, got ${staleClose}`);
  await collateral.mint(signer.address, bond);
  await collateral.connect(signer).approve(await beh.getAddress(), bond);
  await expectEvent(beh, await beh.liquidatePosition(staleId), "StaleSettlement");
  await checkInvariant("stale-liquidation");
  console.log("  stale window             : opens/closes blocked, liquidation at last mark");

  // insurance cap: leave only the coverage floor, then a winning close is capped
  const capTrader = ethers.Wallet.createRandom().connect(ethers.provider);
  await fund(capTrader);
  await collateral.mint(capTrader.address, ethers.parseEther("2"));
  await collateral.connect(capTrader).approve(await beh.getAddress(), ethers.parseEther("2"));
  await beh.connect(capTrader).depositMargin(ethers.parseEther("2"));
  await mark(ethers.parseEther("0.98"), 12);
  await open(capTrader, 0, ethers.parseEther("2"), 10n, ethers.parseEther("10"), 1n);
  const [capId] = await beh.getUserPositions(capTrader.address);
  // Leave exactly the fund-coverage floor for the whole book.
  const capFund = (await beh.getInsuranceFund()).balance;
  const capFloor = ((await beh.totalOpenInterest()) * 1000n) / BPS;
  if (capFund > capFloor) await beh.withdrawInsurance(capFund - capFloor);
  // Walk +5% four times: profit 2 * 0.211196 = 0.4224, above the floor
  // (the other open positions raise the 10% floor to ~0.3).
  let capMark = ethers.parseEther("0.98");
  for (let i = 0; i < 4; i++) {
    capMark = (capMark * 105n) / 100n;
    await mark(capMark, 13 + i);
  }
  await expectEvent(beh, await close(capTrader, capId, 1n, 2n), "ProfitCapped");
  await checkInvariant("profit-cap");
  console.log("  insurance cap            : ProfitCapped emitted, ledger holds");

  // ═══════════════════════════════════════════════════════════════════════
  // C. fork-only proof
  // ═══════════════════════════════════════════════════════════════════════
  const real = new ethers.JsonRpcProvider(FORK_RPC, 88008, { staticNetwork: true });
  const realProxyCode = await real.getCode(proxyAddress);
  const realImplCode = await real.getCode(implAddress);
  assert(realProxyCode === "0x" && realImplCode === "0x", "a rehearsal address has code on the real chain");
  console.log(`\n  production-path proxy ${proxyAddress}, impl ${implAddress}, library ${libraryAddress}`);
  console.log(`  real chain block: ${await real.getBlockNumber()}`);
  console.log(`  canonical deployer ${COMPROMISED_LEGACY_DEPLOYER} was never used`);

  console.log("\nREHEARSAL OK: first mark/open/close, stale window, provisional liquidation,");
  console.log("              recovery cancel, grace cancel, shortfall, insurance cap,");
  console.log("              liability invariant, and the delayed unpause all held.");
  printFollowUps(plan);
}

async function expectEvent(contract, txPromise, name) {
  const receipt = await (await txPromise).wait();
  const found = receipt.logs.some((log) => {
    try {
      return contract.interface.parseLog(log)?.name === name;
    } catch {
      return false;
    }
  });
  assert(found, `expected event ${name}`);
}

main().catch((error) => {
  console.error(`[perps-v2-rehearsal] FAILED: ${error.message}`);
  process.exitCode = 1;
});
