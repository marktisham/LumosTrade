import { DataAccess } from '../../database/DataAccess';
import { Account } from '../../interfaces/Account';
import { TradeHistory } from '../../interfaces/TradeHistory';
import { RollupPeriod, RollupPeriodCache, RollupUtils } from '../../utils/RollupUtils';
import { Trade } from '../../interfaces/Trade';
import { SimulationContext } from '../Simulator/SimulationContext';

export class TradeRollup {

  /**
   * Process the latest rollups for the current day or simulated date.
   */
  public static async Process(account: Account, simContext?: SimulationContext): Promise<void> {
    const accountId = account.AccountID;
    if (accountId == null) {
      throw new Error('Account.AccountID is required for trade rollup processing');
    }
    console.log(`Processing trade rollups for account ${account.Name} (${accountId})...`);

    // Build cache of current and previous rollup periods for all rollup types
    const periodCache = RollupUtils.BuildPeriodCache(simContext);

    // Get trades that are open, recently closed, or closed with history that no longer matches the trade
    const dailyPeriod = periodCache.get(RollupPeriod.Daily)!;
    const closedOnOrAfter = dailyPeriod.current[1]; // End of daily period (most recent business day)
    const trades = await DataAccess.GetTradesForRollup(account, closedOnOrAfter);
    console.log(`Found ${trades.length} trades that were open, closed after ${closedOnOrAfter}, or closed with stale history to process for account ${account.Name} (${accountId}).`);

    // Process each trade
    for (const trade of trades) {
      if (trade.TradeID == null) {
        throw new Error('Trade.TradeID is required for trade rollup processing');
      }

      // An open trade without a quote has no gain. Recording it as zero would show a loss of the whole gain
      // in this period and a matching gain in the next, so leave the period without a record instead.
      if (!trade.Closed && trade.TotalGain == null) {
        console.warn(`Skipping trade rollup for open trade ${trade.TradeID} (${trade.Symbol}) in account ${account.Name} (${accountId}): no current price.`);
        continue;
      }

      // Process each rollup period
      for (const period of [RollupPeriod.Daily, RollupPeriod.Weekly, RollupPeriod.Monthly]) {
        const cache = periodCache.get(period)!;
        await this.processTradeForPeriod(account, trade, period, cache);
      }
    }

    console.log(`Trade rollup processing complete for account ${account.Name} (${accountId}).`);
  }

  /**
   * Process a single trade for a specific rollup period.
   */
  private static async processTradeForPeriod(
    account: Account,
    trade: Trade,
    rollupPeriod: RollupPeriod,
    periodCache: RollupPeriodCache
  ): Promise<void> {
    const accountId = account.AccountID!;
    const tradeId = trade.TradeID!;
    const currentPeriodEnd = periodCache.current[1];

    const currentHistory = await DataAccess.GetTradeHistoryForPeriod(
      accountId,
      tradeId,
      rollupPeriod,
      currentPeriodEnd
    );

    // The period gain is measured from the most recent earlier record, which is not necessarily
    // the immediately preceding period: a period has no record when the rollup did not run in it.
    const previousHistory = await DataAccess.GetTradeHistoryBeforePeriod(
      accountId,
      tradeId,
      rollupPeriod,
      currentPeriodEnd
    );

    const history = this.BuildHistory(
      trade,
      rollupPeriod,
      new Date(currentPeriodEnd),
      currentHistory?.TradeHistoryID ?? null,
      previousHistory
    );

    await DataAccess.UpsertTradeHistory(history);
  }

  /**
   * Build the TradeHistory record for a trade as it stands at the end of a rollup period.
   *
   * @param trade - the trade, with CurrentCost and CurrentValue populated
   * @param previousHistory - the most recent earlier record for the same trade and rollup period, if any
   */
  public static BuildHistory(
    trade: Trade,
    rollupPeriod: RollupPeriod,
    periodEnd: Date,
    tradeHistoryId: number | null,
    previousHistory: TradeHistory | null
  ): TradeHistory {
    if (trade.TradeID == null) {
      throw new Error('Trade.TradeID is required to build trade history');
    }

    const totalGain = trade.TotalGain ?? 0;
    const currentCost = trade.CurrentCost ?? 0;
    const currentValue = trade.CurrentValue ?? 0;

    // Always recalc latest pct if we can to avoid bugs from cumulative drift.
    const totalGainPct = currentCost > 0 ? totalGain / currentCost : trade.TotalGainPct ?? 0;
    const periodGain = totalGain - (previousHistory?.TotalGain ?? 0);

    let periodGainPct = 0;
    if (previousHistory != null && previousHistory.CurrentValue != null && previousHistory.CurrentValue !== 0) {
      periodGainPct = periodGain / previousHistory.CurrentValue;
    }

    const isClosed = trade.Closed ?? false;

    return new TradeHistory(
      tradeHistoryId,
      trade.AccountID,
      trade.TradeID,
      rollupPeriod,
      periodEnd,
      periodGain,
      periodGainPct,
      totalGain,
      totalGainPct,
      currentValue,
      currentCost,
      trade.CurrentPrice ?? null,
      isClosed ? null : (trade.OpenQuantity ?? null),
      isClosed ? null : (trade.BreakEvenPrice ?? null),
      trade.RealizedGain ?? null,
      trade.UnrealizedGain ?? null
    );
  }
}
