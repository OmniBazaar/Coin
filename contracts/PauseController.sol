// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title PauseController
 * @notice Holds the pause role on money-bearing contracts and separates the cost
 *         of stopping from the cost of restarting.
 *
 *  - Pause: any single guardian. Immediate.
 *  - Unpause: three distinct guardians approve a target that is already paused,
 *    a short challenge window passes, then anyone may execute. Still minutes,
 *    not days.
 *  - Governance (the timelock) can always pause, unpause, clear approvals,
 *    allow or disallow a target, and repoint the guardian set.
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
 * Why an approval requires the target to be paused already (audit finding F1):
 * this controller is not the only pause path. EmergencyGuardian.pauseContract()
 * stops the same targets, and a pause made there would never reach the
 * invalidation above. Requiring paused() == true before an approval is recorded
 * removes the ordering from the problem: approvals can only ever be collected
 * against a stop that is already in effect, whoever made it. executeUnpause
 * re-checks the same condition, so a target re-opened by some other path
 * mid-window is not "unpaused" again by a stale quorum.
 *
 * Why approvals carry the guardian-set epoch: a guardian removed and re-added is
 * a different signer for the purposes of this contract. An approval recorded
 * under a previous guardian set is ignored, so re-adding an address cannot
 * resurrect an approval (or a timer) from before the change. The same applies
 * when the timelock repoints GUARDIANS at a different contract: the controller
 * keeps its own guardianSetEpoch so approvals collected under the old contract
 * are ignored even if the new one reports the same guardianEpoch().
 *
 * Why approvers are re-validated at execution: a guardian removed between
 * approval and execution must not contribute to the threshold.
 *
 * Why the target's paused() getter is mandatory: a target that accepts pause()
 * but does not expose paused() cannot be verified, so the controller would
 * consume approvals and announce a stop that never happened.
 *
 * Why the target allowlist exists (audit finding F4): the controller's authority
 * is bounded by the role grants on each target, but there is no reason for it to
 * be able to act on an address governance never intended. The timelock registers
 * and unregisters targets, and every path that calls a target checks the list,
 * so the set the controller can touch is visible on chain in one place.
 *
 * Guardian membership is read live from the guardian contract, and the timelock
 * may repoint the controller at a new guardian contract (audit finding F6). The
 * signer roster has to be able to change — EmergencyGuardian.addGuardian() and
 * removeGuardian() are themselves timelock actions — so freezing the pointer
 * would freeze this controller to one roster. The timelock pointer stays
 * immutable.
 *
 * Deliberately dependency-free: no upgradeability, no funds, no token hooks.
 * The only external calls are isGuardian(), guardianCount(), guardianEpoch(),
 * and pause()/unpause()/paused() on a registered target, so the audit surface is
 * this file alone.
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

    /// @dev Probed when the pointer is set, so a contract that cannot report a
    ///      roster size is refused at wiring time instead of being wired.
    function guardianCount() external view returns (uint256);
}

