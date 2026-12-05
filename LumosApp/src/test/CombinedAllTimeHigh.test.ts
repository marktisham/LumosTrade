import { AppDataAccess } from '../database/AppDataAccess';

const day = (date: string, balance: number | null, invested: number | null) => ({
  PeriodEnd: new Date(date + 'T00:00:00Z'),
  Balance: balance,
  InvestedAmount: invested
});

describe('AppDataAccess.CalculateCombinedAllTimeHigh', () => {
  it('should return null without any balances', () => {
    expect(AppDataAccess.CalculateCombinedAllTimeHigh([])).toBeNull();
    expect(AppDataAccess.CalculateCombinedAllTimeHigh([day('2026-01-02', null, 100)])).toBeNull();
  });

  it('should not count a withdrawal as a drawdown', () => {
    const result = AppDataAccess.CalculateCombinedAllTimeHigh([
      day('2026-01-02', 1000, 800),
      day('2026-01-05', 1200, 800), // gain 400, the high
      day('2026-01-06', 650, 300)   // withdrew 500 and lost 50
    ])!;
    expect(result.PeriodEnd).toBe('2026-01-05');
    expect(result.AllTimeHigh).toBe(700);
    expect(result.Drawdown).toBe(50);
    expect(result.DrawdownPct).toBeCloseTo(50 / 700);
  });

  it('should not let a deposit hide a drawdown', () => {
    const result = AppDataAccess.CalculateCombinedAllTimeHigh([
      day('2026-01-02', 1200, 800), // gain 400, the high
      day('2026-01-05', 1900, 1800) // deposited 1000 and lost 300; balance is past the old high
    ])!;
    expect(result.PeriodEnd).toBe('2026-01-02');
    expect(result.AllTimeHigh).toBe(2200);
    expect(result.Drawdown).toBe(300);
    expect(result.DrawdownPct).toBeCloseTo(300 / 2200);
  });

  it('should take the latest day of an equal high', () => {
    const result = AppDataAccess.CalculateCombinedAllTimeHigh([
      day('2026-01-02', 1100, 1000),
      day('2026-01-05', 1100, 1000)
    ])!;
    expect(result.PeriodEnd).toBe('2026-01-05');
    expect(result.Drawdown).toBe(0);
  });

  it('should measure as of a past day, using only the days up to it', () => {
    const rows = [
      day('2026-01-02', 1000, 800), // gain 200
      day('2026-01-05', 1300, 800), // gain 500, the high up to Jan 6
      day('2026-01-06', 1200, 800), // gain 400
      day('2026-01-07', 2700, 1800) // deposited 1000, gain 900: a later high
    ];
    const asOfJan6 = AppDataAccess.CalculateCombinedAllTimeHigh(rows, '2026-01-06')!;
    expect(asOfJan6.PeriodEnd).toBe('2026-01-05');
    expect(asOfJan6.AllTimeHigh).toBe(1300);
    expect(asOfJan6.Drawdown).toBe(100);
    const latest = AppDataAccess.CalculateCombinedAllTimeHigh(rows)!;
    expect(latest.PeriodEnd).toBe('2026-01-07');
    expect(latest.Drawdown).toBe(0);
    // A period end after the last day (the current week or month) changes nothing
    expect(AppDataAccess.CalculateCombinedAllTimeHigh(rows, '2026-01-31')).toEqual(latest);
  });
});
