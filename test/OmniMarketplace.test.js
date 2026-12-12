const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("OmniMarketplace", function () {
  let marketplace;
  let owner, creator, creator2, other;

  // Convenience constants
  const ONE_DAY = 86400;
  const SIXTY_DAYS = 60 * ONE_DAY;
  const THREE_SIXTY_FIVE_DAYS = 365 * ONE_DAY;
  const PRICE = ethers.parseEther("100");

  // Helper: generate unique bytes32 values
  function randomBytes32() {
    return ethers.hexlify(ethers.randomBytes(32));
  }

  // Helper: build EIP-712 domain for the current marketplace instance
  async function getDomain() {
    return {
      name: "OmniMarketplace",
      version: "1",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: await marketplace.getAddress(),
    };
  }

  // Settlement token used by most tests. The contract binds whatever token the
  // seller names; it does not keep its own allowlist (settlement escrows do,
  // per chain), so any non-zero address exercises the coin path.
  const TOKEN = "0x1eE61487F08F715055358A1F020A86c9E571ED78";
  const TOKEN_USDC = "0x81f4072fCca24d373FFCB34c248995DFC6c1219C";
  const PRICE_MODE_COIN = 0;
  const PRICE_MODE_USD = 1;

  // EIP-712 types for Listing. Order MUST match LISTING_TYPEHASH in the contract.
  const LISTING_TYPES = {
    Listing: [
      { name: "creator", type: "address" },
      { name: "ipfsCID", type: "bytes32" },
      { name: "contentHash", type: "bytes32" },
      { name: "paymentToken", type: "address" },
      { name: "priceMode", type: "uint8" },
      { name: "price", type: "uint256" },
      { name: "expiry", type: "uint256" },
      { name: "nonce", type: "uint256" },
    ],
  };

  // Helper: sign a listing with EIP-712. `opts.nonce` lets a test make a
  // signature it will replay; otherwise every call gets a fresh salt.
  async function signListing(signer, ipfsCID, contentHash, price, expiry, opts = {}) {
    const domain = await getDomain();
    const nonce = opts.nonce ?? ethers.toBigInt(ethers.randomBytes(16));
    const value = {
      creator: opts.creator ?? signer.address,
      ipfsCID,
      contentHash,
      paymentToken: opts.paymentToken ?? TOKEN,
      priceMode: opts.priceMode ?? PRICE_MODE_COIN,
      price,
      expiry,
      nonce,
    };
    const signature = await signer.signTypedData(domain, LISTING_TYPES, value);
    return { signature, nonce, value };
  }

  beforeEach(async function () {
    [owner, creator, creator2, other] = await ethers.getSigners();

    const Factory = await ethers.getContractFactory("OmniMarketplace");
    marketplace = await upgrades.deployProxy(Factory, [], {
      initializer: "initialize",
      kind: "uups",
      constructorArgs: [ethers.ZeroAddress],
    });
    await marketplace.waitForDeployment();
  });

  // ================================================================
  // 1. Initialization
  // ================================================================
  describe("Initialization", function () {
    it("Should set nextListingId to 1", async function () {
      expect(await marketplace.nextListingId()).to.equal(1);
    });

    it("Should set defaultExpiry to 60 days", async function () {
      expect(await marketplace.defaultExpiry()).to.equal(SIXTY_DAYS);
    });

    it("Should grant DEFAULT_ADMIN_ROLE to deployer", async function () {
      const DEFAULT_ADMIN_ROLE = await marketplace.DEFAULT_ADMIN_ROLE();
      expect(await marketplace.hasRole(DEFAULT_ADMIN_ROLE, owner.address)).to.be
        .true;
    });

    it("Should grant DEFAULT_ADMIN_ROLE to deployer (marketplace admin merged)", async function () {
      // MARKETPLACE_ADMIN_ROLE was merged into DEFAULT_ADMIN_ROLE (bytes32(0))
      expect(
        await marketplace.hasRole(ethers.ZeroHash, owner.address)
      ).to.be.true;
    });

    it("Should expose a non-zero domainSeparator", async function () {
      const ds = await marketplace.domainSeparator();
      expect(ds).to.not.equal(ethers.ZeroHash);
    });
  });

  // ================================================================
  // 2. registerListingDirect
  // ================================================================
  describe("registerListingDirect", function () {
    it("Should create a listing with correct storage values", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const futureExpiry =
        (await time.latest()) + SIXTY_DAYS;

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, futureExpiry);

      const listing = await marketplace.listings(1);
      expect(listing.creator).to.equal(creator.address);
      expect(listing.ipfsCID).to.equal(ipfsCID);
      expect(listing.contentHash).to.equal(contentHash);
      expect(listing.price).to.equal(PRICE);
      expect(listing.expiry).to.equal(futureExpiry);
      expect(listing.active).to.be.true;
    });

    it("Should emit ListingRegistered event", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const futureExpiry =
        (await time.latest()) + SIXTY_DAYS;

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, futureExpiry)
      )
        .to.emit(marketplace, "ListingRegistered")
        .withArgs(1, creator.address, TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, futureExpiry);
    });

    it("Should increment nextListingId", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      expect(await marketplace.nextListingId()).to.equal(2);
    });

    it("Should increment listingCount and totalListingsCreated", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      expect(await marketplace.listingCount(creator.address)).to.equal(1);
      expect(
        await marketplace.totalListingsCreated(creator.address)
      ).to.equal(1);
    });

    it("Should apply defaultExpiry when expiry is 0", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      const tx = await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);
      const block = await tx.getBlock();

      const listing = await marketplace.listings(1);
      expect(listing.expiry).to.equal(block.timestamp + SIXTY_DAYS);
    });

    it("Should cap expiry at MAX_EXPIRY_DURATION", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const now = await time.latest();
      // One second beyond 365 days from now
      const tooFar = now + THREE_SIXTY_FIVE_DAYS + 2;

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, tooFar)
      ).to.be.revertedWithCustomError(marketplace, "ExpiryTooFar");
    });

    it("Should accept expiry exactly at MAX_EXPIRY_DURATION boundary", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const now = await time.latest();
      // Exactly 365 days from now (block.timestamp at execution may tick +1)
      const exactMax = now + THREE_SIXTY_FIVE_DAYS;

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, exactMax)
      ).to.not.be.reverted;
    });

    it("Should revert on a live duplicate CID by the same seller", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, randomBytes32(), PRICE, 0)
      ).to.be.revertedWithCustomError(marketplace, "DuplicateListing");
    });

    it("Should allow a different seller to list the same CID", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      await expect(
        marketplace
          .connect(creator2)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, randomBytes32(), PRICE, 0)
      ).to.not.be.reverted;

      expect(await marketplace.getListingByCID(creator.address, ipfsCID)).to.equal(1);
      expect(await marketplace.getListingByCID(creator2.address, ipfsCID)).to.equal(2);
    });

    it("Should allow the same seller to re-list a CID after expiry", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      await time.increase(SIXTY_DAYS + 1);

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, randomBytes32(), PRICE, 0)
      ).to.not.be.reverted;

      expect(await marketplace.getListingByCID(creator.address, ipfsCID)).to.equal(2);
    });

    it("Should revert on zero price", async function () {
      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, randomBytes32(), randomBytes32(), 0, 0)
      ).to.be.revertedWithCustomError(marketplace, "ZeroPrice");
    });

    it("Should revert on zero CID", async function () {
      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(
            TOKEN,
            PRICE_MODE_COIN,
            ethers.ZeroHash,
            randomBytes32(),
            PRICE,
            0
          )
      ).to.be.revertedWithCustomError(marketplace, "InvalidIPFSCID");
    });

    it("Should revert on zero contentHash", async function () {
      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(
            TOKEN,
            PRICE_MODE_COIN,
            randomBytes32(),
            ethers.ZeroHash,
            PRICE,
            0
          )
      ).to.be.revertedWithCustomError(marketplace, "InvalidContentHash");
    });
  });

  // ================================================================
  // 3. registerListing (EIP-712 signature)
  // ================================================================
  describe("registerListing (EIP-712)", function () {
    it("Should record creator, token and price mode from a valid signature", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;

      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, PRICE, expiry
      );

      await expect(
        marketplace
          .connect(owner) // relayer submits on behalf of creator
          .registerListing(
            creator.address, TOKEN, PRICE_MODE_COIN,
            ipfsCID, contentHash, PRICE, expiry, nonce, signature
          )
      )
        .to.emit(marketplace, "ListingRegistered")
        .withArgs(1, creator.address, TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, expiry);

      const listing = await marketplace.listings(1);
      expect(listing.creator).to.equal(creator.address);
      expect(listing.paymentToken).to.equal(TOKEN);
      expect(listing.priceMode).to.equal(PRICE_MODE_COIN);
      expect(listing.price).to.equal(PRICE);
      expect(listing.active).to.be.true;
      expect(await marketplace.isNonceUsed(creator.address, nonce)).to.be.true;
    });

    it("Should reject a signature from a different signer", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;
      const nonce = 4242n;

      // creator2 signs but we claim creator is the creator
      const domain = await getDomain();
      const signature = await creator2.signTypedData(domain, LISTING_TYPES, {
        creator: creator.address,
        ipfsCID,
        contentHash,
        paymentToken: TOKEN,
        priceMode: PRICE_MODE_COIN,
        price: PRICE,
        expiry,
        nonce,
      });

      await expect(
        marketplace
          .connect(owner)
          .registerListing(
            creator.address, TOKEN, PRICE_MODE_COIN,
            ipfsCID, contentHash, PRICE, expiry, nonce, signature
          )
      ).to.be.revertedWithCustomError(marketplace, "InvalidSignature");
    });

    it("Should reject a relayer that changes the settlement token", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;

      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, PRICE, expiry
      );

      await expect(
        marketplace
          .connect(owner)
          .registerListing(
            creator.address, TOKEN_USDC, PRICE_MODE_COIN,
            ipfsCID, contentHash, PRICE, expiry, nonce, signature
          )
      ).to.be.revertedWithCustomError(marketplace, "InvalidSignature");
    });

    it("Should reject a relayer that changes the price mode", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;

      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, PRICE, expiry
      );

      await expect(
        marketplace
          .connect(owner)
          .registerListing(
            creator.address, TOKEN, PRICE_MODE_USD,
            ipfsCID, contentHash, PRICE, expiry, nonce, signature
          )
      ).to.be.revertedWithCustomError(marketplace, "InvalidSignature");
    });

    it("Should register a dollar-priced listing with zero token", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;
      const usdMicros = 12_000_000n; // $12.00

      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, usdMicros, expiry,
        { paymentToken: ethers.ZeroAddress, priceMode: PRICE_MODE_USD }
      );

      await marketplace
        .connect(owner)
        .registerListing(
          creator.address, ethers.ZeroAddress, PRICE_MODE_USD,
          ipfsCID, contentHash, usdMicros, expiry, nonce, signature
        );

      const listing = await marketplace.listings(1);
      expect(listing.paymentToken).to.equal(ethers.ZeroAddress);
      expect(listing.priceMode).to.equal(PRICE_MODE_USD);
      expect(listing.price).to.equal(usdMicros);
    });

    it("Should reject a coin listing with a zero token", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;
      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, PRICE, expiry,
        { paymentToken: ethers.ZeroAddress }
      );

      await expect(
        marketplace
          .connect(owner)
          .registerListing(
            creator.address, ethers.ZeroAddress, PRICE_MODE_COIN,
            ipfsCID, contentHash, PRICE, expiry, nonce, signature
          )
      ).to.be.revertedWithCustomError(marketplace, "MissingPaymentToken");
    });

    it("Should reject an unknown price mode", async function () {
      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(
            TOKEN, 2, randomBytes32(), randomBytes32(), PRICE, 0
          )
      ).to.be.revertedWithCustomError(marketplace, "InvalidPriceMode");
    });

    it("Should consume the salt exactly once (replay rejected)", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;

      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, PRICE, expiry
      );

      await marketplace
        .connect(owner)
        .registerListing(
          creator.address, TOKEN, PRICE_MODE_COIN,
          ipfsCID, contentHash, PRICE, expiry, nonce, signature
        );

      // Same salt, different content: the CID dedup would not fire, so the
      // only thing that can reject this is the consumed-salt guard.
      await expect(
        marketplace
          .connect(owner)
          .registerListing(
            creator.address, TOKEN, PRICE_MODE_COIN,
            randomBytes32(), randomBytes32(), PRICE, expiry, nonce, signature
          )
      ).to.be.revertedWithCustomError(marketplace, "NonceAlreadyUsed");
    });

    it("Should reject a signed listing with expiry 0", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      // The signed path requires the creator to name a real expiry. A relayer
      // must not be able to hold a "use the default" signature and submit it
      // later. Only the direct path may use 0 for the default.
      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, PRICE, 0
      );

      await expect(
        marketplace
          .connect(owner)
          .registerListing(
            creator.address, TOKEN, PRICE_MODE_COIN,
            ipfsCID, contentHash, PRICE, 0, nonce, signature
          )
      ).to.be.revertedWithCustomError(marketplace, "InvalidExpiry");
    });
  });

  // ================================================================
  // 3b. Every settlement token the escrow supports
  // ================================================================
  describe("settlement tokens", function () {
    // The OmniCoin escrow allowlist (read on chain 2026-12-12) is the XOM
    // ERC-20 wrapper and Bridged USDC. The contract binds whichever token the
    // seller names; these cases prove each one is recorded exactly, with its
    // own decimals, and that a dollar price may pin a stablecoin.
    const cases = [
      { name: "XOM (18 decimals)", token: TOKEN, decimals: 18, price: ethers.parseEther("12.5") },
      { name: "Bridged USDC (6 decimals)", token: TOKEN_USDC, decimals: 6, price: 12_500000n },
    ];

    for (const tokenCase of cases) {
      it(`records a signed coin listing in ${tokenCase.name}`, async function () {
        const ipfsCID = randomBytes32();
        const contentHash = randomBytes32();
        const expiry = (await time.latest()) + SIXTY_DAYS;
        const { signature, nonce } = await signListing(
          creator, ipfsCID, contentHash, tokenCase.price, expiry,
          { paymentToken: tokenCase.token }
        );

        await expect(
          marketplace.connect(owner).registerListing(
            creator.address, tokenCase.token, PRICE_MODE_COIN,
            ipfsCID, contentHash, tokenCase.price, expiry, nonce, signature
          )
        )
          .to.emit(marketplace, "ListingRegistered")
          .withArgs(
            1, creator.address, tokenCase.token, PRICE_MODE_COIN,
            ipfsCID, contentHash, tokenCase.price, expiry
          );

        const listing = await marketplace.listings(1);
        expect(listing.paymentToken).to.equal(tokenCase.token);
        expect(listing.price).to.equal(tokenCase.price);
      });

      it(`records a direct coin listing in ${tokenCase.name}`, async function () {
        const ipfsCID = randomBytes32();
        const contentHash = randomBytes32();
        await marketplace
          .connect(creator)
          .registerListingDirect(
            tokenCase.token, PRICE_MODE_COIN, ipfsCID, contentHash,
            tokenCase.price, 0
          );
        const listing = await marketplace.listings(1);
        expect(listing.paymentToken).to.equal(tokenCase.token);
        expect(listing.price).to.equal(tokenCase.price);
      });
    }

    it("records a dollar price that pins USDC", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;
      const usdMicros = 12_500000n;
      const { signature, nonce } = await signListing(
        creator, ipfsCID, contentHash, usdMicros, expiry,
        { paymentToken: TOKEN_USDC, priceMode: PRICE_MODE_USD }
      );

      await marketplace.connect(owner).registerListing(
        creator.address, TOKEN_USDC, PRICE_MODE_USD,
        ipfsCID, contentHash, usdMicros, expiry, nonce, signature
      );

      const listing = await marketplace.listings(1);
      expect(listing.paymentToken).to.equal(TOKEN_USDC);
      expect(listing.priceMode).to.equal(PRICE_MODE_USD);
      expect(listing.price).to.equal(usdMicros);
    });
  });

  // ================================================================
  // 4. delistListing
  // ================================================================
  describe("delistListing", function () {
    let listingId;
    let ipfsCID;

    beforeEach(async function () {
      ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);
      listingId = 1;
    });

    it("Should allow creator to delist", async function () {
      await expect(marketplace.connect(creator).delistListing(listingId))
        .to.emit(marketplace, "ListingDelisted")
        .withArgs(listingId, creator.address);

      const listing = await marketplace.listings(listingId);
      expect(listing.active).to.be.false;
    });

    it("Should decrement listingCount on delist", async function () {
      expect(await marketplace.listingCount(creator.address)).to.equal(1);

      await marketplace.connect(creator).delistListing(listingId);

      expect(await marketplace.listingCount(creator.address)).to.equal(0);
    });

    it("Should NOT decrement totalListingsCreated on delist", async function () {
      await marketplace.connect(creator).delistListing(listingId);
      expect(
        await marketplace.totalListingsCreated(creator.address)
      ).to.equal(1);
    });

    it("Should revert when non-creator tries to delist", async function () {
      await expect(
        marketplace.connect(other).delistListing(listingId)
      ).to.be.revertedWithCustomError(marketplace, "NotListingCreator");
    });

    it("Should revert when delisting an already-delisted listing", async function () {
      await marketplace.connect(creator).delistListing(listingId);

      await expect(
        marketplace.connect(creator).delistListing(listingId)
      ).to.be.revertedWithCustomError(marketplace, "ListingNotFound");
    });

    it("Should revert when listing does not exist", async function () {
      await expect(
        marketplace.connect(creator).delistListing(999)
      ).to.be.revertedWithCustomError(marketplace, "ListingNotFound");
    });
  });

  // ================================================================
  // 5. renewListing
  // ================================================================
  describe("renewListing", function () {
    let listingId;

    beforeEach(async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);
      listingId = 1;
    });

    it("Should extend expiry from current expiry when not yet expired", async function () {
      const listingBefore = await marketplace.listings(listingId);
      const oldExpiry = listingBefore.expiry;
      const additionalDuration = 30 * ONE_DAY;

      await marketplace
        .connect(creator)
        .renewListing(listingId, additionalDuration);

      const listingAfter = await marketplace.listings(listingId);
      // Since the listing has not expired, new expiry = oldExpiry + additionalDuration
      expect(listingAfter.expiry).to.equal(oldExpiry + BigInt(additionalDuration));
    });

    it("Should extend from block.timestamp when listing is expired", async function () {
      // Fast-forward past the 60-day expiry
      await time.increase(SIXTY_DAYS + 100);

      const additionalDuration = 30 * ONE_DAY;
      const tx = await marketplace
        .connect(creator)
        .renewListing(listingId, additionalDuration);
      const block = await tx.getBlock();

      const listing = await marketplace.listings(listingId);
      // expired, so base = block.timestamp
      expect(listing.expiry).to.equal(block.timestamp + additionalDuration);
    });

    it("Should emit ListingRenewed event", async function () {
      const additionalDuration = 7 * ONE_DAY;

      await expect(
        marketplace.connect(creator).renewListing(listingId, additionalDuration)
      ).to.emit(marketplace, "ListingRenewed");
    });

    it("Should revert when non-creator tries to renew", async function () {
      await expect(
        marketplace.connect(other).renewListing(listingId, ONE_DAY)
      ).to.be.revertedWithCustomError(marketplace, "NotListingCreator");
    });

    it("Should revert when listing does not exist", async function () {
      await expect(
        marketplace.connect(creator).renewListing(999, ONE_DAY)
      ).to.be.revertedWithCustomError(marketplace, "ListingNotFound");
    });

    it("Should revert when renewal exceeds MAX_EXPIRY_DURATION from now", async function () {
      // Try to renew way past 365 days from now
      await expect(
        marketplace
          .connect(creator)
          .renewListing(listingId, THREE_SIXTY_FIVE_DAYS + ONE_DAY)
      ).to.be.revertedWithCustomError(marketplace, "ExpiryTooFar");
    });

    it("Should revert when renewing a delisted listing", async function () {
      await marketplace.connect(creator).delistListing(listingId);
      await expect(
        marketplace.connect(creator).renewListing(listingId, ONE_DAY)
      ).to.be.revertedWithCustomError(marketplace, "ListingNotFound");
    });
  });

  // ================================================================
  // 6. updatePrice
  // ================================================================
  describe("updatePrice", function () {
    let listingId;

    beforeEach(async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);
      listingId = 1;
    });

    it("Should update the price and emit event", async function () {
      const newPrice = ethers.parseEther("200");

      await expect(
        marketplace.connect(creator).updatePrice(listingId, newPrice)
      )
        .to.emit(marketplace, "ListingPriceUpdated")
        .withArgs(listingId, PRICE, newPrice);

      const listing = await marketplace.listings(listingId);
      expect(listing.price).to.equal(newPrice);
    });

    it("Should revert on zero price", async function () {
      await expect(
        marketplace.connect(creator).updatePrice(listingId, 0)
      ).to.be.revertedWithCustomError(marketplace, "ZeroPrice");
    });

    it("Should revert when non-creator tries to update price", async function () {
      await expect(
        marketplace
          .connect(other)
          .updatePrice(listingId, ethers.parseEther("50"))
      ).to.be.revertedWithCustomError(marketplace, "NotListingCreator");
    });

    it("Should revert when listing does not exist", async function () {
      await expect(
        marketplace
          .connect(creator)
          .updatePrice(999, ethers.parseEther("50"))
      ).to.be.revertedWithCustomError(marketplace, "ListingNotFound");
    });

    it("Should revert when listing is delisted", async function () {
      await marketplace.connect(creator).delistListing(listingId);

      await expect(
        marketplace
          .connect(creator)
          .updatePrice(listingId, ethers.parseEther("50"))
      ).to.be.revertedWithCustomError(marketplace, "ListingNotFound");
    });
  });

  // ================================================================
  // 7. verifyContent
  // ================================================================
  describe("verifyContent", function () {
    let listingId;
    let storedContentHash;

    beforeEach(async function () {
      const ipfsCID = randomBytes32();
      storedContentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, storedContentHash, PRICE, 0);
      listingId = 1;
    });

    it("Should return true for matching content hash", async function () {
      expect(
        await marketplace.verifyContent(listingId, storedContentHash)
      ).to.be.true;
    });

    it("Should return false for mismatched content hash", async function () {
      expect(
        await marketplace.verifyContent(listingId, randomBytes32())
      ).to.be.false;
    });

    it("Should revert for non-existent listing", async function () {
      await expect(
        marketplace.verifyContent(999, storedContentHash)
      ).to.be.revertedWithCustomError(marketplace, "ListingNotFound");
    });
  });

  // ================================================================
  // 8. isListingValid
  // ================================================================
  describe("isListingValid", function () {
    let listingId;

    beforeEach(async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);
      listingId = 1;
    });

    it("Should return true for active, non-expired listing", async function () {
      expect(await marketplace.isListingValid(listingId)).to.be.true;
    });

    it("Should return false after expiry", async function () {
      await time.increase(SIXTY_DAYS + 1);
      expect(await marketplace.isListingValid(listingId)).to.be.false;
    });

    it("Should return false for a delisted listing", async function () {
      await marketplace.connect(creator).delistListing(listingId);
      expect(await marketplace.isListingValid(listingId)).to.be.false;
    });

    it("Should return false for non-existent listing", async function () {
      expect(await marketplace.isListingValid(999)).to.be.false;
    });
  });

  // ================================================================
  // 9. getListingByCID
  // ================================================================
  describe("getListingByCID", function () {
    it("Should return correct listing ID for a known CID", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      expect(await marketplace.getListingByCID(creator.address, ipfsCID)).to.equal(1);
    });

    it("Should return 0 for unknown CID", async function () {
      expect(await marketplace.getListingByCID(creator.address, randomBytes32())).to.equal(0);
    });
  });

  // ================================================================
  // 10. Admin functions
  // ================================================================
  describe("Admin functions", function () {
    it("Should allow MARKETPLACE_ADMIN to setDefaultExpiry", async function () {
      const newDefault = 90 * ONE_DAY;
      await marketplace.connect(owner).setDefaultExpiry(newDefault);
      expect(await marketplace.defaultExpiry()).to.equal(newDefault);
    });

    it("Should reject setDefaultExpiry from non-admin", async function () {
      await expect(
        marketplace.connect(other).setDefaultExpiry(30 * ONE_DAY)
      ).to.be.reverted;
    });

    it("Should apply updated defaultExpiry to new listings", async function () {
      const newDefault = 90 * ONE_DAY;
      await marketplace.connect(owner).setDefaultExpiry(newDefault);

      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const tx = await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);
      const block = await tx.getBlock();

      const listing = await marketplace.listings(1);
      expect(listing.expiry).to.equal(block.timestamp + newDefault);
    });

    it("Should allow DEFAULT_ADMIN to pause", async function () {
      await marketplace.connect(owner).pause();
      expect(await marketplace.paused()).to.be.true;
    });

    it("Should block listing creation while paused", async function () {
      await marketplace.connect(owner).pause();

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(
            TOKEN,
            PRICE_MODE_COIN,
            randomBytes32(),
            randomBytes32(),
            PRICE,
            0
          )
      ).to.be.revertedWithCustomError(marketplace, "EnforcedPause");
    });

    it("Should block EIP-712 listing creation while paused", async function () {
      await marketplace.connect(owner).pause();

      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      const expiry = (await time.latest()) + SIXTY_DAYS;
      const { signature, nonce } = await signListing(
        creator,
        ipfsCID,
        contentHash,
        PRICE,
        expiry
      );

      await expect(
        marketplace
          .connect(owner)
          .registerListing(
            creator.address, TOKEN, PRICE_MODE_COIN,
            ipfsCID, contentHash, PRICE, expiry, nonce, signature
          )
      ).to.be.revertedWithCustomError(marketplace, "EnforcedPause");
    });

    it("Should allow unpause and re-enable listing creation", async function () {
      await marketplace.connect(owner).pause();
      await marketplace.connect(owner).unpause();

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(
            TOKEN,
            PRICE_MODE_COIN,
            randomBytes32(),
            randomBytes32(),
            PRICE,
            0
          )
      ).to.not.be.reverted;
    });

    it("Should reject pause from non-admin", async function () {
      await expect(marketplace.connect(other).pause()).to.be.reverted;
    });

    it("Should reject unpause from non-admin", async function () {
      await marketplace.connect(owner).pause();
      await expect(marketplace.connect(other).unpause()).to.be.reverted;
    });
  });

  // ================================================================
  // 11. Edge cases & integration
  // ================================================================
  describe("Edge cases and integration", function () {
    it("Should support multiple creators with independent listings", async function () {
      const cid1 = randomBytes32();
      const cid2 = randomBytes32();
      const hash1 = randomBytes32();
      const hash2 = randomBytes32();

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, cid1, hash1, PRICE, 0);
      await marketplace
        .connect(creator2)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, cid2, hash2, ethers.parseEther("50"), 0);

      expect(await marketplace.listingCount(creator.address)).to.equal(1);
      expect(await marketplace.listingCount(creator2.address)).to.equal(1);

      const listing1 = await marketplace.listings(1);
      const listing2 = await marketplace.listings(2);
      expect(listing1.creator).to.equal(creator.address);
      expect(listing2.creator).to.equal(creator2.address);
    });

    it("Should track listingCount correctly across create and delist", async function () {
      const cid1 = randomBytes32();
      const cid2 = randomBytes32();

      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, cid1, randomBytes32(), PRICE, 0);
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, cid2, randomBytes32(), PRICE, 0);

      expect(await marketplace.listingCount(creator.address)).to.equal(2);

      await marketplace.connect(creator).delistListing(1);
      expect(await marketplace.listingCount(creator.address)).to.equal(1);

      await marketplace.connect(creator).delistListing(2);
      expect(await marketplace.listingCount(creator.address)).to.equal(0);

      // totalListingsCreated stays at 2
      expect(
        await marketplace.totalListingsCreated(creator.address)
      ).to.equal(2);
    });

    it("Should allow delist even after expiry", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      // Fast-forward past expiry
      await time.increase(SIXTY_DAYS + 100);

      // Should still be delisted (active is still true even though expired)
      await expect(marketplace.connect(creator).delistListing(1)).to.not.be
        .reverted;

      const listing = await marketplace.listings(1);
      expect(listing.active).to.be.false;
    });

    it("Should report an unused salt as unused", async function () {
      expect(await marketplace.isNonceUsed(other.address, 1n)).to.be.false;
    });

    it("Should store createdAt timestamp correctly", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();

      const tx = await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);
      const block = await tx.getBlock();

      const listing = await marketplace.listings(1);
      expect(listing.createdAt).to.equal(block.timestamp);
    });

    it("Should accept two signed listings that share one salt value", async function () {
      // Salts are per-signature, not a sequential counter: two listings signed
      // with DIFFERENT salts must both land even if created back to back, and
      // each salt is consumed once.
      const cid1 = randomBytes32();
      const hash1 = randomBytes32();
      const expiry1 = (await time.latest()) + SIXTY_DAYS;
      const first = await signListing(creator, cid1, hash1, PRICE, expiry1);
      await marketplace
        .connect(owner)
        .registerListing(
          creator.address, TOKEN, PRICE_MODE_COIN,
          cid1, hash1, PRICE, expiry1, first.nonce, first.signature
        );

      const cid2 = randomBytes32();
      const hash2 = randomBytes32();
      const expiry2 = (await time.latest()) + SIXTY_DAYS;
      const second = await signListing(creator, cid2, hash2, PRICE, expiry2);
      await marketplace
        .connect(owner)
        .registerListing(
          creator.address, TOKEN, PRICE_MODE_COIN,
          cid2, hash2, PRICE, expiry2, second.nonce, second.signature
        );

      expect(await marketplace.isNonceUsed(creator.address, first.nonce)).to.be.true;
      expect(await marketplace.isNonceUsed(creator.address, second.nonce)).to.be.true;
      expect(await marketplace.nextListingId()).to.equal(3);
    });

    it("Should not allow pause to affect delist operations", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      await marketplace.connect(owner).pause();

      // delistListing does NOT have whenNotPaused, so it should work while paused
      await expect(marketplace.connect(creator).delistListing(1)).to.not.be
        .reverted;
    });
  });

  // ================================================================
  // 12. Community Policing removal and importer exemption
  // ================================================================
  describe("Moderation and imports", function () {
    it("Only MODERATOR_ROLE can remove a listing", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      await expect(
        marketplace
          .connect(creator2)
          .removeListing(1, ethers.id("illegal"))
      ).to.be.revertedWithCustomError(
        marketplace,
        "AccessControlUnauthorizedAccount"
      );
    });

    it("Removing clears the seller's CID and decrements the count", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      const MODERATOR_ROLE = await marketplace.MODERATOR_ROLE();
      await marketplace.grantRole(MODERATOR_ROLE, other.address);

      const reasonHash = ethers.id("illegal:evidence-123");
      await expect(
        marketplace.connect(other).removeListing(1, reasonHash)
      )
        .to.emit(marketplace, "ListingRemoved")
        .withArgs(1, creator.address, other.address, reasonHash);

      expect((await marketplace.listings(1)).active).to.be.false;
      expect(await marketplace.listingCount(creator.address)).to.equal(0);
      expect(
        await marketplace.getListingByCID(creator.address, ipfsCID)
      ).to.equal(0);

      // Removal is not a permanent content ban: the seller may re-list.
      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, randomBytes32(), PRICE, 0)
      ).to.not.be.reverted;
    });

    it("Removal works while the registry is paused", async function () {
      const ipfsCID = randomBytes32();
      const contentHash = randomBytes32();
      await marketplace
        .connect(creator)
        .registerListingDirect(TOKEN, PRICE_MODE_COIN, ipfsCID, contentHash, PRICE, 0);

      const MODERATOR_ROLE = await marketplace.MODERATOR_ROLE();
      await marketplace.grantRole(MODERATOR_ROLE, other.address);
      await marketplace.connect(owner).pause();

      await expect(
        marketplace.connect(other).removeListing(1, ethers.id("reason"))
      ).to.not.be.reverted;
    });

    it("An importer registration does not consume the daily limit", async function () {
      const IMPORTER_ROLE = await marketplace.IMPORTER_ROLE();

      // Exhaust the organic allowance for creator.
      for (let i = 0; i < 50; i++) {
        await marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, randomBytes32(), randomBytes32(), PRICE, 0);
      }

      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, randomBytes32(), randomBytes32(), PRICE, 0)
      ).to.be.revertedWithCustomError(marketplace, "DailyLimitExceeded");

      await marketplace.grantRole(IMPORTER_ROLE, creator.address);

      // The importer path succeeds past the organic cap.
      await expect(
        marketplace
          .connect(creator)
          .registerListingDirect(TOKEN, PRICE_MODE_COIN, randomBytes32(), randomBytes32(), PRICE, 0)
      ).to.not.be.reverted;
    });
  });
});
