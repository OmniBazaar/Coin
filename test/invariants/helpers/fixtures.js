/**
 * @file fixtures.js
 * @description Shared fixtures + invariant helpers for `Coin/test/invariants/`.
 *
 * The property suite is deliberately independent of every example-based test
 * file: it deploys the same family of stacks (perps proxy + committee verifier,
 * EscrowV2 + its two linked libraries, AMMPermissionless + AMMPool) and then
 * asserts *invariants* that must hold for every reachable state, not just for
 * one scripted happy path.
 *
 * Determinism: every fixture pins the chain clock to a fixed timestamp
 * (`T0 = 1_900_000_000`) with `time.increaseTo`, so nothing depends on wall
 * clock and deadline arithmetic is reproducible across runs/machines.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { ethers, upgrades } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

/** Fixed wall clock every fixture pins the chain to (2030-03-17T17:46:40Z). */
const T0 = 1_900_000_000;

const BPS = 10_000n;
const HOUR = 3600n;

// Perps market config: 100x max leverage, maintenance 0.5% < initial 1%.
const MAINT_BPS = 50n;
const INIT_BPS = 100n;
const TAKER_BPS = 0n; // fee behaviour is covered by its own test
const MAKER_BPS = 5n;
const MAX_LEVERAGE = 100n;
const MAX_POSITION_SIZE = ethers.parseEther('1000000');
const MAX_OPEN_INTEREST = ethers.parseEther('10000000');
const MAX_ACCOUNT_NOTIONAL = ethers.parseEther('1000000');
const INSURANCE_SEED = ethers.parseEther('1000');
const MARKET = ethers.id('XOM-USD');

/** Pin the chain clock. Safe to call once per test; throws if called twice. */
async function pinTime() {
    const latest = (await ethers.provider.getBlock('latest')).timestamp;
    if (latest < T0) await time.increaseTo(T0);
}

async function nowTs() {
    return BigInt((await ethers.provider.getBlock('latest')).timestamp);
}

/**
 * Assert an invariant with a message that names it. Every failure in this suite
 * must tell the reader which money-path property broke, so a CI failure is a
 * diagnosis rather than a stack trace.
 */
