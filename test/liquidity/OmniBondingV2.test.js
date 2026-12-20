const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

describe("OmniBondingV2", function () {
  const INITIAL_PRICE = 5n * 10n ** 13n; // $0.00005 (live market reference scale)
  const DISCOUNT_BPS = 1_000n; // 10%
  const VESTING_PERIOD = 7n * 86_400n;
  const DAILY_CAPACITY = 10_000n * 10n ** 6n; // 10,000 USDC
  const SELLER_DEPOSIT = ethers.parseEther("10000000"); // 10M XOM
  const BASIS_POINTS = 10_000n;

  async function deployFixture() {
    const [owner, treasury, seller, seller2, alice, bob, attacker] =
      await ethers.getSigners();

    const XOM = await ethers.getContractFactory("ERC20Mock");
    const xom = await XOM.deploy("OmniCoin", "XOM");
    await xom.waitForDeployment();

    const USDC = await ethers.getContractFactory("ERC20MockDecimals");
    const usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    const DAI = await ethers.getContractFactory("ERC20Mock");
    const dai = await DAI.deploy("Dai Stablecoin", "DAI");
    await dai.waitForDeployment();

    const Bonding = await ethers.getContractFactory("OmniBondingV2");
    const bonding = await Bonding.deploy(
      await xom.getAddress(),
      treasury.address,
      INITIAL_PRICE,
      ethers.ZeroAddress
    );
    await bonding.waitForDeployment();

    // Fund seller with XOM and have the seller deposit inventory.
    await xom.connect(owner).transfer(seller.address, SELLER_DEPOSIT);
    await xom.connect(seller).approve(await bonding.getAddress(), SELLER_DEPOSIT);
    await bonding.connect(owner).addSeller(seller.address, seller.address);
    await bonding.connect(seller).depositXom(SELLER_DEPOSIT);
    await bonding.connect(owner).setActiveSeller(seller.address);
    await bonding.connect(owner).addBondAsset(
      await usdc.getAddress(),
      6,
      DISCOUNT_BPS,
      VESTING_PERIOD,
      DAILY_CAPACITY
    );

    await usdc.mint(alice.address, 1_000_000n * 10n ** 6n);
    await usdc.mint(bob.address, 1_000_000n * 10n ** 6n);
    await dai.mint(alice.address, ethers.parseEther("1000000"));

    return { bonding, xom, usdc, dai, owner, treasury, seller, seller2, alice, bob, attacker };
  }

  async function deployWithBondFixture() {
    const f = await deployFixture();
    const amount = 100n * 10n ** 6n; // 100 USDC
    const usdcAddr = await f.usdc.getAddress();
    await f.usdc.connect(f.alice).approve(await f.bonding.getAddress(), amount);
    await f.bonding.connect(f.alice).bond(usdcAddr, amount);
    return { ...f, amount };
  }

  describe("Constructor", function () {
    it("sets XOM, treasury, initial price, owner and timestamp", async function () {
      const { bonding, xom, treasury, owner } = await loadFixture(deployFixture);
      expect(await bonding.XOM()).to.equal(await xom.getAddress());
      expect(await bonding.treasury()).to.equal(treasury.address);
      expect(await bonding.fixedXomPrice()).to.equal(INITIAL_PRICE);
      expect(await bonding.owner()).to.equal(owner.address);
      expect(await bonding.lastPriceUpdateTime()).to.be.gt(0n);
    });

    it("rejects zero addresses and out-of-bounds initial price", async function () {
      const [, treasury] = await ethers.getSigners();
      const XOM = await ethers.getContractFactory("ERC20Mock");
      const xom = await XOM.deploy("OmniCoin", "XOM");
      const Bonding = await ethers.getContractFactory("OmniBondingV2");
      await expect(
        Bonding.deploy(ethers.ZeroAddress, treasury.address, INITIAL_PRICE, ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(Bonding, "InvalidParameters");
      await expect(
        Bonding.deploy(await xom.getAddress(), ethers.ZeroAddress, INITIAL_PRICE, ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(Bonding, "InvalidParameters");
      const min = await Bonding.deploy(await xom.getAddress(), treasury.address, 1n, ethers.ZeroAddress).catch(() => null);
      expect(min).to.equal(null);
      await expect(
        Bonding.deploy(await xom.getAddress(), treasury.address, 1n, ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(Bonding, "PriceOutOfBounds");
    });

    it("accepts an initial price below the old $0.0001 floor", async function () {
      const [, treasury] = await ethers.getSigners();
      const XOM = await ethers.getContractFactory("ERC20Mock");
      const xom = await XOM.deploy("OmniCoin", "XOM");
      const Bonding = await ethers.getContractFactory("OmniBondingV2");
      const bonding = await Bonding.deploy(
        await xom.getAddress(),
        treasury.address,
        INITIAL_PRICE,
        ethers.ZeroAddress
      );
      expect(await bonding.fixedXomPrice()).to.equal(INITIAL_PRICE);
    });
  });

  describe("Assets and terms", function () {
    it("adds an asset and enforces bounds", async function () {
      const { bonding, usdc, dai, owner, xom } = await loadFixture(deployFixture);
      await expect(
        bonding.connect(owner).addBondAsset(await usdc.getAddress(), 6, 100, 86_400, 1n)
      ).to.be.revertedWithCustomError(bonding, "AssetAlreadyAdded");
      await expect(
        bonding.connect(owner).addBondAsset(ethers.ZeroAddress, 6, 1_000, 86_400, 1n)
      ).to.be.revertedWithCustomError(bonding, "InvalidBondAsset");
      await expect(
        bonding.connect(owner).addBondAsset(await xom.getAddress(), 18, 1_000, 86_400, 1n)
      ).to.be.revertedWithCustomError(bonding, "InvalidBondAsset");
      await expect(
        bonding.connect(owner).addBondAsset(await dai.getAddress(), 18, 499, 86_400, 1n)
      ).to.be.revertedWithCustomError(bonding, "InvalidDiscount");
      await expect(
        bonding.connect(owner).addBondAsset(await dai.getAddress(), 18, 1_000, 60, 1n)
      ).to.be.revertedWithCustomError(bonding, "InvalidVestingPeriod");
    });

    it("lets only the owner update terms, enable/disable and treasury", async function () {
      const { bonding, usdc, owner, attacker } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();
      const terms = await bonding.getBondTerms(usdcAddr);
      expect(terms[0]).to.equal(true);
      expect(terms[1]).to.equal(DISCOUNT_BPS);
      expect(terms[2]).to.equal(VESTING_PERIOD);
      expect(terms[3]).to.equal(DAILY_CAPACITY);

      await expect(
        bonding.connect(attacker).updateBondTerms(usdcAddr, 500, 86_400, 1n)
      ).to.be.revertedWithCustomError(bonding, "OwnableUnauthorizedAccount");
      await bonding.connect(owner).updateBondTerms(usdcAddr, 500, 86_400, 1n);
      expect((await bonding.getBondTerms(usdcAddr))[1]).to.equal(500n);

      await bonding.connect(owner).setBondAssetEnabled(usdcAddr, false);
      expect((await bonding.getBondTerms(usdcAddr))[0]).to.equal(false);
      await bonding.connect(owner).setBondAssetEnabled(usdcAddr, true);

      await expect(
        bonding.connect(owner).setTreasury(ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(bonding, "InvalidParameters");
      await bonding.connect(owner).setTreasury(await attacker.getAddress());
      expect(await bonding.treasury()).to.equal(attacker.address);
    });
  });

  describe("Sellers", function () {
    it("adds, deposits, activates and lets the seller withdraw available XOM", async function () {
      const { bonding, xom, owner, seller, seller2, attacker } = await loadFixture(deployFixture);
      expect(await bonding.activeSeller()).to.equal(seller.address);
      expect(await bonding.getSellerCount()).to.equal(1n);
      expect((await bonding.getSellerInfo(seller.address)).xomAvailable).to.equal(SELLER_DEPOSIT);

      await bonding.connect(owner).addSeller(seller2.address, seller2.address);
      await expect(
        bonding.connect(owner).addSeller(seller2.address, seller2.address)
      ).to.be.revertedWithCustomError(bonding, "SellerAlreadyExists");
      await expect(
        bonding.connect(attacker).addSeller(attacker.address, attacker.address)
      ).to.be.revertedWithCustomError(bonding, "OwnableUnauthorizedAccount");

      const before = await xom.balanceOf(seller.address);
      await bonding.connect(seller).withdrawSellerXom(123n);
      expect(await xom.balanceOf(seller.address)).to.equal(before + 123n);
      expect((await bonding.getSellerInfo(seller.address)).xomAvailable).to.equal(
        SELLER_DEPOSIT - 123n
      );

      await expect(
        bonding.connect(seller2).withdrawSellerXom(1n)
      ).to.be.revertedWithCustomError(bonding, "InsufficientSellerXom");
      await expect(
        bonding.connect(owner).setActiveSeller(seller2.address)
      ).to.be.revertedWithCustomError(bonding, "InsufficientSellerXom");
      await expect(
        bonding.connect(seller).depositXom(ethers.parseEther("1"))
      ).to.be.reverted;
    });

    it("allows only the owner to add, update or substitute sellers", async function () {
      const { bonding, owner, seller, seller2, attacker } = await loadFixture(deployFixture);
      await expect(
        bonding.connect(attacker).addSeller(seller2.address, seller.address)
      ).to.be.revertedWithCustomError(bonding, "OwnableUnauthorizedAccount");
      await bonding.connect(owner).addSeller(seller2.address, seller.address);
      await expect(
        bonding.connect(attacker).updateSellerPayout(seller2.address, attacker.address)
      ).to.be.revertedWithCustomError(bonding, "OwnableUnauthorizedAccount");
      await bonding.connect(owner).updateSellerPayout(seller2.address, attacker.address);
      expect((await bonding.getSellerInfo(seller2.address)).payout).to.equal(attacker.address);
      await expect(
        bonding.connect(attacker).substituteSeller(seller.address, attacker.address, attacker.address)
      ).to.be.revertedWithCustomError(bonding, "OwnableUnauthorizedAccount");
      await expect(
        bonding.connect(owner).updateSellerPayout(seller2.address, ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(bonding, "InvalidParameters");
      await expect(
        bonding.connect(owner).updateSellerPayout(seller2.address, await bonding.getAddress())
      ).to.be.revertedWithCustomError(bonding, "InvalidParameters");
    });

    it("lets a seller freeze its own sales without affecting claims", async function () {
      const { bonding, usdc, xom, seller, alice } = await loadFixture(deployWithBondFixture);
      const usdcAddr = await usdc.getAddress();
      await expect(
        bonding.connect(alice).setSellerPaused(true)
      ).to.be.revertedWithCustomError(bonding, "NotSeller");
      await bonding.connect(seller).setSellerPaused(true);
      await usdc.connect(alice).approve(await bonding.getAddress(), 1_000n * 10n ** 6n);
      await expect(
        bonding.connect((await ethers.getSigners())[5]).bond(usdcAddr, 1_000n * 10n ** 6n)
      ).to.be.revertedWithCustomError(bonding, "SellerPaused");
      await time.increase(Number(VESTING_PERIOD) + 1);
      const before = await xom.balanceOf(alice.address);
      await bonding.connect(alice).claim(usdcAddr);
      expect(await xom.balanceOf(alice.address)).to.be.gt(before);
    });

    it("credits migrated XOM only up to the contract balance", async function () {
      const { bonding, xom, owner, seller, attacker, treasury } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("5000000");
      await xom.connect(owner).transfer(await bonding.getAddress(), amount);
      await expect(
        bonding.connect(attacker).creditSellerXom(seller.address, amount)
      ).to.be.revertedWithCustomError(bonding, "OwnableUnauthorizedAccount");
      const before = (await bonding.getSellerInfo(seller.address)).xomAvailable;
      await bonding.connect(owner).creditSellerXom(seller.address, amount);
      expect((await bonding.getSellerInfo(seller.address)).xomAvailable).to.equal(before + amount);
      await expect(
        bonding.connect(owner).creditSellerXom(seller.address, ethers.parseEther("1"))
      ).to.be.revertedWithCustomError(bonding, "InsufficientContractBalance");
      expect(await bonding.treasury()).to.equal(treasury.address);
    });
  });

  describe("Price updates and staleness", function () {
    it("allows the owner and an authorized updater within bounds/cooldown", async function () {
      const { bonding, owner, attacker } = await loadFixture(deployFixture);
      const next = (INITIAL_PRICE * 105n) / 100n;
      await expect(
        bonding.connect(attacker).setXomPrice(next)
      ).to.be.revertedWithCustomError(bonding, "InvalidParameters");
      await time.increase(301);
      await bonding.connect(owner).setXomPrice(next);
      expect(await bonding.fixedXomPrice()).to.equal(next);

      await expect(
        bonding.connect(owner).setXomPrice(next)
      ).to.be.revertedWithCustomError(bonding, "PriceCooldownActive");
      await time.increase(301);
      await expect(
        bonding.connect(owner).setXomPrice(next * 2n)
      ).to.be.revertedWithCustomError(bonding, "PriceChangeExceedsLimit");
      await expect(
        bonding.connect(owner).setXomPrice((await bonding.priceFloor()) - 1n)
      ).to.be.revertedWithCustomError(bonding, "PriceOutsideBounds");

      await bonding.connect(owner).setPriceUpdater(attacker.address, true);
      await time.increase(301);
      const up = (next * 102n) / 100n;
      await bonding.connect(attacker).setXomPrice(up);
      expect(await bonding.fixedXomPrice()).to.equal(up);
    });

    it("fails bonds closed when the stored price is stale and resumes after an update", async function () {
      const { bonding, usdc, alice } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();
      await time.increase(2 * 3600 + 1);
      await usdc.connect(alice).approve(await bonding.getAddress(), 1_000n);
      await expect(
        bonding.connect(alice).bond(usdcAddr, 1_000n)
      ).to.be.revertedWithCustomError(bonding, "PriceStale");

      const bondingOwner = (await ethers.getSigners())[0];
      await bonding.connect(bondingOwner).setXomPrice(
        (await bonding.fixedXomPrice()) * 101n / 100n
      );
      await bonding.connect(alice).bond(usdcAddr, 1_000n);
    });

    it("caps downward moves to one 10% step every 6 hours while upward moves stay fast", async function () {
      const { bonding, owner } = await loadFixture(deployFixture);
      const down = (INITIAL_PRICE * 95n) / 100n;
      expect(await bonding.priceFloor()).to.equal(INITIAL_PRICE / 5n);
      expect(await bonding.priceCeiling()).to.equal(INITIAL_PRICE * 20n);
      await bonding.connect(owner).setPriceBounds(INITIAL_PRICE / 2n, INITIAL_PRICE * 2n);
      expect(await bonding.priceFloor()).to.equal(INITIAL_PRICE / 2n);
      await expect(
        bonding.connect(owner).setPriceBounds(INITIAL_PRICE * 2n, INITIAL_PRICE / 2n)
      ).to.be.revertedWithCustomError(bonding, "InvalidParameters");
      await time.increase(301);
      await expect(
        bonding.connect(owner).setXomPrice(down)
      ).to.be.revertedWithCustomError(bonding, "PriceCooldownActive");
      await time.increase(6 * 3600);
      await bonding.connect(owner).setXomPrice(down);
      expect(await bonding.fixedXomPrice()).to.equal(down);
      await expect(
        bonding.connect(owner).setXomPrice((down * 95n) / 100n)
      ).to.be.revertedWithCustomError(bonding, "PriceCooldownActive");
      await time.increase(301);
      const up = (down * 103n) / 100n;
      await bonding.connect(owner).setXomPrice(up);
      expect(await bonding.fixedXomPrice()).to.equal(up);
    });
  });

  describe("Bonding and claiming", function () {
    it("sells discounted XOM, pays USDC to the seller, and tracks obligations", async function () {
      const { bonding, xom, usdc, seller, alice, amount } =
        await deployWithBondFixture();
      const usdcAddr = await usdc.getAddress();
      const expectedXom =
        (amount * 10n ** 12n * 10n ** 18n) /
        ((INITIAL_PRICE * (BASIS_POINTS - DISCOUNT_BPS)) / BASIS_POINTS);

      expect(await usdc.balanceOf(seller.address)).to.equal(amount);
      const info = await bonding.getBondInfo(alice.address, usdcAddr);
      expect(info[0]).to.equal(expectedXom);
      expect(info[1]).to.equal(0n);
      expect(info[2]).to.equal(0n);
      const sellerInfo = await bonding.getSellerInfo(seller.address);
      expect(sellerInfo.xomAvailable).to.equal(SELLER_DEPOSIT - expectedXom);
      expect(sellerInfo.xomOutstanding).to.equal(expectedXom);
      expect(await bonding.getUserBondSeller(alice.address, usdcAddr)).to.equal(seller.address);
      expect(await bonding.totalXomOutstanding()).to.equal(expectedXom);
      expect(await bonding.totalXomDistributed()).to.equal(expectedXom);
      expect(await bonding.totalValueReceived()).to.equal(100n * 10n ** 18n);
      expect(await xom.balanceOf(await bonding.getAddress())).to.equal(
        await bonding.totalAccountedXom()
      );

      await expect(
        bonding.connect(alice).bond(usdcAddr, 1n)
      ).to.be.revertedWithCustomError(bonding, "ActiveBondExists");
      await expect(
        bonding.connect(alice).bond(usdcAddr, 0n)
      ).to.be.revertedWithCustomError(bonding, "InvalidParameters");
    });

    it("enforces seller inventory, daily capacity, pause and asset enabled", async function () {
      const { bonding, usdc, xom, owner, alice, attacker } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();

      await bonding.connect(owner).setBondAssetEnabled(usdcAddr, false);
      await usdc.connect(alice).approve(await bonding.getAddress(), 100n * 10n ** 6n);
      await expect(
        bonding.connect(alice).bond(usdcAddr, 100n * 10n ** 6n)
      ).to.be.revertedWithCustomError(bonding, "AssetDisabled");
      await bonding.connect(owner).setBondAssetEnabled(usdcAddr, true);

      // Daily cap is 10,000 USDC; asking for more reverts.
      await expect(
        bonding.connect(alice).bond(usdcAddr, DAILY_CAPACITY + 1n)
      ).to.be.revertedWithCustomError(bonding, "DailyCapacityExceeded");

      await bonding.connect(owner).pause();
      await expect(
        bonding.connect(alice).bond(usdcAddr, 100n * 10n ** 6n)
      ).to.be.revertedWithCustomError(bonding, "EnforcedPause");
      await bonding.connect(owner).unpause();

      // Seller with too little inventory.
      await bonding.connect(owner).addSeller(attacker.address, attacker.address);
      await xom.connect(owner).transfer(attacker.address, ethers.parseEther("1"));
      await xom.connect(attacker).approve(await bonding.getAddress(), ethers.parseEther("1"));
      await bonding.connect(attacker).depositXom(ethers.parseEther("1"));
      await bonding.connect(owner).setActiveSeller(attacker.address);
      await expect(
        bonding.connect(alice).bond(usdcAddr, 100n * 10n ** 6n)
      ).to.be.revertedWithCustomError(bonding, "InsufficientSellerXom");
    });

    it("vests linearly, pays claims, decrements seller obligations, and claimAll works", async function () {
      const { bonding, xom, usdc, dai, owner, seller, alice } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();
      const daiAddr = await dai.getAddress();
      await bonding.connect(owner).addBondAsset(
        daiAddr,
        18,
        500,
        VESTING_PERIOD,
        ethers.parseEther("1000000")
      );
      const usdcAmount = 50n * 10n ** 6n;
      await usdc.connect(alice).approve(await bonding.getAddress(), usdcAmount);
      await bonding.connect(alice).bond(usdcAddr, usdcAmount);

      const xomOwed = (await bonding.getBondInfo(alice.address, usdcAddr))[0];
      await expect(
        bonding.connect(alice).claim(daiAddr)
      ).to.be.revertedWithCustomError(bonding, "NoBondToClaim");

      await time.increase(Number(VESTING_PERIOD / 2n));
      const beforeClaim = await xom.balanceOf(alice.address);
      await bonding.connect(alice).claim(usdcAddr);
      const gained = (await xom.balanceOf(alice.address)) - beforeClaim;
      expect(gained).to.be.gt(xomOwed / 4n);
      expect(gained).to.be.lt(xomOwed);

      await time.increase(Number(VESTING_PERIOD));
      const remaining = xomOwed - gained;
      await bonding.connect(alice).claim(usdcAddr);
      expect((await xom.balanceOf(alice.address)) - beforeClaim).to.equal(xomOwed);
      const sellerInfo = await bonding.getSellerInfo(seller.address);
      expect(sellerInfo.xomOutstanding).to.equal(0n);
      expect(await bonding.totalXomOutstanding()).to.equal(0n);
      expect(remaining).to.be.gt(0n);
      expect(await xom.balanceOf(await bonding.getAddress())).to.equal(
        await bonding.totalAccountedXom()
      );

      // Second asset + claimAll on a fresh buyer.
      const { bonding: b2, usdc: u2, dai: d2, alice: a2, owner: o2 } =
        await deployFixture();
      await b2.connect(o2).addBondAsset(await d2.getAddress(), 18, 500, VESTING_PERIOD, ethers.parseEther("1000000"));
      const usdcAddr2 = await u2.getAddress();
      const daiAddr2 = await d2.getAddress();
      await u2.connect(a2).approve(await b2.getAddress(), 10n * 10n ** 6n);
      await d2.connect(a2).approve(await b2.getAddress(), ethers.parseEther("10"));
      await b2.connect(a2).bond(usdcAddr2, 10n * 10n ** 6n);
      await b2.connect(a2).bond(daiAddr2, ethers.parseEther("10"));
      await time.increase(Number(VESTING_PERIOD) + 1);
      await b2.connect(a2).claimAll();
      const owedUsdc = (await b2.getBondInfo(a2.address, usdcAddr2))[2];
      const owedDai = (await b2.getBondInfo(a2.address, daiAddr2))[2];
      expect(owedUsdc).to.equal(0n);
      expect(owedDai).to.equal(0n);
      await expect(b2.connect(a2).claimAll()).to.be.revertedWithCustomError(b2, "NothingToClaim");
    });

    it("keeps old bonds claimable and accounted after a seller substitution", async function () {
      const { bonding, xom, usdc, owner, seller, seller2, alice, bob } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();
      await usdc.connect(alice).approve(await bonding.getAddress(), 100n * 10n ** 6n);
      await bonding.connect(alice).bond(usdcAddr, 100n * 10n ** 6n);
      const aliceOwed = (await bonding.getBondInfo(alice.address, usdcAddr))[0];
      const oldAvailable = (await bonding.getSellerInfo(seller.address)).xomAvailable;

      await bonding.connect(owner).substituteSeller(
        seller.address,
        seller2.address,
        seller2.address
      );
      expect(await bonding.activeSeller()).to.equal(seller2.address);
      expect((await bonding.getSellerInfo(seller.address)).active).to.equal(false);
      expect((await bonding.getSellerInfo(seller.address)).xomAvailable).to.equal(0n);
      expect((await bonding.getSellerInfo(seller.address)).xomOutstanding).to.equal(aliceOwed);
      expect((await bonding.getSellerInfo(seller2.address)).xomAvailable).to.equal(oldAvailable);
      expect(await bonding.getUserBondSeller(alice.address, usdcAddr)).to.equal(seller.address);

      const usdcBefore2 = await usdc.balanceOf(seller2.address);
      await usdc.connect(bob).approve(await bonding.getAddress(), 100n * 10n ** 6n);
      await bonding.connect(bob).bond(usdcAddr, 100n * 10n ** 6n);
      expect((await usdc.balanceOf(seller2.address)) - usdcBefore2).to.equal(100n * 10n ** 6n);
      expect(await bonding.getUserBondSeller(bob.address, usdcAddr)).to.equal(seller2.address);
      expect((await bonding.getSellerInfo(seller.address)).xomOutstanding).to.equal(aliceOwed);

      await time.increase(Number(VESTING_PERIOD) + 1);
      await bonding.connect(alice).claim(usdcAddr);
      expect((await bonding.getSellerInfo(seller.address)).xomOutstanding).to.equal(0n);
      expect((await bonding.getSellerInfo(seller2.address)).xomOutstanding).to.be.gt(0n);
      expect(await xom.balanceOf(await bonding.getAddress())).to.equal(
        await bonding.totalAccountedXom()
      );
    });

    it("claims still work while paused and rescueToken cannot take XOM", async function () {
      const { bonding, xom, usdc, owner, treasury, alice } = await loadFixture(deployWithBondFixture);
      await bonding.connect(owner).pause();
      await time.increase(Number(VESTING_PERIOD) + 1);
      const before = await xom.balanceOf(alice.address);
      await bonding.connect(alice).claim(await usdc.getAddress());
      expect(await xom.balanceOf(alice.address)).to.be.gt(before);

      await expect(
        bonding.connect(owner).rescueToken(await xom.getAddress(), 1n)
      ).to.be.revertedWithCustomError(bonding, "CannotRescueXom");
      const stray = await (await ethers.getContractFactory("ERC20Mock")).deploy("Stray", "STR");
      await stray.waitForDeployment();
      await stray.mint(await bonding.getAddress(), 1000n);
      await bonding.connect(owner).rescueToken(await stray.getAddress(), 1000n);
      expect(await stray.balanceOf(treasury.address)).to.equal(1000n);
    });

    it("uses Ownable2Step and permanently disables renounceOwnership", async function () {
      const { bonding, owner, attacker } = await loadFixture(deployFixture);
      await expect(bonding.connect(owner).renounceOwnership()).to.be.revertedWithCustomError(
        bonding,
        "InvalidParameters"
      );
      await bonding.connect(owner).transferOwnership(attacker.address);
      expect(await bonding.pendingOwner()).to.equal(attacker.address);
      await bonding.connect(attacker).acceptOwnership();
      expect(await bonding.owner()).to.equal(attacker.address);
    });
  });
});
