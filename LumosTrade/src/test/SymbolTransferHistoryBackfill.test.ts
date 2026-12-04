import { SymbolTransferHistoryBackfill } from '../processor/repair/SymbolTransferHistoryBackfill';
import { AccountImport } from '../processor/Account/AccountImport';
import { AccountRollupBackfill } from '../processor/Account/AccountRollupBackfill';
import { DataAccess } from '../database/DataAccess';
import { Order } from '../interfaces/Order';
import { OrderActionBuy, OrderActionSell } from '../interfaces/OrderAction';

const transferOrder = (action: OrderActionBuy | OrderActionSell, qty: number, price: number, txId: number, time: string): Order => {
  const order = new Order(null, null, 'XLU', new Date(time), action, qty, price, qty * price, 0, null, 100 + txId);
  order.ManuallyAdjusted = true;
  order.BrokerTransactionID = txId;
  order.AdjustedComment = 'Transferred shares';
  return order;
};

describe('SymbolTransferHistoryBackfill', () => {

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should treat a transfer buy as value coming in and a transfer sell as value going out', () => {
    const inTx = SymbolTransferHistoryBackfill.BuildHistoryTransaction(transferOrder(new OrderActionBuy(), 100, 43.66, 1, '2026-11-30T15:17:43Z'));
    const outTx = SymbolTransferHistoryBackfill.BuildHistoryTransaction(transferOrder(new OrderActionSell(), 100, 43.66, 2, '2026-11-30T15:17:43Z'));

    expect(inTx.Amount).toBe(4366);
    expect(outTx.Amount).toBe(-4366);
    expect(inTx.BrokerTransactionID).toBe(1);
    expect(inTx.TransactionDate).toEqual(new Date('2026-11-30T15:17:43Z'));
  });

  it('should record missing transfers and recalculate rollups from the earliest one', async () => {
    const account = { AccountID: 1, Name: 'Buy and Hold' } as any;
    jest.spyOn(DataAccess, 'GetAccounts').mockResolvedValue([account]);
    jest.spyOn(DataAccess, 'GetSymbolTransferOrders').mockResolvedValue([
      transferOrder(new OrderActionSell(), 10, 100, 1, '2025-01-22T15:00:00Z'),
      transferOrder(new OrderActionBuy(), 10, 100, 2, '2026-11-30T15:00:00Z')
    ]);
    // The first transfer is already recorded.
    const addSpy = jest.spyOn(AccountImport, 'AddAccountTransfer').mockImplementation(async (_a, tx) => tx.BrokerTransactionID !== 1);
    const backfillSpy = jest.spyOn(AccountRollupBackfill, 'BackfillRollups').mockResolvedValue();

    const report = await SymbolTransferHistoryBackfill.Backfill(true);

    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(report.Entries.map(e => e.AlreadyRecorded)).toEqual([true, false]);
    expect(backfillSpy).toHaveBeenCalledWith(account, new Date('2026-11-30T15:00:00Z'));
  });

  it('should not write anything on a dry run', async () => {
    const account = { AccountID: 1, Name: 'Buy and Hold' } as any;
    jest.spyOn(DataAccess, 'GetAccounts').mockResolvedValue([account]);
    jest.spyOn(DataAccess, 'GetSymbolTransferOrders').mockResolvedValue([transferOrder(new OrderActionBuy(), 10, 100, 2, '2026-11-30T15:00:00Z')]);
    jest.spyOn(DataAccess, 'GetRecentDailyAccountHistory').mockResolvedValue({ latest: null, previous: null });
    const addSpy = jest.spyOn(AccountImport, 'AddAccountTransfer');
    const backfillSpy = jest.spyOn(AccountRollupBackfill, 'BackfillRollups');

    const report = await SymbolTransferHistoryBackfill.Backfill(false);

    expect(addSpy).not.toHaveBeenCalled();
    expect(backfillSpy).not.toHaveBeenCalled();
    expect(report.Entries[0].AlreadyRecorded).toBe(false);
    expect(report.Backfills).toHaveLength(1);
  });

});
