import { DataAccess } from '../../database/DataAccess';
import { Account } from '../../interfaces/Account';
import { Order } from '../../interfaces/Order';
import { Quote } from '../../interfaces/Quote';
import { Trade } from '../../interfaces/Trade';
import { TradeHistory } from '../../interfaces/TradeHistory';
import { DateUtils } from '../../utils/DateUtils';
import { RoundUtil } from '../../utils/RoundUtil';
import { RollupPeriod } from '../../utils/RollupUtils';
import { TradeRollup } from '../Trade/TradeRollup';
import { RepairOneOpenTrade } from './RepairOneOpenTrade';

export interface TradeRebuildChange {
  AccountID: number;
  TradeID: number;
  Symbol: string;
  Closed: boolean;
  TradeChanged: boolean;
  /** True when the trade's total gain changes, as opposed to only its supporting fields. */
  TotalGainChanged: boolean;
  TotalGainBefore: number | null;
  TotalGainAfter: number | null;
  RealizedGainBefore: number | null;
  RealizedGainAfter: number | null;
  HistoryRows: number;
  HistoryRowsChanged: number;
  /** Sum of the absolute change in PeriodGain across the trade's daily history rows. */
  DailyPeriodGainShift: number;
}

export interface TradeRebuildSkip {
  AccountID: number;
  TradeID: number;
  Symbol: string;
  Reason: string;
}

export interface TradeRebuildReport {
  Applied: boolean;
  TradesExamined: number;
  TradesChanged: number;
  TradesWithTotalGainChanged: number;
  HistoryRowsExamined: number;
  HistoryRowsChanged: number;
  Changes: TradeRebuildChange[];
  Skipped: TradeRebuildSkip[];
}

interface RebuiltTrade {
  trade: Trade;
  tradeChanged: boolean;
  history: TradeHistory[];
  change: TradeRebuildChange;
}

/**
 * One-off maintenance: restate trades and their history from the orders that make them up.
 *
 * Trades are normally only recalculated when a new order arrives, and trade history is only ever
 * written for the current period. When orders are corrected after the fact (a re-priced adjustment
 * order, a split restated across earlier orders) or the gain calculation itself changes, neither
 * picks up the correction. This replays every trade from its orders: the Trades row is recalculated,
 * and each existing TradeHistory row is recalculated from the orders that were part of the trade at
 * that period end and the price that was recorded for it at the time.
 *
 * Adjustment orders created by the open trade repair have historically been stamped with the time of
 * the order before them rather than the time they were created. Replaying those by execution time
 * would put their shares into history before they were known, so they are replayed from the time
 * they were recorded instead: no earlier than the latest broker order imported before them.
 */
export class TradeHistoryRebuild {

  private static readonly AMOUNT_TOLERANCE = 0.005;
  private static readonly PCT_TOLERANCE = 0.00005;
  private static readonly FLOAT_EPSILON = 1e-9;
  private static readonly PCT_LIMIT = 9999.9999;
  private static readonly SPLIT_RATIO_TOLERANCE = 0.01;
  private static readonly MAX_SPLIT_RATIO = 50;
  /** Prices are stored to four decimals, so amounts derived from them drift by this much per share. */
  private static readonly AMOUNT_TOLERANCE_PER_SHARE = 0.0001;

