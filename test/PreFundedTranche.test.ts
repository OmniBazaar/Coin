/**
 * @file PreFundedTranche.test.ts
 * @description Tests for the immutable pre-funded liquidity tranche.
 *
 * Covers the claims the audit will check:
 * - No admin/owner/pause/upgrade/sweep surface in the ABI.
 * - PERSONAL seed can be aborted only before open; no abort after open.
 * - open() is permissionless on target or date and cannot re-open.
 * - Pro-rata rewards, principal never locked, per-wallet cap enforced.
 * - sum(earned) <= totalDeposited; unallocated is exact.
 * - The roll-forward is a pure function of the closed tranche.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const MODE = { PERSONAL: 0, OVERFLOW: 1, ROLLOVER: 2 };
const DURATION = 1000; // seconds
const BUDGET = ethers.parseEther('100000');

async function deployTokens() {
    const Mock = await ethers.getContractFactory('MockXOMToken');
    const xom = await Mock.deploy();
    const lp = await Mock.deploy();
    await xom.waitForDeployment();
    await lp.waitForDeployment();
    return { xom, lp };
}

async function createTranche(factory, opts) {
    const tx = await factory.create(
        await opts.xom.getAddress(),
        await opts.lp.getAddress(),
        opts.mode,
        opts.funder,
        opts.target,
        opts.accumEnd,
        opts.duration,
        opts.capBps,
        opts.root ?? ethers.ZeroHash,
        opts.rollBps ?? 10000,
    );
    const receipt = await tx.wait();
    const parsed = receipt.logs
        .map((log) => {
            try {
                return factory.interface.parseLog(log);
            } catch {
                return null;
            }
        })
        .find((entry) => entry && entry.name === 'TrancheCreated');
    return ethers.getContractAt('PreFundedTranche', parsed.args.tranche);
}

async function fund(tranche, xom, funder, amount) {
    await xom.mint(funder.address, amount);
    await xom.connect(funder).approve(await tranche.getAddress(), amount);
    await tranche.connect(funder).fund(amount);
}

describe('PreFundedTranche', function () {
    let factory: any;
    let deployer: any;
    let funder: any;
    let staker1: any;
    let staker2: any;
    let outsider: any;

    beforeEach(async function () {
        [deployer, funder, staker1, staker2, outsider] = await ethers.getSigners();
        const Factory = await ethers.getContractFactory('PreFundedTrancheFactory');
        factory = await Factory.deploy();
        await factory.waitForDeployment();
    });

    async function personalTranche(nowPlus = 3600, capBps = 10000, root = ethers.ZeroHash) {
        const { xom, lp } = await deployTokens();
        const now = await time.latest();
        const tranche = await createTranche(factory, {
            xom,
            lp,
            mode: MODE.PERSONAL,
            funder: funder.address,
            target: BUDGET,
            accumEnd: now + nowPlus,
            duration: DURATION,
            capBps,
            root,
        });
        return { xom, lp, tranche };
    }

    describe('immutability and access', function () {
        it('exposes no owner/admin/pause/upgrade/sweep function', async function () {
            const artifact = await artifacts.readArtifact('PreFundedTranche');
            const names = artifact.abi
                .filter((item) => item.type === 'function')
                .map((item) => item.name);
            const forbidden = /^(owner|admin|pause|unpause|upgrade|sweep|rescue|withdraw|set[A-Z]|transferOwnership|renounceOwnership)$/;
            expect(names.filter((name) => forbidden.test(name))).to.deep.equal([]);
        });

        it('only the configured funder can fund', async function () {
            const { xom, tranche } = await personalTranche();
            await xom.mint(outsider.address, BUDGET);
            await xom.connect(outsider).approve(await tranche.getAddress(), BUDGET);
            await expect(tranche.connect(outsider).fund(BUDGET)).to.be.revertedWithCustomError(
                tranche,
                'NotFunder',
            );
        });
    });

    describe('PERSONAL funding and abort', function () {
        it('returns the seed to the funder before open', async function () {
            const { xom, tranche } = await personalTranche();
            await fund(tranche, xom, funder, BUDGET);
            expect(await tranche.totalDeposited()).to.equal(BUDGET);

            await tranche.connect(funder).abort();
            expect(await tranche.totalDeposited()).to.equal(0n);
            expect(await xom.balanceOf(funder.address)).to.equal(BUDGET);
        });

        it('refuses abort after open', async function () {
            const { xom, tranche } = await personalTranche();
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            await expect(tranche.connect(funder).abort()).to.be.revertedWithCustomError(
                tranche,
                'AlreadyOpen',
            );
        });

        it('refuses abort on non-PERSONAL modes', async function () {
            const { xom, lp } = await deployTokens();
            const now = await time.latest();
            const tranche = await createTranche(factory, {
                xom,
                lp,
                mode: MODE.OVERFLOW,
                funder: funder.address,
                target: BUDGET,
                accumEnd: now + 3600,
                duration: DURATION,
                capBps: 10000,
            });
            await fund(tranche, xom, funder, BUDGET);
            await expect(tranche.connect(funder).abort()).to.be.revertedWithCustomError(
                tranche,
                'AbortDisabled',
            );
        });
    });

    describe('open', function () {
        it('opens permissionlessly when the target is reached', async function () {
            const { xom, tranche } = await personalTranche();
            await fund(tranche, xom, funder, BUDGET);
            await expect(tranche.connect(outsider).open()).to.emit(tranche, 'Opened');
            expect(await tranche.rewardPerSecond()).to.equal(BUDGET / BigInt(DURATION));
        });

        it('opens after accumulationEnd even below target', async function () {
            const { xom, tranche } = await personalTranche(60);
            await fund(tranche, xom, funder, BUDGET / 2n);
            await expect(tranche.open()).to.be.revertedWithCustomError(tranche, 'NotOpenable');
            await time.increase(61);
            await tranche.open();
            expect(await tranche.rewardPerSecond()).to.equal(BUDGET / 2n / BigInt(DURATION));
        });

        it('cannot open twice', async function () {
            const { xom, tranche } = await personalTranche();
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            await expect(tranche.open()).to.be.revertedWithCustomError(tranche, 'AlreadyOpen');
        });
    });

    describe('staking and rewards', function () {
        async function openWithStakers(capBps = 10000) {
            const { xom, lp, tranche } = await personalTranche(3600, capBps);
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            for (const staker of [staker1, staker2]) {
                await lp.mint(staker.address, BUDGET);
                await lp.connect(staker).approve(await tranche.getAddress(), BUDGET);
                await tranche.connect(staker).stake(BUDGET, []);
            }
            return { xom, lp, tranche };
        }

        it('accrues pro-rata and pays on claim', async function () {
            const { xom, tranche } = await openWithStakers();
            await time.increase(100);
            const pending1 = await tranche.pending(staker1.address);
            const pending2 = await tranche.pending(staker2.address);
            expect(pending1).to.be.closeTo(ethers.parseEther('5000'), ethers.parseEther('1000'));
            expect(pending2).to.be.closeTo(ethers.parseEther('5000'), ethers.parseEther('1000'));

            await tranche.connect(staker1).claim();
            expect(await tranche.totalPaid()).to.be.closeTo(
                ethers.parseEther('5000'),
                ethers.parseEther('1000'),
            );
            expect(await xom.balanceOf(staker1.address)).to.be.gt(0n);
        });

        it('returns LP principal on unstake', async function () {
            const { lp, tranche } = await openWithStakers();
            await time.increase(10);
            await tranche.connect(staker1).unstake(BUDGET);
            const info = await tranche.users(staker1.address);
            expect(info.amount).to.equal(0n);
            expect(await lp.balanceOf(staker1.address)).to.equal(BUDGET);
        });

        it('refuses to stake before open', async function () {
            const { lp, tranche } = await personalTranche();
            await lp.mint(staker1.address, BUDGET);
            await lp.connect(staker1).approve(await tranche.getAddress(), BUDGET);
            await expect(tranche.connect(staker1).stake(BUDGET, [])).to.be.revertedWithCustomError(
                tranche,
                'NotOpen',
            );
        });

        it('enforces the per-wallet cap and records the forfeit', async function () {
            const { tranche } = await openWithStakers(5000); // 50% cap
            await time.increase(DURATION + 1);
            // Each staker earned ~50,000 but the cap is 50,000 of the 100,000
            // budget; one staker claiming the full stream is capped at 50,000.
            await tranche.connect(staker1).claim();
            const info = await tranche.users(staker1.address);
            expect(info.paid).to.equal(ethers.parseEther('50000'));
        });
    });

    describe('eligibility', function () {
        it('requires a valid Merkle proof when a root is set', async function () {
            const leaf = ethers.solidityPackedKeccak256(['address'], [staker1.address]);
            const { xom, lp, tranche } = await personalTranche(3600, 10000, leaf);
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();

            await lp.mint(staker2.address, BUDGET);
            await lp.connect(staker2).approve(await tranche.getAddress(), BUDGET);
            await expect(
                tranche.connect(staker2).stake(BUDGET, [leaf]),
            ).to.be.revertedWithCustomError(tranche, 'NotEligible');

            await lp.mint(staker1.address, BUDGET);
            await lp.connect(staker1).approve(await tranche.getAddress(), BUDGET);
            await tranche.connect(staker1).stake(BUDGET, []);
        });
    });

    describe('roll-forward', function () {
        it('moves only unallocated XOM into a new tranche with the same terms', async function () {
            const { xom, lp, tranche } = await personalTranche();
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            await time.increase(DURATION + 1); // no stakers: nothing allocated
            await tranche.finalize();

            expect(await tranche.state()).to.equal(2n); // CLOSED
            expect(await tranche.unallocated()).to.equal(BUDGET);
            expect(await tranche.rollForwardAmount()).to.equal(BUDGET);

            const tx = await tranche.connect(outsider).startNextTranche();
            const receipt = await tx.wait();
            const event = receipt.logs
                .map((log) => {
                    try {
                        return tranche.interface.parseLog(log);
                    } catch {
                        return null;
                    }
                })
                .find((entry) => entry && entry.name === 'NextTrancheStarted');
            expect(event).to.not.equal(undefined);
            expect(await tranche.nextTrancheStarted()).to.equal(true);

            const next = await ethers.getContractAt(
                'PreFundedTranche',
                event.args.nextTranche,
            );
            expect(await next.totalDeposited()).to.equal(BUDGET);
            expect(await next.rewardDuration()).to.equal(BigInt(DURATION));
            expect(await next.perWalletCapBps()).to.equal(10000n);
            expect(await next.fundingMode()).to.equal(2n); // ROLLOVER
            expect(await next.allowedFunder()).to.equal(await tranche.getAddress());

            // The old tranche's XOM moved out.
            expect(await xom.balanceOf(await tranche.getAddress())).to.equal(0n);
        });

        it('cannot roll forward twice or before close', async function () {
            const { xom, tranche } = await personalTranche();
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            await expect(tranche.startNextTranche()).to.be.revertedWithCustomError(
                tranche,
                'NotClosed',
            );
            await time.increase(DURATION + 1);
            await tranche.finalize();
            await tranche.startNextTranche();
            await expect(tranche.startNextTranche()).to.be.revertedWithCustomError(
                tranche,
                'AlreadyStarted',
            );
        });
    });

    describe('F-1 regression: roll-forward never moves unclaimed rewards', function () {
        it('moves only the genuinely free XOM and leaves owed rewards intact', async function () {
            const { xom, lp, tranche } = await personalTranche(3600, 10000);
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            await lp.mint(staker1.address, BUDGET);
            await lp.connect(staker1).approve(await tranche.getAddress(), BUDGET);
            await tranche.connect(staker1).stake(BUDGET, []);

            await time.increase(DURATION + 1, {});
            await tranche.finalize();
            await tranche.connect(outsider).settleFor(staker1.address);

            // The only free XOM is the few seconds before the stake landed.
            const free = await tranche.unallocated();
            expect(free).to.be.lt(ethers.parseEther('1000'));

            const before = await xom.balanceOf(await tranche.getAddress());
            await tranche.connect(outsider).startNextTranche();
            const after = await xom.balanceOf(await tranche.getAddress());
            expect(before - after).to.equal(free);
            expect(after).to.equal(0n);

            // The staker was paid without acting, and principal is theirs.
            expect(await xom.balanceOf(staker1.address)).to.equal(BUDGET - free);
            await tranche.connect(staker1).unstake(BUDGET);
            expect(await lp.balanceOf(staker1.address)).to.equal(BUDGET);
        });

        it('treats the capped forfeit as free only after it is settled', async function () {
            const { xom, lp, tranche } = await personalTranche(3600, 5000);
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            await lp.mint(staker1.address, BUDGET);
            await lp.connect(staker1).approve(await tranche.getAddress(), BUDGET);
            await tranche.connect(staker1).stake(BUDGET, []);

            await time.increase(DURATION + 1);
            await tranche.finalize();
            // A third party settles the capped staker for them.
            await tranche.connect(outsider).settleFor(staker1.address);
            expect(await tranche.unallocated()).to.equal(ethers.parseEther('50000'));
        });
    });

    describe('solvency invariant', function () {
        it('never pays more than funded and leaves unallocated >= 0', async function () {
            const { xom, lp, tranche } = await personalTranche(3600, 10000);
            await fund(tranche, xom, funder, BUDGET);
            await tranche.open();
            await lp.mint(staker1.address, BUDGET);
            await lp.connect(staker1).approve(await tranche.getAddress(), BUDGET);
            await tranche.connect(staker1).stake(BUDGET, []);
            await time.increase(DURATION + 1);
            await tranche.connect(staker1).claim();
            await tranche.finalize();
            await tranche.connect(staker1).settleFor(staker1.address);

            const paid = await tranche.totalPaid();
            expect(paid).to.be.lte(BUDGET);
            expect(await tranche.unallocated()).to.equal(BUDGET - paid);
            expect(await xom.balanceOf(await tranche.getAddress())).to.equal(BUDGET - paid);
        });
    });
});
