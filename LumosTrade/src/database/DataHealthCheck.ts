import { PoolConnection } from 'mysql2/promise';
import { DataAccessBase } from './DataAccessBase';
import { ErrorHelper } from '../utils/ErrorHelper';

/** One problem found by DataHealthCheck. */
export type DataHealthIssue = {
  Check: string;
  AccountID: number | null;
  Detail: string;
};

/** Orders of one account and symbol that are left out of trade results (IncompleteTrade). */
export type IncompleteTradeSummary = {
  AccountID: number;
  AccountName: string;
  Symbol: string;
  Orders: number;
  FirstExecuted: Date;
  LastExecuted: Date;
  /** Shares bought minus shares sold (short sales count as sold, covers as bought). */
  NetQuantity: number;
  /** Money from sales minus money spent on buys. */
  NetCash: number;
};

/**
 * Read-only checks for data problems that have needed manual repair before. Run after the nightly refresh; any issue
 * is logged as an error. Checks of single events look at the last RECENT_DAYS days, so an old problem that has been
 * reviewed doesn't keep alerting; checks of consistency look at everything.
 */
export class DataHealthCheck extends DataAccessBase {

  public static readonly RECENT_DAYS = 30;
  /** Long enough to cover a weekend next to a market holiday. */
  public static readonly QUOTE_STALE_DAYS = 5;
  /** Transfers smaller than this can be lost in a day's market move, so they aren't checked. */
  public static readonly TRANSFER_CHECK_MIN = 1000;
  private static readonly MAX_DETAILS = 20;

  /** Run every check. Returns the issues found, without logging them. */
  public static async Run(): Promise<DataHealthIssue[]> {
    return this.withConnection(async (conn) => [
      ...await this.findRollupMismatches(conn),
      ...await this.findTransfersWithCarriedBalance(conn),
      ...await this.findOpenTradesWithoutRecentQuote(conn),
      ...await this.findRecentIncompleteOrders(conn)
    ]);
  }

  /** Run every check and log any issues found as one error. Returns the issues. */
  public static async RunAndReport(): Promise<DataHealthIssue[]> {
    const issues = await this.Run();
    const report = this.FormatIssues(issues);
    if (report) {
      ErrorHelper.LogErrorForGCP(new Error(report), 'DataHealthCheck');
    } else {
      console.log('Data health check found no issues.');
    }
    return issues;
  }

  /** A readable report of the issues, grouped by check, or null when there are none. */
  public static FormatIssues(issues: DataHealthIssue[]): string | null {
    if (issues.length === 0) {
      return null;
    }
    const byCheck = new Map<string, DataHealthIssue[]>();
    for (const issue of issues) {
      if (!byCheck.has(issue.Check)) byCheck.set(issue.Check, []);
      byCheck.get(issue.Check)!.push(issue);
    }
    const lines = [`Data health check found ${issues.length} issue(s):`];
    for (const [check, checkIssues] of byCheck) {
      lines.push(`${check} (${checkIssues.length}):`);
      for (const issue of checkIssues.slice(0, this.MAX_DETAILS)) {
        lines.push(`  - ${issue.AccountID != null ? `Account ${issue.AccountID}: ` : ''}${issue.Detail}`);
      }
      if (checkIssues.length > this.MAX_DETAILS) {
        lines.push(`  ...and ${checkIssues.length - this.MAX_DETAILS} more`);
      }
    }
    return lines.join('\n');
  }

