// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControlUpgradeable} from
    "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {UUPSUpgradeable} from
    "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from
    "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {PausableUpgradeable} from
    "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {EIP712Upgradeable} from
    "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ERC2771ContextUpgradeable} from
    "@openzeppelin/contracts-upgradeable/metatx/ERC2771ContextUpgradeable.sol";
import {ContextUpgradeable} from
    "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ECDSA} from
    "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

// ══════════════════════════════════════════════════════════════════════
//                           CUSTOM ERRORS
// ══════════════════════════════════════════════════════════════════════

/// @notice Zero address provided
error ZeroAddress();

/// @notice Invalid IPFS CID (zero bytes)
error InvalidIPFSCID();

/// @notice Invalid content hash (zero bytes)
error InvalidContentHash();

/// @notice Invalid price (zero)
error ZeroPrice();

/// @notice Listing does not exist
error ListingNotFound(uint256 listingId);

/// @notice Caller is not the listing creator
error NotListingCreator();

/// @notice Listing has expired
error ListingExpired(uint256 listingId);

/// @notice Invalid signature
error InvalidSignature();

/// @notice Listing already exists with this CID
error DuplicateListing(bytes32 ipfsCID);

/// @notice Expiry too far in the future
error ExpiryTooFar(uint256 maxExpiry);

/// @notice Invalid expiry duration (zero)
error InvalidExpiry();

/// @notice Daily listing creation limit exceeded (anti-gaming)
error DailyLimitExceeded();

/// @notice Upgrade target does not match the scheduled implementation
error UnauthorizedUpgrade();

/// @notice Upgrade timelock period has not elapsed
error UpgradeTimelockActive();

/// @notice Price mode is not one this contract knows
error InvalidPriceMode(uint8 priceMode);

/// @notice A coin-priced listing must name the token its price is quoted in
error MissingPaymentToken();

/// @notice This seller salt has already been used by an accepted registration
error NonceAlreadyUsed(address creator, uint256 nonce);

/**
 * @title OmniMarketplace
 * @author OmniBazaar Team
 * @notice On-chain registry for marketplace listings ensuring content
 *         integrity and tamper-proof provenance
 *
 * @dev Stores ONLY listing hashes on-chain (no content). All actual
 *      content is on IPFS. This contract provides:
 *      - Creator signature verification (EIP-712)
 *      - Content hash integrity checking
 *      - Tamper-proof listing registry
 *      - Expiry management (default 60 days)
 *      - Per-creator listing count (for participation scoring)
 *      - Daily listing rate limit (anti-gaming)
 *      - Two-step upgrade sequence (schedule → execute); the wait itself is
 *        supplied by the OmniTimelockController, not by this contract
 *
 * Architecture:
 * - Creator signs listing data with EIP-712 before submission
 * - Relayer submits the signed transaction with explicit creator param
 * - Anyone can verify content matches on-chain hash
 * - Only creator can delist (validators cannot censor)
 * - Lightweight: ~200 bytes storage per listing
 *
 * Security:
 * - UUPS upgradeable behind a schedule-then-execute sequence; the delay that
 *   used to sit in this contract now lives in the OmniTimelockController
 * - Pausable, ReentrancyGuard
 * - EIP-712 signatures prevent validator forgery
 * - Content hash prevents post-creation tampering
 * - Only creator can modify/delist their own listings
 * - Daily listing cap prevents participation score gaming
 */
