/**
 * @file perps-price-binding.poc.test.ts
 * @description REGRESSION TEST for the perps price-binding defect.
 *
 * History: the deployed `PerpetualSettlement` (proxy `0x25d1DcA5909d8106cF54395763d3D221B52af5B5`,
 * chain 88008) trusted the prices a trader supplied in the EIP-712 payload. `openPosition`
 * sized `notionalValue` and `initialMargin` from the trader's `entryPrice`, and
 * `closePosition` credited `size * (exitPrice - entryPrice) / 1e18` straight into
 * `account.totalCollateral`. A trader could open with `entryPrice = 1` (zero margin),
 * close with `exitPrice = 1e25`, and withdraw real XOM from the contract.
 *
 * The fix binds both sides to `markPrices[market].price` (the committee-signed median):
 * the signed `entryPrice`/`exitPrice` fields are kept for ABI/signature compatibility but
 * are ignored, and a zero-notional position can no longer open.
 *
 * This file still runs the ORIGINAL exploit attempt against a local fork of the real
 * chain, but executes the *fixed source* by installing the locally compiled bytecode at
 * the proxy address with `hardhat_setCode` (local in-process state only — nothing is
 * deployed, signed for broadcast, or written to the live chain). It then asserts the
 * attacker ends with no profit.
 *
 * RUN (never in ordinary CI — skipped unless FORK_RPC is set):
 *
 *   FORK_RPC=https://rpc.omnicoin.net \
 *   npx hardhat test test/security/perps-price-binding.poc.test.ts
 *
 * FORK_BLOCK is optional and defaults to 2,986,030 — the block immediately after the
 * last live oracle update, so the mark price passes the contract's one-hour staleness
 * rule. Pin a different block with FORK_BLOCK only if that block's mark is fresh;
 * otherwise open/close revert with `PriceStale` before the price-binding logic is
 * reached.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const hre = require('hardhat');
const { ethers, network } = hre;

const FORK_RPC = process.env.FORK_RPC;
// Default pins the fork right after the last mark-price update (mark ts 1794318302,
// fork block ts 1794318307) so the fixed contract's staleness check passes.
const FORK_BLOCK = process.env.FORK_BLOCK ? Number(process.env.FORK_BLOCK) : 2_986_030;

// Local fork only. Ordinary CI has no FORK_RPC and skips without touching any network.
const describeFork = FORK_RPC ? describe : describe.skip;

const PERPS = '0x25d1DcA5909d8106cF54395763d3D221B52af5B5';
const XOM = '0x1eE61487F08F715055358A1F020A86c9E571ED78';
// Real XOM holder used only to hand the attacker principal for the funded scenarios.
const XOM_SOURCE = '0x664B6347a69A22b35348D42E4640CA92e1609378'; // oddaoTreasury

// The live market key. `markets(...)` reports the display name "XOM-USD".
const MARKET = ethers.encodeBytes32String('XOMUSD');

const SIDE_LONG = 0;

const PERPS_ABI = [
  'event PositionOpened(bytes32 indexed positionId, address indexed trader, bytes32 indexed market, uint8 side, uint256 size, uint256 entryPrice, uint256 leverage)',
  'event PositionClosed(bytes32 indexed positionId, address indexed trader, int256 realizedPnL, uint256 exitPrice)',
  'event MarginWithdrawn(address indexed account, uint256 amount, uint256 remainingCollateral)',
  'function openPosition(bytes32 market, uint8 side, uint256 size, uint256 entryPrice, uint256 leverage, uint256 deadline, uint256 nonce, bytes signature)',
  'function closePosition(bytes32 positionId, uint256 exitPrice, uint256 deadline, uint256 nonce, bytes signature)',
  'function withdrawMargin(uint256 amount)',
  'function depositMargin(uint256 amount)',
  'function markets(bytes32) view returns (string name, address token, uint256 maintenanceMarginBps, uint256 initialMarginBps, uint256 takerFeeBps, uint256 makerFeeBps, uint256 maxLeverage, uint256 maxPositionSize, bool active)',
  'function markPrices(bytes32) view returns (uint256 price, uint256 timestamp, uint256 oracleRound)',
  'function minPositionSize() view returns (uint256)',
  'function maxPriceAge() view returns (uint256)',
  'function accounts(address) view returns (uint256 totalCollateral, uint256 usedMargin, uint256 availableMargin, int256 unrealizedPnL, uint256 accountValue, uint256 maintenanceMarginRequired, uint256 healthFactor, uint256 totalNotional, uint256 positionCount, uint256 lastUpdated)',
  'function positions(bytes32) view returns (bytes32 market, address trader, uint8 side, uint256 size, uint256 entryPrice, uint256 leverage, uint256 notionalValue, uint256 initialMargin, uint256 maintenanceMargin, int256 unrealizedPnL, uint256 openedAt, uint256 lastUpdated)',
  'function userPositions(address, uint256) view returns (bytes32)',
  'function userNonces(address) view returns (uint256)',
  'function paused() view returns (bool)',
  'function OPEN_POSITION_TYPEHASH() view returns (bytes32)',
  'function CLOSE_POSITION_TYPEHASH() view returns (bytes32)',
  'function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)',
  'error InsufficientMargin(uint256 required, uint256 available)',
  'error ZeroInitialMargin()',
  'error PriceZero(bytes32 market)',
  'error PriceStale(bytes32 market, uint256 timestamp)',
];

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

// Field order copied from the contract source, not from memory.
const OPEN_POSITION_TYPES = {
  OpenPosition: [
    { name: 'trader', type: 'address' },
    { name: 'market', type: 'bytes32' },
    { name: 'side', type: 'uint8' },
    { name: 'size', type: 'uint256' },
    { name: 'entryPrice', type: 'uint256' },
    { name: 'leverage', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
};

const CLOSE_POSITION_TYPES = {
  ClosePosition: [
    { name: 'trader', type: 'address' },
    { name: 'positionId', type: 'bytes32' },
    { name: 'exitPrice', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
};

describeFork('PerpetualSettlement — trader-supplied price cannot mint collateral (FORK REGRESSION)', function () {
  this.timeout(600_000);

  let perps: any;
  let xom: any;
  let markPrice: bigint;
  let minPositionSize: bigint;
  let maxPositionSize: bigint;
  let marketMaxLeverage: bigint;
  let domain: any;
  let forkBlock: number;
  const results: any = {};

  let forked = false;
  beforeEach(async function () {
    // ---- local fork only -------------------------------------------------
    await network.provider.send('hardhat_reset', [
      {
        forking: {
          jsonRpcUrl: FORK_RPC,
          ...(FORK_BLOCK !== undefined ? { blockNumber: FORK_BLOCK } : {}),
        },
      },
    ]);
    // Reads at the fork block itself trip EDR's "no hardfork history for chain 88008"
    // check; one locally mined block puts `latest` above the fork point.
    await network.provider.send('hardhat_mine', ['0x1']);

    // Install the FIXED implementation bytecode at the proxy address. Same storage
    // layout, so the live fork state (collateral, mark price, token balances) is
    // preserved; only the logic changes. Local in-process mutation, never broadcast.
    const artifact = await hre.artifacts.readArtifact('PerpetualSettlement');
    await network.provider.send('hardhat_setCode', [PERPS, artifact.deployedBytecode]);

    const [deployerSigner] = await ethers.getSigners();
    perps = new ethers.Contract(PERPS, PERPS_ABI, deployerSigner);
    xom = new ethers.Contract(XOM, ERC20_ABI, deployerSigner);

    forkBlock = FORK_BLOCK ?? (await ethers.provider.getBlockNumber()) - 1;

    expect(await xom.symbol()).to.equal('XOM');
    expect(await xom.decimals()).to.equal(18n);
    expect(await perps.paused()).to.equal(false);
    const codeNow = (await ethers.provider.getCode(PERPS)).toLowerCase();
    expect(codeNow).to.equal(artifact.deployedBytecode.toLowerCase());

    const market = await perps.markets(MARKET);
    expect(market.active, 'market not active at fork block').to.equal(true);
    expect(market.name).to.equal('XOM-USD');
    expect(market.token.toLowerCase()).to.equal(XOM.toLowerCase());

    markPrice = (await perps.markPrices(MARKET)).price;
    minPositionSize = await perps.minPositionSize();
    maxPositionSize = market.maxPositionSize;
    marketMaxLeverage = market.maxLeverage;

    // The fixed code must be able to trade: the fork mark must be inside the
    // contract's staleness window.
    const block = await ethers.provider.getBlock('latest');
    const markTs = (await perps.markPrices(MARKET)).timestamp;
    expect(block!.timestamp).to.be.lte(Number(markTs) + Number(await perps.maxPriceAge()));

    // ---- EIP-712 domain, read from the contract itself -------------------
    const d = await perps.eip712Domain();
    domain = {
      name: d.name,
      version: d.version,
      chainId: d.chainId,
      verifyingContract: d.verifyingContract,
    };

    // The typehashes the test signs against must be the compiled ones.
    expect(ethers.keccak256(ethers.toUtf8Bytes(
      'OpenPosition(address trader,bytes32 market,uint8 side,uint256 size,uint256 entryPrice,uint256 leverage,uint256 deadline,uint256 nonce)'
    ))).to.equal(await perps.OPEN_POSITION_TYPEHASH());
    expect(ethers.keccak256(ethers.toUtf8Bytes(
      'ClosePosition(address trader,bytes32 positionId,uint256 exitPrice,uint256 deadline,uint256 nonce)'
    ))).to.equal(await perps.CLOSE_POSITION_TYPEHASH());

    if (forked) return;
    forked = true;
    console.log(`\n  fork block          ${forkBlock}`);
    console.log(`  hardhat block       ${await ethers.provider.getBlockNumber()}`);
    console.log(`  chain id (local)    ${(await ethers.provider.getNetwork()).chainId}`);
    console.log(`  eip712 domain       ${domain.name} v${domain.version} chain ${domain.chainId} ${domain.verifyingContract}`);
    console.log(`  mark price          ${markPrice}`);
    console.log(`  minPositionSize     ${minPositionSize}`);
    console.log(`  maxPositionSize     ${maxPositionSize}`);
    console.log(`  market maxLeverage  ${marketMaxLeverage}`);
    console.log(`  perps XOM balance   ${ethers.formatEther(await xom.balanceOf(PERPS))}`);
    console.log(`  executor            FIXED source bytecode installed via hardhat_setCode`);
  });

  async function freshAttacker(seedLabel: string, gasXom = ethers.parseEther('100')) {
    const wallet = ethers.Wallet.createRandom().connect(ethers.provider);
    await network.provider.send('hardhat_setBalance', [
      wallet.address,
      '0x' + gasXom.toString(16),
    ]);
    console.log(`  [${seedLabel}] attacker ${wallet.address} gas ${ethers.formatEther(gasXom)} XOM`);
    return wallet;
  }

  function signOpen(wallet: any, p: any) {
    return wallet.signTypedData(domain, OPEN_POSITION_TYPES, p);
  }
  function signClose(wallet: any, p: any) {
    return wallet.signTypedData(domain, CLOSE_POSITION_TYPES, p);
  }
  function findLog(receipt: any, name: string) {
    return receipt.logs
      .map((l: any) => { try { return perps.interface.parseLog(l); } catch { return null; } })
      .find((e: any) => e && e.name === name);
  }

  it('EXPLOIT A: zero capital + entryPrice = 1 can no longer open an unfunded position', async function () {
    const attacker = await freshAttacker('A');
    const attackerPerps = perps.connect(attacker);

    const perpsBefore = await xom.balanceOf(PERPS);
    const attackerBefore = await xom.balanceOf(attacker.address);
    expect(attackerBefore, 'attacker must start with no XOM tokens').to.equal(0n);
    expect((await perps.accounts(attacker.address)).totalCollateral).to.equal(0n);

    // The original exploit: size >= minPositionSize, entryPrice = 1 wei.
    // Pre-fix: notional = 1e17 * 1 / 1e18 = 0 => initialMargin = 0 => no deposit.
    // Post-fix: entry is the mark, so the margin requirement is real.
    const size = ethers.parseEther('0.1'); // 1e17
    expect(size).to.be.gte(minPositionSize);
    expect(size).to.be.lte(maxPositionSize);
    const entryPrice = 1n;

    const now = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
    const deadline = now + 3600n;
    const openPayload = {
      trader: attacker.address,
      market: MARKET,
      side: SIDE_LONG,
      size,
      entryPrice,
      leverage: marketMaxLeverage,
      deadline,
      nonce: 1n,
    };

    // The trader signs their own fabricated entry price; the contract ignores it.
    const sigOpen = await signOpen(attacker, openPayload);
    // Token-denominated accounting: the position notional is the XOM size.
    const expectedNotional = size;
    const expectedMargin = expectedNotional / marketMaxLeverage;

    await expect(
      attackerPerps.openPosition(
        MARKET, SIDE_LONG, size, entryPrice, marketMaxLeverage, deadline, 1n, sigOpen,
        { gasLimit: 3_000_000 }
      )
    ).to.be.revertedWithCustomError(perps, 'InsufficientMargin');

    const acctAfter = await perps.accounts(attacker.address);
    const attackerAfter = await xom.balanceOf(attacker.address);

    console.log(`  [A] open at entry=1 reverted InsufficientMargin (required ${expectedMargin}, available 0)`);
    console.log(`  [A] positionCount   ${acctAfter.positionCount}`);
    console.log(`  [A] attacker XOM    ${attackerBefore} -> ${attackerAfter} (delta ${attackerAfter - attackerBefore})`);

    expect(acctAfter.positionCount).to.equal(0n);
    expect(acctAfter.totalCollateral).to.equal(0n);
    // No token profit, and no position to close at an invented exit price.
    expect(attackerAfter - attackerBefore).to.equal(0n);
    expect(await xom.balanceOf(PERPS)).to.equal(perpsBefore);

    results.exploitA = {
      forkBlock,
      perpsBefore: perpsBefore.toString(),
      markPrice: markPrice.toString(),
      entryPrice: entryPrice.toString(),
      expectedMargin: expectedMargin.toString(),
      attackerDelta: (attackerAfter - attackerBefore).toString(),
    };
  });

  it('EXPLOIT B: exitPrice = 1e25 can no longer credit self-signed collateral', async function () {
    const attacker = await freshAttacker('B');
    const attackerPerps = perps.connect(attacker);

    // Fund real margin so the position can open honestly at the mark.
    const principal = ethers.parseEther('1');
    await network.provider.send('hardhat_impersonateAccount', [XOM_SOURCE]);
    await network.provider.send('hardhat_setBalance', [XOM_SOURCE, '0x' + ethers.parseEther('10').toString(16)]);
    const source = await ethers.getSigner(XOM_SOURCE);
    await (await xom.connect(source).transfer(attacker.address, principal)).wait();
    await network.provider.send('hardhat_stopImpersonatingAccount', [XOM_SOURCE]);

    const perpsBefore = await xom.balanceOf(PERPS);
    await (await xom.connect(attacker).approve(PERPS, principal, { gasLimit: 200_000 })).wait();
    await (await attackerPerps.depositMargin(principal, { gasLimit: 1_000_000 })).wait();

    const size = ethers.parseEther('1'); // notional == mark at entry
    const entryPrice = 1n; // the lie: ignored by the fixed contract
    const now = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
    const deadline = now + 3600n;
    const openPayload = {
      trader: attacker.address, market: MARKET, side: SIDE_LONG, size,
      entryPrice, leverage: marketMaxLeverage, deadline, nonce: 1n,
    };
    const rcOpen = await (await attackerPerps.openPosition(
      MARKET, SIDE_LONG, size, entryPrice, marketMaxLeverage, deadline, 1n,
      await signOpen(attacker, openPayload), { gasLimit: 3_000_000 }
    )).wait();

    const opened = findLog(rcOpen, 'PositionOpened');
    expect(opened, 'PositionOpened not emitted').to.not.equal(undefined);
    const positionId = opened.args.positionId;
    const pos = await perps.positions(positionId);

    // The open executed at the mark, not at the signed entryPrice = 1.
    expect(pos.entryPrice).to.equal(markPrice);
    expect(opened.args.entryPrice).to.equal(markPrice);
    expect(pos.notionalValue).to.equal(size);
    expect(pos.initialMargin).to.be.gt(0n);

    // The original exploit's exit: an invented 1e25 price.
    const exitPrice = 10n ** 25n;
    const closePayload = {
      trader: attacker.address, positionId,
      exitPrice, deadline: deadline + 3600n, nonce: 2n,
    };
    const rcClose = await (await attackerPerps.closePosition(
      positionId, exitPrice, deadline + 3600n, 2n,
      await signClose(attacker, closePayload), { gasLimit: 3_000_000 }
    )).wait();
    const closed = findLog(rcClose, 'PositionClosed');
    const realizedPnl: bigint = closed.args.realizedPnL;
    const acctAfterClose = await perps.accounts(attacker.address);

    // The close executed at the mark, so the fabricated exit produced zero P&L.
    expect(closed.args.exitPrice).to.equal(markPrice);
    expect(realizedPnl).to.equal(0n);
    expect(acctAfterClose.totalCollateral).to.equal(principal);

    await (await attackerPerps.withdrawMargin(acctAfterClose.totalCollateral, { gasLimit: 3_000_000 })).wait();

    const attackerAfter = await xom.balanceOf(attacker.address);
    const perpsAfter = await xom.balanceOf(PERPS);

    console.log(`  [B] position        size=${pos.size} entry=${pos.entryPrice} (mark) notional=${pos.notionalValue} initialMargin=${pos.initialMargin}`);
    console.log(`  [B] signed entry    ${entryPrice} (ignored)`);
    console.log(`  [B] signed exit     ${exitPrice} (ignored)`);
    console.log(`  [B] realizedPnL     ${realizedPnl} (${ethers.formatEther(realizedPnl)} XOM)`);
    console.log(`  [B] attacker XOM    ${principal} principal -> ${attackerAfter} (profit ${attackerAfter - principal})`);
    console.log(`  [B] perps XOM       ${perpsBefore} -> ${perpsAfter} (delta ${perpsAfter - perpsBefore})`);

    // The attacker gets exactly their principal back — never the fabricated P&L.
    expect(attackerAfter).to.equal(principal);
    expect(attackerAfter - principal).to.be.lte(0n);
    expect(perpsAfter).to.equal(perpsBefore);

    results.exploitB = {
      size: size.toString(),
      signedEntryPrice: entryPrice.toString(),
      signedExitPrice: exitPrice.toString(),
      executedEntryPrice: pos.entryPrice.toString(),
      executedExitPrice: closed.args.exitPrice.toString(),
      realizedPnl: realizedPnl.toString(),
      principal: principal.toString(),
      attackerFinal: attackerAfter.toString(),
      attackerProfit: (attackerAfter - principal).toString(),
    };
  });

  it('CONTROL: honest round trip (open at the mark, close at the mark) still works and nets ~0', async function () {
    const attacker = await freshAttacker('C');
    const attackerPerps = perps.connect(attacker);

    const principal = ethers.parseEther('1');
    await network.provider.send('hardhat_impersonateAccount', [XOM_SOURCE]);
    await network.provider.send('hardhat_setBalance', [XOM_SOURCE, '0x' + ethers.parseEther('10').toString(16)]);
    const source = await ethers.getSigner(XOM_SOURCE);
    await (await xom.connect(source).transfer(attacker.address, principal)).wait();
    await network.provider.send('hardhat_stopImpersonatingAccount', [XOM_SOURCE]);

    await (await xom.connect(attacker).approve(PERPS, principal, { gasLimit: 200_000 })).wait();
    await (await attackerPerps.depositMargin(principal, { gasLimit: 1_000_000 })).wait();

    const size = ethers.parseEther('1'); // notional == mark at entry
    const entry = markPrice;
    const now = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
    const deadline = now + 3600n;
    const openPayload = {
      trader: attacker.address, market: MARKET, side: SIDE_LONG, size,
      entryPrice: entry, leverage: marketMaxLeverage, deadline, nonce: 1n,
    };
    const rcOpen = await (await attackerPerps.openPosition(
      MARKET, SIDE_LONG, size, entry, marketMaxLeverage, deadline, 1n,
      await signOpen(attacker, openPayload), { gasLimit: 3_000_000 }
    )).wait();

    const opened = findLog(rcOpen, 'PositionOpened');
    expect(opened, 'PositionOpened not emitted').to.not.equal(undefined);
    const positionId = opened.args.positionId;
    const pos = await perps.positions(positionId);
    expect(pos.entryPrice).to.equal(markPrice);
    expect(pos.initialMargin).to.be.gt(0n);

    const closePayload = {
      trader: attacker.address, positionId, exitPrice: markPrice,
      deadline: deadline + 3600n, nonce: 2n,
    };
    const rcClose = await (await attackerPerps.closePosition(
      positionId, markPrice, deadline + 3600n, 2n,
      await signClose(attacker, closePayload), { gasLimit: 3_000_000 }
    )).wait();
    const closed = findLog(rcClose, 'PositionClosed');

    const acct = await perps.accounts(attacker.address);
    await (await attackerPerps.withdrawMargin(principal, { gasLimit: 3_000_000 })).wait();

    const finalBal = await xom.balanceOf(attacker.address);

    console.log(`  [C] position        size=${pos.size} entry=${pos.entryPrice} initialMargin=${pos.initialMargin}`);
    console.log(`  [C] realizedPnL     ${closed.args.realizedPnL}`);
    console.log(`  [C] attacker XOM    ${ethers.formatEther(principal)} -> ${ethers.formatEther(finalBal)}`);

    expect(closed.args.realizedPnL).to.equal(0n);
    expect(finalBal).to.equal(principal);
    results.control = { realizedPnl: '0', principal: principal.toString(), final: finalBal.toString() };
  });

  after(function () {
    const perpsBal = results.exploitA ? BigInt(results.exploitA.perpsBefore) : 0n;
    const markUsd = Number(markPrice) / 1e18;
    console.log('\n  ============ REGRESSION SUMMARY ============');
    console.log(`  contract XOM at fork block : ${ethers.formatEther(perpsBal)} XOM`);
    console.log(`  live mark (XOM-USD)        : ${markUsd}`);
    console.log(`  exploit A (entry=1)        : reverted, delta ${results.exploitA ? results.exploitA.attackerDelta : 'n/a'} wei`);
    console.log(`  exploit B (exit=1e25)      : profit ${results.exploitB ? results.exploitB.attackerProfit : 'n/a'} wei`);
    console.log(`  control C honest round trip: profit 0`);
    console.log('  ============================================\n');
  });
});
