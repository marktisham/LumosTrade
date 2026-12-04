import { TradeHistoryRebuild } from '../processor/repair/TradeHistoryRebuild';
import { TradeRollup } from '../processor/Trade/TradeRollup';
import { Order } from '../interfaces/Order';
import { Trade } from '../interfaces/Trade';
import { TradeHistory } from '../interfaces/TradeHistory';
import { Quote } from '../interfaces/Quote';
import { OrderActionBuy, OrderActionSell } from '../interfaces/OrderAction';
import { RollupPeriod } from '../utils/RollupUtils';

const SYMBOL = 'AAPL';
const ACCOUNT_ID = 42;
const TRADE_ID = 7;
const mockAccount = () => ({ AccountID: ACCOUNT_ID, Name: 'Test' } as any);

let nextOrderId = 100;
const buy = (qty: number, price: number, time: string): Order =>
  new Order(nextOrderId, 1, SYMBOL, new Date(time), new OrderActionBuy(), qty, price, qty * price, 0, null, nextOrderId++, TRADE_ID);
const sell = (qty: number, price: number, time: string): Order =>
  new Order(nextOrderId, 1, SYMBOL, new Date(time), new OrderActionSell(), qty, price, qty * price, 0, null, nextOrderId++, TRADE_ID);

// A trade as it is stored: built from its orders, then given cost and value the way the database does.
const storedTrade = (orders: Order[], price: number | null, closed: boolean): Trade => {
  const quote = price != null ? new Quote(0, ACCOUNT_ID, SYMBOL, price, new Date()) : null;
  const trade = closed
    ? Trade.CreateClosedTradeFromOrders(orders, mockAccount(), quote)
    : Trade.CreateOpenTradeFromOrders(orders, mockAccount(), quote);
  trade.CurrentCost = Math.abs(trade.OpenQuantity) * trade.BreakEvenPrice;
  trade.CurrentValue = price != null ? Math.abs(trade.OpenQuantity) * price : null;
  return trade;
};

let nextHistoryId = 1;
const dailyRow = (periodEnd: string, values: Partial<TradeHistory>): TradeHistory => {
  const row = new TradeHistory(nextHistoryId++, ACCOUNT_ID, TRADE_ID, RollupPeriod.Daily, new Date(periodEnd + 'T00:00:00Z'));
  return Object.assign(row, values);
};

describe('TradeRollup.BuildHistory', () => {

  it('should measure the period gain from the previous record', () => {
    const trade = storedTrade([buy(10, 100, '2026-01-05T15:00:00Z')], 120, false);
    const previous = dailyRow('2026-01-05', { TotalGain: 50, CurrentValue: 1050 });

    const history = TradeRollup.BuildHistory(trade, RollupPeriod.Daily, new Date('2026-01-07T00:00:00Z'), null, previous);

    expect(history.TotalGain).toBe(200);
    expect(history.PeriodGain).toBe(150);
    expect(history.PeriodGainPct).toBeCloseTo(150 / 1050, 8);
    expect(history.TotalGainPct).toBeCloseTo(0.2, 8);
    expect(history.CurrentCost).toBe(1000);
    expect(history.CurrentValue).toBe(1200);
    expect(history.OpenQuantityAtPeriodEnd).toBe(10);
  });

  it('should treat the whole gain as the period gain when there is no earlier record', () => {
    const trade = storedTrade([buy(10, 100, '2026-01-05T15:00:00Z')], 120, false);
    const history = TradeRollup.BuildHistory(trade, RollupPeriod.Daily, new Date('2026-01-05T00:00:00Z'), null, null);
    expect(history.PeriodGain).toBe(200);
    expect(history.PeriodGainPct).toBe(0);
  });

  it('should clear the open position fields for a closed trade', () => {
    const trade = storedTrade([buy(10, 100, '2026-01-05T15:00:00Z'), sell(10, 130, '2026-01-06T15:00:00Z')], 130, true);
    const history = TradeRollup.BuildHistory(trade, RollupPeriod.Daily, new Date('2026-01-06T00:00:00Z'), null, null);
    expect(history.TotalGain).toBe(300);
    expect(history.RealizedGainAtPeriodEnd).toBe(300);
    expect(history.OpenQuantityAtPeriodEnd).toBeNull();
    expect(history.BreakevenPriceAtPeriodEnd).toBeNull();
    expect(history.CurrentValue).toBe(0);
  });

});

