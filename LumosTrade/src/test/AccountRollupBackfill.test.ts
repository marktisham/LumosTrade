import { AccountRollupBackfill } from '../processor/Account/AccountRollupBackfill';
import { DataAccess } from '../database/DataAccess';
import { AccountHistory } from '../interfaces/AccountHistory';
import { RollupPeriod } from '../utils/RollupUtils';

const account = { AccountID: 4, Name: 'Algos' } as any;

const daily = (date: string, balance: number, invested: number, transfer: number | null = null): AccountHistory => {
  const h = new AccountHistory(4, RollupPeriod.Daily, new Date(date + 'T00:00:00.000Z'), balance, transfer, transfer ? 'Transfer' : null);
  h.InvestedAmount = invested;
  return h;
};

describe('AccountRollupBackfill.BackfillRollups from a date', () => {

  let upsertSpy: jest.SpyInstance;
  let loadSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    upsertSpy = jest.spyOn(DataAccess, 'UpsertAccountHistory').mockResolvedValue();
    jest.spyOn(DataAccess, 'GetOrdersExecutedCount').mockResolvedValue(0);
    jest.spyOn(DataAccess, 'GetAccountHistoryForPeriod').mockResolvedValue(null);
    jest.spyOn(DataAccess, 'GetAccountHistoryForPeriodPrior').mockImplementation(async (_id, period) => {
      if (period === RollupPeriod.Monthly) {
        const march = new AccountHistory(4, RollupPeriod.Monthly, new Date('2025-03-31T00:00:00.000Z'), 1000, null, null);
        march.InvestedAmount = 1000;
        return march;
      }
      return null;
    });
    loadSpy = jest.spyOn(DataAccess, 'GetAccountHistoryOnOrAfterDate').mockResolvedValue([
      daily('2025-04-01', 1000, 1000),
      daily('2025-04-02', 900, 900, -100),
      daily('2025-04-11', 950, 900)
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should count transfers made earlier in the month in the month that contains the start date', async () => {
    await AccountRollupBackfill.BackfillRollups(account, new Date('2025-04-11T16:00:00Z'));

    // Loads from the start of the month, which is earlier than the start of the week (2025-04-07).
    expect(loadSpy).toHaveBeenCalledWith(account, '2025-04-01', RollupPeriod.Daily);

    const saved = upsertSpy.mock.calls.map(c => c[1] as AccountHistory);
    const dailies = saved.filter(h => h.RollupPeriod === RollupPeriod.Daily).map(h => h.PeriodEnd.toISOString().substring(0, 10));
    expect(dailies).toEqual(['2025-04-11']);

    const april = saved.find(h => h.RollupPeriod === RollupPeriod.Monthly)!;
    expect(april.TransferAmount).toBe(-100);
    expect(april.InvestedAmount).toBe(900);
  });

  it('should start from the week when it begins in the previous month', () => {
    expect(AccountRollupBackfill.getEarliestPeriodStart('2025-04-01')).toBe('2025-03-31');
    expect(AccountRollupBackfill.getEarliestPeriodStart('2025-04-11')).toBe('2025-04-01');
  });
});
