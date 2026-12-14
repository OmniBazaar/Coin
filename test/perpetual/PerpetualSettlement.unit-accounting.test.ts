/**
 * @file PerpetualSettlement.unit-accounting.test.ts
 * @description Regressions for the 2026-12-14 unit-accounting fix and the
 *              audit findings it produced:
 *   - unrealised profit is capped at the position's initial margin for margin
 *     and health (no phantom margin from an unrealisable gain);
 *   - the withdrawal floor applies its buffer to the larger of the initial and
 *     maintenance floors and adds any unrealised loss;
 *   - a full liquidation credits a profitable position's liquidated slice at
 *     the open-time margin share (not zero after `delete`);
 *   - a partial liquidation uses the liquidated slice's margin share;
 *   - partial liquidation keeps notionalValue equal to the remaining size.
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
    nowTs,
    assertPerpsSolvent,
} = require('../invariants/helpers/fixtures');

const MAX = ethers.parseEther('1000000000');
const MIN = 1n;

function submit(ps, admin, price, round) {
    return ps.connect(admin).submitMarkPrice(MARKET, price, round, '0x00');
}

function findEvent(ps, receipt, name) {
    return receipt.logs
        .map((l) => {
            try {
                return ps.interface.parseLog(l);
            } catch {
                return null;
            }
        })
        .find((e) => e && e.name === name);
}

describe('PerpetualSettlement unit accounting — 2026-12-14 audit regressions', function () {
    it('AUDIT-HIGH-1: unrealised profit above the margin cap cannot back new positions', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).setOracleParams(3600n, 2000n);
        await submit(ps, admin, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.02'));

        // Short 0.1 XOM at 100x -> 0.001 XOM initial margin.
        await openPosition(ps, trader, {
            side: 1,
            size: ethers.parseEther('0.1'),
            entryPrice: MIN,
            leverage: 100n,
            nonce: 1n,
        });

        // Walk the mark down 20% per round to ~0.086. Raw token PnL is ~1.06
        // XOM, ~1000x the position margin; the fund can never pay more than
        // 0.001 XOM, so only 0.001 may count as equity.
        let price = ethers.parseEther('1');
        let round = 2n;
        while (price > ethers.parseEther('0.1')) {
            price = (price * 8000n) / BPS;
            await submit(ps, admin, price, round);
            round += 1n;
        }

        // Touch the account with a 1-wei deposit so recalculate persists the
        // new mark's PnL (mark submissions do not update account snapshots).
        await depositMargin(collateral, ps, trader, 1n);
        const account = await ps.getAccount(trader.address);
        expect(account.unrealizedPnL).to.equal(ethers.parseEther('0.001'));
        expect(account.availableMargin).to.equal(ethers.parseEther('0.019') + 1n);

        // A new 3 XOM position at 100x needs 0.03 XOM margin, above the real
        // collateral; the uncapped phantom gain would have allowed it.
        await expect(
            openPosition(ps, trader, {
                side: 0,
                size: ethers.parseEther('3'),
                entryPrice: MAX,
                leverage: 100n,
                nonce: 2n,
            }),
        )
            .to.be.revertedWithCustomError(ps, 'InsufficientMargin')
            .withArgs(ethers.parseEther('0.03'), ethers.parseEther('0.019') + 1n);
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('AUDIT-MEDIUM-2b: an unrealised loss reduces the margin available for a new position', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).setOracleParams(3600n, 2000n);
        await submit(ps, admin, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('100'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('200'),
            entryPrice: MAX,
            leverage: 100n,
        });

        // Walk down 20%, then another 6.25% to 0.75: token loss is
        // 200 * (1 - 0.75) / 0.75 = 66.666... XOM. Realised backing is
        // ~33.333 XOM; usedMargin 2 -> available ~31.333 XOM.
        await submit(ps, admin, ethers.parseEther('0.8'), 2);
        await submit(ps, admin, ethers.parseEther('0.75'), 3);
        const loss =
            (ethers.parseEther('200') * (ethers.parseEther('1') - ethers.parseEther('0.75'))) /
            ethers.parseEther('0.75');
        const available = ethers.parseEther('100') - loss - ethers.parseEther('2');

        // A new 9,800 XOM position at 100x needs 98 XOM margin. The buggy
        // formula (totalCollateral - usedMargin = 98) allowed it even though
        // equity was only ~33.33 XOM, leaving the account liquidatable.
        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('9800'),
                entryPrice: MAX,
                leverage: 100n,
                nonce: 2n,
            }),
        )
            .to.be.revertedWithCustomError(ps, 'InsufficientMargin')
            .withArgs(ethers.parseEther('98'), available);
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('AUDIT-MEDIUM-2: the withdrawal floor adds unrealised loss to the larger margin floor', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await submit(ps, admin, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('2'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('10'),
            entryPrice: MAX,
            leverage: 10n,
        });

        // Mark down 2%: token loss = 10 * (1 - 0.98) / 0.98 = 0.2040816 XOM.
        // usedMargin = 1, maintenance = 0.05. Required collateral is
        // 1 * 1.02 + 0.2040816... = 1.2240816... XOM.
        await submit(ps, admin, ethers.parseEther('0.98'), 2);
        const loss =
            (ethers.parseEther('10') * (ethers.parseEther('1') - ethers.parseEther('0.98'))) /
            ethers.parseEther('0.98');
        const required = (ethers.parseEther('1') * (BPS + 200n)) / BPS + loss;

        // Old floor was 1 * 1.02 = 1.02, so withdrawing 0.97 (leaving 1.03)
        // used to pass while equity was only ~0.826 < usedMargin.
        await expect(
            ps.connect(trader).withdrawMargin(ethers.parseEther('0.97')),
        ).to.be.revertedWithCustomError(ps, 'InsufficientCollateral');

        // Leaving exactly the required collateral works.
        const withdrawable = ethers.parseEther('2') - required;
        await ps.connect(trader).withdrawMargin(withdrawable);
        const account = await ps.getAccount(trader.address);
        expect(account.totalCollateral).to.equal(required);
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('AUDIT-HIGH-2: full liquidation of a profitable small position credits its margin share', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await submit(ps, admin, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.21'));

        // Long 0.5 XOM (margin 0.005) + short 20 XOM (margin 0.2).
        await openPosition(ps, trader, {
            side: 0,
            size: ethers.parseEther('0.5'),
            entryPrice: MAX,
            leverage: 100n,
            nonce: 1n,
        });
        await openPosition(ps, trader, {
            side: 1,
            size: ethers.parseEther('20'),
            entryPrice: MIN,
            leverage: 100n,
            nonce: 2n,
        });
        const [longId] = await ps.getUserPositions(trader.address);

        // +5%: long gains 0.5 * 0.05 / 1.05 = 0.023809... XOM; short loses
        // 0.95238 XOM -> the account is unhealthy and the profitable long is
        // the full-liquidation path (size 0.5 < 1e18).
        await submit(ps, admin, ethers.parseEther('1.05'), 2);
        const bond = (ethers.parseEther('0.5') * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(longId);
        await time.increaseTo((await nowTs()) + 3601n);

        const tx = await ps.connect(liquidator).finalizeLiquidation(longId);
        const receipt = await tx.wait();
        const capped = findEvent(ps, receipt, 'ProfitCapped');
        expect(capped, 'expected ProfitCapped at the slice margin cap').to.not.equal(undefined);
        // Slice margin = the position's full 0.005 XOM initial margin.
        expect(capped.args.credited).to.equal(ethers.parseEther('0.005'));
        expect(capped.args.credited).to.be.greaterThan(0n);
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('AUDIT-HIGH-2b: partial liquidation caps profit at the liquidated slice margin and keeps notional == size', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await submit(ps, admin, ethers.parseEther('1'), 1);
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.22'));

        // Long 2 XOM (margin 0.02) + short 20 XOM (margin 0.2).
        await openPosition(ps, trader, {
            side: 0,
            size: ethers.parseEther('2'),
            entryPrice: MAX,
            leverage: 100n,
            nonce: 1n,
        });
        await openPosition(ps, trader, {
            side: 1,
            size: ethers.parseEther('20'),
            entryPrice: MIN,
            leverage: 100n,
            nonce: 2n,
        });
        const [longId] = await ps.getUserPositions(trader.address);

        // +5%: account value is negative -> health 0 -> 80% partial
        // liquidation of the long: liquidatedSize 1.6, slice margin 0.016.
        await submit(ps, admin, ethers.parseEther('1.05'), 2);
        const maxBond = (ethers.parseEther('2') * 1000n) / BPS;
        await collateral.mint(liquidator.address, maxBond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), maxBond);
        await ps.connect(liquidator).liquidatePosition(longId);
        await time.increaseTo((await nowTs()) + 3601n);

        const receipt = await (await ps.connect(liquidator).finalizeLiquidation(longId)).wait();
        const capped = findEvent(ps, receipt, 'ProfitCapped');
        expect(capped, 'expected ProfitCapped at the slice margin cap').to.not.equal(undefined);
        expect(capped.args.credited).to.equal(ethers.parseEther('0.016'));

        const pos = await ps.getPosition(longId);
        expect(pos.size).to.equal(ethers.parseEther('0.4'));
        expect(pos.notionalValue).to.equal(pos.size);
        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });
});
