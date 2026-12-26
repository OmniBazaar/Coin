/**
 * @file OmniRegistration.deviceHash.test.ts
 * @description SYBIL-Q-10 — same-device referral block.
 *
 * Coverage:
 *   • trustless registration records `userDeviceHash` only for non-zero hashes
 *   • emits `DeviceHashRecorded` when a non-zero hash lands
 *   • registration reverts `SameDeviceReferral` when the referrer
 *     already carries the same non-zero device hash
 *   • permitted when the referrer has a DIFFERENT recorded hash
 *   • permitted when the referrer has NO recorded hash (back-compat
 *     with pre-upgrade registrations)
 *
 * Patterned after `attestation/OmniRegistration.committee.test.ts` so
 * the file loads cleanly under both ethers v5 and v6 (we go through
 * the hardhat-ethers helper rather than destructured `require('ethers')`
 * named exports which are missing in v5).
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers, upgrades } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const keccak256: (bytes: any) => string = ethers.keccak256;
const toUtf8Bytes: (s: string) => Uint8Array = ethers.toUtf8Bytes;
const MOCK_SIG: string = '0x' + '00'.repeat(65);

describe('OmniRegistration — SYBIL-Q-10 device-hash referral block', function () {
    let registration: any;
    let owner: any;
    let admin: any;
    let referrerWallet: any;
    let newUser: any;
    let secondUser: any;

    const DEVICE_A = keccak256(toUtf8Bytes('device-fingerprint-A'));
    const DEVICE_B = keccak256(toUtf8Bytes('device-fingerprint-B'));

    /**
     * Sign the TrustlessRegistration EIP-712 payload as `signer`.
     */
    async function signTrustlessRegistration(
        signer: any,
        referrer: string,
        deviceHash: string,
        deadline: number,
    ): Promise<string> {
        const chainId = (await ethers.provider.getNetwork()).chainId;
        return signer.signTypedData(
            {
                name: 'OmniRegistration',
                version: '1',
                chainId,
                verifyingContract: await registration.getAddress(),
            },
            {
                TrustlessRegistration: [
                    { name: 'user', type: 'address' },
                    { name: 'referrer', type: 'address' },
                    { name: 'deviceHash', type: 'bytes32' },
                    { name: 'deadline', type: 'uint256' },
                ],
            },
            {
                user: signer.address,
                referrer,
                deviceHash,
                deadline,
            },
        );
    }

    /**
     * Register `user` through the current trustless self-registration flow.
     */
    async function registerTrustless(
        user: any,
        opts: { referrer?: string; deviceHash?: string; email?: string } = {},
    ): Promise<any> {
        const referrer = opts.referrer ?? ethers.ZeroAddress;
        const deviceHash = opts.deviceHash ?? ethers.ZeroHash;
        const ts = await time.latest();
        const deadline = ts + 3600;
        const emailHash = keccak256(
            toUtf8Bytes(opts.email ?? `devicehash-${user.address}-${ts}@example.com`),
        );
        const nonce = keccak256(toUtf8Bytes(`nonce-${user.address}-${ts}`));
        const userSig = await signTrustlessRegistration(
            user,
            referrer,
            deviceHash,
            deadline,
        );
        return registration.connect(admin).selfRegisterTrustlessFor(
            user.address,
            emailHash,
            ts,
            nonce,
            deadline,
            MOCK_SIG,
            referrer,
            deviceHash,
            deadline,
            userSig,
        );
    }

    beforeEach(async function () {
        [owner, admin, referrerWallet, newUser, secondUser] =
            await ethers.getSigners();

        const DigestLib = await ethers.getContractFactory('OmniRegistrationDigestLib');
        const digestLib = await DigestLib.deploy();
        await digestLib.waitForDeployment();
        const Registration = await ethers.getContractFactory('OmniRegistration', {
            libraries: { OmniRegistrationDigestLib: await digestLib.getAddress() },
        });
        registration = await upgrades.deployProxy(Registration, [], {
            kind: 'uups',
            initializer: 'initialize',
            constructorArgs: [ethers.ZeroAddress],
            unsafeAllowLinkedLibraries: true,
        });
        await registration.waitForDeployment();

        const MockGateway = await ethers.getContractFactory('MockGatewayForDecent');
        const mockGateway = await MockGateway.deploy();
        await mockGateway.waitForDeployment();
        await registration.setAttestationGateway(await mockGateway.getAddress());

        const VALIDATOR_ROLE = keccak256(toUtf8Bytes('VALIDATOR_ROLE'));
        await registration.grantRole(VALIDATOR_ROLE, admin.address);
    });

    // ────────────────────────────────────────────────── storage / event ──

    it('records userDeviceHash on trustless registration when deviceHash is non-zero', async () => {
        await registerTrustless(newUser, {
            deviceHash: DEVICE_A,
            email: 'store-test@example.com',
        });

        expect(await registration.userDeviceHash(newUser.address)).to.equal(
            DEVICE_A,
        );
    });

    it('does NOT record userDeviceHash when deviceHash is zero (back-compat)', async () => {
        await registerTrustless(newUser, {
            deviceHash: ethers.ZeroHash,
            email: 'nodevice@example.com',
        });

        expect(await registration.userDeviceHash(newUser.address)).to.equal(
            ethers.ZeroHash,
        );
    });

    it('emits DeviceHashRecorded when a non-zero hash lands', async () => {
        const tx = await registerTrustless(newUser, {
            deviceHash: DEVICE_A,
            email: 'event-test@example.com',
        });

        await expect(tx)
            .to.emit(registration, 'DeviceHashRecorded')
            .withArgs(newUser.address, DEVICE_A);
    });

    it('does NOT emit DeviceHashRecorded when deviceHash is zero', async () => {
        const tx = await registerTrustless(newUser, {
            deviceHash: ethers.ZeroHash,
            email: 'no-emit@example.com',
        });

        await expect(tx).to.not.emit(registration, 'DeviceHashRecorded');
    });

    // ────────────────────────────────────────────── referral collision ──
    //
    // The `SameDeviceReferral` revert sits behind `ReferrerKycRequired`.
    // We complete Tier 1 for the referrer through the canonical mocked
    // phone + social verification flow so this file remains focused on
    // the SYBIL-Q-10 surface.
    async function promoteToTier1(addr: string) {
        const ts = await time.latest();
        await registration.connect(admin).submitPhoneVerificationFor(
            addr,
            keccak256(toUtf8Bytes(`phone:${addr}`)),
            ethers.ZeroHash,
            ts,
            keccak256(toUtf8Bytes(`phone-nonce:${addr}:${ts}`)),
            ts + 3600,
            MOCK_SIG,
        );
        const ts2 = await time.latest();
        await registration.connect(admin).submitSocialVerificationFor(
            addr,
            keccak256(toUtf8Bytes(`twitter:${addr}`)),
            'twitter',
            ethers.ZeroHash,
            ts2,
            keccak256(toUtf8Bytes(`social-nonce:${addr}:${ts2}`)),
            ts2 + 3600,
            MOCK_SIG,
        );
        expect(await registration.hasKycTier1(addr)).to.equal(true);
    }

    it('rejects trustless registration when referrer carries the same deviceHash', async () => {
        // Step 1: register the referrer with DEVICE_A.
        await registerTrustless(referrerWallet, {
            deviceHash: DEVICE_A,
            email: 'refdev@example.com',
        });
        await promoteToTier1(referrerWallet.address);

        // Step 2: try to register `newUser` referred by `referrerWallet`
        // with the SAME deviceHash. The contract should revert
        // `SameDeviceReferral`.
        await expect(
            registerTrustless(newUser, {
                referrer: referrerWallet.address,
                deviceHash: DEVICE_A,
                email: 'attacker@example.com',
            }),
        ).to.be.revertedWithCustomError(registration, 'SameDeviceReferral');
    });

    it('allows trustless registration when referrer carries a DIFFERENT deviceHash', async () => {
        await registerTrustless(referrerWallet, {
            deviceHash: DEVICE_A,
            email: 'refdev2@example.com',
        });
        await promoteToTier1(referrerWallet.address);

        await registerTrustless(newUser, {
            referrer: referrerWallet.address,
            deviceHash: DEVICE_B,
            email: 'legit-user@example.com',
        });

        expect(await registration.userDeviceHash(newUser.address)).to.equal(
            DEVICE_B,
        );
    });

    it('allows trustless registration when referrer has NO recorded deviceHash (legacy back-compat)', async () => {
        // Register the referrer WITHOUT a device hash (pre-upgrade flow).
        await registerTrustless(referrerWallet, {
            deviceHash: ethers.ZeroHash,
            email: 'legacy-ref@example.com',
        });
        await promoteToTier1(referrerWallet.address);
        expect(
            await registration.userDeviceHash(referrerWallet.address),
        ).to.equal(ethers.ZeroHash);

        // New user CAN register against this referrer with any device hash.
        await registerTrustless(newUser, {
            referrer: referrerWallet.address,
            deviceHash: DEVICE_A,
            email: 'legacy-newuser@example.com',
        });
        expect(await registration.userDeviceHash(newUser.address)).to.equal(
            DEVICE_A,
        );
    });

    it('records and reads independently for two distinct users', async () => {
        // Two users with distinct device hashes should each have their
        // own recorded value, with no cross-pollution between rows.
        await registerTrustless(newUser, {
            deviceHash: DEVICE_A,
            email: 'user-a@example.com',
        });
        await registerTrustless(secondUser, {
            deviceHash: DEVICE_B,
            email: 'user-b@example.com',
        });

        expect(await registration.userDeviceHash(newUser.address)).to.equal(
            DEVICE_A,
        );
        expect(await registration.userDeviceHash(secondUser.address)).to.equal(
            DEVICE_B,
        );
    });
});
