// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PerpetualTypes} from "./PerpetualTypes.sol";

/**
 * @title PerpetualAccounting
 * @notice Accounting bodies for `PerpetualSettlement`, extracted so the money
 *         paths stay under the EIP-170 deployed-bytecode limit. Every function
 *         is `public` on purpose: the compiler emits a DELEGATECALL stub in
 *         the settlement contract instead of inlining the body, which is where
 *         the bytecode saving comes from. The functions operate directly on
 *         the settlement contract's storage via delegatecall.
 *
 * @dev Events are declared here AND in `PerpetualSettlement` so the
 *      settlement ABI carries them. A delegatecall emits from the settlement
 *      address with the same topic0, so off-chain consumers decode them with
 *      the settlement ABI exactly as before.
 */
library PerpetualAccounting {
    using SafeERC20 for IERC20;

    uint256 private constant BPS_DENOMINATOR = 10_000;
    uint256 private constant HEALTH_PRECISION = 10_000;

    event InsuranceContributed(uint256 amount, uint256 newBalance);
    event InsurancePayout(uint256 amount, uint256 newBalance);
    event InsuranceShortfall(bytes32 indexed positionId, uint256 shortfallAmount);
    event ProfitCapped(bytes32 indexed positionId, uint256 requested, uint256 credited);
    event TradingFeeCharged(address indexed trader, bytes32 indexed positionId, uint256 fee, bool isOpen);

    /// @dev Declared here so the freshness check can run inside the existing
    ///      recalculate loop without a second pass in the settlement. The
    ///      selector is identical to the settlement's error.
    error PriceStale(bytes32 market, uint256 timestamp);

    /**
     * @notice Recompute an account's margin, PnL, equity and health from the
     *         live marks.
     */
    function recalculate(
        mapping(address => PerpetualTypes.Account) storage accounts,
        mapping(address => bytes32[]) storage userPositions,
        mapping(bytes32 => PerpetualTypes.Position) storage positions,
        mapping(bytes32 => PerpetualTypes.MarkPrice) storage markPrices,
        address trader,
        uint256 maxPriceAge,
        bool requireFresh
    ) public {
        PerpetualTypes.Account storage account = accounts[trader];
        if (account.lastUpdated == 0) return;

        int256 totalUnrealizedPnL;
        uint256 totalUsedMargin;
        uint256 totalMaintenanceMargin;
        uint256 totalNotional;

        bytes32[] storage userPos = userPositions[trader];
        for (uint256 i = 0; i < userPos.length; i++) {
            PerpetualTypes.Position storage pos = positions[userPos[i]];
            if (pos.size == 0) continue;

            PerpetualTypes.MarkPrice storage mp = markPrices[pos.market];
            if (requireFresh && block.timestamp > mp.timestamp + maxPriceAge) {
                revert PriceStale(pos.market, mp.timestamp);
            }
            uint256 markPrice = mp.price > 0 ? mp.price : pos.entryPrice;

            int256 pnl = calculatePnL(pos.side, pos.size, pos.entryPrice, markPrice);
            // The fund can never pay more than this position's initial margin
            // (creditProfit's cap). Recognising unrealised profit above that
            // would let an unrealised winner post phantom margin for new
            // positions (audit 2026-12-14 HIGH-1).
            if (pnl > int256(pos.initialMargin)) {
                pnl = int256(pos.initialMargin);
            }
            pos.unrealizedPnL = pnl;
            totalUnrealizedPnL += pnl;
            totalUsedMargin += pos.initialMargin;
            totalMaintenanceMargin += pos.maintenanceMargin;
            totalNotional += pos.notionalValue;
        }

        account.unrealizedPnL = totalUnrealizedPnL;
        account.usedMargin = totalUsedMargin;
        account.maintenanceMarginRequired = totalMaintenanceMargin;
        account.totalNotional = totalNotional;

        int256 accountValueInt = int256(account.totalCollateral) + totalUnrealizedPnL;
        account.accountValue = accountValueInt >= 0 ? uint256(accountValueInt) : 0;

        if (totalMaintenanceMargin > 0) {
            account.healthFactor = (account.accountValue * HEALTH_PRECISION) / totalMaintenanceMargin;
        } else {
            account.healthFactor = type(uint256).max;
        }

        // New positions may be backed only by realised collateral, never by
        // unrealised profit — and an unrealised LOSS must still reduce the
        // backing. (audit 2026-12-14: HIGH-1 phantom profit margin; MEDIUM-2
        // newly-open position immediately below maintenance when the loss was
        // omitted.) Positive PnL is capped above at initialMargin for health
        // and liquidation; here only totalCollateral less any unrealised loss,
        // less the margin already used, is available for a new position.
        uint256 realizedBacking = account.totalCollateral;
        if (totalUnrealizedPnL < 0) {
            uint256 loss = uint256(-totalUnrealizedPnL);
            realizedBacking = realizedBacking > loss ? realizedBacking - loss : 0;
        }
        account.availableMargin = realizedBacking > totalUsedMargin
            ? realizedBacking - totalUsedMargin
            : 0;

        account.lastUpdated = block.timestamp;
    }

    /**
     * @notice Remove a position from the account and the user's list.
     * @return removedNotional The position's notional, for the OI ledger.
     * @return market The position's market, for the OI ledger.
     */
    function removePosition(
        mapping(address => PerpetualTypes.Account) storage accounts,
        mapping(address => bytes32[]) storage userPositions,
        mapping(bytes32 => PerpetualTypes.Position) storage positions,
        bytes32 positionId,
        address trader
    ) public returns (uint256 removedNotional, bytes32 market) {
        PerpetualTypes.Position storage position = positions[positionId];
        PerpetualTypes.Account storage account = accounts[trader];

        removedNotional = position.notionalValue;
        market = position.market;

        account.usedMargin -= position.initialMargin;
        account.maintenanceMarginRequired -= position.maintenanceMargin;
        account.totalNotional -= position.notionalValue;
        if (account.positionCount > 0) {
            account.positionCount--;
        }

        delete positions[positionId];

        bytes32[] storage userPos = userPositions[trader];
        for (uint256 i = 0; i < userPos.length; i++) {
            if (userPos[i] == positionId) {
                userPos[i] = userPos[userPos.length - 1];
                userPos.pop();
                break;
            }
        }
    }

    /**
     * @notice Credit a realised profit, capped by the insurance fund AND by
     *         the margin this position posted at open.
     * @dev The second cap is what makes the book safe against a hedge: a
     *      trader can hold a long and a short (in one account or two) and the
     *      loser's debit is capped at its own collateral. Capping the winner at
     *      the LIVE account balance is not enough: a trader can deposit after
     *      the outcome is known, raising the cap, then withdraw the deposit and
     *      the profit together (flood 2, G2-1.1). The cap must be a value fixed
     *      at open, so it is the position's own `initialMargin`. With it, the
     *      two legs net to zero when their margin matches and to a fair
     *      directional bet when it does not, and a post-open deposit buys
     *      nothing but a larger balance.
     * @param maxCredit The position margin fixed at open (the liquidated slice's
     *        share on the liquidation path).
     * @return credited The amount actually credited.
     */
    function creditProfit(
        PerpetualTypes.Account storage account,
        PerpetualTypes.InsuranceFundState storage fund,
        bytes32 positionId,
        uint256 requested,
        uint256 maxCredit
    ) public returns (uint256 credited) {
        credited = requested;
        uint256 available = fund.balance;
        uint256 cap = available < maxCredit ? available : maxCredit;
        if (credited > cap) {
            credited = cap;
            fund.totalProfitCapped += requested - credited;
            emit ProfitCapped(positionId, requested, credited);
        }
        if (credited > 0) {
            account.totalCollateral += credited;
            fund.balance = available - credited;
            fund.totalPayouts += credited;
            emit InsurancePayout(credited, fund.balance);
        }
    }

    /**
     * @notice Debit a realised loss, capped at the account's collateral.
     * @return paid The amount actually paid into the insurance fund.
     */
    function debitLoss(
        PerpetualTypes.Account storage account,
        PerpetualTypes.InsuranceFundState storage fund,
        bytes32 positionId,
        uint256 loss
    ) public returns (uint256 paid) {
        uint256 collateral = account.totalCollateral;
        paid = loss > collateral ? collateral : loss;
        if (paid > 0) {
            account.totalCollateral = collateral - paid;
            fund.balance += paid;
            emit InsuranceContributed(paid, fund.balance);
        }
        if (loss > paid) {
            // Count the uncovered AMOUNT, not the event (G2-1.2).
            fund.shortfallsCovered += loss - paid;
            emit InsuranceShortfall(positionId, loss - paid);
        }
    }

    /**
     * @notice Charge a per-market taker fee into the insurance fund.
     * @return paid The fee actually charged (capped at collateral).
     */
    function chargeFee(
        PerpetualTypes.Account storage account,
        PerpetualTypes.InsuranceFundState storage fund,
        address trader,
        bytes32 positionId,
        uint256 fee,
        bool isOpen
    ) public returns (uint256 paid) {
        uint256 collateral = account.totalCollateral;
        paid = fee > collateral ? collateral : fee;
        if (paid == 0) return 0;
        account.totalCollateral = collateral - paid;
        fund.balance += paid;
        fund.totalContributions += paid;
        emit TradingFeeCharged(trader, positionId, paid, isOpen);
    }

    /**
     * @notice Apply a finalized liquidation snapshot: reduce/remove the
     *         position, settle realised PnL against the fund, charge the
     *         insurance fee and pay the liquidator reward from collateral.
     */
    function applyLiquidation(
        mapping(address => PerpetualTypes.Account) storage accounts,
        mapping(address => bytes32[]) storage userPositions,
        mapping(bytes32 => PerpetualTypes.Position) storage positions,
        mapping(bytes32 => PerpetualTypes.MarkPrice) storage markPrices,
        mapping(bytes32 => uint256) storage openInterest,
        PerpetualTypes.InsuranceFundState storage fund,
        IERC20 collateralToken,
        bytes32 positionId,
        PerpetualTypes.ProvisionalLiquidation storage liq
    ) public returns (uint256 removedOpenInterest, uint256 credited, uint256 debited) {
        PerpetualTypes.Position storage position = positions[positionId];
        address trader = position.trader;
        PerpetualTypes.Account storage account = accounts[trader];
        bytes32 market = position.market;

        // Capture the open-time margin before the position is scaled or, on
        // the full-liquidation path, deleted by removePosition. The credit cap
        // is the liquidated slice's share of that margin (audit 2026-12-14:
        // reading position.initialMargin after deletion/scale capped full
        // profits to zero and used the remaining margin on partial slices).
        uint256 oldSize = position.size;
        uint256 oldInitialMargin = position.initialMargin;
        uint256 marginToCredit = oldSize > 0
            ? (oldInitialMargin * liq.liquidatedSize) / oldSize
            : 0;

        uint256 remainingSize = liq.remainingSize;
        uint256 markPrice = liq.markPrice;

        if (remainingSize > 0) {
            uint256 oldNotional = position.notionalValue;
            // Token-denominated notional equals size exactly; scale margins
            // from the full-precision size ratio instead of an intermediate
            // 1-bps ratio (audit 2026-12-14 LOW-2).
            position.size = remainingSize;
            position.notionalValue = remainingSize;
            position.initialMargin = (oldInitialMargin * remainingSize) / oldSize;
            position.maintenanceMargin = (position.maintenanceMargin * remainingSize) / oldSize;
            position.lastUpdated = block.timestamp;
            position.unrealizedPnL = calculatePnL(
                position.side, remainingSize, position.entryPrice, markPrice
            );
            removedOpenInterest = oldNotional - remainingSize;
            openInterest[market] -= removedOpenInterest;
        } else {
            (uint256 removedNotional, bytes32 removedMarket) = removePosition(
                accounts, userPositions, positions, positionId, trader
            );
            if (removedNotional > 0) {
                removedOpenInterest = removedNotional;
                openInterest[removedMarket] -= removedNotional;
            }
        }

        if (liq.realizedPnl >= 0) {
            credited = creditProfit(
                account,
                fund,
                positionId,
                uint256(liq.realizedPnl),
                marginToCredit
            );
        } else {
            debited = debitLoss(account, fund, positionId, uint256(-liq.realizedPnl));
        }

        // Pay the liquidator BEFORE the insurance fee. The residual collateral
        // at the liquidation trigger is a fraction of the insurance fee, so
        // charging the fee first always consumed it and paid the keeper zero
        // (red-team F-2.8 / F-7.4). Reward first gives the keeper whatever
        // equity is left; the fund takes the remainder.
        uint256 reward = liq.reward;
        if (reward > 0) {
            uint256 paid = reward > account.totalCollateral ? account.totalCollateral : reward;
            if (paid > 0) {
                account.totalCollateral -= paid;
                debited += paid;
                collateralToken.safeTransfer(liq.liquidator, paid);
            }
        }

        uint256 fee = liq.insuranceFee;
        if (fee > 0) {
            uint256 paid = fee > account.totalCollateral ? account.totalCollateral : fee;
            if (paid > 0) {
                account.totalCollateral -= paid;
                debited += paid;
                fund.balance += paid;
                fund.totalContributions += paid;
                emit InsuranceContributed(paid, fund.balance);
            }
        }

        recalculate(accounts, userPositions, positions, markPrices, trader, 0, false);
    }

    /// @dev Pure PnL in COLLATERAL TOKEN base units, kept here so the
    ///      recalculate loop and the settlement contract share one
    ///      implementation.
    ///
    ///      The USD P&L of a position of `size` XOM is
    ///          size * (exitPrice - entryPrice) / 1e18   (long),
    ///      with prices in USD per XOM (18 decimals). Because the contract
    ///      settles every balance in XOM tokens, that USD amount is converted
    ///      at the exit mark price (1 XOM = exitPrice USD):
    ///          PnL_XOM = PnL_USD * 1e18 / exitPrice
    ///                  = size * (exitPrice - entryPrice) / exitPrice.
    ///      Both the realised P&L paths and {recalculate} therefore compare
    ///      token base units with token base units (collateral, margin, fund).
    function calculatePnL(uint8 side, uint256 size, uint256 entryPrice, uint256 exitPrice)
        public
        pure
        returns (int256)
    {
        if (exitPrice == entryPrice || exitPrice == 0) return 0;
        int256 delta = side == 0
            ? int256(exitPrice) - int256(entryPrice)
            : int256(entryPrice) - int256(exitPrice);
        return (int256(size) * delta) / int256(exitPrice);
    }

    /// @dev Partial-liquidation ratio for an account health factor.
    function partialLiquidationRatio(uint256 healthFactor) public pure returns (uint256) {
        uint256 ratio = BPS_DENOMINATOR - ((healthFactor * BPS_DENOMINATOR) / 15_000);
        if (ratio < 2000) return 2000;
        if (ratio > 8000) return 8000;
        return ratio;
    }
}
