/**
 * @file PerpetualSettlement.v2.test.ts
 * @description Replacement-contract tests for the 2026-12-10 readiness review:
 *
 *   T1a / MEDIUM-3  finalize re-checks health, cancels on recovery, and has a
 *                   bounded grace after which anyone may cancel.
 *   T1c             fees are charged, the fee/caps are updatable, the oracle
 *                   window is settable, and the first mark is anchored.
 *   T1d             a stale mark blocks opens/closes but not liquidations,
 *                   which settle at the last mark with a StaleSettlement event.
 *   fuzz            random deposits/opens/closes/mark moves/liquidations keep
 *                   the liability invariant after every transaction.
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
    invariant,
    assertPerpsSolvent,
} = require('../invariants/helpers/fixtures');

const MAX = ethers.parseEther('1000000000');
const MIN = 1n;

function submit(ps, admin, market, price, round) {
    return ps.connect(admin).submitMarkPrice(market, price, round, '0x00');
}

/** A 100x long that is exactly liquidatable at mark 0.98 on a 0.01 deposit. */
async function liquidatable(ps, collateral, admin, trader, liquidator) {
    await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
    await depositMargin(collateral, ps, trader, ethers.parseEther('0.01'));
    await openPosition(ps, trader, {
        size: ethers.parseEther('0.5'),
        entryPrice: MAX,
        leverage: 100n,
    });
    const [positionId] = await ps.getUserPositions(trader.address);
    await submit(ps, admin, MARKET, ethers.parseEther('0.98'), 2);
    const positionValue = (ethers.parseEther('0.5') * ethers.parseEther('0.98')) / ethers.parseEther('1');
    const bond = (positionValue * 1000n) / BPS;
    await collateral.mint(liquidator.address, bond);
    await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
    await ps.connect(liquidator).liquidatePosition(positionId);
    return { positionId, bond };
}

describe('PerpetualSettlement v2 — MEDIUM-3 (finalize recovery + grace)', function () {
    it('deposit during the window then cancel on recovery: bond returned, no fee', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        const { positionId, bond } = await liquidatable(ps, collateral, admin, trader, liquidator);

        // The trader tops up during the challenge window and becomes healthy.
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.02'));
        const fundBefore = (await ps.getInsuranceFund()).balance;
        await time.increaseTo((await nowTs()) + 3601n);

        const before = await collateral.balanceOf(liquidator.address);
        await expect(ps.finalizeLiquidation(positionId)).to.emit(ps, 'LiquidationCancelledOnRecovery');
        expect(await collateral.balanceOf(liquidator.address)).to.equal(before + bond);
        expect((await ps.getPosition(positionId)).size).to.equal(ethers.parseEther('0.5'));
        expect((await ps.getInsuranceFund()).balance).to.equal(fundBefore);
        // Unlocked; refresh the mark (the 1h window elapsed) and close.
        await submit(ps, admin, MARKET, ethers.parseEther('0.98'), 3);
        await expect(
            closePosition(ps, trader, positionId, { exitPrice: MIN, nonce: 2n }),
        ).to.emit(ps, 'PositionClosed');
    });

    it('mark recovers then cancel on recovery: no fee, no liquidation', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        const { positionId } = await liquidatable(ps, collateral, admin, trader, liquidator);

        // Recover above maintenance: 0.98 -> 1.0.
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 3);
        await time.increaseTo((await nowTs()) + 3601n);

        const fundBefore = (await ps.getInsuranceFund()).balance;
        await expect(ps.finalizeLiquidation(positionId)).to.emit(ps, 'LiquidationCancelledOnRecovery');
        expect((await ps.getPosition(positionId)).size).to.equal(ethers.parseEther('0.5'));
        expect((await ps.getInsuranceFund()).balance).to.equal(fundBefore);
    });

    it('nobody finalizes: permissionless cancel after the grace, then re-liquidate', async function () {
        const { ps, collateral, admin, liquidator, challenger, trader } = await deployPerpsFixture();
        const { positionId } = await liquidatable(ps, collateral, admin, trader, liquidator);

        // Window (3600) + grace (3600). Stay unhealthy the whole time.
        await time.increaseTo((await nowTs()) + 3601n);
        // Inside the grace it is still finalizable (and would apply).
        // After the grace anyone may cancel.
        await time.increaseTo((await nowTs()) + 3601n);
        const before = await collateral.balanceOf(liquidator.address);
        await expect(ps.connect(challenger).finalizeLiquidation(positionId))
            .to.emit(ps, 'LiquidationCancelledExpired');
        expect(await collateral.balanceOf(liquidator.address)).to.be.greaterThan(before);

        // The position is liquidatable again at the fresh mark; post a fresh bond.
        const value = (ethers.parseEther('0.5') * ethers.parseEther('0.98')) / ethers.parseEther('1');
        const freshBond = (value * 1000n) / BPS;
        await collateral.mint(liquidator.address, freshBond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), freshBond);
        await expect(ps.connect(liquidator).liquidatePosition(positionId)).to.emit(ps, 'LiquidationProvisional');
    });

    it('still unhealthy inside the grace: applies exactly as before', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        const { positionId } = await liquidatable(ps, collateral, admin, trader, liquidator);
        await time.increaseTo((await nowTs()) + 3601n);
        await expect(ps.finalizeLiquidation(positionId)).to.emit(ps, 'LiquidationFinalized');
        expect((await ps.getPosition(positionId)).size).to.equal(0n);
    });
});

