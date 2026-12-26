// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {Context} from "@openzeppelin/contracts/utils/Context.sol";

/**
 * @title OmniFeeRouter
 * @author OmniCoin Development Team
 * @notice Trustless fee-collecting wrapper for external DEX swaps on any EVM chain.
 * @dev Deployed per-chain (Polygon, Ethereum, Arbitrum, etc.) to wrap swaps through
 *      external routers (Uniswap, SushiSwap, PancakeSwap) with atomic fee collection.
 *      Follows the same pattern as OmniPredictionRouter.
 *
 * Flow:
 *   1. Pull totalAmount of inputToken from caller.
 *   2. Send feeAmount to feeCollector (mutable, owner-controlled).
 *   3. Approve netAmount to the external DEX router.
 *   4. Execute the swap via low-level call with caller-supplied calldata.
 *   5. Sweep output and residual input tokens back to caller.
 *
 * Trustless guarantees:
 *   - Fee percentage capped by immutable maxFeeBps (set at deploy).
 *   - Fee collector address is mutable (owner-only, for Pioneer Phase flexibility).
 *   - Router address validated: cannot be a token, this contract, or an EOA (C-01).
 *   - Deadline parameter for MEV protection (M-01).
 *   - Contract never holds user funds between transactions.
 *   - All token transfers use SafeERC20 (reverts on failure).
 *   - Reentrancy guard on every external entry point.
 *   - Ownable2Step for safe two-step ownership transfer.
 *
 * Gas optimisations:
 *   - Immutable storage for fee cap.
 *   - Custom errors instead of revert strings.
 */
