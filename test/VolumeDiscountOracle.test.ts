/**
 * VolumeDiscountOracle Tests
 *
 * Covers tier lookup, dual-signer authorization, the replay-resistant batch
 * digest (chainId + verifyingContract + nonce + deadline), tier management and
 * edge cases.
 */

/* eslint-disable @typescript-eslint/no-var-requires */
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("VolumeDiscountOracle", function () {
    let oracle: any;
    let oracle2: any;
    let owner: any, updater1: any, updater2: any, trader1: any, trader2: any, nonOwner: any;
    let nonce: bigint;

    const digestFor = async (
        contract: any,
        batchNonce: bigint,
        deadline: bigint,
        traders: string[],
        volumes: bigint[]
    ): Promise<string> => {
        const { chainId } = await ethers.provider.getNetwork();
        return ethers.keccak256(
            ethers.AbiCoder.defaultAbiCoder().encode(
                ["uint256", "address", "uint256", "uint256", "address[]", "uint256[]"],
                [chainId, await contract.getAddress(), batchNonce, deadline, traders, volumes]
            )
        );
    };

    const signBatch = async (
        signer: any,
        contract: any,
        batchNonce: bigint,
        deadline: bigint,
        traders: string[],
        volumes: bigint[]
    ): Promise<string> =>
        signer.signMessage(ethers.getBytes(await digestFor(contract, batchNonce, deadline, traders, volumes)));

    const nextDeadline = async (): Promise<bigint> =>
        BigInt((await time.latest()) + 3600);

    const update = async (
        contract: any,
        caller: any,
        coSigner: any,
        traders: string[],
        volumes: bigint[],
        batchNonce: bigint = nonce++,
        deadline?: bigint
    ): Promise<any> => {
        const dl = deadline ?? (await nextDeadline());
        const sig = await signBatch(coSigner, contract, batchNonce, dl, traders, volumes);
        return contract.connect(caller).updateVolumes(traders, volumes, batchNonce, dl, sig);
    };

    beforeEach(async function () {
        [owner, updater1, updater2, trader1, trader2, nonOwner] = await ethers.getSigners();
        nonce = 1n;

        const VolumeDiscountOracle = await ethers.getContractFactory("VolumeDiscountOracle");
        oracle = await VolumeDiscountOracle.deploy(
            await owner.getAddress(),
            [await updater1.getAddress(), await updater2.getAddress()]
        );
        await oracle.waitForDeployment();
        oracle2 = await VolumeDiscountOracle.deploy(
            await owner.getAddress(),
            [await updater1.getAddress(), await updater2.getAddress()]
        );
        await oracle2.waitForDeployment();
    });

    describe("Deployment", function () {
        it("Should deploy with default tiers", async function () {
            expect(await oracle.tierCount()).to.equal(3);
            const tier0 = await oracle.tiers(0);
            expect(tier0.threshold).to.equal(ethers.parseUnits("100000", 18));
            expect(tier0.discountBps).to.equal(2);
        });

        it("Should set initial updaters", async function () {
            expect(await oracle.authorizedUpdaters(await updater1.getAddress())).to.be.true;
            expect(await oracle.authorizedUpdaters(await updater2.getAddress())).to.be.true;
            expect(await oracle.authorizedUpdaters(await nonOwner.getAddress())).to.be.false;
        });
    });

    describe("Volume Updates", function () {
        it("Should allow authorized updater with a matching co-signer", async function () {
            const traders = [await trader1.getAddress(), await trader2.getAddress()];
            const volumes = [ethers.parseUnits("500000", 18), ethers.parseUnits("5000000", 18)];

            await expect(
                update(oracle, updater1, updater2, traders, volumes)
            )
                .to.emit(oracle, "VolumesUpdated")
                .withArgs(await updater1.getAddress(), await updater2.getAddress(), 2);

            expect(await oracle.traderVolume30d(traders[0])).to.equal(volumes[0]);
            expect(await oracle.traderVolume30d(traders[1])).to.equal(volumes[1]);
        });

        it("Should revert for unauthorized updater", async function () {
            const traders = [await trader1.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            const batchNonce = nonce++;
            const deadline = await nextDeadline();
            const sig = await signBatch(updater2, oracle, batchNonce, deadline, traders, volumes);
            await expect(
                oracle.connect(nonOwner).updateVolumes(traders, volumes, batchNonce, deadline, sig)
            ).to.be.revertedWithCustomError(oracle, "NotAuthorized");
        });

        it("Should revert on mismatched array lengths", async function () {
            const traders = [await trader1.getAddress(), await trader2.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            await expect(
                update(oracle, updater1, updater2, traders, volumes)
            ).to.be.revertedWithCustomError(oracle, "ArrayLengthMismatch");
        });

        it("Should revert when caller and co-signer are the same", async function () {
            const traders = [await trader1.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            await expect(
                update(oracle, updater1, updater1, traders, volumes)
            ).to.be.revertedWithCustomError(oracle, "SignersMustDiffer");
        });

        it("Should reject a signature from a non-authorized co-signer", async function () {
            const traders = [await trader1.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            await expect(
                update(oracle, updater1, nonOwner, traders, volumes)
            ).to.be.revertedWithCustomError(oracle, "InvalidSignature");
        });

        it("Should reject a replayed nonce", async function () {
            const traders = [await trader1.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            const batchNonce = nonce++;
            const deadline = await nextDeadline();
            const sig = await signBatch(updater2, oracle, batchNonce, deadline, traders, volumes);
            await oracle.connect(updater1).updateVolumes(traders, volumes, batchNonce, deadline, sig);
            await expect(
                oracle.connect(updater1).updateVolumes(traders, volumes, batchNonce, deadline, sig)
            ).to.be.revertedWithCustomError(oracle, "NonceAlreadyUsed");
        });

        it("Should reject an expired deadline", async function () {
            const traders = [await trader1.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            const batchNonce = nonce++;
            const now = await time.latest();
            const deadline = BigInt(now - 1);
            const sig = await signBatch(updater2, oracle, batchNonce, deadline, traders, volumes);
            await expect(
                oracle.connect(updater1).updateVolumes(traders, volumes, batchNonce, deadline, sig)
            ).to.be.revertedWithCustomError(oracle, "DeadlineExpired");
        });

        it("Should reject a deadline beyond MAX_DEADLINE_WINDOW", async function () {
            const traders = [await trader1.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            const batchNonce = nonce++;
            const deadline = BigInt((await time.latest()) + 2 * 24 * 60 * 60);
            const sig = await signBatch(updater2, oracle, batchNonce, deadline, traders, volumes);
            await expect(
                oracle.connect(updater1).updateVolumes(traders, volumes, batchNonce, deadline, sig)
            ).to.be.revertedWithCustomError(oracle, "DeadlineTooFar");
        });

        it("Should reject a signature replayed against a different contract", async function () {
            const traders = [await trader1.getAddress()];
            const volumes = [ethers.parseUnits("100", 18)];
            const batchNonce = nonce++;
            const deadline = await nextDeadline();
            // Signed for oracle, presented to oracle2.
            const sig = await signBatch(updater2, oracle, batchNonce, deadline, traders, volumes);
            await expect(
                oracle2.connect(updater1).updateVolumes(traders, volumes, batchNonce, deadline, sig)
            ).to.be.revertedWithCustomError(oracle2, "InvalidSignature");
        });
    });

    describe("Discount Lookup", function () {
        beforeEach(async function () {
            await update(
                oracle,
                updater1,
                updater2,
                [await trader1.getAddress(), await trader2.getAddress()],
                [ethers.parseUnits("500000", 18), ethers.parseUnits("15000000", 18)]
            );
        });

        it("Should return 2bps for 500K volume (tier 1)", async function () {
            const discount = await oracle.getDiscountBps(
                await trader1.getAddress(), ethers.ZeroHash
            );
            expect(discount).to.equal(2);
        });

        it("Should return 8bps for 15M volume (tier 3)", async function () {
            const discount = await oracle.getDiscountBps(
                await trader2.getAddress(), ethers.ZeroHash
            );
            expect(discount).to.equal(8);
        });

        it("Should return 0 for zero volume", async function () {
            const discount = await oracle.getDiscountBps(
                await nonOwner.getAddress(), ethers.ZeroHash
            );
            expect(discount).to.equal(0);
        });

        it("Should return 0 for below-threshold volume", async function () {
            await update(
                oracle,
                updater1,
                updater2,
                [await nonOwner.getAddress()],
                [ethers.parseUnits("50000", 18)]
            );
            const discount = await oracle.getDiscountBps(
                await nonOwner.getAddress(), ethers.ZeroHash
            );
            expect(discount).to.equal(0);
        });

        it("Should return exactly tier discount at boundary", async function () {
            await update(
                oracle,
                updater1,
                updater2,
                [await nonOwner.getAddress()],
                [ethers.parseUnits("100000", 18)]
            );
            const discount = await oracle.getDiscountBps(
                await nonOwner.getAddress(), ethers.ZeroHash
            );
            expect(discount).to.equal(2);
        });
    });

    describe("Updater Management", function () {
        it("Should add updater", async function () {
            await expect(
                oracle.addUpdater(await nonOwner.getAddress())
            ).to.emit(oracle, "UpdaterChanged")
                .withArgs(await nonOwner.getAddress(), true);

            expect(await oracle.authorizedUpdaters(await nonOwner.getAddress())).to.be.true;
        });

        it("Should remove updater", async function () {
            await expect(
                oracle.removeUpdater(await updater1.getAddress())
            ).to.emit(oracle, "UpdaterChanged")
                .withArgs(await updater1.getAddress(), false);

            expect(await oracle.authorizedUpdaters(await updater1.getAddress())).to.be.false;
        });

        it("Should revert addUpdater for non-owner", async function () {
            await expect(
                oracle.connect(nonOwner).addUpdater(await nonOwner.getAddress())
            ).to.be.revertedWithCustomError(oracle, "OwnableUnauthorizedAccount");
        });
    });

    describe("Tier Management", function () {
        const newTiers = [
            { threshold: ethers.parseUnits("50000", 18), discountBps: 1 },
            { threshold: ethers.parseUnits("200000", 18), discountBps: 3 },
            { threshold: ethers.parseUnits("1000000", 18), discountBps: 6 },
            { threshold: ethers.parseUnits("5000000", 18), discountBps: 10 }
        ];

        it("Should set tiers immediately", async function () {
            await expect(oracle.setTiers(newTiers)).to.emit(oracle, "TiersUpdated");
            expect(await oracle.tierCount()).to.equal(4);
            const tier0 = await oracle.tiers(0);
            expect(tier0.threshold).to.equal(ethers.parseUnits("50000", 18));
            expect(tier0.discountBps).to.equal(1);
        });

        it("Should revert unsorted tiers", async function () {
            const badTiers = [
                { threshold: ethers.parseUnits("200000", 18), discountBps: 3 },
                { threshold: ethers.parseUnits("50000", 18), discountBps: 1 }
            ];
            await expect(
                oracle.setTiers(badTiers)
            ).to.be.revertedWithCustomError(oracle, "TiersNotSorted");
        });

        it("Should revert discount > MAX_DISCOUNT_BPS", async function () {
            const badTiers = [
                { threshold: ethers.parseUnits("100", 18), discountBps: 101 }
            ];
            await expect(
                oracle.setTiers(badTiers)
            ).to.be.revertedWithCustomError(oracle, "DiscountTooHigh");
        });

        it("Should revert > MAX_TIERS", async function () {
            const tooManyTiers = Array.from({ length: 11 }, (_, i) => ({
                threshold: ethers.parseUnits(String((i + 1) * 1000), 18),
                discountBps: i + 1
            }));
            await expect(
                oracle.setTiers(tooManyTiers)
            ).to.be.revertedWithCustomError(oracle, "TooManyTiers");
        });
    });
});