  /**
   * Orders left out of trade results, by account and symbol. Usually a position held from before the order history
   * starts, whose first cost is unknown; worth a look when recent.
   */
  public static async GetIncompleteTrades(accountId: number | null = null): Promise<IncompleteTradeSummary[]> {
    return this.withConnection(async (conn) => {
      const [rows] = await conn.query(
        `SELECT o.AccountID, a.Name AS AccountName, o.Symbol, COUNT(*) AS Orders,
                MIN(o.ExecutedTime) AS FirstExecuted, MAX(o.ExecutedTime) AS LastExecuted,
                SUM(CASE WHEN o.Action IN ('BUY', 'BUY_TO_COVER') THEN o.Quantity ELSE -o.Quantity END) AS NetQuantity,
                SUM(CASE WHEN o.Action IN ('SELL', 'SELL_SHORT') THEN o.OrderAmount ELSE -o.OrderAmount END) AS NetCash
         FROM Orders o
         JOIN Accounts a ON a.AccountID = o.AccountID AND a.Closed = 0
         WHERE o.IncompleteTrade = 1 ${accountId != null ? 'AND o.AccountID = ?' : ''}
         GROUP BY o.AccountID, a.Name, o.Symbol
         ORDER BY LastExecuted DESC`,
        accountId != null ? [accountId] : []
      );
      return (rows as any[]).map(r => ({
        AccountID: r.AccountID,
        AccountName: r.AccountName,
        Symbol: r.Symbol,
        Orders: Number(r.Orders),
        FirstExecuted: new Date(r.FirstExecuted),
        LastExecuted: new Date(r.LastExecuted),
        NetQuantity: Number(r.NetQuantity),
        NetCash: Number(r.NetCash)
      }));
    });
  }

  /**
   * Weekly and monthly rows whose balance or invested amount differ from the last daily row of their period.
   * Weeks end on Friday and include the weekend after it.
   */
  private static async findRollupMismatches(conn: PoolConnection): Promise<DataHealthIssue[]> {
    const [rows] = await conn.query(
      `SELECT r.AccountID, r.RollupPeriod, DATE_FORMAT(r.PeriodEnd, '%Y-%m-%d') AS PeriodEnd,
              r.Balance, r.InvestedAmount, d.Balance AS DailyBalance, d.InvestedAmount AS DailyInvested
       FROM AccountHistory r
       JOIN Accounts a ON a.AccountID = r.AccountID AND a.Closed = 0
       LEFT JOIN AccountHistory d ON d.AccountID = r.AccountID AND d.RollupPeriod = 1 AND d.PeriodEnd = (
         SELECT MAX(x.PeriodEnd) FROM AccountHistory x
         WHERE x.AccountID = r.AccountID AND x.RollupPeriod = 1 AND (
           (r.RollupPeriod = 2 AND x.PeriodEnd BETWEEN r.PeriodEnd - INTERVAL 6 DAY AND r.PeriodEnd + INTERVAL 2 DAY) OR
           (r.RollupPeriod = 3 AND x.PeriodEnd BETWEEN DATE_FORMAT(r.PeriodEnd, '%Y-%m-01') AND r.PeriodEnd)))
       WHERE r.RollupPeriod IN (2, 3)
         AND (d.AccountID IS NULL
           OR ABS(r.Balance - d.Balance) > 0.01
           OR ABS(IFNULL(r.InvestedAmount, 0) - IFNULL(d.InvestedAmount, 0)) > 0.01)
       ORDER BY r.AccountID, r.PeriodEnd`
    );
    return (rows as any[]).map(r => ({
      Check: 'Weekly or monthly totals that differ from their last day',
      AccountID: r.AccountID,
      Detail: r.DailyBalance == null
        ? `${r.RollupPeriod === 2 ? 'week' : 'month'} ending ${r.PeriodEnd} has no daily rows`
        : `${r.RollupPeriod === 2 ? 'week' : 'month'} ending ${r.PeriodEnd}: balance ${this.money(r.Balance)} vs ${this.money(r.DailyBalance)}, ` +
          `invested ${this.money(r.InvestedAmount)} vs ${this.money(r.DailyInvested)}. Recalculate the account's rollups.`
    }));
  }

