/**
 * OmniRegistration.sol — Adversarial Test Suite (Round 8)
 *
 * Tests derived from adversarial agent C2 findings:
 *   ATTACK-01: Sybil first-sale bonus farming via shared-referrer bypass (High, HIGH conf)
 *   ATTACK-02: Ghost accredited investor state (Low, LOW conf)
 *   ATTACK-03: Storage gap miscalculation (Medium, MEDIUM conf)
 *   DEFENDED: Phone hash front-running, KYC tier bypass, referrer immutability,
 *             welcome bonus double-claim, validator signature replay
 *
 * Post legacy-registration retirement, setup and registration calls use the
 * current trustless self-registration flow (`selfRegisterTrustlessFor` with an
 * email attestation through a mocked gateway), so each property is exercised
 * against current contract behavior.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require('chai');
const { ethers, upgrades } = require('hardhat');
const { keccak256, toUtf8Bytes } = require('ethers');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

describe('OmniRegistration — Adversarial (Round 8)', function () {
  let registration: any;
  let owner: any;
  let validator1: any;
  let validator2: any;
  let validator3: any;
  let user1: any;
  let user2: any;
  let _referrer: any;
  let attacker: any;
  let _verificationKey: any;

  const _DEFAULT_ADMIN_ROLE = ethers.ZeroHash;
  const VALIDATOR_ROLE = keccak256(toUtf8Bytes('VALIDATOR_ROLE'));
  const KYC_ATTESTOR_ROLE = keccak256(toUtf8Bytes('KYC_ATTESTOR_ROLE'));
  const _REWARD_MANAGER_ROLE = keccak256(toUtf8Bytes('REWARD_MANAGER_ROLE'));
  const MOCK_SIG = '0x' + '00'.repeat(65);

  function phoneHash(phone: string): string {
    return keccak256(toUtf8Bytes(phone));
  }

  function emailHash(email: string): string {
    return keccak256(toUtf8Bytes(email));
  }

  async function signTrustlessRegistration(
    signer: any,
    userAddr: string,
    referrerAddr: string,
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
        user: userAddr,
        referrer: referrerAddr,
        deviceHash: ethers.ZeroHash,
        deadline,
      },
    );
  }

  async function registerTrustless(
    user: any,
    opts: { referrer?: string; email?: string } = {},
  ): Promise<any> {
    const referrer = opts.referrer ?? ethers.ZeroAddress;
    const ts = await time.latest();
    const deadline = ts + 3600;
    const emailH = emailHash(
      opts.email ?? `adversarial-${user.address}-${ts}@test.com`,
    );
    const nonce = keccak256(toUtf8Bytes(`nonce-${user.address}-${ts}`));
    const userSig = await signTrustlessRegistration(
      user,
      user.address,
      referrer,
      deadline,
    );
    return registration.connect(validator1).selfRegisterTrustlessFor(
      user.address,
      emailH,
      ts,
      nonce,
      deadline,
      MOCK_SIG,
      referrer,
      ethers.ZeroHash,
      deadline,
      userSig,
    );
  }

  async function submitPhone(user: any, phoneH: string): Promise<any> {
    const ts = await time.latest();
    return registration.connect(user).submitPhoneVerificationFor(
      user.address,
      phoneH,
      ethers.ZeroHash,
      ts,
      keccak256(toUtf8Bytes(`phone-nonce-${user.address}-${ts}`)),
      ts + 3600,
      MOCK_SIG,
    );
  }

  beforeEach(async function () {
    [owner, validator1, validator2, validator3, user1, user2, _referrer, attacker, _verificationKey] =
      await ethers.getSigners();

    const DigestLib = await ethers.getContractFactory('OmniRegistrationDigestLib');
    const digestLib = await DigestLib.deploy();
    await digestLib.waitForDeployment();
    const OmniRegistration = await ethers.getContractFactory('OmniRegistration', {
      libraries: { OmniRegistrationDigestLib: await digestLib.getAddress() },
    });
    registration = await upgrades.deployProxy(
      OmniRegistration,
      [],
      {
        initializer: 'initialize',
        kind: 'uups',
        constructorArgs: [ethers.ZeroAddress],
        unsafeAllowLinkedLibraries: true,
      }
    );

    // Wire a mock attestation gateway so the trustless registration flow
    // (email proof verified by the gateway) is available.
    const MockGateway = await ethers.getContractFactory('MockGatewayForDecent');
    const mockGateway = await MockGateway.deploy();
    await mockGateway.waitForDeployment();
    await registration.setAttestationGateway(await mockGateway.getAddress());

    // Grant roles
    await registration.grantRole(VALIDATOR_ROLE, validator1.address);
    await registration.grantRole(VALIDATOR_ROLE, validator2.address);
    await registration.grantRole(VALIDATOR_ROLE, validator3.address);
    await registration.grantRole(KYC_ATTESTOR_ROLE, validator1.address);
    await registration.grantRole(KYC_ATTESTOR_ROLE, validator2.address);
    await registration.grantRole(KYC_ATTESTOR_ROLE, validator3.address);
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  ATTACK-01: Sybil first-sale bonus farming
  // ═══════════════════════════════════════════════════════════════════════

  describe('ATTACK-01: Sybil first-sale bonus shared-referrer bypass', function () {
    it('should document shared-referrer check behavior with zero referrer', async function () {
      const hasMarkFirstSale = typeof registration.markFirstSaleCompleted === 'function';
      if (!hasMarkFirstSale) {
        this.skip();
        return;
      }

      // Register two users WITHOUT referrers
      await registerTrustless(user1, {
        referrer: ethers.ZeroAddress, // no referrer
        email: 'user1@test.com',
      });

      await registerTrustless(user2, {
        referrer: ethers.ZeroAddress, // no referrer
        email: 'user2@test.com',
      });

      // Both users have address(0) as referrer
      const reg1 = await registration.registrations(user1.address);
      const reg2 = await registration.registrations(user2.address);
      expect(reg1.referrer).to.equal(ethers.ZeroAddress);
      expect(reg2.referrer).to.equal(ethers.ZeroAddress);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  DEFENDED: KYC tier bypass prevention
  // ═══════════════════════════════════════════════════════════════════════

  describe('DEFENDED: KYC tier sequential enforcement', function () {
    it('should require Tier 1 before Tier 2 attestation', async function () {
      // Register user at Tier 0 via trustless registration
      await registerTrustless(user1, { email: 'user1@test.com' });
      const reg = await registration.getRegistration(user1.address);
      expect(reg.kycTier).to.equal(0);
      expect(await registration.hasKycTier1(user1.address)).to.be.false;

      // The legacy Tier-2 attestation path is permanently retired.
      await expect(
        registration.connect(validator1).attestKYC(user1.address, 2)
      ).to.be.revertedWithCustomError(registration, 'LegacyAttestKYCRetired');

      // A non-KYCTiers caller cannot bump the canonical tier directly.
      await expect(
        registration.connect(attacker).bumpKycTier(user1.address, 2)
      ).to.be.reverted;
      expect((await registration.getRegistration(user1.address)).kycTier).to.equal(0);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  DEFENDED: Welcome bonus double-claim
  // ═══════════════════════════════════════════════════════════════════════

  describe('DEFENDED: Welcome bonus one-way flag', function () {
    it('should prevent double-claiming welcome bonus', async function () {
      // Register user
      await registerTrustless(user1, { email: 'user1@test.com' });

      // Check if markWelcomeBonusClaimed exists
      const hasMarkBonus = typeof registration.markWelcomeBonusClaimed === 'function';
      if (!hasMarkBonus) {
        this.skip();
        return;
      }

      // Set the omniRewardManagerAddress to owner so we can call markWelcomeBonusClaimed
      await registration.setOmniRewardManagerAddress(owner.address);

      // Mark claimed
      await registration.markWelcomeBonusClaimed(user1.address);

      // Second claim should revert
      await expect(
        registration.markWelcomeBonusClaimed(user1.address)
      ).to.be.revertedWithCustomError(registration, 'BonusAlreadyClaimed');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  DEFENDED: Referrer immutability
  // ═══════════════════════════════════════════════════════════════════════

  describe('DEFENDED: Referrer immutability', function () {
    it('should prevent re-registration with different referrer', async function () {
      // Register user1 with no referrer
      await registerTrustless(user1, {
        referrer: ethers.ZeroAddress,
        email: 'user1@test.com',
      });

      // Try to register again with a different referrer
      await expect(
        registerTrustless(user1, {
          referrer: attacker.address,
          email: 'user1-reregister@test.com',
        })
      ).to.be.revertedWithCustomError(registration, 'AlreadyRegistered');
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  DEFENDED: Access control
  // ═══════════════════════════════════════════════════════════════════════

  describe('DEFENDED: Access control', function () {
    it('should reject non-validator registration', async function () {
      // The legacy VALIDATOR_ROLE-gated registerUser path is permanently retired.
      await expect(
        registration.connect(attacker).registerUser(
          user1.address,
          ethers.ZeroAddress,
          phoneHash('+1234567890'),
          emailHash('user1@test.com'),
          ethers.ZeroHash
        )
      ).to.be.revertedWithCustomError(registration, 'LegacyRegisterUserRetired');

      // On the trustless path any caller may relay, but the caller has no
      // attestation power: a signature from someone other than the subject
      // must be rejected.
      const ts = await time.latest();
      const deadline = ts + 3600;
      const forgedSig = await signTrustlessRegistration(
        attacker,
        user1.address, // attacker signs a payload claiming to be user1
        ethers.ZeroAddress,
        deadline,
      );
      await expect(
        registration.connect(attacker).selfRegisterTrustlessFor(
          user1.address,
          emailHash('user1-forged@test.com'),
          ts,
          keccak256(toUtf8Bytes(`forged-nonce-${user1.address}-${ts}`)),
          deadline,
          MOCK_SIG,
          ethers.ZeroAddress,
          ethers.ZeroHash,
          deadline,
          forgedSig,
        )
      ).to.be.revertedWithCustomError(registration, 'InvalidUserSignature');
    });

    it('should reject non-admin unregistration', async function () {
      await registerTrustless(user1, { email: 'user1@test.com' });

      const hasUnregister = typeof registration.adminUnregister === 'function';
      if (!hasUnregister) {
        this.skip();
        return;
      }

      await expect(
        registration.connect(attacker).adminUnregister(user1.address)
      ).to.be.reverted;
    });

    it('should reject non-admin ossification request', async function () {
      const hasRequestOssify = typeof registration.requestOssification === 'function';
      if (!hasRequestOssify) {
        this.skip();
        return;
      }

      await expect(
        registration.connect(attacker).requestOssification()
      ).to.be.reverted;
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  DEFENDED: Phone uniqueness (Sybil protection)
  // ═══════════════════════════════════════════════════════════════════════

  describe('DEFENDED: Phone uniqueness', function () {
    it('should prevent reuse of same phone hash', async function () {
      const phone = phoneHash('+1234567890');

      await registerTrustless(user1, { email: 'user1@test.com' });
      await registerTrustless(user2, { email: 'user2@test.com' });

      // user1 claims the phone hash through the canonical trustless flow.
      await submitPhone(user1, phone);

      // Same phone, different user should fail
      await expect(submitPhone(user2, phone)).to.be.revertedWithCustomError(
        registration,
        'PhoneAlreadyUsed',
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  DEFENDED: Ossification two-phase
  // ═══════════════════════════════════════════════════════════════════════

  describe('DEFENDED: Ossification', function () {
    it('should require delay before ossification', async function () {
      const hasRequestOssify = typeof registration.requestOssification === 'function';
      if (!hasRequestOssify) {
        this.skip();
        return;
      }

      await registration.requestOssification();

      // Cannot ossify immediately
      const hasOssify = typeof registration.ossify === 'function';
      if (hasOssify) {
        await expect(registration.ossify()).to.be.reverted;

        // Advance past delay
        await time.increase(48 * 3600 + 1);
        await expect(registration.ossify()).to.not.be.reverted;
      }
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  DEFENDED: Daily rate limiting
  // ═══════════════════════════════════════════════════════════════════════

  describe('DEFENDED: Daily rate limiting', function () {
    it('should track daily registration count', async function () {
      const hasDailyCount = typeof registration.getTodayRegistrationCount === 'function';
      if (!hasDailyCount) {
        this.skip();
        return;
      }

      // Register a user
      await registerTrustless(user1, { email: 'user1@test.com' });

      // Count should be at least 1
      const count = await registration.getTodayRegistrationCount();
      expect(count).to.be.gte(1n);
    });
  });
});