contract PauseController {
    /// @notice Distinct guardian approvals required to unpause a target.
    uint256 public constant UNPAUSE_THRESHOLD = 3;

    /// @notice Wait between the newest counted approval and execution. Any
    ///         guardian can revoke inside this window, so an execution cannot
    ///         front-run it.
    uint256 public constant UNPAUSE_DELAY = 1 hours;

    /// @notice The timelock that administers this controller. Immutable: the
    ///         administration path must not be movable.
    address public immutable TIMELOCK;

    /// @notice The contract whose isGuardian() decides who may pause or approve.
    ///         Repointable by the timelock (setGuardianSet), so a signer roster
    ///         change is one governance action rather than a redeploy.
    IGuardianSet public GUARDIANS;

    // ───────────────────────── storage layout ─────────────────────────
    // Four groups, in this order:
    //   1. wiring: the guardian-pointer generation and the target allowlist;
    //   2. per-target state: which invalidation epoch the target is in and how
    //      many approvals are stored for it. The ready time is not stored: it is
    //      derived on read by unpauseReadyAt(), because a stored copy would go
    //      stale the moment a guardian was removed from the set;
    //   3. per-(target, guardian) approval records: the controller epoch slot,
    //      the guardian-set epoch, the guardian-pointer generation, and the
    //      timestamp;
    //   4. the approver list and its index, which are always written together;
    //   5. the reentrancy lock, last, because it belongs to no group.
    // Nothing here is append-only-sensitive: this contract has never been
    // deployed, so the layout is chosen for readability and grouping.

    /// @dev Incremented whenever the timelock repoints GUARDIANS. Every approval
    ///      records the generation it was made in, so repointing invalidates
    ///      in-flight approvals even when the new guardian contract reports the
    ///      same guardianEpoch() as the old one.
    /// @notice How many times the timelock has repointed GUARDIANS. Approvals
    ///         recorded under an earlier generation are ignored.
    uint256 public guardianSetEpoch;

    /// @notice Targets this controller may pause, approve, or unpause. Maintained
    ///         by the timelock, so the reachable set is one on-chain list.
    mapping(address => bool) public isRegisteredTarget;

    /// @dev Current invalidation epoch per target. Bumped whenever approvals are
    ///      dropped (pause, force pause, force unpause, clear, unregister,
    ///      execute), which makes every stored slot in the old epoch unreachable.
    mapping(address => uint256) public approvalEpoch;

    /// @dev Count of approvals stored in the current epoch, without live
    ///      re-validation. Reported by approvalsFor(); the authoritative count at
    ///      execution is recomputed against the live guardian set and the current
    ///      guardian-set epochs.
    mapping(address => uint256) public approvalCount;

    /// @dev target => guardian => controller epoch slot plus one, in which that
    ///      guardian approved. Zero means no approval in the current epoch.
    mapping(address => mapping(address => uint256)) public approvedAtEpoch;

    /// @dev target => guardian => value of IGuardianSet.guardianEpoch() seen when
    ///      the approval was recorded. An approval whose stored epoch differs
    ///      from the current one is ignored at execution and when counting.
    mapping(address => mapping(address => uint256)) public approvedAtGuardianEpoch;

    /// @dev target => guardian => value of guardianSetEpoch when the approval was
    ///      recorded. An approval made before the timelock repointed GUARDIANS is
    ///      ignored, so a roster swap cannot inherit a quorum.
    /// @notice The guardian-pointer generation an approval was recorded under.
    mapping(address => mapping(address => uint256)) public approvedAtSetEpoch;

    /// @dev target => guardian => block timestamp of the approval. This is the
    ///      only anchor for the challenge window.
    mapping(address => mapping(address => uint256)) public approvedAt;

    /// @dev Every address that approved in the current epoch, in order. Bounded
    ///      by the guardian set size because a second approval in the same epoch
    ///      is refused. Cleared when the epoch advances.
    mapping(address => address[]) private _approvers;

    /// @dev target => approver => 1-based index in _approvers, so a revoke can
    ///      remove the entry instead of leaving a duplicate that would count
    ///      twice at execution. Always written and cleared with the list itself.
    mapping(address => mapping(address => uint256)) private _approverIndex;

    uint256 private _lock = 1;

    /// @dev The trailing field is the target's approval epoch after the call, so
    ///      every approval lifecycle event is joinable to the epoch that governs
    ///      it (audit finding F13).
    event PausedByGuardian(address indexed target, address indexed guardian, uint256 approvalEpoch);
    /// @dev readyAt is the window as computed at approval time (the newest
    ///      approval plus UNPAUSE_DELAY), or zero below the threshold. The
    ///      authoritative current value is unpauseReadyAt().
    event UnpauseApproved(
        address indexed target,
        address indexed guardian,
        uint256 approvals,
        uint256 readyAt,
        uint256 approvalEpoch
    );
    event UnpauseApprovalRevoked(
        address indexed target,
        address indexed guardian,
        uint256 approvals,
        uint256 approvalEpoch
    );
    event UnpausedByGuardians(address indexed target, uint256 approvals, uint256 approvalEpoch);
    event ForcedPause(address indexed target, address indexed admin, uint256 approvalEpoch);
    event ForcedUnpause(address indexed target, address indexed admin, uint256 approvalEpoch);
    event ApprovalsCleared(address indexed target, uint256 previousEpoch, uint256 approvalEpoch);
    /// @notice A target joined the allowlist this controller may act on.
    /// @param target The registered target
    event TargetRegistered(address indexed target);
    /// @dev unregisterTarget also drops the target's outstanding approvals, so
    ///      the event carries the epoch they died with.
    /// @notice A target left the allowlist and its approvals were dropped.
    /// @param target The deregistered target
    /// @param approvalEpoch The target's new approval epoch
    event TargetUnregistered(address indexed target, uint256 approvalEpoch);
    /// @notice The timelock pointed this controller at a different guardian
    ///         contract, which invalidated every in-flight approval.
    /// @param previousSet The guardian contract that was in use
    /// @param newSet The guardian contract now in use
    /// @param guardianSetEpoch The new guardian-pointer generation
    event GuardianSetChanged(address indexed previousSet, address indexed newSet, uint256 guardianSetEpoch);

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

    /// @notice The target is not on the timelock-maintained allowlist.
    error TargetNotRegistered(address target);

    /// @notice The target is already on the allowlist.
    error TargetAlreadyRegistered(address target);

    /// @notice An approval or an unpause was attempted against a target that is
    ///         not currently stopped. Approvals only arm against a real pause.
    error TargetNotPaused(address target);

    error GuardianProbeFailed();

    /// @notice A guardian set was rejected because it has fewer members than the
    ///         unpause threshold, so it could never complete a restart.
    error GuardianSetTooSmall(uint256 guardians);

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
        _probeGuardianSet(guardianSet);

        TIMELOCK = timelock;
        GUARDIANS = IGuardianSet(guardianSet);
    }

    // ─────────────────────────────────────────────────────────── pause ──

    /// @notice Pause a target immediately. One guardian is enough.
    /// @dev Invalidates outstanding approvals: they were collected while the
    ///      target was running and must not re-open it now.
    function pause(address target) external nonReentrant {
        _requireGuardian(msg.sender);
        _requireRegisteredContract(target);
        _resetApprovals(target);
        _call(target, IPausableTarget.pause.selector, true);
        emit PausedByGuardian(target, msg.sender, approvalEpoch[target]);
    }

    // ───────────────────────────────────────────────────────── unpause ──

    /// @notice Approve unpausing a target that is already paused.
    /// @dev Refuses unless the target reports paused() == true right now. That
    ///      check is what makes a pause made through EmergencyGuardian (or any
    ///      other path) safe: there is no window in which approvals can be
    ///      collected against a running target and then redeemed the moment a
    ///      stop lands. Stamps the approval with the timestamp, the guardian-set
    ///      epoch and the guardian-pointer generation. The challenge window is
    ///      derived from those stamps at execution and on every unpauseReadyAt()
    ///      read, so no timer needs re-arming here.
    function approveUnpause(address target) external nonReentrant {
        _requireGuardian(msg.sender);
        _requireRegisteredContract(target);
        _requirePausedNow(target);

        uint256 slot = approvalEpoch[target] + 1;
        uint256 guardianEpochNow = GUARDIANS.guardianEpoch();
        uint256 setEpochNow = guardianSetEpoch;
        // solhint-disable-next-line not-rely-on-time
        uint256 nowTimestamp = block.timestamp;

        if (approvedAtEpoch[target][msg.sender] == slot) {
            // Already approved in this controller epoch. A repeat is refused
            // unless the guardian set changed in between, in which case this is a
            // re-approval for the new set and the record is refreshed in place:
            // pushing again would put the same guardian in the approver list
            // twice, and both entries resolve to the same record, so it would be
            // counted twice at execution.
            if (
                approvedAtGuardianEpoch[target][msg.sender] == guardianEpochNow &&
                approvedAtSetEpoch[target][msg.sender] == setEpochNow
            ) revert AlreadyApproved();
        } else {
            approvedAtEpoch[target][msg.sender] = slot;
            _approvers[target].push(msg.sender);
            _approverIndex[target][msg.sender] = _approvers[target].length;
            unchecked {
                approvalCount[target] += 1;
            }
        }

        approvedAtGuardianEpoch[target][msg.sender] = guardianEpochNow;
        approvedAtSetEpoch[target][msg.sender] = setEpochNow;
        approvedAt[target][msg.sender] = nowTimestamp;

        uint256 approvals = approvalCount[target];
        uint256 readyAt;
        if (approvals >= UNPAUSE_THRESHOLD) {
            readyAt = nowTimestamp + UNPAUSE_DELAY;
        }
        emit UnpauseApproved(target, msg.sender, approvals, readyAt, slot - 1);
    }

    /// @notice Withdraw an approval before execution.
    function revokeUnpause(address target) external nonReentrant {
        _requireGuardian(msg.sender);
        if (target == address(0)) revert ZeroAddress();
        uint256 slot = approvalEpoch[target] + 1;
        if (approvedAtEpoch[target][msg.sender] != slot) revert NotApproved();

        approvedAtEpoch[target][msg.sender] = 0;
        delete approvedAtGuardianEpoch[target][msg.sender];
        delete approvedAtSetEpoch[target][msg.sender];
        delete approvedAt[target][msg.sender];
        _removeApprover(target, msg.sender);
        uint256 approvals = approvalCount[target] - 1;
        approvalCount[target] = approvals;

        emit UnpauseApprovalRevoked(target, msg.sender, approvals, slot - 1);
    }

    /// @notice Execute an unpause once three counted approvals are each at least
    ///         the challenge window old and the target is still paused.
    /// @dev Callable by anyone: the approvals are the authority, not the caller.
    ///      Approvers are re-validated against the live guardian set and the
    ///      current guardian-set epochs here, so a signer removed after approving
    ///      cannot contribute, and the window is measured from the newest
    ///      approval that survives those checks. The target must still report
    ///      paused() == true: if another pause path was undone in the meantime
    ///      there is nothing to restart, and consuming the approvals would only
    ///      discard a quorum.
    function executeUnpause(address target) external nonReentrant {
        _requireRegisteredContract(target);
        _requirePausedNow(target);

        (uint256 valid, uint256 newest) = _countedApprovals(target);
        if (valid < UNPAUSE_THRESHOLD) revert BelowThreshold(valid, UNPAUSE_THRESHOLD);

        // solhint-disable-next-line not-rely-on-time
        uint256 readyAt = newest + UNPAUSE_DELAY;
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < readyAt) revert NotReady(readyAt, block.timestamp);

        // Consume approvals before the external call. A reverting target unwinds
        // the whole transaction, restoring this state, so a retry keeps them.
        _resetApprovals(target);
        uint256 slot = approvalEpoch[target];

        _call(target, IPausableTarget.unpause.selector, false);
        emit UnpausedByGuardians(target, valid, slot);
    }

    // ──────────────────────────────────────────────── governance override ──

    /// @notice Governance pause. Works even if every guardian is unavailable.
    function forcePause(address target) external onlyTimelock nonReentrant {
        _requireRegisteredContract(target);
        _resetApprovals(target);
        _call(target, IPausableTarget.pause.selector, true);
        emit ForcedPause(target, msg.sender, approvalEpoch[target]);
    }

    /// @notice Governance unpause.
    /// @dev The target must accept this controller (or the timelock) on unpause,
    ///      and it must be on this controller's allowlist.
    ///
    ///      READ THIS BEFORE GRANTING A ROLE. On some targets the only role that
    ///      gates unpause() is an ADMIN role — OmniTreasuryV2 and POLManager both
    ///      gate it on DEFAULT_ADMIN_ROLE, which also controls role changes and,
    ///      on POLManager, the trading-target allowlist. Granting that role to
    ///      this contract is a deliberate, separately reviewed decision, not a
    ///      wiring detail: it is safe only because this contract has exactly two
    ///      target-facing calls, pause() and unpause(), and can make them only on
    ///      timelock-registered targets. The residual risk is that the grant is
    ///      wider than the need: the controller then holds admin authority it
    ///      never uses, so any future change that adds a call path here would
    ///      carry that authority with it, and every future audit of this contract
    ///      must treat it as an admin-role holder on those targets rather than a
    ///      pause-only holder. Where the target has a dedicated pause role that
    ///      also gates unpause, grant that instead.
    ///
    ///      Invalidates approvals, so a stale count cannot survive a governance
    ///      restart.
    function forceUnpause(address target) external onlyTimelock nonReentrant {
        _requireRegisteredContract(target);
        _resetApprovals(target);
        _call(target, IPausableTarget.unpause.selector, false);
        emit ForcedUnpause(target, msg.sender, approvalEpoch[target]);
    }

    /// @notice Invalidate every outstanding approval for a target.
    function clearApprovals(address target) external onlyTimelock nonReentrant {
        if (target == address(0)) revert ZeroAddress();
        uint256 previous = approvalEpoch[target];
        _resetApprovals(target);
        emit ApprovalsCleared(target, previous, approvalEpoch[target]);
    }

    /// @notice Add a target to the allowlist this controller may act on.
    /// @dev Timelock only. Requiring code keeps a pre-deployment or mistyped
    ///      address out of the list; the timelock registers a target after it is
    ///      deployed and has granted this controller its pause role.
    /// @param target Contract address to allow
    function registerTarget(address target) external onlyTimelock nonReentrant {
        if (target == address(0)) revert ZeroAddress();
        if (target.code.length == 0) revert NotAContract(target);
        if (isRegisteredTarget[target]) revert TargetAlreadyRegistered(target);
        isRegisteredTarget[target] = true;
        emit TargetRegistered(target);
    }

    /// @notice Remove a target from the allowlist and drop its approvals.
    /// @dev Timelock only. Deregistering advances the target's approval epoch, so
    ///      a quorum collected before removal cannot be redeemed if the target is
    ///      later registered again.
    /// @param target Contract address to disallow
    function unregisterTarget(address target) external onlyTimelock nonReentrant {
        if (target == address(0)) revert ZeroAddress();
        if (!isRegisteredTarget[target]) revert TargetNotRegistered(target);
        isRegisteredTarget[target] = false;
        _resetApprovals(target);
        emit TargetUnregistered(target, approvalEpoch[target]);
    }

    /// @notice Repoint this controller at a different guardian contract.
    /// @dev Timelock only. The guardian roster has to be changeable, and
    ///      EmergencyGuardian manages its own roster behind its own timelock, so
    ///      freezing this pointer would freeze this controller to one deployment.
    ///      Zero and codeless addresses are refused, the same probes the
    ///      constructor runs are repeated (guardianCount() >= UNPAUSE_THRESHOLD,
    ///      isGuardian(address(0)) == false, guardianEpoch() answers), and the
    ///      guardian-pointer generation advances so every in-flight approval is
    ///      ignored from this block on.
    /// @param guardianSet The guardian contract to use from now on
    function setGuardianSet(address guardianSet) external onlyTimelock nonReentrant {
        if (guardianSet == address(0)) revert ZeroAddress();
        if (guardianSet.code.length == 0) revert NotAContract(guardianSet);
        _probeGuardianSet(guardianSet);

        address previous = address(GUARDIANS);
        GUARDIANS = IGuardianSet(guardianSet);
        unchecked {
            guardianSetEpoch += 1;
        }
        emit GuardianSetChanged(previous, guardianSet, guardianSetEpoch);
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
    ///         current guardian set and guardian-pointer generation.
    function hasApproved(address target, address guardian) external view returns (bool) {
        return
            approvedAtEpoch[target][guardian] == approvalEpoch[target] + 1 &&
            approvedAtGuardianEpoch[target][guardian] == GUARDIANS.guardianEpoch() &&
            approvedAtSetEpoch[target][guardian] == guardianSetEpoch;
    }

    /// @notice The earliest timestamp at which executeUnpause would succeed, or
    ///         zero when fewer than UNPAUSE_THRESHOLD approvals would count now.
    /// @dev Recomputed from the live guardian set and the current guardian-set
    ///      epochs on every read, so it can never report a window that has already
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
    ///      guardian-set epoch and guardian-pointer generation, still a guardian)
    ///      and return the newest of their approval timestamps. The newest
    ///      timestamp is the one that has to clear the challenge window, so every
    ///      counted approval is at least that old.
    function _countedApprovals(address target) private view returns (uint256 valid, uint256 newest) {
        uint256 slot = approvalEpoch[target] + 1;
        uint256 guardianEpochNow = GUARDIANS.guardianEpoch();
        uint256 setEpochNow = guardianSetEpoch;
        address[] storage list = _approvers[target];
        for (uint256 i = 0; i < list.length; ++i) {
            address approver = list[i];
            if (approvedAtEpoch[target][approver] != slot) continue;
            if (approvedAtGuardianEpoch[target][approver] != guardianEpochNow) continue;
            if (approvedAtSetEpoch[target][approver] != setEpochNow) continue;
            if (!GUARDIANS.isGuardian(approver)) continue;
            unchecked {
                ++valid;
            }
            uint256 approvedAtThis = approvedAt[target][approver];
            if (approvedAtThis > newest) newest = approvedAtThis;
        }
    }

    /// @dev Swap-and-pop an approver so a later re-approval cannot leave a
    ///      duplicate that would be counted twice at execution. Both guards are
    ///      real: an index of zero means "never in the list", and an index past
    ///      the end means the record belongs to an epoch this list has already
    ///      been cleared for. Reading list[list.length - 1] on an empty list would
    ///      underflow and revert the revoke (audit finding F12).
    function _removeApprover(address target, address approver) private {
        uint256 index = _approverIndex[target][approver];
        if (index == 0) return;
        address[] storage list = _approvers[target];
        uint256 length = list.length;
        if (index > length) {
            // Stale slot from a cleared epoch: nothing to remove, only the index
            // to drop. The approval record itself is deleted by the caller.
            delete _approverIndex[target][approver];
            return;
        }
        if (index != length) {
            address last = list[length - 1];
            list[index - 1] = last;
            _approverIndex[target][last] = index;
        }
        list.pop();
        delete _approverIndex[target][approver];
    }

    /// @dev Clear the current epoch's approvers, their index entries, and the
    ///      stored count, then advance the epoch so stale approval slots can never
    ///      match again. The per-guardian approval records are left in place: they
    ///      are unreachable once the slot no longer matches. Clearing the index
    ///      with the list means a later epoch cannot see an index into a list that
    ///      no longer holds that guardian (audit finding F11).
    function _resetApprovals(address target) private {
        address[] storage list = _approvers[target];
        uint256 length = list.length;
        for (uint256 i = 0; i < length; ++i) {
            delete _approverIndex[target][list[i]];
        }
        delete _approvers[target];
        approvalCount[target] = 0;
        unchecked {
            approvalEpoch[target] += 1;
        }
    }

    /// @dev A target must have code and be on the timelock-maintained allowlist.
    ///      Order matters only for the error reported: a codeless address is
    ///      reported as codeless whether or not it was ever registered.
    function _requireRegisteredContract(address target) private view {
        if (target == address(0)) revert ZeroAddress();
        if (target.code.length == 0) revert NotAContract(target);
        if (!isRegisteredTarget[target]) revert TargetNotRegistered(target);
    }

    /// @dev Guardian membership check, done inside the nonReentrant body so the
    ///      lock is held before this external call. The result is cached in a
    ///      local: one lookup, one decision.
    function _requireGuardian(address account) private view {
        bool isMember = GUARDIANS.isGuardian(account);
        if (!isMember) revert NotGuardian(account);
    }

    /// @dev Require the target to report paused() == true right now, so approvals
    ///      only ever arm against a stop that is already in effect.
    function _requirePausedNow(address target) private view {
        if (!_readPaused(target)) revert TargetNotPaused(target);
    }

    /// @dev Read paused() and require the target to answer with a 32-byte word. A
    ///      target that cannot answer is unverifiable, not "not paused".
    function _readPaused(address target) private view returns (bool) {
        // solhint-disable-next-line avoid-low-level-calls
        (bool hasView, bytes memory data) = target.staticcall(abi.encodeWithSignature("paused()"));
        if (!hasView || data.length < 32) revert TargetStateUnverifiable(target);
        return abi.decode(data, (bool));
    }

    /// @dev Call the target and require the post-condition to be verifiable and
    ///      true. A target whose pause() is a silent no-op would otherwise be
    ///      reported as halted, and a target with no paused() getter could not be
    ///      checked at all, so both are refused.
    function _call(address target, bytes4 selector, bool expectPaused) private {
        // solhint-disable-next-line avoid-low-level-calls
        (bool ok, ) = target.call(abi.encodeWithSelector(selector));
        if (!ok) revert TargetCallFailed(target, selector);

        bool pausedNow = _readPaused(target);
        if (pausedNow != expectPaused) revert TargetStateMismatch(target, pausedNow);
    }

    /// @dev Probe a guardian contract before this controller depends on it. The
    ///      constructor and setGuardianSet share this so the two can never drift:
    ///      address(0) must answer false (decoding the answer, not merely the
    ///      length, is what detects a stub that says yes to everyone), the roster
    ///      must be at least UNPAUSE_THRESHOLD so a restart is possible at all,
    ///      and guardianEpoch() must answer because every approval is stamped
    ///      with it.
    function _probeGuardianSet(address guardianSet) private view {
        (bool probed, bytes memory probeData) = guardianSet.staticcall(
            abi.encodeWithSignature("isGuardian(address)", address(0))
        );
        if (!probed || probeData.length < 32) revert GuardianProbeFailed();
        if (abi.decode(probeData, (bool))) revert GuardianProbeFailed();

        (bool epochProbed, bytes memory epochData) = guardianSet.staticcall(
            abi.encodeWithSignature("guardianEpoch()")
        );
        if (!epochProbed || epochData.length < 32) revert GuardianProbeFailed();

        (bool countProbed, bytes memory countData) = guardianSet.staticcall(
            abi.encodeWithSignature("guardianCount()")
        );
        if (!countProbed || countData.length < 32) revert GuardianProbeFailed();
        uint256 count = abi.decode(countData, (uint256));
        if (count < UNPAUSE_THRESHOLD) revert GuardianSetTooSmall(count);
    }
}