contract OmniMarketplace is
    AccessControlUpgradeable,
    UUPSUpgradeable,
    ReentrancyGuardUpgradeable,
    PausableUpgradeable,
    EIP712Upgradeable,
    ERC2771ContextUpgradeable
{
    // ══════════════════════════════════════════════════════════════════
    //                        TYPE DECLARATIONS
    // ══════════════════════════════════════════════════════════════════

    /// @notice On-chain listing record
    /// @dev `paymentToken` is the token the price is quoted in — the seller's
    ///      settlement (receive) token, which equals the token a buyer pays
    ///      when the sale needs no swap. It is zero for a dollar-priced listing
    ///      whose seller did not pin a stablecoin; the buyer then chooses any
    ///      stablecoin the settlement escrow accepts.
    ///
    ///      `price` is an amount in `paymentToken` base units when `priceMode`
    ///      is {PRICE_MODE_COIN}. When `priceMode` is {PRICE_MODE_USD} it is
    ///      the dollar value in millionths of a US dollar, and `paymentToken`
    ///      is either zero or the stablecoin the seller pinned. Binding both
    ///      values in the seller's signature is what stops a relayer from
    ///      quietly re-denominating a listing in a different asset.
    struct Listing {
        address creator;
        address paymentToken;
        bytes32 ipfsCID;
        bytes32 contentHash;
        uint256 price;
        uint256 expiry;
        uint256 createdAt;
        uint8 priceMode;
        bool active;
    }

    // ══════════════════════════════════════════════════════════════════
    //                            CONSTANTS
    // ══════════════════════════════════════════════════════════════════

    /// @notice Price is an amount of `paymentToken`, in that token's base units
    uint8 public constant PRICE_MODE_COIN = 0;

    /// @notice Price is a US-dollar value in millionths (6 decimals)
    uint8 public constant PRICE_MODE_USD = 1;

    /// @notice EIP-712 typehash for listing registration
    /// @dev The creator is part of the signed struct, not only compared after
    ///      recovery: a signature can never be replayed by a different seller,
    ///      and the settlement token and price mode are bound exactly like the
    ///      price. `nonce` is a seller-chosen single-use salt (any uint256),
    ///      not a sequential counter: a relayer must be able to retry the same
    ///      signed registration until the chain accepts it, which a counter
    ///      would make impossible whenever two listings are created close
    ///      together. Replay is prevented by {usedNonce}.
    bytes32 public constant LISTING_TYPEHASH = keccak256(
        "Listing(address creator,bytes32 ipfsCID,bytes32 contentHash,"
        "address paymentToken,uint8 priceMode,uint256 price,uint256 expiry,"
        "uint256 nonce)"
    );

    /// @notice Role for the emergency pause guardian
    /// @dev Split out of DEFAULT_ADMIN_ROLE. DEFAULT_ADMIN_ROLE is the only key
    ///      that can replace this contract's code ({_authorizeUpgrade}), change
    ///      the default expiry and schedule or cancel an upgrade, so it must
    ///      never also be the switch that halts listings. A PAUSER_ROLE holder
    ///      can call only {pause} and {unpause}: it cannot register, delist,
    ///      edit a listing or upgrade. Grant it to a controller that needs
    ///      several approvals (a guardian contract or a multi-signature
    ///      account). Declared `constant`, so it consumes no storage slot and
    ///      shifts no existing variable.
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @notice Role that may remove a listing under the Community Policing
    ///         rules. Separate from PAUSER_ROLE and DEFAULT_ADMIN_ROLE: the
    ///         moderator can remove one listing, not halt the registry and not
    ///         replace its code. Administered by DEFAULT_ADMIN_ROLE (the
    ///         timelock), so governance can revoke it in one action.
    /// @dev The off-chain gates (report weight, quorum, seller-score ratio) live
    ///      in the Validator's CommunityPolicingService; this role is the
    ///      on-chain enforcement point and records the reason hash in an event.
    bytes32 public constant MODERATOR_ROLE = keccak256("MODERATOR_ROLE");

    /// @notice Role whose registrations do not count against the per-creator
    ///         daily limit. Held only by the import service (seller-authorized
    ///         bulk imports and the Shopify extension), so an import campaign
    ///         cannot exhaust a seller's organic 50-per-day allowance.
    /// @dev The seller's EIP-712 signature is still required on the signed
    ///      path; this role only relaxes the anti-gaming counter, never the
    ///      consent check.
    bytes32 public constant IMPORTER_ROLE = keccak256("IMPORTER_ROLE");

    /// @notice Maximum expiry duration (365 days)
    uint256 public constant MAX_EXPIRY_DURATION = 365 days;

    /// @notice Maximum listings any creator may register per day
    /// @dev Anti-gaming measure: prevents participation score inflation
    ///      via mass listing creation.
    ///      L-03: The rate limit resets at midnight UTC (block.timestamp /
    ///      1 days boundary). A sliding-window rate limit would be more
    ///      uniform but adds storage and gas cost. The midnight boundary
    ///      is accepted as a known limitation — clustering around the
    ///      boundary is possible but bounded by MAX_LISTINGS_PER_DAY per
    ///      window.
    uint256 public constant MAX_LISTINGS_PER_DAY = 50;

    /// @notice Timelock delay for UUPS upgrades (0 = no built-in wait)
    /// @dev L-03 originally enforced a 48-hour wait here. That wait is
    ///      redundant: this contract's admin key is the OmniTimelockController,
    ///      whose own queue delay (7 days on the critical path) already
    ///      separates a proposal from execution, and stacking a second
    ///      in-contract delay doubled the proposal count without adding a
    ///      independent check. The two-step {scheduleUpgrade} /
    ///      {cancelUpgrade} / `upgradeToAndCall` sequence and its events are
    ///      kept so the external interface and the audit trail are unchanged;
    ///      only the wait is gone. The OmniTimelockController supplies the
    ///      delay.
    uint256 public constant UPGRADE_DELAY = 0;

    // ══════════════════════════════════════════════════════════════════
    //                          STATE VARIABLES
    // ══════════════════════════════════════════════════════════════════

    /// @notice Next listing ID
    uint256 public nextListingId;

    /// @notice All listings by ID
    mapping(uint256 => Listing) public listings;

    /// @notice Per-creator count of listings not yet delisted or removed
    /// @dev This is a lifetime "still on the book" count, not a live-listing
    ///      count: an expired listing remains counted until the seller delists
    ///      it or a moderator removes it. Callers that need "active right now"
    ///      must use {isListingValid}, not this counter. It is a cheap
    ///      participation signal, not an authoritative live count.
    mapping(address => uint256) public listingCount;

    /// @notice Per-creator total listings ever created
    mapping(address => uint256) public totalListingsCreated;

    /// @notice Whether a seller's signed-listing salt has been consumed
    /// @dev `usedNonce[creator][nonce]` is set when a signed registration is
    ///      accepted. The seller picks any uint256 salt and signs it; the
    ///      contract refuses to use the same (creator, salt) twice. This is
    ///      what makes a relayer's retry safe: the same signature keeps working
    ///      until one submission lands, and after it lands a replay is a no-op
    ///      revert rather than a second listing.
    mapping(address => mapping(uint256 => bool)) public usedNonce;
    /// @notice Per-seller CID to listing ID mapping (deduplication)
    /// @dev Keyed by seller first: two different sellers may list the same
    ///      content, but one seller cannot have two live listings for the same
    ///      CID. A different seller's identical item is a legitimate listing,
    ///      not a duplicate.
    mapping(address => mapping(bytes32 => uint256)) public cidToListingId;

    /// @notice Default expiry duration (60 days)
    uint256 public defaultExpiry;

    /// @notice Per-creator daily listing count (creator => day => count)
    /// @dev Day is computed as block.timestamp / 1 days
    mapping(address => mapping(uint256 => uint256))
        private dailyListingCount;

    /// @notice Pending implementation address for timelock upgrade
    address public pendingImplementation;

    /// @notice Timestamp at which the pending upgrade becomes executable
    uint256 public upgradeScheduledAt;

    // ══════════════════════════════════════════════════════════════════
    //                        STORAGE GAP
    // ══════════════════════════════════════════════════════════════════

    /**
     * @dev Storage gap for future upgrades.
     * @notice Reserves storage slots for adding new state variables in
     *         future proxy upgrades without shifting inherited contract
     *         storage.
     *
     * Sequential (non-mapping) state variable slots used:
     *   - nextListingId          (1 slot)
     *   - defaultExpiry          (1 slot)
     *   - pendingImplementation  (1 slot)
     *   - upgradeScheduledAt     (1 slot)
     * Total sequential slots: 4
     * Mappings (6): listings, listingCount, totalListingsCreated,
     *   usedNonce, cidToListingId (now seller => CID => id), dailyListingCount
     *   — do not consume sequential slots per OZ convention
     *
     * Pre-mainnet: gap set to 50. Reduce by N when adding N new state variables.
     */
    uint256[50] private __gap;

    // ══════════════════════════════════════════════════════════════════
    //                              EVENTS
    // ══════════════════════════════════════════════════════════════════

    /// @notice Emitted when a listing is registered on-chain
    /// @param listingId Unique listing identifier
    /// @param creator Address that created the listing
    /// @param paymentToken Token the price is quoted in, or zero for a
    ///        dollar-priced listing with no pinned stablecoin
    /// @param priceMode {PRICE_MODE_COIN} or {PRICE_MODE_USD}
    /// @param ipfsCID IPFS content identifier
    /// @param contentHash Keccak256 hash of the listing content
    /// @param price Amount in `paymentToken` base units (coin mode) or
    ///        millionths of a US dollar (USD mode)
    /// @param expiry Expiry timestamp
    event ListingRegistered(
        uint256 indexed listingId,
        address indexed creator,
        address indexed paymentToken,
        uint8 priceMode,
        bytes32 ipfsCID,
        bytes32 contentHash,
        uint256 price,
        uint256 expiry
    );

    /// @notice Emitted when a listing is delisted by creator
    /// @param listingId Delisted listing identifier
    /// @param creator Address of the listing creator
    event ListingDelisted(
        uint256 indexed listingId,
        address indexed creator
    );

    /// @notice Emitted when a listing is removed by the Community Policing
    ///         moderator. The seller can re-list the same content afterwards
    ///         (the per-seller CID entry is cleared), so removal is not a
    ///         permanent ban of the content.
    /// @param listingId Removed listing identifier
    /// @param creator Address of the listing creator
    /// @param moderator Address that removed it
    /// @param reasonHash Off-chain reason/evidence hash
    event ListingRemoved(
        uint256 indexed listingId,
        address indexed creator,
        address indexed moderator,
        bytes32 reasonHash
    );

    /// @notice Emitted when a listing is renewed
    /// @param listingId Renewed listing identifier
    /// @param newExpiry New expiry timestamp
    event ListingRenewed(
        uint256 indexed listingId,
        uint256 newExpiry
    );

    /// @notice Emitted when listing price is updated
    /// @param listingId Updated listing identifier
    /// @param oldPrice Previous price in the listing's payment token
    /// @param newPrice New price in the listing's payment token
    event ListingPriceUpdated(
        uint256 indexed listingId,
        uint256 oldPrice,
        uint256 newPrice
    );

    /// @notice Emitted when the default expiry duration is changed
    /// @param oldExpiry Previous default expiry in seconds
    /// @param newExpiry New default expiry in seconds
    event DefaultExpiryUpdated(
        uint256 oldExpiry,
        uint256 newExpiry
    );

    /// @notice Emitted when a UUPS upgrade is scheduled
    /// @param newImplementation Address of the new implementation
    /// @param executeAfter Timestamp after which the upgrade can execute
    event UpgradeScheduled(
        address indexed newImplementation,
        uint256 executeAfter
    );

    /// @notice Emitted when a scheduled upgrade is cancelled
    /// @param cancelledImplementation Address that was cancelled
    event UpgradeCancelled(address indexed cancelledImplementation);

    // ══════════════════════════════════════════════════════════════════
    //                           INITIALIZER
    // ══════════════════════════════════════════════════════════════════

    /// @dev AUDIT ACCEPTED (Round 6): The trusted forwarder address is immutable by design.
    ///      ERC-2771 forwarder immutability is standard practice (OpenZeppelin default).
    ///      Changing the forwarder post-deployment would break all existing meta-transaction
    ///      infrastructure. If the forwarder is compromised, ossify() + governance pause
    ///      provides emergency protection. A new proxy can be deployed if needed.
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor(
        address trustedForwarder_
    ) ERC2771ContextUpgradeable(trustedForwarder_) {
        _disableInitializers();
    }

    /**
     * @notice Initialize the marketplace registry
     * @dev Sets up access control, UUPS, reentrancy guard, pause,
     *      and EIP-712 domain. Grants admin roles to deployer.
     */
    function initialize() external initializer {
        __AccessControl_init();
        __UUPSUpgradeable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __EIP712_init("OmniMarketplace", "1");

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        // Seed the pause guardian on the deploy admin so a fresh deployment can
        // be halted from block one. The operator then grants PAUSER_ROLE to a
        // multi-approval guardian controller and renounces it here.
        _grantRole(PAUSER_ROLE, msg.sender);

        nextListingId = 1;
        defaultExpiry = 60 days;
    }

    /**
     * @notice One-time post-upgrade wiring of the pause guardian (version 2)
     * @dev Run it in the same transaction as the upgrade:
     *      `upgradeToAndCall(impl, abi.encodeCall(OmniMarketplace.initializeV2,
     *      (pauser)))`. Without it the upgraded proxy has no PAUSER_ROLE holder
     *      and nobody could halt listings until DEFAULT_ADMIN_ROLE granted the
     *      role. This also matters for the live proxy, which is currently
     *      paused: the same batch should carry `unpause()` so listings reopen.
     *
     *      It grants ONLY {PAUSER_ROLE}: no listing, expiry, upgrade schedule or
     *      rate-limit state is touched, so a mis-signed upgrade cannot escalate
     *      with it. Uses `reinitializer(2)` because `initialize` ran at
     *      version 1.
     * @param pauser Address that becomes the pause guardian. MUST be non-zero.
     */
    function initializeV2(
        address pauser
    ) external onlyRole(DEFAULT_ADMIN_ROLE) reinitializer(2) {
        if (pauser == address(0)) revert ZeroAddress();
        _grantRole(PAUSER_ROLE, pauser);
    }

    // ══════════════════════════════════════════════════════════════════
    //                     LISTING REGISTRATION
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Register a listing with creator's EIP-712 signature
     * @dev Relayer/validator relays this transaction but cannot forge
     *      the listing because only the creator holds the signing key.
     *      The creator address is passed explicitly so that a relayer
     *      (msg.sender != creator) can submit on the creator's behalf.
     *
     *      M-02 fix: Preserves the original expiry value (including 0)
     *      for signature verification. Default expiry substitution
     *      occurs after signature check.
     *
     *      M-04 fix: Enforces MAX_LISTINGS_PER_DAY rate limit per
     *      creator.
     *
     *      M-05 fix: Accepts explicit `creator` parameter so that
     *      relayers can submit signed listings on behalf of creators.
     *
     * @param creator Address of the listing creator (signer)
     * @param paymentToken Token the price is quoted in (zero when a USD
     *        listing pins no stablecoin)
     * @param priceMode {PRICE_MODE_COIN} or {PRICE_MODE_USD}
     * @param ipfsCID IPFS content identifier
     * @param contentHash Keccak256 of listing content
     * @param price Amount in `paymentToken` base units (coin) or millionths
     *        of a US dollar (USD)
     * @param expiry Expiry timestamp (must be non-zero on the signed path)
     * @param nonce Seller-chosen single-use salt bound by the signature
     * @param signature Creator's EIP-712 signature
     */
    function registerListing(
        address creator,
        address paymentToken,
        uint8 priceMode,
        bytes32 ipfsCID,
        bytes32 contentHash,
        uint256 price,
        uint256 expiry,
        uint256 nonce,
        bytes calldata signature
    ) external nonReentrant whenNotPaused {
        if (creator == address(0)) revert ZeroAddress();
        if (ipfsCID == bytes32(0)) revert InvalidIPFSCID();
        if (contentHash == bytes32(0)) revert InvalidContentHash();
        if (price == 0) revert ZeroPrice();
        _validatePriceMode(paymentToken, priceMode);

        // A live listing by this seller for this CID is a duplicate. An expired
        // or removed one is stale and may be replaced, so a lost key cannot lock
        // the content forever.
        _clearReusableCid(creator, ipfsCID);

        // M-04: Rate limit per creator per day. Importer-role registrations
        // (seller-authorized bulk imports) are exempt; organic listings are not.
        // solhint-disable-next-line not-rely-on-time
        uint256 today = block.timestamp / 1 days;
        bool importer = hasRole(IMPORTER_ROLE, _msgSender());
        if (
            !importer &&
            dailyListingCount[creator][today] >=
            MAX_LISTINGS_PER_DAY
        ) {
            revert DailyLimitExceeded();
        }

        // The seller's salt: any uint256 they signed. It is single-use, so a
        // relayer can retry the very same signature until one submission lands,
        // and a captured signature cannot mint a second listing.
        if (usedNonce[creator][nonce]) revert NonceAlreadyUsed(creator, nonce);
        usedNonce[creator][nonce] = true;

        // M-02: Preserve original expiry for signature verification. The signed
        // path requires a real expiry: a relayer must not be able to hold a
        // "use the default" signature and submit it months later.
        uint256 signedExpiry = expiry;
        if (signedExpiry == 0) revert InvalidExpiry();

        // Verify EIP-712 signature against what creator actually signed
        bytes32 structHash = keccak256(
            abi.encode(
                LISTING_TYPEHASH,
                creator,
                ipfsCID,
                contentHash,
                paymentToken,
                priceMode,
                price,
                signedExpiry,
                nonce
            )
        );
        bytes32 digest = _hashTypedDataV4(structHash);
        address signer = ECDSA.recover(digest, signature);

        // M-05: Verify signer matches the explicit creator param
        if (signer != creator) revert InvalidSignature();

        // M-01: Reject expired or already-passed expiry timestamps.
        // Without this floor, a listing can be registered with an expiry
        // in the past, making it permanently unfillable but still consuming
        // storage and the creator's listing quota.
        // solhint-disable-next-line not-rely-on-time
        if (expiry <= block.timestamp) revert InvalidExpiry();

        // Cap expiry
        // solhint-disable-next-line not-rely-on-time
        if (expiry > block.timestamp + MAX_EXPIRY_DURATION) {
            revert ExpiryTooFar(
                // solhint-disable-next-line not-rely-on-time
                block.timestamp + MAX_EXPIRY_DURATION
            );
        }

        // M-04: Increment daily count only for non-import registrations
        if (!importer) dailyListingCount[creator][today]++;

        // Create listing
        uint256 listingId = nextListingId++;

        listings[listingId] = Listing({
            creator: creator,
            paymentToken: paymentToken,
            ipfsCID: ipfsCID,
            contentHash: contentHash,
            price: price,
            expiry: expiry,
            // solhint-disable-next-line not-rely-on-time
            createdAt: block.timestamp,
            priceMode: priceMode,
            active: true
        });

        cidToListingId[creator][ipfsCID] = listingId;
        listingCount[creator]++;
        totalListingsCreated[creator]++;

        emit ListingRegistered(
            listingId,
            creator,
            paymentToken,
            priceMode,
            ipfsCID,
            contentHash,
            price,
            expiry
        );
    }

    /**
     * @notice Register listing by direct call (no signature needed)
     * @dev For users calling directly from their wallet (msg.sender
     *      proves identity). Simpler UX for direct transactions.
     *
     *      M-04 fix: Enforces MAX_LISTINGS_PER_DAY rate limit.
     *
     * @param paymentToken Token the price is quoted in (zero when a USD
     *        listing pins no stablecoin)
     * @param priceMode {PRICE_MODE_COIN} or {PRICE_MODE_USD}
     * @param ipfsCID IPFS content identifier
     * @param contentHash Keccak256 of listing content
     * @param price Amount in `paymentToken` base units (coin) or millionths
     *        of a US dollar (USD)
     * @param expiry Expiry timestamp (0 = default 60 days)
     */
    function registerListingDirect(
        address paymentToken,
        uint8 priceMode,
        bytes32 ipfsCID,
        bytes32 contentHash,
        uint256 price,
        uint256 expiry
    ) external nonReentrant whenNotPaused {
        address caller = _msgSender();

        if (ipfsCID == bytes32(0)) revert InvalidIPFSCID();
        if (contentHash == bytes32(0)) revert InvalidContentHash();
        if (price == 0) revert ZeroPrice();
        _validatePriceMode(paymentToken, priceMode);

        // A live listing by this seller for this CID is a duplicate. An expired
        // or removed one is stale and may be replaced.
        _clearReusableCid(caller, ipfsCID);

        // M-04: Rate limit per creator per day. Importer-role registrations
        // (seller-authorized bulk imports) are exempt; organic listings are not.
        // solhint-disable-next-line not-rely-on-time
        uint256 today = block.timestamp / 1 days;
        bool importer = hasRole(IMPORTER_ROLE, caller);
        if (
            !importer &&
            dailyListingCount[caller][today] >=
            MAX_LISTINGS_PER_DAY
        ) {
            revert DailyLimitExceeded();
        }

        if (expiry == 0) {
            // solhint-disable-next-line not-rely-on-time
            expiry = block.timestamp + defaultExpiry;
        }

        // M-01: Reject expired or already-passed expiry timestamps.
        // solhint-disable-next-line not-rely-on-time
        if (expiry <= block.timestamp) revert InvalidExpiry();

        // solhint-disable-next-line not-rely-on-time
        if (expiry > block.timestamp + MAX_EXPIRY_DURATION) {
            revert ExpiryTooFar(
                // solhint-disable-next-line not-rely-on-time
                block.timestamp + MAX_EXPIRY_DURATION
            );
        }

        // M-04: Increment daily count only for non-import registrations
        if (!importer) dailyListingCount[caller][today]++;

        uint256 listingId = nextListingId++;

        listings[listingId] = Listing({
            creator: caller,
            paymentToken: paymentToken,
            ipfsCID: ipfsCID,
            contentHash: contentHash,
            price: price,
            expiry: expiry,
            // solhint-disable-next-line not-rely-on-time
            createdAt: block.timestamp,
            priceMode: priceMode,
            active: true
        });

        cidToListingId[caller][ipfsCID] = listingId;
        listingCount[caller]++;
        totalListingsCreated[caller]++;

        emit ListingRegistered(
            listingId,
            caller,
            paymentToken,
            priceMode,
            ipfsCID,
            contentHash,
            price,
            expiry
        );
    }

    // ══════════════════════════════════════════════════════════════════
    //                      LISTING MANAGEMENT
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Delist a listing (creator only)
     * @dev Validators cannot delist — only the creator can.
     *      Intentionally callable while paused so users can delist
     *      during emergencies.
     *
     *      M-03 fix: Clears the CID deduplication entry so the same
     *      CID can be re-listed after delisting.
     *
     * @param listingId ID of listing to delist
     */
    function delistListing(
        uint256 listingId
    ) external nonReentrant {
        address caller = _msgSender();

        Listing storage l = listings[listingId];
        if (l.creator == address(0)) {
            revert ListingNotFound(listingId);
        }
        if (l.creator != caller) revert NotListingCreator();
        if (!l.active) revert ListingNotFound(listingId);

        l.active = false;
        // L-02: Guard against underflow on corrupted state. Solidity 0.8
        // panics on underflow, so a corrupted listingCount would brick
        // further delists for this caller.
        unchecked {
            if (listingCount[caller] > 0) listingCount[caller]--;
        }

        // M-03: Clear this seller's CID deduplication entry so the same CID can
        // be re-listed by this seller after delisting.
        delete cidToListingId[l.creator][l.ipfsCID];

        emit ListingDelisted(listingId, caller);
    }

    /**
     * @notice Remove a listing under the Community Policing rules.
     * @dev Only MODERATOR_ROLE. This is the on-chain enforcement point for a
     *      ban decided off-chain (report weight / seller-score ratio, quorum,
     *      and the evidence hash recorded here). It removes ONE listing: it
     *      cannot halt the registry, change an expiry, or replace code, so a
     *      compromised moderator key is bounded to listing removal. The
     *      seller's per-seller CID entry is cleared, so the same content can be
     *      re-listed; removal is not a permanent content ban.
     *
     *      Callable while paused, like {delistListing}: moderation must work
     *      during an incident.
     * @param listingId ID of the listing to remove
     * @param reasonHash Hash of the off-chain reason and evidence
     */
    function removeListing(
        uint256 listingId,
        bytes32 reasonHash
    ) external onlyRole(MODERATOR_ROLE) nonReentrant {
        Listing storage l = listings[listingId];
        if (l.creator == address(0)) revert ListingNotFound(listingId);
        if (!l.active) revert ListingNotFound(listingId);

        l.active = false;
        unchecked {
            if (listingCount[l.creator] > 0) listingCount[l.creator]--;
        }
        delete cidToListingId[l.creator][l.ipfsCID];

        emit ListingRemoved(listingId, l.creator, _msgSender(), reasonHash);
    }

    /**
     * @notice Renew a listing's expiry (creator only)
     * @dev L-02 fix: Added whenNotPaused — renewals should not
     *      occur during emergencies.
     * @param listingId ID of listing to renew
     * @param additionalDuration Seconds to add to current expiry
     */
    function renewListing(
        uint256 listingId,
        uint256 additionalDuration
    ) external nonReentrant whenNotPaused {
        address caller = _msgSender();

        Listing storage l = listings[listingId];
        if (l.creator == address(0)) {
            revert ListingNotFound(listingId);
        }
        if (l.creator != caller) revert NotListingCreator();
        if (!l.active) revert ListingNotFound(listingId);

        // Calculate new expiry from now (even if previously expired)
        // solhint-disable-next-line not-rely-on-time
        uint256 base = block.timestamp > l.expiry
            ? block.timestamp
            : l.expiry;
        uint256 newExpiry = base + additionalDuration;

        // solhint-disable-next-line not-rely-on-time
        if (newExpiry > block.timestamp + MAX_EXPIRY_DURATION) {
            revert ExpiryTooFar(
                // solhint-disable-next-line not-rely-on-time
                block.timestamp + MAX_EXPIRY_DURATION
            );
        }

        l.expiry = newExpiry;

        emit ListingRenewed(listingId, newExpiry);
    }

    /**
     * @notice Update listing price (creator only)
     * @dev Intentionally callable while paused so users can update
     *      prices during emergencies.
     * @param listingId ID of listing
     * @param newPrice New price in the listing's payment token base units
     */
    function updatePrice(
        uint256 listingId,
        uint256 newPrice
    ) external nonReentrant {
        address caller = _msgSender();

        if (newPrice == 0) revert ZeroPrice();

        Listing storage l = listings[listingId];
        if (l.creator == address(0)) {
            revert ListingNotFound(listingId);
        }
        if (l.creator != caller) revert NotListingCreator();
        if (!l.active) revert ListingNotFound(listingId);

        uint256 oldPrice = l.price;
        l.price = newPrice;

        emit ListingPriceUpdated(listingId, oldPrice, newPrice);
    }

    // ══════════════════════════════════════════════════════════════════
    //                          VIEW FUNCTIONS
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Verify content against on-chain hash
     * @param listingId ID of listing
     * @param contentHash Content hash to verify
     * @return matches True if content hash matches on-chain record
     */
    function verifyContent(
        uint256 listingId,
        bytes32 contentHash
    ) external view returns (bool matches) {
        Listing storage l = listings[listingId];
        if (l.creator == address(0)) {
            revert ListingNotFound(listingId);
        }
        return l.contentHash == contentHash;
    }

    /**
     * @notice Check if a listing is active and not expired
     * @param listingId ID of listing
     * @return True if active and not expired
     */
    function isListingValid(
        uint256 listingId
    ) external view returns (bool) {
        Listing storage l = listings[listingId];
        if (l.creator == address(0)) return false;
        if (!l.active) return false;
        // solhint-disable-next-line not-rely-on-time
        return block.timestamp <= l.expiry;
    }

    /**
     * @notice Get a seller's listing by IPFS CID
     * @param seller Seller whose listing is being looked up
     * @param ipfsCID IPFS content identifier
     * @return listingId The listing ID (0 if not found)
     */
    function getListingByCID(
        address seller,
        bytes32 ipfsCID
    ) external view returns (uint256 listingId) {
        return cidToListingId[seller][ipfsCID];
    }

    /**
     * @notice Check whether a seller has already used a signature salt
     * @param creator Creator address
     * @param nonce The salt the seller signed
     * @return True when an accepted registration consumed this salt
     */
    function isNonceUsed(
        address creator,
        uint256 nonce
    ) external view returns (bool) {
        return usedNonce[creator][nonce];
    }

    /**
     * @notice Get the EIP-712 domain separator
     * @return Domain separator hash
     */
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /**
     * @notice Get remaining daily listing quota for a creator
     * @param creator Creator address to check
     * @return remaining Listings remaining for today
     */
    function dailyListingsRemaining(
        address creator
    ) external view returns (uint256 remaining) {
        // solhint-disable-next-line not-rely-on-time
        uint256 today = block.timestamp / 1 days;
        uint256 used = dailyListingCount[creator][today];
        if (used >= MAX_LISTINGS_PER_DAY) return 0;
        return MAX_LISTINGS_PER_DAY - used;
    }

    // ══════════════════════════════════════════════════════════════════
    //                        ADMIN FUNCTIONS
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Update default expiry duration
     * @dev L-01 fix: Validates bounds (non-zero, <= MAX_EXPIRY_DURATION)
     *      and emits DefaultExpiryUpdated event.
     * @param _defaultExpiry New default in seconds
     */
    function setDefaultExpiry(
        uint256 _defaultExpiry
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_defaultExpiry == 0) revert InvalidExpiry();
        if (_defaultExpiry > MAX_EXPIRY_DURATION) {
            revert ExpiryTooFar(MAX_EXPIRY_DURATION);
        }
        uint256 old = defaultExpiry;
        defaultExpiry = _defaultExpiry;
        emit DefaultExpiryUpdated(old, _defaultExpiry);
    }

    /// @notice Pause the contract
    /// @dev Only PAUSER_ROLE can pause. That role is separate from
    ///      DEFAULT_ADMIN_ROLE, the only key that can replace this contract's
    ///      code, so the guardian that halts listings is never the key that can
    ///      also upgrade them.
    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /// @notice Unpause the contract
    /// @dev Only PAUSER_ROLE can unpause. Pause and unpause share one role on
    ///      purpose: a halt the same key cannot lift is a trap, not a control.
    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    /**
     * @notice Record the implementation a UUPS upgrade may install
     * @dev Step 1 of 2. The wait is zero inside this contract: the admin key is
     *      the OmniTimelockController, whose queue delay already separates this
     *      call from execution. The step is kept because it pins the exact
     *      implementation address that {_authorizeUpgrade} will accept, which is
     *      what stops a mis-signed or substituted upgrade target.
     * @param newImpl Address of the new implementation contract
     */
    function scheduleUpgrade(
        address newImpl
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newImpl == address(0)) revert ZeroAddress();
        pendingImplementation = newImpl;
        // solhint-disable-next-line not-rely-on-time
        upgradeScheduledAt = block.timestamp + UPGRADE_DELAY;
        emit UpgradeScheduled(newImpl, upgradeScheduledAt);
    }

    /**
     * @notice Cancel a previously scheduled upgrade
     * @dev Allows admin to abort a pending upgrade before it is executed,
     *      which with a zero {UPGRADE_DELAY} means before the same governance
     *      batch's `upgradeToAndCall` call runs.
     */
    function cancelUpgrade()
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        address cancelled = pendingImplementation;
        delete pendingImplementation;
        delete upgradeScheduledAt;
        emit UpgradeCancelled(cancelled);
    }

    // ══════════════════════════════════════════════════════════════════
    //                       INTERNAL FUNCTIONS
    // ══════════════════════════════════════════════════════════════════

    /**
     * @dev Shared validation for the price denotation on both registration
     *      paths. A coin price must name the token it is quoted in; a dollar
     *      price may name a pinned stablecoin or leave it zero so the buyer
     *      chooses any stablecoin the settlement escrow accepts. Both modes
     *      bind the token — when zero, the binding is "seller pinned none".
     * @param paymentToken Token the price is quoted in
     * @param priceMode Price mode to validate
     */
    function _validatePriceMode(
        address paymentToken,
        uint8 priceMode
    ) private pure {
        if (priceMode == PRICE_MODE_COIN) {
            if (paymentToken == address(0)) revert MissingPaymentToken();
        } else if (priceMode != PRICE_MODE_USD) {
            revert InvalidPriceMode(priceMode);
        }
    }

    /**
     * @dev Reject a live duplicate for this seller, but clear a stale entry so
     *      an expired or removed listing does not lock the content ID forever.
     *      A live duplicate is one that is still active and not yet expired.
     *      Called before writing the new listing's CID entry.
     */
    function _clearReusableCid(address seller, bytes32 ipfsCID) private {
        uint256 existing = cidToListingId[seller][ipfsCID];
        if (existing == 0) return;
        Listing storage previous = listings[existing];
        // solhint-disable-next-line not-rely-on-time
        if (previous.active && previous.expiry > block.timestamp) {
            revert DuplicateListing(ipfsCID);
        }
        delete cidToListingId[seller][ipfsCID];
    }

    /**
     * @notice Authorize UUPS upgrades against the scheduled implementation
     * @dev Checks that the new implementation matches the address recorded by
     *      {scheduleUpgrade} and that {UPGRADE_DELAY} has elapsed (0 today: the
     *      OmniTimelockController supplies the real delay). Clears pending state
     *      after authorization. The {UpgradeTimelockActive} check is kept so the
     *      guard comes back automatically if the delay is ever set non-zero.
     * @param newImplementation New implementation address
     */
    function _authorizeUpgrade(
        address newImplementation
    ) internal override onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newImplementation != pendingImplementation) {
            revert UnauthorizedUpgrade();
        }
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < upgradeScheduledAt) {
            revert UpgradeTimelockActive();
        }
        delete pendingImplementation;
        delete upgradeScheduledAt;
    }

    // ══════════════════════════════════════════════════════════════════
    //                   ERC-2771 CONTEXT OVERRIDES
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Resolve _msgSender diamond between ContextUpgradeable
     *         and ERC2771ContextUpgradeable
     * @dev Delegates to ERC2771ContextUpgradeable which returns the
     *      original sender appended by a trusted forwarder, or falls
     *      back to msg.sender for direct calls.
     * @return The effective sender address for this call
     */
    function _msgSender()
        internal
        view
        override(ContextUpgradeable, ERC2771ContextUpgradeable)
        returns (address)
    {
        return ERC2771ContextUpgradeable._msgSender();
    }

    /**
     * @notice Resolve _msgData diamond between ContextUpgradeable
     *         and ERC2771ContextUpgradeable
     * @dev Delegates to ERC2771ContextUpgradeable which strips the
     *      appended sender address from calldata when called via a
     *      trusted forwarder.
     * @return The effective calldata for this call
     */
    function _msgData()
        internal
        view
        override(ContextUpgradeable, ERC2771ContextUpgradeable)
        returns (bytes calldata)
    {
        return ERC2771ContextUpgradeable._msgData();
    }

    /**
     * @notice Resolve _contextSuffixLength diamond between
     *         ContextUpgradeable and ERC2771ContextUpgradeable
     * @dev ERC-2771 specifies a 20-byte suffix (the forwarded sender
     *      address). Base ContextUpgradeable returns 0.
     * @return Length in bytes of the context suffix (20 for ERC-2771)
     */
    function _contextSuffixLength()
        internal
        view
        override(ContextUpgradeable, ERC2771ContextUpgradeable)
        returns (uint256)
    {
        return ERC2771ContextUpgradeable._contextSuffixLength();
    }
}
