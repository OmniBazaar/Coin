// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PreFundedTranche} from "./PreFundedTranche.sol";
import {IPreFundedTrancheFactory} from "./IPreFundedTrancheFactory.sol";

/**
 * @title PreFundedTrancheFactory
 * @author OmniBazaar Team
 * @notice Deploys immutable PreFundedTranche instances.
 * @dev A separate factory exists because a contract cannot `new` its own type
 *      (solc rejects the circular bytecode reference). The factory holds no
 *      funds and has no admin: it only deploys. Funding is restricted inside
 *      each tranche by its immutable `allowedFunder`.
 */
contract PreFundedTrancheFactory is IPreFundedTrancheFactory {
    /// @notice Emitted for every tranche this factory deploys.
    /// @param tranche Address of the new tranche.
    /// @param allowedFunder The only address allowed to fund it.
    /// @param fundingMode 0 = PERSONAL, 1 = OVERFLOW, 2 = ROLLOVER.
    /// @param targetAmount XOM that opens it.
    event TrancheCreated(
        address indexed tranche,
        address indexed allowedFunder,
        uint8 fundingMode,
        uint256 targetAmount
    );

    /**
     * @notice Deploy a new tranche with the supplied immutable parameters.
     * @param xom XOM token address.
     * @param lpToken LP token address.
     * @param fundingMode 0 = PERSONAL, 1 = OVERFLOW, 2 = ROLLOVER.
     * @param allowedFunder The only address allowed to fund the tranche.
     * @param targetAmount XOM that opens the tranche when reached.
     * @param accumulationEnd Latest time the tranche may open.
     * @param rewardDuration Stream length in seconds from open.
     * @param perWalletCapBps Per-wallet earnings cap in basis points.
     * @param eligibilityRoot Merkle root of eligible wallets; zero = open.
     * @param rollForwardBps Share of unallocated XOM rolled forward, bps.
     * @return tranche Address of the deployed tranche.
     */
    function create(
        address xom,
        address lpToken,
        uint8 fundingMode,
        address allowedFunder,
        uint256 targetAmount,
        uint256 accumulationEnd,
        uint256 rewardDuration,
        uint256 perWalletCapBps,
        bytes32 eligibilityRoot,
        uint256 rollForwardBps
    ) external returns (address tranche) {
        PreFundedTranche deployed = new PreFundedTranche(
            xom,
            lpToken,
            PreFundedTranche.FundingMode(fundingMode),
            allowedFunder,
            targetAmount,
            accumulationEnd,
            rewardDuration,
            perWalletCapBps,
            eligibilityRoot,
            rollForwardBps,
            address(this)
        );
        emit TrancheCreated(address(deployed), allowedFunder, fundingMode, targetAmount);
        return address(deployed);
    }
}
