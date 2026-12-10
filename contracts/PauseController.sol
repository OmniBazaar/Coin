// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title PauseController
 * @notice Holds the pause role on money-bearing contracts and separates the cost
 *         of stopping from the cost of restarting.
 *
 *  - Pause: any single guardian. Immediate.
 *  - Unpause: three distinct guardians approve, a short challenge window passes,
 *    then anyone may execute. Still minutes, not days.
 *  - Governance (the timelock) can always pause, unpause, and clear approvals.
 *
 * Why the challenge window: without it, whoever executes can pick the block and
 * front-run a guardian's revoke. The window makes the revoke always win.
 *
 * Why the window is measured from the approvals themselves: the timer is
 * anchored on the newest approval that actually counts at execution, not on the
 * moment the stored count first crossed the threshold. Approvals expire and
 * guardians are removed, so a stored count can be wrong by the time anyone
 * executes. Measuring from the counted approvals means a guardian who joins the
 * set late cannot inherit an hour that has already run out. For the same reason
 * the ready time is derived on read rather than stored.
 *
 * Why approvals are invalidated on every pause-state transition: an approval
 * collected while the target was running must not be usable to re-open it after
 * a pause, which is exactly when an incident is in progress.
 *
 * Why approvals carry the guardian-set epoch: a guardian removed and re-added is
 * a different signer for the purposes of this contract. An approval recorded
 * under a previous guardian set is ignored, so re-adding an address cannot
 * resurrect an approval (or a timer) from before the change.
 *
 * Why approvers are re-validated at execution: a guardian removed between
 * approval and execution must not contribute to the threshold.
 *
 * Why the target's paused() getter is mandatory: a target that accepts pause()
 * but does not expose paused() cannot be verified, so the controller would
 * consume approvals and announce a stop that never happened.
 *
 * Guardian membership is read live from the guardian contract, so a signer change
 * is one governance action rather than two.
 *
 * Deliberately dependency-free: no upgradeability, no funds, no token hooks.
 * The only external calls are isGuardian(), guardianEpoch(), and
 * pause()/unpause()/paused() on the target, so the audit surface is this file
 * alone.
 */
interface IPausableTarget {
    function pause() external;
    function unpause() external;
}

interface IGuardianSet {
    function isGuardian(address account) external view returns (bool);

    /// @dev The guardian contract's own counter, incremented on every guardian
    ///      added or removed. Approvals are stamped with the value they saw.
    function guardianEpoch() external view returns (uint256);
}

