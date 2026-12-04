import { RepairOneOpenTrade } from '../processor/repair/RepairOneOpenTrade';
import { TradeImport } from '../processor/Trade/TradeImport';
import { DataAccess } from '../database/DataAccess';
import { Order } from '../interfaces/Order';
import { Quote } from '../interfaces/Quote';
import { Trade } from '../interfaces/Trade';
import { OrderActionBuy, OrderActionSell, OrderActionSellShort } from '../interfaces/OrderAction';

const AAPL_SYMBOL = 'AAPL';
const MOCK_ACCOUNT_ID = 42;
const TRADE_ID = 7;
const mockAccount = () => ({ AccountID: MOCK_ACCOUNT_ID, Name: 'Test' } as any);
const mockQuote = (price: number) => new Quote(0, MOCK_ACCOUNT_ID, AAPL_SYMBOL, price, new Date());

// createDeltaOrder is private; access it directly to test the repair order without a database.
const createDeltaOrder = (orders: Order[], currentQty: number, targetQty: number, price: number, now: Date): Order =>
  (RepairOneOpenTrade as any).createDeltaOrder(orders, currentQty, targetQty, price, now);

// Matches the Orders query sort: ExecutedTime ASC, BrokerOrderID ASC (MySQL sorts NULL first).
const sortLikeDb = (orders: Order[]): Order[] =>
  [...orders].sort((a, b) =>
    (a.ExecutedTime.getTime() - b.ExecutedTime.getTime()) ||
    ((a.BrokerOrderID ?? -Infinity) - (b.BrokerOrderID ?? -Infinity)));

let nextOrderId = 100;
const buy = (qty: number, price: number, time: string, tradeId: number | null = TRADE_ID): Order =>
  new Order(nextOrderId, 1, AAPL_SYMBOL, new Date(time), new OrderActionBuy(), qty, price, qty * price, 0, null, nextOrderId++, tradeId);
const sell = (qty: number, price: number, time: string, tradeId: number | null = TRADE_ID): Order =>
  new Order(nextOrderId, 1, AAPL_SYMBOL, new Date(time), new OrderActionSell(), qty, price, qty * price, 0, null, nextOrderId++, tradeId);

const openTrade = (long: boolean = true): Trade => {
  const trade = Trade.FromTradeID(TRADE_ID);
  trade.AccountID = MOCK_ACCOUNT_ID;
  trade.Symbol = AAPL_SYMBOL;
  trade.LongTrade = long;
  return trade;
};

describe('RepairOneOpenTrade.createDeltaOrder', () => {

  it('should place the repair order after the last order when the last order is in the future', () => {
    const lastTime = new Date('2023-01-01T10:00:00Z');
    const existingOrder = buy(10, 10, '2023-01-01T10:00:00Z');
    const deltaOrder = createDeltaOrder([existingOrder], 10, 5, 10, new Date('2022-12-31T00:00:00Z'));
    expect(deltaOrder.ExecutedTime.getTime()).toBe(lastTime.getTime() + 1000);
    expect(deltaOrder.Action.IsSell()).toBe(true);
    expect(deltaOrder.Quantity).toBe(5);
  });

  it('should date the repair order at the time of the repair', () => {
    const now = new Date('2023-03-01T15:00:00Z');
    const deltaOrder = createDeltaOrder([buy(10, 10, '2023-01-01T10:00:00Z')], 10, 12, 11, now);
    expect(deltaOrder.ExecutedTime).toEqual(now);
    expect(deltaOrder.Action.IsBuy()).toBe(true);
    expect(deltaOrder.Quantity).toBe(2);
  });

  it('should price the repair order at the given market price', () => {
    const deltaOrder = createDeltaOrder([buy(152.233, 700, '2023-01-01T10:00:00Z')], 152.233, 153.032, 775.2, new Date('2023-03-01T15:00:00Z'));
    expect(deltaOrder.Quantity).toBe(0.799);
    expect(deltaOrder.ExecutedPrice).toBe(775.2);
    expect(deltaOrder.OrderAmount).toBeCloseTo(0.799 * 775.2, 4);
    expect(deltaOrder.ManuallyAdjusted).toBe(true);
  });

  it('should cover a short position with a buy to cover', () => {
    const shortOrder = new Order(1, 1, AAPL_SYMBOL, new Date('2023-01-01T10:00:00Z'), new OrderActionSellShort(), 10, 10, 100, 0, null, 100, TRADE_ID);
    const deltaOrder = createDeltaOrder([shortOrder], -10, 0, 9, new Date('2023-03-01T15:00:00Z'));
    expect(deltaOrder.Action.IsBuyToCover()).toBe(true);
    expect(deltaOrder.Quantity).toBe(10);
  });

  it('should produce a valid order sequence when reducing a single-order trade', async () => {
    const existingOrder = buy(10, 10, '2023-01-01T10:00:00Z');
    const deltaOrder = createDeltaOrder([existingOrder], 10, 5, 10, new Date('2023-03-01T15:00:00Z'));

    const orders = sortLikeDb([existingOrder, deltaOrder]);
    expect(orders[orders.length - 1]).toBe(deltaOrder);

    const { partialAtStart, completedTrades, partialAtEnd } = await TradeImport.ProcessTradesForSymbolTest(orders, true);
    expect(partialAtStart).toHaveLength(0);
    expect(completedTrades).toHaveLength(0);
    expect(partialAtEnd).toEqual([existingOrder, deltaOrder]);
  });

});

