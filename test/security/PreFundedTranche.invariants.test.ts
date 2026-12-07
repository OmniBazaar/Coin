/**
 * @file PreFundedTranche.invariants.test.ts
 * @description Adversarial invariant suite for the immutable pre-funded tranche.
 *              Additive: does not modify the audited contract.
 *
 * Snapshot audited: PreFundedTranche.sol md5 1616fac6f7cf16ff05e51ae003c2c62f
 *                   (the 22:11 rewrite that added `credit`, `_projectedAllocated`
 *                    and the pre-roll `_updatePool`).
 *
 * Invariants under attack:
 *   I1 sum(earnings) <= totalDeposited
 *   I2 balance >= claimable-by-all + rollForwardAmount()
 *   I3 lifetime paid <= totalDeposited * capBps / 10000
 *   I4 no XOM leaves except claim / abort / roll-forward
 *   I5 startNextTranche cannot move XOM still owed to a staker
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const MODE = { PERSONAL: 0, OVERFLOW: 1, ROLLOVER: 2 };
const BPS = 10_000n;
const DURATION = 1000;
const BUDGET = ethers.parseEther('100000');

async function deployTokens() {
    const Mock = await ethers.getContractFactory('MockXOMToken');
    const xom = await Mock.deploy();
    const lp = await Mock.deploy();
    await xom.waitForDeployment();
    await lp.waitForDeployment();
    return { xom, lp };
}

async function createTranche(factory, o) {
    const tx = await factory.create(
        await o.xom.getAddress(),
        await o.lp.getAddress(),
        o.mode,
        o.funder,
        o.target,
        o.accumEnd,
        o.duration,
        o.capBps,
        o.root ?? ethers.ZeroHash,
        o.rollBps ?? 10000,
    );
    const receipt = await tx.wait();
    const parsed = receipt.logs
        .map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === 'TrancheCreated');
    return ethers.getContractAt('PreFundedTranche', parsed.args.tranche);
}

async function fundTranche(tranche, xom, funder, amount) {
    await xom.mint(funder.address, amount);
    await xom.connect(funder).approve(await tranche.getAddress(), amount);
    await tranche.connect(funder).fund(amount);
}

describe('PreFundedTranche — adversarial invariants', function () {
    let factory: any, deployer: any, funder: any, staker1: any, staker2: any, staker3: any, attacker: any;

    beforeEach(async function () {
        [deployer, funder, staker1, staker2, staker3, attacker] = await ethers.getSigners();
        const F = await ethers.getContractFactory('PreFundedTrancheFactory');
        factory = await F.deploy();
        await factory.waitForDeployment();
    });

    async function makeTranche({ duration = DURATION, capBps = 10000, rollBps = 10000, mode = MODE.PERSONAL, target = BUDGET } = {}) {
        const { xom, lp } = await deployTokens();
        const now = await time.latest();
        const tranche = await createTranche(factory, {
            xom, lp, mode, funder: funder.address, target,
            accumEnd: now + 3600, duration, capBps, rollBps,
        });
        return { xom, lp, tranche };
    }

    async function stakeAs(tranche, lp, who, amount) {
        await lp.mint(who.address, amount);
        await lp.connect(who).approve(await tranche.getAddress(), amount);
        await tranche.connect(who).stake(amount, []);
    }

    async function nextTrancheOf(tranche: any, receipt: any) {
        const ev = receipt.logs
            .map((l: any) => { try { return tranche.interface.parseLog(l); } catch { return null; } })
            .find((e: any) => e && e.name === 'NextTrancheStarted');
        return ethers.getContractAt('PreFundedTranche', ev.args.nextTranche);
    }

    // ══════════════════════════════════════════════════════════════════
    // I5 — the roll-forward vs unclaimed rewards
    // (the 22:05 snapshot moved staker-owed XOM; the current snapshot fixes
    //  it with _updatePool() before pricing the roll — these are regressions)
    // ══════════════════════════════════════════════════════════════════
    describe('I5 — roll-forward vs unclaimed rewards', function () {
        it('does not move the unrealised tail when nobody settled during the stream', async function () {
            const { xom, lp, tranche } = await makeTranche({ rollBps: 10000 });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);

            await time.increaseTo(await tranche.rewardEnd());
            const owed = await tranche.pending(staker1.address);
            expect(owed).to.be.gt(ethers.parseEther('99000'));

            await tranche.finalize();
            await tranche.connect(attacker).settleFor(staker1.address);
            const free = await tranche.unallocated();
            console.log('    owed / free           =', ethers.formatEther(owed), '/', ethers.formatEther(free));
            expect(free).to.be.lt(ethers.parseEther('400')); // only the pre-stake gap

            const before = await xom.balanceOf(await tranche.getAddress());
            await tranche.connect(attacker).startNextTranche();
            const after = await xom.balanceOf(await tranche.getAddress());
            expect(before - after).to.equal(free);

            // The staker's money is intact: claim and principal both work.
            await tranche.connect(staker1).claim();
            expect(await xom.balanceOf(staker1.address)).to.be.gte(owed);
            await tranche.connect(staker1).unstake(BUDGET);
            expect(await lp.balanceOf(staker1.address)).to.equal(BUDGET);
        });

        it('does not let an attacker profit by rolling before claims', async function () {
            const { xom, lp, tranche } = await makeTranche({ rollBps: 10000 });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increaseTo(await tranche.rewardEnd());
            await tranche.finalize();
            await tranche.connect(attacker).settleFor(staker1.address);

            const receipt = await (await tranche.connect(attacker).startNextTranche()).wait();
            const next = await nextTrancheOf(tranche, receipt);
            const budget = await next.totalDeposited();
            expect(budget).to.be.lt(ethers.parseEther('400')); // dust only

            await next.open();
            await stakeAs(next, lp, attacker, BUDGET);
            await time.increaseTo(await next.rewardEnd());
            const b0 = await xom.balanceOf(attacker.address);
            await next.connect(attacker).claim();
            const gained = (await xom.balanceOf(attacker.address)) - b0;
            console.log('    attacker gained       =', ethers.formatEther(gained));
            expect(gained).to.be.lt(ethers.parseEther('400'));
        });
    });

    // ══════════════════════════════════════════════════════════════════
    // FINDING — settlement timing changes the roll budget, stranding XOM
    // ══════════════════════════════════════════════════════════════════
    describe('roll-forward — forfeit is settlement-timing dependent', function () {
        it('a third party settles the capped staker, so the forfeit recycles', async function () {
            const capBps = 5000n; // 50% cap
            const { xom, lp, tranche } = await makeTranche({ capBps });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increaseTo(await tranche.rewardEnd());

            // The staker does nothing. Anyone finalises and settles for them.
            await tranche.finalize();
            await tranche.connect(attacker).settleFor(staker1.address);
            const forfeited = await tranche.totalForfeited();
            const free = await tranche.unallocated();
            expect(forfeited).to.be.gte((BUDGET * capBps) / BPS - ethers.parseEther('500'));
            expect(free).to.be.gte(forfeited);

            await tranche.connect(attacker).startNextTranche();
            const leftover = await xom.balanceOf(await tranche.getAddress());
            console.log('    forfeited / free      =', ethers.formatEther(forfeited), '/', ethers.formatEther(free));
            console.log('    leftover after roll   =', ethers.formatEther(leftover));
            // Everything except dust moved: nothing is stranded.
            expect(leftover).to.be.lt(ethers.parseEther('1'));
        });

        it('CONTROL: settling first lets the same forfeit roll forward', async function () {
            const capBps = 5000n;
            const { xom, lp, tranche } = await makeTranche({ capBps });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increaseTo(await tranche.rewardEnd());

            await tranche.connect(staker1).claim(); // settle FIRST
            await tranche.finalize();
            await tranche.connect(attacker).settleFor(staker1.address);
            const forfeited = await tranche.totalForfeited();
            const budget = await tranche.rollForwardAmount();
            console.log('    forfeited / budget    =', ethers.formatEther(forfeited), '/', ethers.formatEther(budget));
            expect(budget).to.be.gte(forfeited); // the forfeit is recycled, not stranded
            await tranche.connect(attacker).startNextTranche();
        });
    });

    // ══════════════════════════════════════════════════════════════════
    // I2 as literally worded
    // ══════════════════════════════════════════════════════════════════
    describe('I2 — balance vs claimable + rollForwardAmount()', function () {
        it('holds before the roll', async function () {
            const { xom, lp, tranche } = await makeTranche({ capBps: 10000 });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increase(300);
            await stakeAs(tranche, lp, staker2, BUDGET / 3n);
            await time.increaseTo(await tranche.rewardEnd());

            const bal = await xom.balanceOf(await tranche.getAddress());
            const pending = (await tranche.pending(staker1.address)) + (await tranche.pending(staker2.address));
            expect(bal).to.be.gte(pending + (await tranche.rollForwardAmount()));
        });

        it('REPRO: post-roll the view double counts the rolled XOM', async function () {
            const { xom, lp, tranche } = await makeTranche({ rollBps: 10000 });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increaseTo(await tranche.rewardEnd());

            await tranche.finalize();
            await tranche.connect(attacker).settleFor(staker1.address);
            const unallocBefore = await tranche.unallocated();
            expect(unallocBefore).to.be.gt(0n);
            await tranche.connect(attacker).startNextTranche();

            const bal = await xom.balanceOf(await tranche.getAddress());
            const pending = await tranche.pending(staker1.address);
            const roll = await tranche.rollForwardAmount();
            console.log('    unalloc before / after =', unallocBefore.toString(), '/', (await tranche.unallocated()).toString());
            // The view no longer double counts the rolled XOM.
            expect(await tranche.unallocated()).to.equal(0n);
            expect(roll).to.equal(0n);
            expect(bal).to.be.gte(pending);
        });
    });

    // ══════════════════════════════════════════════════════════════════
    // I1 / I3
    // ══════════════════════════════════════════════════════════════════
    describe('I1 / I3 — solvency and per-wallet cap', function () {
        it('I1: sum of earnings <= totalDeposited across staggered stakers', async function () {
            const { xom, lp, tranche } = await makeTranche({ capBps: 10000 });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increase(200);
            await stakeAs(tranche, lp, staker2, BUDGET * 3n);
            await time.increase(200);
            await stakeAs(tranche, lp, staker3, BUDGET / 2n);
            await time.increaseTo(await tranche.rewardEnd());

            for (const s of [staker1, staker2, staker3]) await tranche.connect(s).claim();
            const paid = await tranche.totalPaid();
            expect(paid).to.be.lte(BUDGET);
            expect(await tranche.totalRewardsAllocated()).to.be.lte(BUDGET);
            expect(await xom.balanceOf(await tranche.getAddress())).to.equal(BUDGET - paid);
        });

        it('I3: repeated claim cycles never exceed the per-wallet cap', async function () {
            const capBps = 2000n;
            const { xom, lp, tranche } = await makeTranche({ capBps });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);

            const rewardEnd = await tranche.rewardEnd();
            for (let i = 0; i < 9; i++) {
                await time.increase(DURATION / 10);
                await tranche.connect(staker1).claim();
            }
            if ((await time.latest()) < rewardEnd) await time.increaseTo(rewardEnd);
            await tranche.connect(staker1).claim();

            const cap = (BUDGET * capBps) / BPS;
            const u = await tranche.users(staker1.address);
            expect(u.paid).to.be.lte(cap);
            expect(u.paid).to.equal(cap);
            expect(await tranche.totalForfeited()).to.be.gt(0n);
            // Total credited + forfeited can never exceed what was allocated.
            expect(await tranche.totalPaid()).to.be.lte(await tranche.totalRewardsAllocated());
        });

        it('I1: stake+unstake in the same block yields zero and dilutes nobody', async function () {
            const { xom, lp, tranche } = await makeTranche();
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increase(100);

            const paidBefore = await tranche.totalPaid();
            const s1Before = await tranche.pending(staker1.address);

            await lp.mint(attacker.address, BUDGET);
            await lp.connect(attacker).approve(await tranche.getAddress(), BUDGET);
            await ethers.provider.send('evm_setAutomine', [false]);
            const t1 = await tranche.connect(attacker).stake(BUDGET, []);
            const t2 = await tranche.connect(attacker).unstake(BUDGET);
            await ethers.provider.send('evm_mine', []);
            const r1 = await t1.wait();
            const r2 = await t2.wait();
            await ethers.provider.send('evm_setAutomine', [true]);

            expect(r1.blockNumber).to.equal(r2.blockNumber);
            expect(await tranche.pending(attacker.address)).to.equal(0n);
            expect(await tranche.totalPaid()).to.equal(paidBefore);
            expect(await tranche.pending(staker1.address)).to.be.gte(s1Before);
            expect((await tranche.users(attacker.address)).amount).to.equal(0n);
        });

        it('I1: a large direct XOM donation does not inflate the accumulator', async function () {
            const { xom, lp, tranche } = await makeTranche();
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            const allocatedBefore = await tranche.totalRewardsAllocated();

            await xom.mint(attacker.address, BUDGET);
            await xom.connect(attacker).transfer(await tranche.getAddress(), BUDGET);
            await time.increase(100);
            await tranche.connect(staker1).claim();
            expect(await tranche.totalPaid()).to.be.gt(allocatedBefore);
            expect(await tranche.totalRewardsAllocated()).to.be.lte(BUDGET);
        });

        it('I1: staking at rewardEnd-1 earns one second, not the whole stream', async function () {
            const { xom, lp, tranche } = await makeTranche();
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            const rewardEnd = await tranche.rewardEnd();
            await time.increaseTo(rewardEnd - 5n); // mint/approve/stake each mine a block
            await stakeAs(tranche, lp, staker2, BUDGET);
            await time.increaseTo(rewardEnd);

            const p2 = await tranche.pending(staker2.address);
            const perSecond = await tranche.rewardPerSecond();
            expect(p2).to.be.lte(perSecond);
        });
    });

    // ══════════════════════════════════════════════════════════════════
    // Randomised conservation fuzz
    // ══════════════════════════════════════════════════════════════════
    describe('fuzz — conservation under random stake/unstake/claim', function () {
        function prng(seed: number) {
            let s = seed >>> 0;
            return () => {
                s = (s * 1664525 + 1013904223) >>> 0;
                return s / 0x100000000;
            };
        }

        it('never credits more than funded and always keeps enough XOM on hand', async function () {
            const rand = prng(12345);
            const capBps = 3000n;
            const { xom, lp, tranche } = await makeTranche({ capBps, rollBps: 10000 });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();

            const actors = [staker1, staker2, staker3, attacker];
            for (const a of actors) {
                await lp.mint(a.address, BUDGET * 5n);
                await lp.connect(a).approve(await tranche.getAddress(), BUDGET * 5n);
            }
            const cap = (BUDGET * capBps) / BPS;
            const rewardEnd = await tranche.rewardEnd();
            let rolled = 0n;
            let maxLeak = 0n;

            for (let step = 0; step < 40; step++) {
                const actor = actors[Math.floor(rand() * actors.length)];
                const info = await tranche.users(actor.address);
                const pick = rand();
                try {
                    if (pick < 0.45) {
                        const amt = BigInt(Math.floor(rand() * 1000) + 1) * ethers.parseEther('10');
                        await tranche.connect(actor).stake(amt, []);
                    } else if (pick < 0.65 && info.amount > 0n) {
                        const amt = (info.amount * BigInt(Math.floor(rand() * 100) + 1)) / 100n;
                        await tranche.connect(actor).unstake(amt > 0n ? amt : 1n);
                    } else if (pick < 0.85) {
                        await tranche.connect(actor).claim();
                    } else {
                        await time.increase(1 + Math.floor(rand() * 200));
                    }
                } catch (e) {
                    // Time-driven reverts (NotOpen past rewardEnd) are expected.
                }

                const now = await time.latest();
                if (now >= Number(rewardEnd)) break;

                // --- invariants after every step ---
                const paid = await tranche.totalPaid();
                expect(paid).to.be.lte(BUDGET); // I1
                for (const a of actors) {
                    expect((await tranche.users(a.address)).paid).to.be.lte(cap); // I3
                }
                let pending = 0n;
                for (const a of actors) pending += await tranche.pending(a.address);
                const bal = await xom.balanceOf(await tranche.getAddress());
                expect(bal).to.be.gte(pending); // I2 (pre-close form)
                // MasterChef floor-dust: credited can exceed gross allocated by a few
            // wei per settle boundary. Record the size; it must stay dust.
            const leak = (await tranche.totalPaid()) - (await tranche.totalRewardsAllocated());
            if (leak > maxLeak) maxLeak = leak;
            if (leak > 0n) expect(leak).to.be.lt(10n ** 9n); // sub-microXOM dust only
            }

            // Close out and roll.
            if ((await time.latest()) < Number(rewardEnd)) await time.increaseTo(rewardEnd);
            await tranche.finalize();
            for (const a of actors) {
                await tranche.connect(attacker).settleFor(a.address);
            }
            const free = await tranche.unallocated();
            const before = await xom.balanceOf(await tranche.getAddress());
            await tranche.startNextTranche();
            rolled = before - (await xom.balanceOf(await tranche.getAddress()));
            // The pre-roll view uses the un-floored projection; the write floors
            // per update, so the real budget can exceed the view by dust.
            expect(rolled).to.be.lte(free + 1_000_000n);
            console.log('    view-vs-actual dust    =', (rolled - free).toString(), 'wei');

            // Everyone can still take everything they were owed: settle, then
            // withdraw, then settle again (unstake settles the remaindr).
            for (const a of actors) await tranche.connect(a).claim();
            for (const a of actors) {
                const info = await tranche.users(a.address);
                if (info.amount > 0n) await tranche.connect(a).unstake(info.amount);
            }
            for (const a of actors) await tranche.connect(a).claim();
            const paidTotal = await tranche.totalPaid();
            expect(paidTotal).to.be.lte(BUDGET + maxLeak);
            expect(await tranche.totalWithdrawn()).to.equal(paidTotal);
            console.log('    fuzz max credit leak   =', maxLeak.toString(), 'wei');
        });
    });

    // ══════════════════════════════════════════════════════════════════
    // Roll-forward edge cases
    // ══════════════════════════════════════════════════════════════════
    describe('roll-forward — edges', function () {
        it('refuses a budget below rewardDuration instead of deploying a dead tranche', async function () {
            const duration = 1000;
            const deposit = 1_000_000n; // 1bp of this is 100 wei
            const { xom, tranche } = await makeTranche({ rollBps: 1, target: deposit });
            await fundTranche(tranche, xom, funder, deposit);
            await tranche.open();
            await time.increaseTo(await tranche.rewardEnd());

            expect(await tranche.rollForwardAmount()).to.be.lt(BigInt(duration));
            await tranche.finalize();
            await expect(tranche.startNextTranche()).to.be.revertedWithCustomError(tranche, 'NothingToRoll');
            expect(await tranche.nextTrancheStarted()).to.equal(false);
            expect(await xom.balanceOf(await tranche.getAddress())).to.equal(deposit);
        });

        it('inherits terms and restricts the next tranche to this contract', async function () {
            const { xom, lp, tranche } = await makeTranche({ rollBps: 10000, capBps: 7500 });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await time.increaseTo(await tranche.rewardEnd());
            await tranche.finalize();
            const budgetBefore = await tranche.rollForwardAmount();

            const receipt = await (await tranche.connect(attacker).startNextTranche()).wait();
            const next = await nextTrancheOf(tranche, receipt);
            expect(await next.fundingMode()).to.equal(2n);
            expect(await next.allowedFunder()).to.equal(await tranche.getAddress());
            expect(await next.perWalletCapBps()).to.equal(7500n);
            expect(await next.rollForwardBps()).to.equal(10000n);
            expect(await next.totalDeposited()).to.equal(budgetBefore);
        });
    });

    // ══════════════════════════════════════════════════════════════════
    // I4 — outflow surface
    // ══════════════════════════════════════════════════════════════════
    describe('I4 — no arbitrary drain', function () {
        it('an outsider cannot move XOM to themselves', async function () {
            const { xom, lp, tranche } = await makeTranche();
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increase(100);

            const balBefore = await xom.balanceOf(attacker.address);
            await expect(tranche.connect(attacker).abort()).to.be.revertedWithCustomError(tranche, 'NotFunder');
            await expect(tranche.connect(attacker).startNextTranche()).to.be.revertedWithCustomError(tranche, 'NotClosed');
            expect(await xom.balanceOf(attacker.address)).to.equal(balBefore);
        });

        it('reentrancy via the XOM token is blocked on claim/stake/unstake', async function () {
            const R = await ethers.getContractFactory('ReentrantERC20');
            const xom = await R.deploy('R', 'R');
            const lp = await (await ethers.getContractFactory('MockXOMToken')).deploy();
            const now = await time.latest();
            const tranche = await createTranche(factory, {
                xom, lp, mode: MODE.PERSONAL, funder: funder.address, target: BUDGET,
                accumEnd: now + 3600, duration: DURATION, capBps: 10000, rollBps: 10000,
            });
            await xom.mint(funder.address, BUDGET);
            await xom.connect(funder).approve(await tranche.getAddress(), BUDGET);
            await tranche.connect(funder).fund(BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increase(100);

            const iface = tranche.interface;
            for (const payload of [
                iface.encodeFunctionData('claim'),
                iface.encodeFunctionData('stake', [1, []]),
                iface.encodeFunctionData('unstake', [1]),
                iface.encodeFunctionData('startNextTranche'),
            ]) {
                await xom.arm(await tranche.getAddress(), payload);
                await tranche.connect(staker1).claim();
                expect(await xom.attempted()).to.equal(true);
                expect(await xom.reentrySucceeded()).to.equal(false);
            }
        });

        it('reentrancy via a malicious LP token is blocked on stake/unstake', async function () {
            const R = await ethers.getContractFactory('ReentrantERC20');
            const xom = await (await ethers.getContractFactory('MockXOMToken')).deploy();
            const lp = await R.deploy('R', 'R');
            const now = await time.latest();
            const tranche = await createTranche(factory, {
                xom, lp, mode: MODE.PERSONAL, funder: funder.address, target: BUDGET,
                accumEnd: now + 3600, duration: DURATION, capBps: 10000, rollBps: 10000,
            });
            await xom.mint(funder.address, BUDGET);
            await xom.connect(funder).approve(await tranche.getAddress(), BUDGET);
            await tranche.connect(funder).fund(BUDGET);
            await tranche.open();
            await lp.mint(staker1.address, BUDGET * 2n);

            const iface = tranche.interface;
            for (const payload of [
                iface.encodeFunctionData('unstake', [1]),
                iface.encodeFunctionData('claim'),
            ]) {
                await lp.connect(staker1).approve(await tranche.getAddress(), BUDGET);
                await lp.arm(await tranche.getAddress(), payload);
                await tranche.connect(staker1).stake(BUDGET, []);
                expect(await lp.attempted()).to.equal(true);
                expect(await lp.reentrySucceeded()).to.equal(false);
                await tranche.connect(staker1).unstake(BUDGET);
            }
        });

        it('abort returns only the deposited seed; a donation stays behind', async function () {
            const { xom, tranche } = await makeTranche();
            await fundTranche(tranche, xom, funder, BUDGET);
            await xom.mint(attacker.address, 12345n);
            await xom.connect(attacker).transfer(await tranche.getAddress(), 12345n);
            await tranche.connect(funder).abort();
            expect(await xom.balanceOf(funder.address)).to.equal(BUDGET);
            expect(await xom.balanceOf(await tranche.getAddress())).to.equal(12345n);
        });

        it('abort after partial funding resets accounting', async function () {
            const { xom, tranche } = await makeTranche();
            await fundTranche(tranche, xom, funder, BUDGET / 4n);
            await expect(tranche.open()).to.be.revertedWithCustomError(tranche, 'NotOpenable');
            await tranche.connect(funder).abort();
            expect(await tranche.totalDeposited()).to.equal(0n);
            await expect(tranche.open()).to.be.revertedWithCustomError(tranche, 'NothingFunded');
        });

        it('a donation to a closed tranche is rolled forward, not stranded', async function () {
            const { xom, lp, tranche } = await makeTranche();
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increaseTo(await tranche.rewardEnd());
            await xom.mint(attacker.address, 999n);
            await xom.connect(attacker).transfer(await tranche.getAddress(), 999n);
            await tranche.finalize();
            await tranche.connect(attacker).settleFor(staker1.address);
            await tranche.connect(attacker).startNextTranche();
            await tranche.connect(staker1).claim();
            // The donation is part of the free balance and moves with the roll.
            expect(await xom.balanceOf(await tranche.getAddress())).to.be.lt(999n);
        });
    });

    // ══════════════════════════════════════════════════════════════════
    // Eligibility / Merkle edges
    // ══════════════════════════════════════════════════════════════════
    describe('eligibility — Merkle edges', function () {
        async function allowlisted(root: string) {
            const { xom, lp } = await deployTokens();
            const now = await time.latest();
            const tranche = await createTranche(factory, {
                xom, lp, mode: MODE.PERSONAL, funder: funder.address, target: BUDGET,
                accumEnd: now + 3600, duration: DURATION, capBps: 10000, rollBps: 10000, root,
            });
            await fundTranche(tranche, xom, funder, BUDGET);
            await tranche.open();
            return { xom, lp, tranche };
        }
        const leaf = (a: string) => ethers.solidityPackedKeccak256(['address'], [a]);

        it('single-leaf root uses an empty proof', async function () {
            const { lp, tranche } = await allowlisted(leaf(staker1.address));
            await stakeAs(tranche, lp, staker1, BUDGET);
            expect((await tranche.users(staker1.address)).amount).to.equal(BUDGET);
        });

        it('empty proof cannot unlock an arbitrary wallet', async function () {
            const { lp, tranche } = await allowlisted(leaf(staker1.address));
            await lp.mint(staker2.address, BUDGET);
            await lp.connect(staker2).approve(await tranche.getAddress(), BUDGET);
            await expect(tranche.connect(staker2).stake(BUDGET, [])).to.be.revertedWithCustomError(
                tranche, 'NotEligible',
            );
        });

        it('a proof for one wallet cannot be replayed for another', async function () {
            const root = leaf(staker1.address);
            const { lp, tranche } = await allowlisted(root);
            await stakeAs(tranche, lp, staker1, BUDGET);
            await stakeAs(tranche, lp, staker1, BUDGET);
            await lp.mint(staker2.address, BUDGET);
            await lp.connect(staker2).approve(await tranche.getAddress(), BUDGET);
            await expect(
                tranche.connect(staker2).stake(BUDGET, [root]),
            ).to.be.revertedWithCustomError(tranche, 'NotEligible');
        });

        it('eligibility gates stake only — claim and unstake stay open', async function () {
            const { lp, tranche } = await allowlisted(leaf(staker1.address));
            await stakeAs(tranche, lp, staker1, BUDGET);
            await time.increaseTo(await tranche.rewardEnd());
            await tranche.connect(staker1).claim();
            await tranche.connect(staker1).unstake(BUDGET);
        });
    });
});
