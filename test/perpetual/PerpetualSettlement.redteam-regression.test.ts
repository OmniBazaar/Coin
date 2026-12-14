/**
 * @file PerpetualSettlement.redteam-regression.test.ts
 * @description Regressions for the 2026-12-11 adversarial flood. Each test
 *              reproduces an attack that PASSED against the pre-fix contract
 *              and asserts it now fails to profit.
 *
 *   RT-ECON-1  a balanced long/short straddle drained the fund in BOTH
 *              directions (F-2.1 / F-8.2). The profit credit is now capped at
 *              the winner's own posted collateral, so the two legs net to zero.
 *   RT-ECON-2  a one-sided winner was paid N*d out of the fund while risking
 *              only N/L (F-2.2). The credit now cannot exceed the position's
 *              own margin, so the house never pays more than the bet.
 *   RT-ECON-3  a deposit made after the outcome was known raised the live
 *              collateral cap and restored the straddle (G2-1.1). The cap is
 *              the position margin fixed at open, which no deposit can change.
 *   RT-WD-1    withdrawing to the maintenance floor turned a 100x position into
 *              196x and made the loss cap a ~10:1 option (F-8.1).
 *   RT-COV-1   coverage was checked per market, so N markets over-committed the
 *              one fund N times (F-8.3).
 *   RT-ANCHOR  setInitialMarkPrice could be re-anchored until the first submit
 *              (F-2.3 / F-4.14).
 *   RT-REWARD  the insurance fee was charged before the liquidator reward, so
 *              the keeper was paid zero at the liquidation trigger (F-2.8 /
 *              F-7.4).
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const {
    MARKET,
    BPS,
    deployPerpsFixture,
    depositMargin,
    openPosition,
    closePosition,
    nowTs,
    assertPerpsSolvent,
} = require('../invariants/helpers/fixtures');

const MAX = ethers.parseEther('1000000000');
const MIN = 1n;
const MARKET2 = ethers.id('XOM-USD-2');

function submit(ps, admin, market, price, round) {
    return ps.connect(admin).submitMarkPrice(market, price, round, '0x00');
}

describe('REDTEAM REGRESSION — 2026-12-11 fixes', function () {
    it('RT-ECON-1: a balanced straddle no longer drains the fund in either direction', async function () {
        const run = async (newMark) => {
            const { ps, collateral, admin, trader, other } = await deployPerpsFixture();
            const leg = ethers.parseEther('100');
            await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
            await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
            await depositMargin(collateral, ps, other, ethers.parseEther('1'));
            await openPosition(ps, trader, { size: leg, entryPrice: MAX, leverage: 100n });
            await openPosition(ps, other, {
                side: 1,
                size: leg,
                entryPrice: MIN,
                leverage: 100n,
            });
            const [longId] = await ps.getUserPositions(trader.address);
            const [shortId] = await ps.getUserPositions(other.address);

            const fundBefore = (await ps.getInsuranceFund()).balance;
            await submit(ps, admin, MARKET, newMark, 2);
            await closePosition(ps, trader, longId, { exitPrice: MIN });
            await closePosition(ps, other, shortId, { exitPrice: MAX });
            const fundAfter = (await ps.getInsuranceFund()).balance;

            // The fund is untouched: the winner's credit is capped at the
            // winner's own collateral, which is exactly what the loser paid.
            expect(fundAfter).to.equal(fundBefore);
            const a = await ps.getAccount(trader.address);
            const b = await ps.getAccount(other.address);
            // Deposited 2 in total, so the attacker cannot end above 2.
            expect(a.totalCollateral + b.totalCollateral).to.be.at.most(ethers.parseEther('2'));
            await assertPerpsSolvent(ps, collateral, [trader.address, other.address]);
            return a.totalCollateral + b.totalCollateral;
        };

        const up = await run(ethers.parseEther('1.05'));
        const down = await run(ethers.parseEther('0.95'));
        // Symmetric: neither direction is a free lunch.
        expect(up).to.equal(down);
    });

    it('RT-ECON-2: a winning close is capped at the margin fixed at open', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('100'),
            entryPrice: MAX,
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);
        const fundBefore = (await ps.getInsuranceFund()).balance;

        // One legal +5% round: raw token PnL is 100 * (1.05 - 1) / 1.05 =
        // 4.7619... XOM, ~4.8x the collateral (margin 1).
        await submit(ps, admin, MARKET, ethers.parseEther('1.05'), 2);
        const receipt = await (await closePosition(ps, trader, positionId, { exitPrice: MIN })).wait();
        const closed = receipt.logs
            .map((l) => {
                try {
                    return ps.interface.parseLog(l);
                } catch {
                    return null;
                }
            })
            .find((e) => e && e.name === 'PositionClosed');
        const expectedPnl =
            (ethers.parseEther('100') * (ethers.parseEther('1.05') - ethers.parseEther('1'))) /
            ethers.parseEther('1.05');
        expect(closed.args.realizedPnL).to.equal(expectedPnl);

        const acc = await ps.getAccount(trader.address);
        // Credited 1.0, not 5.0: the house never pays more than the bet.
        expect(acc.totalCollateral).to.equal(ethers.parseEther('2'));
        expect(fundBefore - (await ps.getInsuranceFund()).balance).to.equal(ethers.parseEther('1'));
    });

    it('RT-WD-1: the withdrawal floor includes the initial margin, so 100x stays 100x', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('100'),
            entryPrice: MAX,
            leverage: 100n,
        });

        // A 100-notional position needs 1.0 of initial margin. Nothing may be
        // withdrawn while the account is exactly at that floor.
        await expect(ps.connect(trader).withdrawMargin(1n)).to.be.revertedWithCustomError(
            ps,
            'InsufficientCollateral',
        );
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        // 2.0 posted; the floor is 1.0 * 1.02 = 1.02, so at most 0.98 comes out.
        await expect(
            ps.connect(trader).withdrawMargin(ethers.parseEther('0.99')),
        ).to.be.revertedWithCustomError(ps, 'InsufficientCollateral');
        await ps.connect(trader).withdrawMargin(ethers.parseEther('0.98'));
        const acc = await ps.getAccount(trader.address);
        expect(acc.totalCollateral).to.equal(ethers.parseEther('1.02'));
        // Effective leverage is 100x, not 196x.
        expect(
            (ethers.parseEther('100') * 10n ** 18n) / acc.totalCollateral,
        ).to.be.at.most(101n * 10n ** 18n);
    });

    it('RT-COV-1: coverage is measured against the whole book, not one market', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).configureMarket(
            MARKET2,
            50n,
            100n,
            0n,
            100n,
            ethers.parseEther('1000000'),
            ethers.parseEther('10000000'),
            ethers.parseEther('1000000'),
        );
        await ps.connect(admin).setInitialMarkPrice(MARKET2, ethers.parseEther('1'));
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await submit(ps, admin, MARKET2, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('200'));

        // Fund 1000 -> whole-book coverage caps total OI at 10,000.
        await openPosition(ps, trader, {
            size: ethers.parseEther('5000'),
            entryPrice: MAX,
            leverage: 100n,
        });
        await openPosition(ps, trader, {
            market: MARKET2,
            size: ethers.parseEther('5000'),
            entryPrice: MAX,
            leverage: 100n,
            nonce: 2n,
        });

        // One more wei of notional would need more than the fund holds.
        await expect(
            openPosition(ps, trader, {
                market: MARKET2,
                size: ethers.parseEther('0.02'),
                entryPrice: MAX,
                leverage: 100n,
                nonce: 3n,
            }),
        ).to.be.revertedWithCustomError(ps, 'InsufficientInsuranceCoverage');
    });

    it('RT-ANCHOR: the initial mark anchor is one-shot', async function () {
        const { ps, admin } = await deployPerpsFixture();
        await ps.connect(admin).configureMarket(
            MARKET2,
            50n,
            100n,
            0n,
            100n,
            ethers.parseEther('1000000'),
            ethers.parseEther('10000000'),
            ethers.parseEther('1000000'),
        );
        await ps.connect(admin).setInitialMarkPrice(MARKET2, ethers.parseEther('1'));
        await expect(
            ps.connect(admin).setInitialMarkPrice(MARKET2, ethers.parseEther('0.5')),
        ).to.be.revertedWithCustomError(ps, 'InitialPriceAlreadySet');
    });

    it('RT-REWARD: the liquidator is paid before the insurance fee at the trigger', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.03'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('2'),
            entryPrice: MAX,
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);

        // Shallow breach: equity 0.009 < maintenance 0.01.
        await submit(ps, admin, MARKET, ethers.parseEther('0.9895'), 2);
        const pos = await ps.getPosition(positionId);

        // Post a bond that covers the maximum possible slice (full size);
        // liquidation pulls only the exact token-denominated bond.
        const bond = (pos.size * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);

        await ps.connect(liquidator).liquidatePosition(positionId);
        const actualBond = (await ps.getProvisionalLiquidation(positionId)).bond;
        const before = await collateral.balanceOf(liquidator.address);
        await time.increaseTo((await nowTs()) + 3601n);
        await ps.finalizeLiquidation(positionId);
        const after = await collateral.balanceOf(liquidator.address);

        // Bond returned PLUS a non-zero reward. Before the fix the fee consumed
        // the residual and the reward was zero.
        expect(after - before).to.be.greaterThan(actualBond);
    });

    it('RT-ECON-3: a deposit after the outcome cannot raise the profit cap', async function () {
        const { ps, collateral, admin, trader, other } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await depositMargin(collateral, ps, other, ethers.parseEther('1'));
        await openPosition(ps, trader, { size: ethers.parseEther('100'), entryPrice: MAX, leverage: 100n });
        await openPosition(ps, other, { side: 1, size: ethers.parseEther('100'), entryPrice: MIN, leverage: 100n });
        const [longId] = await ps.getUserPositions(trader.address);
        const [shortId] = await ps.getUserPositions(other.address);

        const fundBefore = (await ps.getInsuranceFund()).balance;
        await submit(ps, admin, MARKET, ethers.parseEther('1.05'), 2);

        // The old cap was the LIVE balance, so topping up the winner after the
        // move raised the payout to the full 5. The cap is now the position's
        // margin (1), which no deposit can change.
        await depositMargin(collateral, ps, trader, ethers.parseEther('4'));
        await closePosition(ps, trader, longId, { exitPrice: MIN });
        await closePosition(ps, other, shortId, { exitPrice: MAX });

        const a = await ps.getAccount(trader.address);
        const b = await ps.getAccount(other.address);
        // 5 posted + exactly 1 credited; the other leg paid 1 into the fund.
        expect(a.totalCollateral).to.equal(ethers.parseEther('6'));
        expect(b.totalCollateral).to.equal(0n);
        expect((await ps.getInsuranceFund()).balance).to.equal(fundBefore);
        // The attacker controls both accounts: 6 in, 6 out, no profit.
        expect(a.totalCollateral + b.totalCollateral).to.equal(ethers.parseEther('6'));
    });

    it('RT-STALE-WD: a withdrawal on a stale mark is refused like open/close', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('2'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('100'),
            entryPrice: MAX,
            leverage: 100n,
        });
        // The withdrawal would leave 1.5, above the 1.02 initial-margin floor,
        // so only the freshness gate can stop it.
        await time.increaseTo((await nowTs()) + 3601n);
        await expect(
            ps.connect(trader).withdrawMargin(ethers.parseEther('0.5')),
        ).to.be.revertedWithCustomError(ps, 'PriceStale');
    });

    it('RT-OPS-ROLE: OPS_ADMIN rotates the hot roles and cannot escalate', async function () {
        const { ps, admin, ops, other } = await deployPerpsFixture();
        const OPS = await ps.OPS_ADMIN_ROLE();
        const ORACLE = await ps.ORACLE_ROLE();
        const LIQUIDATOR = await ps.LIQUIDATOR_ROLE();
        const INSURANCE = await ps.INSURANCE_MANAGER_ROLE();
        const ADMIN = await ps.ADMIN_ROLE();
        const PAUSER = await ps.PAUSER_ROLE();
        const UNPAUSER = await ps.UNPAUSER_ROLE();
        const DEFAULT_ADMIN = await ps.DEFAULT_ADMIN_ROLE();

        // initialize granted OPS_ADMIN and INSURANCE_MANAGER to the ops signer.
        // INSURANCE_MANAGER's admin is DEFAULT_ADMIN (the timelock), not OPS,
        // so a compromised ops Safe can have its withdrawal authority revoked
        // in one governance action while still holding the role day to day.
        expect(await ps.hasRole(OPS, ops.address)).to.equal(true);
        expect(await ps.hasRole(OPS, admin.address)).to.equal(false);
        expect(await ps.hasRole(INSURANCE, ops.address)).to.equal(true);
        expect(await ps.getRoleAdmin(INSURANCE)).to.equal(DEFAULT_ADMIN);

        // The deployer admin no longer administers the hot roles.
        await expect(
            ps.connect(admin).grantRole(ORACLE, other.address),
        ).to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount');
        // Ops can.
        await ps.connect(ops).grantRole(ORACLE, other.address);
        await ps.connect(ops).grantRole(LIQUIDATOR, other.address);
        expect(await ps.hasRole(ORACLE, other.address)).to.equal(true);
        expect(await ps.hasRole(LIQUIDATOR, other.address)).to.equal(true);

        // Ops is NOT the insurance role's admin; the timelock is.
        await expect(
            ps.connect(ops).grantRole(INSURANCE, other.address),
        ).to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount');
        await ps.connect(admin).grantRole(INSURANCE, other.address);
        expect(await ps.hasRole(INSURANCE, other.address)).to.equal(true);

        // Ops cannot touch the contract's own authority chain.
        for (const role of [ADMIN, PAUSER, UNPAUSER, DEFAULT_ADMIN, INSURANCE]) {
            await expect(
                ps.connect(ops).grantRole(role, other.address),
            ).to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount');
        }
        await expect(
            ps.connect(ops).grantRole(OPS, other.address),
        ).to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount');
    });
});
