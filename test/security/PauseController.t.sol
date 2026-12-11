// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
//
// Foundry test, dependency-free (no forge-std): run it standalone with
//   forge test --match-path test/security/PauseController.t.sol
// It is kept out of the Hardhat suite so the two runners stay independent.
// Coverage: one-of-five pause, stranger refused, threshold enforced, three
// approvals unpause, revoke, double approval, governance override in both
// directions, non-timelock refused, clear-approvals invalidation, removed
// guardian, plus one case per audit finding: F1 (approvals only arm against a
// target that is already paused, and execution re-checks), F2 (window anchored
// on the counted approvals), F3 (approvals bound to the guardian-set epoch), F4
// (timelock allowlist enforced on all five target-calling paths), F6 (the
// guardian pointer is timelock-movable, probes its target, and a move kills
// in-flight approvals), F7 (target without a working paused() refused), F8
// (constructor decodes the guardian probe), F9 (timelock must answer
// getMinDelay), F11/F12 (clearing approvals leaves no stale approver index and
// the removal path cannot underflow), F13 (approval events carry the epoch).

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

    function bumpEpoch() external { guardianEpoch++; }
}

contract MockTimelock {
    function getMinDelay() external pure returns (uint256) { return 1 hours; }
    function call(address target, bytes calldata data) external {
        (bool ok, ) = target.call(data);
        require(ok, "call failed");
    }
}

