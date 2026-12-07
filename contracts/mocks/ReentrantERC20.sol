// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @title ReentrantERC20
 * @notice Test-only ERC20 that attempts a re-entrant call into a target while
 *         moving tokens. Used to prove PreFundedTranche's reentrancy guards.
 * @dev The attempt is swallowed (never bubbles), so the outer transfer always
 *      completes and the test can observe whether re-entry was permitted.
 */
contract ReentrantERC20 is ERC20 {
    address public target;
    bytes public payload;
    bool public attempted;
    bool public reentrySucceeded;
    bool public enabled;

    constructor(string memory n, string memory s) ERC20(n, s) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
        enabled = true;
    }

    function disarm() external {
        enabled = false;
    }

    function _attempt() internal {
        if (!enabled) return;
        enabled = false; // one shot, avoid confusing nested noise
        attempted = true;
        (bool ok, ) = target.call(payload);
        reentrySucceeded = ok;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        _attempt();
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        _attempt();
        return super.transferFrom(from, to, amount);
    }
}
