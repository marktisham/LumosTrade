import { TransactionImport } from '../processor/Order/TransactionImport';
import { AccountImport } from '../processor/Account/AccountImport';
import { DataAccess } from '../database/DataAccess';
import { Order } from '../interfaces/Order';
import { OrderActionBuy } from '../interfaces/OrderAction';
import { Transaction, TransactionType } from '../interfaces/Transaction';

const LAST_IMPORT = new Date('2026-12-04T19:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const account = () => ({
  AccountID: 1,
  Name: 'Test',
  LatestBrokerTransactionID: 500,
  LatestBrokerTransactionDate: LAST_IMPORT
} as any);

// A reinvested dividend with quantity and price, so no price lookups are needed.
const dividendTx = (id: number, date: string): Transaction =>
  new Transaction(null, id, new Date(date), 'DIVIDEND', TransactionType.Dividend, 2, 'VOO', 600, -1200);

const cashTransferTx = (id: number, date: string): Transaction =>
  new Transaction(null, id, new Date(date), 'ACH DEPOSIT', TransactionType.Transfer, null, null, null, 5000);

describe('TransactionImport.Import', () => {

  let getTransactions: jest.Mock;
  let orderForTxSpy: jest.SpyInstance;
  let insertSpy: jest.SpyInstance;
  let setLatestSpy: jest.SpyInstance;
  let accountTransferSpy: jest.SpyInstance;

  beforeEach(() => {
    getTransactions = jest.fn();
    orderForTxSpy = jest.spyOn(DataAccess, 'GetOrderForTransaction').mockResolvedValue(null);
    insertSpy = jest.spyOn(DataAccess, 'OrderInsert').mockResolvedValue();
    setLatestSpy = jest.spyOn(DataAccess, 'SetAccountLatestBrokerTransaction').mockResolvedValue();
    accountTransferSpy = jest.spyOn(AccountImport, 'AddAccountTransfer').mockResolvedValue(true);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const broker = () => ({ GetTransactions: getTransactions } as any);

  it('should look back before the previous import for transactions posted late', async () => {
    getTransactions.mockResolvedValue([]);

    await TransactionImport.Import(broker(), account());

    const fromDate: Date = getTransactions.mock.calls[0][1];
    expect(fromDate.getTime()).toBe(LAST_IMPORT.getTime() - TransactionImport.LOOKBACK_DAYS * DAY_MS);
  });

  it('should process a new transaction whose ID is lower than the latest one already seen', async () => {
    getTransactions.mockResolvedValue([dividendTx(400, '2026-12-01T15:00:00Z')]);

    const earliest = await TransactionImport.Import(broker(), account());

    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(earliest).toEqual(new Date('2026-12-01T15:00:00Z'));
    // The latest ID kept on the account never goes backwards.
    expect(setLatestSpy.mock.calls[0][1]).toBe(500);
  });

  it('should skip a transaction that already created an order', async () => {
    getTransactions.mockResolvedValue([dividendTx(400, '2026-12-01T15:00:00Z')]);
    orderForTxSpy.mockResolvedValue(new Order(null, null, 'VOO', new Date('2026-12-01T15:00:00Z'), new OrderActionBuy(), 2, 600, 1200, 0));

    const earliest = await TransactionImport.Import(broker(), account());

    expect(insertSpy).not.toHaveBeenCalled();
    expect(earliest).toBeNull();
  });

  it('should not report a cash transfer that was already applied as a new transaction', async () => {
    getTransactions.mockResolvedValue([cashTransferTx(450, '2026-12-02T15:00:00Z')]);
    accountTransferSpy.mockResolvedValue(false);

    const earliest = await TransactionImport.Import(broker(), account());

    expect(accountTransferSpy).toHaveBeenCalledTimes(1);
    expect(earliest).toBeNull();
  });

  it('should report the date of a newly applied cash transfer', async () => {
    getTransactions.mockResolvedValue([cashTransferTx(501, '2026-12-03T15:00:00Z')]);

    const earliest = await TransactionImport.Import(broker(), account());

    expect(earliest).toEqual(new Date('2026-12-03T15:00:00Z'));
    expect(setLatestSpy.mock.calls[0][1]).toBe(501);
  });

});
