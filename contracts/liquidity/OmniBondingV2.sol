// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// ══════════════════════════════════════════════════════════════════════
//                    STATUS: SOURCE — NOT YET DEPLOYED
// ══════════════════════════════════════════════════════════════════════
// Replacement for the live OmniBonding at 0xdC6F422d… (fixed $0.004 price,
// single treasury, 6-hour cooldown). This version:
//   - lets a replaceable SELLER deposit XOM and receive the USDC proceeds;
//   - starts at the live market price and follows it through an authorized
//     price updater: 10% max step, 5-minute general cooldown, a 6-hour
//     cooldown on decreases (so a compromised updater cannot crash the price
//     quickly; upward moves still follow the market), a 2-hour staleness
//     fail-closed guard, and a seller self-pause;
//   - keeps the existing user-facing bond/claim ABI and linear vesting;
//   - leaves the old contract's outstanding bonds claimable on the old
//     contract (the old contract is not paused or drained below its
//     outstanding obligations).
//
// Ownership/roles:
//   - owner (Ownable2Step): terms, assets, treasury, pause, roles, oracle.
//     Intended to be the OmniTimelockController after migration.
//   - priceUpdaters: may call setXomPrice() within MAX_PRICE_CHANGE_BPS,
//     MIN/MAX bounds and PRICE_COOLDOWN.
//   - seller admin (add/activate/substitute sellers, payouts) is owner-only
//     (timelock after handover). A seller may pause its own sales instantly.
// ══════════════════════════════════════════════════════════════════════

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from
    "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from
    "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable2Step, Ownable} from
    "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ERC2771Context} from
    "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {Context} from
    "@openzeppelin/contracts/utils/Context.sol";

/**
 * @title OmniBondingV2
 * @notice Discounted XOM bond sales funded by replaceable sellers.
 * @dev A seller deposits XOM into the contract. Buyers pay a stablecoin
 *      (e.g. BridgedUSDC) directly to the active seller's payout address
 *      and receive linearly vesting XOM at the current discounted price.
 *      Each seller's XOM inventory and outstanding obligations are tracked
 *      separately so a seller substitution cannot strand existing bonds.
 */
