/**
 * @file perps.invariants.test.ts
 * @description Money-path invariants for `PerpetualSettlement`.
 *
 * Encodes the property that the 2026-12-08 defect violated — a trader's own
 * `entryPrice`/`exitPrice` must never size notional, margin or P&L — plus the
 * collateral-conservation, no-marginless-position and liquidation-reward
 * invariants the economic review requires.
 *
 * Each test is independent, deterministic (clock pinned by the fixture), and
 * carries an assertion message naming the invariant so a failure is a diagnosis.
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

describe('PerpetualSettlement — money-path invariants', function () {
    // ─────────────────────────────────────────────────────────────────────
    // Price binding (the deployed defect)
    // ─────────────────────────────────────────────────────────────────────

    it('PERPS-PRICE-BINDING: a trader\'s signed entryPrice never sizes notional or margin', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        // `entryPrice = 1 wei` is a 1e18x lie against a 1.0 mark. It is signed
        // and accepted by the ABI, but must be ignored.
        await openPosition(ps, trader, {
            size: ethers.parseEther('1'),
            entryPrice: 1n,
            leverage: 10n,
        });

        const [positionId] = await ps.getUserPositions(trader.address);
        const pos = await ps.getPosition(positionId);

        expect(
            pos.entryPrice,
            'PERPS-PRICE-BINDING: the executed entry price must be the oracle mark ' +
                '(1e18), not the trader-signed entryPrice (1 wei)',
        ).to.equal(ethers.parseEther('1'));
        expect(
            pos.notionalValue,
            'PERPS-PRICE-BINDING: notional must be size * mark, not size * signed price',
        ).to.equal(ethers.parseEther('1'));
        expect(
            pos.initialMargin,
            'PERPS-PRICE-BINDING: initial margin must be derived from the mark ' +
                '(notional/leverage = 0.1e18)',
        ).to.equal(ethers.parseEther('0.1'));
    });

    it('PERPS-NO-UNFUNDED-POSITION: a zero-collateral account cannot open at a fabricated price', async function () {
        const { ps, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');

        // Exact PoC variant A from security/perps-poc.md: size 0.1 at a 1-wei
        // self-signed price, no deposit. Under the deployed defect the notional
        // rounded to zero, margin rounded to zero, and the position opened.
        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('0.1'),
                entryPrice: 1n,
                leverage: 10n,
            }),
        )
            .to.be.revertedWithCustomError(ps, 'InsufficientMargin')
            .withArgs(ethers.parseEther('0.01'), 0n);
    });

    it('PERPS-ZERO-MARGIN: an open whose initial margin rounds to zero reverts ZeroInitialMargin', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        // A 1-wei mark makes size * price round to a zero notional below 1 unit,
        // so the implied initial margin is exactly zero even though the account
        // holds plenty of collateral. Zero-margin positions must never exist.
        await ps.connect(admin).submitMarkPrice(MARKET, 1n, 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        await expect(
            openPosition(ps, trader, {
                size: ethers.parseEther('0.01'), // == minPositionSize
                entryPrice: 1n,
                leverage: 100n,
            }),
        ).to.be.revertedWithCustomError(ps, 'ZeroInitialMargin');

        invariant(
            (await ps.getUserPositions(trader.address)).length === 0,
            'PERPS-ZERO-MARGIN: no position may be recorded when initial margin is zero',
        );
    });

    // ─────────────────────────────────────────────────────────────────────
    // Exit price binding + collateral conservation
    // ─────────────────────────────────────────────────────────────────────

    it('PERPS-EXIT-BINDING: closing credits mark-based P&L, never the signed exitPrice', async function () {
        const { ps, collateral, admin, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));

        await openPosition(ps, trader, {
            size: ethers.parseEther('1'),
            entryPrice: ethers.parseEther('1'),
            leverage: 10n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);

        // Mark moves +2% (well inside the 500 bps breaker).
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1.02'), 2, '0x00');

        // The trader signs a 1e25 exit price — 1e7x the mark.
        const tx = await closePosition(ps, trader, positionId, {
            exitPrice: ethers.parseEther('10000000'),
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

        // size 1 * (1.02 - 1.00) = 0.02 — not 1e25 - 1.
        expect(
            closed.args.realizedPnL,
            'PERPS-EXIT-BINDING: realized P&L must be size * (mark - entry) = 0.02e18, ' +
                'not size * (signed exitPrice - entry)',
        ).to.equal(ethers.parseEther('0.02'));
        expect(
            closed.args.exitPrice,
            'PERPS-EXIT-BINDING: the executed exit price must be the oracle mark',
        ).to.equal(ethers.parseEther('1.02'));
    });

    it('PERPS-COLLATERAL-CONSERVATION: P&L is zero-sum; no account can withdraw more than deposit + mark-based P&L', async function () {
        const { ps, collateral, admin, trader, other } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('1'));
        await depositMargin(collateral, ps, other, ethers.parseEther('1'));

        // Two equal and opposite positions: whatever one gains, the other loses.
        await openPosition(ps, trader, {
            size: ethers.parseEther('2'),
            entryPrice: ethers.parseEther('1'),
            leverage: 10n,
            side: 0, // long
            nonce: 1n,
        });
        await openPosition(ps, other, {
            size: ethers.parseEther('2'),
            entryPrice: ethers.parseEther('1'),
            leverage: 10n,
            side: 1, // short
            nonce: 1n,
        });
        const [longId] = await ps.getUserPositions(trader.address);
        const [shortId] = await ps.getUserPositions(other.address);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1.03'), 2, '0x00');

        // Close at fabricated 1e30 / 1-wei prices; the credits must still be
        // the mark-based +0.06 / -0.06.
        await closePosition(ps, trader, longId, {
            exitPrice: ethers.parseEther('1000000000000'),
            nonce: 2n,
        });
        await closePosition(ps, other, shortId, { exitPrice: 1n, nonce: 2n });

        const longAcc = await ps.getAccount(trader.address);
        const shortAcc = await ps.getAccount(other.address);
        expect(
            longAcc.totalCollateral,
            'PERPS-COLLATERAL-CONSERVATION: the long must hold deposit + 2*(0.03) = 1.06e18',
        ).to.equal(ethers.parseEther('1.06'));
        expect(
            shortAcc.totalCollateral,
            'PERPS-COLLATERAL-CONSERVATION: the short must hold deposit - 2*(0.03) = 0.94e18',
        ).to.equal(ethers.parseEther('0.94'));

        // Aggregate claims never exceed aggregate deposits: P&L creates nothing.
        await assertPerpsSolvent(ps, collateral, [trader.address, other.address]);
        expect(
            BigInt(longAcc.totalCollateral) + BigInt(shortAcc.totalCollateral),
            'PERPS-COLLATERAL-CONSERVATION: sum of account claims must equal the sum of ' +
                'deposits (2e18); a price lie must not mint collateral',
        ).to.equal(ethers.parseEther('2'));

        const before = await collateral.balanceOf(trader.address);
        await ps.connect(trader).withdrawMargin(ethers.parseEther('1.06'));
        expect(
            (await collateral.balanceOf(trader.address)) - before,
            'PERPS-COLLATERAL-CONSERVATION: withdrawing the booked balance must pay ' +
                'exactly that balance',
        ).to.equal(ethers.parseEther('1.06'));

        // Withdrawing even 1 wei more than booked is refused.
        await expect(ps.connect(trader).withdrawMargin(1n)).to.be.revertedWithCustomError(
            ps,
            'InsufficientCollateral',
        );

        // The loser can still be paid in full from what remains.
        await ps.connect(other).withdrawMargin(ethers.parseEther('0.94'));
        expect(
            await collateral.balanceOf(await ps.getAddress()),
            'PERPS-COLLATERAL-CONSERVATION: after every claim is paid the contract ' +
                'must hold no residual collateral',
        ).to.equal(0n);
    });

    // ─────────────────────────────────────────────────────────────────────
    // Liquidation reward bound
    // ─────────────────────────────────────────────────────────────────────

    it('PERPS-LIQUIDATION-REWARD: a liquidator is never paid more than the position\'s remaining equity', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        // Tiny fee/reward (10 bps each) so a liquidatable-but-solvent position
        // still has equity above the fee.
        await ps.connect(admin).setLiquidationParams(10n, 10n);
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');

        await depositMargin(collateral, ps, trader, ethers.parseEther('0.02'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('0.5'),
            entryPrice: ethers.parseEther('1'),
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);

        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.964'), 2, '0x00');

        // 100x long, size 0.5, entry 1.0, mark 0.964 -> unrealized -0.018,
        // equity = 0.02 - 0.018 = 0.002 (below maintenance 0.0025).
        const positionValue = (ethers.parseEther('0.5') * ethers.parseEther('0.964')) / ethers.parseEther('1');
        const bond = (positionValue * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        // `liquidatePosition` re-marks the account, so its accountValue is the
        // pre-liquidation equity at the mark the liquidation used.
        const pre = await ps.getAccount(trader.address);
        const equity = BigInt(pre.accountValue);
        expect(equity).to.equal(ethers.parseEther('0.002'));

        await time.increaseTo((await nowTs()) + 3601n);

        const fee = (positionValue * 10n) / BPS;
        const expectedReward = (positionValue * 10n) / BPS;

        const liquidatorBefore = await collateral.balanceOf(liquidator.address);
        const fundBefore = (await ps.getInsuranceFund()).balance;
        await ps.connect(liquidator).finalizeLiquidation(positionId);
        const liquidatorAfter = await collateral.balanceOf(liquidator.address);

        // Bond is returned; the reward is the only other inflow.
        const rewardPaid = liquidatorAfter - liquidatorBefore - bond;
        expect(
            rewardPaid,
            'PERPS-LIQUIDATION-REWARD: the liquidator may receive at most the ' +
                'scheduled reward (10 bps of position value)',
        ).to.equal(expectedReward);
        invariant(
            rewardPaid <= equity,
            `PERPS-LIQUIDATION-REWARD: reward ${rewardPaid} exceeds remaining equity ` +
                `${equity}; a liquidation may not manufacture value for the liquidator.`,
        );

        // Full conservation: every wei of equity is either left with the trader
        // or paid as the reward/fee — never duplicated.
        const post = await ps.getAccount(trader.address);
        const fundAfter = (await ps.getInsuranceFund()).balance;
        invariant(
            BigInt(post.totalCollateral) + rewardPaid + (fundAfter - fundBefore) === equity,
            'PERPS-LIQUIDATION-CONSERVATION: trader remainder + reward + insurance fee ' +
                `must equal the pre-liquidation equity (${equity} wei)`,
        );
        invariant(
            fundAfter - fundBefore === fee,
            'PERPS-LIQUIDATION-CONSERVATION: the insurance fund must rise by exactly the ' +
                'liquidation fee debited from the trader',
        );

        await assertPerpsSolvent(ps, collateral, [trader.address]);
    });

    it('PERPS-LIQUIDATION-REWARD: an underwater position pays the liquidator zero reward', async function () {
        const { ps, collateral, admin, liquidator, trader } = await deployPerpsFixture();
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('1'), 1, '0x00');
        await depositMargin(collateral, ps, trader, ethers.parseEther('0.01'));
        await openPosition(ps, trader, {
            size: ethers.parseEther('0.5'),
            entryPrice: ethers.parseEther('1'),
            leverage: 100n,
        });
        const [positionId] = await ps.getUserPositions(trader.address);

        // mark 0.98 -> -0.01 unrealized on a 0.01 deposit: equity exactly 0.
        await ps.connect(admin).submitMarkPrice(MARKET, ethers.parseEther('0.98'), 2, '0x00');
        const positionValue = (ethers.parseEther('0.5') * ethers.parseEther('0.98')) / ethers.parseEther('1');
        const bond = (positionValue * 1000n) / BPS;
        await collateral.mint(liquidator.address, bond);
        await collateral.connect(liquidator).approve(await ps.getAddress(), bond);
        await ps.connect(liquidator).liquidatePosition(positionId);

        await time.increaseTo((await nowTs()) + 3601n);
        const before = await collateral.balanceOf(liquidator.address);
        await ps.connect(liquidator).finalizeLiquidation(positionId);
        const after = await collateral.balanceOf(liquidator.address);

        expect(
            after - before,
            'PERPS-LIQUIDATION-REWARD: with zero equity the liquidator may only get ' +
                'its bond back — no reward may be minted from the insurance backstop',
        ).to.equal(bond);
        expect(
            (await ps.getAccount(trader.address)).totalCollateral,
            'PERPS-LIQUIDATION-REWARD: an underwater account may not retain collateral',
        ).to.equal(0n);
    });
});