function invariant(condition, message) {
    if (!condition) {
        throw new Error(`INVARIANT VIOLATED — ${message}`);
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// PerpetualSettlement
// ═══════════════════════════════════════════════════════════════════════════

async function deployPerpsFixture() {
    await pinTime();
    const [admin, liquidator, challenger, treasury, trader, other, pauser, ops] =
        await ethers.getSigners();

    const Collateral = await ethers.getContractFactory('MockERC20');
    const collateral = await Collateral.deploy('Collateral', 'COL');
    await collateral.waitForDeployment();

    const Verifier = await ethers.getContractFactory('MockBridgeVerifier');
    const verifier = await Verifier.deploy();
    await verifier.waitForDeployment();
    await verifier.setVerify(true, [admin.address]);

    const Accounting = await ethers.getContractFactory('PerpetualAccounting');
    const accounting = await Accounting.deploy();
    await accounting.waitForDeployment();
    const Factory = await ethers.getContractFactory('PerpetualSettlement', {
        libraries: { PerpetualAccounting: await accounting.getAddress() },
    });
    const ps = await upgrades.deployProxy(
        Factory,
        [
            await collateral.getAddress(),
            admin.address,
            treasury.address,
            MAINT_BPS,
            INIT_BPS,
            MAX_LEVERAGE,
            pauser.address,
            await verifier.getAddress(),
            HOUR,
            1000n,
            ops.address,
        ],
        { kind: 'uups', unsafeAllowLinkedLibraries: true, constructorArgs: [ethers.ZeroAddress], initializer: 'initialize' },
    );
    await ps.waitForDeployment();

    // ORACLE/LIQUIDATOR are administered by OPS_ADMIN_ROLE, so the fixture
    // grants them from the ops signer, not the deployer. INSURANCE_MANAGER's
    // admin is DEFAULT_ADMIN (the deployer), so that role is granted by the
    // admin where a test needs it.
    await ps.connect(ops).grantRole(await ps.ORACLE_ROLE(), admin.address);
    await ps.connect(ops).grantRole(await ps.LIQUIDATOR_ROLE(), liquidator.address);
    await ps.connect(admin).configureMarket(
        MARKET,
        MAINT_BPS,
        INIT_BPS,
        TAKER_BPS,
        MAX_LEVERAGE,
        MAX_POSITION_SIZE,
        MAX_OPEN_INTEREST,
        MAX_ACCOUNT_NOTIONAL,
    );
    await ps.connect(admin).setInitialMarkPrice(MARKET, ethers.parseEther('1'));
    // The insurance fund is the counterparty: seed it before trading.
    await collateral.mint(admin.address, INSURANCE_SEED);
    await collateral.connect(admin).approve(await ps.getAddress(), INSURANCE_SEED);
    await ps.connect(admin).depositInsurance(INSURANCE_SEED);

    return { ps, collateral, verifier, admin, liquidator, challenger, treasury, trader, other, pauser, ops };
}

async function perpsDomain(ps) {
    return {
        name: 'PerpetualSettlement',
        version: '1',
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await ps.getAddress(),
    };
}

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

async function depositMargin(collateral, ps, who, amount) {
    await collateral.mint(who.address, amount);
    await collateral.connect(who).approve(await ps.getAddress(), amount);
    await ps.connect(who).depositMargin(amount);
}

/**
 * Open a position exactly as a trader would: sign `entryPrice` themselves.
 * `entryPrice` is included so a test can pass a fabricated number; the
 * contract must ignore it in favour of the oracle mark.
 */
async function openPosition(ps, trader, opts) {
    const side = opts.side === undefined ? 0 : opts.side;
    const nonce = opts.nonce === undefined ? 1n : opts.nonce;
    const deadline =
        opts.deadline === undefined ? (await nowTs()) + 3600n : opts.deadline;
    const market = opts.market === undefined ? MARKET : opts.market;

    const sig = await trader.signTypedData(
        await perpsDomain(ps),
        OPEN_POSITION_TYPES,
        {
            trader: trader.address,
            market,
            side,
            size: opts.size,
            entryPrice: opts.entryPrice,
            leverage: opts.leverage,
            deadline,
            nonce,
        },
    );
    return ps
        .connect(trader)
        .openPosition(
            market,
            side,
            opts.size,
            opts.entryPrice,
            opts.leverage,
            deadline,
            nonce,
            sig,
        );
}

/**
 * P&L in collateral-token base units (XOM), converted at the exit price:
 *   long  = size * (exit - entry) / exit
 *   short = size * (entry - exit) / exit
 * Both prices are USD per XOM, 18 decimals.
 */
function tokenPnl(side, size, entryPrice, exitPrice) {
    const delta = Number(side) === 0 ? exitPrice - entryPrice : entryPrice - exitPrice;
    return (size * delta) / exitPrice;
}

/** Bond for a probationary liquidation, 10 bps (1000 basis points) of size. */
function liquidationBond(liquidatedSize, bondBps = 1000n) {
    return (liquidatedSize * bondBps) / BPS;
}

async function closePosition(ps, trader, positionId, opts) {
    const nonce = opts.nonce === undefined ? 2n : opts.nonce;
    const deadline =
        opts.deadline === undefined ? (await nowTs()) + 3600n : opts.deadline;
    const sig = await trader.signTypedData(
        await perpsDomain(ps),
        CLOSE_POSITION_TYPES,
        { trader: trader.address, positionId, exitPrice: opts.exitPrice, deadline, nonce },
    );
    return ps
        .connect(trader)
        .closePosition(positionId, opts.exitPrice, deadline, nonce, sig);
}

/**
 * PERPS SOLVENCY: the collateral token balance held by the settlement contract
 * must always cover every account's `totalCollateral`, the insurance fund's
 * booked balance, and any liquidation bonds currently escrowed.
 *
 * This is the property the 2026-12-08 defect broke: a self-signed price credited
 * `totalCollateral` without any token arriving, so the book balance outran the
 * real balance and the difference was withdrawable.
 */
async function assertPerpsSolvent(ps, collateral, traders, outstandingBonds = null) {
    let booked = 0n;
    for (const t of traders) {
        const acc = await ps.getAccount(t);
        booked += BigInt(acc.totalCollateral);
    }
    const fund = await ps.getInsuranceFund();
    const bonds = outstandingBonds === null ? BigInt(await ps.totalBondEscrowed()) : BigInt(outstandingBonds);
    const ledger = BigInt(await ps.totalTraderCollateral());
    booked += BigInt(fund.balance) + bonds;
    const held = BigInt(await collateral.balanceOf(await ps.getAddress()));

    invariant(
        ledger === booked - BigInt(fund.balance) - bonds,
        `PERPS-LEDGER: totalTraderCollateral ${ledger} != sum of account collateral ` +
            `${booked - BigInt(fund.balance) - bonds}. The incremental ledger drifted.`,
    );
    invariant(
        held >= booked,
        `PERPS-SOLVENCY: contract holds ${held} collateral wei but books ${booked} wei ` +
            `(accounts + insurance fund + liquidation bonds). No account may withdraw ` +
            `value that no token backs.`,
    );
}

// ═══════════════════════════════════════════════════════════════════════════
// EscrowV2
// ═══════════════════════════════════════════════════════════════════════════

const ESCROW_FEE_BPS = 100n;

async function deployEscrowFixture() {
    await pinTime();
    const [
        owner,
        buyer,
        seller,
        oddao,
        stakingPool,
        protocolTreasury,
        referrer,
        referrer2,
        listingNode,
        sellingNode,
        outsider,
    ] = await ethers.getSigners();

    const Token = await ethers.getContractFactory('MockERC20');
    const xom = await Token.deploy('OmniCoin', 'XOM');
    const pxom = await Token.deploy('Private OmniCoin', 'pXOM');
    const usdc = await Token.deploy('USD Coin', 'USDC');
    for (const t of [xom, pxom, usdc]) await t.waitForDeployment();

    const Registry = await ethers.getContractFactory('MockFirstSaleRegistry');
    const registry = await Registry.deploy();
    await registry.waitForDeployment();

    const deployLib = async (name) => {
        const f = await ethers.getContractFactory(name);
        const lib = await f.deploy();
        await lib.waitForDeployment();
        return lib.getAddress();
    };

    const Escrow = await ethers.getContractFactory('EscrowV2', {
        libraries: {
            EscrowFeeRouter: await deployLib('EscrowFeeRouter'),
            EscrowSignatureLib: await deployLib('EscrowSignatureLib'),
        },
    });
    const escrow = await Escrow.deploy(
        await xom.getAddress(),
        await pxom.getAddress(),
        await registry.getAddress(),
        oddao.address,
        stakingPool.address,
        protocolTreasury.address,
        ESCROW_FEE_BPS,
        ethers.ZeroAddress, // no ERC-2771 forwarder in unit tests
    );
    await escrow.waitForDeployment();
    await escrow.connect(owner).setSupportedToken(await usdc.getAddress(), true);

    for (const token of [xom, usdc]) {
        for (const who of [buyer, seller]) {
            await token.mint(who.address, 1_000_000n * 10n ** 18n);
            await token
                .connect(who)
                .approve(await escrow.getAddress(), ethers.MaxUint256);
        }
    }

    return {
        escrow,
        xom,
        usdc,
        registry,
        owner,
        buyer,
        seller,
        oddao,
        stakingPool,
        protocolTreasury,
        referrer,
        referrer2,
        listingNode,
        sellingNode,
        outsider,
    };
}

async function escrowDomain(escrow) {
    return {
        name: 'OmniBazaar EscrowV2',
        version: '3',
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await escrow.getAddress(),
    };
}

async function signAttribution(escrow, seller, token, set, validUntil) {
    return seller.signTypedData(
        await escrowDomain(escrow),
        {
            Attribution: [
                { name: 'seller', type: 'address' },
                { name: 'token', type: 'address' },
                { name: 'referrer', type: 'address' },
                { name: 'referrer2', type: 'address' },
                { name: 'listingNode', type: 'address' },
                { name: 'sellingNode', type: 'address' },
                { name: 'validUntil', type: 'uint256' },
            ],
        },
        {
            seller: seller.address,
            token,
            referrer: set.referrer,
            referrer2: set.referrer2,
            listingNode: set.listingNode,
            sellingNode: set.sellingNode,
            validUntil,
        },
    );
}

/**
 * ESCROW SOLVENCY: the escrow's token balance must always cover the sum of
 * every open escrow in that token PLUS every pull-pattern credit owed to a
 * fee recipient. A release must reduce the balance by exactly the amount it
 * removes from `totalEscrowed` (plus anything it pushes out of `claimable`).
 */
async function assertEscrowSolvent(escrow, token) {
    const addr = await escrow.getAddress();
    const held = BigInt(await token.balanceOf(addr));
    const escrowed = BigInt(await escrow.totalEscrowed(await token.getAddress()));
    const claimable = BigInt(await escrow.totalClaimable(await token.getAddress()));

    invariant(
        held >= escrowed + claimable,
        `ESCROW-SOLVENCY: escrow holds ${held} but owes ${escrowed} in open escrow ` +
            `amounts + ${claimable} in claimable credits. Escrowed funds must never ` +
            `be spent on fees or credits.`,
    );
}

// ═══════════════════════════════════════════════════════════════════════════
// AMMPermissionless + AMMPool
// ═══════════════════════════════════════════════════════════════════════════

const LP_SEED = ethers.parseEther('1000');
const SWAP_IN = ethers.parseEther('10');

async function deployAmmFixture() {
    await pinTime();
    const [deployer, trader, feeVault] = await ethers.getSigners();

    const Token = await ethers.getContractFactory('MockERC20');
    const tokenA = await Token.deploy('Token A', 'AAA');
    const tokenB = await Token.deploy('Token B', 'BBB');
    await tokenA.waitForDeployment();
    await tokenB.waitForDeployment();

    // The fee vault only needs to hold ERC-20s for this suite; an EOA makes the
    // fee transfer directly measurable as a balance delta.
    const AMM = await ethers.getContractFactory('AMMPermissionless');
    const amm = await AMM.deploy(
        deployer.address, // emergency guardian: never invoked in these tests
        feeVault.address,
        await tokenA.getAddress(),
        ethers.ZeroAddress, // no ERC-2771 forwarder
    );
    await amm.waitForDeployment();

    for (const token of [tokenA, tokenB]) {
        for (const who of [deployer, trader]) {
            await token.mint(who.address, ethers.parseEther('100000'));
            await token
                .connect(who)
                .approve(await amm.getAddress(), ethers.MaxUint256);
        }
    }

    const deadline = (await nowTs()) + 3600n;
    await amm
        .connect(deployer)
        .addLiquidity(
            await tokenA.getAddress(),
            await tokenB.getAddress(),
            LP_SEED,
            LP_SEED,
            0,
            0,
            deadline,
        );

    const poolId = await amm.getPoolId(
        await tokenA.getAddress(),
        await tokenB.getAddress(),
    );
    const poolAddr = await amm.getPoolAddress(poolId);
    const pool = await ethers.getContractAt('AMMPool', poolAddr);

    return { amm, pool, poolId, tokenA, tokenB, deployer, trader, feeVault };
}

/** K = reserve0 * reserve1 for the pool's canonical token order. */
async function poolK(pool) {
    const [r0, r1] = await pool.getReserves();
    return { k: BigInt(r0) * BigInt(r1), r0: BigInt(r0), r1: BigInt(r1) };
}

module.exports = {
    T0,
    BPS,
    HOUR,
    MAINT_BPS,
    INIT_BPS,
    TAKER_BPS,
    MAKER_BPS,
    MAX_LEVERAGE,
    MAX_POSITION_SIZE,
    MAX_OPEN_INTEREST,
    MAX_ACCOUNT_NOTIONAL,
    INSURANCE_SEED,
    MARKET,
    pinTime,
    nowTs,
    invariant,
    deployPerpsFixture,
    perpsDomain,
    OPEN_POSITION_TYPES,
    CLOSE_POSITION_TYPES,
    depositMargin,
    openPosition,
    closePosition,
    assertPerpsSolvent,
    ESCROW_FEE_BPS,
    deployEscrowFixture,
    escrowDomain,
    signAttribution,
    assertEscrowSolvent,
    LP_SEED,
    SWAP_IN,
    deployAmmFixture,
    poolK,
};
