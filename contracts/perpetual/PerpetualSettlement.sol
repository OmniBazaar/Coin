// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ERC2771ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/metatx/ERC2771ContextUpgradeable.sol";
import {IBridgeVerifier} from "../bridge/IBridgeVerifier.sol";
import {PerpetualTypes} from "./PerpetualTypes.sol";
import {PerpetualAccounting} from "./PerpetualAccounting.sol";

/**
 * @title PerpetualSettlement
 * @notice Oracle-mark-priced perpetual futures with provisional liquidation,
 *         a committee-verified mark, and an insurance fund that is the
 *         explicit counterparty to every realised P&L.
 *
 * ECONOMIC MODEL (read this before changing any money path)
 * ---------------------------------------------------------
 * UNITS: every balance in this contract — collateral, margin, notional,
 * unrealised/realised P&L, fees, the insurance fund and liquidation bonds —
 * is denominated in collateral-token base units (XOM, 18 decimals). Prices are
 * USD per XOM (18 decimals). A position's USD P&L is converted to XOM at the
 * exit mark price in `PerpetualAccounting.calculatePnL`, so no ledger ever adds
 * a USD number to an XOM balance. Market caps (`maxPositionSize`,
 * `maxOpenInterest`, `maxAccountNotional`) are likewise XOM base units, and the
 * coverage floor compares XOM open interest with the XOM insurance fund.
 * This contract is a **capped house book**, not a peer-to-peer matching
 * engine. There is no order book, no funding rate and no independent index
 * price on this chain, so the insurance fund is the counterparty to every
 * realised profit and loss:
 *
 *   - A winning close is paid out of {insuranceFund.balance}.
 *   - A losing close is paid into {insuranceFund.balance}.
 *   - A liquidation fee is paid into {insuranceFund.balance}.
 *   - A liquidator reward is paid from the trader's remaining collateral.
 *
 * The fund's balance is therefore the hard cap on what winners can be paid.
 * When a profit exceeds it, the credit is capped and {ProfitCapped} is
 * emitted; the unpaid remainder is an unsecured claim and is never booked.
 * The deploy runbook must seed the fund before trading is enabled: a zero
 * fund means every winner is capped to zero, which is safe but useless.
 *
 * Because every realised movement is a transfer between a trader's
 * collateral and the fund, the accounting identity
 *
 *   totalTraderCollateral + insuranceFund.balance + totalBondEscrowed
 *       <= collateralToken.balanceOf(address(this))
 *
 * holds after **every** transaction, not only when the book is flat. That is
 * the solvency invariant {_assertSolvent} enforces. It is the literal
 * invariant; there is no "unrealised PnL" exception, because unrealised PnL
 * is not booked (only a close, a liquidation, a deposit, a withdrawal, a fee
 * or an insurance movement changes the ledger).
 */
