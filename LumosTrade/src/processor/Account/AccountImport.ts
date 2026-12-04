import { BrokerManager } from '../BrokerManager';
import { Account } from '../../interfaces/Account';
import { AccountHistory } from '../../interfaces/AccountHistory';
import { DataAccess } from '../../database/DataAccess';
import { Transaction, TransactionType } from '../../interfaces/Transaction';
import { DateUtils } from '../../utils/DateUtils';
import { AccountRollup } from './AccountRollup';

export class AccountImport {

  //
  // Account Refesh Logic
  //


  // Imports latest account information from all the brokers. 
  // Does not delete existing accounts. 
  public static async ImportAccounts(): Promise<void> {
    const brokers = BrokerManager.GetBrokerClients();
    for (const broker of brokers) {
      await broker.ImportAccounts();
    }
  }

  //
  // Account Transfer Logic
  //

  // Returns true when the transfer was recorded, false when it was already applied or has no amount.
  public static async AddAccountTransfer(account: Account, tx: Transaction): Promise<boolean> {
    if(tx==null || tx.Type!=TransactionType.Transfer || tx.Amount==null || tx.TransactionDate==null) {
      throw new Error('Invalid transfer transaction for AccountID='+account.AccountID);
    }

    let { latest, previous} = await DataAccess.GetRecentDailyAccountHistory(account, tx.TransactionDate);
    let balanceToUpsert = this.ConfigureTransferRecord(account, tx, latest, previous);
    if(balanceToUpsert==null) {
      return false;
    }

    // Update the transfer record
    await DataAccess.UpsertAccountHistory(account, balanceToUpsert);
    
    // Note: Subsequent records will be recalculated by next AccountRollup processing run.
    return true;
  }

  // Break out this core logic with no DB dependencies to allow for unit testing.
  public static ConfigureTransferRecord(account: Account,
            transaction: Transaction, 
            latest: AccountHistory | null, 
            previous: AccountHistory | null
    )
            
    : AccountHistory | null {

    if(account==null) {
      throw new Error('Account is null');
    }
    if(transaction==null || transaction.Type!=TransactionType.Transfer || transaction.Amount==null || transaction.TransactionDate==null) {
      throw new Error('Invalid transfer transaction for AccountID='+account.AccountID);
    }
    if(transaction.Amount==0) {
      console.log('Transfer amount is zero for AccountID='+account.AccountID+', no balance record will be created/updated.');
      return null;
    }

    // Apply this transfer amount
    let { upsertRecord, compareRecord, createdRecord } = this.getUseableRecords(latest, previous, transaction.TransactionDate, account);

    // Add transaction ID to the description for de-duping prevention.
    let newDescription = transaction.Description ?? '';
    if(transaction.BrokerTransactionID!=null) {
      newDescription += ` ${this.transferMarker(transaction.BrokerTransactionID)}${transaction.Amount}]`;
    }
    if(upsertRecord.TransferDescription!=null) {
      // A transfer with a broker ID is matched on the ID alone, so a different description can't apply it twice.
      const alreadyApplied = transaction.BrokerTransactionID!=null
        ? upsertRecord.TransferDescription.includes(this.transferMarker(transaction.BrokerTransactionID))
        : upsertRecord.TransferDescription.includes(newDescription);
      if(alreadyApplied) {
          console.log(`Transfer transaction already applied to balance record for AccountID=${account.AccountID}, TxID=${transaction.BrokerTransactionID}, Date=${transaction.TransactionDate.toISOString().substring(0,10)}. Skipping.`);
        return null;
      }
    }

    // A record created for the transfer has no balance from the broker for that day. Carry the previous
    // balance forward with the transfer applied, rather than the previous balance alone, so the transfer
    // is not reported as a gain or loss on this day and the next.
    if(createdRecord && upsertRecord.Balance!=null) {
      upsertRecord.Balance += transaction.Amount;
    }

    upsertRecord.AddTransferAmount(compareRecord, transaction.Amount, newDescription);
    return upsertRecord;
  }

  // Get or create the appropriate AccountHistory records for the specified date.
  // Returns the record to upsert and the record to compare against (if any).
  private static getUseableRecords(
    latest: AccountHistory | null, 
    previous: AccountHistory | null, 
    forDate: Date | null, 
    account: Account
  ): { upsertRecord: AccountHistory, compareRecord: AccountHistory | null, createdRecord: boolean } {

    if(latest!=null) {
      // Check to see if the latest record is the date we want to use
      if(forDate!=null) {
        if(DateUtils.IsSameDay(latest.PeriodEnd, forDate)) {   
          return { upsertRecord: latest, compareRecord: previous, createdRecord: false };
        } 
      } else {
        if(latest.IsToday()) {
          return { upsertRecord: latest, compareRecord: previous, createdRecord: false };
        }
      }
    }
    let newRecord: AccountHistory = AccountHistory.CreateFromPrevious(account, latest, forDate);
    return { upsertRecord: newRecord, compareRecord: latest, createdRecord: true };
  }

  // Marker written into TransferDescription to identify a broker transaction, e.g. "[TxID:123,Amt:".
  private static transferMarker(brokerTransactionId: number): string {
    return `[TxID:${brokerTransactionId},Amt:`;
  }

}