describe('PerpetualSettlement v2 — T1c fees, caps, oracle params', function () {
    it('charges the market taker fee on open and close into the insurance fund', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        const feeMarket = ethers.id('FEE-USD');
        await ps.connect(admin).configureMarket(
            feeMarket, 50n, 100n, 10n, 10n,
            ethers.parseEther('100'), ethers.parseEther('1000'), ethers.parseEther('100'),
        );
        await ps.connect(admin).setInitialMarkPrice(feeMarket, ethers.parseEther('1'));
        await submit(ps, admin, feeMarket, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('10'));

        const fundBefore = (await ps.getInsuranceFund()).balance;
        await openPosition(ps, trader, {
            market: feeMarket,
            size: ethers.parseEther('1'),
            entryPrice: MAX,
            leverage: 10n,
            nonce: 1n,
        });
        // notional 1.0, fee 10 bps = 0.001
        expect((await ps.getInsuranceFund()).balance).to.equal(fundBefore + ethers.parseEther('0.001'));
        const [positionId] = await ps.getUserPositions(trader.address);

        await closePosition(ps, trader, positionId, { exitPrice: MIN, nonce: 2n });
        // close fee 10 bps of notional 1.0 = 0.001
        expect((await ps.getInsuranceFund()).balance).to.equal(fundBefore + ethers.parseEther('0.002'));
    });

    it('updateMarket changes the fee and caps; bounds are enforced', async function () {
        const { ps, collateral, admin } = await deployPerpsFixture();
        await expect(
            ps.connect(admin).updateMarket(MARKET, 1_001n, ethers.parseEther('1'), ethers.parseEther('1'), ethers.parseEther('1')),
        ).to.be.revertedWithCustomError(ps, 'ZeroAmount');
        await expect(
            ps.connect(admin).updateMarket(MARKET, 10n, ethers.parseEther('2'), ethers.parseEther('1'), ethers.parseEther('1')),
        ).to.be.revertedWithCustomError(ps, 'InvalidRiskLimit');
        await ps.connect(admin).updateMarket(MARKET, 20n, ethers.parseEther('100'), ethers.parseEther('1000'), ethers.parseEther('100'));
        const m = await ps.markets(MARKET);
        expect(m.takerFeeBps).to.equal(20n);
        expect(m.maxPositionSize).to.equal(ethers.parseEther('100'));
    });

    it('setOracleParams is bounded and widening the age keeps closes alive', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await expect(ps.connect(admin).setOracleParams(60n, 500n)).to.be.revertedWithCustomError(ps, 'OracleParamsOutOfBounds');
        await expect(ps.connect(admin).setOracleParams(3600n, 50n)).to.be.revertedWithCustomError(ps, 'OracleParamsOutOfBounds');

        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await openPosition(ps, trader, { size: ethers.parseEther('1'), entryPrice: MAX, leverage: 10n });
        const [positionId] = await ps.getUserPositions(trader.address);

        await time.increaseTo((await nowTs()) + 4000n);
        await expect(
            closePosition(ps, trader, positionId, { exitPrice: MIN, nonce: 2n }),
        ).to.be.revertedWithCustomError(ps, 'PriceStale');

        // Widen to 24 hours: the close is alive at the last mark.
        await ps.connect(admin).setOracleParams(24n * 3600n, 500n);
        await expect(
            closePosition(ps, trader, positionId, { exitPrice: MIN, nonce: 3n }),
        ).to.emit(ps, 'PositionClosed');
    });

    it('anchors the first mark: unset and out-of-band first prices are refused', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        const fresh = ethers.id('FRESH-USD');
        await ps.connect(admin).configureMarket(
            fresh, 50n, 100n, 0n, 10n,
            ethers.parseEther('100'), ethers.parseEther('1000'), ethers.parseEther('100'),
        );
        await expect(submit(ps, admin, fresh, ethers.parseEther('1'), 1))
            .to.be.revertedWithCustomError(ps, 'InitialPriceNotSet');

        await ps.connect(admin).setInitialMarkPrice(fresh, ethers.parseEther('1'));
        await expect(submit(ps, admin, fresh, ethers.parseEther('1.2'), 1))
            .to.be.revertedWithCustomError(ps, 'PriceDeviationExceedsMax');
        await expect(submit(ps, admin, fresh, ethers.parseEther('1.04'), 1)).to.emit(ps, 'MarkPriceSubmitted');

        // The anchor cannot be moved once the first mark exists.
        await expect(ps.connect(admin).setInitialMarkPrice(fresh, ethers.parseEther('1')))
            .to.be.revertedWithCustomError(ps, 'InitialPriceAlreadySet');
        trader; // silence
    });
});