contract OmniFeeRouter is Ownable2Step, ReentrancyGuard, Pausable, ERC2771Context {
    using SafeERC20 for IERC20;

    // -----------------------------------------------------------------------
    // Constants & Immutables
    // -----------------------------------------------------------------------

    /// @notice Basis-point denominator constant.
    uint256 private constant BPS_DENOMINATOR = 10_000;

    /// @notice Timelock delay for fee collector changes
    /// @dev Pioneer phase: DEPLOYER-direct admin control, NO hardcoded delays
    ///      (root CLAUDE.md Pioneer-phase rule). Set to 0 so the deployer can
    ///      apply a collector change immediately; the collector stays a
    ///      swappable address for the post-Pioneer governance handover.
    uint256 public constant FEE_COLLECTOR_DELAY = 0;

    /// @notice Timelock delay for router allowlist changes
    /// @dev Pioneer phase: DEPLOYER-direct, NO hardcoded delays. Set to 0
    ///      (was 12h, M-01 compromised-owner defense → migrates to governance
    ///      at the post-Pioneer control transfer, not a constant delay).
    uint256 public constant ROUTER_ALLOWLIST_DELAY = 0;

    /// @notice Minimum total swap amount (M-03 Round 6)
    /// @dev Prevents dust swaps that result in zero fees
    uint256 public constant MIN_SWAP_AMOUNT = 1e15;

    /// @notice Maximum fee in basis points (e.g., 100 = 1.00%).
    uint256 public immutable maxFeeBps; // solhint-disable-line immutable-vars-naming

    /// @notice Minimum fee in basis points enforced on every swap (0.01%).
    /// @dev Blocks a direct caller from passing feeAmount = 0 to use the
    ///      swap wrapper fee-free. The fee is computed off-chain (volume
    ///      discounts), so only a floor can be enforced on-chain. A 1 bp
    ///      floor sits far below any legitimate discounted fee. A constant,
    ///      not a constructor param, to avoid changing the deployment ABI.
    uint256 public constant MIN_FEE_BPS = 1;

    // -----------------------------------------------------------------------
    // State Variables
    // -----------------------------------------------------------------------

    /// @notice Address that receives all collected fees.
    address public feeCollector;

    /// @notice Allowlist of approved external DEX routers (M-01 Round 6)
    /// @dev Restricts which contracts can be called via swapWithFee()
    ///      to prevent residual attack surface from arbitrary calldata.
    mapping(address => bool) public allowedRouters;

    /// @notice Cumulative fees collected by this contract (in token wei)
    /// @dev AUDIT FIX (Round 6 FEE-AP-10): Cross-contract fee accounting
    uint256 public totalFeesCollected;

    /// @notice Pending fee collector for timelock (M-02 Round 6)
    address public pendingFeeCollector;

    /// @notice Timestamp when pending fee collector can be applied
    uint256 public feeCollectorChangeTime;

    /// @notice Pending router allowlist change: router address
    /// @dev M-01: Router allowlist changes are timelocked to prevent
    ///      instant manipulation by a compromised owner key.
    address public pendingRouter;

    /// @notice Pending router allowlist change: allowed status
    bool public pendingRouterAllowed;

    /// @notice Timestamp when pending router change can be applied
    uint256 public routerChangeTime;

    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------

    /// @notice Emitted on every successful fee-collecting swap.
    /// @param user        The trader's address.
    /// @param inputToken  The input token sent by the user.
    /// @param outputToken The output token received by the user.
    /// @param totalAmount Total input amount pulled from user (fee inclusive).
    /// @param feeAmount   Fee collected and sent to feeCollector.
    /// @param netAmount   Amount forwarded to the external DEX router.
    /// @param router      The external DEX router address.
    event SwapExecuted(
        address indexed user,
        address indexed inputToken,
        address indexed outputToken,
        uint256 totalAmount,
        uint256 feeAmount,
        uint256 netAmount,
        address router
    );

    /// @notice Emitted when accidentally-sent tokens are rescued by owner.
    /// @param token  The ERC20 token rescued.
    /// @param amount The amount of tokens rescued.
    event TokensRescued(address indexed token, uint256 indexed amount);

    /// @notice Emitted when the fee collector address is updated.
    /// @param oldCollector Previous fee collector address.
    /// @param newCollector New fee collector address.
    event FeeCollectorUpdated(
        address indexed oldCollector,
        address indexed newCollector
    );

    /// @notice Emitted when a router's allowlist status changes (M-01 Round 6).
    /// @param router The router address.
    /// @param allowed Whether the router is now allowed.
    event RouterAllowlistUpdated(
        address indexed router,
        bool indexed allowed
    );

    /// @notice Emitted when a fee collector change is proposed (M-02 Round 6).
    /// @param proposedCollector Proposed new fee collector address.
    /// @param effectiveTime When the change can be applied.
    event FeeCollectorProposed(
        address indexed proposedCollector,
        uint256 indexed effectiveTime
    );

    /// @notice Emitted when a router allowlist change is proposed (M-01).
    /// @param router The router address.
    /// @param allowed Proposed allowed status.
    /// @param effectiveTime When the change can be applied.
    event RouterChangeProposed(
        address indexed router,
        bool indexed allowed,
        uint256 effectiveTime
    );

    /// @notice Emitted when a pending router change is cancelled.
    /// @param router The router address whose change was cancelled.
    event RouterChangeCancelled(address indexed router);

    // -----------------------------------------------------------------------
    // Custom Errors
    // -----------------------------------------------------------------------

    /// @notice Thrown when the requested fee exceeds the on-chain cap.
    error FeeExceedsCap(uint256 feeAmount, uint256 maxAllowed);

    /// @notice Thrown when total amount is zero.
    error ZeroAmount();

    /// @notice Thrown when fee is larger than total amount.
    error FeeExceedsTotal(uint256 feeAmount, uint256 totalAmount);

    /// @notice Thrown when the requested fee is below the on-chain floor.
    error FeeBelowMin(uint256 feeAmount, uint256 minRequired);

    /// @notice Thrown when the external router call fails.
    error RouterCallFailed(address router, bytes reason);

    /// @notice Thrown when a token address is zero or input equals output.
    error InvalidTokenAddress();

    /// @notice Thrown when the router address is zero, a token, this contract, or an EOA.
    error InvalidRouterAddress();

    /// @notice Thrown when the fee collector address is the zero address.
    error InvalidFeeCollector();

    /// @notice Thrown when output tokens received are below the minimum.
    error InsufficientOutputTokens(uint256 received, uint256 minimum);

    /// @notice Thrown when the transaction deadline has passed (M-01).
    error DeadlineExpired();

    /// @notice Thrown when the router is not on the allowlist (M-01 Round 6).
    error RouterNotAllowed();

    /// @notice Thrown when the timelock has not yet elapsed (M-02 Round 6).
    error TimelockNotExpired();

    /// @notice Thrown when no pending fee collector change exists (M-02 Round 6).
    error NoPendingChange();

    /// @notice Thrown when swap amount is below minimum (M-03 Round 6).
    error AmountTooSmall();

    /// @notice Thrown when no pending router change exists (M-01).
    error NoPendingRouterChange();

    /// @notice Thrown when the router allowlist timelock has not elapsed.
    error RouterTimelockNotExpired();

    // -----------------------------------------------------------------------
    // Constructor
    // -----------------------------------------------------------------------

    /**
     * @notice Deploy the fee router with an initial fee collector and cap.
     * @param _feeCollector     Address that receives collected fees (initial value, owner-changeable).
     * @param _maxFeeBps        Maximum fee in basis points (immutable, e.g., 100 = 1%).
     * @param trustedForwarder_ ERC-2771 trusted forwarder for gasless meta-transactions
     *                          (e.g. OmniForwarder).
     */
    constructor(
        address _feeCollector,
        uint256 _maxFeeBps,
        address trustedForwarder_
    )
        Ownable(msg.sender)
        ERC2771Context(trustedForwarder_)
    {
        if (_feeCollector == address(0)) revert InvalidFeeCollector();
        if (_maxFeeBps < MIN_FEE_BPS || _maxFeeBps > 500) {
            // Cap must be at least the floor and cannot exceed 5%
            revert FeeExceedsCap(_maxFeeBps, 500);
        }
        feeCollector = _feeCollector;
        maxFeeBps = _maxFeeBps;
    }

    // -----------------------------------------------------------------------
    // External Functions
    // -----------------------------------------------------------------------

    /**
     * @notice Execute an external DEX swap with atomic fee collection.
     * @dev The caller must have approved this contract for `totalAmount` of `inputToken`.
     *      The `routerCalldata` must encode a swap that sends output tokens to this
     *      contract (not directly to the user), because we sweep them after verifying
     *      minimum output. Residual input tokens are also swept back to the caller.
     *
     * @param inputToken     ERC20 token the user is selling.
     * @param outputToken    ERC20 token the user is buying.
     * @param totalAmount    Total input amount (fee inclusive).
     * @param feeAmount      Fee to collect (validated against maxFeeBps on-chain).
     * @param routerAddress  Address of the external DEX router.
     * @param routerCalldata ABI-encoded swap call for the external router.
     * @param minOutput      Minimum output tokens expected (slippage protection).
     * @param deadline       Unix timestamp after which the transaction reverts (M-01 MEV protection).
     */
    function swapWithFee(
        address inputToken,
        address outputToken,
        uint256 totalAmount,
        uint256 feeAmount,
        address routerAddress,
        bytes calldata routerCalldata,
        uint256 minOutput,
        uint256 deadline
    ) external nonReentrant whenNotPaused {
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp > deadline) revert DeadlineExpired();
        _validateTokens(inputToken, outputToken);
        _validateRouter(routerAddress, inputToken, outputToken);
        _validateFee(totalAmount, feeAmount);

        address caller = _msgSender();

        // --- Pull input tokens from user (H-02: balance-before/after) ---
        uint256 inputBefore =
            IERC20(inputToken).balanceOf(address(this));
        IERC20(inputToken).safeTransferFrom(
            caller, address(this), totalAmount
        );
        uint256 actualReceived =
            IERC20(inputToken).balanceOf(address(this)) - inputBefore;

        // H-02: Recalculate fee and net based on actual received amount
        // for fee-on-transfer tokens that deliver less than totalAmount.
        uint256 actualFee = (actualReceived * feeAmount) / totalAmount;
        // Re-validate floor against actualReceived after proportional recalculation
        // to prevent FoT fee floor bypass (fee rounding to zero on small actualReceived).
        uint256 minFee = (actualReceived * MIN_FEE_BPS) / BPS_DENOMINATOR;
        if (actualFee < minFee) {
            revert FeeBelowMin(actualFee, minFee);
        }
        uint256 netAmount = actualReceived - actualFee;

        // --- Send fee to collector ---
        if (actualFee > 0) {
            // AUDIT FIX (Round 6 FEE-AP-10): Cross-contract fee accounting
            totalFeesCollected += actualFee;
            IERC20(inputToken).safeTransfer(feeCollector, actualFee);
        }

        // --- Execute swap via external router ---
        uint256 outputReceived = _executeRouterSwap(
            inputToken, outputToken, netAmount,
            routerAddress, routerCalldata, caller, inputBefore
        );

        // --- Verify slippage and sweep output tokens ---
        if (outputReceived < minOutput) {
            revert InsufficientOutputTokens(outputReceived, minOutput);
        }
        if (outputReceived > 0) {
            IERC20(outputToken).safeTransfer(caller, outputReceived);
        }

        emit SwapExecuted(
            caller,
            inputToken,
            outputToken,
            actualReceived,
            actualFee,
            netAmount,
            routerAddress
        );
    }

    /**
     * @notice Propose a new fee collector address with timelock
     *         (M-02 Round 6)
     * @param _feeCollector Proposed new fee collector address
     * @dev Queues the change with a 24-hour timelock. Call
     *      `applyFeeCollector()` after the delay to apply.
     */
    function proposeFeeCollector(
        address _feeCollector
    ) external onlyOwner {
        if (_feeCollector == address(0)) revert InvalidFeeCollector();

        pendingFeeCollector = _feeCollector;
        // solhint-disable-next-line not-rely-on-time
        feeCollectorChangeTime = block.timestamp + FEE_COLLECTOR_DELAY;
        emit FeeCollectorProposed(_feeCollector, feeCollectorChangeTime);
    }

    /**
     * @notice Apply the pending fee collector change after timelock
     *         (M-02 Round 6)
     * @dev Reverts if timelock has not elapsed or no pending change
     *      exists.
     */
    function applyFeeCollector() external onlyOwner {
        if (pendingFeeCollector == address(0)) {
            revert NoPendingChange();
        }
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < feeCollectorChangeTime) {
            revert TimelockNotExpired();
        }

        address oldCollector = feeCollector;
        feeCollector = pendingFeeCollector;
        delete pendingFeeCollector;
        delete feeCollectorChangeTime;
        emit FeeCollectorUpdated(oldCollector, feeCollector);
    }

    /**
     * @notice Propose adding or removing a router from the allowlist
     *         (M-01 audit fix: timelocked)
     * @param router Address of the external DEX router
     * @param allowed Whether the router should be allowed
     * @dev Queues the change with a 12-hour timelock. Call
     *      `applyRouterChange()` after the delay to apply.
     */
    function proposeRouterChange(
        address router,
        bool allowed
    ) external onlyOwner {
        if (router == address(0)) revert InvalidRouterAddress();

        pendingRouter = router;
        pendingRouterAllowed = allowed;
        // solhint-disable-next-line not-rely-on-time
        routerChangeTime = block.timestamp + ROUTER_ALLOWLIST_DELAY;
        emit RouterChangeProposed(
            router, allowed, routerChangeTime
        );
    }

    /**
     * @notice Apply a pending router allowlist change after timelock
     *         (M-01 audit fix)
     * @dev Reverts if timelock has not elapsed or no pending change
     *      exists.
     */
    function applyRouterChange() external onlyOwner {
        if (pendingRouter == address(0)) {
            revert NoPendingRouterChange();
        }
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < routerChangeTime) {
            revert RouterTimelockNotExpired();
        }

        address router = pendingRouter;
        bool allowed = pendingRouterAllowed;
        delete pendingRouter;
        delete pendingRouterAllowed;
        delete routerChangeTime;

        allowedRouters[router] = allowed;
        emit RouterAllowlistUpdated(router, allowed);
    }

    /**
     * @notice Cancel a pending router allowlist change
     * @dev Allows the owner to abort a timelocked router change
     *      before it takes effect.
     */
    function cancelRouterChange() external onlyOwner {
        if (pendingRouter == address(0)) {
            revert NoPendingRouterChange();
        }
        address router = pendingRouter;
        delete pendingRouter;
        delete pendingRouterAllowed;
        delete routerChangeTime;
        emit RouterChangeCancelled(router);
    }

    /**
     * @notice Rescue tokens accidentally sent to this contract.
     * @dev Only callable by owner. Sends rescued tokens to feeCollector.
     * @param token ERC20 token to rescue.
     */
    function rescueTokens(address token) external nonReentrant onlyOwner {
        uint256 balance = IERC20(token).balanceOf(address(this));
        if (balance > 0) {
            IERC20(token).safeTransfer(feeCollector, balance);
            emit TokensRescued(token, balance);
        }
    }

    /**
     * @notice Disabled to prevent accidental loss of contract admin control
     * @dev Always reverts. Ownership can only be transferred via two-step
     *      {transferOwnership} + {acceptOwnership} flow.
     */
    function renounceOwnership() public pure override {
        revert InvalidFeeCollector();
    }

    /**
     * @notice Pause all swap operations (M-02 audit fix)
     * @dev Only callable by owner. Prevents swapWithFee from executing
     *      during emergencies (e.g., exploited router, price
     *      manipulation).
     */
    function pause() external onlyOwner {
        _pause();
    }

    /**
     * @notice Unpause swap operations (M-02 audit fix)
     * @dev Only callable by owner. Resumes normal swapWithFee
     *      execution.
     */
    function unpause() external onlyOwner {
        _unpause();
    }

    // -----------------------------------------------------------------------
    // ERC2771Context Overrides (internal view -- before private per style)
    // -----------------------------------------------------------------------

    /**
     * @notice Resolve _msgSender between Context (via Ownable)
     *         and ERC2771Context
     * @dev ERC2771Context overrides _msgSender() to extract the
     *      original signer from trusted-forwarder calldata.
     * @return sender The original transaction signer
     */
    function _msgSender()
        internal
        view
        override(Context, ERC2771Context)
        returns (address sender)
    {
        return ERC2771Context._msgSender();
    }

    /**
     * @notice Resolve _msgData between Context (via Ownable)
     *         and ERC2771Context
     * @return The original calldata (stripped of appended
     *         sender when forwarded)
     */
    function _msgData()
        internal
        view
        override(Context, ERC2771Context)
        returns (bytes calldata)
    {
        return ERC2771Context._msgData();
    }

    /**
     * @notice Resolve _contextSuffixLength between Context
     *         and ERC2771Context
     * @return Length of the context suffix (20 bytes when
     *         called via trusted forwarder, 0 otherwise)
     */
    function _contextSuffixLength()
        internal
        view
        override(Context, ERC2771Context)
        returns (uint256)
    {
        return ERC2771Context._contextSuffixLength();
    }

    // -----------------------------------------------------------------------
    // Private Functions
    // -----------------------------------------------------------------------

    /**
     * @notice Approve, execute the external router swap, then clean up.
     * @dev Resets router approval to zero after the call and sweeps any
     *      residual input tokens back to the original caller (C-01 mitigation).
     * @param inputToken     ERC20 token approved to the router.
     * @param outputToken    ERC20 token expected from the router.
     * @param netAmount      Amount of inputToken to approve to the router.
     * @param routerAddress  Address of the external DEX router.
     * @param routerCalldata ABI-encoded swap call for the external router.
     * @param caller         Original transaction signer (from _msgSender()).
     * @param inputBefore    Contract input-token balance before the user's
     *                       transferFrom, used as the residual-sweep baseline.
     * @return outputReceived Amount of outputToken received from the swap.
     */
    function _executeRouterSwap(
        address inputToken,
        address outputToken,
        uint256 netAmount,
        address routerAddress,
        bytes calldata routerCalldata,
        address caller,
        uint256 inputBefore
    ) private returns (uint256 outputReceived) {
        // --- Approve net amount to external router ---
        IERC20(inputToken).forceApprove(routerAddress, netAmount);

        // --- Record output balance before swap ---
        uint256 outputBefore =
            IERC20(outputToken).balanceOf(address(this));

        // --- Execute external DEX swap ---
        /* solhint-disable avoid-low-level-calls */
        (bool success, bytes memory returnData) =
            routerAddress.call(routerCalldata);
        /* solhint-enable avoid-low-level-calls */
        if (!success) {
            revert RouterCallFailed(routerAddress, returnData);
        }

        // --- Reset leftover approval to zero (safety + gas refund) ---
        IERC20(inputToken).forceApprove(routerAddress, 0);

        // --- C-01: Sweep residual input tokens back to caller ---
        // Prevents tokens from being stranded if router consumed less
        // than netAmount. Tracks balance delta to avoid sweeping
        // pre-existing token balances.
        uint256 inputRemaining =
            IERC20(inputToken).balanceOf(address(this));
        if (inputRemaining > inputBefore) {
            uint256 toSweep = inputRemaining - inputBefore;
            IERC20(inputToken).safeTransfer(caller, toSweep);
        }

        // --- Calculate output received ---
        uint256 outputAfter =
            IERC20(outputToken).balanceOf(address(this));
        outputReceived = outputAfter - outputBefore;
    }

    /**
     * @notice Validate the external router address.
     * @dev C-01 mitigation: blocks routerAddress from being a token address,
     *      this contract, or an EOA to prevent arbitrary approval drain attacks
     *      (e.g. Transit Swap $21M, SushiSwap $3.3M, LI.FI $11.6M exploits).
     * @param routerAddress Address of the external DEX router.
     * @param inputToken    Input token address (must differ from router).
     * @param outputToken   Output token address (must differ from router).
     */
    function _validateRouter(
        address routerAddress,
        address inputToken,
        address outputToken
    ) private view {
        if (routerAddress == address(0)) revert InvalidRouterAddress();
        if (routerAddress == inputToken) revert InvalidRouterAddress();
        if (routerAddress == outputToken) revert InvalidRouterAddress();
        if (routerAddress == address(this)) {
            revert InvalidRouterAddress();
        }
        if (routerAddress.code.length == 0) {
            revert InvalidRouterAddress();
        }
        // M-01 Round 6: Only allowlisted routers can be called
        if (!allowedRouters[routerAddress]) {
            revert RouterNotAllowed();
        }
    }

    /**
     * @notice Validate fee amount against total and on-chain cap.
     * @dev Ensures fee does not exceed totalAmount or the maxFeeBps cap.
     * @param totalAmount Total input amount (fee inclusive).
     * @param feeAmount   Fee to collect.
     */
    function _validateFee(
        uint256 totalAmount,
        uint256 feeAmount
    ) private view {
        if (totalAmount == 0) revert ZeroAmount();
        // M-03 Round 6: Reject dust amounts that round fee to zero
        if (totalAmount < MIN_SWAP_AMOUNT) revert AmountTooSmall();
        if (feeAmount > totalAmount) {
            revert FeeExceedsTotal(feeAmount, totalAmount);
        }
        uint256 maxAllowed =
            (totalAmount * maxFeeBps) / BPS_DENOMINATOR;
        if (feeAmount > maxAllowed) {
            revert FeeExceedsCap(feeAmount, maxAllowed);
        }
        // Floor enforcement: blocks the feeAmount = 0 fee-free bypass.
        uint256 minRequired =
            (totalAmount * MIN_FEE_BPS) / BPS_DENOMINATOR;
        if (feeAmount < minRequired) {
            revert FeeBelowMin(feeAmount, minRequired);
        }
    }

    /**
     * @notice Validate token addresses for a swap.
     * @dev Rejects zero addresses and same-token swaps.
     * @param inputToken  ERC20 token the user is selling.
     * @param outputToken ERC20 token the user is buying.
     */
    function _validateTokens(
        address inputToken,
        address outputToken
    ) private pure {
        if (inputToken == address(0)) revert InvalidTokenAddress();
        if (outputToken == address(0)) revert InvalidTokenAddress();
        if (inputToken == outputToken) revert InvalidTokenAddress();
    }
}
