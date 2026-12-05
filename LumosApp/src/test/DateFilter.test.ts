import { DateFilter } from '../utils/DateFilter';
import { AccountHistoryFilter } from '../database/AccountHistoryFilter';
import { DateUtils } from 'lumostrade';

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const utcDate = (s: string) => new Date(s + 'T00:00:00Z');

describe('DateFilter.monthsBefore', () => {
  it('should keep the day of the month', () => {
    expect(ymd(DateFilter.monthsBefore(2026, 12, 4, 6))).toBe('2026-06-04');
  });

  it('should cap the day at the end of a shorter month', () => {
    expect(ymd(DateFilter.monthsBefore(2026, 8, 31, 6))).toBe('2026-02-28');
    expect(ymd(DateFilter.monthsBefore(2024, 8, 31, 6))).toBe('2024-02-29');
    expect(ymd(DateFilter.monthsBefore(2026, 3, 31, 6))).toBe('2025-09-30');
  });
});

describe('DateFilter.startOfWeek', () => {
  it.each([
    ['2026-11-30', '2026-11-30'], // Monday
    ['2026-12-04', '2026-11-30'], // Friday
    ['2026-12-05', '2026-11-30'], // Saturday
    ['2026-12-06', '2026-11-30'], // Sunday belongs to the week that started six days earlier
  ])('should start the week of %s on Monday %s', (day, monday) => {
    expect(ymd(DateFilter.startOfWeek(utcDate(day)))).toBe(monday);
  });
});

describe('DateFilter ranges', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('should run This Week from Monday to the next Monday, in Eastern time', () => {
    // Sunday evening in New York, already Monday in UTC
    jest.useFakeTimers().setSystemTime(new Date('2026-12-07T02:00:00Z'));
    const range = DateFilter.getDateRangeFromString('THIS_WEEK')!;
    expect(range.start.toISOString()).toBe('2026-11-30T05:00:00.000Z');
    expect(range.end.toISOString()).toBe('2026-12-07T05:00:00.000Z');
    expect(DateFilter.getDateRange('thisWeek')).toEqual(range);
  });

  it('should not run Last 6 Months past the end of a shorter month', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-31T16:00:00Z'));
    const range = DateFilter.getDateRangeFromString('LAST_6_MONTHS')!;
    expect(range.start.toISOString()).toBe('2026-02-28T05:00:00.000Z');
  });

  it.each([
    ['LAST_15_DAYS', '2026-11-20'],
    ['LAST_30_DAYS', '2026-11-05'],
    ['LAST_60_DAYS', '2026-10-06'],
    ['LAST_90_DAYS', '2026-09-06'],
    ['LAST_365_DAYS', '2025-12-05'],
  ])('should make %s cover exactly that many calendar days including today', (key, firstDay) => {
    // Friday Dec 4 evening in New York, already Saturday in UTC
    jest.useFakeTimers().setSystemTime(new Date('2026-12-05T03:00:00Z'));
    const range = DateFilter.getDateRangeFromString(key)!;
    expect(range.start.toISOString()).toBe(DateUtils.GetEasternStartOfDayUTC(firstDay).toISOString());
    expect(range.end.toISOString()).toBe('2026-12-05T05:00:00.000Z');
    const days = Math.round((range.end.getTime() - range.start.getTime()) / 86400000);
    expect(days).toBe(Number(key.split('_')[1]));
    // Same first day as the account history charts use for this key
    expect(AccountHistoryFilter.getDateWindowForKey(key).startDate).toBe(firstDay);
  });
});

describe('AccountHistoryFilter.getDateWindowForKey', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('should not run Last 6 Months past the end of a shorter month', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-31T16:00:00Z'));
    expect(AccountHistoryFilter.getDateWindowForKey('LAST_6_MONTHS')).toEqual({ startDate: '2026-02-28', endDate: null });
  });

  it('should start This Week on Monday', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-06T16:00:00Z')); // Sunday
    expect(AccountHistoryFilter.getDateWindowForKey('THIS_WEEK')).toEqual({ startDate: '2026-11-30', endDate: null });
  });
});