describe('PerpetualSettlement v2 — T1d stale settlement', function () {
    it('a stale mark blocks opens and closes but allows liquidation with StaleSettlement', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.01'));
        await openPosition(ps, trader, { size: ethers.parseEther('0.5'), entryPrice: MAX, leverage: 100n });
        const [positionId] = await ps.getUserPositions(trader.address);

        // Unhealthy at the last mark, then the oracle goes quiet.
        await submit(ps, admin, MARKET, ethers.parseEther('0.98'), 2);
        await time.increaseTo((await nowTs()) + 4000n);

        // Opens are blocked while stale.
        await expect(
            openPosition(ps, trader, { size: ethers.parseEther('0.1'), entryPrice: MAX, leverage: 10n, nonce: 2n }),
        ).to.be.revertedWithCustomError(ps, 'PriceStale');

        const positionValue = (ethers.parseEther('0.5') * ethers.parseEther('0.98')) / ethers.parseEther('1');
        const bond = (positionValue * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await expect(ps.connect(liquidator).liquidatePosition(positionId)).to.emit(ps, 'StaleSettlement');

        // Closes remain blocked while stale.
        await expect(
            closePosition(ps, trader, positionId, { exitPrice: MIN, nonce: 2n }),
        ).to.be.revertedWithCustomError(ps, 'AccountLiquidationLocked');

        await time.increaseTo((await nowTs()) + 3601n);
        await expect(ps.finalizeLiquidation(positionId)).to.emit(ps, 'LiquidationFinalized');
    });
});

