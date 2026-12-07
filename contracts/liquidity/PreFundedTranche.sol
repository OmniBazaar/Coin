// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPreFundedTrancheFactory} from "./IPreFundedTrancheFactory.sol";

/**
 * @title PreFundedTranche
 * @author OmniBazaar Team
 * @notice An immutable, pre-funded XOM reward tranche for liquidity providers.
 * @dev The budget is in this contract before it opens. After `open()`, there is
 *      no owner, admin, pauser, upgrader, or sweep: the only XOM outflows are
 *      `claim`, `unstake` (principal is LP, not XOM), the pre-open `abort` in
 *      PERSONAL mode, and the fixed roll-forward. Weights are pro-rata by
 *      staked LP. The protocol supplies no market support.
 *
 *      Funding modes:
 *      - PERSONAL: one funder seeds the tranche. `abort()` returns the seed
 *        before open. The funder is the issuer of the reward, not the protocol.
 *      - OVERFLOW: only a designated overflow sink may fund, once per
 *        epoch by convention. No abort.
 *      - ROLLOVER: created by startNextTranche; only the previous
 *        tranche may fund it. No abort.
 *
 *      Accounting is MasterChef-style (`accRewardPerShare` / `rewardDebt`),
 *      reusing the reviewed pattern from LiquidityOverflowPool without its
 *      admin or upgrade surface.
 */
