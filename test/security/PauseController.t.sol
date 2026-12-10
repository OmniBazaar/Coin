// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
//
// Foundry test, dependency-free (no forge-std): run it standalone with
//   forge test --match-path test/security/PauseController.t.sol
// It is kept out of the Hardhat suite so the two runners stay independent.
// Coverage: one-of-five pause, stranger refused, threshold enforced, three
// approvals unpause, revoke, double approval, governance override in both
// directions, non-timelock refused, clear-approvals invalidation, removed
// guardian, plus one case per audit finding F2 (window anchored on the counted
// approvals), F3 (approvals bound to the guardian-set epoch), F7 (target without
// a working paused() refused), F8 (constructor decodes the guardian probe) and
// F9 (timelock must answer getMinDelay).

import {PauseController} from "../../contracts/PauseController.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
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
    /// @dev Mirrors EmergencyGuardian.guardianEpoch(): bumped on every guardian
    ///      added or removed. set() deliberately does not bump it, so the
    ///      "removed guardian" case can be told apart from the "set changed" case.
    uint256 public guardianEpoch;
    function set(address a, bool v) external { isGuardian[a] = v; }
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

    function setUp() public {
        timelock = new MockTimelock();
        guardians = new MockGuardians();
        guardians.set(g1, true);
        guardians.set(g2, true);
        guardians.set(g3, true);
        guardians.set(g4, true);
        controller = new PauseController(address(timelock), address(guardians));
        target = new MockTarget();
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
        // Bank three approvals while the target is running.
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        // Now pause it for a real incident.
        vm.prank(g1); controller.pause(address(target));
        require(controller.approvalsFor(address(target)) == 0, "banked approvals survived pause");
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(PauseController.BelowThreshold.selector, 0, 3));
        controller.executeUnpause(address(target));
    }

    function testStaleApprovalsDoNotSurviveForceUnpause() public {
        vm.prank(g1); controller.approveUnpause(address(target));
        vm.prank(g2); controller.approveUnpause(address(target));
        vm.prank(g3); controller.approveUnpause(address(target));
        vm.prank(address(timelock)); controller.forcePause(address(target));
        require(controller.approvalsFor(address(target)) == 0, "approvals survived governance pause");
        vm.prank(address(timelock)); controller.forceUnpause(address(target));
        require(!target.paused(), "governance unpause failed");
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
        vm.prank(g1);
        vm.expectRevert(abi.encodeWithSelector(PauseController.TargetStateMismatch.selector, address(noop), false));
        controller.pause(address(noop));
    }

    function testRestartPathDependsOnTargetRoleModel() public {
        // Encoding audit finding M-04: the target only lets its admin unpause.
        SplitRoleTarget split = new SplitRoleTarget(address(controller), address(timelock));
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

    // ─────────────────────────────── audit finding F7 ───────────────────────────────
    // A target without a working paused() cannot be verified, so it is refused on
    // both paths rather than reported as paused or unpaused.
    function testF7UnverifiableTargetRejectedOnBothPaths() public {
        BlindPausedTarget blind = new BlindPausedTarget();

        vm.prank(g1);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.pause(address(blind));

        // Same on the restart path: unpause() returns without reverting, so only
        // the missing getter reveals that nothing can be confirmed.
        vm.prank(g1); controller.approveUnpause(address(blind));
        vm.prank(g2); controller.approveUnpause(address(blind));
        vm.prank(g3); controller.approveUnpause(address(blind));
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(
            abi.encodeWithSelector(PauseController.TargetStateUnverifiable.selector, address(blind))
        );
        controller.executeUnpause(address(blind));
        require(controller.approvalCount(address(blind)) == 3, "approvals consumed by a refused call");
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
