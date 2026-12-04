import { SCHResponseMapper } from '../Brokers/Schwab/SCHResponseMapper';
import { TransactionType } from '../interfaces/Transaction';

describe('SCHResponseMapper.mapTransactionsResponse', () => {

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should skip dividends, which Schwab reports as cash before reinvesting them', async () => {
    const txs = await SCHResponseMapper.mapTransactionsResponse([{
      activityId: 138039779739,
      time: '2026-12-04T11:07:49+0000',
      type: 'DIVIDEND_OR_INTEREST',
      description: 'ISHARES 0-3 MONTH TREASURY BOND ETF',
      netAmount: 38.67,
      transferItems: [{ instrument: { assetType: 'COLLECTIVE_INVESTMENT', symbol: 'SGOV' }, amount: 0 }]
    }]);

    expect(txs).toHaveLength(0);
  });

  it('should keep cash transfers', async () => {
    const txs = await SCHResponseMapper.mapTransactionsResponse([{
      activityId: 1234,
      time: '2026-10-01T15:00:00+0000',
      type: 'ACH_RECEIPT',
      description: 'ACH DEPOSIT',
      netAmount: 50000
    }]);

    expect(txs).toHaveLength(1);
    expect(txs[0].Type).toBe(TransactionType.Transfer);
    expect(txs[0].Amount).toBe(50000);
  });

});
