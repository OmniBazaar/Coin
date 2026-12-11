/**
 * @file PerpetualSettlement.unpauser.test.ts
 * @description Delayed-unpause role (UNPAUSER_ROLE) for `PerpetualSettlement`.
 *
 * Contract shape under test:
 *   - `initialize(..., pauser_)` grants PAUSER_ROLE to `pauser_` and sets
 *     `unpauseDelay` to 1 hour. UNPAUSER_ROLE is granted afterwards by an
 *     admin `grantRole` (it is a Safe that is provisioned after deployment).
 *   - `pause()` accepts PAUSER_ROLE or ADMIN_ROLE and always clears a pending
 *     unpause request.
 *   - `requestUnpause()` (UNPAUSER_ROLE) records
 *     `unpauseEligibleAt = now + unpauseDelay`.
 *   - `unpause()`: ADMIN_ROLE resumes immediately; UNPAUSER_ROLE resumes only
 *     once `unpauseEligibleAt` has been reached; PAUSER_ROLE never resumes.
 *   - `cancelUnpause()` / `setUnpauseDelay()` are ADMIN_ROLE only, the delay
 *     bounded to [5 minutes, 7 days].
 *
 * `openPosition` is exercised as the representative `whenNotPaused` money path.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers, upgrades } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const FORWARDER = ethers.ZeroAddress; // ERC-2771 meta-tx disabled
const MARKET = ethers.id('XOM-USD');

const MAINT_BPS = 50n;
const INIT_BPS = 100n;
const MAX_LEVERAGE = 100n;

const MINUTE = 60n;
const HOUR = 3600n;
const DAY = 86400n;

async function deployFixture() {
    const [admin, pauser, unpauser, stranger, treasury] = await ethers.getSigners();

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
            3600n,
            1000n,
            admin.address,
        ],
        { kind: 'uups', unsafeAllowLinkedLibraries: true, constructorArgs: [FORWARDER], initializer: 'initialize' },
    )) as any;
    await ps.waitForDeployment();

    // The real deployment grants this from the admin key right after the proxy
    // is created (the Safe does not exist when the implementation is deployed).
    await ps.connect(admin).grantRole(await ps.UNPAUSER_ROLE(), unpauser.address);

    await ps.connect(admin).configureMarket(
        MARKET,
        MAINT_BPS,
        INIT_BPS,
        10n,
        MAX_LEVERAGE,
        ethers.parseEther('1000000'),
        ethers.parseEther('10000000'),
        ethers.parseEther('1000000'),
    );

    await ps.connect(admin).setInitialMarkPrice(MARKET, ethers.parseEther('1'));

    const seed = ethers.parseEther('1000');
    await collateral.mint(admin.address, seed);
    await collateral.connect(admin).approve(await ps.getAddress(), seed);
    await ps.connect(admin).depositInsurance(seed);

    return { ps, collateral, verifier, admin, pauser, unpauser, stranger, treasury };
}

/** Identical `openPosition` payload before and after the pause, so the only
 *  difference in outcome is the pause itself. */
async function callOpenPosition(ps: any, from: any) {
    return ps.connect(from).openPosition(
        MARKET,
        0,
        ethers.parseEther('1'),
        ethers.parseEther('1'),
        10n,
        BigInt(Math.floor(Date.now() / 1000)) + 3600n,
        1n,
        '0x',
    );
}

