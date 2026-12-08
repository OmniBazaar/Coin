/**
 * @file amm.invariants.test.ts
 * @description Constant-product invariants for `AMMPermissionless` + `AMMPool`.
 *
 * The AMM is the other half of the money path the economic review names: a swap
 * must conserve the trader's input (pool inflow + vault fee == amountIn), must
 * never reduce the pool's K, and must never pay more output than the
 * constant-product quote net of the protocol fee. K growth is allowed — it is
 * the LPs' fee revenue — but it must be bounded by what the trader paid.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');

const {
    deployAmmFixture,
    poolK,
    nowTs,
    invariant,
    SWAP_IN,
} = require('./helpers/fixtures');

const PROTOCOL_FEE_BPS = 30n;
const BPS = 10_000n;

function protocolFee(amountIn: bigint): bigint {
    return (amountIn * PROTOCOL_FEE_BPS) / BPS;
}

describe('AMMPermissionless + AMMPool — constant-product invariants', function () {
    it('AMM-K-MONOTONICITY: no swap reduces K, and any K growth is funded by the trader', async function () {
        const { amm, pool, tokenA, tokenB, trader, feeVault } = await deployAmmFixture();
        const token0 = await pool.token0();
        const addrA = await tokenA.getAddress();
        const aIsToken0 = addrA.toLowerCase() === token0.toLowerCase();
        const tokenIn = aIsToken0 ? tokenA : tokenB;
        const tokenOut = aIsToken0 ? tokenB : tokenA;

        // ── swap 1: token0 -> token1 ────────────────────────────────────────
        const before = await poolK(pool);
        const traderInBefore = await tokenIn.balanceOf(trader.address);
        const vaultBefore = await tokenIn.balanceOf(feeVault.address);

        await amm
            .connect(trader)
            .swap(
                await tokenIn.getAddress(),
                await tokenOut.getAddress(),
                SWAP_IN,
                0,
                (await nowTs()) + 3600n,
            );

        const after = await poolK(pool);
        const traderSpent = traderInBefore - (await tokenIn.balanceOf(trader.address));
        const vaultFee = (await tokenIn.balanceOf(feeVault.address)) - vaultBefore;
        const poolIn = after.r0 - before.r0; // swap 1 is token0 -> token1

        // 1. Conservation of the trader's input: every wei debited lands either
        //    in the pool or in the fee vault.
        invariant(
            traderSpent === poolIn + vaultFee,
            `AMM-FEE-CONSERVATION: the trader paid ${traderSpent} but the pool received ` +
                `${poolIn} and the vault ${vaultFee}; swap must not create or destroy tokens.`,
        );
        invariant(
            traderSpent === SWAP_IN,
            `AMM-FEE-CONSERVATION: amountIn ${SWAP_IN} must be debited exactly once`,
        );

        // 2. K never decreases: the pool cannot be drained by trading.
        invariant(
            after.k >= before.k,
            `AMM-K-MONOTONICITY: K fell from ${before.k} to ${after.k} across a swap; ` +
                'constant-product pools must accrue, never leak.',
        );

        // 3. K growth is bounded by the inflow the trader actually paid for.
        //    For a fee-bearing constant-product swap the maximum growth is
        //    K0 * poolIn / r0, so anything above that is value the trader did
        //    not fund.
        const reserveBefore = before.r0; // swap 1 is token0 -> token1
        const maxGrowth = (before.k * poolIn) / reserveBefore;
        invariant(
            after.k - before.k <= maxGrowth + 1n,
            `AMM-K-FUNDED: K grew by ${after.k - before.k} but the trader's inflow only ` +
                `funds ${maxGrowth}; unfunded K growth means the pool was credited value ` +
                'that no trader paid for.',
        );

        // ── swap 2: token1 -> token0, so both reserves are exercised ────────
        const mid = await poolK(pool);
        const traderIn2Before = await tokenOut.balanceOf(trader.address);
        const vault2Before = await tokenOut.balanceOf(feeVault.address);
        await amm
            .connect(trader)
            .swap(
                await tokenOut.getAddress(),
                await tokenIn.getAddress(),
                SWAP_IN,
                0,
                (await nowTs()) + 3600n,
            );
        const end = await poolK(pool);

        const spent2 = traderIn2Before - (await tokenOut.balanceOf(trader.address));
        const fee2 = (await tokenOut.balanceOf(feeVault.address)) - vault2Before;
        const poolIn2 = end.r1 - mid.r1; // swap 2 is token1 -> token0

        invariant(
            spent2 === poolIn2 + fee2,
            'AMM-FEE-CONSERVATION: the reverse swap must also conserve the trader input',
        );
        invariant(
            end.k >= mid.k,
            `AMM-K-MONOTONICITY: K fell on the reverse swap (${mid.k} -> ${end.k})`,
        );
    });

    it('AMM-CURVE-BOUND: a swap never pays more than the constant-product quote net of fee', async function () {
        const { amm, pool, tokenA, tokenB, trader } = await deployAmmFixture();
        const token0 = await pool.token0();

        // Trade token0 in, read the reserves from the pool's own order.
        const inIsToken0 = (await tokenA.getAddress()).toLowerCase() === token0.toLowerCase();
        const tokenIn = inIsToken0 ? tokenA : tokenB;
        const tokenOut = inIsToken0 ? tokenB : tokenA;

        const before = await poolK(pool);
        const [reserveIn, reserveOut] = inIsToken0
            ? [before.r0, before.r1]
            : [before.r1, before.r0];

        // Quote exactly as the constant-product curve defines it from the
        // post-fee input; the executed output may never beat this.
        const amountInAfterFee = SWAP_IN - protocolFee(SWAP_IN);
        const quotedOut = (reserveOut * amountInAfterFee) / (reserveIn + amountInAfterFee);

        const outBefore = await tokenOut.balanceOf(trader.address);
        await amm
            .connect(trader)
            .swap(
                await tokenIn.getAddress(),
                await tokenOut.getAddress(),
                SWAP_IN,
                0,
                (await nowTs()) + 3600n,
            );
        const received = (await tokenOut.balanceOf(trader.address)) - outBefore;

        expect(
            received,
            'AMM-CURVE-BOUND: output must equal the constant-product quote net of the ' +
                '0.30% protocol fee — no swap may pay more than the curve allows',
        ).to.equal(quotedOut);

        const after = await poolK(pool);
        invariant(
            after.r0 * after.r1 >= before.r0 * before.r1,
            `AMM-CURVE-BOUND: reserves after the swap (${after.r0}x${after.r1}) must ` +
                `not be worth less than before (${before.r0}x${before.r1})`,
        );
    });
});