describe('PerpetualSettlement v2 — account margin, partial liquidation, coverage, round cap', function () {
    it('HIGH-FREE-MARGIN: one deposit cannot back two positions each at the margin limit', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        await openPosition(ps, trader, {
            size: ethers.parseEther('10'),
            entryPrice: MAX,
            leverage: 10n,
        });
        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('1'),
                entryPrice: MAX,
                leverage: 10n,
                nonce: 2n,
            }),
        ).to.be.revertedWithCustomError(ps, 'InsufficientMargin');
    });

    it('HIGH-FREE-MARGIN: an underwater account cannot open another position', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('10'),
            entryPrice: MAX,
            leverage: 10n,
        });
        await submit(ps, admin, MARKET, ethers.parseEther('0.95'), 2);
        await submit(ps, admin, MARKET, ethers.parseEther('0.9025'), 3);

        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('0.1'),
                entryPrice: MAX,
                leverage: 10n,
                nonce: 2n,
            }),
        ).to.be.revertedWithCustomError(ps, 'AccountUnhealthy');
    });

    it('PERPS-PARTIAL-LIQUIDATION: a size >= 1e18 is partially closed and the OI ledger falls by the removed notional', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.05'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('2'),
            entryPrice: MAX,
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);
        await submit(ps, admin, MARKET, ethers.parseEther('0.979'), 2);

        const oiBefore = await ps.totalOpenInterest();
        const notionalBefore = (await ps.getPosition(positionId)).notionalValue;
        const value = (ethers.parseEther('2') * ethers.parseEther('0.979')) / ethers.parseEther('1');
        const bond = (value * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        await time.increaseTo((await nowTs()) + 3601n);
        await ps.connect(liquidator).finalizeLiquidation(positionId);
        await submit(ps, admin, MARKET, ethers.parseEther('0.979'), 3);

        const pos = await ps.getPosition(positionId);
        expect(pos.size).to.be.greaterThan(0n);
        expect(pos.size).to.be.lessThan(ethers.parseEther('2'));
        const notionalAfter = pos.notionalValue;
        expect(notionalAfter).to.be.lessThan(notionalBefore);
        expect(await ps.totalOpenInterest()).to.equal(oiBefore - (notionalBefore - notionalAfter));

        await expect(
            closePosition(ps, trader, positionId, { exitPrice: MIN, nonce: 2n }),
        ).to.emit(ps, 'PositionClosed');
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('PERPS-INSURANCE-COVERAGE: the manager cannot withdraw below the open-interest floor', async function () {
        const { ps, collateral, admin, trader, ops } = await deployPerpsFixture();
        await ps.connect(admin).grantRole(await ps.INSURANCE_MANAGER_ROLE(), admin.address);
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await openPosition(ps, trader, { size: ethers.parseEther('1'), entryPrice: MAX, leverage: 10n });

        const fund = (await ps.getInsuranceFund()).balance;
        await expect(
            ps.connect(admin).withdrawInsurance(fund),
        ).to.be.revertedWithCustomError(ps, 'InsufficientInsuranceCoverage');
        await ps.connect(admin).withdrawInsurance(fund - ethers.parseEther('0.1'));
        expect((await ps.getInsuranceFund()).balance).to.equal(ethers.parseEther('0.1'));
        await expect(
            ps.connect(admin).withdrawInsurance(1n),
        ).to.be.revertedWithCustomError(ps, 'InsufficientInsuranceCoverage');
    });

    it('PERPS-ROUND-STEP: a round jump larger than the cap is refused, a normal round still works', async function () {
        const { ps, admin } = await deployPerpsFixture();
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);
        await expect(
            ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 2_000_001n, '0x00'),
        ).to.be.revertedWithCustomError(ps, 'StaleOracleRound');
        await expect(
            ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 2n, '0x00'),
        ).to.emit(ps, 'MarkPriceSubmitted');
    });
});