describe('PerpetualSettlement — delayed unpause role', function () {
    it('defaults unpauseDelay to 1 hour and starts with no pending request', async function () {
        const { ps } = await deployFixture();

        expect(await ps.UNPAUSER_ROLE()).to.equal(ethers.id('UNPAUSER_ROLE'));
        expect(await ps.unpauseDelay()).to.equal(HOUR);
        expect(await ps.unpauseEligibleAt()).to.equal(0n);
    });

    it('an unpauser cannot unpause without requesting first', async function () {
        const { ps, pauser, unpauser } = await deployFixture();
        await ps.connect(pauser).pause();

        await expect(ps.connect(unpauser).unpause())
            .to.be.revertedWithCustomError(ps, 'UnpauseNotRequested');
        expect(
            await ps.paused(),
            'a failed unpause must leave the contract paused',
        ).to.equal(true);
    });

    it('requestUnpause records now + delay and emits the eligibility time', async function () {
        const { ps, pauser, unpauser } = await deployFixture();
        await ps.connect(pauser).pause();

        const tx = await ps.connect(unpauser).requestUnpause();
        const receipt = await tx.wait();
        const block = await ethers.provider.getBlock(receipt.blockNumber);
        const expected = BigInt(block.timestamp) + HOUR;

        expect(await ps.unpauseEligibleAt()).to.equal(expected);
        await expect(tx)
            .to.emit(ps, 'UnpauseRequested')
            .withArgs(unpauser.address, expected);
        expect(await ps.paused(), 'requesting must not unpause').to.equal(true);
    });

    it('unpause still reverts before the delay elapses, then succeeds', async function () {
        const { ps, pauser, unpauser } = await deployFixture();
        await ps.connect(pauser).pause();

        await ps.connect(unpauser).requestUnpause();
        const eligibleAt = await ps.unpauseEligibleAt();

        // One second short of the window. (`setNextBlockTimestamp` targets the
        // block the next transaction lands in, without mining one.)
        await time.setNextBlockTimestamp(eligibleAt - 1n);
        await expect(ps.connect(unpauser).unpause())
            .to.be.revertedWithCustomError(ps, 'UnpauseNotEligible')
            .withArgs(eligibleAt);
        expect(await ps.paused()).to.equal(true);

        await time.setNextBlockTimestamp(eligibleAt);
        await expect(ps.connect(unpauser).unpause())
            .to.emit(ps, 'Unpaused')
            .withArgs(unpauser.address);
        expect(await ps.paused()).to.equal(false);
        expect(await ps.unpauseEligibleAt(), 'the request is consumed').to.equal(0n);

        // The pause gate is gone: the money path is evaluated again (the dummy
        // `0x` signature is what rejects it now, not EnforcedPause).
        await expect(callOpenPosition(ps, unpauser)).to.be.reverted;
        await expect(callOpenPosition(ps, unpauser))
            .to.not.be.revertedWithCustomError(ps, 'EnforcedPause');
    });

    it('admin can cancel a pending request, which re-arms the delay requirement', async function () {
        const { ps, admin, pauser, unpauser } = await deployFixture();
        await ps.connect(pauser).pause();
        await ps.connect(unpauser).requestUnpause();

        await expect(ps.connect(admin).cancelUnpause())
            .to.emit(ps, 'UnpauseCancelled')
            .withArgs(admin.address);
        expect(await ps.unpauseEligibleAt()).to.equal(0n);

        // Even past the original eligibility time, the request is gone.
        await time.increase(HOUR + 1n);
        await expect(ps.connect(unpauser).unpause())
            .to.be.revertedWithCustomError(ps, 'UnpauseNotRequested');
        expect(await ps.paused()).to.equal(true);
    });

    it('admin can unpause immediately without a request (governance escape hatch)', async function () {
        const { ps, admin, pauser } = await deployFixture();
        await ps.connect(pauser).pause();

        await expect(ps.connect(admin).unpause())
            .to.emit(ps, 'Unpaused')
            .withArgs(admin.address);
        expect(await ps.paused()).to.equal(false);
    });

    it('admin unpause also clears a pending request', async function () {
        const { ps, admin, pauser, unpauser } = await deployFixture();
        await ps.connect(pauser).pause();
        await ps.connect(unpauser).requestUnpause();

        await ps.connect(admin).unpause();
        expect(await ps.unpauseEligibleAt()).to.equal(0n);
    });

    it('a pauser still cannot unpause, requested or not', async function () {
        const { ps, pauser, unpauser } = await deployFixture();
        await ps.connect(pauser).pause();
        const unpauserRole = await ps.UNPAUSER_ROLE();

        await expect(ps.connect(pauser).unpause())
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(pauser.address, unpauserRole);

        // ... and not even after a legitimate request has aged past the delay.
        await ps.connect(unpauser).requestUnpause();
        await time.increase(HOUR + 1n);

        await expect(ps.connect(pauser).unpause())
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(pauser.address, unpauserRole);
        expect(await ps.paused()).to.equal(true);
    });

    it('a pause always restarts the unpause window', async function () {
        const { ps, pauser, unpauser } = await deployFixture();

        // Request while the book is open, then let the clock pass.
        await ps.connect(unpauser).requestUnpause();
        await time.increase(HOUR + 1n);

        // A fresh pause must invalidate that stale request, otherwise the
        // unpauser could re-open the book instantly.
        await ps.connect(pauser).pause();
        expect(await ps.unpauseEligibleAt()).to.equal(0n);

        await expect(ps.connect(unpauser).unpause())
            .to.be.revertedWithCustomError(ps, 'UnpauseNotRequested');
        expect(await ps.paused()).to.equal(true);
    });

    it('only an unpauser may request', async function () {
        const { ps, pauser, stranger } = await deployFixture();
        await ps.connect(pauser).pause();

        await expect(ps.connect(stranger).requestUnpause())
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(stranger.address, await ps.UNPAUSER_ROLE());
    });

    it('admin bounds the delay to [5 minutes, 7 days]', async function () {
        const { ps, admin, pauser, unpauser, stranger } = await deployFixture();

        await expect(ps.connect(admin).setUnpauseDelay(MINUTE))
            .to.be.revertedWithCustomError(ps, 'UnpauseDelayOutOfBounds')
            .withArgs(MINUTE);
        await expect(ps.connect(admin).setUnpauseDelay(7n * DAY + 1n))
            .to.be.revertedWithCustomError(ps, 'UnpauseDelayOutOfBounds')
            .withArgs(7n * DAY + 1n);

        // Both bounds are inclusive.
        await ps.connect(admin).setUnpauseDelay(5n * MINUTE);
        expect(await ps.unpauseDelay()).to.equal(5n * MINUTE);
        await ps.connect(admin).setUnpauseDelay(7n * DAY);
        expect(await ps.unpauseDelay()).to.equal(7n * DAY);

        // The new delay governs the next request.
        await ps.connect(pauser).pause();
        await ps.connect(unpauser).requestUnpause();
        const eligibleAt = await ps.unpauseEligibleAt();
        await time.setNextBlockTimestamp(eligibleAt - 1n);
        await expect(ps.connect(unpauser).unpause())
            .to.be.revertedWithCustomError(ps, 'UnpauseNotEligible')
            .withArgs(eligibleAt);

        await expect(ps.connect(stranger).setUnpauseDelay(HOUR))
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(stranger.address, await ps.ADMIN_ROLE());
    });

    it('only an admin may cancel a pending request', async function () {
        const { ps, pauser, unpauser } = await deployFixture();
        await ps.connect(pauser).pause();
        await ps.connect(unpauser).requestUnpause();

        await expect(ps.connect(unpauser).cancelUnpause())
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(unpauser.address, await ps.ADMIN_ROLE());
        expect(await ps.unpauseEligibleAt(), 'the request must survive').to.not.equal(0n);
    });
});
