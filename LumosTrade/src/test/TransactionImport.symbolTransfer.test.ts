import { TransactionImport } from '../processor/Order/TransactionImport';
import { DataAccess } from '../database/DataAccess';
import { Order } from '../interfaces/Order';
import { Quote } from '../interfaces/Quote';
import { OrderActionBuy, OrderActionSell } from '../interfaces/OrderAction';
import { Transaction, TransactionType } from '../interfaces/Transaction';

const SPY_SYMBOL = 'SPY';
const TRANSFER_DATE = new Date('2026-11-30T15:17:43Z');
const mockAccount = (id: number, name: string) => ({ AccountID: id, Name: name } as any);

const transferTx = (quantity: number): Transaction =>
  new Transaction(null, 1001, TRANSFER_DATE, 'SPY TFR', TransactionType.Transfer, quantity, SPY_SYMBOL, null, null);

const processSymbolTransfer = (account: any, tx: Transaction): Promise<boolean> =>
  (TransactionImport as any).processSymbolTransfer(account, tx);

const order = (action: OrderActionBuy | OrderActionSell, qty: number, price: number, time: string): Order =>
  new Order(null, null, SPY_SYMBOL, new Date(time), action, qty, price, qty * price, 0);

describe('TransactionImport.processSymbolTransfer', () => {

  let insertSpy: jest.SpyInstance;
  let otherSideSpy: jest.SpyInstance;
  let quoteSpy: jest.SpyInstance;
  let historySpy: jest.SpyInstance;
  let latestOrderSpy: jest.SpyInstance;

  beforeEach(() => {
    insertSpy = jest.spyOn(DataAccess, 'OrderInsert').mockResolvedValue();
    otherSideSpy = jest.spyOn(DataAccess, 'GetMatchingTransferOrder').mockResolvedValue(null);
    quoteSpy = jest.spyOn(DataAccess, 'GetLatestQuoteForSymbol').mockResolvedValue(null);
    historySpy = jest.spyOn(DataAccess, 'GetHistoricalPriceForSymbol').mockResolvedValue(null);
    latestOrderSpy = jest.spyOn(DataAccess, 'GetLatestOrderForSymbolAllAccounts').mockResolvedValue(null);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const insertedOrder = (): Order => insertSpy.mock.calls[0][1];

  it('should reuse the price of the other side of the transfer', async () => {
    otherSideSpy.mockResolvedValue(order(new OrderActionSell(), 153.032, 733.79, '2026-11-30T15:17:43Z'));
    quoteSpy.mockResolvedValue(new Quote(0, 1, SPY_SYMBOL, 740, new Date('2026-12-01T01:00:00Z')));

    expect(await processSymbolTransfer(mockAccount(1, 'Destination'), transferTx(153.032))).toBe(true);

    const inserted = insertedOrder();
    expect(inserted.Action.IsBuy()).toBe(true);
    expect(inserted.Quantity).toBe(153.032);
    expect(inserted.ExecutedPrice).toBe(733.79);
    expect(inserted.AdjustedComment).toContain('Transferred 153.032 SPY into account Destination.');
    expect(inserted.AdjustedComment).toContain('the other side of this transfer');
    // The other side of a transfer in is a sell of the same quantity in another account.
    expect(otherSideSpy.mock.calls[0][2].IsSell()).toBe(true);
    expect(otherSideSpy.mock.calls[0][3]).toBe(153.032);
  });

  it('should use a quote taken near the transfer date', async () => {
    quoteSpy.mockResolvedValue(new Quote(0, 3, SPY_SYMBOL, 733.7924, new Date('2026-12-01T01:00:00Z')));

    expect(await processSymbolTransfer(mockAccount(3, 'Source'), transferTx(-153.032))).toBe(true);

    const inserted = insertedOrder();
    expect(inserted.Action.IsSell()).toBe(true);
    expect(inserted.ExecutedPrice).toBe(733.7924);
    expect(inserted.OrderAmount).toBeCloseTo(153.032 * 733.7924, 3);
    expect(historySpy).not.toHaveBeenCalled();
  });

  it('should use the recorded closing price when the quote is not from the transfer date', async () => {
    quoteSpy.mockResolvedValue(new Quote(0, 3, SPY_SYMBOL, 800, new Date('2026-12-20T01:00:00Z')));
    historySpy.mockResolvedValue({ price: 733.7924, date: new Date('2026-11-30T00:00:00Z') });

    await processSymbolTransfer(mockAccount(3, 'Source'), transferTx(-153.032));

    expect(insertedOrder().ExecutedPrice).toBe(733.7924);
    expect(historySpy).toHaveBeenCalledWith(SPY_SYMBOL, '2026-11-30');
    expect(insertedOrder().AdjustedComment).toContain('closing price on 2026-11-30');
  });

  it('should prefer a broker order over an adjustment order when no market price is recorded', async () => {
    latestOrderSpy.mockImplementation(async (_symbol: string, _before: Date | null, brokerOrdersOnly?: boolean) =>
      brokerOrdersOnly
        ? order(new OrderActionBuy(), 25, 775.2, '2026-10-05T18:35:43Z')
        : order(new OrderActionBuy(), 0.799, 5166.7721, '2026-10-05T18:35:44Z'));

    await processSymbolTransfer(mockAccount(3, 'Source'), transferTx(-153.032));

    expect(insertedOrder().ExecutedPrice).toBe(775.2);
  });

  it('should fall back to an adjustment order only when nothing else exists', async () => {
    latestOrderSpy.mockImplementation(async (_symbol: string, _before: Date | null, brokerOrdersOnly?: boolean) =>
      brokerOrdersOnly ? null : order(new OrderActionBuy(), 10, 700, '2026-10-05T18:35:44Z'));

    await processSymbolTransfer(mockAccount(3, 'Source'), transferTx(-153.032));

    expect(insertedOrder().ExecutedPrice).toBe(700);
    expect(insertedOrder().AdjustedComment).toContain('adjustment order');
  });

  it('should skip the transfer when no price can be found', async () => {
    expect(await processSymbolTransfer(mockAccount(3, 'Source'), transferTx(-153.032))).toBe(false);
    expect(insertSpy).not.toHaveBeenCalled();
  });

});
