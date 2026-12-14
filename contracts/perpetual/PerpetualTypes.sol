// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title PerpetualTypes
 * @notice Shared value types for `PerpetualSettlement` and its accounting
 *         library. The public getters in `PerpetualSettlement` return these
 *         structs, so the ABI tuple layout is unchanged.
 */
library PerpetualTypes {
    /// @dev Collateral, margin, notional, PnL and health values are all in
    ///      collateral-token base units (XOM, 18 decimals).
    struct Account {
        uint256 totalCollateral;
        uint256 usedMargin;
        uint256 availableMargin;
        int256 unrealizedPnL;
        uint256 accountValue;
        uint256 maintenanceMarginRequired;
        uint256 healthFactor;
        uint256 totalNotional;
        uint256 positionCount;
        uint256 lastUpdated;
    }

    /// @dev size, notionalValue and margins are collateral-token base units
    ///      (XOM). entryPrice is USD per XOM (18 decimals).
    struct Position {
        bytes32 market;
        address trader;
        uint8 side;
        uint256 size;
        uint256 entryPrice;
        uint256 leverage;
        uint256 notionalValue;
        uint256 initialMargin;
        uint256 maintenanceMargin;
        int256 unrealizedPnL;
        uint256 openedAt;
        uint256 lastUpdated;
    }

    struct MarkPrice {
        uint256 price;
        uint256 timestamp;
        uint256 oracleRound;
    }

    struct InsuranceFundState {
        uint256 balance;
        uint256 totalContributions;
        uint256 totalPayouts;
        uint256 shortfallsCovered;
        uint256 totalProfitCapped;
    }

    struct ProvisionalLiquidation {
        bytes32 positionId;
        address liquidator;
        bytes32 market;
        uint256 markPrice;
        uint256 markRound;
        uint256 bond;
        uint256 raisedAt;
        uint256 liquidatedSize;
        uint256 remainingSize;
        uint256 reward;
        uint256 insuranceFee;
        int256 realizedPnl;
        bool finalized;
        bool reversed;
        uint256 pausedAccumAtRaise;
        uint256 windowAtRaise;
        bool cancelled;
    }
}
