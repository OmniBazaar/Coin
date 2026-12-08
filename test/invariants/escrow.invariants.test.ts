/**
 * @file escrow.invariants.test.ts
 * @description Money-path invariants for `EscrowV2` (the A06 target: fee
 * conservation, escrow solvency, no double release).
 *
 * The suite asserts properties over a real lifecycle (create -> release /
 * refund -> claim), always against measured token balances rather than the
 * contract's own bookkeeping, so it fails if the books and the tokens diverge
 * in either direction.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers } = require('hardhat');

const {
    ESCROW_FEE_BPS,
    deployEscrowFixture,
    signAttribution,
    assertEscrowSolvent,
    nowTs,
    invariant,
} = require('./helpers/fixtures');

const DAY = 86_400;
const USDC = (n: number): bigint => BigInt(n) * 1_000_000n; // 6 decimals

describe('EscrowV2 — money-path invariants', function () {
    it('ESCROW-SOLVENCY: the token balance always covers open escrows plus claimable credits', async function () {
        const f = await deployEscrowFixture();
        const { escrow, usdc, buyer, seller, stakingPool, protocolTreasury, oddao } = f;
        const token = await usdc.getAddress();
        const escrowAddr = await escrow.getAddress();

        const amounts = [USDC(100), USDC(100), USDC(100)];
        const ids: bigint[] = [];
        for (const amount of amounts) {
            await escrow
                .connect(buyer)
                ['createEscrow(address,address,uint256,uint256)'](
                    seller.address,
                    token,
                    amount,
                    7 * DAY,
                );
            ids.push(await escrow.escrowCounter());
        }

        // Three open escrows, no liabilities yet beyond the principal.
        expect(await usdc.balanceOf(escrowAddr)).to.equal(USDC(300));
        expect(await escrow.totalEscrowed(token)).to.equal(USDC(300));
        await assertEscrowSolvent(escrow, usdc);

        // Release #1: principal leaves (99% seller, 1% fee split), so the
        // escrow must still hold exactly the other two principals plus the
        // credits it owes.
        await escrow.connect(buyer).releaseFunds(ids[0]);
        expect(await escrow.totalEscrowed(token)).to.equal(USDC(200));
        await assertEscrowSolvent(escrow, usdc);
        expect(
            await usdc.balanceOf(escrowAddr),
            'ESCROW-SOLVENCY: after a release the escrow must hold 200 principal + 0.075 ' +
                'claimable credits, nothing less',
        ).to.equal(USDC(200) + 75_000n);

        // Drain the pull-pattern credits; the liabilities fall to zero.
        await escrow.connect(stakingPool).withdrawClaimable(token);
        await escrow.connect(protocolTreasury).withdrawClaimable(token);
        expect(await escrow.totalClaimable(token)).to.equal(0n);
        expect(await usdc.balanceOf(escrowAddr)).to.equal(USDC(200));
        await assertEscrowSolvent(escrow, usdc);

        // Refund #2: principal returns to the buyer in full (no fee).
        await escrow.connect(seller).refundBuyer(ids[1]);
        expect(await escrow.totalEscrowed(token)).to.equal(USDC(100));
        await assertEscrowSolvent(escrow, usdc);
        expect(await usdc.balanceOf(escrowAddr)).to.equal(USDC(100));

        // Release #3, then claim the last credits: the escrow ends empty, with
        // no unbooked surplus and no unpaid liability.
        await escrow.connect(buyer).releaseFunds(ids[2]);
        await escrow.connect(stakingPool).withdrawClaimable(token);
        await escrow.connect(protocolTreasury).withdrawClaimable(token);

        expect(await escrow.totalEscrowed(token)).to.equal(0n);
        expect(await escrow.totalClaimable(token)).to.equal(0n);
        expect(
            await usdc.balanceOf(escrowAddr),
            'ESCROW-SOLVENCY: a fully settled escrow must hold zero tokens — any ' +
                'residue is either an unbooked surplus or a stolen fee',
        ).to.equal(0n);

        // ODDAO was paid by transfer on each release (founder ruling
        // 2026-11-11), never credited: its claimable balance stays zero.
        expect(await escrow.claimable(token, oddao.address)).to.equal(0n);
        invariant(
            (await usdc.balanceOf(oddao.address)) > 0n,
            'ESCROW-SOLVENCY: ODDAO slices are pushed inline, so ODDAO must hold tokens',
        );
    });

    it('ESCROW-FEE-EXACT: release pays exactly the 1% split; seller + fee = escrowed amount', async function () {
        const f = await deployEscrowFixture();
        const {
            escrow,
            usdc,
            buyer,
            seller,
            oddao,
            stakingPool,
            protocolTreasury,
            referrer,
            referrer2,
            listingNode,
            sellingNode,
        } = f;
        const token = await usdc.getAddress();
        const amount = USDC(100);

        // A signed attribution set exercises all nine fee slices, not just the
        // four fallbacks that collapse to ODDAO.
        const attribution = {
            referrer: referrer.address,
            referrer2: referrer2.address,
            listingNode: listingNode.address,
            sellingNode: sellingNode.address,
        };
        const validUntil = (await nowTs()) + 3600n;
        const sig = await signAttribution(escrow, seller, token, attribution, validUntil);
        await escrow
            .connect(buyer)
            .createEscrowSigned(
                seller.address,
                token,
                amount,
                7 * DAY,
                attribution,
                validUntil,
                sig,
            );
        const escrowId = await escrow.escrowCounter();

        const credited = [
            stakingPool.address,
            protocolTreasury.address,
            referrer.address,
            referrer2.address,
            listingNode.address,
            sellingNode.address,
        ];
        const claimableBefore = await Promise.all(
            credited.map((a) => escrow.claimable(token, a)),
        );
        const oddaoBefore = await usdc.balanceOf(oddao.address);
        const sellerBefore = await usdc.balanceOf(seller.address);

        const receipt = await (
            await escrow.connect(buyer).releaseFunds(escrowId)
        ).wait();
        const split = receipt.logs
            .map((l: any) => {
                try {
                    return escrow.interface.parseLog(l);
                } catch {
                    return null;
                }
            })
            .find((e: any) => e && e.name === 'MarketplaceFeeSplit');

        const fee: bigint = split.args.feeAmount;
        const expectedFee = (amount * ESCROW_FEE_BPS) / 10_000n;

        // 1. The fee is exactly the documented rate on the escrowed amount.
        expect(
            fee,
            'ESCROW-FEE-EXACT: the marketplace fee must be exactly amount * bps / 10000 ' +
                '(100 bps of 100 USDC = 1 USDC)',
        ).to.equal(expectedFee);

        // 2. Seller + fee reconstruct the escrowed amount: no value vanishes
        //    and no value is created.
        const sellerDelta = (await usdc.balanceOf(seller.address)) - sellerBefore;
        expect(
            sellerDelta,
            'ESCROW-FEE-EXACT: the seller must receive exactly amount - fee',
        ).to.equal(amount - fee);
        expect(
            sellerDelta + fee,
            'ESCROW-FEE-EXACT: seller proceeds + fee must equal the escrowed amount ' +
                '(both sides of the split sum to the principal)',
        ).to.equal(amount);

        // 3. Every credited slice sums to the fee, and no single slice exceeds it.
        const claimableAfter = await Promise.all(
            credited.map((a) => escrow.claimable(token, a)),
        );
        let creditedTotal = 0n;
        for (let i = 0; i < credited.length; i++) {
            const delta: bigint = claimableAfter[i] - claimableBefore[i];
            invariant(
                delta <= fee,
                `ESCROW-FEE-EXACT: fee attribution to ${credited[i]} (${delta}) exceeds ` +
                    `the fee itself (${fee}); a slice may never be larger than the whole.`,
            );
            creditedTotal += delta;
        }
        const oddaoDelta = (await usdc.balanceOf(oddao.address)) - oddaoBefore;

        expect(
            creditedTotal + oddaoDelta,
            'ESCROW-FEE-EXACT: the sum of all credited slices plus the ODDAO transfer ' +
                'must equal the fee — fee attribution can neither exceed nor fall short ' +
                'of the fee',
        ).to.equal(fee);

        // 4. Bookkeeping matches the tokens: the escrow retains exactly the
        //    credit it still owes.
        expect(await escrow.totalMarketplaceFees(token)).to.equal(fee);
        expect(await usdc.balanceOf(await escrow.getAddress())).to.equal(creditedTotal);
        expect(await escrow.totalClaimable(token)).to.equal(creditedTotal);
        await assertEscrowSolvent(escrow, usdc);
    });

    it('ESCROW-NO-DOUBLE-RELEASE: a resolved escrow cannot pay out twice', async function () {
        const f = await deployEscrowFixture();
        const { escrow, usdc, buyer, seller } = f;
        const token = await usdc.getAddress();

        await escrow
            .connect(buyer)
            ['createEscrow(address,address,uint256,uint256)'](
                seller.address,
                token,
                USDC(100),
                7 * DAY,
            );
        const escrowId = await escrow.escrowCounter();
        await escrow.connect(buyer).releaseFunds(escrowId);

        const heldAfterRelease = await usdc.balanceOf(await escrow.getAddress());
        const sellerAfterRelease = await usdc.balanceOf(seller.address);

        await expect(escrow.connect(buyer).releaseFunds(escrowId)).to.be.revertedWithCustomError(
            escrow,
            'AlreadyResolved',
        );
        await expect(escrow.connect(seller).refundBuyer(escrowId)).to.be.revertedWithCustomError(
            escrow,
            'AlreadyResolved',
        );

        invariant(
            (await usdc.balanceOf(await escrow.getAddress())) === heldAfterRelease &&
                (await usdc.balanceOf(seller.address)) === sellerAfterRelease,
            'ESCROW-NO-DOUBLE-RELEASE: a second release/refund attempt must not move a ' +
                'single token',
        );
        expect(await escrow.totalEscrowed(token)).to.equal(0n);
        await assertEscrowSolvent(escrow, usdc);
    });
});