/// Accepts pause()/unpause() but has no paused() getter that answers.
contract BlindPausedTarget {
    function pause() external { /* silently does nothing */ }
    function unpause() external { /* silently does nothing */ }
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

/// Has code but is not a timelock controller.
contract NoMinDelayTimelock {
    function schedule() external pure returns (bool) { return true; }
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
    address stranger = address(0xBAD);

    // Mirrors the controller's event so expectEmit can compare it.
    event UnpauseApproved(
        address indexed target,
        address indexed guardian,
        uint256 approvals,
        uint256 readyAt,
        uint256 approvalEpoch
    );

    function setUp() public {
        timelock = new MockTimelock();
        guardians = new MockGuardians();
        guardians.set(g1, true);
        guardians.set(g2, true);
        guardians.set(g3, true);
        guardians.set(g4, true);
        controller = new PauseController(address(timelock), address(guardians));
        target = new MockTarget();
        vm.prank(address(timelock));
        controller.registerTarget(address(target));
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
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.expectRevert();
        controller.executeUnpause(address(target));
        vm.warp(block.timestamp + 1 hours);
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
        vm.expectRevert();
        controller.executeUnpause(address(target));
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
        vm.prank(address(timelock));
        vm.expectRevert();
        controller.forceUnpause(address(split));
        require(split.paused(), "must stay paused until the role model is fixed");
    }

    function testConstructorRejectsCodelessGuardianSet() public {
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotAContract.selector, stranger));
        new PauseController(address(timelock), stranger);
    }

    // ─────────────────────────────── audit finding F1 ───────────────────────────────
    // Approvals only arm against a target that is already paused, whoever paused
    // it, and execution re-checks the same condition.
    function testF1ApprovalsOnlyArmAgainstAnExistingPause() public {
        // Enough approvals for a quorum, if they were allowed: they are not.
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotPaused.selector, address(target)));
        controller.approveUnpause(address(target));
        vm.prank(g2);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotPaused.selector, address(target)));
        controller.approveUnpause(address(target));
        vm.prank(g3);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotPaused.selector, address(target)));
        controller.approveUnpause(address(target));
        require(controller.approvalsFor(address(target)) == 0, "quorum banked against a running target");
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotPaused.selector, address(target)));
        controller.executeUnpause(address(target));

        // The other pause path: EmergencyGuardian.pauseContract() would stop the
        // same target, after which approvals are legitimate. Here the target is
        // paused directly, which is the strongest form of "outside the controller".
        target.pause();
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.warp(block.timestamp + 1 hours);
        controller.executeUnpause(address(target));
        require(!target.paused(), "three approvals must restart a pause made elsewhere");
    }

    function testF1ExecutionReChecksTargetIsStillPaused() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.warp(block.timestamp + 1 hours);

        // Someone re-opens the target through another path inside the window.
        target.unpause();
        require(!target.paused(), "setup wrong");

        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetNotPaused.selector, address(target)));
        controller.executeUnpause(address(target));
        require(controller.approvalCount(address(target)) == 3, "approvals consumed by a refused execution");
    }

    // ─────────────────────────────── audit finding F2 ───────────────────────────────
    // The challenge window must be measured from the approvals that count, not
    // from the moment the stored count first crossed the threshold.
    function testF2NewApproverServesItsOwnWindow() public {
        vm.prank(g1); controller.pause(address(target));

        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        uint256 t0 = block.timestamp;
        require(controller.unpauseReadyAt(address(target)) == t0 + 1 hours, "window not armed");

        // Thirty minutes in, g3 is removed from the guardian set. No revoke is
        // needed: the stored count stays at three, so the stored timer keeps
        // running, while only two approvals still count.
        vm.warp(t0 + 30 minutes);
        guardians.set(g3, false);
        require(controller.approvalCount(address(target)) == 3, "stored count changed");
        require(controller.validApprovalsFor(address(target)) == 2, "valid count wrong");
        require(controller.unpauseReadyAt(address(target)) == 0, "ready time not withdrawn with the counted set");

        // Forty minutes in, a fourth guardian joins the counted set. The hour the
        // first three armed is still ticking, and it runs out in twenty minutes.
        vm.warp(t0 + 40 minutes);
        vm.prank(g4); controller.approveUnpause(address(target));
        require(controller.approvalCount(address(target)) == 4, "count wrong");
        uint256 armedFor = controller.unpauseReadyAt(address(target));
        require(armedFor == t0 + 40 minutes + 1 hours, "window not re-anchored on the new approval");

        // Sixty-five minutes in: the hour the first three armed has expired, but
        // the counted set now holds an approval that is only 25 minutes old.
        vm.warp(t0 + 65 minutes);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.NotReady.selector, armedFor, t0 + 65 minutes)
        );
        controller.executeUnpause(address(target));
        require(target.paused(), "must stay paused while a counted approval is young");

        // One hundred minutes in: every counted approval is at least an hour old.
        vm.warp(t0 + 100 minutes);
        controller.executeUnpause(address(target));
        require(!target.paused(), "not unpaused once the newest counted approval aged out");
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

    // ─────────────────────────────── audit finding F6 ───────────────────────────────
    // The guardian pointer is timelock-movable, the new set is probed, and a move
    // invalidates approvals that were collected under the old contract even when
    // the two contracts report the same guardianEpoch().
    function testF6GuardianSetChangeKillsInFlightApprovals() public {
        vm.prank(g1); controller.pause(address(target));
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        require(controller.validApprovalsFor(address(target)) == 3, "setup wrong");

        MockGuardians replacement = new MockGuardians();
        replacement.set(g1, true);
        replacement.set(g2, true);
        replacement.set(g3, true);
        replacement.set(g4, true);
        require(replacement.guardianEpoch() == guardians.guardianEpoch(), "test needs matching epochs");

        vm.prank(address(timelock)); controller.setGuardianSet(address(replacement));
        require(address(controller.GUARDIANS()) == address(replacement), "pointer not moved");
        require(controller.guardianSetEpoch() == 1, "generation not advanced");

        require(controller.validApprovalsFor(address(target)) == 0, "old-set approval still counts");
        require(!controller.hasApproved(address(target), g1), "old-set approval visible");
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 0, 3));
        controller.executeUnpause(address(target));

        // The same signers must approve again under the new contract, and then
        // the normal path works: the move is a reset, not a lockout.
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.warp(block.timestamp + 1 hours);
        controller.executeUnpause(address(target));
        require(!target.paused(), "the new guardian set cannot restart a target");
    }

    function testF6GuardianSetChangeRejectsBadSets() public {
        AlwaysTrueGuardians yesToAll = new AlwaysTrueGuardians();
        TinyGuardians tooSmall = new TinyGuardians();

        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotTimelock.selector, g1));
        controller.setGuardianSet(address(guardians));

        vm.prank(address(timelock));
        vm.expectRevert(PauseController.ZeroAddress.selector);
        controller.setGuardianSet(address(0));

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.NotAContract.selector, stranger));
        controller.setGuardianSet(stranger);

        vm.prank(address(timelock));
        vm.expectRevert(PauseController.GuardianProbeFailed.selector);
        controller.setGuardianSet(address(yesToAll));

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PauseController.GuardianSetTooSmall.selector, 2));
        controller.setGuardianSet(address(tooSmall));

        // Every refusal leaves the original pointer and generation in place.
        require(address(controller.GUARDIANS()) == address(guardians), "pointer changed on a refused call");
        require(controller.guardianSetEpoch() == 0, "generation advanced on a refused call");
    }

    // ──────────────────────────── audit findings F11 / F12 ────────────────────────────
    // Clearing approvals must clear the approver index with the list, and the
    // removal path must never read past an empty list. Observed through the only
    // public surface that exposes the list: the stored count and the counted set.
    function testF11ResetLeavesNoStaleApproverIndex() public {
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

    // ─────────────────────────────── audit finding F7 ───────────────────────────────
    // A target without a working paused() cannot be verified, so it is refused on
    // every path rather than reported as paused or unpaused.
    function testF7UnverifiableTargetRejectedOnBothPaths() public {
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
}
