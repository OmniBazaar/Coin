// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
//
// Foundry test, dependency-free (no forge-std): run it standalone from Coin/
//   forge test --match-path test/security/OmniPriceOracleStaleBreaker.t.sol
//
// Coverage for the stale-aware single-round circuit breaker:
//   1. a fresh previous consensus still enforces the breaker (single + batch);
//   2. the boundary is stalenessThreshold: exactly at it fresh, one second past stale;
//   3. a stale previous consensus is treated as no previous price so all five
//      validators can finalize a new round in one round (single + batch);
//   4. the hourly cumulative-deviation limit is unchanged (still rejects price
//      walking inside an hour while the single-round breaker passes each step).

import {OmniPriceOracle} from "../../contracts/oracle/OmniPriceOracle.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes calldata) external;
    function warp(uint256) external;
}

contract MockOmniCore {
    mapping(address => bool) public validators;

    function setValidator(address validator, bool active) external {
        validators[validator] = active;
    }

    function isValidator(address validator) external view returns (bool) {
        return validators[validator];
    }
}

/// @dev Minimal ERC-1967 proxy: enough to exercise delegatecall storage and
///      initialize() without importing OpenZeppelin's proxy in the test.
contract MinimalOracleProxy {
    bytes32 private constant IMPL_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    constructor(address implementation, bytes memory initData) {
        assembly {
            sstore(IMPL_SLOT, implementation)
        }
        (bool ok, bytes memory ret) = implementation.delegatecall(initData);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    fallback() external payable {
        assembly {
            let impl := sload(IMPL_SLOT)
            calldatacopy(0, 0, calldatasize())
            let result := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch result
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }

    receive() external payable {}
}

contract OmniPriceOracleStaleBreakerTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant STALENESS = 3600;
    uint256 private constant BREAKER_BPS = 1000;
    uint256 private constant PRICE_1000 = 1000 ether;
    uint256 private constant PRICE_1090 = 1090 ether;
    uint256 private constant PRICE_1188 = 1188 ether;
    uint256 private constant PRICE_1200 = 1200 ether;
    uint256 private constant PRICE_1290 = 1290 ether;
    uint256 private constant PRICE_100 = 100 ether;

    OmniPriceOracle private oracle;
    MockOmniCore private core;
    address private constant TOKEN = address(0x1001);

    address[5] private validators = [
        address(0x2001),
        address(0x2002),
        address(0x2003),
        address(0x2004),
        address(0x2005)
    ];

    function setUp() public {
        core = new MockOmniCore();
        for (uint256 i = 0; i < validators.length; ++i) {
            core.setValidator(validators[i], true);
        }
        OmniPriceOracle implementation = new OmniPriceOracle();
        MinimalOracleProxy proxy = new MinimalOracleProxy(
            address(implementation),
            abi.encodeCall(OmniPriceOracle.initialize, (address(core)))
        );
        oracle = OmniPriceOracle(address(proxy));
        oracle.registerToken(TOKEN);
    }

    function _finalize(uint256 price) private {
        for (uint256 i = 0; i < validators.length; ++i) {
            vm.prank(validators[i]);
            oracle.submitPrice(TOKEN, price);
        }
    }

    function _firstSubmissionReverts(address validator, uint256 price, bytes memory expected) private {
        vm.prank(validator);
        vm.expectRevert(expected);
        oracle.submitPrice(TOKEN, price);
    }

    function test_freshBreakerStillTriggersSinglePath() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);

        vm.warp(t0 + STALENESS - 1);
        _firstSubmissionReverts(
            validators[0],
            PRICE_1200,
            abi.encodeWithSelector(
                bytes4(keccak256("CircuitBreakerTriggered(uint256,uint256)")),
                PRICE_1000,
                PRICE_1200
            )
        );
    }

    function test_breakerBoundaryIsStalenessThreshold() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);

        // Exactly at stalenessThreshold the price is still fresh: breaker trips.
        vm.warp(t0 + STALENESS);
        _firstSubmissionReverts(
            validators[0],
            PRICE_1200,
            abi.encodeWithSelector(
                bytes4(keccak256("CircuitBreakerTriggered(uint256,uint256)")),
                PRICE_1000,
                PRICE_1200
            )
        );

        // One second later the previous consensus is stale: accepted.
        vm.warp(t0 + STALENESS + 1);
        vm.prank(validators[0]);
        oracle.submitPrice(TOKEN, PRICE_100);
        // The remaining four finalize the round at the recovered price.
        vm.prank(validators[1]);
        oracle.submitPrice(TOKEN, PRICE_100);
        vm.prank(validators[2]);
        oracle.submitPrice(TOKEN, PRICE_100);
        vm.prank(validators[3]);
        oracle.submitPrice(TOKEN, PRICE_100);
        vm.prank(validators[4]);
        oracle.submitPrice(TOKEN, PRICE_100);
        assertEq(oracle.latestConsensusPrice(TOKEN), PRICE_100);
    }

    function test_stalePreviousConsensusRecoversInOneRound() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);
        vm.warp(t0 + STALENESS + 1);

        _finalize(PRICE_100);

        assertEq(oracle.latestConsensusPrice(TOKEN), PRICE_100);
        assertEq(oracle.currentRound(TOKEN), 2);
    }

    function test_freshBatchSubmissionStillSkipsOnBreaker() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);
        vm.warp(t0 + STALENESS - 1);

        address[] memory tokens = new address[](1);
        uint256[] memory prices = new uint256[](1);
        tokens[0] = TOKEN;
        prices[0] = PRICE_1200;

        vm.prank(validators[0]);
        oracle.submitPriceBatch(tokens, prices);

        // Skipped: no submission recorded in the fresh round.
        assertEq(oracle.currentRoundSubmissions(TOKEN), 0);
    }

    function test_staleBatchSubmissionRecoversInOneRound() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);
        vm.warp(t0 + STALENESS + 1);

        address[] memory tokens = new address[](1);
        uint256[] memory prices = new uint256[](1);
        tokens[0] = TOKEN;
        prices[0] = PRICE_100;

        for (uint256 i = 0; i < validators.length; ++i) {
            vm.prank(validators[i]);
            oracle.submitPriceBatch(tokens, prices);
        }

        assertEq(oracle.latestConsensusPrice(TOKEN), PRICE_100);
        assertEq(oracle.currentRound(TOKEN), 2);
    }


    function test_staleRecoveryCannotBeAnchorPoisonedByFirstSubmitter() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);
        vm.warp(t0 + STALENESS + 1);

        // A malicious first submitter sends dust; four honest validators send
        // the real price. The old hourly anchor must not block them, and the
        // finalized median (100) must become the new anchor.
        vm.prank(validators[0]);
        oracle.submitPrice(TOKEN, 1);
        for (uint256 i = 1; i < validators.length; ++i) {
            vm.prank(validators[i]);
            oracle.submitPrice(TOKEN, PRICE_100);
        }
        assertEq(oracle.latestConsensusPrice(TOKEN), PRICE_100);
        assertEq(oracle.anchorPrice(TOKEN), PRICE_100);

        // The breaker is re-armed immediately against the fresh consensus.
        vm.warp(t0 + STALENESS + 2);
        _firstSubmissionReverts(
            validators[0],
            PRICE_1200,
            abi.encodeWithSelector(
                bytes4(keccak256("CircuitBreakerTriggered(uint256,uint256)")),
                PRICE_100,
                PRICE_1200
            )
        );
    }

    function test_staleBatchRecoveryCannotBeAnchorPoisoned() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);
        vm.warp(t0 + STALENESS + 1);

        address[] memory tokens = new address[](1);
        uint256[] memory prices = new uint256[](1);
        tokens[0] = TOKEN;

        prices[0] = 1;
        vm.prank(validators[0]);
        oracle.submitPriceBatch(tokens, prices);
        prices[0] = PRICE_100;
        for (uint256 i = 1; i < validators.length; ++i) {
            vm.prank(validators[i]);
            oracle.submitPriceBatch(tokens, prices);
        }
        assertEq(oracle.latestConsensusPrice(TOKEN), PRICE_100);
        assertEq(oracle.anchorPrice(TOKEN), PRICE_100);
    }

    function test_hourlyCumulativeLimitUnchanged() public {
        // Build a fresh chain of sub-breaker (+9%) rounds inside one hour.
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);

        vm.warp(t0 + 60);
        _finalize(PRICE_1090);
        assertEq(oracle.anchorPrice(TOKEN), PRICE_1000);

        vm.warp(t0 + 120);
        _finalize(PRICE_1188);
        assertEq(oracle.anchorPrice(TOKEN), PRICE_1000);

        // 1290 is +8.6% from 1188 (under the 10% single-round breaker) but
        // +29% from the 1000 anchor inside the hour -> cumulative limit trips.
        vm.warp(t0 + 180);
        _firstSubmissionReverts(
            validators[0],
            PRICE_1290,
            abi.encodeWithSelector(
                bytes4(keccak256("CumulativeDeviationExceeded(address,uint256)")),
                TOKEN,
                2900
            )
        );
    }

    function test_isStaleMatchesBreakerFreshness() public {
        _finalize(PRICE_1000);
        uint256 t0 = oracle.lastUpdateTimestamp(TOKEN);
        assertTrue(!oracle.isStale(TOKEN));
        vm.warp(t0 + STALENESS);
        assertTrue(!oracle.isStale(TOKEN));
        vm.warp(t0 + STALENESS + 1);
        assertTrue(oracle.isStale(TOKEN));
    }

    function assertEq(uint256 a, uint256 b) private pure {
        require(a == b, "assertEq uint");
    }

    function assertTrue(bool condition) private pure {
        require(condition, "assertTrue");
    }
}
