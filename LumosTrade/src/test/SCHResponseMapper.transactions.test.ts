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

  it('should skip a dividend without a symbol without looking it up or reporting an error', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const txs = await SCHResponseMapper.mapTransactionsResponse([{
      activityId: 138039779740,
      time: '2026-12-04T11:07:49+0000',
      type: 'DIVIDEND_OR_INTEREST',
      description: 'SOME FUND WITH NO INSTRUMENT MAPPING',
      netAmount: 12.5
    }]);

    expect(txs).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();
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

  it('should report securities received or delivered without a trade instead of dropping them silently', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const txs = await SCHResponseMapper.mapTransactionsResponse([{
      activityId: 555,
      time: '2026-06-01T15:00:00+0000',
      type: 'RECEIVE_AND_DELIVER',
      description: 'TRANSFER OF SECURITY',
      netAmount: 0,
      transferItems: [{ instrument: { assetType: 'COLLECTIVE_INVESTMENT', symbol: 'VOO' }, amount: 25 }]
    }]);

    expect(txs).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('25 VOO');
  });

});