describe('RepairOneOpenTrade.detectSplit', () => {

  const detectSplit = (orders: Order[], currentQty: number, targetQty: number, brokerAvgCost: number | null) =>
    (RepairOneOpenTrade as any).detectSplit(orders, currentQty, targetQty, brokerAvgCost);

  it('should detect a forward split when the broker cost basis is unchanged', () => {
    const orders = [buy(100, 80, '2023-01-01T10:00:00Z')];
    expect(detectSplit(orders, 100, 200, 40)).toEqual({ factor: 2, label: '2:1' });
  });

  it('should detect a forward split when our quantity is slightly off', () => {
    const orders = [buy(2630.922, 77, '2023-01-01T10:00:00Z')];
    expect(detectSplit(orders, 2630.922, 5260.9219, 38.6)?.label).toBe('2:1');
  });

  it('should detect a reverse split', () => {
    const orders = [buy(12474, 27.2413, '2023-01-01T10:00:00Z')];
    const split = detectSplit(orders, 12474, 4158, 81.72);
    expect(split.label).toBe('1:3');
    expect(split.factor).toBeCloseTo(1 / 3, 10);
  });

  it('should detect a reverse split that paid cash for the leftover fraction', () => {
    const orders = [buy(10, 30, '2023-01-01T10:00:00Z')];
    expect(detectSplit(orders, 10, 3, 90)?.label).toBe('1:3');
  });

  it('should not treat a doubled position with a doubled cost basis as a split', () => {
    const orders = [buy(100, 80, '2023-01-01T10:00:00Z')];
    expect(detectSplit(orders, 100, 200, 80)).toBeNull();
  });

  it('should not treat a halved position with a halved cost basis as a reverse split', () => {
    const orders = [buy(100, 80, '2023-01-01T10:00:00Z')];
    expect(detectSplit(orders, 100, 50, 80)).toBeNull();
  });

  it('should not treat a small quantity difference as a split', () => {
    const orders = [buy(152.233, 700, '2023-01-01T10:00:00Z')];
    expect(detectSplit(orders, 152.233, 153.032, 700)).toBeNull();
  });

  it('should not detect a split without a broker cost basis or when the position is gone', () => {
    const orders = [buy(100, 80, '2023-01-01T10:00:00Z')];
    expect(detectSplit(orders, 100, 200, null)).toBeNull();
    expect(detectSplit(orders, 100, 0, null)).toBeNull();
  });

});

