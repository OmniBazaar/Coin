/**
 * @file PerpetualSettlement.remediation.test.ts
 * @description Regression tests for the 2026-12-09 audit findings (F-33).
 *
 *   HIGH-1  withdrawMargin must recompute PnL from the current mark before it
 *           decides how much may leave; it used to read the stored (stale) PnL.
 *   HIGH-2  a hard cap on positions per account, so liquidation cannot be
 *           pushed past the block gas limit with dust positions.
 *   MEDIUM-1 a pause extends the provisional-liquidation challenge window by
 *           exactly the paused time, so a pauser cannot time a challenge out.
 *   LOW-2   insurance cannot be withdrawn while the book is paused.
 *   LOW-4   configureMarket bounds the fee knobs and the position size.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers, upgrades } = require('hardhat');

const HOUR = 3600n;
const FORWARDER = ethers.ZeroAddress;
const MARKET = ethers.id('XOM-USD');
const MAINT_BPS = 50n;
const INIT_BPS = 100n;
const MAX_LEVERAGE = 100n;
const MAX_POSITION_SIZE = ethers.parseEther('1000000');
const MAX_OPEN_INTEREST = ethers.parseEther('10000000');
const MAX_ACCOUNT_NOTIONAL = ethers.parseEther('1000000');
const INSURANCE_SEED = ethers.parseEther('1000');

async function deployFixture() {
    const [admin, liquidator, challenger, treasury, pauser] = await ethers.getSigners();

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
    const ps = (await upgrades.deployProxy(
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
            admin.address,
        ],
        { kind: 'uups', unsafeAllowLinkedLibraries: true, constructorArgs: [FORWARDER], initializer: 'initialize' },
    )) as any;
    await ps.waitForDeployment();

    await ps.connect(admin).grantRole(await ps.ORACLE_ROLE(), admin.address);
    await ps.connect(admin).grantRole(await ps.LIQUIDATOR_ROLE(), liquidator.address);
    await ps.connect(admin).configureMarket(
        MARKET,
        MAINT_BPS,
        INIT_BPS,
        0n,
        MAX_LEVERAGE,
        MAX_POSITION_SIZE,
        MAX_OPEN_INTEREST,
        MAX_ACCOUNT_NOTIONAL,
    );
    await collateral.mint(admin.address, INSURANCE_SEED);
    await collateral.connect(admin).approve(await ps.getAddress(), INSURANCE_SEED);
    await ps.connect(admin).depositInsurance(INSURANCE_SEED);

    await ps.connect(admin).setInitialMarkPrice(MARKET, ethers.parseEther('1'));

    return { ps, collateral, verifier, admin, liquidator, challenger, treasury, pauser };
}

async function domain(ps: any) {
    return {
        name: 'PerpetualSettlement',
        version: '1',
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await ps.getAddress(),
    };
}

async function nowTs(): Promise<bigint> {
    return BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
}

async function fundEth(wallet: any) {
    const [deployer] = await ethers.getSigners();
    await deployer.sendTransaction({ to: wallet.address, value: ethers.parseEther('1') });
}

async function mintApproveDeposit(collateral: any, ps: any, to: any, amount: bigint) {
    await fundEth(to);
    await collateral.mint(to.address, amount);
    await collateral.connect(to).approve(await ps.getAddress(), amount);
    await ps.connect(to).depositMargin(amount);
}

async function openLong(ps: any, trader: any, size: bigint, leverage: bigint, nonce: bigint) {
    const deadline = (await nowTs()) + 3600n;
    const sig = await trader.signTypedData(
        await domain(ps),
        {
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
        },
        { trader: trader.address, market: MARKET, side: 0, size, entryPrice: ethers.parseEther('1'), leverage, deadline, nonce },
    );
    await ps.connect(trader).openPosition(MARKET, 0, size, ethers.parseEther('1'), leverage, deadline, nonce, sig);
}

async function timeTravel(seconds: number) {
    await ethers.provider.send('evm_increaseTime', [seconds]);
    await ethers.provider.send('evm_mine', []);
}

describe('PerpetualSettlement remediation (F-33)', function () {
    it('HIGH-1: withdrawMargin refuses an amount that only looked safe on stale PnL', async function () {
        const { ps, collateral, admin } = await deployFixture();
        const trader = ethers.Wallet.createRandom().connect(ethers.provider);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await mintApproveDeposit(collateral, ps, trader, ethers.parseEther('20'));
        await openLong(ps, trader, ethers.parseEther('10'), 10n, 1n);

        // Two 5% steps stay inside the deviation breaker: 1 -> 0.95 -> 0.9025.
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.95'), 2, '0x00');
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.9025'), 3, '0x00');

        // Stale accounting would say 0.05 maintenance is enough (deposit 20,
        // leave 0.1). Fresh accounting sees ~0.975 of loss and refuses.
        await expect(
            ps.connect(trader).withdrawMargin(ethers.parseEther('19.9')),
        ).to.be.revertedWithCustomError(ps, 'InsufficientCollateral');

        // L-2: leaving EXACTLY the maintenance requirement is still refused; the
        // withdrawal must leave a 2% buffer so the liquidation fee can never
        // exceed the trader's equity.
        // minRequired ~= 1.025, so 20 - 18.975 leaves exactly minRequired.
        await expect(
            ps.connect(trader).withdrawMargin(ethers.parseEther('18.975')),
        ).to.be.revertedWithCustomError(ps, 'InsufficientCollateral');

        // A withdrawal that leaves the account genuinely healthy still works.
        await ps.connect(trader).withdrawMargin(ethers.parseEther('1'));
        const account = await ps.getAccount(trader.address);
        expect(account.totalCollateral).to.equal(ethers.parseEther('19'));
        expect(account.healthFactor).to.be.greaterThan(10_000n);
    });

    it('HIGH-2: the 33rd open position is refused', async function () {
        const { ps, collateral, admin } = await deployFixture();
        const trader = ethers.Wallet.createRandom().connect(ethers.provider);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await mintApproveDeposit(collateral, ps, trader, ethers.parseEther('1'));

        for (let i = 1; i <= 32; i += 1) {
            await openLong(ps, trader, ethers.parseEther('0.01'), 2n, BigInt(i));
        }
        const account = await ps.getAccount(trader.address);
        expect(account.positionCount).to.equal(32n);

        await expect(
            openLong(ps, trader, ethers.parseEther('0.01'), 2n, 33n),
        ).to.be.revertedWithCustomError(ps, 'TooManyPositions');
    });

    it('MEDIUM-1: a pause extends the challenge window by the paused time', async function () {
        const { ps, collateral, admin, liquidator, pauser } = await deployFixture();
        const trader = ethers.Wallet.createRandom().connect(ethers.provider);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await mintApproveDeposit(collateral, ps, trader, ethers.parseEther('0.01'));
        await openLong(ps, trader, ethers.parseEther('0.5'), 100n, 1n);
        const positionId = (await ps.getUserPositions(trader.address))[0];
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.98'), 2, '0x00');

        const bond = (ethers.parseEther('0.49') * 1000n) / 10_000n;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        // Pause for 600 s, then reopen. The window must move with it.
        await ps.connect(pauser).pause();
        await timeTravel(600);
        await ps.connect(admin).unpause();
        expect(await ps.pausedTimeAccumulated()).to.be.closeTo(600n, 5n);

        // 3,000 s after unpause = 3,600 s since the raise: the base window has
        // elapsed, but the pause must still protect the trader's challenge.
        await timeTravel(3_000);
        await expect(ps.finalizeLiquidation(positionId)).to.be.revertedWithCustomError(
            ps,
            'LiquidationNotFinalizable',
        );

        await timeTravel(700); // now past window + paused time
        await expect(ps.finalizeLiquidation(positionId)).to.emit(ps, 'LiquidationFinalized');
    });

    it('LOW-2: insurance cannot be withdrawn while paused', async function () {
        const { ps, collateral, admin, treasury, pauser } = await deployFixture();
        await ps.connect(admin).grantRole(await ps.INSURANCE_MANAGER_ROLE(), admin.address);

        await collateral.mint(admin.address, ethers.parseEther('5'));
        await collateral.connect(admin).approve(await ps.getAddress(), ethers.parseEther('5'));
        await ps.connect(admin).depositInsurance(ethers.parseEther('5'));

        await ps.connect(pauser).pause();
        await expect(
            ps.connect(admin).withdrawInsurance(ethers.parseEther('1')),
        ).to.be.revertedWithCustomError(ps, 'EnforcedPause');

        await ps.connect(admin).unpause();
        // Destination is the configured treasury, not the caller.
        const before = await collateral.balanceOf(treasury.address);
        await ps.connect(admin).withdrawInsurance(ethers.parseEther('1'));
        expect(await collateral.balanceOf(treasury.address)).to.equal(before + ethers.parseEther('1'));
    });

    it('LOW-4: configureMarket bounds fees and position size', async function () {
        const { ps, collateral, admin } = await deployFixture();
        const other = ethers.id('OTHER-USD');
        await expect(
            ps.connect(admin).configureMarket(
                other,
                MAINT_BPS,
                INIT_BPS,
                1_001n,
                MAX_LEVERAGE,
                MAX_POSITION_SIZE,
                MAX_OPEN_INTEREST,
                MAX_ACCOUNT_NOTIONAL,
            ),
        ).to.be.revertedWithCustomError(ps, 'ZeroAmount');

        await expect(
            ps.connect(admin).configureMarket(
                other,
                MAINT_BPS,
                INIT_BPS,
                10n,
                MAX_LEVERAGE,
                0n,
                MAX_OPEN_INTEREST,
                MAX_ACCOUNT_NOTIONAL,
            ),
        ).to.be.revertedWithCustomError(ps, 'ZeroAmount');
    });

    it('M-1: the challenge window is the one snapshotted at raise', async function () {
        const { ps, collateral, admin, liquidator } = await deployFixture();
        const trader = ethers.Wallet.createRandom().connect(ethers.provider);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await mintApproveDeposit(collateral, ps, trader, ethers.parseEther('0.01'));
        await openLong(ps, trader, ethers.parseEther('0.5'), 100n, 1n);
        const positionId = (await ps.getUserPositions(trader.address))[0];
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.98'), 2, '0x00');

        const bond = (ethers.parseEther('0.49') * 1000n) / 10_000n;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        const deadlineBefore = await ps.challengeDeadline(positionId);
        expect(deadlineBefore).to.be.greaterThan(0n);

        // An admin shrinking the window must not move this liquidation's deadline.
        await ps.connect(admin).setLiquidationChallengeParams(1n, 1000n);
        expect(await ps.challengeDeadline(positionId)).to.equal(deadlineBefore);
    });

    it('the keeper deadline view advances only while paused', async function () {
        const { ps, collateral, admin, liquidator, pauser } = await deployFixture();
        const trader = ethers.Wallet.createRandom().connect(ethers.provider);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await mintApproveDeposit(collateral, ps, trader, ethers.parseEther('0.01'));
        await openLong(ps, trader, ethers.parseEther('0.5'), 100n, 1n);
        const positionId = (await ps.getUserPositions(trader.address))[0];
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.98'), 2, '0x00');

        const bond = (ethers.parseEther('0.49') * 1000n) / 10_000n;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        const base = await ps.challengeDeadline(positionId);
        await timeTravel(100);
        expect(await ps.challengeDeadline(positionId)).to.equal(base);

        await ps.connect(pauser).pause();
        await timeTravel(300);
        expect(await ps.challengeDeadline(positionId)).to.be.closeTo(base + 300n, 5n);
        await ps.connect(admin).unpause();
        expect(await ps.challengeDeadline(positionId)).to.be.closeTo(base + 300n, 5n);

        // Unrelated position ids answer 0, never a garbage deadline.
        expect(await ps.challengeDeadline(ethers.ZeroHash)).to.equal(0n);
    });
});
