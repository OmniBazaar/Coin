/**
 * @file PerpetualSettlement.pauser.test.ts
 * @description Operational pause role (PAUSER_ROLE) for `PerpetualSettlement`.
 *
 * Contract shape under test:
 *   - `initialize(..., pauser_)` grants PAUSER_ROLE to `pauser_` alongside
 *     ADMIN_ROLE to `admin_`.
 *   - `pause()` accepts PAUSER_ROLE **or** ADMIN_ROLE.
 *   - `unpause()` needs UNPAUSER_ROLE after a delay (or ADMIN_ROLE
 *     immediately) — a compromised pauser can stop the book but cannot
 *     restart it. See PerpetualSettlement.unpauser.test.ts for the delay.
 *
 * Every `whenNotPaused` entry point is covered by the same gate; `openPosition`
 * is exercised here as the representative money path.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers, upgrades } = require('hardhat');

const FORWARDER = ethers.ZeroAddress; // ERC-2771 meta-tx disabled
const MARKET = ethers.id('XOM-USD');

const MAINT_BPS = 50n;
const INIT_BPS = 100n;
const MAX_LEVERAGE = 100n;

async function deployFixture() {
    const [admin, pauser, stranger, treasury] = await ethers.getSigners();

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

    return { ps, collateral, verifier, admin, pauser, stranger, treasury };
}

/** Same `openPosition` payload used before and after the pause, so the only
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

describe('PerpetualSettlement — operational pause role', function () {
    it('initializes PAUSER_ROLE to the pauser argument and not to the admin', async function () {
        const { ps, admin, pauser } = await deployFixture();

        expect(await ps.PAUSER_ROLE()).to.equal(ethers.id('PAUSER_ROLE'));
        expect(
            await ps.hasRole(await ps.PAUSER_ROLE(), pauser.address),
            'the pauser argument must hold PAUSER_ROLE immediately after initialize',
        ).to.equal(true);
        expect(
            await ps.hasRole(await ps.PAUSER_ROLE(), admin.address),
            'the admin does not need PAUSER_ROLE — ADMIN_ROLE already authorizes pause()',
        ).to.equal(false);
        expect(await ps.paused()).to.equal(false);
    });

    it('a pauser can pause', async function () {
        const { ps, pauser } = await deployFixture();

        await expect(ps.connect(pauser).pause())
            .to.emit(ps, 'Paused')
            .withArgs(pauser.address);
        expect(await ps.paused()).to.equal(true);
    });

    it('a pauser cannot unpause', async function () {
        const { ps, pauser } = await deployFixture();
        await ps.connect(pauser).pause();

        await expect(ps.connect(pauser).unpause())
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(pauser.address, await ps.UNPAUSER_ROLE());
        expect(
            await ps.paused(),
            'a failed unpause must leave the contract paused',
        ).to.equal(true);
    });

    it('an arbitrary address cannot pause', async function () {
        const { ps, stranger } = await deployFixture();
        const adminRole = await ps.ADMIN_ROLE();

        await expect(ps.connect(stranger).pause())
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(stranger.address, adminRole);

        expect(await ps.paused()).to.equal(false);
    });

    it('an arbitrary address cannot unpause a paused contract', async function () {
        const { ps, pauser, stranger } = await deployFixture();
        await ps.connect(pauser).pause();

        await expect(ps.connect(stranger).unpause())
            .to.be.revertedWithCustomError(ps, 'AccessControlUnauthorizedAccount')
            .withArgs(stranger.address, await ps.UNPAUSER_ROLE());
        expect(await ps.paused()).to.equal(true);
    });

    it('admin can pause and unpause', async function () {
        const { ps, admin } = await deployFixture();

        await expect(ps.connect(admin).pause())
            .to.emit(ps, 'Paused')
            .withArgs(admin.address);
        expect(await ps.paused()).to.equal(true);

        await expect(ps.connect(admin).unpause())
            .to.emit(ps, 'Unpaused')
            .withArgs(admin.address);
        expect(await ps.paused()).to.equal(false);
    });

    it('pause blocks openPosition (and is the only reason it fails)', async function () {
        const { ps, pauser, stranger } = await deployFixture();

        // Before the pause the call reaches the body (the dummy `0x` signature
        // is what rejects it), so the contract is not paused at this point.
        await expect(callOpenPosition(ps, stranger)).to.be.reverted;
        expect(await ps.paused()).to.equal(false);

        await ps.connect(pauser).pause();

        await expect(callOpenPosition(ps, stranger)).to.be.revertedWithCustomError(
            ps,
            'EnforcedPause',
        );
    });
});
