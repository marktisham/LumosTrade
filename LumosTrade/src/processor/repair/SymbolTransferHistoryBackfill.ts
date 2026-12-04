import { DataAccess } from '../../database/DataAccess';
import { Account } from '../../interfaces/Account';
import { Order } from '../../interfaces/Order';
import { Transaction } from '../../interfaces/Transaction';
import { AccountImport } from '../Account/AccountImport';
import { AccountRollupBackfill } from '../Account/AccountRollupBackfill';
import { TransactionImport } from '../Order/TransactionImport';

export interface SymbolTransferBackfillEntry {
  AccountID: number;
  AccountName: string;
  OrderID: number | null;
  BrokerTransactionID: number;
  Date: Date;
  Symbol: string;
  Amount: number;
  /** True when the transfer is already recorded in account history and nothing is written. */
  AlreadyRecorded: boolean;
}

export interface SymbolTransferBackfillReport {
  Applied: boolean;
  Entries: SymbolTransferBackfillEntry[];
  /** Accounts whose rollups were (or would be) recalculated, with the date the recalculation starts from. */
  Backfills: { AccountID: number; AccountName: string; FromDate: Date }[];
}

/**
 * Record symbol transfers imported before they were tracked in account history.
 *
 * Shares moved between accounts used to create only the transfer orders. The value of the shares was never
 * recorded as a transfer, so the account's invested amount stayed the same and the change in balance was
 * reported as a gain in one account and a loss in the other. This records each transfer the way
 * TransactionImport now does and recalculates the account rollups from the earliest one.
 * Re-running is safe: transfers already recorded are recognized by their broker transaction ID.
 */
export class SymbolTransferHistoryBackfill {

  /**
   * @param apply write the changes; when false only report what would change
   * @param accountId limit to one account, or null for all accounts
   */
  public static async Backfill(apply: boolean, accountId: number | null = null): Promise<SymbolTransferBackfillReport> {
    const report: SymbolTransferBackfillReport = { Applied: apply, Entries: [], Backfills: [] };

    const accounts = (await DataAccess.GetAccounts()).filter(a => accountId == null || a.AccountID === accountId);
    for (const account of accounts) {
      const orders = await DataAccess.GetSymbolTransferOrders(account, TransactionImport.TRANSFER_COMMENT_PREFIX);
      let earliest: Date | null = null;

      for (const order of orders) {
        const historyTx = this.BuildHistoryTransaction(order);
        const entry: SymbolTransferBackfillEntry = {
          AccountID: account.AccountID!,
          AccountName: account.Name,
          OrderID: order.OrderID ?? null,
          BrokerTransactionID: historyTx.BrokerTransactionID,
          Date: historyTx.TransactionDate,
          Symbol: order.Symbol,
          Amount: historyTx.Amount!,
          AlreadyRecorded: false
        };

        if (apply) {
          entry.AlreadyRecorded = !(await AccountImport.AddAccountTransfer(account, historyTx));
        } else {
          const { latest, previous } = await DataAccess.GetRecentDailyAccountHistory(account, historyTx.TransactionDate);
          entry.AlreadyRecorded = AccountImport.ConfigureTransferRecord(account, historyTx, latest, previous) == null;
        }

        if (!entry.AlreadyRecorded && (earliest == null || historyTx.TransactionDate < earliest)) {
          earliest = historyTx.TransactionDate;
        }
        report.Entries.push(entry);
      }

      if (earliest != null) {
        report.Backfills.push({ AccountID: account.AccountID!, AccountName: account.Name, FromDate: earliest });
        if (apply) {
          await AccountRollupBackfill.BackfillRollups(account, earliest);
        }
      }
    }

    return report;
  }

  /**
   * The account history transfer for a symbol transfer order: a buy brings value into the account,
   * a sell takes it out.
   */
  public static BuildHistoryTransaction(order: Order): Transaction {
    if (order.BrokerTransactionID == null) {
      throw new Error(`Order ${order.OrderID} has no broker transaction ID`);
    }
    const signedQuantity = order.Action.IsBuy() ? order.Quantity : -order.Quantity;
    return TransactionImport.BuildSymbolTransferHistoryTransaction(
      order.BrokerTransactionID,
      order.ExecutedTime,
      order.Symbol,
      signedQuantity,
      order.ExecutedPrice,
      null
    );
  }
}