contract PauseController {
    /// @notice Distinct guardian approvals required to unpause a target.
    uint256 public constant UNPAUSE_THRESHOLD = 3;

    /// @notice Wait between the newest counted approval and execution. Any
    ///         guardian can revoke inside this window, so an execution cannot
    ///         front-run it.
    uint256 public constant UNPAUSE_DELAY = 1 hours;

    /// @notice The timelock that administers this controller. Immutable.
    address public immutable TIMELOCK;

    /// @notice The contract whose isGuardian() decides who may pause or approve.
    IGuardianSet public immutable GUARDIANS;

    // ───────────────────────── storage layout ─────────────────────────
    // Three groups, in this order:
    //   1. per-target state: which invalidation epoch the target is in and how
    //      many approvals are stored for it. The ready time is not stored: it is
    //      derived on read by unpauseReadyAt(), because a stored copy would go
    //      stale the moment a guardian was removed from the set;
    //   2. per-(target, guardian) approval records: the controller epoch slot,
    //      the guardian-set epoch, and the timestamp;
    //   3. the approver list and its index, which are always written together;
    //   4. the reentrancy lock, last, because it belongs to no group.
    // Nothing here is append-only-sensitive: this contract has never been
    // deployed, so the layout is chosen for readability and grouping.

    /// @dev Current invalidation epoch per target. Bumped whenever approvals are
    ///      dropped (pause, force pause, force unpause, clear, execute), which
    ///      makes every stored slot in the old epoch unreachable.
    mapping(address => uint256) public approvalEpoch;

    /// @dev Count of approvals stored in the current epoch, without live
    ///      re-validation. Reported by approvalsFor(); the authoritative count at
    ///      execution is recomputed against the live guardian set and the current
    ///      guardian-set epoch.
    mapping(address => uint256) public approvalCount;

    /// @dev target => guardian => controller epoch slot plus one, in which that
    ///      guardian approved. Zero means no approval in the current epoch.
    mapping(address => mapping(address => uint256)) public approvedAtEpoch;

    /// @dev target => guardian => value of IGuardianSet.guardianEpoch() seen when
    ///      the approval was recorded. An approval whose stored epoch differs
    ///      from the current one is ignored at execution and when counting.
    mapping(address => mapping(address => uint256)) public approvedAtGuardianEpoch;

    /// @dev target => guardian => block timestamp of the approval. This is the
    ///      only anchor for the challenge window.
    mapping(address => mapping(address => uint256)) public approvedAt;

    /// @dev Every address that approved in the current epoch, in order. Bounded
    ///      by the guardian set size because a second approval in the same epoch
    ///      is refused. Cleared when the epoch advances.
    mapping(address => address[]) private _approvers;

    /// @dev target => approver => 1-based index in _approvers, so a revoke can
    ///      remove the entry instead of leaving a duplicate that would count
    ///      twice at execution.
    mapping(address => mapping(address => uint256)) private _approverIndex;

    uint256 private _lock = 1;

    event PausedByGuardian(address indexed target, address indexed guardian);
    /// @dev readyAt is the window as computed at approval time (the newest
    ///      approval plus UNPAUSE_DELAY), or zero below the threshold. The
    ///      authoritative current value is unpauseReadyAt().
    event UnpauseApproved(address indexed target, address indexed guardian, uint256 approvals, uint256 readyAt);
    event UnpauseApprovalRevoked(address indexed target, address indexed guardian, uint256 approvals);
    event UnpausedByGuardians(address indexed target, uint256 approvals);
    event ForcedPause(address indexed target, address indexed admin);
    event ForcedUnpause(address indexed target, address indexed admin);
    event ApprovalsCleared(address indexed target, uint256 previousEpoch);

    error NotGuardian(address caller);
    error NotTimelock(address caller);
    error ZeroAddress();
    error NotAContract(address target);
    error Reentrancy();
    error AlreadyApproved();
    error NotApproved();
    error BelowThreshold(uint256 approvals, uint256 required);
    error NotReady(uint256 readyAt, uint256 nowTimestamp);
    error TargetCallFailed(address target, bytes4 selector);
    error TargetStateMismatch(address target, bool pausedNow);

    /// @notice The target has code but no usable paused() getter, so the effect
    ///         of a pause or unpause call cannot be verified. Distinct from
    ///         TargetStateMismatch, which reports a verified wrong state.
    error TargetStateUnverifiable(address target);

    error GuardianProbeFailed();

    /// @notice The timelock address has code but does not answer getMinDelay()
    ///         with a 32-byte word, so it is not a timelock controller.
    error InvalidTimelock(address timelock);

    /// @dev Kept as a modifier only for the timelock path: it makes no external
    ///      call. Guardian checks are inline so they run after nonReentrant.
    modifier onlyTimelock() {
        if (msg.sender != TIMELOCK) revert NotTimelock(msg.sender);
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address timelock, address guardianSet) {
        if (timelock == address(0) || guardianSet == address(0)) revert ZeroAddress();
        if (timelock.code.length == 0) revert NotAContract(timelock);
        if (guardianSet.code.length == 0) revert NotAContract(guardianSet);

        // The timelock is the only administration path. Without getMinDelay() it
        // is not a timelock controller, and wiring it here would leave no way to
        // clear approvals or force a pause during an incident.
        (bool delayProbed, bytes memory delayData) = timelock.staticcall(
            abi.encodeWithSignature("getMinDelay()")
        );
        if (!delayProbed || delayData.length < 32) revert InvalidTimelock(timelock);

        // Probe the guardian getters so a mis-wired guardian contract fails the
        // deploy rather than silently reverting every guardian call afterwards.
        // address(0) must answer false: decoding the answer, not merely checking
        // that 32 bytes came back, is what detects a stub that says yes to
        // everyone.
        (bool probed, bytes memory probeData) = guardianSet.staticcall(
            abi.encodeWithSignature("isGuardian(address)", address(0))
        );
        if (!probed || probeData.length < 32) revert GuardianProbeFailed();
        if (abi.decode(probeData, (bool))) revert GuardianProbeFailed();

        // Approvals are stamped with the guardian set's own epoch, so that getter
        // must exist or every execution would revert later.
        (bool epochProbed, bytes memory epochData) = guardianSet.staticcall(
            abi.encodeWithSignature("guardianEpoch()")
        );
        if (!epochProbed || epochData.length < 32) revert GuardianProbeFailed();

        TIMELOCK = timelock;
        GUARDIANS = IGuardianSet(guardianSet);
    }

    // ─────────────────────────────────────────────────────────── pause ──

    /// @notice Pause a target immediately. One guardian is enough.
    /// @dev Invalidates outstanding approvals: they were collected while the
    ///      target was running and must not re-open it now.
    function pause(address target) external nonReentrant {
        _requireGuardian(msg.sender);
        _requireContract(target);
        _resetApprovals(target);
        _call(target, IPausableTarget.pause.selector, true);
        emit PausedByGuardian(target, msg.sender);
    }

    // ───────────────────────────────────────────────────────── unpause ──

    /// @notice Approve unpausing a target in the current epoch.
    /// @dev Stamps the approval with the timestamp and the guardian-set epoch.
    ///      The challenge window is derived from those stamps at execution and on
    ///      every unpauseReadyAt() read, so no timer needs re-arming here.
    function approveUnpause(address target) external nonReentrant {
        _requireGuardian(msg.sender);
        _requireContract(target);

        uint256 slot = approvalEpoch[target] + 1;
        uint256 guardianEpochNow = GUARDIANS.guardianEpoch();
        // solhint-disable-next-line not-rely-on-time
        uint256 nowTimestamp = block.timestamp;

        if (approvedAtEpoch[target][msg.sender] == slot) {
            // Already approved in this controller epoch. A repeat is refused
            // unless the guardian set changed in between, in which case this is a
            // re-approval for the new set and the record is refreshed in place:
            // pushing again would put the same guardian in the approver list
            // twice, and both entries resolve to the same record, so it would be
            // counted twice at execution.
            if (approvedAtGuardianEpoch[target][msg.sender] == guardianEpochNow) revert AlreadyApproved();
        } else {
            approvedAtEpoch[target][msg.sender] = slot;
            _approvers[target].push(msg.sender);
            _approverIndex[target][msg.sender] = _approvers[target].length;
            unchecked {
                approvalCount[target] += 1;
            }
        }

        approvedAtGuardianEpoch[target][msg.sender] = guardianEpochNow;
        approvedAt[target][msg.sender] = nowTimestamp;

        uint256 approvals = approvalCount[target];
        uint256 readyAt;
        if (approvals >= UNPAUSE_THRESHOLD) {
            readyAt = nowTimestamp + UNPAUSE_DELAY;
        }
        emit UnpauseApproved(target, msg.sender, approvals, readyAt);
    }

    /// @notice Withdraw an approval before execution.
    function revokeUnpause(address target) external nonReentrant {
        _requireGuardian(msg.sender);
        if (target == address(0)) revert ZeroAddress();
        uint256 slot = approvalEpoch[target] + 1;
        if (approvedAtEpoch[target][msg.sender] != slot) revert NotApproved();

        approvedAtEpoch[target][msg.sender] = 0;
        delete approvedAtGuardianEpoch[target][msg.sender];
        delete approvedAt[target][msg.sender];
        _removeApprover(target, msg.sender);
        uint256 approvals = approvalCount[target] - 1;
        approvalCount[target] = approvals;

        emit UnpauseApprovalRevoked(target, msg.sender, approvals);
    }

    /// @notice Execute an unpause once three counted approvals are each at least
    ///         the challenge window old.
    /// @dev Callable by anyone: the approvals are the authority, not the caller.
    ///      Approvers are re-validated against the live guardian set and the
    ///      current guardian-set epoch here, so a signer removed after approving
    ///      cannot contribute, and the window is measured from the newest
    ///      approval that survives those checks.
    function executeUnpause(address target) external nonReentrant {
        _requireContract(target);

        (uint256 valid, uint256 newest) = _countedApprovals(target);
        if (valid < UNPAUSE_THRESHOLD) revert BelowThreshold(valid, UNPAUSE_THRESHOLD);

        // solhint-disable-next-line not-rely-on-time
        uint256 readyAt = newest + UNPAUSE_DELAY;
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < readyAt) revert NotReady(readyAt, block.timestamp);

        // Consume approvals before the external call. A reverting target unwinds
        // the whole transaction, restoring this state, so a retry keeps them.
        _resetApprovals(target);

        _call(target, IPausableTarget.unpause.selector, false);
        emit UnpausedByGuardians(target, valid);
    }

    // ──────────────────────────────────────────────── governance override ──

    /// @notice Governance pause. Works even if every guardian is unavailable.
    function forcePause(address target) external onlyTimelock nonReentrant {
        _requireContract(target);
        _resetApprovals(target);
        _call(target, IPausableTarget.pause.selector, true);
        emit ForcedPause(target, msg.sender);
    }

    /// @notice Governance unpause.
    /// @dev This is only the restart path if the target accepts the controller
    ///      (or the timelock itself) on unpause. Several targets gate unpause on
    ///      DEFAULT_ADMIN_ROLE while gating pause on a guardian role, so wiring
    ///      must grant the controller the unpause role too, or those targets must
    ///      be upgraded before this path works. Invalidates approvals, so a stale
    ///      count cannot survive a governance restart.
    function forceUnpause(address target) external onlyTimelock nonReentrant {
        _requireContract(target);
        _resetApprovals(target);
        _call(target, IPausableTarget.unpause.selector, false);
        emit ForcedUnpause(target, msg.sender);
    }

    /// @notice Invalidate every outstanding approval for a target.
    function clearApprovals(address target) external onlyTimelock nonReentrant {
        if (target == address(0)) revert ZeroAddress();
        uint256 previous = approvalEpoch[target];
        _resetApprovals(target);
        emit ApprovalsCleared(target, previous);
    }

    // ──────────────────────────────────────────────────────────── views ──

    /// @notice Stored approval count for a target, in the current epoch. Includes
    ///         approvals whose guardian has since been removed or whose guardian
    ///         set has since changed; use validApprovalsFor() for the number that
    ///         would actually count at execution.
    function approvalsFor(address target) external view returns (uint256) {
        return approvalCount[target];
    }

    /// @notice Approvals that would count if execution were attempted now.
    function validApprovalsFor(address target) external view returns (uint256 valid) {
        (valid, ) = _countedApprovals(target);
    }

    /// @notice Whether a guardian has approved in the current epoch under the
    ///         current guardian set.
    function hasApproved(address target, address guardian) external view returns (bool) {
        return
            approvedAtEpoch[target][guardian] == approvalEpoch[target] + 1 &&
            approvedAtGuardianEpoch[target][guardian] == GUARDIANS.guardianEpoch();
    }

    /// @notice The earliest timestamp at which executeUnpause would succeed, or
    ///         zero when fewer than UNPAUSE_THRESHOLD approvals would count now.
    /// @dev Recomputed from the live guardian set and the current guardian-set
    ///      epoch on every read, so it can never report a window that has already
    ///      run out under a longer-lived approval, nor one that a removed guardian
    ///      is still holding up. There is no stored copy to go stale.
    function unpauseReadyAt(address target) external view returns (uint256) {
        (uint256 valid, uint256 newest) = _countedApprovals(target);
        if (valid < UNPAUSE_THRESHOLD) return 0;
        return newest + UNPAUSE_DELAY;
    }

    // ────────────────────────────────────────────────────────── internal ──

    /// @dev Count approvers that satisfy every condition for execution (recorded
    ///      in the current controller epoch, recorded under the current
    ///      guardian-set epoch, still a guardian) and return the newest of their
    ///      approval timestamps. The newest timestamp is the one that has to clear
    ///      the challenge window, so every counted approval is at least that old.
    function _countedApprovals(address target) private view returns (uint256 valid, uint256 newest) {
        uint256 slot = approvalEpoch[target] + 1;
        uint256 guardianEpochNow = GUARDIANS.guardianEpoch();
        address[] storage list = _approvers[target];
        for (uint256 i = 0; i < list.length; ++i) {
            address approver = list[i];
            if (approvedAtEpoch[target][approver] != slot) continue;
            if (approvedAtGuardianEpoch[target][approver] != guardianEpochNow) continue;
            if (!GUARDIANS.isGuardian(approver)) continue;
            unchecked {
                ++valid;
            }
            uint256 approvedAtThis = approvedAt[target][approver];
            if (approvedAtThis > newest) newest = approvedAtThis;
        }
    }

    /// @dev Swap-and-pop an approver so a later re-approval cannot leave a
    ///      duplicate that would be counted twice at execution.
    function _removeApprover(address target, address approver) private {
        uint256 index = _approverIndex[target][approver];
        if (index == 0) return;
        address[] storage list = _approvers[target];
        address last = list[list.length - 1];
        list[index - 1] = last;
        _approverIndex[target][last] = index;
        list.pop();
        delete _approverIndex[target][approver];
    }

    /// @dev Clear the current epoch's approvals and advance the epoch so stale
    ///      slots can never match again. The per-guardian records are left in
    ///      place: they are unreachable once the slot no longer matches.
    function _resetApprovals(address target) private {
        delete _approvers[target];
        approvalCount[target] = 0;
        unchecked {
            approvalEpoch[target] += 1;
        }
    }

    function _requireContract(address target) private view {
        if (target == address(0)) revert ZeroAddress();
        if (target.code.length == 0) revert NotAContract(target);
    }

    /// @dev Guardian membership check, done inside the nonReentrant body so the
    ///      lock is held before this external call. The result is cached in a
    ///      local: one lookup, one decision.
    function _requireGuardian(address account) private view {
        bool isMember = GUARDIANS.isGuardian(account);
        if (!isMember) revert NotGuardian(account);
    }

    /// @dev Call the target and require the post-condition to be verifiable and
    ///      true. A target whose pause() is a silent no-op would otherwise be
    ///      reported as halted, and a target with no paused() getter could not be
    ///      checked at all, so both are refused.
    function _call(address target, bytes4 selector, bool expectPaused) private {
        // solhint-disable-next-line avoid-low-level-calls
        (bool ok, ) = target.call(abi.encodeWithSelector(selector));
        if (!ok) revert TargetCallFailed(target, selector);

        // solhint-disable-next-line avoid-low-level-calls
        (bool hasView, bytes memory data) = target.staticcall(abi.encodeWithSignature("paused()"));
        if (!hasView || data.length < 32) revert TargetStateUnverifiable(target);

        bool pausedNow = abi.decode(data, (bool));
        if (pausedNow != expectPaused) revert TargetStateMismatch(target, pausedNow);
    }
}
