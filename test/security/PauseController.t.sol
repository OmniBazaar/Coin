// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
//
// Foundry test, dependency-free (no forge-std): run it standalone with
//   forge test --match-path test/security/PauseController.t.sol
// It is kept out of the Hardhat suite so the two runners stay independent.
//
// Coverage: one-of-five pause, stranger refused, threshold enforced, three
// approvals unpause, revoke, double approval, governance override in both
// directions, non-timelock refused, clear-approvals invalidation, removed
// guardian, plus one case per audit finding: F1 (approvals only arm against a
// target that is already paused, and execution re-checks), F2 (window anchored
// on the newest first-approval stamp among the counted approvals, so every
// counted guardian's FIRST approval in the epoch is at least UNPAUSE_DELAY old at
// execution; a guardian who revokes and re-approves keeps their original stamp
// and is counted again on it), F3 (approvals
// bound to the guardian-set epoch), F4 (timelock allowlist enforced on all five
// target-calling paths), F6
// (guardian pointer is probed and a change kills in-flight approvals), F7 (target
// without a working paused() refused to guardians), F8 (constructor decodes the
// guardian probe), F9 (timelock must answer getMinDelay), F11 (clearing
// approvals clears the list before reuse), F12 (the removal path cannot
// underflow), F13 (approval events carry the epoch), and the second-round
// findings: N1 (one guardian cannot veto a restart by refreshing hourly), N2
// (guardian pointer needs two steps plus seven days), N3 (governance recovery
// works when the target's paused() cannot be read), N4 (pause() refuses an
// already-paused target so a no-op cannot wipe a quorum), N5 (guardian-set no-ops
// change nothing), N6 (the approval event reports the valid count), N7 (a
// guardian set must have five members). Third round: the wiring rule is enforced
// by registerTarget(), a non-canonical paused() word is unreadable rather than a
// panic, the guardian epoch is read once per call, and a replaced staging is
// named in the event.

import {PauseController} from "../../contracts/PauseController.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
    function expectEmit(bool, bool, bool, bool, address) external;
    function warp(uint256) external;
}

contract MockTarget {
    bool public paused;
    uint256 public pauseCalls;
    uint256 public unpauseCalls;
    function pause() external { require(!paused, "already"); paused = true; pauseCalls++; }
    function unpause() external { require(paused, "not paused"); paused = false; unpauseCalls++; }
}

contract NoOpTarget {
    bool public paused;
    function pause() external { /* silently does nothing */ }
    function unpause() external { /* silently does nothing */ }
}

/// A target whose pause() is idempotent: calling it twice does not revert and
/// does not change anything the second time. This is the shape that let a
/// guardian wipe a quorum before audit finding N4.
contract IdempotentPauseTarget {
    bool public paused;
    uint256 public pauseCalls;
    function pause() external { paused = true; pauseCalls++; }
    function unpause() external { paused = false; }
}

contract SplitRoleTarget {
    bool public paused;
    address public immutable pauser;
    address public immutable admin;
    constructor(address pauser_, address admin_) { pauser = pauser_; admin = admin_; }
    function pause() external { require(msg.sender == pauser, "not pauser"); paused = true; }
    function unpause() external { require(msg.sender == admin, "not admin"); paused = false; }
}

contract MockGuardians {
    mapping(address => bool) public isGuardian;
    /// @dev Mirrors EmergencyGuardian.isPausable(): whether this guardian set is
    ///      itself able to pause a target. registerTarget() reads it to enforce
    ///      the wiring rule.
    mapping(address => bool) public isPausable;
    /// @dev Mirrors EmergencyGuardian.guardianCount(): the roster size, so the
    ///      controller's wiring probe can read it.
    uint256 public guardianCount;
    /// @dev Mirrors EmergencyGuardian.guardianEpoch(): bumped on every guardian
    ///      added or removed. set() deliberately does not bump it, so the
    ///      "removed guardian" case can be told apart from the "set changed" case.
    uint256 public guardianEpoch;

    function set(address a, bool v) external {
        if (isGuardian[a] == v) return;
        isGuardian[a] = v;
        if (v) {
            unchecked { guardianCount += 1; }
        } else {
            unchecked { guardianCount -= 1; }
        }
    }

    function setPausable(address target, bool v) external { isPausable[target] = v; }

    function bumpEpoch() external { guardianEpoch++; }
}

contract MockTimelock {
    function getMinDelay() external pure returns (uint256) { return 1 hours; }
    function call(address target, bytes calldata data) external {
        (bool ok, ) = target.call(data);
        require(ok, "call failed");
    }
}

/// Accepts pause() and unpause() but has no paused() getter that answers. The
/// counters prove whether a call actually landed.
contract BlindPausedTarget {
    uint256 public pauseCalls;
    uint256 public unpauseCalls;
    function pause() external { pauseCalls++; }
    function unpause() external { unpauseCalls++; }
    function paused() external pure returns (bool) {
        revert("no state");
    }
}

/// A guardian-set stub that says yes to everyone, including address(0).
contract AlwaysTrueGuardians {
    function isGuardian(address) external pure returns (bool) { return true; }
    function guardianEpoch() external pure returns (uint256) { return 0; }
    function guardianCount() external pure returns (uint256) { return 99; }
}

/// A guardian set too small to ever reach the unpause threshold.
contract TinyGuardians {
    function isGuardian(address a) external pure returns (bool) { return a != address(0); }
    function guardianEpoch() external pure returns (uint256) { return 0; }
    function guardianCount() external pure returns (uint256) { return 2; }
}

/// Four guardians: above the unpause threshold, below the guardian contract's
/// own floor of five (audit finding N7).
contract FourGuardians {
    function isGuardian(address a) external pure returns (bool) { return a != address(0); }
    function guardianEpoch() external pure returns (uint256) { return 0; }
    function guardianCount() external pure returns (uint256) { return 4; }
}

/// Has code but is not a timelock controller.
contract NoMinDelayTimelock {
    function schedule() external pure returns (bool) { return true; }
}

/// A real-looking target whose paused() answers with a 32-byte word holding the
/// value 2. The length is right and the value is not — the shape that made
/// abi.decode(data, (bool)) panic after the length check, which took the
/// governance recovery path down with it.
contract NonCanonicalBoolTarget {
    uint256 public pauseCalls;
    uint256 public unpauseCalls;
    function pause() external { pauseCalls++; }
    function unpause() external { unpauseCalls++; }
    function paused() external pure returns (uint256) { return 2; }
}

/// Five members, and no isPausable() getter at all: the older guardian contract
/// registerTarget() must keep working with.
contract FiveGuardiansNoPausable {
    function isGuardian(address a) external pure returns (bool) { return a != address(0); }
    function guardianEpoch() external pure returns (uint256) { return 0; }
    function guardianCount() external pure returns (uint256) { return 5; }
}