describe('RepairOneOpenTrade.Repair', () => {

  it('should not add another order when unassigned orders already overshoot the position', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockOrders([
      buy(2136, 0.2329, '2023-01-01T10:00:00Z'),
      sell(2136, 0.2329, '2023-01-01T10:00:01Z', null),
      sell(2136, 0.2329, '2023-01-01T10:00:01Z', null)
    ]);

    const repaired = await RepairOneOpenTrade.Repair(mockAccount(), openTrade(), 0, null, mockQuote(0.03));

    expect(repaired).toBe(false);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  let insertSpy: jest.SpyInstance;
  let updateOrderSpy: jest.SpyInstance;
  let upsertTradeSpy: jest.SpyInstance;

  const mockOrders = (orders: Order[]) =>
    jest.spyOn(DataAccess, 'GetOrdersForOpenTrade').mockResolvedValue(orders);

  beforeEach(() => {
    insertSpy = jest.spyOn(DataAccess, 'OrderInsert').mockResolvedValue();
    updateOrderSpy = jest.spyOn(DataAccess, 'UpdateOrder').mockResolvedValue();
    upsertTradeSpy = jest.spyOn(DataAccess, 'UpsertTrade').mockImplementation(async (_account, trade) => trade);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should price a small quantity difference at the quote, not at the broker cost basis', async () => {
    mockOrders([buy(152.233, 667, '2023-01-01T10:00:00Z')]);

    const repaired = await RepairOneOpenTrade.Repair(mockAccount(), openTrade(), 153.032, 658.82, mockQuote(775.2));

    expect(repaired).toBe(true);
    expect(insertSpy).toHaveBeenCalledTimes(1);
    const order: Order = insertSpy.mock.calls[0][1];
    expect(order.Action.IsBuy()).toBe(true);
    expect(order.Quantity).toBe(0.799);
    expect(order.ExecutedPrice).toBe(775.2);
    expect(updateOrderSpy).not.toHaveBeenCalled();
  });

  it('should fall back to the last broker order price when there is no quote', async () => {
    const adjusted = buy(1, 5000, '2023-01-03T10:00:00Z');
    adjusted.ManuallyAdjusted = true;
    mockOrders([buy(10, 100, '2023-01-01T10:00:00Z'), buy(10, 110, '2023-01-02T10:00:00Z'), adjusted]);

    await RepairOneOpenTrade.Repair(mockAccount(), openTrade(), 0, null, null);

    const order: Order = insertSpy.mock.calls[0][1];
    expect(order.Action.IsSell()).toBe(true);
    expect(order.Quantity).toBe(21);
    expect(order.ExecutedPrice).toBe(110);
  });

  it('should do nothing when unassigned orders already bring the trade to the target quantity', async () => {
    mockOrders([buy(5260.9219, 38.6, '2023-01-01T10:00:00Z'), sell(5260.922, 43.66, '2023-06-01T10:00:00Z', null)]);

    const repaired = await RepairOneOpenTrade.Repair(mockAccount(), openTrade(), 0, null, mockQuote(44));

    expect(repaired).toBe(false);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it('should restate the orders for a reverse split instead of selling shares', async () => {
    const orders = [buy(9000, 30, '2023-01-01T10:00:00Z'), buy(3474, 20, '2023-02-01T10:00:00Z')];
    mockOrders(orders);
    const avgEntry = (9000 * 30 + 3474 * 20) / 12474;

    const repaired = await RepairOneOpenTrade.Repair(mockAccount(), openTrade(), 4158, avgEntry * 3, mockQuote(35));

    expect(repaired).toBe(true);
    expect(insertSpy).not.toHaveBeenCalled();
    expect(updateOrderSpy).toHaveBeenCalledTimes(2);
    expect(orders[0].Quantity).toBe(3000);
    expect(orders[0].ExecutedPrice).toBe(90);
    expect(orders[0].OrderAmount).toBe(270000);
    expect(orders[1].Quantity).toBe(1158);
    expect(orders[1].ExecutedPrice).toBe(60);
    expect(orders[0].ManuallyAdjusted).toBe(true);

    // All orders already belong to the trade, so it is restated directly: no realized loss, basis intact.
    expect(upsertTradeSpy).toHaveBeenCalledTimes(1);
    const restated: Trade = upsertTradeSpy.mock.calls[0][1];
    expect(restated.TradeID).toBe(TRADE_ID);
    expect(restated.OpenQuantity).toBe(4158);
    expect(restated.RealizedGain).toBe(0);
    expect(restated.AvgEntryPrice).toBeCloseTo(avgEntry * 3, 3);
    expect(restated.TotalGain).toBeCloseTo(4158 * 35 - (9000 * 30 + 3474 * 20), 1);
  });

  it('should restate for a forward split and trade the leftover difference at market', async () => {
    const orders = [buy(2630.922, 77.2, '2023-01-01T10:00:00Z')];
    mockOrders(orders);

    await RepairOneOpenTrade.Repair(mockAccount(), openTrade(), 5260.9219, 38.61, mockQuote(44.6));

    expect(orders[0].Quantity).toBe(5261.844);
    expect(orders[0].ExecutedPrice).toBe(38.6);
    expect(insertSpy).toHaveBeenCalledTimes(1);
    const order: Order = insertSpy.mock.calls[0][1];
    expect(order.Action.IsSell()).toBe(true);
    expect(order.Quantity).toBe(0.9221);
    expect(order.ExecutedPrice).toBe(44.6);
    expect(upsertTradeSpy).not.toHaveBeenCalled();
  });

  it('should reject a target quantity in the opposite direction of the trade', async () => {
    mockOrders([buy(10, 100, '2023-01-01T10:00:00Z')]);
    await expect(RepairOneOpenTrade.Repair(mockAccount(), openTrade(), -5, 100, null)).rejects.toThrow('does not match the direction');
  });

});
