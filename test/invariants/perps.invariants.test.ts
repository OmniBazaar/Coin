/**
 * @file perps.invariants.test.ts
 * @description Money-path invariants for `PerpetualSettlement` (v2).
 *
 * Encodes the properties the replacement must hold:
 *   - the trader's signed price is an **acceptable** bound, never the executed
 *     price;
 *   - P&L is settled against the insurance fund (the explicit counterparty),
 *     so the liability ledger is exact;
 *   - profit credit is capped by the fund and the cap is visible;
 *   - a loss beyond collateral is a visible shortfall, never silent;
 *   - open interest and account notional are capped and pool-covered.
 *
 * Each test is deterministic (the fixture pins the clock) and carries an
 * assertion message naming the invariant.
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
} = require('./helpers/fixtures');

const MAX_ACCEPTABLE = ethers.parseEther('1000000000');
const MIN_ACCEPTABLE = 1n;

describe('PerpetualSettlement — money-path invariants (v2)', function () {
    // ─────────────────────────────────────────────────────────────────────
    // Price binding and acceptable price
    // ─────────────────────────────────────────────────────────────────────

    it('PERPS-PRICE-BINDING: the executed entry is the oracle mark, not the signed bound', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        // A long accepts any price up to 1e9; the executed entry is the mark.
        await openPosition(ps, trader, {
            size: ethers.parseEther('1'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 10n,
        });

        const [positionId] = await ps.getUserPositions(trader.address);
        const pos = await ps.getPosition(positionId);
        expect(pos.entryPrice).to.equal(ethers.parseEther('1'));
        expect(pos.notionalValue).to.equal(ethers.parseEther('1'));
        expect(pos.initialMargin).to.equal(ethers.parseEther('0.1'));
    });

    it('PERPS-ACCEPTABLE-PRICE: a long cannot fill above its signed bound, a short cannot fill below its bound', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('1'),
                entryPrice: ethers.parseEther('0.99'), // long accepts at most 0.99
                leverage: 10n,
                nonce: 1n,
            }),
        )
            .to.be.revertedWithCustomError(ps, 'AcceptablePriceNotMet')
            .withArgs(ethers.parseEther('1'), ethers.parseEther('0.99'));

        await expect(
            openPosition(ps, trader, {
                side: 1,
                size: ethers.parseEther('1'),
                entryPrice: ethers.parseEther('1.01'), // short accepts at least 1.01
                leverage: 10n,
                nonce: 2n,
            }),
        )
            .to.be.revertedWithCustomError(ps, 'AcceptablePriceNotMet')
            .withArgs(ethers.parseEther('1'), ethers.parseEther('1.01'));

        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('1'),
                entryPrice: 0n,
                leverage: 10n,
                nonce: 3n,
            }),
        ).to.be.revertedWithCustomError(ps, 'InvalidAcceptablePrice');
    });

    it('PERPS-NO-UNFUNDED-POSITION: a zero-collateral account cannot open', async function () {
        const { ps, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');

        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('0.1'),
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
            }),
        ).to.be.revertedWithCustomError(ps, 'InsufficientMargin');
    });

    it('PERPS-EXIT-BINDING: closing credits mark-based P&L, not the signed bound', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        await openPosition(ps, trader, {
            size: ethers.parseEther('1'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 10n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1.02'), 2, '0x00');

        // A long close sells at or above the accepted price; 1 wei is always
        // accepted. The executed exit is the mark (1.02).
        const tx = await closePosition(ps, trader, positionId, {
            exitPrice: MIN_ACCEPTABLE,
            nonce: 2n,
        });
        const receipt = await tx.wait();
        const closed = receipt.logs
            .map((l: any) => {
                try {
                    return ps.interface.parseLog(l);
                } catch {
                    return null;
                }
            })
            .find((e: any) => e && e.name === 'PositionClosed');

        // Token-denominated PnL: 1 * (1.02 - 1) / 1.02 = 0.0196078... XOM.
        const expectedPnl =
            (ethers.parseEther('1') * (ethers.parseEther('1.02') - ethers.parseEther('1'))) /
            ethers.parseEther('1.02');
        expect(closed.args.realizedPnL).to.equal(expectedPnl);
        expect(closed.args.exitPrice).to.equal(ethers.parseEther('1.02'));
    });

    it('PERPS-TOKEN-ACCOUNTING: at a live XOM price, margin, caps and PnL are all XOM base units', async function () {
        const { ps, collateral, admin, trader, other } = await deployPerpsFixture();
        const liveMarket = ethers.id('LIVE-XOMUSD');
        // The live XOM mark on 2026-12-14: ~$0.0000471222 per XOM, 18 decimals.
        const P0 = 47122179062197n;
        const P1 = (P0 * 101n) / 100n; // +1%, inside the 100 bps deviation bound
        const size = ethers.parseEther('10');
        const takerFeeBps = 55n;
        const fee = (size * takerFeeBps) / BPS;

        await ps.connect(admin).configureMarket(
            liveMarket, 500n, 1000n, takerFeeBps, 10n,
            ethers.parseEther('1000000'),
            ethers.parseEther('5000000'),
            ethers.parseEther('1000000'),
        );
        await ps.connect(admin).setInitialMarkPrice(liveMarket, P0);
        await ps.connect(admin).submitMarkPrice(liveMarket, P0, 1, '0x00');

        // 10 XOM at 10x needs 1 XOM initial margin; with the 0.055 XOM taker
        // fee a 1 XOM deposit is NOT enough (the old USD mix let 1 XOM back
        // the position because notional was priced in dollars).
        await depositMargin(collateral, ps, other, ethers.parseEther('1'));
        await expect(
            openPosition(ps, other, {
                market: liveMarket,
                size,
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
                nonce: 1n,
            }),
        )
            .to.be.revertedWithCustomError(ps, 'InsufficientMargin')
            .withArgs(ethers.parseEther('1') + fee, ethers.parseEther('1'));

        await depositMargin(collateral, ps, trader, ethers.parseEther('2'));
        await openPosition(ps, trader, {
            market: liveMarket,
            size,
            entryPrice: MAX_ACCEPTABLE,
            leverage: 10n,
            nonce: 1n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);
        const pos = await ps.getPosition(positionId);
        expect(pos.entryPrice).to.equal(P0);
        // Token-denominated notional equals the XOM size, not size * price.
        expect(pos.notionalValue).to.equal(size);
        expect(pos.initialMargin).to.equal(ethers.parseEther('1'));
        expect(pos.maintenanceMargin).to.equal(ethers.parseEther('0.5'));

        // +1% move: realized PnL is converted at the exit mark price.
        await ps.connect(admin).submitMarkPrice(liveMarket, P1, 2, '0x00');
        const expectedPnl = (size * (P1 - P0)) / P1;
        await expect(
            closePosition(ps, trader, positionId, { exitPrice: MIN_ACCEPTABLE, nonce: 2n }),
        )
            .to.emit(ps, 'PositionClosed')
            .withArgs(positionId, trader.address, expectedPnl, P1);

        const account = await ps.getAccount(trader.address);
        const expectedCollateral = ethers.parseEther('2') - fee * 2n + expectedPnl;
        expect(account.totalCollateral).to.equal(expectedCollateral);
        expect(account.accountValue).to.equal(expectedCollateral);
        await assertPerpsSolvent(ps, collateral, [trader.address, other.address]);
    });

    it('PERPS-COVERAGE-TOKEN: insurance coverage compares XOM open interest with the XOM fund', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        const liveMarket = ethers.id('COV-XOMUSD');
        const P0 = 47122179062197n;
        const size = ethers.parseEther('10');

        await ps.connect(admin).configureMarket(
            liveMarket, 500n, 1000n, 0n, 10n,
            ethers.parseEther('1000000'),
            ethers.parseEther('5000000'),
            ethers.parseEther('1000000'),
        );
        await ps.connect(admin).setInitialMarkPrice(liveMarket, P0);
        await ps.connect(admin).submitMarkPrice(liveMarket, P0, 1, '0x00');

        // Drain the fund to 0.5 XOM. A 10 XOM open needs 10% = 1 XOM coverage.
        await ps.connect(admin).grantRole(await ps.INSURANCE_MANAGER_ROLE(), admin.address);
        const fund = (await ps.getInsuranceFund()).balance;
        await ps.connect(admin).withdrawInsurance(fund - ethers.parseEther('0.5'));
        await depositMargin(collateral, ps, trader, ethers.parseEther('2'));

        await expect(
            openPosition(ps, trader, {
                market: liveMarket,
                size,
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
                nonce: 1n,
            }),
        )
            .to.be.revertedWithCustomError(ps, 'InsufficientInsuranceCoverage')
            .withArgs(ethers.parseEther('1'), ethers.parseEther('0.5'));

        await collateral.mint(admin.address, ethers.parseEther('1'));
        await collateral.connect(admin).approve(await ps.getAddress(), ethers.parseEther('1'));
        await ps.connect(admin).depositInsurance(ethers.parseEther('1'));
        await expect(
            openPosition(ps, trader, {
                market: liveMarket,
                size,
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
                nonce: 1n,
            }),
        ).to.emit(ps, 'PositionOpened');
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    // ─────────────────────────────────────────────────────────────────────
    // Fund-as-counterparty conservation
    // ─────────────────────────────────────────────────────────────────────

    it('PERPS-COLLATERAL-CONSERVATION: the fund is the counterparty and P&L creates nothing', async function () {
        const { ps, collateral, admin, trader, other } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await depositMargin(collateral, ps, other, ethers.parseEther('1'));

        await openPosition(ps, trader, {
            size: ethers.parseEther('2'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 10n,
            side: 0,
            nonce: 1n,
        });
        await openPosition(ps, other, {
            size: ethers.parseEther('2'),
            entryPrice: MIN_ACCEPTABLE,
            leverage: 10n,
            side: 1,
            nonce: 1n,
        });
        const [longId] = await ps.getUserPositions(trader.address);
        const [shortId] = await ps.getUserPositions(other.address);

        const fundBefore = (await ps.getInsuranceFund()).balance;
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1.03'), 2, '0x00');

        // Long close sells at/above 1 wei; short close buys at/below 1e9.
        await closePosition(ps, trader, longId, { exitPrice: MIN_ACCEPTABLE, nonce: 2n });
        await closePosition(ps, other, shortId, { exitPrice: MAX_ACCEPTABLE, nonce: 2n });

        // Token-denominated PnL for size 2 at 1.03: 2 * (1.03 - 1) / 1.03.
        const pnl =
            (ethers.parseEther('2') * (ethers.parseEther('1.03') - ethers.parseEther('1'))) /
            ethers.parseEther('1.03');
        const longAcc = await ps.getAccount(trader.address);
        const shortAcc = await ps.getAccount(other.address);
        expect(longAcc.totalCollateral).to.equal(ethers.parseEther('1') + pnl);
        expect(shortAcc.totalCollateral).to.equal(ethers.parseEther('1') - pnl);

        // The long's profit came from the fund; the short's loss went back.
        const fundAfter = (await ps.getInsuranceFund()).balance;
        expect(fundAfter).to.equal(fundBefore);
        await assertPerpsSolvent(ps, collateral, [trader.address, other.address]);

        const before = await collateral.balanceOf(trader.address);
        await ps.connect(trader).withdrawMargin(ethers.parseEther('1') + pnl);
        expect((await collateral.balanceOf(trader.address)) - before).to.equal(ethers.parseEther('1') + pnl);
        await ps.connect(other).withdrawMargin(ethers.parseEther('1') - pnl);
        // Only the seeded fund remains in the contract.
        expect(await collateral.balanceOf(await ps.getAddress())).to.equal(fundAfter);
    });

    it('PERPS-PROFIT-CAPPED: a fund below the profit caps the credit and emits the shortfall', async function () {
        const { ps, collateral, admin, trader, ops } = await deployPerpsFixture();
        await ps.connect(admin).grantRole(await ps.INSURANCE_MANAGER_ROLE(), admin.address);
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        // OI 10 -> the coverage floor is 1. Open at the full free margin, then
        // withdraw the fund down to the floor.
        await openPosition(ps, trader, {
            size: ethers.parseEther('10'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 10n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);
        const fund = (await ps.getInsuranceFund()).balance;
        await ps.connect(admin).withdrawInsurance(fund - ethers.parseEther('1'));
        expect((await ps.getInsuranceFund()).balance).to.equal(ethers.parseEther('1'));

        // Walk the mark +5% four times: token profit is
        // 10 * (1.21550625 - 1) / 1.21550625 = 1.772975... XOM, above the
        // 1.0 fund, so the credit is capped at 1.0.
        for (let i = 0; i < 4; i += 1) {
            const [price] = await ps.getMarkPrice(MARKET);
            await ps.connect(admin).submitMarkPrice(
                MARKET,
                (price * 105n) / 100n,
                BigInt(2 + i),
                '0x00',
            );
        }
        const before = (await ps.getAccount(trader.address)).totalCollateral;
        const tx = await closePosition(ps, trader, positionId, { exitPrice: MIN_ACCEPTABLE, nonce: 2n });
        const receipt = await tx.wait();
        const capped = receipt.logs
            .map((l: any) => {
                try {
                    return ps.interface.parseLog(l);
                } catch {
                    return null;
                }
            })
            .find((e: any) => e && e.name === 'ProfitCapped');
        expect(capped, 'a profit above the fund must emit ProfitCapped').to.not.equal(undefined);
        expect(capped.args[1]).to.be.greaterThan(ethers.parseEther('1.5'));
        expect(capped.args[1]).to.be.lessThan(ethers.parseEther('2'));
        expect(capped.args[2]).to.equal(ethers.parseEther('1'));
        expect((await ps.getAccount(trader.address)).totalCollateral).to.equal(before + ethers.parseEther('1'));
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('PERPS-SHORTFALL-VISIBLE: a loss beyond collateral emits InsuranceShortfall', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.01'));

        await openPosition(ps, trader, {
            size: ethers.parseEther('0.5'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);

        // 4% adverse move: loss 0.02 > 0.01 collateral.
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.96'), 2, '0x00');
        await expect(
            closePosition(ps, trader, positionId, { exitPrice: MIN_ACCEPTABLE, nonce: 2n }),
        ).to.emit(ps, 'InsuranceShortfall');
        expect((await ps.getAccount(trader.address)).totalCollateral).to.equal(0n);
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    // ─────────────────────────────────────────────────────────────────────
    // Caps and coverage
    // ─────────────────────────────────────────────────────────────────────

    it('PERPS-OI-CAP: a market open-interest cap is enforced', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        const capped = ethers.id('CAPPED-USD');
        await ps.connect(admin).configureMarket(
            capped, 50n, 100n, 0n, 10n,
            ethers.parseEther('1'),        // max position
            ethers.parseEther('1'),        // max OI
            ethers.parseEther('10'),       // max account notional (higher than OI)
        );
        await ps.connect(admin).setInitialMarkPrice(capped, ethers.parseEther('1'));
        await ps.connect(admin).submitMarkPrice(capped, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        await expect(
            openPosition(ps, trader, {
                market: capped,
                size: ethers.parseEther('1.01'),
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
            }),
        ).to.be.revertedWithCustomError(ps, 'PositionSizeExceedsMax');

        await openPosition(ps, trader, {
            market: capped,
            size: ethers.parseEther('0.6'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 10n,
            nonce: 1n,
        });
        await expect(
            openPosition(ps, trader, {
                market: capped,
                size: ethers.parseEther('0.6'),
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
                nonce: 2n,
            }),
        ).to.be.revertedWithCustomError(ps, 'OpenInterestCapExceeded');
    });

    it('PERPS-ACCOUNT-NOTIONAL-CAP: one account cannot exceed its notional cap', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        const capped = ethers.id('ACCT-USD');
        await ps.connect(admin).configureMarket(
            capped, 50n, 100n, 0n, 10n,
            ethers.parseEther('5'),
            ethers.parseEther('100'),
            ethers.parseEther('1'),        // max account notional
        );
        await ps.connect(admin).setInitialMarkPrice(capped, ethers.parseEther('1'));
        await ps.connect(admin).submitMarkPrice(capped, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('5'));

        await openPosition(ps, trader, {
            market: capped,
            size: ethers.parseEther('0.6'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 10n,
            nonce: 1n,
        });
        await expect(
            openPosition(ps, trader, {
                market: capped,
                size: ethers.parseEther('0.6'),
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
                nonce: 2n,
            }),
        ).to.be.revertedWithCustomError(ps, 'AccountNotionalCapExceeded');
    });

    it('PERPS-COVERAGE: open interest must be covered by the insurance fund', async function () {
        const { ps, collateral, admin, trader, treasury, ops } = await deployPerpsFixture();
        // Drain the fund to 0.001, then a 0.02 open needs 0.002 coverage.
        await ps.connect(admin).grantRole(await ps.INSURANCE_MANAGER_ROLE(), admin.address);
        const fund = (await ps.getInsuranceFund()).balance;
        await ps.connect(admin).withdrawInsurance(fund - ethers.parseEther('0.001'));
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('0.02'),
                entryPrice: MAX_ACCEPTABLE,
                leverage: 10n,
            }),
        ).to.be.revertedWithCustomError(ps, 'InsufficientInsuranceCoverage');
        treasury; // silence the unused destructure
    });

    // ─────────────────────────────────────────────────────────────────────
    // Liquidation conservation
    // ─────────────────────────────────────────────────────────────────────

    it('PERPS-LIQUIDATION-CONSERVATION: trader + fund + liquidator conserve the deposit', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await ps.connect(admin).setLiquidationParams(10n, 10n);
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');

        const deposit = ethers.parseEther('0.02');
        await depositMargin(collateral, ps, trader, deposit);
        await openPosition(ps, trader, {
            size: ethers.parseEther('0.5'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.964'), 2, '0x00');

        // Full liquidation (size < 1e18): liquidated size is the whole 0.5.
        // Bond is 1000 bps of the collateral-token notional.
        const bond = (ethers.parseEther('0.5') * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        const fundBefore = (await ps.getInsuranceFund()).balance;
        await time.increaseTo((await nowTs()) + 3601n);
        const liqBefore = await collateral.balanceOf(liquidator.address);
        await ps.connect(liquidator).finalizeLiquidation(positionId);
        const liqAfter = await collateral.balanceOf(liquidator.address);
        const rewardPaid = liqAfter - liqBefore - bond;
        const fundAfter = (await ps.getInsuranceFund()).balance;
        const post = (await ps.getAccount(trader.address)).totalCollateral;

        invariant(
            post + rewardPaid + (fundAfter - fundBefore) === deposit,
            'PERPS-LIQUIDATION-CONSERVATION: trader remainder + reward + fund gain must equal the deposit',
        );
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('PERPS-LIQUIDATION-REWARD: an underwater position pays the liquidator zero reward', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.01'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('0.5'),
            entryPrice: MAX_ACCEPTABLE,
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.98'), 2, '0x00');
        const bond = (ethers.parseEther('0.5') * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        await time.increaseTo((await nowTs()) + 3601n);
        const before = await collateral.balanceOf(liquidator.address);
        await ps.connect(liquidator).finalizeLiquidation(positionId);
        const after = await collateral.balanceOf(liquidator.address);

        expect(after - before).to.equal(bond);
        expect((await ps.getAccount(trader.address)).totalCollateral).to.equal(0n);
    });
});