/// Five members, and isPausable() present but reverting.
contract FiveGuardiansRevertingPausable {
    function isGuardian(address a) external pure returns (bool) { return a != address(0); }
    function guardianEpoch() external pure returns (uint256) { return 0; }
    function guardianCount() external pure returns (uint256) { return 5; }
    function isPausable(address) external pure returns (bool) { revert("not implemented"); }
}

/// Five members whose guardianEpoch() answers differently on every read, derived
/// from the remaining gas. It cannot keep a counter: the controller reads it
/// through a STATICCALL from a view helper, so a storage write would revert
/// instead of returning a drifting value. Two reads in one transaction therefore
/// really do disagree, which is the shape the single-read rule defends against.
contract DriftingEpochGuardians {
    function isGuardian(address a) external pure returns (bool) { return a != address(0); }
    function guardianEpoch() external view returns (uint256) { return gasleft(); }
    function guardianCount() external pure returns (uint256) { return 5; }
}

contract PauseControllerTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    PauseController controller;
    MockTarget target;
    MockGuardians guardians;
    MockTimelock timelock;
    address g1 = address(0x1001);
    address g2 = address(0x1002);
    address g3 = address(0x1003);
    address g4 = address(0x1004);
    address g5 = address(0x1005);
    address stranger = address(0xBAD);

    bytes4 constant UNPAUSE_SELECTOR = bytes4(keccak256("unpause()"));

    // Mirrors the controller's events so expectEmit can compare them.
    event UnpauseApproved(
        address indexed target,
        address indexed guardian,
        uint256 approvals,
        uint256 readyAt,
        uint256 approvalEpoch
    );
    event GuardianSetStaged(
        address indexed previousSet,
        address indexed newSet,
        uint256 readyAt,
        address replacedPendingSet
    );

    function setUp() public {
        timelock = new MockTimelock();
        guardians = new MockGuardians();
        guardians.set(g1, true);
        guardians.set(g2, true);
        guardians.set(g3, true);
        guardians.set(g4, true);
        guardians.set(g5, true);
        controller = new PauseController(address(timelock), address(guardians));
        target = new MockTarget();
        vm.prank(address(timelock));
        controller.registerTarget(address(target));
    }

    /// @dev A five-member guardian set distinct from the one in setUp, for the
    ///      guardian-pointer tests.
    function freshGuardianSet() internal returns (MockGuardians) {
        MockGuardians replacement = new MockGuardians();
        replacement.set(address(0x2001), true);
        replacement.set(address(0x2002), true);
        replacement.set(address(0x2003), true);
        replacement.set(address(0x2004), true);
        replacement.set(address(0x2005), true);
        return replacement;
    }

    function testOneGuardianPauses() public {
        vm.prank(g1);
        controller.pause(address(target));
        require(target.paused(), "not paused");
        require(target.pauseCalls() == 1, "wrong count");
    }

    function testStrangerCannotPause() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotGuardian.selector, stranger));
        controller.pause(address(target));
    }

    function testThresholdRequiredToUnpause() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 2, 3));
        controller.executeUnpause(address(target));
        require(target.paused(), "should still be paused");
    }

    function testThreeGuardiansUnpause() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.warp(block.timestamp + 1 hours);
        controller.executeUnpause(address(target));
        require(!target.paused(), "not unpaused");
        require(controller.approvalCount(address(target)) == 0, "approvals not cleared");
    }

    function testRevokePreventsUnpause() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.prank(g3); controller.revokeUnpause(address(target));
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 2, 3));
        controller.executeUnpause(address(target));
    }

    function testDoubleApprovalRejected() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g1);
        vm.expectRevert(PauseController.AlreadyApproved.selector);
        controller.approveUnpause(address(target));
    }

    function testGovernanceOverrides() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(address(timelock)); controller.forceUnpause(address(target));
        require(!target.paused(), "governance unpause failed");
        vm.prank(address(timelock)); controller.forcePause(address(target));
        require(target.paused(), "governance pause failed");
    }

    function testNonTimelockCannotForce() public {
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotTimelock.selector, g1));
        controller.forceUnpause(address(target));
    }

    function testClearApprovalsInvalidates() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.prank(address(timelock)); controller.clearApprovals(address(target));
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 0, 3));
        controller.executeUnpause(address(target));
        require(!controller.hasApproved(address(target), g1), "stale approval visible");
    }

    function testRemovedGuardianCannotContribute() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        guardians.set(g1, false);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 2, 3));
        controller.executeUnpause(address(target));
        require(target.paused(), "must stay paused without three current guardians");
    }

    function testStaleApprovalsDoNotSurvivePause() public {
        // F1 closes the old ordering hole at its source: an approval cannot be
        // collected against a running target at all, so there is no quorum to
        // bank for the next pause.
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotPaused.selector, address(target)));
        controller.approveUnpause(address(target));
        require(controller.approvalsFor(address(target)) == 0, "approval armed against a running target");

        // Approvals are made for one stop only. Close the stop, then pause again
        // for a new incident: the old quorum must not re-open it.
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.prank(address(timelock)); controller.forceUnpause(address(target));
        vm.prank(g1); controller.pause(address(target));
        require(controller.approvalsFor(address(target)) == 0, "approvals survived into the next pause");
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 0, 3));
        controller.executeUnpause(address(target));
        require(target.paused(), "target must stay paused");
    }

    function testStaleApprovalsDoNotSurviveForceUnpause() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.prank(address(timelock)); controller.forceUnpause(address(target));
        require(target.paused() == false, "governance unpause failed");
        require(controller.approvalsFor(address(target)) == 0, "approvals survived governance unpause");

        // Nothing is paused, so there is nothing to execute; the approvals are
        // gone either way.
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotPaused.selector, address(target)));
        controller.executeUnpause(address(target));

        vm.prank(address(timelock)); controller.forcePause(address(target));
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 0, 3));
        controller.executeUnpause(address(target));
    }

    function testChallengeWindowEnforced() public {
        // Staggered approvals, so the pinned error and the ready time both come
        // from a real anchor rather than from three calls in one block.
        uint256 t0 = block.timestamp;
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.warp(t0 + 10 minutes);
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.warp(t0 + 20 minutes);
        vm.prank(g3); controller.approveUnpause(address(target));

        // Three counted approvals. The anchor is the newest first-approval stamp,
        // t0+20m, so the window closes an hour after the LAST counted guardian
        // gave their first approval.
        uint256 readyAt = t0 + 1 hours + 20 minutes;
        require(controller.unpauseReadyAt(address(target)) == readyAt, "window not armed on the newest stamp");

        vm.expectRevert(
            abi.encodeWithSelector(PauseController.NotReady.selector, readyAt, t0 + 20 minutes)
        );
        controller.executeUnpause(address(target));
        require(target.paused(), "must stay paused inside the window");

        vm.warp(readyAt - 1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.NotReady.selector, readyAt, readyAt - 1)
        );
        controller.executeUnpause(address(target));

        vm.warp(readyAt);
        controller.executeUnpause(address(target));
        require(!target.paused(), "not unpaused after the window");
    }

    function testRevokeThenReapproveDoesNotDoubleCount() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g1); controller.revokeUnpause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        require(controller.validApprovalsFor(address(target)) == 2, "one guardian counted twice");
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 2, 3));
        controller.executeUnpause(address(target));
        require(target.paused(), "two approvals must not restart the target");
    }

    function testCodelessTargetRejected() public {
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotAContract.selector, stranger));
        controller.pause(stranger);
    }

    function testSilentNoOpTargetRejected() public {
        NoOpTarget noop = new NoOpTarget();
        vm.prank(address(timelock)); controller.registerTarget(address(noop));
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetStateMismatch.selector, address(noop), false));
        controller.pause(address(noop));
    }

    function testRestartPathDependsOnTargetRoleModel() public {
        // Encoding audit finding M-04: the target only lets its admin unpause.
        SplitRoleTarget split = new SplitRoleTarget(address(controller), address(timelock));
        vm.prank(address(timelock)); controller.registerTarget(address(split));
        vm.prank(g1); controller.pause(address(split));
        require(split.paused(), "pause failed");

        // The reverse of the audit finding N4 finding: not the audit of this
        // contract but the audit of M-04. "This controller cannot" is the point.
        vm.prank(address(timelock));
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetCallFailed.selector, address(split), UNPAUSE_SELECTOR)
        );
        controller.forceUnpause(address(split));
        require(split.paused(), "must stay paused until the role model is fixed");
    }

    /// The controller's inability to restart a split-role target is not a
    /// lockout: governance still holds the unpause role and can call the target
    /// directly. This is the unit-level version of the fork proof against
    /// OmniTreasuryV2, which gates unpause on DEFAULT_ADMIN_ROLE.
    function testGovernanceCanRestartWhatTheControllerCannot() public {
        SplitRoleTarget split = new SplitRoleTarget(address(controller), address(timelock));
        vm.prank(address(timelock)); controller.registerTarget(address(split));
        vm.prank(g1); controller.pause(address(split));

        vm.prank(address(timelock));
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetCallFailed.selector, address(split), UNPAUSE_SELECTOR)
        );
        controller.forceUnpause(address(split));

        vm.prank(address(timelock));
        split.unpause();
        require(!split.paused(), "governance must be able to restart the target");
    }

    function testConstructorRejectsCodelessGuardianSet() public {
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotAContract.selector, stranger));
        new PauseController(address(timelock), stranger);
    }

    // ─────────────────────────────── audit finding N1 ───────────────────────────────
    // One guardian must not be able to veto a restart by keeping its own approval
    // fresh. The anchor is the newest FIRST-approval stamp among the counted
    // approvals, and a revoke/re-approve inside one epoch does not move the
    // guardian's own stamp, so a refresh cannot move the anchor at all.
    function testN1SingleGuardianCannotVetoByRefreshingEveryHour() public {
        uint256 t0 = block.timestamp;
        vm.prank(g1); controller.pause(address(target));

        // Three honest guardians approve at t0.
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.unpauseReadyAt(address(target)) == t0 + 1 hours, "window not armed");

        // g4 is the fourth counted approval and then revokes and re-approves once
        // an hour, five times. Under the old "newest counted approval" anchor this
        // pushed the ready time forward on every loop and the restart never
        // landed.
        vm.prank(g4); controller.approveUnpause(address(target));
        require(controller.unpauseReadyAt(address(target)) == t0 + 1 hours, "the fourth approval moved the anchor");
        require(controller.firstApprovedAt(address(target), g4) == t0, "the fourth stamp is not its approval time");
        for (uint256 i = 1; i <= 5; ++i) {
            vm.warp(t0 + i * 1 hours);
            vm.prank(g4); controller.revokeUnpause(address(target));
            vm.prank(g4); controller.approveUnpause(address(target));
            require(
                controller.unpauseReadyAt(address(target)) == t0 + 1 hours,
                "one guardian moved the anchor by refreshing"
            );
            require(
                controller.firstApprovedAt(address(target), g4) == t0,
                "the refresh moved that guardian's first-approval stamp"
            );
        }

        // Five hours of the loop later, the honest quorum's window is still the
        // one it armed at t0, and the restart lands.
        require(controller.validApprovalsFor(address(target)) == 4, "quorum lost during the loop");
        controller.executeUnpause(address(target));
        require(!target.paused(), "the restart never landed");
    }

    /// The guardian epoch is read once per entry point and that one answer governs
    /// every record in the call. A guardian contract whose epoch answers
    /// differently on each read must not make a record written moments earlier
    /// fail its own filter: before the single-read change the second read
    /// disagreed, the fresh approval was excluded, and the event reported zero
    /// valid approvals for a quorum of one.
    function testDriftingGuardianEpochStillCountsTheFreshApproval() public {
        DriftingEpochGuardians drift = new DriftingEpochGuardians();
        PauseController drifting = new PauseController(address(timelock), address(drift));
        MockTarget driftTarget = new MockTarget();
        vm.prank(address(timelock)); drifting.registerTarget(address(driftTarget));

        address approver = address(0x3001);
        vm.prank(approver); drifting.pause(address(driftTarget));
        require(driftTarget.paused(), "setup wrong");

        // One approval, counted in the same call that writes it.
        vm.expectEmit(true, true, false, true, address(drifting));
        emit UnpauseApproved(address(driftTarget), approver, 1, 0, 1);
        vm.prank(approver); drifting.approveUnpause(address(driftTarget));
        require(drifting.approvalCount(address(driftTarget)) == 1, "the approval was not stored");

        // A second approval in a second call sees a new epoch value on each of its
        // reads; it still has to count itself, and it cannot resurrect the first,
        // whose recorded epoch is a value the guardian will never report again.
        address second = address(0x3002);
        vm.expectEmit(true, true, false, true, address(drifting));
        emit UnpauseApproved(address(driftTarget), second, 1, 0, 1);
        vm.prank(second); drifting.approveUnpause(address(driftTarget));
        require(drifting.approvalCount(address(driftTarget)) == 2, "the second approval was not stored");
    }

    // ─────────────────────────────── audit finding F2 ───────────────────────────────
    // The window is anchored on the newest first-approval stamp among the counted
    // approvals. Three staggered approvals therefore become ready one full hour
    // after the LAST of them gave their first approval, at which point every
    // counted approver's first approval is at least an hour old. The earlier
    // third-newest rule made this set ready at t0+1h, which gave the third
    // approver only forty minutes.
    function testF2WindowAnchorsOnTheNewestFirstApproval() public {
        uint256 t0 = block.timestamp;
        vm.prank(g1); controller.pause(address(target));

        vm.prank(g1); controller.approveUnpause(address(target));
        vm.warp(t0 + 20 minutes);
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.warp(t0 + 40 minutes);
        vm.prank(g3); controller.approveUnpause(address(target));

        uint256 readyAt = t0 + 1 hours + 40 minutes;
        require(controller.unpauseReadyAt(address(target)) == readyAt, "anchor is not the newest first approval");

        // Every counted approver's first approval is at least an hour old at ready
        // time: the two older approvals for longer, the newest for exactly an
        // hour. That is the guarantee the third-newest rule gave up.
        require(controller.firstApprovedAt(address(target), g1) == t0, "g1 stamp wrong");
        require(controller.firstApprovedAt(address(target), g2) == t0 + 20 minutes, "g2 stamp wrong");
        require(controller.firstApprovedAt(address(target), g3) == t0 + 40 minutes, "g3 stamp wrong");
        require(readyAt - controller.firstApprovedAt(address(target), g1) >= 1 hours, "g1 had less than an hour");
        require(readyAt - controller.firstApprovedAt(address(target), g2) >= 1 hours, "g2 had less than an hour");
        require(readyAt - controller.firstApprovedAt(address(target), g3) >= 1 hours, "g3 had less than an hour");

        // One second of the third approver's hour short: still refused.
        vm.warp(readyAt - 1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.NotReady.selector, readyAt, readyAt - 1)
        );
        controller.executeUnpause(address(target));
        require(target.paused(), "must stay paused while the newest approver is inside the window");

        vm.warp(readyAt);
        controller.executeUnpause(address(target));
        require(!target.paused(), "not unpaused once every approver had a full hour");
    }

    /// A guardian who revokes and re-approves inside the same epoch keeps their
    /// original stamp, so the window does not restart for them. This is the
    /// intentional half of N1: revoking is their dissent, and coming back does not
    /// buy them a fresh hour.
    function testF2ReApprovalKeepsTheFirstStamp() public {
        uint256 t0 = block.timestamp;
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.unpauseReadyAt(address(target)) == t0 + 1 hours, "setup wrong");

        // g3 changes their mind and comes back half an hour later.
        vm.warp(t0 + 30 minutes);
        vm.prank(g3); controller.revokeUnpause(address(target));
        require(controller.unpauseReadyAt(address(target)) == 0, "two approvals must not arm a window");
        vm.prank(g3); controller.approveUnpause(address(target));

        require(controller.firstApprovedAt(address(target), g3) == t0, "re-approval moved the stamp");
        require(
            controller.unpauseReadyAt(address(target)) == t0 + 1 hours,
            "a re-approval restarted the window"
        );
        vm.warp(t0 + 1 hours);
        controller.executeUnpause(address(target));
        require(!target.paused(), "the quorum could not restart the target");
    }

    /// A genuine new approver — one counted for the first time in this epoch — is
    /// anchored on their own stamp and gets a full hour of their own. That is the
    /// one way a single guardian can move the anchor: later, never earlier.
    function testF2FreshApproverGetsAFullHourOfItsOwn() public {
        uint256 t0 = block.timestamp;
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.unpauseReadyAt(address(target)) == t0 + 1 hours, "setup wrong");

        // g3 revokes, dropping the count below the threshold.
        vm.warp(t0 + 30 minutes);
        vm.prank(g3); controller.revokeUnpause(address(target));

        // g4 has never approved in this epoch, so it is a genuine fourth approver.
        vm.warp(t0 + 45 minutes);
        vm.prank(g4); controller.approveUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g4) == t0 + 45 minutes, "fresh stamp wrong");
        require(
            controller.unpauseReadyAt(address(target)) == t0 + 1 hours + 45 minutes,
            "a fresh approver was not anchored on its own stamp"
        );

        // The restart that was one hour out now waits for g4's hour, and not a
        // second of the earlier quorum's window is credited to them.
        vm.warp(t0 + 1 hours);
        vm.expectRevert(
            abi.encodeWithSelector(
                PauseController.NotReady.selector,
                t0 + 1 hours + 45 minutes,
                t0 + 1 hours
            )
        );
        controller.executeUnpause(address(target));
        require(target.paused(), "a fresh approver was executed on early");

        vm.warp(t0 + 1 hours + 45 minutes);
        controller.executeUnpause(address(target));
        require(!target.paused(), "not unpaused once the fresh approver had a full hour");
    }

    /// Griefing case: a guardian counted for the FIRST time in this epoch arrives
    /// on top of a quorum that is already armed, so the anchor moves to their own
    /// stamp and a restart that was inside its window is pushed out by up to a
    /// full hour. It is the reachable cost of the N1 anchor, and it is bounded:
    /// once per guardian per epoch, because the stamp never moves again.
    function testF2FreshGuardianRaisesTheAnchorOnAnArmedQuorum() public {
        uint256 t0 = block.timestamp;
        vm.prank(g1); controller.pause(address(target));

        // Three approvals, ready at T.
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.unpauseReadyAt(address(target)) == t0 + 1 hours, "setup wrong");

        // A fourth guardian who has never approved in this epoch approves at
        // T+50m, while the quorum above is still inside its challenge window.
        vm.warp(t0 + 50 minutes);
        vm.prank(g4); controller.approveUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g4) == t0 + 50 minutes, "fresh stamp wrong");
        uint256 readyAt = t0 + 1 hours + 50 minutes;
        require(
            controller.unpauseReadyAt(address(target)) == readyAt,
            "a fresh guardian did not raise the anchor"
        );

        // At T+1h the three original approvals have sat for a full hour, and the
        // restart is still refused: the newest first approval is g4's.
        vm.warp(t0 + 1 hours);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.NotReady.selector, readyAt, t0 + 1 hours)
        );
        controller.executeUnpause(address(target));
        require(target.paused(), "a fresh guardian was executed on inside their own window");

        vm.warp(readyAt);
        controller.executeUnpause(address(target));
        require(!target.paused(), "not unpaused once the fourth guardian had a full hour");
    }

    /// Every epoch-scoped clear drops the first-approval stamps with the
    /// approvals, so a later round cannot inherit the previous round's age. The
    /// guardian-set change is covered separately below because it invalidates by
    /// stamp key rather than by a per-target loop.
    ///
    /// The pause() and forcePause() paths are not exercised here: an approval only
    /// exists while the target is paused, and both refuse (or revert on) a target
    /// that is already paused (finding N4), so neither can reach a live stamp.
    /// The clears that can run while a quorum is in flight are clearApprovals,
    /// forceUnpause, unregisterTarget and executeUnpause, and all four are below.
    function testF2EveryEpochClearDropsTheFirstStamps() public {
        // Governance clear.
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g1) != 0, "setup wrong");
        vm.prank(address(timelock)); controller.clearApprovals(address(target));
        require(controller.firstApprovedAt(address(target), g1) == 0, "clear left a stamp behind");

        // Next round: a fresh stamp, so no credit from the cleared one.
        uint256 t1 = block.timestamp;
        vm.warp(t1 + 10 minutes);
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g1) == t1 + 10 minutes, "stamp inherited the old age");

        // Governance unpause.
        vm.prank(address(timelock)); controller.forceUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g1) == 0, "forceUnpause left a stamp behind");
        require(controller.firstApprovedAt(address(target), g2) == 0, "forceUnpause left a stamp behind");

        // Deregistration.
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g1) != 0, "setup wrong");
        vm.prank(address(timelock)); controller.unregisterTarget(address(target));
        require(controller.firstApprovedAt(address(target), g1) == 0, "deregistration left a stamp behind");

        // Execution consumes them too.
        vm.prank(address(timelock)); controller.registerTarget(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.warp(block.timestamp + 1 hours);
        controller.executeUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g1) == 0, "execution left a stamp behind");
        require(controller.firstApprovedAt(address(target), g3) == 0, "execution left a stamp behind");
    }

    /// A guardian-set change invalidates the stamps the same way it invalidates
    /// the approval records: by key, at the next approval. A signer under the new
    /// set is a new signer and must serve the full hour again.
    function testF2GuardianSetChangeInvalidatesTheFirstStamps() public {
        uint256 t0 = block.timestamp;
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.firstApprovedAt(address(target), g1) == t0, "setup wrong");
        require(controller.unpauseReadyAt(address(target)) == t0 + 1 hours, "setup wrong");

        MockGuardians replacement = freshGuardianSet();
        vm.prank(address(timelock)); controller.stageGuardianSet(address(replacement));
        vm.warp(block.timestamp + 7 days);
        vm.prank(address(timelock)); controller.acceptGuardianSet();
        require(controller.validApprovalsFor(address(target)) == 0, "old-set approvals still count");
        require(controller.unpauseReadyAt(address(target)) == 0, "old-set stamps still arm a window");

        // The same address, a new set: a fresh stamp, so the full hour applies.
        address n1 = address(0x2001);
        address n2 = address(0x2002);
        address n3 = address(0x2003);
        uint256 t1 = block.timestamp;
        vm.prank(n1); controller.approveUnpause(address(target));
        vm.prank(n2); controller.approveUnpause(address(target));
        vm.prank(n3); controller.approveUnpause(address(target));
        require(controller.firstApprovedAt(address(target), n1) == t1, "new-set stamp wrong");
        require(controller.unpauseReadyAt(address(target)) == t1 + 1 hours, "new set inherited an old window");
    }

    // ─────────────────────────────── audit finding F3 ───────────────────────────────
    // An approval is bound to the guardian-set epoch it was recorded under.
    function testF3ApprovalDiesWithGuardianSetEpoch() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.validApprovalsFor(address(target)) == 3, "setup wrong");

        // g3 is removed and re-added: the guardian-set epoch moves twice, so g3's
        // old approval must not become usable again just because the address is
        // back in the set.
        guardians.set(g3, false);
        guardians.bumpEpoch();
        guardians.set(g3, true);
        guardians.bumpEpoch();

        require(controller.validApprovalsFor(address(target)) == 0, "stale-epoch approval still counts");
        require(!controller.hasApproved(address(target), g1), "stale-epoch approval visible");
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 0, 3));
        controller.executeUnpause(address(target));
        require(target.paused(), "must stay paused after a guardian-set change");

        // Re-approving in the new set refreshes the record in place instead of
        // refusing as a duplicate, and the guardian is still counted once.
        vm.prank(g1); controller.approveUnpause(address(target));
        require(controller.validApprovalsFor(address(target)) == 1, "re-approval not counted");
        require(controller.approvalCount(address(target)) == 3, "re-approval duplicated in the list");
    }

    // ─────────────────────── audit finding A: the wiring rule ───────────────────────
    // Approvals are bound to a boolean, not to a pause instance, so the stale-quorum
    // defence depends on the pause role on a registered target being held only by
    // this controller. registerTarget() now enforces that from the guardian's own
    // isPausable() answer instead of relying on the operator reading the header.
    function testRegisterRefusesATargetTheGuardianCanAlsoPause() public {
        MockTarget extra = new MockTarget();
        guardians.setPausable(address(extra), true);

        vm.prank(address(timelock));
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetAlsoGuardianPausable.selector, address(extra))
        );
        controller.registerTarget(address(extra));
        require(!controller.isRegisteredTarget(address(extra)), "a target with two pause paths was registered");

        // The same target is accepted once the guardian gives up its pause path,
        // which is exactly the wiring the rule asks for.
        guardians.setPausable(address(extra), false);
        vm.prank(address(timelock)); controller.registerTarget(address(extra));
        require(controller.isRegisteredTarget(address(extra)), "a correctly wired target was refused");
    }

    /// The isPausable() getter is optional: a guardian contract that does not
    /// implement it, or reverts on it, must not be able to brick the allowlist.
    function testRegisterAcceptsWhenTheGuardianCannotAnswerIsPausable() public {
        MockTarget extra = new MockTarget();

        FiveGuardiansNoPausable noGetter = new FiveGuardiansNoPausable();
        PauseController withoutGetter = new PauseController(address(timelock), address(noGetter));
        vm.prank(address(timelock)); withoutGetter.registerTarget(address(extra));
        require(withoutGetter.isRegisteredTarget(address(extra)), "a missing getter blocked registration");

        FiveGuardiansRevertingPausable reverting = new FiveGuardiansRevertingPausable();
        PauseController withRevertingGetter = new PauseController(address(timelock), address(reverting));
        MockTarget second = new MockTarget();
        vm.prank(address(timelock)); withRevertingGetter.registerTarget(address(second));
        require(
            withRevertingGetter.isRegisteredTarget(address(second)),
            "a reverting getter blocked registration"
        );

        // The control for the two above: the same guardian contract WITH the getter
        // and the same answer does refuse, so the acceptance is the missing answer,
        // not a check that never fires.
        MockTarget third = new MockTarget();
        guardians.setPausable(address(third), true);
        vm.prank(address(timelock));
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetAlsoGuardianPausable.selector, address(third))
        );
        controller.registerTarget(address(third));
    }

    // ─────────────────────────────── audit finding F4 ───────────────────────────────
    // No target may be touched unless the timelock registered it.
    function testF4AllowlistRejectsUnregisteredOnEveryPath() public {
        MockTarget rogue = new MockTarget();

        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotRegistered.selector, address(rogue)));
        controller.pause(address(rogue));

        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotRegistered.selector, address(rogue)));
        controller.approveUnpause(address(rogue));

        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotRegistered.selector, address(rogue)));
        controller.executeUnpause(address(rogue));

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotRegistered.selector, address(rogue)));
        controller.forcePause(address(rogue));

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotRegistered.selector, address(rogue)));
        controller.forceUnpause(address(rogue));

        require(!rogue.paused(), "an unregistered target was moved");
    }

    function testF4OnlyTimelockMaintainsTheAllowlist() public {
        MockTarget extra = new MockTarget();

        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotTimelock.selector, g1));
        controller.registerTarget(address(extra));

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotAContract.selector, stranger));
        controller.registerTarget(stranger);

        vm.prank(address(timelock)); controller.registerTarget(address(extra));
        require(controller.isRegisteredTarget(address(extra)), "registration not recorded");
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetAlreadyRegistered.selector, address(extra)));
        controller.registerTarget(address(extra));

        vm.prank(g1); controller.pause(address(extra));
        vm.prank(g1); controller.approveUnpause(address(extra));
        vm.prank(g2); controller.approveUnpause(address(extra));

        // Deregistering drops the approvals with the target.
        vm.prank(address(timelock)); controller.unregisterTarget(address(extra));
        require(!controller.isRegisteredTarget(address(extra)), "unregistration not recorded");
        require(controller.approvalsFor(address(extra)) == 0, "approvals survived deregistration");
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotRegistered.selector, address(extra)));
        controller.pause(address(extra));

        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotTimelock.selector, g1));
        controller.unregisterTarget(address(extra));
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotRegistered.selector, address(extra)));
        controller.unregisterTarget(address(extra));
    }

    // ─────────────────────────────── audit finding N2 ───────────────────────────────
    // The guardian pointer takes two steps plus a fixed seven days. One routine
    // governance cycle cannot replace the root of unpause authority.
    function testN2GuardianSetChangeTakesTwoStepsAndSevenDays() public {
        MockGuardians replacement = freshGuardianSet();

        // Nothing staged yet.
        vm.prank(address(timelock));
        vm.expectRevert(PauseController.NoGuardianSetStaged.selector);
        controller.acceptGuardianSet();

        // A guardian cannot stage or cancel.
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotTimelock.selector, g1));
        controller.stageGuardianSet(address(replacement));
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotTimelock.selector, g1));
        controller.cancelGuardianSet();

        // A quorum is in flight under the current set.
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.validApprovalsFor(address(target)) == 3, "setup wrong");

        uint256 stagedAt = block.timestamp;
        vm.expectEmit(true, true, false, true, address(controller));
        emit GuardianSetStaged(address(guardians), address(replacement), stagedAt + 7 days, address(0));
        vm.prank(address(timelock)); controller.stageGuardianSet(address(replacement));

        // The pending change is visible on chain for the whole delay.
        require(controller.pendingGuardianSet() == address(replacement), "staging not recorded");
        require(controller.pendingGuardianSetStagedAt() == stagedAt, "staging time not recorded");
        require(controller.guardianSetReadyAt() == stagedAt + 7 days, "ready time wrong");

        // Staging alone changes nothing and kills nothing.
        require(address(controller.GUARDIANS()) == address(guardians), "pointer moved on staging");
        require(controller.guardianSetEpoch() == 0, "generation advanced on staging");
        require(controller.validApprovalsFor(address(target)) == 3, "staging killed in-flight approvals");

        // Before the delay, and one second before the end of it.
        vm.prank(address(timelock));
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.GuardianSetNotReady.selector, stagedAt + 7 days, stagedAt)
        );
        controller.acceptGuardianSet();

        vm.warp(stagedAt + 7 days - 1);
        vm.prank(address(timelock));
        vm.expectRevert(
            abi.encodeWithSelector(
                PauseController.GuardianSetNotReady.selector,
                stagedAt + 7 days,
                stagedAt + 7 days - 1
            )
        );
        controller.acceptGuardianSet();
        require(address(controller.GUARDIANS()) == address(guardians), "pointer moved early");

        // A guardian cannot accept either.
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotTimelock.selector, g1));
        controller.acceptGuardianSet();

        vm.warp(stagedAt + 7 days);
        vm.prank(address(timelock)); controller.acceptGuardianSet();

        require(address(controller.GUARDIANS()) == address(replacement), "pointer not moved at the deadline");
        require(controller.guardianSetEpoch() == 1, "generation not advanced");
        require(controller.pendingGuardianSet() == address(0), "staging not cleared");
        require(controller.guardianSetReadyAt() == 0, "ready time left behind");
        require(controller.validApprovalsFor(address(target)) == 0, "old-set approvals still count");

        // The same quorum under the new set still restarts the target: the change
        // is a reset, not a lockout.
        address n1 = address(0x2001);
        address n2 = address(0x2002);
        address n3 = address(0x2003);
        vm.prank(n1); controller.approveUnpause(address(target));
        vm.prank(n2); controller.approveUnpause(address(target));
        vm.prank(n3); controller.approveUnpause(address(target));
        vm.warp(block.timestamp + 1 hours);
        controller.executeUnpause(address(target));
        require(!target.paused(), "the new guardian set cannot restart a target");
    }

    function testN2GuardianSetChangeRejectsBadSets() public {
        AlwaysTrueGuardians yesToAll = new AlwaysTrueGuardians();
        TinyGuardians tooSmall = new TinyGuardians();
        FourGuardians fourOnly = new FourGuardians();

        vm.prank(address(timelock));
        vm.expectRevert(PauseController.ZeroAddress.selector);
        controller.stageGuardianSet(address(0));

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotAContract.selector, stranger));
        controller.stageGuardianSet(stranger);

        vm.prank(address(timelock));
        vm.expectRevert(PauseController.GuardianProbeFailed.selector);
        controller.stageGuardianSet(address(yesToAll));

        // Audit finding N7: four members clear the unpause threshold but sit
        // below the guardian contract's own floor of five.
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.GuardianSetTooSmall.selector, 4));
        controller.stageGuardianSet(address(fourOnly));

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.GuardianSetTooSmall.selector, 2));
        controller.stageGuardianSet(address(tooSmall));

        // Every refusal leaves the pointer, the generation and the staging slot
        // in place.
        require(address(controller.GUARDIANS()) == address(guardians), "pointer changed on a refused call");
        require(controller.guardianSetEpoch() == 0, "generation advanced on a refused call");
        require(controller.pendingGuardianSet() == address(0), "a refused set was staged");
    }

    // ─────────────────────────────── audit finding N5 ───────────────────────────────
    // A guardian-set no-op must not disturb anything: not the in-flight approvals,
    // not the pending staging, not the delay clock.
    function testN5GuardianSetNoOpsChangeNothing() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        uint256 readyAt = controller.unpauseReadyAt(address(target));
        require(readyAt != 0, "setup wrong");

        // Staging the set already in use returns early.
        vm.prank(address(timelock)); controller.stageGuardianSet(address(guardians));
        require(controller.pendingGuardianSet() == address(0), "staged the set already in use");
        require(controller.guardianSetEpoch() == 0, "generation advanced by a no-op");
        require(controller.validApprovalsFor(address(target)) == 3, "a no-op wiped the quorum");
        require(controller.unpauseReadyAt(address(target)) == readyAt, "a no-op moved the window");

        // Staging the same pending set twice does not reset the delay clock.
        MockGuardians replacement = freshGuardianSet();
        uint256 stagedAt = block.timestamp;
        vm.prank(address(timelock)); controller.stageGuardianSet(address(replacement));
        vm.warp(stagedAt + 3 days);
        vm.prank(address(timelock)); controller.stageGuardianSet(address(replacement));
        require(controller.pendingGuardianSetStagedAt() == stagedAt, "re-staging reset the delay");
        require(controller.guardianSetReadyAt() == stagedAt + 7 days, "re-staging moved the ready time");
        // Cancelling is the other half of the two-step change, and it changes
        // nothing about the pointer or the in-flight quorum.
        vm.prank(address(timelock)); controller.cancelGuardianSet();
        require(controller.pendingGuardianSet() == address(0), "cancel left a staging behind");
        require(controller.guardianSetReadyAt() == 0, "cancel left a ready time behind");
        require(address(controller.GUARDIANS()) == address(guardians), "cancel moved the pointer");
        require(controller.guardianSetEpoch() == 0, "cancel advanced the generation");
        require(controller.validApprovalsFor(address(target)) == 3, "cancel wiped the quorum");

        vm.prank(address(timelock));
        vm.expectRevert(PauseController.NoGuardianSetStaged.selector);
        controller.acceptGuardianSet();
        vm.prank(address(timelock));
        vm.expectRevert(PauseController.NoGuardianSetStaged.selector);
        controller.cancelGuardianSet();
    }

    /// Staging a different contract while one is pending does replace it, and the
    /// event names the staging that was discarded, so a replaced change is visible
    /// on chain instead of silent. The discarded address is appended, so the three
    /// original event fields keep their positions.
    function testN5StageReplacingAPendingSetNamesTheDiscardedOne() public {
        MockGuardians first = freshGuardianSet();
        MockGuardians second = freshGuardianSet();
        uint256 stagedAt = block.timestamp;
        vm.prank(address(timelock)); controller.stageGuardianSet(address(first));

        vm.expectEmit(true, true, false, true, address(controller));
        emit GuardianSetStaged(address(guardians), address(second), stagedAt + 7 days, address(first));
        vm.prank(address(timelock)); controller.stageGuardianSet(address(second));

        require(controller.pendingGuardianSet() == address(second), "the replacement was not staged");
        require(controller.pendingGuardianSetStagedAt() == stagedAt, "the replacement did not restart the clock");
    }

    // ─────────────────────────────── audit finding N3 ───────────────────────────────
    // Governance recovery must be unconditional. A target whose paused() cannot be
    // read is still stoppable and startable by the timelock; guardians keep the
    // fail-closed behaviour.
    function testN3GovernanceRecoveryWorksWhenPausedIsUnreadable() public {
        BlindPausedTarget blind = new BlindPausedTarget();
        vm.prank(address(timelock)); controller.registerTarget(address(blind));

        // Guardians stay strict on all three of their paths.
        vm.prank(g1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.pause(address(blind));
        vm.prank(g1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.approveUnpause(address(blind));
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.executeUnpause(address(blind));

        // Governance goes through, and the calls land.
        vm.prank(address(timelock)); controller.forcePause(address(blind));
        require(blind.pauseCalls() == 1, "governance pause did not reach the target");
        vm.prank(address(timelock)); controller.forceUnpause(address(blind));
        require(blind.unpauseCalls() == 1, "governance unpause did not reach the target");
        require(controller.approvalCount(address(blind)) == 0, "approvals survived a forced unpause");
    }

    /// A target that answers with a non-canonical 32-byte word (2, not 0 or 1) is
    /// unreadable, not paused and not unpaused. Guardians stay closed with the
    /// custom error; governance still gets through. Before this, abi.decode of a
    /// bool panicked on that word after the length check, which took the
    /// governance recovery path down with it.
    function testNonCanonicalPausedWordFailsClosedForGuardiansOnly() public {
        NonCanonicalBoolTarget odd = new NonCanonicalBoolTarget();
        vm.prank(address(timelock)); controller.registerTarget(address(odd));

        vm.prank(g1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(odd))
        );
        controller.pause(address(odd));
        vm.prank(g1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(odd))
        );
        controller.approveUnpause(address(odd));
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(odd))
        );
        controller.executeUnpause(address(odd));
        require(odd.pauseCalls() == 0, "a guardian path reached an unreadable target");
        require(odd.unpauseCalls() == 0, "a guardian path reached an unreadable target");

        // Governance recovery is unconditional in both directions.
        vm.prank(address(timelock)); controller.forcePause(address(odd));
        require(odd.pauseCalls() == 1, "governance pause did not reach the target");
        vm.prank(address(timelock)); controller.forceUnpause(address(odd));
        require(odd.unpauseCalls() == 1, "governance unpause did not reach the target");
        require(controller.approvalCount(address(odd)) == 0, "approvals survived a forced unpause");
    }

    /// The lenient governance path still refuses a readable but wrong
    /// post-condition: that is a real signal, not a missing one.
    function testN3GovernanceStillRefusesAReadableWrongState() public {        NoOpTarget noop = new NoOpTarget();
        vm.prank(address(timelock)); controller.registerTarget(address(noop));
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetStateMismatch.selector, address(noop), false));
        controller.forcePause(address(noop));
    }

    // ─────────────────────────────── audit finding N4 ───────────────────────────────
    // pause() refuses a target that is already paused, so an idempotent pause()
    // cannot be used to wipe a quorum.
    function testN4PauseRefusesAnAlreadyPausedTarget() public {
        IdempotentPauseTarget idem = new IdempotentPauseTarget();
        vm.prank(address(timelock)); controller.registerTarget(address(idem));

        vm.prank(g1); controller.pause(address(idem));
        require(idem.paused(), "pause did not take");
        require(idem.pauseCalls() == 1, "wrong call count");

        // A quorum is collected against the pause in effect.
        vm.prank(g1); controller.approveUnpause(address(idem));
        vm.prank(g2); controller.approveUnpause(address(idem));
        vm.prank(g3); controller.approveUnpause(address(idem));
        require(controller.validApprovalsFor(address(idem)) == 3, "setup wrong");
        uint256 epochBefore = controller.approvalEpoch(address(idem));

        // A second guardian calls pause() on a target whose pause() is
        // idempotent. Under the old code this advanced the epoch and killed the
        // quorum while changing nothing on the target.
        vm.prank(g4);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetAlreadyPaused.selector, address(idem)));
        controller.pause(address(idem));

        require(controller.approvalEpoch(address(idem)) == epochBefore, "the refused pause advanced the epoch");
        require(controller.validApprovalsFor(address(idem)) == 3, "the refused pause wiped the quorum");
        require(controller.approvalsFor(address(idem)) == 3, "stored count changed");
        require(idem.pauseCalls() == 1, "the refused pause reached the target");

        // The quorum still restarts the target.
        vm.warp(block.timestamp + 1 hours);
        controller.executeUnpause(address(idem));
        require(!idem.paused(), "the quorum could not restart the target");
    }

    // ──────────────────────────── audit findings F11 / F12 ────────────────────────────
    // What this proves: a governance clear empties the stored list and count, a
    // revoke from the cleared epoch is refused before any list access, and the
    // list can be refilled and emptied again without duplicating a guardian.
    //
    // It does NOT reach the two guards inside _removeApprover (index == 0 and
    // index > length). Those are unreachable through the public surface: an
    // approval record and its index entry are only ever written together by
    // approveUnpause, only ever cleared together by _resetApprovals (which also
    // advances the epoch, so a later revoke fails the epoch check first), and
    // revokeUnpause removes both for the same guardian. They are kept as
    // defence in depth, so F12 cannot regress through a future edit.
    function testF11ResetClearsTheListBeforeReuse() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));

        // A governance clear empties the list while g1 and g2 keep an index.
        vm.prank(address(timelock)); controller.clearApprovals(address(target));
        require(controller.approvalCount(address(target)) == 0, "stored count survived the reset");

        // A revoke from the cleared epoch is refused before any list access.
        vm.prank(g1);
        vm.expectRevert(PauseController.NotApproved.selector);
        controller.revokeUnpause(address(target));

        // Reuse in the new epoch: the list must hold each guardian exactly once.
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.approvalCount(address(target)) == 3, "wrong stored count");
        require(controller.validApprovalsFor(address(target)) == 3, "wrong counted set");

        vm.prank(g2); controller.revokeUnpause(address(target));
        require(controller.approvalCount(address(target)) == 2, "revoke left the wrong count");
        require(controller.validApprovalsFor(address(target)) == 2, "revoke removed nothing");
        require(!controller.hasApproved(address(target), g2), "revoked approval still visible");

        // Re-approving puts g2 back exactly once.
        vm.prank(g2); controller.approveUnpause(address(target));
        require(controller.approvalCount(address(target)) == 3, "re-approval duplicated");
        require(controller.validApprovalsFor(address(target)) == 3, "re-approval counted oddly");

        vm.warp(block.timestamp + 1 hours);
        controller.executeUnpause(address(target));
        require(!target.paused(), "the reused list cannot complete a restart");

        // After execution the list is empty again, so a further revoke is refused
        // rather than indexing an empty array.
        vm.prank(g1);
        vm.expectRevert(PauseController.NotApproved.selector);
        controller.revokeUnpause(address(target));
    }

    // ─────────────────────────────── audit finding F13 ───────────────────────────────
    // Approval events carry the epoch they belong to, appended after the fields
    // that already existed.
    function testF13ApprovalEventCarriesEpoch() public {
        vm.prank(g1); controller.pause(address(target));
        require(controller.approvalEpoch(address(target)) == 1, "pause did not advance the epoch");

        vm.expectEmit(true, true, false, true, address(controller));
        emit UnpauseApproved(address(target), g1, 1, 0, 1);
        vm.prank(g1); controller.approveUnpause(address(target));

        vm.prank(g2); controller.approveUnpause(address(target));
        vm.expectEmit(true, true, false, true, address(controller));
        emit UnpauseApproved(address(target), g3, 3, block.timestamp + 1 hours, 1);
        vm.prank(g3); controller.approveUnpause(address(target));
    }

    // ─────────────────────────────── audit finding N6 ───────────────────────────────
    // The approval event reports the number that would actually count, not the
    // stored count, so it cannot announce a quorum that is not one.
    function testN6ApprovalEventReportsTheValidCount() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.approvalCount(address(target)) == 3, "setup wrong");

        // Move the pointer: every approval above is now invalid, but the stored
        // count is still three.
        MockGuardians replacement = freshGuardianSet();
        vm.prank(address(timelock)); controller.stageGuardianSet(address(replacement));
        vm.warp(block.timestamp + 7 days);
        vm.prank(address(timelock)); controller.acceptGuardianSet();
        require(controller.approvalCount(address(target)) == 3, "stored count changed");
        require(controller.validApprovalsFor(address(target)) == 0, "stale approvals still count");

        // The first approval under the new set is one valid approval, not four.
        address n1 = address(0x2001);
        vm.expectEmit(true, true, false, true, address(controller));
        emit UnpauseApproved(address(target), n1, 1, 0, 1);
        vm.prank(n1); controller.approveUnpause(address(target));
    }

    // ─────────────────────────────── audit finding F7 ───────────────────────────────
    // A target without a working paused() cannot be verified, so the guardian
    // paths refuse it rather than reporting it as paused or unpaused. (The
    // governance paths are covered by the N3 tests above.)
    function testF7UnverifiableTargetRejectedOnGuardianPaths() public {
        BlindPausedTarget blind = new BlindPausedTarget();
        vm.prank(address(timelock)); controller.registerTarget(address(blind));

        vm.prank(g1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.pause(address(blind));

        // The approval path probes the same getter: an unverifiable target can
        // never arm a quorum.
        vm.prank(g1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.approveUnpause(address(blind));

        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.executeUnpause(address(blind));

        require(controller.approvalCount(address(blind)) == 0, "approvals consumed by a refused call");
    }

    // ─────────────────────────────── audit finding F8 ───────────────────────────────
    // The constructor decodes the probe instead of only checking its length.
    function testF8ConstructorRejectsGuardianStubThatAcceptsZeroAddress() public {
        AlwaysTrueGuardians stub = new AlwaysTrueGuardians();
        vm.expectRevert(PauseController.GuardianProbeFailed.selector);
        new PauseController(address(timelock), address(stub));
    }

    // ─────────────────────────────── audit finding F9 ───────────────────────────────
    // The timelock must answer getMinDelay(), not merely have code.
    function testF9ConstructorRejectsNonTimelock() public {
        NoMinDelayTimelock notATimelock = new NoMinDelayTimelock();
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.InvalidTimelock.selector, address(notATimelock))
        );
        new PauseController(address(notATimelock), address(guardians));

        // A codeless address is refused earlier, by the code check.
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotAContract.selector, stranger));
        new PauseController(stranger, address(guardians));
    }

    // ─────────────────────────────── audit finding N7 ───────────────────────────────
    // The guardian set must have five members, matching
    // EmergencyGuardian.MIN_GUARDIANS, not merely the three the unpause threshold
    // needs.
    function testN7GuardianSetMustHaveFiveMembers() public {
        FourGuardians fourOnly = new FourGuardians();

        vm.expectRevert(abi.encodeWithSelector(PauseController.GuardianSetTooSmall.selector, 4));
        new PauseController(address(timelock), address(fourOnly));

        TinyGuardians twoOnly = new TinyGuardians();
        vm.expectRevert(abi.encodeWithSelector(PauseController.GuardianSetTooSmall.selector, 2));
        new PauseController(address(timelock), address(twoOnly));

        // The five-member set from setUp is accepted, which setUp itself proves.
        require(controller.MIN_GUARDIANS() == 5, "floor is not five");
        require(controller.GUARDIAN_SET_DELAY() == 7 days, "guardian-set delay is not seven days");
        require(controller.UNPAUSE_THRESHOLD() == 3, "threshold moved");
        require(controller.UNPAUSE_DELAY() == 1 hours, "delay moved");
    }
}
