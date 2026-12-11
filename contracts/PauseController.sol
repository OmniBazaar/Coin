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
 * front-run a guardian's revoke. The window is the time a guardian who changes
 * their mind has to revoke before the restart lands.
 *
 * Why the window is measured from each counted guardian's first approval (audit
 * finding N1): the anchor is the NEWEST "first approval in the current approval
 * epoch" among the approvals that still count, and the ready time is that anchor
 * plus UNPAUSE_DELAY. Stated exactly, the rule at execution is: every counted
 * guardian's first approval in this epoch is at least UNPAUSE_DELAY old. That is
 * the whole of it. A guardian who revokes and re-approves keeps their original
 * stamp, and therefore keeps their original standing: their live approval can be
 * seconds old when execution lands, and no fresh window is owed to them. What
 * the anchor does guarantee is that the quorum was first assembled at least
 * UNPAUSE_DELAY ago and that no counted guardian joined it after the anchor — a
 * guardian counted for the first time in this epoch moves the anchor to their
 * own stamp, so the restart waits for them. That combination is what closes N1's
 * one-guardian veto; the intermediate third-newest rule also closed it, but by
 * measuring the age of the quorum instead of the age of each stamp, so a fresh
 * approver could be executed on after only the remainder of somebody else's
 * hour.
 *
 * The reachable cost, stated plainly: a guardian who is counted for the first
 * time in this epoch moves the anchor to their own stamp, which can delay a
 * restart that was already inside its window by up to one hour. It happens once
 * per guardian per epoch, because the stamp never moves again, and a later stamp
 * can only raise the anchor, never lower it, so no guardian can shorten another
 * approver's window. Revoking is the deliberate exception: it drops the guardian
 * from the count (that is their dissent) and re-approving restores them with the
 * stamp they already had. The ready time is still derived on read rather than
 * stored, because approvals expire and guardians are removed, so a stored copy
 * would go stale.
 *
 * Why approvals are invalidated on every pause-state transition: an approval
 * collected while the target was running must not be usable to re-open it after
 * a pause, which is exactly when an incident is in progress.
 *
 * Why an approval requires the target to be paused already (audit finding F1):
 * this controller is not the only pause path. EmergencyGuardian.pauseContract()
 * stops the same targets, and a pause made there would never reach the
 * invalidation above. Requiring paused() == true before an approval is recorded
 * makes approvals arm only against a stop that is already in effect, whoever
 * made it. executeUnpause re-checks the same condition, so a target re-opened by
 * some other path mid-window is not "unpaused" again by a stale quorum.
 *
 * What that does NOT close (audit finding N4), stated plainly: an approval is
 * bound to a boolean, not to a pause instance. A quorum collected during pause A
 * can be redeemed against a later pause B with no challenge window, provided the
 * target passed through the running state without this contract making that
 * transition (the approval epoch only advances on a transition this contract
 * performs). pause() now refuses a target that is already paused, so an
 * idempotent pause() cannot be used to wipe a quorum; that is a narrowing, not a
 * fix.
 *
 * The rule that follows from N4: on any target registered here, the pause role
 * must be held only by this contract, never also by EmergencyGuardian. A pause
 * made outside this contract does not reset this contract's approvals, so it can
 * be undone by a quorum collected against an earlier stop with no window at all.
 * registerTarget() enforces the rule where the wiring decision is made: it asks
 * the guardian contract isPausable(target) and refuses a target the guardian can
 * also pause. A guardian contract that does not answer that getter is treated as
 * "not pausable", so an older guardian cannot brick the allowlist.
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
 * Guardian membership is read live from the guardian contract. The signer roster
 * has to be able to change — EmergencyGuardian.addGuardian() and
 * removeGuardian() are themselves timelock actions — so freezing the pointer
 * would freeze this controller to one roster. The pointer is therefore movable,
 * but only in two steps with a fixed delay (audit finding N2): stageGuardianSet()
 * records a pending contract, and acceptGuardianSet() applies it once
 * GUARDIAN_SET_DELAY has run. The delay is a constant in this file on purpose, so
 * it cannot depend on how the timelock classifies the selector: this pointer is
 * the root of unpause authority, and a routine 48-hour proposal must not be able
 * to replace it in one cycle. Either step can be cancelled by the timelock. The
 * timelock address itself stays immutable.
 *
 * Deliberately dependency-free: no upgradeability, no funds, no token hooks.
 * The only external calls are isGuardian(), guardianEpoch(), guardianCount(),
 * isPausable() when a target is registered, and pause()/unpause()/paused() on a
 * registered target, so the audit surface is this file alone.
 */