contract OmniBondingV2 is
    ReentrancyGuard,
    Ownable2Step,
    Pausable,
    ERC2771Context
{
    using SafeERC20 for IERC20;

    // ============ Structs ============

    struct BondTerms {
        IERC20 asset;
        bool enabled;
        uint8 decimals;
        uint256 discountBps;
        uint256 vestingPeriod;
        uint256 dailyCapacity;
        uint256 dailyBonded;
        uint256 lastResetDay;
        uint256 totalXomDistributed;
        uint256 totalAssetReceived;
    }

    struct UserBond {
        uint256 xomOwed;
        uint256 vestingEnd;
        uint256 vestingStart;
        uint256 claimed;
        address seller;
    }

    struct Seller {
        bool exists;
        bool active;
        address payout;
        uint256 xomAvailable;
        uint256 xomOutstanding;
        uint256 totalXomDispensed;
        uint256 totalValueReceived;
    }

    // ============ Constants ============

    uint256 public constant BASIS_POINTS = 10_000;
    uint256 public constant MIN_DISCOUNT_BPS = 500;
    uint256 public constant MAX_DISCOUNT_BPS = 1_500;
    uint256 public constant MIN_VESTING_PERIOD = 1 days;
    uint256 public constant MAX_VESTING_PERIOD = 30 days;
    uint256 public constant MAX_BOND_ASSETS = 50;
    uint256 private constant PRICE_PRECISION = 1e18;

    /// @notice Maximum single price move (10%).
    uint256 public constant MAX_PRICE_CHANGE_BPS = 1_000;
    /// @notice Minimum time between any two price updates.
    uint256 public constant PRICE_COOLDOWN = 5 minutes;
    /// @notice Minimum time between two downward price updates. Downward
    ///         moves can never hurt the seller if the market fell (the bond is
    ///         simply priced above market); upward moves remain fast.
    uint256 public constant DOWNWARD_COOLDOWN = 6 hours;
    /// @notice Maximum age of the stored price before bonds fail closed.
    uint256 public constant PRICE_MAX_AGE = 2 hours;
    /// @notice Price sanity bounds (18 decimals). The old 1e14 floor was above
    ///         the live market price and made repricing impossible.
    uint256 public constant MIN_XOM_PRICE = 1e9;
    uint256 public constant MAX_XOM_PRICE = 100e18;
    /// @notice Maximum XOM per dollar sanity cap.
    uint256 public constant MAX_XOM_PER_DOLLAR = 1_000_000e18;

    // ============ Immutables ============

    IERC20 public immutable XOM;

    // ============ State ============

    address public treasury;
    uint256 public fixedXomPrice;
    uint256 public lastPriceUpdateTime;
    uint256 public lastPriceDecreaseTime;
    /// @notice Operational price band, owner (timelock) adjustable. Bounds the
    ///         loss a compromised price updater could cause between governance
    ///         reviews: defaults to initial/5 .. initial*20.
    uint256 public priceFloor;
    uint256 public priceCeiling;

    mapping(address => bool) public priceUpdaters;
    mapping(address => bool) public sellerPaused;

    mapping(address => BondTerms) public bondTerms;
    mapping(address => mapping(address => UserBond)) public userBonds;
    address[] public bondAssets;

    mapping(address => Seller) public sellers;
    address[] public sellerList;
    address public activeSeller;

    uint256 public totalXomDistributed;
    uint256 public totalValueReceived;
    uint256 public totalXomOutstanding;
    /// @notice Sum of every seller's xomAvailable + xomOutstanding. The
    ///         contract's XOM balance must never fall below this value.
    uint256 public totalAccountedXom;

    // ============ Events ============

    event BondCreated(
        address indexed user,
        address indexed asset,
        uint256 assetAmount,
        uint256 xomOwed,
        uint256 vestingEnd
    );
    event SellerBondCreated(
        address indexed seller,
        address indexed user,
        address indexed asset,
        uint256 xomOwed
    );
    event BondClaimed(
        address indexed user,
        address indexed asset,
        uint256 amount
    );
    event BondTermsUpdated(
        address indexed asset,
        uint256 discountBps,
        uint256 vestingPeriod,
        uint256 dailyCapacity
    );
    event BondAssetAdded(address indexed asset, uint8 indexed decimals);
    event BondAssetEnabledChanged(
        address indexed asset,
        bool indexed enabled
    );
    event XomPriceUpdated(uint256 indexed newPrice);
    event TreasuryUpdated(
        address indexed oldTreasury,
        address indexed newTreasury
    );
    event PriceUpdaterUpdated(address indexed updater, bool allowed);
    event PriceBoundsUpdated(uint256 priceFloor, uint256 priceCeiling);
    event SellerPausedChanged(address indexed seller, bool paused);
    event SellerAdded(address indexed seller, address indexed payout);
    event SellerPayoutUpdated(
        address indexed seller,
        address indexed oldPayout,
        address indexed newPayout
    );
    event SellerActivated(
        address indexed seller, address indexed previousSeller
    );
    event SellerSubstituted(
        address indexed oldSeller,
        address indexed newSeller,
        uint256 movedXom,
        address indexed newPayout
    );
    event SellerXomCredited(address indexed seller, uint256 amount);
    event SellerXomWithdrawn(
        address indexed seller, address indexed to, uint256 amount
    );
    event XomDeposited(address indexed depositor, uint256 amount);
    event TokenRescued(
        address indexed token,
        uint256 amount,
        address indexed recipient
    );

    // ============ Errors ============

    error AssetNotSupported();
    error AssetDisabled();
    error DailyCapacityExceeded();
    error ActiveBondExists();
    error NoBondToClaim();
    error NothingToClaim();
    error InvalidParameters();
    error InvalidDiscount();
    error InvalidVestingPeriod();
    error AssetAlreadyAdded();
    error InsufficientSellerXom();
    error PriceChangeExceedsLimit(uint256 oldPrice, uint256 newPrice);
    error PriceOutOfBounds(uint256 price);
    error PriceOutsideBounds(uint256 price);
    error TooManyAssets();
    error TransferAmountMismatch();
    error PriceCooldownActive();
    error CannotRescueXom();
    error InvalidBondAsset();
    error SellerAlreadyExists();
    error SellerNotFound();
    error NoActiveSeller();
    error NotSeller();
    error PriceStale();
    error SellerPaused();
    error InsufficientContractBalance();

    // ============ Constructor ============

    constructor(
        address _xom,
        address _treasury,
        uint256 _initialXomPrice,
        address trustedForwarder_
    ) Ownable(msg.sender) ERC2771Context(trustedForwarder_) {
        if (_xom == address(0) || _treasury == address(0)) {
            revert InvalidParameters();
        }
        if (_initialXomPrice < MIN_XOM_PRICE || _initialXomPrice > MAX_XOM_PRICE) {
            revert PriceOutOfBounds(_initialXomPrice);
        }
        XOM = IERC20(_xom);
        treasury = _treasury;
        fixedXomPrice = _initialXomPrice;
        priceFloor = _initialXomPrice / 5;
        priceCeiling = _initialXomPrice * 20;
        // solhint-disable-next-line not-rely-on-time
        lastPriceUpdateTime = block.timestamp;
        // solhint-disable-next-line not-rely-on-time
        lastPriceDecreaseTime = block.timestamp;
    }

    // ============ Modifiers ============

    modifier onlyPriceUpdater() {
        address caller = _msgSender();
        if (caller != owner() && !priceUpdaters[caller]) {
            revert InvalidParameters();
        }
        _;
    }

    // ============ Asset / terms admin ============

    function addBondAsset(
        address asset,
        uint8 decimals,
        uint256 discountBps,
        uint256 vestingPeriod,
        uint256 dailyCapacity
    ) external onlyOwner {
        if (
            asset == address(0) || asset == address(XOM)
                || asset == address(this)
        ) {
            revert InvalidBondAsset();
        }
        if (bondAssets.length >= MAX_BOND_ASSETS) revert TooManyAssets();
        if (address(bondTerms[asset].asset) != address(0)) {
            revert AssetAlreadyAdded();
        }
        if (discountBps < MIN_DISCOUNT_BPS || discountBps > MAX_DISCOUNT_BPS) {
            revert InvalidDiscount();
        }
        if (
            vestingPeriod < MIN_VESTING_PERIOD
                || vestingPeriod > MAX_VESTING_PERIOD
        ) {
            revert InvalidVestingPeriod();
        }
        if (decimals > 24) revert InvalidParameters();

        // solhint-disable-next-line not-rely-on-time
        uint256 resetDay = block.timestamp / 1 days;
        bondTerms[asset] = BondTerms({
            asset: IERC20(asset),
            enabled: true,
            decimals: decimals,
            discountBps: discountBps,
            vestingPeriod: vestingPeriod,
            dailyCapacity: dailyCapacity,
            dailyBonded: 0,
            lastResetDay: resetDay,
            totalXomDistributed: 0,
            totalAssetReceived: 0
        });
        bondAssets.push(asset);
        emit BondAssetAdded(asset, decimals);
        emit BondTermsUpdated(asset, discountBps, vestingPeriod, dailyCapacity);
    }

    function updateBondTerms(
        address asset,
        uint256 discountBps,
        uint256 vestingPeriod,
        uint256 dailyCapacity
    ) external onlyOwner {
        BondTerms storage terms = bondTerms[asset];
        if (address(terms.asset) == address(0)) revert AssetNotSupported();
        if (discountBps < MIN_DISCOUNT_BPS || discountBps > MAX_DISCOUNT_BPS) {
            revert InvalidDiscount();
        }
        if (
            vestingPeriod < MIN_VESTING_PERIOD
                || vestingPeriod > MAX_VESTING_PERIOD
        ) {
            revert InvalidVestingPeriod();
        }
        terms.discountBps = discountBps;
        terms.vestingPeriod = vestingPeriod;
        terms.dailyCapacity = dailyCapacity;
        emit BondTermsUpdated(asset, discountBps, vestingPeriod, dailyCapacity);
    }

    function setBondAssetEnabled(address asset, bool enabled)
        external
        onlyOwner
    {
        BondTerms storage terms = bondTerms[asset];
        if (address(terms.asset) == address(0)) revert AssetNotSupported();
        terms.enabled = enabled;
        emit BondAssetEnabledChanged(asset, enabled);
    }

    function setTreasury(address _treasury) external onlyOwner {
        if (_treasury == address(0) || _treasury == address(this)) {
            revert InvalidParameters();
        }
        address oldTreasury = treasury;
        treasury = _treasury;
        emit TreasuryUpdated(oldTreasury, _treasury);
    }

    // ============ Seller admin ============

    function addSeller(address seller, address payout) external onlyOwner {
        if (
            seller == address(0) || payout == address(0)
                || seller == address(this) || payout == address(this)
                || seller == address(XOM) || payout == address(XOM)
        ) {
            revert InvalidParameters();
        }
        if (sellers[seller].exists) revert SellerAlreadyExists();
        sellers[seller] = Seller({
            exists: true,
            active: false,
            payout: payout,
            xomAvailable: 0,
            xomOutstanding: 0,
            totalXomDispensed: 0,
            totalValueReceived: 0
        });
        sellerList.push(seller);
        emit SellerAdded(seller, payout);
    }

    function updateSellerPayout(address seller, address newPayout)
        external
        onlyOwner
    {
        Seller storage s = sellers[seller];
        if (!s.exists) revert SellerNotFound();
        if (
            newPayout == address(0) || newPayout == address(this)
                || newPayout == address(XOM)
        ) {
            revert InvalidParameters();
        }
        address oldPayout = s.payout;
        s.payout = newPayout;
        emit SellerPayoutUpdated(seller, oldPayout, newPayout);
    }

    function setActiveSeller(address seller) external onlyOwner {
        Seller storage s = sellers[seller];
        if (!s.exists) revert SellerNotFound();
        if (s.xomAvailable == 0) revert InsufficientSellerXom();
        address previous = activeSeller;
        if (previous != address(0) && previous != seller) {
            sellers[previous].active = false;
        }
        s.active = true;
        activeSeller = seller;
        emit SellerActivated(seller, previous);
    }

    function substituteSeller(
        address oldSeller,
        address newSeller,
        address newPayout
    ) external onlyOwner {
        Seller storage oldS = sellers[oldSeller];
        if (!oldS.exists) revert SellerNotFound();
        if (
            newSeller == address(0) || newPayout == address(0)
                || newSeller == address(this) || newPayout == address(this)
                || newSeller == address(XOM) || newPayout == address(XOM)
        ) {
            revert InvalidParameters();
        }
        if (newSeller == oldSeller) revert InvalidParameters();
        if (sellers[newSeller].exists) revert SellerAlreadyExists();

        uint256 moved = oldS.xomAvailable;
        oldS.xomAvailable = 0;
        oldS.active = false;

        bool wasActive = activeSeller == oldSeller;
        sellers[newSeller] = Seller({
            exists: true,
            active: wasActive,
            payout: newPayout,
            xomAvailable: moved,
            xomOutstanding: 0,
            totalXomDispensed: 0,
            totalValueReceived: 0
        });
        sellerList.push(newSeller);
        if (wasActive) {
            activeSeller = newSeller;
        }
        emit SellerSubstituted(oldSeller, newSeller, moved, newPayout);
    }

    function setPriceUpdater(address updater, bool allowed) external onlyOwner {
        if (updater == address(0)) revert InvalidParameters();
        priceUpdaters[updater] = allowed;
        emit PriceUpdaterUpdated(updater, allowed);
    }

    function setPriceBounds(uint256 newFloor, uint256 newCeiling) external onlyOwner {
        if (
            newFloor < MIN_XOM_PRICE || newCeiling > MAX_XOM_PRICE
                || newFloor >= newCeiling
                || fixedXomPrice < newFloor || fixedXomPrice > newCeiling
        ) {
            revert InvalidParameters();
        }
        priceFloor = newFloor;
        priceCeiling = newCeiling;
        emit PriceBoundsUpdated(newFloor, newCeiling);
    }

    /// @notice A seller can freeze new bonds against its inventory instantly.
    function setSellerPaused(bool paused_) external {
        Seller storage s = sellers[_msgSender()];
        if (!s.exists) revert NotSeller();
        sellerPaused[_msgSender()] = paused_;
        emit SellerPausedChanged(_msgSender(), paused_);
    }

    // ============ Seller inventory ============

    function depositXom(uint256 amount) external nonReentrant {
        Seller storage s = sellers[_msgSender()];
        if (!s.exists) revert NotSeller();
        if (amount == 0) revert InvalidParameters();
        uint256 balBefore = XOM.balanceOf(address(this));
        XOM.safeTransferFrom(_msgSender(), address(this), amount);
        uint256 received = XOM.balanceOf(address(this)) - balBefore;
        if (received != amount) revert TransferAmountMismatch();
        s.xomAvailable += amount;
        totalAccountedXom += amount;
        emit XomDeposited(_msgSender(), amount);
        emit SellerXomCredited(_msgSender(), amount);
    }

    /**
     * @notice Credit XOM already sent to this contract (used once during the
     *         governance migration from the old OmniBonding contract).
     *         Only callable by the owner (timelock after migration).
     */
    function creditSellerXom(address seller, uint256 amount) external onlyOwner {
        Seller storage s = sellers[seller];
        if (!s.exists) revert SellerNotFound();
        if (amount == 0) revert InvalidParameters();
        if (XOM.balanceOf(address(this)) < totalAccountedXom + amount) {
            revert InsufficientContractBalance();
        }
        s.xomAvailable += amount;
        totalAccountedXom += amount;
        emit XomDeposited(_msgSender(), amount);
        emit SellerXomCredited(seller, amount);
    }

    function withdrawSellerXom(uint256 amount) external nonReentrant {
        Seller storage s = sellers[_msgSender()];
        if (!s.exists) revert NotSeller();
        if (amount == 0) revert InvalidParameters();
        if (amount > s.xomAvailable) revert InsufficientSellerXom();
        s.xomAvailable -= amount;
        totalAccountedXom -= amount;
        address to = s.payout;
        XOM.safeTransfer(to, amount);
        emit SellerXomWithdrawn(_msgSender(), to, amount);
    }

    // ============ Pricing ============

    function setXomPrice(uint256 newPrice) external onlyPriceUpdater {
        if (newPrice < MIN_XOM_PRICE || newPrice > MAX_XOM_PRICE) {
            revert PriceOutOfBounds(newPrice);
        }
        if (newPrice < priceFloor || newPrice > priceCeiling) {
            revert PriceOutsideBounds(newPrice);
        }
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < lastPriceUpdateTime + PRICE_COOLDOWN) {
            revert PriceCooldownActive();
        }
        uint256 oldPrice = fixedXomPrice;
        if (newPrice < oldPrice) {
            // solhint-disable-next-line not-rely-on-time
            if (block.timestamp < lastPriceDecreaseTime + DOWNWARD_COOLDOWN) {
                revert PriceCooldownActive();
            }
            // solhint-disable-next-line not-rely-on-time
            lastPriceDecreaseTime = block.timestamp;
        }
        uint256 delta = newPrice > oldPrice
            ? newPrice - oldPrice
            : oldPrice - newPrice;
        uint256 maxDelta = (oldPrice * MAX_PRICE_CHANGE_BPS) / BASIS_POINTS;
        if (delta > maxDelta) {
            revert PriceChangeExceedsLimit(oldPrice, newPrice);
        }
        fixedXomPrice = newPrice;
        // solhint-disable-next-line not-rely-on-time
        lastPriceUpdateTime = block.timestamp;
        emit XomPriceUpdated(newPrice);
    }

    function getXomPrice() public view returns (uint256) {
        return fixedXomPrice;
    }

    // ============ Bonding ============

    function bond(address asset, uint256 amount)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 xomOwed)
    {
        if (amount == 0) revert InvalidParameters();
        address caller = _msgSender();
        address sellerAddr = activeSeller;
        if (sellerAddr == address(0)) revert NoActiveSeller();
        Seller storage s = sellers[sellerAddr];
        if (!s.exists || !s.active) revert NoActiveSeller();
        if (sellerPaused[sellerAddr]) revert SellerPaused();

        BondTerms storage terms = _validateBondAsset(asset, amount);

        UserBond storage existingBond = userBonds[caller][asset];
        if (existingBond.xomOwed > 0 && existingBond.claimed < existingBond.xomOwed) {
            revert ActiveBondExists();
        }

        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp > lastPriceUpdateTime + PRICE_MAX_AGE) {
            revert PriceStale();
        }

        uint256 assetValue = _normalizeToPrice(amount, terms.decimals);
        uint256 xomPrice = getXomPrice();
        uint256 discountedPrice =
            (xomPrice * (BASIS_POINTS - terms.discountBps)) / BASIS_POINTS;
        xomOwed = (assetValue * PRICE_PRECISION) / discountedPrice;
        if (xomOwed == 0) revert InvalidParameters();
        if (xomOwed > assetValue * MAX_XOM_PER_DOLLAR / PRICE_PRECISION) {
            revert InvalidParameters();
        }
        if (s.xomAvailable < xomOwed) revert InsufficientSellerXom();

        // Transfer the buyer's asset directly to the seller's payout address.
        address payout = s.payout;
        uint256 payoutBefore = terms.asset.balanceOf(payout);
        terms.asset.safeTransferFrom(caller, payout, amount);
        uint256 actualReceived = terms.asset.balanceOf(payout) - payoutBefore;
        if (actualReceived != amount) revert TransferAmountMismatch();

        // solhint-disable-next-line not-rely-on-time
        uint256 vestingEnd = block.timestamp + terms.vestingPeriod;
        userBonds[caller][asset] = UserBond({
            xomOwed: xomOwed,
            vestingStart: block.timestamp, // solhint-disable-line not-rely-on-time
            vestingEnd: vestingEnd,
            claimed: 0,
            seller: sellerAddr
        });

        s.xomAvailable -= xomOwed;
        s.xomOutstanding += xomOwed;
        s.totalXomDispensed += xomOwed;
        s.totalValueReceived += amount;

        terms.dailyBonded += amount;
        terms.totalXomDistributed += xomOwed;
        terms.totalAssetReceived += amount;
        totalXomDistributed += xomOwed;
        totalValueReceived += assetValue;
        totalXomOutstanding += xomOwed;

        emit BondCreated(caller, asset, amount, xomOwed, vestingEnd);
        emit SellerBondCreated(sellerAddr, caller, asset, xomOwed);
        return xomOwed;
    }

    function claim(address asset) external nonReentrant returns (uint256 claimed) {
        address caller = _msgSender();
        UserBond storage userBond = userBonds[caller][asset];
        if (userBond.xomOwed == 0) revert NoBondToClaim();
        claimed = _calculateClaimable(userBond);
        if (claimed == 0) revert NothingToClaim();

        address sellerAddr = userBond.seller;
        userBond.claimed += claimed;
        sellers[sellerAddr].xomOutstanding -= claimed;
        totalXomOutstanding -= claimed;
        totalAccountedXom -= claimed;
        if (userBond.claimed == userBond.xomOwed) {
            delete userBonds[caller][asset];
        }
        XOM.safeTransfer(caller, claimed);
        emit BondClaimed(caller, asset, claimed);
        return claimed;
    }

    function claimAll() external nonReentrant returns (uint256 totalClaimed) {
        address caller = _msgSender();
        for (uint256 i = 0; i < bondAssets.length; ++i) {
            address asset = bondAssets[i];
            UserBond storage userBond = userBonds[caller][asset];
            if (userBond.xomOwed == 0) continue;
            uint256 claimable = _calculateClaimable(userBond);
            if (claimable == 0) continue;
            address sellerAddr = userBond.seller;
            userBond.claimed += claimable;
            sellers[sellerAddr].xomOutstanding -= claimable;
            totalClaimed += claimable;
            if (userBond.claimed == userBond.xomOwed) {
                delete userBonds[caller][asset];
            }
            emit BondClaimed(caller, asset, claimable);
        }
        if (totalClaimed == 0) revert NothingToClaim();
        totalXomOutstanding -= totalClaimed;
        totalAccountedXom -= totalClaimed;
        XOM.safeTransfer(caller, totalClaimed);
        return totalClaimed;
    }

    // ============ Rescue / emergency ============

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function rescueToken(address token, uint256 amount)
        external
        nonReentrant
        onlyOwner
    {
        if (token == address(XOM)) revert CannotRescueXom();
        IERC20(token).safeTransfer(treasury, amount);
        emit TokenRescued(token, amount, treasury);
    }

    // ============ Views ============

    function getClaimable(address user, address asset)
        external
        view
        returns (uint256)
    {
        return _calculateClaimable(userBonds[user][asset]);
    }

    function getBondInfo(address user, address asset)
        external
        view
        returns (
            uint256 xomOwed,
            uint256 claimed,
            uint256 claimable,
            uint256 vestingEnd
        )
    {
        UserBond storage b = userBonds[user][asset];
        return (b.xomOwed, b.claimed, _calculateClaimable(b), b.vestingEnd);
    }

    function getUserBondSeller(address user, address asset)
        external
        view
        returns (address)
    {
        return userBonds[user][asset].seller;
    }

    function getBondTerms(address asset)
        external
        view
        returns (
            bool enabled,
            uint256 discountBps,
            uint256 vestingPeriod,
            uint256 dailyCapacity,
            uint256 dailyRemaining
        )
    {
        BondTerms storage terms = bondTerms[asset];
        // solhint-disable-next-line not-rely-on-time
        uint256 currentDay = block.timestamp / 1 days;
        uint256 bonded = currentDay > terms.lastResetDay ? 0 : terms.dailyBonded;
        return (
            terms.enabled,
            terms.discountBps,
            terms.vestingPeriod,
            terms.dailyCapacity,
            terms.dailyCapacity > bonded ? terms.dailyCapacity - bonded : 0
        );
    }

    function calculateBondOutput(address asset, uint256 amount)
        external
        view
        returns (uint256 xomOut, uint256 effectivePrice)
    {
        BondTerms storage terms = bondTerms[asset];
        if (address(terms.asset) == address(0)) return (0, 0);
        uint256 assetValue = _normalizeToPrice(amount, terms.decimals);
        uint256 xomPrice = getXomPrice();
        effectivePrice =
            (xomPrice * (BASIS_POINTS - terms.discountBps)) / BASIS_POINTS;
        xomOut = (assetValue * PRICE_PRECISION) / effectivePrice;
    }

    function getBondAssets() external view returns (address[] memory) {
        return bondAssets;
    }

    function getBondAssetCount() external view returns (uint256) {
        return bondAssets.length;
    }

    function getProtocolStats()
        external
        view
        returns (
            uint256 distributed,
            uint256 outstanding,
            uint256 valueReceived,
            uint256 assetCount
        )
    {
        return (
            totalXomDistributed,
            totalXomOutstanding,
            totalValueReceived,
            bondAssets.length
        );
    }

    function getSellerList() external view returns (address[] memory) {
        return sellerList;
    }

    function getSellerCount() external view returns (uint256) {
        return sellerList.length;
    }

    function getSellerInfo(address seller)
        external
        view
        returns (Seller memory)
    {
        return sellers[seller];
    }

    function renounceOwnership() public pure override {
        revert InvalidParameters();
    }

    // ============ Internal ============

    function _validateBondAsset(address asset, uint256 amount)
        internal
        returns (BondTerms storage terms)
    {
        terms = bondTerms[asset];
        if (address(terms.asset) == address(0)) revert AssetNotSupported();
        if (!terms.enabled) revert AssetDisabled();
        // solhint-disable-next-line not-rely-on-time
        uint256 currentDay = block.timestamp / 1 days;
        if (currentDay > terms.lastResetDay) {
            terms.dailyBonded = 0;
            terms.lastResetDay = currentDay;
        }
        if (terms.dailyBonded + amount > terms.dailyCapacity) {
            revert DailyCapacityExceeded();
        }
        return terms;
    }

    function _calculateClaimable(UserBond storage userBond)
        internal
        view
        returns (uint256 claimable)
    {
        if (userBond.xomOwed == 0) return 0;
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp >= userBond.vestingEnd) {
            return userBond.xomOwed - userBond.claimed;
        }
        // solhint-disable-next-line not-rely-on-time
        uint256 elapsed = block.timestamp - userBond.vestingStart;
        uint256 vestingDuration = userBond.vestingEnd - userBond.vestingStart;
        uint256 vested = (userBond.xomOwed * elapsed) / vestingDuration;
        return vested > userBond.claimed ? vested - userBond.claimed : 0;
    }

    function _normalizeToPrice(uint256 amount, uint8 decimals)
        internal
        pure
        returns (uint256)
    {
        if (decimals < 18) return amount * (10 ** (18 - decimals));
        if (decimals > 18) return amount / (10 ** (decimals - 18));
        return amount;
    }

    // ============ ERC-2771 ============

    function _msgSender()
        internal
        view
        override(Context, ERC2771Context)
        returns (address)
    {
        return ERC2771Context._msgSender();
    }

    function _msgData()
        internal
        view
        override(Context, ERC2771Context)
        returns (bytes calldata)
    {
        return ERC2771Context._msgData();
    }

    function _contextSuffixLength()
        internal
        view
        override(Context, ERC2771Context)
        returns (uint256)
    {
        return ERC2771Context._contextSuffixLength();
    }
}