  /**
   * Recent days that record a transfer but kept the previous day's balance: the balance was carried forward without
   * the transfer, which shows the transfer as a gain or loss.
   */
  private static async findTransfersWithCarriedBalance(conn: PoolConnection): Promise<DataHealthIssue[]> {
    const [rows] = await conn.query(
      `SELECT AccountID, DATE_FORMAT(PeriodEnd, '%Y-%m-%d') AS PeriodEnd, Balance, TransferAmount FROM (
         SELECT h.AccountID, h.PeriodEnd, h.Balance, h.TransferAmount,
                LAG(h.Balance) OVER (PARTITION BY h.AccountID ORDER BY h.PeriodEnd) AS PreviousBalance
         FROM AccountHistory h
         JOIN Accounts a ON a.AccountID = h.AccountID AND a.Closed = 0
         WHERE h.RollupPeriod = 1
       ) t
       WHERE PeriodEnd >= CURDATE() - INTERVAL ? DAY
         AND ABS(TransferAmount) >= ?
         AND PreviousBalance IS NOT NULL AND ABS(Balance - PreviousBalance) < 1
       ORDER BY AccountID, PeriodEnd`,
      [this.RECENT_DAYS, this.TRANSFER_CHECK_MIN]
    );
    return (rows as any[]).map(r => ({
      Check: 'Transfers recorded on a day whose balance did not change',
      AccountID: r.AccountID,
      Detail: `${r.PeriodEnd}: transfer of ${this.money(r.TransferAmount)}, balance stayed ${this.money(r.Balance)}. ` +
        `If the balance was carried forward, correct it so the transfer doesn't show as a gain or loss.`
    }));
  }

  /** Open trades whose symbol has no quote, or none in QUOTE_STALE_DAYS days, so their value is out of date. */
  private static async findOpenTradesWithoutRecentQuote(conn: PoolConnection): Promise<DataHealthIssue[]> {
    const [rows] = await conn.query(
      `SELECT t.AccountID, t.TradeID, t.Symbol, DATE_FORMAT(q.LastUpdated, '%Y-%m-%d') AS LastUpdated
       FROM Trades t
       JOIN Accounts a ON a.AccountID = t.AccountID AND a.Closed = 0
       LEFT JOIN Quotes q ON q.AccountID = t.AccountID AND q.Symbol = t.Symbol
       WHERE t.Closed = 0 AND (q.LastUpdated IS NULL OR q.LastUpdated < NOW() - INTERVAL ? DAY)
       ORDER BY t.AccountID, t.Symbol`,
      [this.QUOTE_STALE_DAYS]
    );
    return (rows as any[]).map(r => ({
      Check: 'Open trades without a recent quote',
      AccountID: r.AccountID,
      Detail: `${r.Symbol} (trade ${r.TradeID}): ${r.LastUpdated ? `last quote ${r.LastUpdated}` : 'no quote'}`
    }));
  }

  /** Orders executed recently that were left out of trade results (IncompleteTrade). */
  private static async findRecentIncompleteOrders(conn: PoolConnection): Promise<DataHealthIssue[]> {
    const [rows] = await conn.query(
      `SELECT o.AccountID, o.Symbol, COUNT(*) AS Orders, DATE_FORMAT(MAX(o.ExecutedTime), '%Y-%m-%d') AS LastExecuted
       FROM Orders o
       JOIN Accounts a ON a.AccountID = o.AccountID AND a.Closed = 0
       WHERE o.IncompleteTrade = 1 AND o.ExecutedTime >= NOW() - INTERVAL ? DAY
       GROUP BY o.AccountID, o.Symbol
       ORDER BY o.AccountID, o.Symbol`,
      [this.RECENT_DAYS]
    );
    return (rows as any[]).map(r => ({
      Check: 'Recent orders left out of trade results',
      AccountID: r.AccountID,
      Detail: `${r.Symbol}: ${r.Orders} order(s), latest ${r.LastExecuted}. Their gain isn't counted; ` +
        `the opening orders are probably missing. List them with the incomplete-trades CLI command.`
    }));
  }

  private static money(value: number | string | null): string {
    if (value == null) return 'none';
    return Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  }
}