describe('TradeHistoryRebuild.RebuildTrade', () => {

  it('should leave a consistent trade and its history alone', () => {
    const orders = [buy(10, 100, '2026-01-05T15:00:00Z')];
    const trade = storedTrade(orders, 120, false);
    const history = [
      dailyRow('2026-01-05', { PeriodGain: 100, PeriodGainPct: 0, TotalGain: 100, TotalGainPct: 0.1, CurrentValue: 1100, CurrentCost: 1000, CurrentPriceAtPeriodEnd: 110, OpenQuantityAtPeriodEnd: 10, BreakevenPriceAtPeriodEnd: 100, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: 100 }),
      dailyRow('2026-01-06', { PeriodGain: 100, PeriodGainPct: 0.0909, TotalGain: 200, TotalGainPct: 0.2, CurrentValue: 1200, CurrentCost: 1000, CurrentPriceAtPeriodEnd: 120, OpenQuantityAtPeriodEnd: 10, BreakevenPriceAtPeriodEnd: 100, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: 200 })
    ];

    const rebuilt = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(rebuilt.tradeChanged).toBe(false);
    expect(rebuilt.history).toHaveLength(0);
  });

  it('should not count rounding to the stored four decimals as a change', () => {
    const orders = [buy(2, 41.4, '2026-01-05T15:00:00Z'), sell(1, 41.4971, '2026-01-06T15:00:00Z'), sell(1, 41.5, '2026-01-07T15:00:00Z')];
    const trade = storedTrade(orders, null, true);
    expect(trade.AvgExitPrice).toBeCloseTo(41.49855, 8);
    trade.AvgExitPrice = 41.4986; // as stored

    const rebuilt = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, []);

    expect(rebuilt.tradeChanged).toBe(false);
  });

  it('should remove a realized gain that was counted twice while the trade was open', () => {
    // Bought 20 @ 100, sold 10 @ 125 on day two: realized 250, 10 shares left with a break-even of 75.
    const orders = [buy(20, 100, '2026-01-05T15:00:00Z'), sell(10, 125, '2026-01-06T15:00:00Z')];
    const trade = storedTrade(orders, 120, false);
    trade.UnrealizedGain = 450;   // 10 * (120 - 75): measured from the break-even price
    trade.TotalGain = 700;        // ...plus the realized 250 again
    const history = [
      dailyRow('2026-01-05', { PeriodGain: 200, PeriodGainPct: 0, TotalGain: 200, TotalGainPct: 0.1, CurrentValue: 2200, CurrentCost: 2000, CurrentPriceAtPeriodEnd: 110, OpenQuantityAtPeriodEnd: 20, BreakevenPriceAtPeriodEnd: 100, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: 200 }),
      dailyRow('2026-01-06', { PeriodGain: 500, PeriodGainPct: 0.2273, TotalGain: 700, TotalGainPct: 0.9333, CurrentValue: 1200, CurrentCost: 750, CurrentPriceAtPeriodEnd: 120, OpenQuantityAtPeriodEnd: 10, BreakevenPriceAtPeriodEnd: 75, RealizedGainAtPeriodEnd: 250, UnrealizedGainAtPeriodEnd: 450 })
    ];

    const rebuilt = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(rebuilt.tradeChanged).toBe(true);
    expect(rebuilt.trade.TotalGain).toBe(450);
    expect(rebuilt.trade.UnrealizedGain).toBe(200);
    expect(rebuilt.history).toHaveLength(1);
    const dayTwo = rebuilt.history[0];
    expect(dayTwo.TradeHistoryID).toBe(history[1].TradeHistoryID);
    expect(dayTwo.TotalGain).toBe(450);
    expect(dayTwo.UnrealizedGainAtPeriodEnd).toBe(200);
    expect(dayTwo.RealizedGainAtPeriodEnd).toBe(250);
    expect(dayTwo.PeriodGain).toBe(250);
    expect(rebuilt.change.DailyPeriodGainShift).toBe(250);
  });

  it('should carry a correction forward through the period gains of later rows', () => {
    // The opening order was stored at 150 when the history was written and has since been corrected to 100.
    const orders = [buy(10, 100, '2026-01-05T15:00:00Z')];
    const trade = storedTrade([buy(10, 150, '2026-01-05T15:00:00Z')], 120, false);
    const history = [
      dailyRow('2026-01-05', { PeriodGain: -400, PeriodGainPct: 0, TotalGain: -400, TotalGainPct: -0.2667, CurrentValue: 1100, CurrentCost: 1500, CurrentPriceAtPeriodEnd: 110, OpenQuantityAtPeriodEnd: 10, BreakevenPriceAtPeriodEnd: 150, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: -400 }),
      dailyRow('2026-01-06', { PeriodGain: 100, PeriodGainPct: 0.0909, TotalGain: -300, TotalGainPct: -0.2, CurrentValue: 1200, CurrentCost: 1500, CurrentPriceAtPeriodEnd: 120, OpenQuantityAtPeriodEnd: 10, BreakevenPriceAtPeriodEnd: 150, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: -300 })
    ];

    const rebuilt = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(rebuilt.trade.TotalGain).toBe(200);
    expect(rebuilt.history.map(h => h.TotalGain)).toEqual([100, 200]);
    expect(rebuilt.history.map(h => h.PeriodGain)).toEqual([100, 100]);
    expect(rebuilt.history.map(h => h.CurrentCost)).toEqual([1000, 1000]);
  });

  it('should only use the orders executed by each period end', () => {
    const orders = [buy(10, 100, '2026-01-05T15:00:00Z'), sell(10, 130, '2026-01-07T15:00:00Z')];
    const trade = storedTrade(orders, 130, true);
    const history = [
      dailyRow('2026-01-06', { PeriodGain: 0, PeriodGainPct: 0, TotalGain: 0, TotalGainPct: 0, CurrentValue: 0, CurrentCost: 0, CurrentPriceAtPeriodEnd: 120, OpenQuantityAtPeriodEnd: 10, BreakevenPriceAtPeriodEnd: 100, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: 0 }),
      dailyRow('2026-01-07', { PeriodGain: 0, PeriodGainPct: 0, TotalGain: 0, TotalGainPct: 0, CurrentValue: 0, CurrentCost: 0, CurrentPriceAtPeriodEnd: 130, OpenQuantityAtPeriodEnd: null, BreakevenPriceAtPeriodEnd: null, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: null })
    ];

    const rebuilt = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(rebuilt.tradeChanged).toBe(false);
    const [open, closed] = rebuilt.history;
    expect(open.TotalGain).toBe(200);
    expect(open.OpenQuantityAtPeriodEnd).toBe(10);
    expect(open.CurrentValue).toBe(1200);
    expect(closed.TotalGain).toBe(300);
    expect(closed.PeriodGain).toBe(100);
    expect(closed.RealizedGainAtPeriodEnd).toBe(300);
    expect(closed.OpenQuantityAtPeriodEnd).toBeNull();
  });

  it('should restate a recorded price when the orders were later restated for a split', () => {
    // History recorded 30 shares at 10 before a 1:3 reverse split; the orders now read 10 shares at 30.
    const orders = [buy(10, 30, '2026-01-05T15:00:00Z')];
    const trade = storedTrade(orders, 36, false);
    const history = [
      dailyRow('2026-01-05', { PeriodGain: 30, PeriodGainPct: 0, TotalGain: 30, TotalGainPct: 0.1, CurrentValue: 330, CurrentCost: 300, CurrentPriceAtPeriodEnd: 11, OpenQuantityAtPeriodEnd: 30, BreakevenPriceAtPeriodEnd: 10, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: 30 })
    ];

    const rebuilt = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(rebuilt.history).toHaveLength(1);
    expect(rebuilt.history[0].TotalGain).toBe(30);
    expect(rebuilt.history[0].CurrentValue).toBe(330);
    expect(rebuilt.history[0].CurrentPriceAtPeriodEnd).toBe(33);
    expect(rebuilt.history[0].OpenQuantityAtPeriodEnd).toBe(10);
  });

  it('should replay an adjustment order from when it was recorded, not its execution time', () => {
    const first = buy(10, 100, '2026-01-05T15:00:00Z');
    const adjustment = buy(1, 110, '2026-01-05T15:00:00Z');
    adjustment.ManuallyAdjusted = true;
    const orders = [first, adjustment];
    const trade = storedTrade(orders, 120, false);
    trade.TradeID = TRADE_ID;
    const history = [
      dailyRow('2026-01-05', { TotalGain: 100, PeriodGain: 100, PeriodGainPct: 0, TotalGainPct: 0.1, CurrentValue: 1100, CurrentCost: 1000,
        CurrentPriceAtPeriodEnd: 110, OpenQuantityAtPeriodEnd: 10, BreakevenPriceAtPeriodEnd: 100, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: 100 })
    ];

    const backdated = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);
    expect(backdated.history).toHaveLength(1);
    expect(backdated.history[0].OpenQuantityAtPeriodEnd).toBe(11);

    const recordedTimes = new Map([[adjustment.OrderID!, new Date('2026-01-20T15:00:00Z')]]);
    const recorded = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history, recordedTimes);
    expect(recorded.history).toHaveLength(0);
  });

  it('should value a row that has no recorded price from its recorded value', () => {
    const orders = [buy(10, 100, '2026-01-05T15:00:00Z'), sell(4, 150, '2026-01-06T15:00:00Z')];
    const trade = storedTrade(orders, 120, false);
    trade.TradeID = TRADE_ID;
    const history = [
      dailyRow('2026-01-06', { TotalGain: 320, PeriodGain: 320, PeriodGainPct: 0, TotalGainPct: 0.8, CurrentValue: 720, CurrentCost: 400,
        CurrentPriceAtPeriodEnd: null, OpenQuantityAtPeriodEnd: null, BreakevenPriceAtPeriodEnd: null, RealizedGainAtPeriodEnd: null, UnrealizedGainAtPeriodEnd: null })
    ];

    const result = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(result.history).toHaveLength(1);
    const row = result.history[0];
    expect(row.CurrentPriceAtPeriodEnd).toBe(120);
    expect(row.OpenQuantityAtPeriodEnd).toBe(6);
    expect(row.RealizedGainAtPeriodEnd).toBe(200);
    expect(row.UnrealizedGainAtPeriodEnd).toBe(120);
    expect(row.TotalGain).toBe(320);
  });

  it('should leave a row alone when the open position cannot be valued', () => {
    const orders = [buy(10, 100, '2026-01-05T15:00:00Z')];
    const trade = storedTrade(orders, 120, false);
    trade.TradeID = TRADE_ID;
    const history = [
      dailyRow('2026-01-05', { TotalGain: 55, PeriodGain: 55, CurrentValue: 0, CurrentCost: 1000, CurrentPriceAtPeriodEnd: null })
    ];

    expect(TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history).history).toHaveLength(0);
  });

  it('should ignore differences that come from prices being stored to four decimals', () => {
    const orders = [buy(5000, 36.76123, '2026-01-05T15:00:00Z')];
    const trade = storedTrade(orders, 45.39, false);
    trade.TradeID = TRADE_ID;
    const cost = 5000 * 36.7612;
    const gain = 5000 * 45.39 - cost;
    const history = [
      dailyRow('2026-01-05', { TotalGain: gain, PeriodGain: gain, PeriodGainPct: 0, TotalGainPct: gain / cost, CurrentValue: 5000 * 45.39, CurrentCost: cost,
        CurrentPriceAtPeriodEnd: 45.39, OpenQuantityAtPeriodEnd: 5000, BreakevenPriceAtPeriodEnd: 36.7612, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: gain })
    ];

    const result = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(result.history).toHaveLength(0);
    expect(result.change.TotalGainChanged).toBe(false);
  });

  it('should keep the recorded price when the replayed position is closed to within rounding', () => {
    const orders = [buy(5260.9219, 38, '2026-01-05T15:00:00Z'), sell(5260.922, 43.66, '2026-01-06T15:00:00Z')];
    const trade = storedTrade(orders, 43.66, true);
    trade.TradeID = TRADE_ID;
    const history = [
      dailyRow('2026-01-06', { TotalGain: 100, PeriodGain: 100, CurrentValue: 229691.85, CurrentCost: 199915.03,
        CurrentPriceAtPeriodEnd: 43.66, OpenQuantityAtPeriodEnd: 5260.9219, BreakevenPriceAtPeriodEnd: 38, RealizedGainAtPeriodEnd: 0, UnrealizedGainAtPeriodEnd: 100 })
    ];

    const result = TradeHistoryRebuild.RebuildTrade(mockAccount(), trade, orders, history);

    expect(result.history).toHaveLength(1);
    expect(result.history[0].CurrentPriceAtPeriodEnd).toBe(43.66);
    expect(result.history[0].OpenQuantityAtPeriodEnd).toBeNull();
  });

  it('should refuse trades that cannot be replayed safely', () => {
    const orders = [buy(10, 100, '2026-01-05T15:00:00Z')];
    const openTrade = storedTrade(orders, 120, false);

    expect(() => TradeHistoryRebuild.RebuildTrade(mockAccount(), openTrade, [], [])).toThrow('no orders');

    const incomplete = buy(10, 100, '2026-01-05T15:00:00Z');
    incomplete.IncompleteTrade = true;
    expect(() => TradeHistoryRebuild.RebuildTrade(mockAccount(), openTrade, [incomplete], [])).toThrow('IncompleteTrade');

    const closedOrders = [buy(10, 100, '2026-01-05T15:00:00Z'), sell(10, 130, '2026-01-07T15:00:00Z')];
    expect(() => TradeHistoryRebuild.RebuildTrade(mockAccount(), openTrade, closedOrders, [])).toThrow('run a refresh first');
  });

});