contract PreFundedTranche is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ══════════════════════════════════════════════════════════════════
    //                              TYPES
    // ══════════════════════════════════════════════════════════════════

    /// @notice How the tranche is funded.
    enum FundingMode {
        PERSONAL,
        OVERFLOW,
        ROLLOVER
    }

    /// @notice Lifecycle state. ACCUMULATING also covers "Created, no funds yet".
    enum Status {
        ACCUMULATING,
        OPEN,
        CLOSED
    }

    /// @notice Per-staker accounting.
    struct UserInfo {
        /// @notice LP tokens staked.
        uint256 amount;
        /// @notice MasterChef reward debt (accRewardPerShare * amount / PRECISION).
        uint256 rewardDebt;
        /// @notice XOM actually paid to this staker (capped).
        uint256 paid;
    }

    // ══════════════════════════════════════════════════════════════════
    //                            CONSTANTS
    // ══════════════════════════════════════════════════════════════════

    /// @notice Basis-point denominator (100% = 10,000).
    uint256 public constant BPS = 10_000;

    /// @notice Fixed-point precision for `accRewardPerShare`.
    uint256 public constant PRECISION = 1e18;

    // ══════════════════════════════════════════════════════════════════
    //                           IMMUTABLES
    // ══════════════════════════════════════════════════════════════════

    /// @notice XOM token paid as rewards.
    IERC20 public immutable xom;

    /// @notice LP token staked by providers (principal is never locked).
    IERC20 public immutable lpToken;

    /// @notice Funding model. Fixed at deployment.
    FundingMode public immutable fundingMode;

    /// @notice The only address allowed to fund (and, in PERSONAL mode, abort).
    address public immutable allowedFunder;

    /// @notice XOM that opens the tranche when reached.
    uint256 public immutable targetAmount;

    /// @notice Latest time the tranche may open (permissionless after this).
    uint256 public immutable accumulationEnd;

    /// @notice Reward stream length in seconds from open.
    uint256 public immutable rewardDuration;

    /// @notice Maximum share of the budget one wallet may earn (bps of BPS).
    uint256 public immutable perWalletCapBps;

    /// @notice Merkle root of eligible wallets; zero means open eligibility.
    bytes32 public immutable eligibilityRoot;

    /// @notice Share of truly unallocated XOM rolled into the next tranche (bps).
    uint256 public immutable rollForwardBps;

    /// @notice Factory used for the fixed roll-forward deployment.
    address public immutable factory;

    // ══════════════════════════════════════════════════════════════════
    //                          STATE
    // ══════════════════════════════════════════════════════════════════

    /// @notice Stored lifecycle state; `state()` promotes OPEN to CLOSED by time.
    Status public status;

    /// @notice Total XOM funded.
    uint256 public totalDeposited;

    /// @notice Total LP currently staked.
    uint256 public totalStaked;

    /// @notice Total XOM credited to stakers (paid or claimable).
    uint256 public totalPaid;

    /// @notice Total XOM actually transferred out to stakers.
    uint256 public totalWithdrawn;

    /// @notice Gross XOM allocated into `accRewardPerShare`.
    uint256 public totalRewardsAllocated;

    /// @notice XOM allocated but forfeited by the per-wallet cap.
    uint256 public totalForfeited;

    /// @notice MasterChef accumulator, scaled by PRECISION.
    uint256 public accRewardPerShare;

    /// @notice Last timestamp `_updatePool` accounted to.
    uint256 public lastRewardTime;

    /// @notice XOM per second during the stream.
    uint256 public rewardPerSecond;

    /// @notice Timestamp the stream ends.
    uint256 public rewardEnd;

    /// @notice Whether the roll-forward tranche has been started.
    bool public nextTrancheStarted;

    /// @notice XOM already moved by the roll-forward.
    uint256 public rolledForward;

    /// @notice Whether the final accrual has been snapshotted at close.
    bool public finalized;

    /// @notice Staked LP whose final settlement has not been recorded yet.
    uint256 public stakeToSettle;

    /// @notice Whether a staker's final settlement has been recorded.
    mapping(address => bool) public finalSettled;

    /// @notice Per-staker accounting.
    mapping(address => UserInfo) public users;

    /// @notice Pull-payment credit: rewards are credited here, then withdrawn.
    /// @dev Decouples reward payment from `unstake`, so a failing XOM transfer
    ///      can never lock LP principal.
    mapping(address => uint256) public credit;

    // ══════════════════════════════════════════════════════════════════
    //                            EVENTS
    // ══════════════════════════════════════════════════════════════════

    /// @notice Emitted when XOM is funded.
    /// @param funder Address that supplied the XOM.
    /// @param amount XOM received.
    event Funded(address indexed funder, uint256 amount);

    /// @notice Emitted when a PERSONAL seed is returned before open.
    /// @param funder Address that received the seed back.
    /// @param amount XOM returned.
    event Aborted(address indexed funder, uint256 amount);

    /// @notice Emitted when the tranche opens.
    /// @param openedAt Open timestamp.
    /// @param endsAt Stream end timestamp.
    /// @param budget Total XOM funded.
    /// @param perSecond XOM per second.
    event Opened(
        uint256 openedAt,
        uint256 endsAt,
        uint256 budget,
        uint256 perSecond
    );

    /// @notice Emitted when a staker deposits LP.
    /// @param staker Address that staked.
    /// @param amount LP received.
    /// @param newTotal The staker's new LP balance.
    event Staked(address indexed staker, uint256 amount, uint256 newTotal);

    /// @notice Emitted when a staker withdraws LP.
    /// @param staker Address that unstaked.
    /// @param amount LP returned.
    /// @param newTotal The staker's new LP balance.
    event Unstaked(address indexed staker, uint256 amount, uint256 newTotal);

    /// @notice Emitted when a staker claims XOM.
    /// @param staker Address that claimed.
    /// @param amount XOM paid.
    event Claimed(address indexed staker, uint256 amount);

    /// @notice Emitted once the final accrual is snapshotted.
    /// @param staked LP that must still be settled.
    /// @param allocated Gross XOM allocated at close.
    event Finalized(uint256 staked, uint256 allocated);

    /// @notice Emitted when a third party records a staker's final settlement.
    /// @param staker Address settled.
    /// @param caller The account that triggered it.
    event SettledFor(address indexed staker, address indexed caller);

    /// @notice Emitted for the capped portion that is never paid.
    /// @param staker Address whose reward was capped.
    /// @param amount XOM forfeited.
    event RewardCapped(address indexed staker, uint256 amount);

    /// @notice Emitted when the fixed roll-forward creates the next tranche.
    /// @param nextTranche Address of the new tranche.
    /// @param budget XOM moved into it.
    event NextTrancheStarted(address indexed nextTranche, uint256 budget);

    // ══════════════════════════════════════════════════════════════════
    //                            ERRORS
    // ══════════════════════════════════════════════════════════════════

    /// @notice Caller is not the configured funder.
    error NotFunder();

    /// @notice The tranche is no longer accumulating.
    error AlreadyOpen();

    /// @notice The tranche is not open for staking.
    error NotOpen();

    /// @notice The tranche has not closed yet.
    error NotClosed();

    /// @notice The open conditions are not met.
    error NotOpenable();

    /// @notice No XOM has been funded.
    error NothingFunded();

    /// @notice The funded budget is too small to produce a reward stream.
    error BudgetTooSmall();

    /// @notice A zero amount was supplied.
    error ZeroAmount();

    /// @notice A token transfer delivered a different amount than requested.
    error TransferMismatch();

    /// @notice A caller is not on the eligibility allowlist.
    error NotEligible();

    /// @notice Unstake exceeds the caller's stake.
    error InsufficientStake();

    /// @notice `abort` is only available to a PERSONAL tranche.
    error AbortDisabled();

    /// @notice Nothing is available to abort.
    error NothingToAbort();

    /// @notice The roll-forward has already run.
    error AlreadyStarted();

    /// @notice There is no unallocated XOM to roll forward.
    error NothingToRoll();

    /// @notice The roll-forward would move XOM still owed to stakers.
    error InsolventRollForward();

    /// @notice The tranche has not been finalised at close.
    error NotFinalized();

    /// @notice Some stakers have not had their final settlement recorded.
    error NotAllSettled();

    /// @notice A constructor argument is invalid.
    error InvalidConfig();

    // ══════════════════════════════════════════════════════════════════
    //                          MODIFIERS
    // ══════════════════════════════════════════════════════════════════

    /// @notice Restricts a call to the configured funder.
    modifier onlyFunder() {
        if (msg.sender != allowedFunder) revert NotFunder();
        _;
    }

    // ══════════════════════════════════════════════════════════════════
    //                         CONSTRUCTOR
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Configure an immutable tranche. There is no initializer and no
     *         subsequent setter; every parameter below is fixed forever.
     * @param xom_ XOM token address.
     * @param lpToken_ LP token address.
     * @param fundingMode_ PERSONAL, OVERFLOW, or ROLLOVER.
     * @param allowedFunder_ The only address allowed to fund this tranche.
     * @param targetAmount_ XOM that opens the tranche when reached.
     * @param accumulationEnd_ Latest time the tranche may open.
     * @param rewardDuration_ Stream length in seconds from open.
     * @param perWalletCapBps_ Per-wallet earnings cap, bps of BPS.
     * @param eligibilityRoot_ Merkle root of eligible wallets; zero = open.
     * @param rollForwardBps_ Share of unallocated XOM rolled forward, bps.
     * @param factory_ Factory that deploys the next tranche.
     */
    constructor(
        address xom_,
        address lpToken_,
        FundingMode fundingMode_,
        address allowedFunder_,
        uint256 targetAmount_,
        uint256 accumulationEnd_,
        uint256 rewardDuration_,
        uint256 perWalletCapBps_,
        bytes32 eligibilityRoot_,
        uint256 rollForwardBps_,
        address factory_
    ) {
        if (
            xom_ == address(0) ||
            lpToken_ == address(0) ||
            xom_ == lpToken_ ||
            allowedFunder_ == address(0) ||
            factory_ == address(0) ||
            targetAmount_ == 0 ||
            rewardDuration_ == 0 ||
            perWalletCapBps_ == 0 ||
            perWalletCapBps_ > BPS ||
            rollForwardBps_ == 0 ||
            rollForwardBps_ > BPS ||
            accumulationEnd_ < block.timestamp
        ) revert InvalidConfig();

        xom = IERC20(xom_);
        lpToken = IERC20(lpToken_);
        fundingMode = fundingMode_;
        allowedFunder = allowedFunder_;
        targetAmount = targetAmount_;
        accumulationEnd = accumulationEnd_;
        rewardDuration = rewardDuration_;
        perWalletCapBps = perWalletCapBps_;
        eligibilityRoot = eligibilityRoot_;
        rollForwardBps = rollForwardBps_;
        factory = factory_;
    }

    // ══════════════════════════════════════════════════════════════════
    //                          FUNDING
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Move XOM into the tranche before it opens.
     * @dev Only `allowedFunder` may fund. The received balance delta must equal
     *      `amount`, so a fee-on-transfer token cannot mint rewards out of
     *      nothing.
     * @param amount XOM to transfer in.
     */
    function fund(uint256 amount) external nonReentrant onlyFunder {
        if (status != Status.ACCUMULATING) revert AlreadyOpen();
        if (amount == 0) revert ZeroAmount();

        uint256 before = xom.balanceOf(address(this));
        xom.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = xom.balanceOf(address(this)) - before;
        if (received != amount) revert TransferMismatch();

        totalDeposited += received;
        emit Funded(msg.sender, received);
    }

    /**
     * @notice Return a PERSONAL seed before the tranche opens.
     * @dev Unavailable to OVERFLOW and ROLLOVER tranches, and unavailable after
     *      `open`. Not an admin function: only the original funder can call it.
     */
    function abort() external nonReentrant {
        if (fundingMode != FundingMode.PERSONAL) revert AbortDisabled();
        if (msg.sender != allowedFunder) revert NotFunder();
        if (status != Status.ACCUMULATING) revert AlreadyOpen();

        uint256 amount = totalDeposited;
        if (amount == 0) revert NothingToAbort();
        if (xom.balanceOf(address(this)) < amount) revert TransferMismatch();

        totalDeposited = 0;
        xom.safeTransfer(msg.sender, amount);
        emit Aborted(msg.sender, amount);
    }

    /**
     * @notice Open the tranche. Permissionless once the target is reached or
     *         `accumulationEnd` has passed.
     * @dev Terms do not change at open; only the stream rate is derived from
     *      the funded budget, which is already fixed.
     */
    function open() external nonReentrant {
        if (status != Status.ACCUMULATING) revert AlreadyOpen();
        if (totalDeposited == 0) revert NothingFunded();
        if (totalDeposited < targetAmount && block.timestamp < accumulationEnd) {
            revert NotOpenable();
        }

        uint256 perSecond = totalDeposited / rewardDuration;
        if (perSecond == 0) revert BudgetTooSmall();

        status = Status.OPEN;
        rewardPerSecond = perSecond;
        rewardEnd = block.timestamp + rewardDuration;
        lastRewardTime = block.timestamp;
        emit Opened(block.timestamp, rewardEnd, totalDeposited, perSecond);
    }

    // ══════════════════════════════════════════════════════════════════
    //                           STAKING
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Stake LP tokens to earn a pro-rata share of the tranche.
     * @param lpAmount LP tokens to stake.
     * @param proof Merkle proof when the tranche is allowlisted; ignored when
     *        `eligibilityRoot` is zero.
     */
    function stake(
        uint256 lpAmount,
        bytes32[] calldata proof
    ) external nonReentrant {
        if (status != Status.OPEN || block.timestamp >= rewardEnd) revert NotOpen();
        if (lpAmount == 0) revert ZeroAmount();
        _requireEligible(msg.sender, proof);

        _settle(msg.sender);

        uint256 before = lpToken.balanceOf(address(this));
        lpToken.safeTransferFrom(msg.sender, address(this), lpAmount);
        uint256 received = lpToken.balanceOf(address(this)) - before;
        if (received != lpAmount) revert TransferMismatch();

        UserInfo storage user = users[msg.sender];
        user.amount += received;
        totalStaked += received;
        user.rewardDebt = (user.amount * accRewardPerShare) / PRECISION;

        emit Staked(msg.sender, received, user.amount);
    }

    /**
     * @notice Withdraw LP principal. Accrued rewards are paid first; future
     *         rewards stop. Principal is never locked.
     * @param lpAmount LP tokens to withdraw.
     */
    function unstake(uint256 lpAmount) external nonReentrant {
        UserInfo storage user = users[msg.sender];
        if (lpAmount == 0) revert ZeroAmount();
        if (lpAmount > user.amount) revert InsufficientStake();

        _settle(msg.sender);

        user.amount -= lpAmount;
        totalStaked -= lpAmount;
        user.rewardDebt = (user.amount * accRewardPerShare) / PRECISION;

        uint256 before = lpToken.balanceOf(address(this));
        lpToken.safeTransfer(msg.sender, lpAmount);
        uint256 sent = before - lpToken.balanceOf(address(this));
        if (sent != lpAmount) revert TransferMismatch();

        emit Unstaked(msg.sender, lpAmount, user.amount);
    }

    /**
     * @notice Claim accrued XOM, capped by `perWalletCapBps`.
     * @return paid XOM transferred to the caller.
     */
    function claim() external nonReentrant returns (uint256 paid) {
        if (status == Status.ACCUMULATING) revert NotOpen();
        _settle(msg.sender);

        paid = _payout(msg.sender);
        if (paid > 0) emit Claimed(msg.sender, paid);
    }

    // ══════════════════════════════════════════════════════════════════
    //                        ROLL-FORWARD
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Deploy the next tranche with the fixed formula.
     * @dev Permissionless. Budget = `rollForwardAmount()`; duration, cap and
     *      eligibility are identical to this tranche. No human chooses the
     *      next tranche's terms.
     * @return tranche Address of the new tranche.
     */
    function startNextTranche() external nonReentrant returns (address tranche) {
        if (state() != Status.CLOSED) revert NotClosed();
        if (!finalized) revert NotFinalized();
        if (stakeToSettle != 0) revert NotAllSettled();
        if (nextTrancheStarted) revert AlreadyStarted();

        // F-1: finalise the accumulator to rewardEnd BEFORE pricing the
        // roll-forward. Without this, `totalRewardsAllocated` is stale and
        // `unallocated()` overstates by the rewards accrued since the last
        // settle, so this function would move XOM the stakers are owed.
        _updatePool();

        uint256 budget = rollForwardAmount();
        if (budget == 0) revert NothingToRoll();
        // A budget below one wei per second would deploy a tranche that can
        // never open (and, in ROLLOVER mode, never abort): leave it in place.
        if (budget < rewardDuration) revert NothingToRoll();

        // Clamp to the actual movable balance after every staker's credit is
        // reserved. `unallocated()` already does this; the clamp is defence in
        // depth against any view/write dust difference.
        uint256 balance = xom.balanceOf(address(this));
        uint256 owed = totalPaid > totalWithdrawn
            ? totalPaid - totalWithdrawn
            : 0;
        uint256 movable = balance > owed ? balance - owed : 0;
        if (budget > movable) budget = movable;
        if (budget == 0) revert NothingToRoll();

        nextTrancheStarted = true;
        rolledForward += budget;

        address next = IPreFundedTrancheFactory(factory).create(
            address(xom),
            address(lpToken),
            uint8(FundingMode.ROLLOVER),
            address(this),
            budget,
            block.timestamp,
            rewardDuration,
            perWalletCapBps,
            eligibilityRoot,
            rollForwardBps
        );

        xom.forceApprove(next, budget);
        PreFundedTranche(next).fund(budget);
        xom.forceApprove(next, 0);

        emit NextTrancheStarted(next, budget);
        return next;
    }

    // ══════════════════════════════════════════════════════════════════
    //                            VIEWS
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice XOM a staker could claim right now.
     * @param who Staker address.
     * @return The claimable XOM, after the per-wallet cap.
     */
    function pending(address who) external view returns (uint256) {
        uint256 acc = accRewardPerShare;
        if (status == Status.OPEN && totalStaked > 0) {
            uint256 upto = block.timestamp < rewardEnd
                ? block.timestamp
                : rewardEnd;
            if (upto > lastRewardTime) {
                uint256 reward = (upto - lastRewardTime) * rewardPerSecond;
                uint256 remaining = totalDeposited - totalRewardsAllocated;
                if (reward > remaining) reward = remaining;
                acc += (reward * PRECISION) / totalStaked;
            }
        }
        UserInfo storage user = users[who];
        uint256 accrued = (user.amount * acc) / PRECISION;
        uint256 raw = accrued > user.rewardDebt ? accrued - user.rewardDebt : 0;
        uint256 cap = (totalDeposited * perWalletCapBps) / BPS;
        uint256 room = user.paid < cap ? cap - user.paid : 0;
        return credit[who] + (raw < room ? raw : room);
    }

    /**
     * @notice Current lifecycle state, promoting OPEN to CLOSED by time.
     * @return The effective status.
     */
    function state() public view returns (Status) {
        if (status == Status.OPEN && block.timestamp >= rewardEnd) {
            return Status.CLOSED;
        }
        return status;
    }

    /**
     * @notice XOM that was never allocated to stakers (or was capped away).
     * @dev Zero before the tranche closes. This is the amount the roll-forward
     *      formula may move; it never includes a staker's outstanding rewards.
     * @return The truly unallocated XOM.
     */
    function unallocated() public view returns (uint256) {
        // Nothing may move until the final accrual is snapshotted and every
        // staker's settlement is recorded. After that, the free amount is the
        // actual balance minus the credit still owed to stakers. This is exact
        // and can never overstate, unlike an allocation-based formula (which
        // lags credited dust by a few wei).
        if (!finalized || stakeToSettle != 0 || nextTrancheStarted) return 0;
        uint256 balance = xom.balanceOf(address(this));
        uint256 owed = totalPaid > totalWithdrawn
            ? totalPaid - totalWithdrawn
            : 0;
        return balance > owed ? balance - owed : 0;
    }

    /**
     * @notice XOM the fixed formula moves into the next tranche.
     * @return unallocated() scaled by `rollForwardBps`.
     */
    function rollForwardAmount() public view returns (uint256) {
        return (unallocated() * rollForwardBps) / BPS;
    }

    // ══════════════════════════════════════════════════════════════════
    //                          INTERNALS
    // ══════════════════════════════════════════════════════════════════

    /**
     * @notice Advance the reward accumulator to the current time.
     * @dev Rewards for a window with no stakers are not allocated; they stay in
     *      the contract and become unallocated at close.
     */
    function _updatePool() internal {
        if (status != Status.OPEN) return;
        uint256 upto = block.timestamp < rewardEnd
            ? block.timestamp
            : rewardEnd;
        if (upto <= lastRewardTime) return;

        uint256 elapsed = upto - lastRewardTime;
        lastRewardTime = upto;

        if (totalStaked == 0) return;

        uint256 reward = elapsed * rewardPerSecond;
        uint256 remaining = totalDeposited - totalRewardsAllocated;
        if (reward > remaining) reward = remaining;
        if (reward == 0) return;

        // Only count what the accumulator can actually credit. The integer
        // dust stays unallocated so it rolls forward instead of sticking.
        uint256 scaled = (reward * PRECISION) / totalStaked;
        if (scaled == 0) return;
        // Intentional divide-before-multiply: this is the exact amount the
        // floored accumulator can credit; the difference stays unallocated.
        // slither-disable-next-line divide-before-multiply
        uint256 distributed = (scaled * totalStaked) / PRECISION;
        accRewardPerShare += scaled;
        totalRewardsAllocated += distributed;
    }

    /**
     * @notice Snapshot the final accrual at close. Permissionless.
     * @dev Sets `stakeToSettle` to the LP that still needs a final settlement.
     *      Safe to call more than once.
     */
    function finalize() external nonReentrant {
        if (state() != Status.CLOSED) revert NotClosed();
        if (finalized) return;
        _updatePool();
        finalized = true;
        stakeToSettle = totalStaked;
        emit Finalized(totalStaked, totalRewardsAllocated);
    }

    /**
     * @notice Record a staker's final settlement and push their XOM. Anyone
     *         may call this for any staker; no signature is required.
     * @dev The push cannot block the roll-forward: if the XOM transfer fails,
     *      the amount stays as `credit[staker]` for a later `claim`.
     * @param who Staker address to settle.
     */
    function settleFor(address who) external nonReentrant {
        if (!finalized) revert NotFinalized();
        _settle(who);
        uint256 paid = _payout(who);
        emit SettledFor(who, msg.sender);
        if (paid > 0) emit Claimed(who, paid);
    }

    /**
     * @notice Transfer a staker's credit, restoring it if the token rejects.
     * @param who Address to pay.
     * @return paid XOM actually transferred.
     */
    function _payout(address who) internal returns (uint256 paid) {
        paid = credit[who];
        if (paid == 0) return 0;

        credit[who] = 0;
        totalWithdrawn += paid;
        // Intentional low-level call so a non-standard or blocking XOM cannot
        // revert settlement. Every caller is nonReentrant; the writes after the
        // call are the rollback path, not a reentrancy surface.
        // slither-disable-next-line low-level-calls,reentrancy-no-eth
        (bool success, bytes memory ret) = address(xom).call(
            abi.encodeWithSelector(IERC20.transfer.selector, who, paid)
        );
        if (!success || (ret.length != 0 && !abi.decode(ret, (bool)))) {
            // A non-standard or blocked XOM must not brick settlement.
            credit[who] = paid;
            totalWithdrawn -= paid;
            return 0;
        }
    }

    /**
     * @notice Pay a staker's accrued XOM, applying the per-wallet cap.
     * @dev Any amount above the cap is forfeited and counted in
     *      `totalForfeited`, so `unallocated()` stays exact.
     * @param who Staker address.
     * @return claimable XOM transferred.
     */
    function _settle(address who) internal returns (uint256 claimable) {
        _updatePool();

        UserInfo storage user = users[who];
        if (finalized && !finalSettled[who]) {
            finalSettled[who] = true;
            uint256 amount = user.amount;
            stakeToSettle = amount >= stakeToSettle ? 0 : stakeToSettle - amount;
        }
        uint256 accrued = (user.amount * accRewardPerShare) / PRECISION;
        uint256 raw = accrued > user.rewardDebt ? accrued - user.rewardDebt : 0;
        user.rewardDebt = accrued;
        if (raw == 0) return 0;

        uint256 cap = (totalDeposited * perWalletCapBps) / BPS;
        uint256 room = user.paid < cap ? cap - user.paid : 0;
        claimable = raw < room ? raw : room;

        if (claimable < raw) {
            uint256 forfeited = raw - claimable;
            totalForfeited += forfeited;
            emit RewardCapped(who, forfeited);
        }
        if (claimable > 0) {
            user.paid += claimable;
            totalPaid += claimable;
            credit[who] += claimable;
        }
    }

    /**
     * @notice Revert unless `who` is eligible.
     * @param who Wallet attempting to stake.
     * @param proof Merkle proof for `who`.
     */
    function _requireEligible(
        address who,
        bytes32[] calldata proof
    ) internal view {
        bytes32 root = eligibilityRoot;
        if (root == bytes32(0)) return;

        bytes32 leaf = keccak256(abi.encodePacked(who));
        if (!_verify(leaf, proof, root)) revert NotEligible();
    }

    /**
     * @notice Verify a Merkle proof with sorted-pair hashing.
     * @param leaf Leaf hash.
     * @param proof Sibling hashes.
     * @param root Merkle root.
     * @return True when the proof resolves to the root.
     */
    function _verify(
        bytes32 leaf,
        bytes32[] calldata proof,
        bytes32 root
    ) internal pure returns (bool) {
        bytes32 computed = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 sibling = proof[i];
            computed = computed <= sibling
                ? keccak256(abi.encodePacked(computed, sibling))
                : keccak256(abi.encodePacked(sibling, computed));
        }
        return computed == root;
    }
}