  /**
   * Rebuild trades and trade history for one account, or for every open account.
   * Nothing is written unless `apply` is true; the returned report describes what would change.
   */
  public static async Rebuild(apply: boolean, accountId: number | null = null): Promise<TradeRebuildReport> {
    const report: TradeRebuildReport = {
      Applied: apply,
      TradesExamined: 0,
      TradesChanged: 0,
      TradesWithTotalGainChanged: 0,
      HistoryRowsExamined: 0,
      HistoryRowsChanged: 0,
      Changes: [],
      Skipped: []
    };

    const importTimeline = this.buildImportTimeline(await DataAccess.GetBrokerOrderImportTimeline());
    const accounts = (await DataAccess.GetAccounts()).filter(a => accountId == null || a.AccountID === accountId);
    for (const account of accounts) {
      const trades = await DataAccess.GetAllTrades(account);
      console.log(`Rebuilding ${trades.length} trades for account ${account.Name} (${account.AccountID})...`);

      for (const trade of trades) {
        report.TradesExamined++;
        const orders = await DataAccess.GetOrdersForTrade(account, trade);
        const storedHistory = await DataAccess.GetTradeHistoryForTrade(account.AccountID!, trade.TradeID!);
        report.HistoryRowsExamined += storedHistory.length;

        let rebuilt: RebuiltTrade;
        try {
          rebuilt = this.RebuildTrade(account, trade, orders, storedHistory, this.recordedTimes(orders, importTimeline));
        } catch (error) {
          report.Skipped.push({
            AccountID: account.AccountID!,
            TradeID: trade.TradeID!,
            Symbol: trade.Symbol,
            Reason: error instanceof Error ? error.message : String(error)
          });
          continue;
        }

        if (!rebuilt.tradeChanged && rebuilt.history.length === 0) {
          continue;
        }
        report.Changes.push(rebuilt.change);
        report.HistoryRowsChanged += rebuilt.history.length;
        if (rebuilt.tradeChanged) {
          report.TradesChanged++;
        }
        if (rebuilt.change.TotalGainChanged) {
          report.TradesWithTotalGainChanged++;
        }

        if (apply) {
          if (rebuilt.tradeChanged) {
            await DataAccess.TradeUpdate(account, rebuilt.trade);
          }
          for (const history of rebuilt.history) {
            await DataAccess.UpsertTradeHistory(history);
          }
        }
      }
    }

    return report;
  }

  /**
   * Restate one trade and its history from its orders. Makes no database calls.
   * Returns the restated trade and only those history rows that differ from what is stored.
   * Throws when the trade cannot be replayed safely; the caller reports it as skipped.
   *
   * @param recordedTimes - by OrderID, when an order became part of the trade if that is later than
   *                        its execution time. Orders not listed are replayed at their execution time.
   */
  public static RebuildTrade(
    account: Account,
    trade: Trade,
    orders: Order[],
    storedHistory: TradeHistory[],
    recordedTimes: Map<number, Date> = new Map()
  ): RebuiltTrade {
    if (trade.TradeID == null) {
      throw new Error('Trade has no TradeID');
    }
    if (orders.length === 0) {
      throw new Error('Trade has no orders');
    }
    if (orders.some(o => o.IncompleteTrade)) {
      throw new Error('Trade has orders that are excluded from trade processing (IncompleteTrade)');
    }
    if (orders.some(o => o.Action.IsLongTrade() !== trade.LongTrade)) {
      throw new Error('Trade has orders in the opposite direction');
    }

    const currentQuote = trade.CurrentPrice != null ? this.createQuote(trade, trade.CurrentPrice, new Date()) : null;
    const restated = this.buildTradeFromOrders(account, orders, currentQuote);
    if (restated.Closed !== trade.Closed) {
      throw new Error(`Orders say the trade is ${restated.Closed ? 'closed' : 'open'} but it is stored as ${trade.Closed ? 'closed' : 'open'}; run a refresh first`);
    }
    const tradeChanged = this.tradeDiffers(trade, restated);

    const changedHistory: TradeHistory[] = [];
    let dailyPeriodGainShift = 0;
    const previousByPeriod = new Map<number, TradeHistory>();
    for (const stored of storedHistory) {
      const periodEnd = DateUtils.formatDateOnly(stored.PeriodEnd)!;
      const cutoff = DateUtils.GetEasternEndOfDayUTC(periodEnd);
      const ordersToDate = orders.filter(o =>
        ((o.OrderID != null ? recordedTimes.get(o.OrderID) : null) ?? o.ExecutedTime).getTime() <= cutoff.getTime());

      let rebuiltRow: TradeHistory = stored;
      const openQuantity = Math.abs(this.netQuantity(ordersToDate));
      const price = ordersToDate.length > 0 ? this.priceAtPeriodEnd(stored, openQuantity) : null;
      const canValue = RoundUtil.RoundNearZero(openQuantity) === 0 || (price != null && price > 0);
      if (ordersToDate.length > 0 && canValue) {
        const quote = price != null ? this.createQuote(trade, price, cutoff) : null;
        const tradeAtPeriodEnd = this.buildTradeFromOrders(account, ordersToDate, quote);
        rebuiltRow = TradeRollup.BuildHistory(
          tradeAtPeriodEnd,
          stored.RollupPeriod,
          stored.PeriodEnd,
          stored.TradeHistoryID,
          previousByPeriod.get(stored.RollupPeriod) ?? null
        );
        this.roundHistory(rebuiltRow);

        if (this.historyDiffers(stored, rebuiltRow, openQuantity)) {
          changedHistory.push(rebuiltRow);
          if (stored.RollupPeriod === RollupPeriod.Daily) {
            dailyPeriodGainShift += Math.abs((rebuiltRow.PeriodGain ?? 0) - (stored.PeriodGain ?? 0));
          }
        } else {
          rebuiltRow = stored;
        }
      }
      previousByPeriod.set(stored.RollupPeriod, rebuiltRow);
    }

    return {
      trade: restated,
      tradeChanged,
      history: changedHistory,
      change: {
        AccountID: trade.AccountID,
        TradeID: trade.TradeID,
        Symbol: trade.Symbol,
        Closed: trade.Closed,
        TradeChanged: tradeChanged,
        TotalGainChanged: this.differs(trade.TotalGain, restated.TotalGain, this.amountTolerance(restated.OpenQuantity)),
        TotalGainBefore: trade.TotalGain,
        TotalGainAfter: restated.TotalGain,
        RealizedGainBefore: trade.RealizedGain,
        RealizedGainAfter: restated.RealizedGain,
        HistoryRows: storedHistory.length,
        HistoryRowsChanged: changedHistory.length,
        DailyPeriodGainShift: RoundUtil.RoundForDB(dailyPeriodGainShift)!
      }
    };
  }