contract PerpetualSettlement is
    AccessControlUpgradeable,
    UUPSUpgradeable,
    ReentrancyGuardUpgradeable,
    PausableUpgradeable,
    EIP712Upgradeable,
    ERC2771ContextUpgradeable
{
    using SafeERC20 for IERC20;

    // -----------------------------------------------------------------------
    // Constants
    // -----------------------------------------------------------------------

    uint256 private constant BPS_DENOMINATOR = 10_000;
    uint256 private constant MAX_FEE_BPS = 1000;
    uint256 private constant MAX_LEVERAGE = 100;
    uint256 private constant LIQUIDATION_FEE_BPS = 50;
    uint256 private constant LIQUIDATOR_REWARD_BPS = 50;
    uint256 private constant HEALTH_PRECISION = 10_000;
    uint256 private constant MAX_PRICE_AGE = 1 hours;
    uint256 private constant MAX_PRICE_DEVIATION_BPS = 500;
    // Bounds for {setOracleParams}. The lower age bound (5 minutes) keeps a
    // one-tick outage from being called "stale"; the upper bound (24 hours)
    // is the widest an incident may widen the freshness window.
    uint256 private constant MIN_PRICE_AGE_BOUND = 5 minutes;
    uint256 private constant MAX_PRICE_AGE_BOUND = 24 hours;
    uint256 private constant MIN_DEVIATION_BPS_BOUND = 100; // 1%
    uint256 private constant MAX_DEVIATION_BPS_BOUND = 2000; // 20%
    /// @dev A single submission may advance the round by at most this much.
    ///      Stops a buggy/compromised aggregator from setting round =
    ///      type(uint256).max and permanently freezing every open and close.
    uint256 private constant MAX_ORACLE_ROUND_STEP = 1_000_000;
    /// @dev The challenge threshold is a security constant, independent of the
    ///      settable submit bound. A 5% same-round equivocation is provable
    ///      misconduct; tying it to a widened submit bound would make it
    ///      unreachable.
    uint256 private constant CHALLENGE_DEVIATION_BPS = 500;
    uint256 private constant MAX_LIQUIDATION_CHALLENGE_WINDOW = 24 hours;
    uint256 private constant MAX_LIQUIDATOR_BOND_BPS = 2000; // 20%
    /// @dev How long after the challenge window a provisional liquidation may
    ///      still be applied. After this, anyone may cancel it and the
    ///      position becomes liquidatable again at the fresh mark.
    uint256 private constant FINALIZE_GRACE = 1 hours;
    /// @dev Bounds on {unpauseDelay}.
    uint256 private constant MIN_UNPAUSE_DELAY = 5 minutes;
    uint256 private constant MAX_UNPAUSE_DELAY = 7 days;
    uint256 private constant DEFAULT_UNPAUSE_DELAY = 1 hours;
    /// @dev Hard cap on open positions per account: every accounting and
    ///      liquidation path iterates the account's positions.
    uint256 private constant MAX_POSITIONS_PER_ACCOUNT = 32;
    /// @dev Extra collateral that must remain after a withdrawal, over the
    ///      maintenance requirement.
    uint256 private constant WITHDRAWAL_HEALTH_BUFFER_BPS = 200; // 2%

    // -----------------------------------------------------------------------
    // Roles
    // -----------------------------------------------------------------------

    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    /// @notice Operational pause authority. A PAUSER_ROLE holder may stop
    ///         trading but may NOT restart it.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    /// @notice Delayed resume authority. An UNPAUSER_ROLE holder may only
    ///         {requestUnpause}, then {unpause} after {unpauseDelay}.
    bytes32 public constant UNPAUSER_ROLE = keccak256("UNPAUSER_ROLE");
    bytes32 public constant ORACLE_ROLE = keccak256("ORACLE_ROLE");
    bytes32 public constant LIQUIDATOR_ROLE = keccak256("LIQUIDATOR_ROLE");
    bytes32 public constant INSURANCE_MANAGER_ROLE = keccak256("INSURANCE_MANAGER_ROLE");
    /// @notice Operational role rotation. Holds the admin of ORACLE_ROLE and
    ///         LIQUIDATOR_ROLE, so the ops Safe can rotate those two hot keys in
    ///         a routine action instead of a ~12-day timelock governance
    ///         proposal. It is deliberately NOT the admin of
    ///         INSURANCE_MANAGER_ROLE: that role's admin stays
    ///         DEFAULT_ADMIN_ROLE (the timelock), so governance can revoke a
    ///         compromised Safe's withdrawal authority in one action. The Safe
    ///         still holds INSURANCE_MANAGER_ROLE directly from {initialize}, so
    ///         it can withdraw without a vote. It is NOT the admin of
    ///         DEFAULT_ADMIN_ROLE, ADMIN_ROLE, PAUSER_ROLE, UNPAUSER_ROLE or
    ///         itself: those stay with the timelock/DEFAULT_ADMIN path.
    bytes32 public constant OPS_ADMIN_ROLE = keccak256("OPS_ADMIN_ROLE");

    /// @notice Domain tag bound into every mark-price digest.
    bytes32 public constant ORACLE_PRICE_DOMAIN = keccak256(
        "OmniBazaar.Perps.OraclePrice.v1"
    );

    // -----------------------------------------------------------------------
    // EIP-712 Types
    // -----------------------------------------------------------------------

    /// @dev `entryPrice` is the trader's **acceptable price** for an open:
    ///      a long may be filled at or below it, a short at or above it.
    bytes32 public constant OPEN_POSITION_TYPEHASH = keccak256(
        "OpenPosition(address trader,bytes32 market,uint8 side,uint256 size,uint256 entryPrice,uint256 leverage,uint256 deadline,uint256 nonce)"
    );

    /// @dev `exitPrice` is the trader's **acceptable price** for a close:
    ///      a long close may be filled at or above it, a short close at or
    ///      below it.
    bytes32 public constant CLOSE_POSITION_TYPEHASH = keccak256(
        "ClosePosition(address trader,bytes32 positionId,uint256 exitPrice,uint256 deadline,uint256 nonce)"
    );

    bytes32 public constant ADD_MARGIN_TYPEHASH = keccak256(
        "AddMargin(address trader,bytes32 positionId,uint256 amount,uint256 deadline,uint256 nonce)"
    );

    // -----------------------------------------------------------------------
    // Structs
    // -----------------------------------------------------------------------

    /// @dev Single-collateral design: every transfer uses {collateralToken},
    ///      so a per-market token field would be dead state. The display name
    ///      is off-chain metadata; the market id is the symbol as bytes32.
    struct MarketConfig {
        uint256 maintenanceMarginBps;
        uint256 initialMarginBps;
        uint256 takerFeeBps;
        uint256 maxLeverage;
        /// @dev Position size cap, collateral-token base units (XOM).
        uint256 maxPositionSize;
        /// @dev Cap on the market's total open notional, XOM base units.
        uint256 maxOpenInterest;
        /// @dev Cap on one account's total open notional across markets, XOM base units.
        uint256 maxAccountNotional;
        bool active;
    }

    // -----------------------------------------------------------------------
    // State
    // -----------------------------------------------------------------------

    IERC20 public collateralToken;
    uint256 public liquidationFeeBps;
    uint256 public liquidatorRewardBps;
    uint256 public maintenanceMarginBps;
    uint256 public initialMarginBps;
    uint256 public maxLeverage;

    mapping(bytes32 => MarketConfig) public markets;
    mapping(bytes32 => bool) private marketExists;
    bytes32[] public marketList;

    mapping(address => PerpetualTypes.Account) private accounts;
    mapping(bytes32 => PerpetualTypes.Position) private positions;
    mapping(address => bytes32[]) private userPositions;
    mapping(address => uint256) private userNonces;

    mapping(bytes32 => PerpetualTypes.MarkPrice) private markPrices;

    PerpetualTypes.InsuranceFundState private insuranceFund;

    address public insuranceTreasury;
    uint256 public minPositionSize;
    uint256 public maxPriceAge;
    uint256 public maxPriceDeviationBps;
    mapping(bytes32 => uint256) private _lastPrice;

    /// @dev First accepted mark anchor, set by governance before the market
    ///      opens. Closes the "first price has no deviation bound" gap.
    mapping(bytes32 => uint256) public initialMarkPrice;

    address public committeeVerifier;
    uint256 public liquidationChallengeWindow;
    uint256 public liquidatorBondBps;
    mapping(bytes32 => PerpetualTypes.ProvisionalLiquidation) private provisionalLiquidations;
    mapping(address => uint256) private _liquidationLockCount;

    uint256 public unpauseDelay;
    uint256 public unpauseEligibleAt;

    uint256 public pausedTimeAccumulated;
    uint256 public pauseStartedAt;

    // Liability ledger. Every mutation is matched by a token movement, so
    // {_assertSolvent} can enforce the identity after every money path.
    uint256 public totalTraderCollateral;
    uint256 public totalBondEscrowed;
    uint256 public totalOpenInterest;
    mapping(bytes32 => uint256) private openInterest;

    /// @dev Fraction of open interest the insurance fund must cover (bps).
    ///      Fixed at 10%: the fund is the counterparty, so it must be able to
    ///      absorb a one-tick move against the whole book.
    uint256 public constant coverageRatioBps = 1000;

    // Two slots consumed by the pause accounting above; the rest is reserved
    // for future upgrades (this is a fresh deployment, so the exact gap size
    // only affects future storage growth).
    uint256[26] private __gap;

    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------

    event AccountCreated(address indexed trader);
    event MarginDeposited(address indexed trader, uint256 amount, uint256 newBalance);
    event MarginWithdrawn(address indexed trader, uint256 amount, uint256 newBalance);
    event PositionOpened(bytes32 indexed positionId, address indexed trader, bytes32 indexed market, uint8 side, uint256 size, uint256 entryPrice, uint256 leverage);
    event PositionClosed(bytes32 indexed positionId, address indexed trader, int256 realizedPnL, uint256 exitPrice);
    event PositionLiquidated(bytes32 indexed positionId, address indexed trader, address indexed liquidator, uint256 liquidatedSize, uint256 remainingSize, int256 realizedPnL);
    event MarkPriceSubmitted(bytes32 indexed market, uint256 price, uint256 round);
    event InsuranceContributed(uint256 amount, uint256 newBalance);
    event InsurancePayout(uint256 amount, uint256 newBalance);
    event InsuranceShortfall(bytes32 indexed positionId, uint256 shortfallAmount);
    event InsuranceWithdrawn(address indexed manager, uint256 amount, uint256 newBalance);
    event MarketConfigured(bytes32 indexed market, uint256 maxLeverage, uint256 maxPositionSize);
    event LiquidationProvisional(bytes32 indexed positionId, address indexed liquidator, uint256 bond, uint256 raisedAt);
    event LiquidationFinalized(bytes32 indexed positionId, address indexed liquidator);
    event LiquidationChallenged(bytes32 indexed positionId, address indexed challenger, uint256 slashedBond);
    /// @notice A provisional liquidation was cancelled because the account
    ///         recovered above maintenance at the current mark.
    event LiquidationCancelledOnRecovery(bytes32 indexed positionId, address indexed liquidator, uint256 bond);
    /// @notice A provisional liquidation expired un-finalized; anyone cancelled
    ///         it and the position may be liquidated again at the fresh mark.
    event LiquidationCancelledExpired(bytes32 indexed positionId, address indexed caller, address indexed liquidator, uint256 bond);
    /// @notice A liquidation was raised while the mark was older than
    ///         {maxPriceAge}; settlement used the last accepted mark.
    event StaleSettlement(bytes32 indexed positionId, uint256 price, uint256 timestamp);
    /// @notice A realised profit exceeded the insurance fund and was capped.
    event ProfitCapped(bytes32 indexed positionId, uint256 requested, uint256 credited);
    /// @notice A per-market trading fee was charged into the insurance fund.
    event TradingFeeCharged(address indexed trader, bytes32 indexed positionId, uint256 fee, bool isOpen);
    event UnpauseRequested(address indexed account, uint256 eligibleAt);
    event UnpauseCancelled(address indexed account);

    // -----------------------------------------------------------------------
    // Errors
    // -----------------------------------------------------------------------

    error ZeroAddress();
    error ZeroAmount();
    error MarketNotActive(bytes32 market);
    error MarketAlreadyExists(bytes32 market);
    error MarketDoesNotExist(bytes32 market);
    error InsufficientMargin(uint256 required, uint256 available);
    error ZeroInitialMargin();
    error PositionNotFound(bytes32 positionId);
    error PositionNotLiquidatable(bytes32 positionId, uint256 healthFactor);
    error AccountUnhealthy(address trader, uint256 healthFactor);
    error LeverageExceedsMax(uint256 leverage, uint256 max);
    error PositionSizeExceedsMax(uint256 size, uint256 max);
    error AccountNotFound(address trader);
    error InsufficientCollateral(uint256 required, uint256 available);
    error DeadlineExpired(uint256 deadline);
    error InvalidSignature();
    error NonceAlreadyUsed(uint256 nonce);
    error NotEnoughInsuranceFund(uint256 required, uint256 available);
    error PriceStale(bytes32 market, uint256 timestamp);
    error PriceZero(bytes32 market);
    error CannotLiquidateOwnPosition();
    error InvalidSide(uint8 side);
    error PriceDeviationExceedsMax(uint256 newPrice, uint256 lastPrice, uint256 maxDeviation);
    error PositionSizeTooSmall(uint256 size, uint256 minSize);
    error InsuranceTreasuryNotSet();
    error TooManyPositions(address trader, uint256 max);
    error OracleProofInvalid(bytes32 market);
    error StaleOracleRound(uint256 provided, uint256 current);
    error LiquidationPending(bytes32 positionId);
    error LiquidationNotFound(bytes32 positionId);
    error LiquidationNotFinalizable(bytes32 positionId, uint256 raisedAt);
    error ChallengeWindowElapsed(bytes32 positionId);
    error ChallengeRejected(bytes32 positionId);
    error RoundMismatch(uint256 honestRound, uint256 markRound);
    error AccountLiquidationLocked(address trader);
    error InvalidCommitteeVerifier();
    error UnpauseNotRequested();
    error UnpauseNotEligible(uint256 eligibleAt);
    error UnpauseDelayOutOfBounds(uint256 delay);
    error InitialPriceNotSet(bytes32 market);
    error InitialPriceAlreadySet(bytes32 market);
    error OracleParamsOutOfBounds();
    error InvalidRiskLimit();
    error OpenInterestCapExceeded(bytes32 market, uint256 wouldBe, uint256 cap);
    error AccountNotionalCapExceeded(address trader, uint256 wouldBe, uint256 cap);
    error InsufficientInsuranceCoverage(uint256 required, uint256 available);
    error AcceptablePriceNotMet(uint256 mark, uint256 acceptable);
    error InvalidAcceptablePrice();
    error SolvencyViolation(uint256 liabilities, uint256 assets);

    // -----------------------------------------------------------------------
    // Constructor
    // -----------------------------------------------------------------------

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor(address trustedForwarder_)
        ERC2771ContextUpgradeable(trustedForwarder_)
    {
        _disableInitializers();
    }

    // -----------------------------------------------------------------------
    // Initializer
    // -----------------------------------------------------------------------

    function initialize(
        address collateralToken_,
        address admin_,
        address insuranceTreasury_,
        uint256 maintenanceMarginBps_,
        uint256 initialMarginBps_,
        uint256 maxLeverage_,
        address pauser_,
        address committeeVerifier_,
        uint256 challengeWindow_,
        uint256 bondBps_,
        address opsAdmin_
    ) external initializer {
        if (collateralToken_ == address(0)) revert ZeroAddress();
        if (admin_ == address(0)) revert ZeroAddress();
        if (insuranceTreasury_ == address(0)) revert ZeroAddress();
        if (pauser_ == address(0)) revert ZeroAddress();
        if (opsAdmin_ == address(0)) revert ZeroAddress();
        if (maintenanceMarginBps_ < 50 || maintenanceMarginBps_ >= initialMarginBps_) revert ZeroAmount();
        if (initialMarginBps_ < 100 || initialMarginBps_ > BPS_DENOMINATOR) revert ZeroAmount();
        if (maxLeverage_ == 0 || maxLeverage_ > MAX_LEVERAGE) revert ZeroAmount();
        if (committeeVerifier_ == address(0)) revert InvalidCommitteeVerifier();
        if (challengeWindow_ == 0 || challengeWindow_ > MAX_LIQUIDATION_CHALLENGE_WINDOW) {
            revert ZeroAmount();
        }
        if (bondBps_ == 0 || bondBps_ > MAX_LIQUIDATOR_BOND_BPS) revert ZeroAmount();

        __AccessControl_init();
        __UUPSUpgradeable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __EIP712_init("PerpetualSettlement", "1");

        collateralToken = IERC20(collateralToken_);
        liquidationFeeBps = LIQUIDATION_FEE_BPS;
        liquidatorRewardBps = LIQUIDATOR_REWARD_BPS;
        maintenanceMarginBps = maintenanceMarginBps_;
        initialMarginBps = initialMarginBps_;
        maxLeverage = maxLeverage_;
        insuranceTreasury = insuranceTreasury_;
        minPositionSize = 1e16;
        maxPriceAge = MAX_PRICE_AGE;
        maxPriceDeviationBps = MAX_PRICE_DEVIATION_BPS;
        unpauseDelay = DEFAULT_UNPAUSE_DELAY;
        committeeVerifier = committeeVerifier_;
        liquidationChallengeWindow = challengeWindow_;
        liquidatorBondBps = bondBps_;

        _grantRole(DEFAULT_ADMIN_ROLE, admin_);
        _grantRole(ADMIN_ROLE, admin_);
        _grantRole(PAUSER_ROLE, pauser_);

        // Operational rotation: the ops Safe administers the two hot roles
        // (oracle price submission and liquidation). Rotating either key is a
        // routine ops action, not a timelock proposal. The contract's own admin
        // chain is untouched (OPS_ADMIN_ROLE's admin stays DEFAULT_ADMIN_ROLE).
        //
        // INSURANCE_MANAGER_ROLE is deliberately NOT in that set. Its admin stays
        // DEFAULT_ADMIN_ROLE (the timelock) so a compromised ops Safe can have its
        // withdrawal authority revoked in one governance action. The Safe still
        // holds the role directly below, so normal withdrawals need no vote.
        _setRoleAdmin(ORACLE_ROLE, OPS_ADMIN_ROLE);
        _setRoleAdmin(LIQUIDATOR_ROLE, OPS_ADMIN_ROLE);
        _grantRole(OPS_ADMIN_ROLE, opsAdmin_);
        // The fund needs an exit from day one; the ops Safe is the multisig
        // that will hold this role. Granting it directly here avoids a bootstrap
        // transaction the deployer EOA could not send.
        // NOTE (G2-2.1): this is a DIRECT grant. It is revocable by
        // DEFAULT_ADMIN_ROLE because that is this role's admin (the Safe is not).
        _grantRole(INSURANCE_MANAGER_ROLE, opsAdmin_);
    }

    // -----------------------------------------------------------------------
    // UUPS
    // -----------------------------------------------------------------------

    function _authorizeUpgrade(address /* newImplementation */)
        internal
        override
        onlyRole(DEFAULT_ADMIN_ROLE)
    {}

    // -----------------------------------------------------------------------
    // ERC-2771
    // -----------------------------------------------------------------------

    function _msgSender()
        internal
        view
        override(ContextUpgradeable, ERC2771ContextUpgradeable)
        returns (address)
    {
        return ERC2771ContextUpgradeable._msgSender();
    }

    function _msgData()
        internal
        view
        override(ContextUpgradeable, ERC2771ContextUpgradeable)
        returns (bytes calldata)
    {
        return ERC2771ContextUpgradeable._msgData();
    }

    function _contextSuffixLength()
        internal
        view
        virtual
        override(ContextUpgradeable, ERC2771ContextUpgradeable)
        returns (uint256)
    {
        return ERC2771ContextUpgradeable._contextSuffixLength();
    }

    // -----------------------------------------------------------------------
    // Market Management (Admin)
    // -----------------------------------------------------------------------

    /**
     * @notice Configure a market. Immutable after this call: the margin
     *         ratios and the maximum leverage. The mutable knobs (taker fee,
     *         position/OI/account caps) are adjusted through {updateMarket};
     *         anything else needs a new deployment.
     */
    function configureMarket(
        bytes32 marketId,
        uint256 maintenanceMarginBps_,
        uint256 initialMarginBps_,
        uint256 takerFeeBps_,
        uint256 maxLeverage_,
        uint256 maxPositionSize_,
        uint256 maxOpenInterest_,
        uint256 maxAccountNotional_
    ) external onlyRole(ADMIN_ROLE) {
        if (marketExists[marketId]) revert MarketAlreadyExists(marketId);
        if (maintenanceMarginBps_ < 50 || maintenanceMarginBps_ >= initialMarginBps_) revert ZeroAmount();
        if (initialMarginBps_ < 100 || initialMarginBps_ > BPS_DENOMINATOR) revert ZeroAmount();
        if (maxLeverage_ == 0 || maxLeverage_ > MAX_LEVERAGE) revert ZeroAmount();
        if (takerFeeBps_ > MAX_FEE_BPS) revert ZeroAmount();
        if (maxPositionSize_ == 0) revert ZeroAmount();
        if (maxOpenInterest_ < maxPositionSize_ || maxAccountNotional_ == 0) revert InvalidRiskLimit();

        markets[marketId] = MarketConfig({
            maintenanceMarginBps: maintenanceMarginBps_,
            initialMarginBps: initialMarginBps_,
            takerFeeBps: takerFeeBps_,
            maxLeverage: maxLeverage_,
            maxPositionSize: maxPositionSize_,
            maxOpenInterest: maxOpenInterest_,
            maxAccountNotional: maxAccountNotional_,
            active: true
        });
        marketExists[marketId] = true;
        marketList.push(marketId);

        emit MarketConfigured(marketId, maxLeverage_, maxPositionSize_);
    }

    /// @notice Open or close a market to new positions. Existing positions
    ///         can always be closed and liquidated.
    function setMarketActive(bytes32 marketId, bool active_) external onlyRole(ADMIN_ROLE) {
        if (!marketExists[marketId]) revert MarketDoesNotExist(marketId);
        markets[marketId].active = active_;
    }

    /// @notice Change a market's taker fee and risk caps (bounded).
    function updateMarket(
        bytes32 marketId,
        uint256 takerFeeBps_,
        uint256 maxPositionSize_,
        uint256 maxOpenInterest_,
        uint256 maxAccountNotional_
    ) external onlyRole(ADMIN_ROLE) {
        if (!marketExists[marketId]) revert MarketDoesNotExist(marketId);
        if (takerFeeBps_ > MAX_FEE_BPS) revert ZeroAmount();
        if (maxPositionSize_ == 0 || maxOpenInterest_ < maxPositionSize_ || maxAccountNotional_ == 0) {
            revert InvalidRiskLimit();
        }
        MarketConfig storage m = markets[marketId];
        m.takerFeeBps = takerFeeBps_;
        m.maxPositionSize = maxPositionSize_;
        m.maxOpenInterest = maxOpenInterest_;
        m.maxAccountNotional = maxAccountNotional_;
    }

    function setLiquidationParams(uint256 feeBps, uint256 rewardBps) external onlyRole(ADMIN_ROLE) {
        if (feeBps > MAX_FEE_BPS || rewardBps > MAX_FEE_BPS) revert ZeroAmount();
        liquidationFeeBps = feeBps;
        liquidatorRewardBps = rewardBps;
    }

    function setLiquidationChallengeParams(
        uint256 challengeWindow_,
        uint256 bondBps_
    ) external onlyRole(ADMIN_ROLE) {
        if (challengeWindow_ == 0 || challengeWindow_ > MAX_LIQUIDATION_CHALLENGE_WINDOW) {
            revert ZeroAmount();
        }
        if (bondBps_ == 0 || bondBps_ > MAX_LIQUIDATOR_BOND_BPS) revert ZeroAmount();
        liquidationChallengeWindow = challengeWindow_;
        liquidatorBondBps = bondBps_;
    }

    /// @notice Set the mark freshness window and per-round deviation bound.
    /// @dev Bounds: age in [5 minutes, 24 hours], deviation in [1%, 20%].
    function setOracleParams(uint256 maxPriceAge_, uint256 maxPriceDeviationBps_)
        external
        onlyRole(ADMIN_ROLE)
    {
        if (
            maxPriceAge_ < MIN_PRICE_AGE_BOUND ||
            maxPriceAge_ > MAX_PRICE_AGE_BOUND ||
            maxPriceDeviationBps_ < MIN_DEVIATION_BPS_BOUND ||
            maxPriceDeviationBps_ > MAX_DEVIATION_BPS_BOUND
        ) revert OracleParamsOutOfBounds();
        maxPriceAge = maxPriceAge_;
        maxPriceDeviationBps = maxPriceDeviationBps_;
    }

    /**
     * @notice Anchor the first accepted mark for a market.
     * @dev Must be set before the first {submitMarkPrice}; the first price is
     *      bounded against this anchor, closing the "first price has no
     *      deviation bound" gap. It cannot be changed once the first mark has
     *      been accepted.
     */
    function setInitialMarkPrice(bytes32 marketId, uint256 price) external onlyRole(ADMIN_ROLE) {
        if (!marketExists[marketId]) revert MarketDoesNotExist(marketId);
        if (price == 0) revert PriceZero(marketId);
        // One-shot: the anchor is the first-mark bound, so it must not be
        // re-settable while no mark has been submitted yet (red-team F-2.3).
        if (initialMarkPrice[marketId] != 0) revert InitialPriceAlreadySet(marketId);
        initialMarkPrice[marketId] = price;
    }

    // -----------------------------------------------------------------------
    // Oracle (ORACLE_ROLE)
    // -----------------------------------------------------------------------

    /**
     * @notice Submit a quorum-signed median mark price.
     * @dev FRESHNESS SEMANTICS: {MarkPrice.timestamp} is the block time at
     *      which the aggregator's submission was accepted. It is **not** the
     *      time the price was observed off chain. The contract cannot tell
     *      whether the aggregator re-submitted a stale observation; the real
     *      freshness guarantee lives in the aggregator and the committee. The
     *      on-chain check is a liveness tripwire.
     *
     *      The 5% (or {maxPriceDeviationBps}) bound is relative to the last
     *      accepted round. Consecutive moves compound, so a committee that
     *      signs a slow walk can move the mark anywhere. That is the stated
     *      trust assumption: the committee is the oracle. The per-round bound
     *      stops a single jump; the challenge path (same round, competing
     *      proof) is the only on-chain check on equivocation.
     */
    function submitMarkPrice(
        bytes32 market,
        uint256 price,
        uint256 round,
        bytes calldata proof
    ) external onlyRole(ORACLE_ROLE) {
        if (!marketExists[market]) revert MarketDoesNotExist(market);
        if (price == 0) revert PriceZero(market);
        if (committeeVerifier == address(0)) revert InvalidCommitteeVerifier();

        PerpetualTypes.MarkPrice storage mp = markPrices[market];
        if (round <= mp.oracleRound) revert StaleOracleRound(round, mp.oracleRound);
        if (round > mp.oracleRound + MAX_ORACLE_ROUND_STEP) {
            revert StaleOracleRound(round, mp.oracleRound);
        }

        bytes32 digest = _oracleDigest(market, price, round);
        (bool valid, ) = IBridgeVerifier(committeeVerifier).verify(digest, proof);
        if (!valid) revert OracleProofInvalid(market);

        uint256 lastPrice = _lastPrice[market];
        if (lastPrice == 0) {
            uint256 anchor = initialMarkPrice[market];
            if (anchor == 0) revert InitialPriceNotSet(market);
            _checkDeviation(price, anchor);
        } else {
            _checkDeviation(price, lastPrice);
        }

        mp.price = price;
        mp.timestamp = block.timestamp;
        mp.oracleRound = round;
        _lastPrice[market] = price;

        emit MarkPriceSubmitted(market, price, round);
    }

    function _checkDeviation(uint256 price, uint256 anchor) internal view {
        uint256 deviation = price > anchor
            ? ((price - anchor) * BPS_DENOMINATOR) / anchor
            : ((anchor - price) * BPS_DENOMINATOR) / anchor;
        if (deviation > maxPriceDeviationBps) {
            revert PriceDeviationExceedsMax(price, anchor, maxPriceDeviationBps);
        }
    }

    function _oracleDigest(bytes32 market, uint256 price, uint256 round)
        internal
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(ORACLE_PRICE_DOMAIN, block.chainid, address(this), market, price, round)
        );
    }

    function getMarkPrice(bytes32 market) external view returns (uint256 price, uint256 timestamp, uint256 round) {
        PerpetualTypes.MarkPrice storage mp = markPrices[market];
        return (mp.price, mp.timestamp, mp.oracleRound);
    }

    // -----------------------------------------------------------------------
    // Account Management
    // -----------------------------------------------------------------------

    function depositMargin(uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();

        collateralToken.safeTransferFrom(_msgSender(), address(this), amount);

        PerpetualTypes.Account storage account = accounts[_msgSender()];
        if (account.lastUpdated == 0) {
            account.lastUpdated = block.timestamp;
            emit AccountCreated(_msgSender());
        }

        account.totalCollateral += amount;
        totalTraderCollateral += amount;
        _recalculateAccount(_msgSender(), false);
        _assertSolvent();

        emit MarginDeposited(_msgSender(), amount, account.totalCollateral);
    }

    function withdrawMargin(uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();

        PerpetualTypes.Account storage account = accounts[_msgSender()];
        if (account.lastUpdated == 0) revert AccountNotFound(_msgSender());
        if (_liquidationLockCount[_msgSender()] > 0) revert AccountLiquidationLocked(_msgSender());

        // Refresh BEFORE the solvency check: stored PnL is stale after a mark
        // move (audit HIGH-1). requireFresh=true rejects a stale mark.
        _recalculateAccount(_msgSender(), true);

        // The recalculate above ran with requireFresh=true, so a stale mark
        // already reverted here. Without that, a trader could withdraw excess
        // collateral against a frozen price and leave the fund to absorb the
        // mark-down (red-team F-1.9).

        uint256 required = _calculateMinimumCollateral(_msgSender());
        if (account.totalCollateral < amount) revert InsufficientCollateral(amount, account.totalCollateral);

        uint256 remainingCollateral = account.totalCollateral - amount;
        if (account.maintenanceMarginRequired > 0 && remainingCollateral < required) {
            revert InsufficientCollateral(required, remainingCollateral);
        }

        account.totalCollateral = remainingCollateral;
        totalTraderCollateral -= amount;
        _recalculateAccount(_msgSender(), false);

        collateralToken.safeTransfer(_msgSender(), amount);
        _assertSolvent();

        emit MarginWithdrawn(_msgSender(), amount, account.totalCollateral);
    }

    // -----------------------------------------------------------------------
    // Position Management
    // -----------------------------------------------------------------------

    /**
     * @notice Open a position at the oracle mark price.
     * @dev `entryPrice` is the trader's acceptable price, not the executed
     *      price. A long fills only at or below it; a short only at or above
     *      it. The executed price is always `markPrices[market].price`.
     */
    function openPosition(
        bytes32 market,
        uint8 side,
        uint256 size,
        uint256 entryPrice,
        uint256 leverage,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external nonReentrant whenNotPaused {
        address trader = _msgSender();

        _useNonce(trader, nonce);
        if (block.timestamp > deadline) revert DeadlineExpired(deadline);

        bytes32 structHash = keccak256(
            abi.encode(
                OPEN_POSITION_TYPEHASH,
                trader,
                market,
                side,
                size,
                entryPrice,
                leverage,
                deadline,
                nonce
            )
        );
        _verifySignature(trader, structHash, signature);

        _openPosition(trader, market, side, size, entryPrice, leverage);
    }

    function closePosition(
        bytes32 positionId,
        uint256 exitPrice,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external nonReentrant whenNotPaused {
        address trader = _msgSender();

        _useNonce(trader, nonce);
        if (block.timestamp > deadline) revert DeadlineExpired(deadline);

        bytes32 structHash = keccak256(
            abi.encode(
                CLOSE_POSITION_TYPEHASH,
                trader,
                positionId,
                exitPrice,
                deadline,
                nonce
            )
        );
        _verifySignature(trader, structHash, signature);

        _closePosition(trader, positionId, exitPrice);
    }

    function addMarginToPosition(
        bytes32 positionId,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external nonReentrant whenNotPaused {
        address trader = _msgSender();

        _useNonce(trader, nonce);
        if (block.timestamp > deadline) revert DeadlineExpired(deadline);

        bytes32 structHash = keccak256(
            abi.encode(
                ADD_MARGIN_TYPEHASH,
                trader,
                positionId,
                amount,
                deadline,
                nonce
            )
        );
        _verifySignature(trader, structHash, signature);

        PerpetualTypes.Position storage position = positions[positionId];
        if (position.trader != trader) revert PositionNotFound(positionId);
        if (_liquidationLockCount[trader] > 0) revert AccountLiquidationLocked(trader);

        collateralToken.safeTransferFrom(trader, address(this), amount);

        PerpetualTypes.Account storage account = accounts[trader];
        account.totalCollateral += amount;
        totalTraderCollateral += amount;
        _recalculateAccount(trader, false);
        _assertSolvent();

        emit MarginDeposited(trader, amount, account.totalCollateral);
    }

    // -----------------------------------------------------------------------
    // Liquidation (LIQUIDATOR_ROLE)
    // -----------------------------------------------------------------------

    /**
     * @notice Open a PROVISIONAL liquidation.
     * @dev The liquidation is not applied yet — it stays challengeable for
     *      {liquidationChallengeWindow}. The liquidator posts a bond.
     *
     *      A stale mark does NOT block liquidation: an outage must not let bad
     *      debt accrue. Settlement uses the last accepted mark and emits
     *      {StaleSettlement}. Opens and closes remain blocked while stale.
     */
    function liquidatePosition(bytes32 positionId) external nonReentrant whenNotPaused onlyRole(LIQUIDATOR_ROLE) {
        if (_liquidationActive(positionId)) revert LiquidationPending(positionId);

        PerpetualTypes.Position storage position = positions[positionId];
        if (position.size == 0) revert PositionNotFound(positionId);
        if (position.trader == _msgSender()) revert CannotLiquidateOwnPosition();

        PerpetualTypes.Account storage account = accounts[position.trader];
        if (account.lastUpdated == 0) revert AccountNotFound(position.trader);

        _recalculateAccount(position.trader, false);

        if (account.healthFactor >= HEALTH_PRECISION) {
            revert PositionNotLiquidatable(positionId, account.healthFactor);
        }

        PerpetualTypes.MarkPrice storage mp = markPrices[position.market];
        if (mp.price == 0) revert PriceZero(position.market);

        bool stale = block.timestamp > mp.timestamp + maxPriceAge;
        uint256 markPrice = mp.price;
        uint256 markRound = mp.oracleRound;

        bool usePartial = position.size >= 1e18;
        uint256 liquidatedSize;
        uint256 remainingSize;

        if (usePartial) {
            uint256 ratio = PerpetualAccounting.partialLiquidationRatio(account.healthFactor);
            liquidatedSize = (position.size * ratio) / BPS_DENOMINATOR;
            if (liquidatedSize == 0) liquidatedSize = position.size / 5;
            if (liquidatedSize > position.size) liquidatedSize = position.size;
            remainingSize = position.size - liquidatedSize;
        } else {
            liquidatedSize = position.size;
            remainingSize = 0;
        }

        int256 realizedPnl = PerpetualAccounting.calculatePnL(
            position.side,
            liquidatedSize,
            position.entryPrice,
            markPrice
        );

        // Liquidation amounts are paid from/received into collateral tokens
        // (XOM), so the position value used for the bps fees is its size.
        uint256 positionValue = liquidatedSize;
        uint256 liquidatorReward = (positionValue * liquidatorRewardBps) / BPS_DENOMINATOR;
        uint256 insuranceFee = (positionValue * liquidationFeeBps) / BPS_DENOMINATOR;
        uint256 bond = (positionValue * liquidatorBondBps) / BPS_DENOMINATOR;
        if (bond == 0) revert ZeroAmount();

        PerpetualTypes.ProvisionalLiquidation storage liq = provisionalLiquidations[positionId];
        liq.positionId = positionId;
        liq.liquidator = _msgSender();
        liq.market = position.market;
        liq.markPrice = markPrice;
        liq.markRound = markRound;
        liq.bond = bond;
        liq.raisedAt = block.timestamp;
        liq.liquidatedSize = liquidatedSize;
        liq.remainingSize = remainingSize;
        liq.reward = liquidatorReward;
        liq.insuranceFee = insuranceFee;
        liq.realizedPnl = realizedPnl;
        liq.finalized = false;
        liq.reversed = false;
        liq.cancelled = false;
        liq.pausedAccumAtRaise = _pausedSecondsNow();
        liq.windowAtRaise = liquidationChallengeWindow;

        _liquidationLockCount[position.trader]++;

        if (bond > 0) {
            collateralToken.safeTransferFrom(_msgSender(), address(this), bond);
            totalBondEscrowed += bond;
        }

        _assertSolvent();
        emit LiquidationProvisional(positionId, _msgSender(), bond, block.timestamp);
        if (stale) emit StaleSettlement(positionId, markPrice, mp.timestamp);
    }

    /**
     * @notice Apply, cancel on recovery, or cancel on expiry a provisional
     *         liquidation. Permissionless.
     * @dev Three outcomes:
     *      1. The account is healthy at the current mark -> cancel, return the
     *         bond to the liquidator, no fee. (MEDIUM-3.)
     *      2. The finalize deadline + grace has passed -> anyone may cancel;
     *         bond returned, position liquidatable again at the fresh mark.
     *      3. Still unhealthy and inside the grace -> apply the snapshot.
     *      The raise-time price is preserved for outcome 3; re-pricing at
     *      finalize would make the challenge window meaningless.
     */
    function finalizeLiquidation(bytes32 positionId) external nonReentrant whenNotPaused {
        PerpetualTypes.ProvisionalLiquidation storage liq = provisionalLiquidations[positionId];
        if (liq.raisedAt == 0 || liq.finalized || liq.reversed || liq.cancelled) {
            revert LiquidationNotFound(positionId);
        }
        if (block.timestamp < _challengeDeadline(liq)) {
            revert LiquidationNotFinalizable(positionId, liq.raisedAt);
        }
        if (positions[positionId].size == 0) revert PositionNotFound(positionId);

        address trader = positions[positionId].trader;
        _recalculateAccount(trader, false);

        if (accounts[trader].healthFactor >= HEALTH_PRECISION) {
            _cancelLiquidation(liq, positionId, trader, true);
            return;
        }

        if (block.timestamp > _challengeDeadline(liq) + FINALIZE_GRACE) {
            _cancelLiquidation(liq, positionId, trader, false);
            return;
        }

        address liquidator = liq.liquidator;
        uint256 bond = liq.bond;
        uint256 liquidatedSize = liq.liquidatedSize;
        uint256 remainingSize = liq.remainingSize;
        int256 realizedPnl = liq.realizedPnl;

        liq.finalized = true;
        _liquidationLockCount[trader]--;
        if (bond > 0) {
            totalBondEscrowed -= bond;
            collateralToken.safeTransfer(liquidator, bond);
        }

        _applyLiquidation(positionId, liq);
        _assertSolvent();

        emit PositionLiquidated(positionId, trader, liquidator, liquidatedSize, remainingSize, realizedPnl);
        emit LiquidationFinalized(positionId, liquidator);
    }

    /// @dev Shared cancel path: unlock, return the bond, mark cancelled.
    function _cancelLiquidation(
        PerpetualTypes.ProvisionalLiquidation storage liq,
        bytes32 positionId,
        address trader,
        bool onRecovery
    ) internal {
        address liquidator = liq.liquidator;
        uint256 bond = liq.bond;
        liq.cancelled = true;
        _liquidationLockCount[trader]--;
        if (bond > 0) {
            totalBondEscrowed -= bond;
            collateralToken.safeTransfer(liquidator, bond);
        }
        _assertSolvent();
        if (onRecovery) {
            emit LiquidationCancelledOnRecovery(positionId, liquidator, bond);
        } else {
            emit LiquidationCancelledExpired(positionId, _msgSender(), liquidator, bond);
        }
    }

    /**
     * @notice Challenge a provisional liquidation with proof that the mark
     *         price used was an outlier.
     * @dev Permissionless and deliberately NOT pause-gated: a pauser must not
     *      be able to block the challenge path.
     */
    function challengeLiquidation(
        bytes32 positionId,
        uint256 honestPrice,
        uint256 honestRound,
        bytes calldata proof
    ) external nonReentrant {
        PerpetualTypes.ProvisionalLiquidation storage liq = provisionalLiquidations[positionId];
        if (liq.raisedAt == 0 || liq.finalized || liq.reversed || liq.cancelled) {
            revert LiquidationNotFound(positionId);
        }
        if (block.timestamp >= _challengeDeadline(liq)) {
            revert ChallengeWindowElapsed(positionId);
        }
        if (honestRound != liq.markRound) revert RoundMismatch(honestRound, liq.markRound);

        bytes32 digest = _oracleDigest(liq.market, honestPrice, honestRound);
        (bool valid, ) = IBridgeVerifier(committeeVerifier).verify(digest, proof);
        if (!valid) revert OracleProofInvalid(liq.market);

        uint256 markPrice = liq.markPrice;
        uint256 deviation = honestPrice > markPrice
            ? ((honestPrice - markPrice) * BPS_DENOMINATOR) / markPrice
            : ((markPrice - honestPrice) * BPS_DENOMINATOR) / markPrice;
        if (deviation < CHALLENGE_DEVIATION_BPS) revert ChallengeRejected(positionId);

        address trader = positions[positionId].trader;
        uint256 bond = liq.bond;
        liq.reversed = true;
        _liquidationLockCount[trader]--;
        if (bond > 0) {
            totalBondEscrowed -= bond;
            collateralToken.safeTransfer(_msgSender(), bond);
        }
        _assertSolvent();

        emit LiquidationChallenged(positionId, _msgSender(), bond);
    }

    /// @notice Deadline at which the challenge window closes and finalize opens.
    function challengeDeadline(bytes32 positionId) external view returns (uint256) {
        PerpetualTypes.ProvisionalLiquidation storage liq = provisionalLiquidations[positionId];
        if (liq.raisedAt == 0) return 0;
        return _challengeDeadline(liq);
    }

    /// @notice Read the parts of a provisional liquidation an operator needs.
    /// @dev The full record is private to keep the deployed bytecode under the
    ///      EIP-170 limit; the omitted fields are internal accounting values.
    function getProvisionalLiquidation(bytes32 positionId)
        external
        view
        returns (
            address liquidator,
            uint256 markPrice,
            uint256 markRound,
            uint256 bond,
            uint256 raisedAt,
            uint256 liquidatedSize,
            uint256 remainingSize,
            uint256 reward,
            uint256 insuranceFee,
            int256 realizedPnl,
            bool finalized,
            bool reversed,
            bool cancelled
        )
    {
        PerpetualTypes.ProvisionalLiquidation storage liq = provisionalLiquidations[positionId];
        return (
            liq.liquidator,
            liq.markPrice,
            liq.markRound,
            liq.bond,
            liq.raisedAt,
            liq.liquidatedSize,
            liq.remainingSize,
            liq.reward,
            liq.insuranceFee,
            liq.realizedPnl,
            liq.finalized,
            liq.reversed,
            liq.cancelled
        );
    }

    /// @notice Deadline after which anyone may cancel an un-finalized liquidation.
    function finalizeDeadline(bytes32 positionId) external view returns (uint256) {
        PerpetualTypes.ProvisionalLiquidation storage liq = provisionalLiquidations[positionId];
        if (liq.raisedAt == 0 || liq.finalized || liq.reversed || liq.cancelled) return 0;
        return _challengeDeadline(liq) + FINALIZE_GRACE;
    }

    function _liquidationActive(bytes32 positionId) internal view returns (bool) {
        PerpetualTypes.ProvisionalLiquidation storage liq = provisionalLiquidations[positionId];
        return liq.raisedAt != 0 && !liq.finalized && !liq.reversed && !liq.cancelled;
    }

    /**
     * @notice Apply a finalized liquidation snapshot.
     * @dev The body lives in {PerpetualAccounting} to keep this contract under
     *      the EIP-170 limit. Realised PnL is settled against the insurance
     *      fund; the reward is paid from the trader's collateral, capped.
     */
    function _applyLiquidation(bytes32 positionId, PerpetualTypes.ProvisionalLiquidation storage liq) internal {
        (uint256 removedOpenInterest, uint256 credited, uint256 debited) =
            PerpetualAccounting.applyLiquidation(
                accounts,
                userPositions,
                positions,
                markPrices,
                openInterest,
                insuranceFund,
                collateralToken,
                positionId,
                liq
            );
        if (removedOpenInterest > 0) totalOpenInterest -= removedOpenInterest;
        totalTraderCollateral += credited;
        totalTraderCollateral -= debited;
    }

    // -----------------------------------------------------------------------
    // Insurance Fund
    // -----------------------------------------------------------------------

    function depositInsurance(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        collateralToken.safeTransferFrom(_msgSender(), address(this), amount);
        insuranceFund.balance += amount;
        insuranceFund.totalContributions += amount;
        _assertSolvent();
        emit InsuranceContributed(amount, insuranceFund.balance);
    }

    function withdrawInsurance(uint256 amount) external nonReentrant whenNotPaused onlyRole(INSURANCE_MANAGER_ROLE) {
        if (amount == 0) revert ZeroAmount();
        if (insuranceTreasury == address(0)) revert InsuranceTreasuryNotSet();
        if (amount > insuranceFund.balance) revert NotEnoughInsuranceFund(amount, insuranceFund.balance);
        uint256 remaining = insuranceFund.balance - amount;
        if (totalOpenInterest > 0) {
            uint256 required = (totalOpenInterest * coverageRatioBps) / BPS_DENOMINATOR;
            if (remaining < required) revert InsufficientInsuranceCoverage(required, remaining);
        }
        insuranceFund.balance = remaining;
        collateralToken.safeTransfer(insuranceTreasury, amount);
        _assertSolvent();
        emit InsuranceWithdrawn(_msgSender(), amount, insuranceFund.balance);
    }

    // -----------------------------------------------------------------------
    // Pause
    // -----------------------------------------------------------------------

    function pause() external {
        if (!hasRole(PAUSER_ROLE, _msgSender())) {
            _checkRole(ADMIN_ROLE);
        }
        delete unpauseEligibleAt;
        if (pauseStartedAt == 0) pauseStartedAt = block.timestamp;
        _pause();
    }

    function requestUnpause() external onlyRole(UNPAUSER_ROLE) {
        // Never overwrite a standing request. With more than one UNPAUSER, a
        // holder could otherwise re-request the instant the window became
        // eligible and hold the contract paused forever (F-4.9 / G2-2.2).
        // pause() clears the request, so each pause still gets a fresh delay.
        if (unpauseEligibleAt == 0) {
            unpauseEligibleAt = block.timestamp + unpauseDelay;
        }
        emit UnpauseRequested(_msgSender(), unpauseEligibleAt);
    }

    function cancelUnpause() external onlyRole(ADMIN_ROLE) {
        delete unpauseEligibleAt;
        emit UnpauseCancelled(_msgSender());
    }

    function setUnpauseDelay(uint256 delay) external onlyRole(ADMIN_ROLE) {
        if (delay < MIN_UNPAUSE_DELAY || delay > MAX_UNPAUSE_DELAY) {
            revert UnpauseDelayOutOfBounds(delay);
        }
        unpauseDelay = delay;
    }

    function unpause() external {
        // ADMIN may resume immediately; a UNPAUSER must have requested it and
        // waited out the delay. Both paths share the final three statements.
        if (!hasRole(ADMIN_ROLE, _msgSender())) {
            _checkRole(UNPAUSER_ROLE);
            uint256 eligibleAt = unpauseEligibleAt;
            if (eligibleAt == 0) revert UnpauseNotRequested();
            if (block.timestamp < eligibleAt) revert UnpauseNotEligible(eligibleAt);
        }
        delete unpauseEligibleAt;
        _recordUnpaused();
        _unpause();
    }

    function _recordUnpaused() internal {
        if (pauseStartedAt != 0) {
            pausedTimeAccumulated += block.timestamp - pauseStartedAt;
            pauseStartedAt = 0;
        }
    }

    function _pausedSecondsNow() internal view returns (uint256) {
        return pausedTimeAccumulated + (pauseStartedAt != 0 ? block.timestamp - pauseStartedAt : 0);
    }

    function _challengeDeadline(PerpetualTypes.ProvisionalLiquidation storage liq) internal view returns (uint256) {
        return liq.raisedAt + liq.windowAtRaise + (_pausedSecondsNow() - liq.pausedAccumAtRaise);
    }

    // -----------------------------------------------------------------------
    // Views
    // -----------------------------------------------------------------------

    function getAccount(address trader) external view returns (PerpetualTypes.Account memory) {
        return accounts[trader];
    }

    function getPosition(bytes32 positionId) external view returns (PerpetualTypes.Position memory) {
        return positions[positionId];
    }

    function getUserPositions(address trader) external view returns (bytes32[] memory) {
        return userPositions[trader];
    }

    function getMarketCount() external view returns (uint256) {
        return marketList.length;
    }

    function getInsuranceFund() external view returns (PerpetualTypes.InsuranceFundState memory) {
        return insuranceFund;
    }

    function isLiquidatable(address trader) external view returns (bool) {
        PerpetualTypes.Account storage account = accounts[trader];
        if (account.lastUpdated == 0) return false;
        return account.healthFactor < HEALTH_PRECISION;
    }

    // -----------------------------------------------------------------------
    // Internal: Position Management
    // -----------------------------------------------------------------------

    function _openPosition(
        address trader,
        bytes32 market,
        uint8 side,
        uint256 size,
        uint256 acceptablePrice,
        uint256 leverage
    ) internal {
        if (_liquidationLockCount[trader] > 0) revert AccountLiquidationLocked(trader);
        if (!marketExists[market]) revert MarketDoesNotExist(market);
        MarketConfig storage marketCfg = markets[market];
        if (!marketCfg.active) revert MarketNotActive(market);

        PerpetualTypes.MarkPrice storage mp = markPrices[market];
        uint256 entryPrice = mp.price;
        if (entryPrice == 0) revert PriceZero(market);
        if (block.timestamp > mp.timestamp + maxPriceAge) revert PriceStale(market, mp.timestamp);
        if (side != 0 && side != 1) revert InvalidSide(side);
        // minPositionSize is > 0, so this also rejects size == 0.
        if (size < minPositionSize) revert PositionSizeTooSmall(size, minPositionSize);
        if (leverage == 0 || leverage > marketCfg.maxLeverage) revert LeverageExceedsMax(leverage, marketCfg.maxLeverage);
        if (size > marketCfg.maxPositionSize) revert PositionSizeExceedsMax(size, marketCfg.maxPositionSize);
        if (acceptablePrice == 0) revert InvalidAcceptablePrice();
        // Long fills at or below the acceptable price; short at or above it.
        if (side == 0 ? entryPrice > acceptablePrice : entryPrice < acceptablePrice) {
            revert AcceptablePriceNotMet(entryPrice, acceptablePrice);
        }

        PerpetualTypes.Account storage account = accounts[trader];
        if (account.lastUpdated == 0) {
            account.lastUpdated = block.timestamp;
            emit AccountCreated(trader);
        }
        if (account.positionCount >= MAX_POSITIONS_PER_ACCOUNT) {
            revert TooManyPositions(trader, MAX_POSITIONS_PER_ACCOUNT);
        }

        // Token-denominated accounting: the position's notional, margin and
        // fee are amounts of the collateral token (XOM), so every ledger
        // compares like units. `size` is already in XOM base units.
        uint256 notionalValue = size;
        uint256 leverageMargin = size / leverage;
        uint256 floorMargin = (size * marketCfg.initialMarginBps) / BPS_DENOMINATOR;
        uint256 initialMargin = leverageMargin > floorMargin ? leverageMargin : floorMargin;
        uint256 maintenanceMargin = (size * marketCfg.maintenanceMarginBps) / BPS_DENOMINATOR;

        if (initialMargin == 0) revert ZeroInitialMargin();

        // Refresh before the gate: `totalCollateral` is the deposit, not free
        // equity. Without this, one deposit backs many positions each at the
        // per-position margin limit, and an already-underwater account can
        // keep opening.
        // requireFresh=true: a new position may not be opened against an
        // account whose OTHER open positions sit on a stale mark (audit
        // 2026-12-14 LOW-6). For a single-market account this is identical to
        // the entryPrice freshness check above.
        _recalculateAccount(trader, true);
        if (account.positionCount > 0 && account.healthFactor < HEALTH_PRECISION) {
            revert AccountUnhealthy(trader, account.healthFactor);
        }

        uint256 fee = (notionalValue * marketCfg.takerFeeBps) / BPS_DENOMINATOR;
        uint256 requiredCollateral = initialMargin + fee;
        uint256 freeMargin = account.availableMargin;
        if (freeMargin < requiredCollateral) {
            revert InsufficientMargin(requiredCollateral, freeMargin);
        }

        uint256 wouldBeAccountNotional = account.totalNotional + notionalValue;
        if (wouldBeAccountNotional > marketCfg.maxAccountNotional) {
            revert AccountNotionalCapExceeded(trader, wouldBeAccountNotional, marketCfg.maxAccountNotional);
        }
        uint256 wouldBeOpenInterest = openInterest[market] + notionalValue;
        if (wouldBeOpenInterest > marketCfg.maxOpenInterest) {
            revert OpenInterestCapExceeded(market, wouldBeOpenInterest, marketCfg.maxOpenInterest);
        }
        if (coverageRatioBps > 0) {
            // The fund is shared by every market, so the coverage floor must
            // be measured against the WHOLE book. Checking only this market
            // let N markets each pass at 10x the fund and over-commit it N
            // times (red-team F-8.3).
            uint256 wouldBeTotalOpenInterest = totalOpenInterest + notionalValue;
            uint256 requiredCoverage = (wouldBeTotalOpenInterest * coverageRatioBps) / BPS_DENOMINATOR;
            if (requiredCoverage > insuranceFund.balance) {
                revert InsufficientInsuranceCoverage(requiredCoverage, insuranceFund.balance);
            }
        }

        bytes32 positionId = keccak256(abi.encode(trader, market, side, block.timestamp, block.number, userNonces[trader]));

        positions[positionId] = PerpetualTypes.Position({
            market: market,
            trader: trader,
            side: side,
            size: size,
            entryPrice: entryPrice,
            leverage: leverage,
            notionalValue: notionalValue,
            initialMargin: initialMargin,
            maintenanceMargin: maintenanceMargin,
            unrealizedPnL: 0,
            openedAt: block.timestamp,
            lastUpdated: block.timestamp
        });

        userPositions[trader].push(positionId);
        openInterest[market] += notionalValue;
        totalOpenInterest += notionalValue;

        account.usedMargin += initialMargin;
        account.maintenanceMarginRequired += maintenanceMargin;
        account.totalNotional += notionalValue;
        account.positionCount++;

        if (fee > 0) {
            _chargeFee(trader, positionId, fee, true);
        }

        _recalculateAccount(trader, false);
        _assertSolvent();

        emit PositionOpened(positionId, trader, market, side, size, entryPrice, leverage);
    }

    function _closePosition(address trader, bytes32 positionId, uint256 acceptablePrice) internal {
        if (_liquidationLockCount[trader] > 0) revert AccountLiquidationLocked(trader);
        PerpetualTypes.Position storage position = positions[positionId];
        if (position.size == 0) revert PositionNotFound(positionId);
        if (position.trader != trader) revert PositionNotFound(positionId);

        PerpetualTypes.MarkPrice storage mp = markPrices[position.market];
        uint256 exitPrice = mp.price;
        if (exitPrice == 0) revert PriceZero(position.market);
        if (block.timestamp > mp.timestamp + maxPriceAge) revert PriceStale(position.market, mp.timestamp);
        if (acceptablePrice == 0) revert InvalidAcceptablePrice();
        // Long close sells at or above the acceptable price; short close buys
        // back at or below it.
        if (position.side == 0 ? exitPrice < acceptablePrice : exitPrice > acceptablePrice) {
            revert AcceptablePriceNotMet(exitPrice, acceptablePrice);
        }

        int256 realizedPnl = _calculatePnL(position.side, position.size, position.entryPrice, exitPrice);
        uint256 fee = (position.notionalValue * markets[position.market].takerFeeBps) / BPS_DENOMINATOR;

        PerpetualTypes.Account storage account = accounts[trader];
        if (realizedPnl >= 0) {
            _creditProfit(positionId, account, uint256(realizedPnl), position.initialMargin);
        } else {
            _debitLoss(positionId, account, uint256(-realizedPnl));
        }
        if (fee > 0) {
            _chargeFee(trader, positionId, fee, false);
        }

        _removePosition(positionId, trader);
        _recalculateAccount(trader, false);
        _assertSolvent();

        emit PositionClosed(positionId, trader, realizedPnl, exitPrice);
    }

    function _removePosition(bytes32 positionId, address trader) internal {
        (uint256 removedNotional, bytes32 market) = PerpetualAccounting.removePosition(
            accounts, userPositions, positions, positionId, trader
        );
        if (removedNotional > 0) {
            totalOpenInterest -= removedNotional;
            openInterest[market] -= removedNotional;
        }
    }

    // -----------------------------------------------------------------------
    // Internal: Accounting
    // -----------------------------------------------------------------------

    /// @dev Credit a realised profit, capped by the insurance fund and by the
    ///      position's margin fixed at open. The cap is deliberately NOT the
    ///      live account balance: a deposit made after the outcome is known
    ///      would raise it (G2-1.1).
    function _creditProfit(
        bytes32 positionId,
        PerpetualTypes.Account storage account,
        uint256 requested,
        uint256 maxCredit
    ) internal {
        uint256 credited = PerpetualAccounting.creditProfit(
            account, insuranceFund, positionId, requested, maxCredit
        );
        totalTraderCollateral += credited;
    }

    /// @dev Debit a realised loss, capped at the account's collateral. The
    ///      uncovered part is recorded and emitted, never silently forgiven.
    function _debitLoss(bytes32 positionId, PerpetualTypes.Account storage account, uint256 loss) internal {
        uint256 paid = PerpetualAccounting.debitLoss(account, insuranceFund, positionId, loss);
        totalTraderCollateral -= paid;
    }

    /// @dev Charge a per-market taker fee into the insurance fund.
    function _chargeFee(address trader, bytes32 positionId, uint256 fee, bool isOpen) internal {
        uint256 paid = PerpetualAccounting.chargeFee(
            accounts[trader], insuranceFund, trader, positionId, fee, isOpen
        );
        totalTraderCollateral -= paid;
    }

    /// @dev The solvency invariant. A violation is a bug; it reverts the
    ///      transaction rather than compounding.
    function _assertSolvent() internal view {
        uint256 liabilities = totalTraderCollateral + insuranceFund.balance + totalBondEscrowed;
        uint256 assets = collateralToken.balanceOf(address(this));
        if (liabilities > assets) revert SolvencyViolation(liabilities, assets);
    }

    /// @dev Recompute the account. `requireFresh` makes the shared loop revert
    ///      on a mark older than {maxPriceAge}; only the margin path sets it, so
    ///      a withdrawal cannot be settled at a price the P&L paths reject
    ///      (red-team F-1.9) while liquidation keeps its stale-settlement mode.
    function _recalculateAccount(address trader, bool requireFresh) internal {
        PerpetualAccounting.recalculate(
            accounts,
            userPositions,
            positions,
            markPrices,
            trader,
            requireFresh ? maxPriceAge : 0,
            requireFresh
        );
    }

    /// @dev The withdrawal floor. Two requirements must hold after a
    ///      withdrawal: the maintenance floor (maintenance margin plus any
    ///      unrealised loss) and the INITIAL-margin floor, so a trader cannot
    ///      withdraw the margin that backs their positions and turn a 100x
    ///      position into a 196x one (red-team F-8.1).
    function _calculatePnL(uint8 side, uint256 size, uint256 entryPrice, uint256 exitPrice)
        internal
        pure
        returns (int256)
    {
        return PerpetualAccounting.calculatePnL(side, size, entryPrice, exitPrice);
    }

    /// @dev Required token collateral after a withdrawal: the larger of the
    ///      initial-margin and maintenance-margin floors, plus the 2% buffer,
    ///      PLUS any unrealised loss. Applying the buffer only to the larger
    ///      floor (and not adding the loss to the initial-margin arm) let a
    ///      losing account withdraw to below its initial margin (audit
    ///      2026-12-14 MEDIUM-2).
    function _calculateMinimumCollateral(address trader) internal view returns (uint256) {
        PerpetualTypes.Account storage account = accounts[trader];
        uint256 base = account.usedMargin;
        if (account.maintenanceMarginRequired > base) {
            base = account.maintenanceMarginRequired;
        }
        uint256 minCollateral =
            (base * (BPS_DENOMINATOR + WITHDRAWAL_HEALTH_BUFFER_BPS)) / BPS_DENOMINATOR;
        if (account.unrealizedPnL < 0) {
            minCollateral += uint256(-account.unrealizedPnL);
        }
        return minCollateral;
    }

    // -----------------------------------------------------------------------
    // Internal: Nonce
    // -----------------------------------------------------------------------

    /// @dev Recover the EIP-712 signer and require it to be the trader.
    function _verifySignature(address trader, bytes32 structHash, bytes calldata signature) internal view {
        if (ECDSA.recover(_hashTypedDataV4(structHash), signature) != trader) revert InvalidSignature();
    }

    function _useNonce(address trader, uint256 nonce) internal {
        if (nonce <= userNonces[trader]) revert NonceAlreadyUsed(nonce);
        userNonces[trader] = nonce;
    }
}
