import { OrderFilter } from '../database/OrderFilter';

const fromDates = (executedDate?: string, executedDateEnd?: string) =>
  OrderFilter.fromQueryParams(undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, executedDate, executedDateEnd);

describe('OrderFilter executedDate / executedDateEnd', () => {
  it('should filter one Eastern day when only executedDate is given', () => {
    const filter = fromDates('2026-01-05');
    expect(filter.executedDateEnd).toBeNull();
    expect(filter.getWhereClause('o')).toBe("WHERE o.ExecutedTime >= '2026-01-05 05:00:00' AND o.ExecutedTime < '2026-01-06 05:00:00'");
  });

  it('should filter Eastern days executedDate through executedDateEnd inclusive', () => {
    const filter = fromDates('2026-01-05', '2026-01-11');
    expect(filter.executedDateEnd).toBe('2026-01-11');
    expect(filter.getWhereClause('o')).toBe("WHERE o.ExecutedTime >= '2026-01-05 05:00:00' AND o.ExecutedTime < '2026-01-12 05:00:00'");
  });

  it('should use the Eastern day boundaries across a daylight saving change', () => {
    // Clocks go forward on 2026-03-08: the range starts in EST and ends in EDT
    const filter = fromDates('2026-03-01', '2026-03-31');
    expect(filter.getWhereClause('o')).toBe("WHERE o.ExecutedTime >= '2026-03-01 05:00:00' AND o.ExecutedTime < '2026-04-01 04:00:00'");
  });

  it('should ignore an executedDateEnd that is invalid, before executedDate, or without executedDate', () => {
    expect(fromDates('2026-01-05', 'nope').executedDateEnd).toBeNull();
    expect(fromDates('2026-01-05', '2026-01-04').executedDateEnd).toBeNull();
    expect(fromDates(undefined, '2026-01-04').executedDateEnd).toBeNull();
    expect(fromDates(undefined, '2026-01-04').getWhereClause('o')).toBe('');
  });

  it('should take precedence over dateRange', () => {
    const filter = OrderFilter.fromQueryParams(undefined, undefined, undefined, undefined, '7', undefined, undefined,
      undefined, undefined, undefined, 'LAST_30_DAYS', '2026-01-05', '2026-01-06');
    expect(filter.getWhereClause('o')).toBe("WHERE o.AccountID = 7 AND o.ExecutedTime >= '2026-01-05 05:00:00' AND o.ExecutedTime < '2026-01-07 05:00:00'");
  });
});