  /**
   * Build a trade from a chronological list of its orders: closed when they net to zero shares,
   * open otherwise. CurrentCost and CurrentValue are populated the same way they are stored.
   */
  private static buildTradeFromOrders(account: Account, orders: Order[], quote: Quote | null): Trade {
    const closed = RoundUtil.RoundNearZero(this.netQuantity(orders)) === 0;

    const trade = closed
      ? Trade.CreateClosedTradeFromOrders(orders, account, quote)
      : Trade.CreateOpenTradeFromOrders(orders, account, quote);

    trade.CurrentCost = RoundUtil.RoundForDB(Math.abs(trade.OpenQuantity) * trade.BreakEvenPrice);
    trade.CurrentValue = trade.CurrentPrice != null ? RoundUtil.RoundForDB(Math.abs(trade.OpenQuantity) * trade.CurrentPrice) : null;
    return trade;
  }

  private static netQuantity(orders: Order[]): number {
    let quantity = 0;
    for (const order of orders) {
      quantity += (order.Action.IsBuy() || order.Action.IsBuyToCover()) ? order.Quantity : -order.Quantity;
    }
    return quantity;
  }

  /**
   * The price to value the trade at for a stored history row, or null when none can be determined.
   * This is the price recorded at the time, restated into today's share units when the orders have
   * since been restated for a split (the recorded quantity then differs from the replayed quantity
   * by a whole-number ratio). Early history rows recorded the value of the position but not the
   * price, so for those the price is the recorded value spread over the replayed quantity.
   */
  private static priceAtPeriodEnd(stored: TradeHistory, replayedQuantity: number): number | null {
    const price = stored.CurrentPriceAtPeriodEnd;
    if (price == null) {
      if (stored.CurrentValue == null || RoundUtil.RoundNearZero(replayedQuantity) === 0) {
        return null;
      }
      return stored.CurrentValue / replayedQuantity;
    }
    if (stored.OpenQuantityAtPeriodEnd == null) {
      return price;
    }

    const recorded = Math.abs(stored.OpenQuantityAtPeriodEnd);
    if (RoundUtil.RoundNearZero(recorded) === 0 || RoundUtil.RoundNearZero(replayedQuantity) === 0) {
      return price;
    }

    const ratio = recorded / replayedQuantity;
    const n = Math.round(ratio >= 1 ? ratio : 1 / ratio);
    if (n < 2 || n > this.MAX_SPLIT_RATIO) {
      return price;
    }
    const factor = ratio >= 1 ? n : 1 / n;
    if (Math.abs(ratio - factor) > factor * this.SPLIT_RATIO_TOLERANCE) {
      return price;
    }
    return price * factor;
  }