describe('PerpetualSettlement v2 — stateful fuzz invariant', function () {
    it('FUZZ-SOLVENCY: the liability ledger holds after every random action', async function () {
        this.timeout(120000);
        const { ps, collateral, admin, liquidator, trader, other, ops } = await deployPerpsFixture();
        await ps.connect(admin).setLiquidationParams(10n, 10n);
        await submit(ps, admin, MARKET, ethers.parseEther('1'), 1);

        const accounts = [trader, other];
        for (const a of accounts) {
            await depositMargin(collateral, ps, a, ethers.parseEther('5'));
        }

        // Deterministic LCG (no Math.random in production code, and tests must
        // be reproducible).
        let seed = 0x1234abcd;
        const rnd = (n) => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed % n;
        };

        let lastMark = ethers.parseEther('1');
        let round = 1n;
        for (let step = 0; step < 24; step++) {
            const action = rnd(6);
            try {
                if (action === 0) {
                    // Move the mark by at most 4% (inside the 5% breaker).
                    const up = rnd(2) === 0;
                    const move = BigInt(1 + rnd(400));
                    const next = up ? lastMark + (lastMark * move) / BPS : lastMark - (lastMark * move) / BPS;
                    if (next > 0n) {
                        round += 1n;
                        await submit(ps, admin, MARKET, next, round);
                        lastMark = next;
                    }
                } else if (action === 1 || action === 2) {
                    const who = accounts[rnd(2)];
                    const side = rnd(2);
                    const size = ethers.parseEther(String(1 + rnd(5))) / 10n;
                    await openPosition(ps, who, {
                        side,
                        size,
                        entryPrice: side === 0 ? MAX : MIN,
                        leverage: 10n,
                        nonce: BigInt(100 + step),
                    });
                } else if (action === 3) {
                    const who = accounts[rnd(2)];
                    const ids = await ps.getUserPositions(who.address);
                    if (ids.length > 0) {
                        const id = ids[rnd(ids.length)];
                        const pos = await ps.getPosition(id);
                        await closePosition(ps, who, id, {
                            exitPrice: Number(pos.side) === 0 ? MIN : MAX,
                            nonce: BigInt(200 + step),
                        });
                    }
                } else if (action === 4) {
                    // Deposit or withdraw a small amount.
                    const who = accounts[rnd(2)];
                    if (rnd(2) === 0) {
                        await depositMargin(collateral, ps, who, ethers.parseEther('0.5'));
                    } else {
                        try {
                            await ps.connect(who).withdrawMargin(ethers.parseEther('0.1'));
                        } catch {
                            // Health/lock refusal is a valid outcome.
                        }
                    }
                } else {
                    // Attempt a liquidation of any liquidatable position.
                    for (const who of accounts) {
                        const ids = await ps.getUserPositions(who.address);
                        for (const id of ids) {
                            try {
                                const pos = await ps.getPosition(id);
                                if (pos.size === 0n) continue;
                                const [mark] = await ps.getMarkPrice(MARKET);
                                const pnl = Number(pos.side) === 0
                                    ? (pos.size * (mark - pos.entryPrice)) / ethers.parseEther('1')
                                    : (pos.size * (pos.entryPrice - mark)) / ethers.parseEther('1');
                                const acc = await ps.getAccount(who.address);
                                if (BigInt(acc.accountValue) + (pnl < 0n ? pnl : 0n) <= BigInt(acc.maintenanceMarginRequired)) {
                                    const value = (pos.size * mark) / ethers.parseEther('1');
                                    const bond = (value * 1000n) / BPS;
                                    await collateral.mint(liquidator.address, bond);
                                    await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
                                    await ps.connect(liquidator).liquidatePosition(id);
                                }
                            } catch {
                                // Not liquidatable / already pending: valid.
                            }
                        }
                    }
                }
            } catch {
                // A reverted random action is an acceptable outcome; the
                // invariant must still hold.
            }
            await assertPerpsSolvent(ps, collateral, accounts.map((a) => a.address));
        }

        // Drain the fund to the open-interest coverage floor (not below it) and
        // keep asserting. The dedicated cap test exercises the capped credit.
        await ps.connect(admin).grantRole(await ps.INSURANCE_MANAGER_ROLE(), admin.address);
        const fund = (await ps.getInsuranceFund()).balance;
        const oi = await ps.totalOpenInterest();
        const floor = (oi * 1000n) / BPS;
        if (fund > floor) await ps.connect(admin).withdrawInsurance(fund - floor);
        await assertPerpsSolvent(ps, collateral, accounts.map((a) => a.address));

        // Close everything that remains; some profits are capped at zero.
        for (const who of accounts) {
            const ids = await ps.getUserPositions(who.address);
            for (const id of ids) {
                try {
                    const pos = await ps.getPosition(id);
                    await closePosition(ps, who, id, {
                        exitPrice: Number(pos.side) === 0 ? MIN : MAX,
                        nonce: BigInt(Math.floor(Date.now() / 1000) % 100000),
                    });
                } catch {
                    // A locked/liquidated position is fine.
                }
                await assertPerpsSolvent(ps, collateral, accounts.map((a) => a.address));
            }
        }
    });
});
