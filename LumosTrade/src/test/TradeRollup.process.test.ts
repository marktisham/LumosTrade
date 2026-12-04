import { TradeRollup } from '../processor/Trade/TradeRollup';
import { DataAccess } from '../database/DataAccess';
import { Trade } from '../interfaces/Trade';

const account = () => ({ AccountID: 1, Name: 'Test' } as any);

const openTrade = (tradeId: number, totalGain: number | null): Trade => new Trade({
  TradeID: tradeId,
  AccountID: 1,
  Symbol: 'SPY',
  LongTrade: true,
  WinningTrade: null,
  OpenDate: new Date('2026-11-01T15:00:00Z'),
  CloseDate: null,
  DurationMS: null,
  Closed: false,
  OpenQuantity: 10,
  BreakEvenPrice: 700,
  CurrentPrice: totalGain == null ? null : 710,
  TotalGain: totalGain,
  TotalGainPct: null,
  LargestRisk: 7000,
  TotalFees: 0,
  TotalOrderCount: 1
} as any);

describe('TradeRollup.Process', () => {

  let upsertSpy: jest.SpyInstance;

  beforeEach(() => {
    upsertSpy = jest.spyOn(DataAccess, 'UpsertTradeHistory').mockResolvedValue();
    jest.spyOn(DataAccess, 'GetTradeHistoryForPeriod').mockResolvedValue(null);
    jest.spyOn(DataAccess, 'GetTradeHistoryBeforePeriod').mockResolvedValue(null);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should not record history for an open trade without a current price', async () => {
    jest.spyOn(DataAccess, 'GetTradesForRollup').mockResolvedValue([openTrade(1, null), openTrade(2, 100)]);

    await TradeRollup.Process(account());

    // Daily, weekly and monthly rows for the priced trade only.
    expect(upsertSpy).toHaveBeenCalledTimes(3);
    expect(upsertSpy.mock.calls.every(c => c[0].TradeID === 2)).toBe(true);
  });

});