  /**
   * Turn the broker order import timeline into, for each entry, the latest execution time among
   * all broker orders imported up to and including it.
   */
  private static buildImportTimeline(brokerOrders: { OrderID: number; ExecutedTime: Date }[]): { OrderID: number; LatestExecutedTime: number }[] {
    const timeline: { OrderID: number; LatestExecutedTime: number }[] = [];
    let latest = 0;
    for (const order of brokerOrders) {
      latest = Math.max(latest, order.ExecutedTime.getTime());
      timeline.push({ OrderID: order.OrderID, LatestExecutedTime: latest });
    }
    return timeline;
  }

  /**
   * For the repair adjustment orders in a trade, work out when each was recorded: no earlier than
   * the latest broker order that had been imported before it was created.
   */
  private static recordedTimes(orders: Order[], importTimeline: { OrderID: number; LatestExecutedTime: number }[]): Map<number, Date> {
    const recorded = new Map<number, Date>();
    for (const order of orders) {
      const comment = order.AdjustedComment ?? '';
      const isRepairOrder = comment.startsWith(RepairOneOpenTrade.REPAIR_ORDER_COMMENT_PREFIX)
        || comment.startsWith(RepairOneOpenTrade.MISSING_ORDER_COMMENT_PREFIX);
      if (order.OrderID == null || !order.ManuallyAdjusted || !isRepairOrder) {
        continue;
      }

      let low = 0;
      let high = importTimeline.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (importTimeline[mid].OrderID < order.OrderID) low = mid + 1; else high = mid;
      }
      const importedBefore = low > 0 ? importTimeline[low - 1].LatestExecutedTime : 0;
      if (importedBefore > order.ExecutedTime.getTime()) {
        recorded.set(order.OrderID, new Date(importedBefore));
      }
    }
    return recorded;
  }

  private static createQuote(trade: Trade, price: number, asOf: Date): Quote {
    return new Quote(0, trade.AccountID, trade.Symbol, price, asOf);
  }

  private static roundHistory(history: TradeHistory): void {
    history.PeriodGain = RoundUtil.RoundForDB(history.PeriodGain);
    history.TotalGain = RoundUtil.RoundForDB(history.TotalGain);
    history.PeriodGainPct = this.clampPct(history.PeriodGainPct);
    history.TotalGainPct = this.clampPct(history.TotalGainPct);
    history.CurrentValue = RoundUtil.RoundForDB(history.CurrentValue);
    history.CurrentCost = RoundUtil.RoundForDB(history.CurrentCost);
    history.CurrentPriceAtPeriodEnd = RoundUtil.RoundForDB(history.CurrentPriceAtPeriodEnd);
    history.OpenQuantityAtPeriodEnd = RoundUtil.RoundForDB(history.OpenQuantityAtPeriodEnd);
    history.BreakevenPriceAtPeriodEnd = RoundUtil.RoundForDB(history.BreakevenPriceAtPeriodEnd);
    history.RealizedGainAtPeriodEnd = RoundUtil.RoundForDB(history.RealizedGainAtPeriodEnd);
    history.UnrealizedGainAtPeriodEnd = RoundUtil.RoundForDB(history.UnrealizedGainAtPeriodEnd);
  }

  private static clampPct(value: number | null): number | null {
    const rounded = RoundUtil.RoundForDB(value);
    if (rounded == null) return null;
    return Math.max(-this.PCT_LIMIT, Math.min(this.PCT_LIMIT, rounded));
  }

  private static differs(a: number | null | undefined, b: number | null | undefined, tolerance: number): boolean {
    if (a == null && b == null) return false;
    if (a == null || b == null) return true;
    // Stored values are rounded to four decimals, so a difference of exactly the tolerance is rounding, but
    // floating point can make it a hair larger (41.4986 - 41.49855 > 0.00005). Allow for that.
    return Math.abs(a - b) > tolerance + this.FLOAT_EPSILON;
  }

  private static amountTolerance(quantity: number | null | undefined): number {
    return this.AMOUNT_TOLERANCE + Math.abs(quantity ?? 0) * this.AMOUNT_TOLERANCE_PER_SHARE;
  }

  private static tradeDiffers(stored: Trade, restated: Trade): boolean {
    const amount = this.amountTolerance(restated.OpenQuantity);
    return this.differs(stored.TotalGain, restated.TotalGain, amount)
      || this.differs(stored.RealizedGain, restated.RealizedGain, amount)
      || this.differs(stored.UnrealizedGain, restated.UnrealizedGain, amount)
      || this.differs(stored.LargestRisk, restated.LargestRisk, amount)
      || this.differs(stored.TotalFees, restated.TotalFees, amount)
      || this.differs(stored.CurrentCost, restated.CurrentCost, amount)
      || this.differs(stored.BreakEvenPrice, restated.BreakEvenPrice, this.PCT_TOLERANCE)
      || this.differs(stored.AvgEntryPrice, restated.AvgEntryPrice, this.PCT_TOLERANCE)
      || this.differs(stored.AvgExitPrice, restated.AvgExitPrice, this.PCT_TOLERANCE)
      || this.differs(stored.TotalGainPct, restated.TotalGainPct, this.PCT_TOLERANCE)
      || this.differs(Math.abs(stored.OpenQuantity), Math.abs(restated.OpenQuantity), this.PCT_TOLERANCE)
      || stored.TotalOrderCount !== restated.TotalOrderCount
      || stored.OpenDate.getTime() !== restated.OpenDate.getTime()
      || (stored.CloseDate?.getTime() ?? null) !== (restated.CloseDate?.getTime() ?? null);
  }

  private static historyDiffers(stored: TradeHistory, rebuilt: TradeHistory, openQuantity: number): boolean {
    const amount = this.amountTolerance(openQuantity);
    return this.differs(stored.PeriodGain, rebuilt.PeriodGain, amount * 2)
      || this.differs(stored.TotalGain, rebuilt.TotalGain, amount)
      || this.differs(stored.CurrentValue, rebuilt.CurrentValue, amount)
      || this.differs(stored.CurrentCost, rebuilt.CurrentCost, amount)
      || this.differs(stored.RealizedGainAtPeriodEnd, rebuilt.RealizedGainAtPeriodEnd, amount)
      || this.differs(stored.UnrealizedGainAtPeriodEnd, rebuilt.UnrealizedGainAtPeriodEnd, amount)
      || this.differs(stored.PeriodGainPct, rebuilt.PeriodGainPct, this.PCT_TOLERANCE)
      || this.differs(stored.TotalGainPct, rebuilt.TotalGainPct, this.PCT_TOLERANCE)
      || this.differs(stored.CurrentPriceAtPeriodEnd, rebuilt.CurrentPriceAtPeriodEnd, this.PCT_TOLERANCE)
      || this.differs(stored.OpenQuantityAtPeriodEnd, rebuilt.OpenQuantityAtPeriodEnd, this.PCT_TOLERANCE)
      || this.differs(stored.BreakevenPriceAtPeriodEnd, rebuilt.BreakevenPriceAtPeriodEnd, this.PCT_TOLERANCE);
  }
}
