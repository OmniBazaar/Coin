// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title IPreFundedTrancheFactory
 * @author OmniBazaar Team
 * @notice Deploys immutable PreFundedTranche contracts.
 * @dev Split into its own file so the tranche can reference the factory without
 *      a circular import. `fundingMode` is encoded as a uint8 to keep the
 *      interface independent of the tranche's enum type.
 */
interface IPreFundedTrancheFactory {
    /**
     * @notice Deploy a new tranche. Permissionless; funding remains restricted
     *         to `allowedFunder` inside the tranche.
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
    ) external returns (address tranche);
}