interface IGuardianSet {
    function isGuardian(address account) external view returns (bool);

    /// @dev The guardian contract's own counter, incremented on every guardian
    ///      added or removed. Approvals are stamped with the value they saw.
    function guardianEpoch() external view returns (uint256);

    /// @dev Probed when the pointer is set, so a contract that cannot report a
    ///      roster size is refused at wiring time instead of being wired.
    function guardianCount() external view returns (uint256);

    /// @dev Whether the guardian contract is itself able to pause this target.
    ///      Read by registerTarget() to enforce the N4 wiring rule: a target
    ///      reachable by two pause paths can be re-stopped without this
    ///      controller's approval epoch advancing, so a quorum collected
    ///      against an earlier stop would unpause the later one with no
    ///      challenge window. This getter is OPTIONAL: a guardian contract
    ///      without it, or one that reverts on it, is read as "not pausable"
    ///      and registration proceeds, so an older guardian cannot brick the
    ///      allowlist. Any non-zero word counts as pausable.
    function isPausable(address target) external view returns (bool);
}

contract PauseController {
    /// @notice Distinct guardian approvals required to unpause a target.
    uint256 public constant UNPAUSE_THRESHOLD = 3;

    /// @notice Wait after the newest first-approval stamp among the counted
    ///         approvals before execution. Any guardian can revoke inside this
    ///         window, so an execution cannot front-run it.
    uint256 public constant UNPAUSE_DELAY = 1 hours;

    /// @notice Smallest guardian roster this controller will accept, at the
    ///         constructor and on every guardian-set change. Mirrors
    ///         EmergencyGuardian.MIN_GUARDIANS: a set smaller than that is not a
    ///         set the guardian contract itself would allow, and with only three
    ///         members every member is needed for a restart (audit finding N7).
    uint256 public constant MIN_GUARDIANS = 5;

    /// @notice Fixed wait between staging a new guardian contract and accepting
    ///         it. Deliberately a constant in this file rather than a value the
    ///         timelock reads from its own classification: this is the root of
    ///         unpause authority, so it must take at least this long even when
    ///         governance treats the staging call as routine (audit finding N2).
    uint256 public constant GUARDIAN_SET_DELAY = 7 days;

    /// @dev The two target-facing selectors. Kept as constants rather than
    ///      through an interface object because the target is always called
    ///      through a low-level call whose success and post-condition are both
    ///      checked here; declaring an interface this contract never calls
    ///      through would read as a dependency that does not exist.
    bytes4 private constant PAUSE_SELECTOR = bytes4(keccak256("pause()"));
    bytes4 private constant UNPAUSE_SELECTOR = bytes4(keccak256("unpause()"));

    /// @notice The timelock that administers this controller. Immutable: the
    ///         administration path must not be movable.
    address public immutable TIMELOCK;

    /// @notice The contract whose isGuardian() decides who may pause or approve.
    ///         Movable only through stageGuardianSet() then acceptGuardianSet()
    ///         after GUARDIAN_SET_DELAY, so a roster change is one governance
    ///         action that cannot be sprung in a single routine cycle.
    IGuardianSet public GUARDIANS;

    // ───────────────────────── storage layout ─────────────────────────
    // Five groups, in this order:
    //   1. wiring: the guardian-pointer generation, the staging slot for the
    //      next guardian contract, and the target allowlist;
    //   2. per-target state: which invalidation epoch the target is in and how
    //      many approvals are stored for it. The ready time is not stored: it is
    //      derived on read by unpauseReadyAt(), because a stored copy would go
    //      stale the moment a guardian was removed from the set;
    //   3. per-(target, guardian) approval records: the controller epoch slot,
    //      the guardian-set epoch, the guardian-pointer generation, and the
    //      first-approval stamp plus the key it was written under;
    //   4. the approver list and its index, which are always written together;
    //   5. the reentrancy lock, last, because it belongs to no group.
    // Nothing here is append-only-sensitive: this contract has never been
    // deployed, so the layout is chosen for readability and grouping.

    /// @dev Incremented whenever the timelock applies a new GUARDIANS contract.
    ///      Every approval records the generation it was made in, so a
    ///      replacement invalidates in-flight approvals even when the new
    ///      guardian contract reports the same guardianEpoch() as the old one.
    /// @notice How many times GUARDIANS has been replaced. Approvals recorded
    ///         under an earlier generation are ignored.
    uint256 public guardianSetEpoch;

    /// @notice The guardian contract a successful acceptGuardianSet() would
    ///         install, or address(0) when nothing is staged. Visible on chain so
    ///         the pending change can be watched for the whole GUARDIAN_SET_DELAY
    ///         (audit finding N2).
    address public pendingGuardianSet;

    /// @notice When pendingGuardianSet was staged. acceptGuardianSet() requires
    ///         block.timestamp >= this value + GUARDIAN_SET_DELAY.
    uint256 public pendingGuardianSetStagedAt;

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

    /// @dev target => guardian => block timestamp of that guardian's FIRST
    ///      approval in the current approval epoch, under the current guardian
    ///      set. This is the only anchor for the challenge window: the window is
    ///      measured from the newest stamp among the approvals that still count,
    ///      so every counted guardian's first approval in this epoch is at least
    ///      UNPAUSE_DELAY old at execution. A revoke followed by a re-approve
    ///      inside the same epoch does not move the stamp, so that guardian keeps
    ///      their original standing — their live approval may be much younger
    ///      than the window, and no new window is created for them.
    mapping(address => mapping(address => uint256)) public firstApprovedAt;

    /// @dev target => guardian => the (approval epoch, guardian epoch,
    ///      guardian-set epoch) triple that firstApprovedAt was written under,
    ///      hashed into one word. The stamp is reused only when this key still
    ///      matches, which is what makes the stamp survive a revoke inside one
    ///      epoch while a new epoch, a changed guardian set or a changed guardian
    ///      roster writes a fresh one. Hashing the triple keeps it to one slot
    ///      and one comparison, with no field-width truncation to get wrong. A
    ///      stale stamp left behind by a guardian who had already revoked before
    ///      the reset is unreachable: its key no longer matches, so the next
    ///      approval overwrites it.
    mapping(address => mapping(address => uint256)) private _firstApprovedKey;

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
    ///      first-approval stamp among the counted approvals plus UNPAUSE_DELAY),
    ///      or zero below the threshold. The authoritative current value is
    ///      unpauseReadyAt(). approvals is the number that would actually count,
    ///      not the stored count, so after a guardian-set change the event cannot
    ///      report a quorum that is not one (audit finding N6).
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
    /// @notice The timelock staged a replacement guardian contract. The pointer
    ///         does not move until acceptGuardianSet() and GUARDIAN_SET_DELAY
    ///         have both happened.
    /// @param previousSet The guardian contract still in use
    /// @param newSet The guardian contract that will be installed
    /// @param readyAt The earliest timestamp acceptGuardianSet() can succeed
    /// @param replacedPendingSet The staging this call discarded, or address(0)
    ///        when nothing was pending. Appended so the previous three fields
    ///        keep their positions.
    event GuardianSetStaged(
        address indexed previousSet,
        address indexed newSet,
        uint256 readyAt,
        address replacedPendingSet
    );
    /// @notice A staged guardian contract was discarded before it was accepted.
    /// @param cancelledSet The guardian contract that will not be installed
    event GuardianSetStageCancelled(address indexed cancelledSet);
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

    /// @notice registerTarget() was called for a target the guardian contract
    ///         reports as pausable by the guardian itself. Registering it would
    ///         leave two pause paths on one target, and a stop made by the
    ///         guardian never advances this controller's approval epoch, so a
    ///         quorum collected against an earlier stop could lift the later one
    ///         with no challenge window (audit finding N4).
    error TargetAlsoGuardianPausable(address target);

    /// @notice An approval or an unpause was attempted against a target that is
    ///         not currently stopped. Approvals only arm against a real pause.
    error TargetNotPaused(address target);

    /// @notice pause() was called against a target that already reports
    ///         paused() == true. Refused so a pause that changes nothing cannot
    ///         be used to wipe a quorum collected against the pause in effect
    ///         (audit finding N4).
    error TargetAlreadyPaused(address target);

    error GuardianProbeFailed();

    /// @notice A guardian set was rejected because it has fewer members than
    ///         MIN_GUARDIANS, so it is below the guardian contract's own floor and
    ///         a restart would need every member present.
    error GuardianSetTooSmall(uint256 guardians);

    /// @notice acceptGuardianSet() was called with no staged guardian contract.
    error NoGuardianSetStaged();

    /// @notice acceptGuardianSet() was called before GUARDIAN_SET_DELAY had run
    ///         since the staging call.
    error GuardianSetNotReady(uint256 readyAt, uint256 nowTimestamp);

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
    ///
    ///      Refuses a target that already reports paused() == true (audit finding
    ///      N4). Without that check, a guardian could wipe a quorum at will by
    ///      calling pause() on a target whose pause() is idempotent: the epoch
    ///      would advance, every approval would die, and the target would not
    ///      change state. The paused() read happens before the reset, so a
    ///      refusal leaves the quorum untouched.
    function pause(address target) external nonReentrant {
        _requireGuardian(msg.sender);
        _requireRegisteredContract(target);
        if (_readPaused(target)) revert TargetAlreadyPaused(target);
        _resetApprovals(target);
        _call(target, PAUSE_SELECTOR, true);
        emit PausedByGuardian(target, msg.sender, approvalEpoch[target]);
    }

    // ───────────────────────────────────────────────────────── unpause ──

    /// @notice Approve unpausing a target that is already paused.
    /// @dev Refuses unless the target reports paused() == true right now, so an
    ///      approval can only arm against a stop that is already in effect,
    ///      whoever made it. (It does not bind the approval to that particular
    ///      stop; see the N4 note in the contract header.) Stamps the approval
    ///      with the guardian-set epoch and the guardian-pointer generation. It
    ///      also stamps, once per epoch, the guardian's FIRST approval: a repeat
    ///      inside the same epoch leaves that first-approval stamp where it was,
    ///      so refreshing cannot push the challenge window forward. The challenge
    ///      window is derived from those stamps at execution and on every
    ///      unpauseReadyAt() read, so no timer needs re-arming here.
    ///
    ///      The event reports the number of approvals that would actually count,
    ///      recomputed against the live guardian set, not the stored count, so it
    ///      cannot announce a quorum that is not one (audit finding N6).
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

        // First approval of this epoch for this guardian: stamp it once, after the
        // duplicate check above so a refused repeat cannot pay for the write. A
        // revoke and re-approve inside the same epoch leaves the key matching, so
        // the original stamp stands; a new epoch, a changed guardian roster or a
        // changed guardian set changes the key, so the stamp is written fresh.
        uint256 stampKey = _firstApprovalKey(slot, guardianEpochNow, setEpochNow);
        if (_firstApprovedKey[target][msg.sender] != stampKey) {
            firstApprovedAt[target][msg.sender] = nowTimestamp;
            _firstApprovedKey[target][msg.sender] = stampKey;
        }

        approvedAtGuardianEpoch[target][msg.sender] = guardianEpochNow;
        approvedAtSetEpoch[target][msg.sender] = setEpochNow;

        // The guardian epoch read above is passed in rather than read again
        // inside the count: a guardian contract that answers differently on two
        // reads in one call would otherwise make the record just written fail its
        // own filter and report a quorum of zero.
        (uint256 approvals, uint256 anchor) = _countedApprovals(target, guardianEpochNow);
        uint256 readyAt;
        if (approvals >= UNPAUSE_THRESHOLD) {
            readyAt = anchor + UNPAUSE_DELAY;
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
        _removeApprover(target, msg.sender);
        uint256 approvals = approvalCount[target] - 1;
        approvalCount[target] = approvals;

        emit UnpauseApprovalRevoked(target, msg.sender, approvals, slot - 1);
    }

    /// @notice Execute an unpause once every counted approval has been held for
    ///         at least the challenge window and the target is still paused.
    /// @dev Callable by anyone: the approvals are the authority, not the caller.
    ///      Approvers are re-validated against the live guardian set and the
    ///      current guardian-set epochs here, so a signer removed after approving
    ///      cannot contribute, and the window is measured from the newest
    ///      first-approval stamp among the approvals that survive those checks
    ///      (audit finding N1). The guardian epoch is read once here and used for
    ///      every record in the same call, so one answer governs the whole check.
    ///      The target must still report paused() == true: if another pause path
    ///      was undone in the meantime there is nothing to restart, and consuming
    ///      the approvals would only discard a quorum.
    function executeUnpause(address target) external nonReentrant {
        _requireRegisteredContract(target);
        _requirePausedNow(target);

        (uint256 valid, uint256 anchor) = _countedApprovals(target, GUARDIANS.guardianEpoch());
        if (valid < UNPAUSE_THRESHOLD) revert BelowThreshold(valid, UNPAUSE_THRESHOLD);

        // solhint-disable-next-line not-rely-on-time
        uint256 readyAt = anchor + UNPAUSE_DELAY;
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < readyAt) revert NotReady(readyAt, block.timestamp);

        // Consume approvals before the external call. A reverting target unwinds
        // the whole transaction, restoring this state, so a retry keeps them.
        _resetApprovals(target);
        uint256 slot = approvalEpoch[target];

        _call(target, UNPAUSE_SELECTOR, false);
        emit UnpausedByGuardians(target, valid, slot);
    }

    // ──────────────────────────────────────────────── governance override ──

    /// @notice Governance pause. Works even if every guardian is unavailable.
    /// @dev The post-condition is checked the same lenient way as forceUnpause:
    ///      a target whose paused() cannot be read is still paused, because
    ///      refusing here would leave governance with no way to stop it (audit
    ///      finding N3).
    function forcePause(address target) external onlyTimelock nonReentrant {
        _requireRegisteredContract(target);
        _resetApprovals(target);
        _callGovernance(target, PAUSE_SELECTOR, true);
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
    ///
    ///      The post-condition is checked leniently (audit finding N3): when the
    ///      target's paused() cannot be read, the call still succeeds. Before
    ///      this, a target whose paused() getter started reverting became
    ///      unrecoverable through this contract, governance included. Guardians
    ///      keep the strict fail-closed check on every path they can reach.
    function forceUnpause(address target) external onlyTimelock nonReentrant {
        _requireRegisteredContract(target);
        _resetApprovals(target);
        _callGovernance(target, UNPAUSE_SELECTOR, false);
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
    ///
    ///      WIRING RULE (audit finding N4), ENFORCED HERE. Grant the pause role on
    ///      this target to this controller and to nobody else — in particular do
    ///      not also leave it with EmergencyGuardian. A pause made outside this
    ///      contract never reaches this contract's approval epoch, so a quorum
    ///      collected against an earlier stop survives it and can unpause the
    ///      later stop with no challenge window. Approvals are bound to a boolean,
    ///      not to a pause instance, and only the wiring bounds that.
    ///
    ///      So registration asks the guardian contract isPausable(target) and
    ///      reverts TargetAlsoGuardianPausable when it says the guardian can stop
    ///      this target too. That getter is optional: when the call fails or
    ///      returns fewer than 32 bytes — an older guardian contract that does not
    ///      implement it — the answer is read as "not pausable" and registration
    ///      proceeds, because a missing getter must never brick the allowlist. A
    ///      word other than 0 or 1 is read as pausable, which is the conservative
    ///      direction: refuse the wiring rather than guess. The getter is the
    ///      guardian's own registry, which is the only on-chain signal for this
    ///      rule: a target the guardian has registered but has not been granted
    ///      the pause role on is refused as well, and the fix is one
    ///      deregisterPausable() call on the guardian first.
    /// @param target Contract address to allow
    function registerTarget(address target) external onlyTimelock nonReentrant {
        if (target == address(0)) revert ZeroAddress();
        if (target.code.length == 0) revert NotAContract(target);
        if (isRegisteredTarget[target]) revert TargetAlreadyRegistered(target);
        if (_guardianReportsPausable(target)) revert TargetAlsoGuardianPausable(target);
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

    /// @notice Stage a replacement guardian contract. Does not take effect until
    ///         acceptGuardianSet() and GUARDIAN_SET_DELAY.
    /// @dev Timelock only, and two-step on purpose (audit finding N2). The
    ///      selector for this call is ordinary as far as the timelock is
    ///      concerned, so a single 48-hour routine proposal could otherwise
    ///      replace the entire root of unpause authority in one cycle. With the
    ///      fixed delay here, the earliest a new guardian contract can take effect
    ///      is stage + 7 days no matter how governance classifies the call, and
    ///      the pending address is readable on chain for that whole period.
    ///
    ///      The same probes the constructor runs are repeated (isGuardian(0) ==
    ///      false, guardianEpoch() answers, guardianCount() >= MIN_GUARDIANS), so
    ///      a set that could never complete a restart cannot be staged.
    ///
    ///      Two no-ops return early without touching storage, so neither can
    ///      disturb a pending change or reset the delay: staging the contract
    ///      already in use, and staging the contract already pending (audit
    ///      finding N5). Staging a DIFFERENT contract while one is pending does
    ///      replace it, and the event names the staging that was discarded so a
    ///      replaced change is visible instead of silent.
    /// @param guardianSet The guardian contract to install after the delay
    function stageGuardianSet(address guardianSet) external onlyTimelock nonReentrant {
        if (guardianSet == address(0)) revert ZeroAddress();
        if (guardianSet == address(GUARDIANS) || guardianSet == pendingGuardianSet) return;
        if (guardianSet.code.length == 0) revert NotAContract(guardianSet);
        _probeGuardianSet(guardianSet);

        // solhint-disable-next-line not-rely-on-time
        uint256 stagedAt = block.timestamp;
        address replaced = pendingGuardianSet;
        pendingGuardianSet = guardianSet;
        pendingGuardianSetStagedAt = stagedAt;
        emit GuardianSetStaged(address(GUARDIANS), guardianSet, stagedAt + GUARDIAN_SET_DELAY, replaced);
    }

    /// @notice Install the staged guardian contract once GUARDIAN_SET_DELAY has
    ///         run since it was staged.
    /// @dev Timelock only. Re-probes the staged contract, so a set that rotted
    ///      during the delay (for example a roster that dropped below
    ///      MIN_GUARDIANS) cannot be installed; cancel the staging and stage a new
    ///      one instead. Applying the change advances guardianSetEpoch, so every
    ///      in-flight approval is ignored from this block on. The staging is
    ///      cleared either way, and a staging that became a no-op (the address is
    ///      already in use) returns without advancing the generation, so it cannot
    ///      wipe approvals for nothing (audit finding N5).
    function acceptGuardianSet() external onlyTimelock nonReentrant {
        address staged = pendingGuardianSet;
        if (staged == address(0)) revert NoGuardianSetStaged();

        uint256 readyAt = pendingGuardianSetStagedAt + GUARDIAN_SET_DELAY;
        // solhint-disable-next-line not-rely-on-time
        if (block.timestamp < readyAt) revert GuardianSetNotReady(readyAt, block.timestamp);

        delete pendingGuardianSet;
        delete pendingGuardianSetStagedAt;
        if (staged == address(GUARDIANS)) return;

        _probeGuardianSet(staged);

        address previous = address(GUARDIANS);
        GUARDIANS = IGuardianSet(staged);
        unchecked {
            guardianSetEpoch += 1;
        }
        emit GuardianSetChanged(previous, staged, guardianSetEpoch);
    }

    /// @notice Discard a staged guardian contract before it is accepted.
    /// @dev Timelock only. This is the cancel half of the two-step change: without
    ///      it a staging could only be replaced by another staging, and the
    ///      pending address would sit on chain implying a change nobody intends.
    function cancelGuardianSet() external onlyTimelock nonReentrant {
        address staged = pendingGuardianSet;
        if (staged == address(0)) revert NoGuardianSetStaged();
        delete pendingGuardianSet;
        delete pendingGuardianSetStagedAt;
        emit GuardianSetStageCancelled(staged);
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
        (valid, ) = _countedApprovals(target, GUARDIANS.guardianEpoch());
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
    ///      epochs on every read, so a removed guardian cannot hold up a restart
    ///      and there is no stored copy to go stale. The timestamp returned is the
    ///      newest first-approval stamp among the counted approvals plus
    ///      UNPAUSE_DELAY (audit finding N1), so at that timestamp every counted
    ///      guardian's first approval in this epoch is at least UNPAUSE_DELAY old.
    ///      A guardian who revoked and re-approved inside the epoch is counted
    ///      again on their original stamp, so their live approval may be younger
    ///      than the window; the header states that rule in full.
    function unpauseReadyAt(address target) external view returns (uint256) {
        (uint256 valid, uint256 anchor) = _countedApprovals(target, GUARDIANS.guardianEpoch());
        if (valid < UNPAUSE_THRESHOLD) return 0;
        return anchor + UNPAUSE_DELAY;
    }

    /// @notice The earliest timestamp at which acceptGuardianSet() would succeed,
    ///         or zero when no guardian contract is staged.
    function guardianSetReadyAt() external view returns (uint256) {
        address staged = pendingGuardianSet;
        if (staged == address(0)) return 0;
        return pendingGuardianSetStagedAt + GUARDIAN_SET_DELAY;
    }

    // ────────────────────────────────────────────────────────── internal ──

    /// @dev Count approvers that satisfy every condition for execution (recorded
    ///      in the current controller epoch, recorded under the current
    ///      guardian-set epoch and guardian-pointer generation, still a guardian)
    ///      and return the NEWEST first-approval stamp among them, which is the
    ///      anchor the challenge window is measured from (audit finding N1).
    ///
    ///      Every counted approver's FIRST approval in this epoch is therefore at
    ///      least UNPAUSE_DELAY old at ready time: the anchor is the newest stamp
    ///      in the counted set, so no stamp is later than it. That is the exact
    ///      rule — a guardian who revoked and re-approved inside the epoch is
    ///      counted on their original stamp, so their live approval can be younger
    ///      than the window, and they are not owed a new one. A single guardian
    ///      refreshing its own approval cannot move the anchor, because the
    ///      refresh does not move that guardian's first-approval stamp; only a
    ///      guardian counted for the first time in this epoch can raise it, and
    ///      then only to their own stamp. Below the threshold the anchor is
    ///      meaningless and callers check the count first.
    ///
    ///      A stale stamp cannot leak in: the anchor is read only for approvers
    ///      whose record matches the current approval epoch, guardian roster epoch
    ///      and guardian-set epoch, and those same three values are the key the
    ///      stamp is written under, so any change to them rewrites the stamp on
    ///      that guardian's next approval.
    ///
    ///      guardianEpochNow is passed in rather than read here: the caller reads
    ///      it once, so a guardian contract that answered differently on two reads
    ///      in one transaction cannot make a record written moments earlier fail
    ///      its own filter.
    function _countedApprovals(
        address target,
        uint256 guardianEpochNow
    ) private view returns (uint256 valid, uint256 anchor) {
        uint256 slot = approvalEpoch[target] + 1;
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
            uint256 stamp = firstApprovedAt[target][approver];
            if (stamp > anchor) anchor = stamp;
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

    /// @dev Clear the current epoch's approvers, their index entries, their
    ///      first-approval stamps and the stored count, then advance the epoch so
    ///      stale approval slots can never match again. The per-guardian approval
    ///      records are left in place: they are unreachable once the slot no
    ///      longer matches. Clearing the index with the list means a later epoch
    ///      cannot see an index into a list that no longer holds that guardian
    ///      (audit finding F11). Every guardian still counted at this point loses
    ///      their stamp, so the next epoch starts with no inherited age; a stamp
    ///      left behind by a guardian who had already revoked is unreachable
    ///      because its key no longer matches, and is overwritten on their next
    ///      approval.
    function _resetApprovals(address target) private {
        address[] storage list = _approvers[target];
        uint256 length = list.length;
        for (uint256 i = 0; i < length; ++i) {
            address approver = list[i];
            delete _approverIndex[target][approver];
            delete firstApprovedAt[target][approver];
            delete _firstApprovedKey[target][approver];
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

    /// @dev Read paused() and require the target to answer with a canonical
    ///      32-byte boolean word. A target that cannot answer, or that answers with
    ///      anything other than 0 or 1, is unverifiable — not "not paused".
    ///
    ///      The word is decoded as a uint256 on purpose: abi.decode of a bool
    ///      panics on any word above 1, and a panic is neither a useful signal nor
    ///      the custom error governance recovery is built to tolerate.
    function _readPaused(address target) private view returns (bool) {
        // solhint-disable-next-line avoid-low-level-calls
        (bool hasView, bytes memory data) = target.staticcall(abi.encodeWithSignature("paused()"));
        if (!hasView || data.length < 32) revert TargetStateUnverifiable(target);
        uint256 word = abi.decode(data, (uint256));
        if (word > 1) revert TargetStateUnverifiable(target);
        return word == 1;
    }

    /// @dev Call the target and require the post-condition to be verifiable and
    ///      true. A target whose pause() is a silent no-op would otherwise be
    ///      reported as halted, and a target with no paused() getter could not be
    ///      checked at all, so both are refused. This is the strict form, used on
    ///      every guardian-reachable path: a guardian call that cannot be verified
    ///      must fail closed.
    function _call(address target, bytes4 selector, bool expectPaused) private {
        _callTarget(target, selector, expectPaused, false);
    }

    /// @dev The governance form of _call (audit finding N3). It performs the same
    ///      call and the same post-condition check, except that an unreadable
    ///      paused() is tolerated instead of reverting: the call is allowed to
    ///      stand. That keeps the recovery path unconditional — a target whose
    ///      paused() getter starts reverting must still be stoppable and startable
    ///      by governance, which is the last resort during an incident. A readable
    ///      but wrong post-condition is still refused, because that is a real
    ///      signal, not a missing one. Only the two onlyTimelock paths use this.
    function _callGovernance(address target, bytes4 selector, bool expectPaused) private {
        _callTarget(target, selector, expectPaused, true);
    }

    /// @dev Shared body of the two forms above. `tolerateUnverifiable` decides what
    ///      an unreadable paused() means: a refusal (guardian paths) or a pass
    ///      (governance paths). "Unreadable" covers both a failed call and a
    ///      non-canonical word: the return data is decoded as a uint256 and only 0
    ///      and 1 are accepted, because abi.decode of a bool panics on anything
    ///      else and a panic here would revert the governance recovery path that
    ///      the tolerance exists to guarantee.
    function _callTarget(
        address target,
        bytes4 selector,
        bool expectPaused,
        bool tolerateUnverifiable
    ) private {
        // solhint-disable-next-line avoid-low-level-calls
        (bool ok, ) = target.call(abi.encodeWithSelector(selector));
        if (!ok) revert TargetCallFailed(target, selector);

        // solhint-disable-next-line avoid-low-level-calls
        (bool hasView, bytes memory data) = target.staticcall(abi.encodeWithSignature("paused()"));
        if (!hasView || data.length < 32) {
            if (tolerateUnverifiable) return;
            revert TargetStateUnverifiable(target);
        }
        uint256 word = abi.decode(data, (uint256));
        if (word > 1) {
            // A non-canonical word means the answer cannot be read: the same
            // treatment as a failed read, so governance still proceeds.
            if (tolerateUnverifiable) return;
            revert TargetStateUnverifiable(target);
        }
        bool pausedNow = word == 1;
        if (pausedNow != expectPaused) revert TargetStateMismatch(target, pausedNow);
    }

    /// @dev Does the guardian contract also hold a pause path on this target?
    ///
    ///      This backs the wiring rule at the only point where the decision is
    ///      made. The getter is optional by contract: a guardian contract that
    ///      does not implement isPausable(address) answers with empty data, and
    ///      one that reverts on it answers with nothing usable, so both are read
    ///      as "not pausable" and registration proceeds. Making the getter
    ///      mandatory would let an older guardian brick the allowlist, which is a
    ///      worse failure than the one this check narrows.
    ///
    ///      The word is decoded as a uint256 because a bool decode panics on a
    ///      non-canonical answer; anything other than 0 counts as pausable, which
    ///      is the safe direction — refuse the wiring rather than guess.
    function _guardianReportsPausable(address target) private view returns (bool) {
        // solhint-disable-next-line avoid-low-level-calls
        (bool answered, bytes memory data) = address(GUARDIANS).staticcall(
            abi.encodeWithSignature("isPausable(address)", target)
        );
        if (!answered || data.length < 32) return false;
        return abi.decode(data, (uint256)) != 0;
    }

    /// @dev Probe a guardian contract before this controller depends on it. The
    ///      constructor, stageGuardianSet and acceptGuardianSet share this so the
    ///      three can never drift: address(0) must answer false (decoding the
    ///      answer, not merely the length, is what detects a stub that says yes to
    ///      everyone), the roster must be at least MIN_GUARDIANS, which is the
    ///      guardian contract's own floor (audit finding N7: a three-member set
    ///      passes a threshold check and then needs every member present for a
    ///      restart), and guardianEpoch() must answer because every approval is
    ///      stamped with it. isPausable() is deliberately NOT probed here: it is
    ///      read only by registerTarget, where a missing getter is tolerated.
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
        if (count < MIN_GUARDIANS) revert GuardianSetTooSmall(count);
    }

    /// @dev The key a first-approval stamp is written under: the approval epoch,
    ///      the guardian roster epoch and the guardian-pointer generation that
    ///      were in force when it was written. Hashing the three keeps the check
    ///      to one slot and one comparison without picking field widths that a
    ///      future epoch value could silently overflow.
    function _firstApprovalKey(
        uint256 slot,
        uint256 guardianEpochNow,
        uint256 setEpochNow
    ) private pure returns (uint256) {
        return uint256(keccak256(abi.encode(slot, guardianEpochNow, setEpochNow)));
    }
}
