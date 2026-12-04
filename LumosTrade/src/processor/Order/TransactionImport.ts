import { DataAccess } from '../../database/DataAccess';
import { Account } from '../../interfaces/Account';
import { BrokerClient } from '../../interfaces/BrokerClient';
import { Transaction, TransactionType } from '../../interfaces/Transaction';
import { Order } from '../../interfaces/Order';
import { OrderAction, OrderActionBuy, OrderActionSell } from '../../interfaces/OrderAction';
import { RoundUtil } from '../../utils/RoundUtil';
import { AccountImport } from '../Account/AccountImport';
import { loadModuleConfig } from '../../utils/moduleConfig';
import { DateUtils } from '../../utils/DateUtils';

export class TransactionImport {

  // Prefix of the comment on the adjustment orders that represent a symbol transfer.
  public static readonly TRANSFER_COMMENT_PREFIX = 'Transferred ';

  // A quote is accepted as the market price for a transaction dated within this many hours of it.
  private static readonly QUOTE_MAX_AGE_HOURS = 36;

  // Brokers can post a transaction days after its transaction date, so each import looks back this many
  // days before the previous import. Transactions already applied are recognized and skipped.
  public static readonly LOOKBACK_DAYS = 7;

  public static async Import(broker: BrokerClient, account: Account): Promise<Date | null> {

    // Don't re-import more then we have to.
    let fromDateUTC: Date | null = account.LatestBrokerTransactionDate
      ? new Date(account.LatestBrokerTransactionDate.getTime() - TransactionImport.LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
      : null;
    if(fromDateUTC == null) {
        const maxImportDays = process.env.MAX_IMPORT_DAYS ? parseInt(process.env.MAX_IMPORT_DAYS, 10) : Number(loadModuleConfig().get('LumosTrade.defaultMaxImportDays'));
        if (!maxImportDays || maxImportDays <= 0) {
          throw new Error(`maxImportDays must be a positive number. Got: ${maxImportDays}`);
        }
        const maxImportMs = maxImportDays * 24 * 60 * 60 * 1000;
        fromDateUTC = new Date(Date.now() - maxImportMs);
        
        // Limit history to the earliest date for which we have balance info from AccountHistory
        const earliestHistoryDate = await DataAccess.GetEarliestAccountHistoryDate(account);
        if (earliestHistoryDate) {
          // Use the max of fromDateUTC and earliestHistoryDate
          fromDateUTC = fromDateUTC > earliestHistoryDate ? fromDateUTC : earliestHistoryDate;
          console.log(`Using earliest AccountHistory date (${earliestHistoryDate.toISOString()}) as fromDateUTC for account ${account.Name} (${account.AccountID}).`);
        }
    }
    let latestAccountTxId: number | null = account.LatestBrokerTransactionID ?? 0;

    console.log(`Fetching transactions for account ${account.Name} (${account.AccountID}) from date ${fromDateUTC.toISOString()}.`);
    const txs : Transaction[] = await broker.GetTransactions(account,fromDateUTC);

    // Record the import start time and use that as the latest transaction date, even
    // if we didn't see transactions up to that date. The next import starts LOOKBACK_DAYS before it.
    const importStartUTC: Date = new Date();
    let latestBrokerTxId: number | null = null;
    let earliestTransactionDate: Date | null = null;
    let counts = {
        transactions: 0,
        symbolTransfers: 0,
        accountTransfers: 0,
        dividends: 0
    };

    for(const tx of txs) {
        // Transaction IDs are not compared with the latest ID seen: a transaction posted late can carry a
        // lower ID than one already processed. Each transaction is matched against what it already created.
        if(latestBrokerTxId==null || tx.BrokerTransactionID > latestBrokerTxId) {
          latestBrokerTxId = tx.BrokerTransactionID;
        }

        // Check to make sure we're not reprocessing an existing transaction.
        if(await this.wasTransactionProcessed(account, tx)) {
            continue;
        }

        switch (tx.Type) {
          case TransactionType.Transfer:
            if(tx.Symbol!=null) {
              if(await this.processSymbolTransfer(account, tx)) {
                  counts.symbolTransfers++;
                  counts.transactions++;
                  // Track the earliest transaction date only if successfully processed
                  if(earliestTransactionDate==null || tx.TransactionDate < earliestTransactionDate) {
                    earliestTransactionDate = tx.TransactionDate;
                  }
              }
            } else {
              if(await this.processAccountFundsTransfer(account, tx)) {
                  counts.accountTransfers++;
                  counts.transactions++;
                  // Track the earliest transaction date only if successfully processed
                  if(earliestTransactionDate==null || tx.TransactionDate < earliestTransactionDate) {
                    earliestTransactionDate = tx.TransactionDate;
                  }
              }
            }
            break;
          case TransactionType.Dividend:
            if(await TransactionImport.processDividendTransaction(account, tx)) {
                counts.dividends++;
                counts.transactions++;
                // Track the earliest transaction date only if successfully processed
                if(earliestTransactionDate==null || tx.TransactionDate < earliestTransactionDate) {
                  earliestTransactionDate = tx.TransactionDate;
                }
            }
            break;
          default:
            // Should not be possible due to filtering during fetch
            console.warn(`Skipping unsupported transaction type: ${tx.Type}`);
            break;
        }
    }

    // Set latest processed transaction ID and date on account to avoid re-processing next time.
    // Use whichever BrokerTxId is greatest: the one we started with on the account
    // (latestAccountTxId) or the latest observed in this import (latestBrokerTxId).
    const finalLatestBrokerTxId: number | null = latestBrokerTxId != null
      ? Math.max(latestBrokerTxId, latestAccountTxId ?? 0)
      : (latestAccountTxId ?? 0);
    await DataAccess.SetAccountLatestBrokerTransaction(account, finalLatestBrokerTxId, importStartUTC);

    // Persist this in case this import is called again (e.g. simulation runs)
    account.LatestBrokerTransactionID = finalLatestBrokerTxId;
    account.LatestBrokerTransactionDate = importStartUTC;

    console.log(`Processed ${counts.transactions} new transactions for account ${account.Name} (${account.AccountID}): ${counts.symbolTransfers} symbol transfers, ${counts.accountTransfers} account transfers, ${counts.dividends} dividends.`);
    return earliestTransactionDate;
  }

  private static async wasTransactionProcessed(account: Account, tx: Transaction): Promise<boolean> {
    if(tx.Symbol!=null) {
      let order : Order | null = await DataAccess.GetOrderForTransaction(account, tx);
      if(order != null) {
        console.log(`Transaction (${tx.Type}) already processed, skipping. Symbol: ${tx.Symbol}, Date: ${tx.TransactionDate}, ID ${tx.BrokerTransactionID}.`);
        return true;
      }
      return false; 
    }
    return false;
  }

  private static async processSymbolTransfer(account: Account, tx: Transaction): Promise<boolean> {
    // We only get a quantity, not a price, on symbol transfers, so the price has to be estimated.
    // A transfer is recorded as a sell in one account and a buy in the other. Both sides must use the
    // same price so the gain realized in the source account and the cost basis in the destination
    // account net out, and that price should be the market price at the time of the transfer.
    if(tx.Symbol==null) {
      throw new Error(`Symbol transfer transaction missing Symbol. TransactionID: ${tx.BrokerTransactionID}, Quantity: ${tx.Quantity}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
    }
    if(tx.Quantity==null || tx.Quantity==0) {
      throw new Error(`Symbol transfer transaction missing Quantity. TransactionID: ${tx.BrokerTransactionID}, Symbol: ${tx.Symbol}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
    }

    // Adjust the account by adding or removing the transfer quantity via a simulated order
    const orderAction: OrderAction = tx.Quantity < 0 ? new OrderActionSell() : new OrderActionBuy();
    const quantity = RoundUtil.RoundForDB(Math.abs(tx.Quantity))!;

    // If this app ever becomes multi-tenant the price lookups need to be scoped to the user's tenant.
    const estimate = await this.estimateTransferPrice(account, tx.Symbol, tx.TransactionDate, orderAction, quantity);
    if(estimate==null) {
      console.warn(`No price found for symbol ${tx.Symbol} near transfer date ${tx.TransactionDate}. Skipping symbol transfer. TransactionID: ${tx.BrokerTransactionID}, Quantity: ${tx.Quantity}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
      return false;
    }
    const price = RoundUtil.RoundForDB(estimate.price)!;
    const amount = RoundUtil.RoundForDB(quantity * price)!;

    let actionDesc: string = `${TransactionImport.TRANSFER_COMMENT_PREFIX}${quantity} ${tx.Symbol} `;
    actionDesc+= tx.Quantity < 0 ? `out of account ${account.Name}.` : `into account ${account.Name}.`;
    actionDesc+= ` Used best guess price $${price} from ${estimate.source}. Broker Description: ${tx.Description}`;

    // The shares move value in or out of the account the same way a cash transfer does, so record it in the
    // account history. Otherwise the change in balance is reported as a gain or loss. This is written before
    // the order: the order is what marks the transaction as processed, and the history entry is de-duplicated
    // on the transaction ID if this has to run again.
    const historyTx = TransactionImport.BuildSymbolTransferHistoryTransaction(tx.BrokerTransactionID, tx.TransactionDate, tx.Symbol, tx.Quantity, price, tx.Description);
    await AccountImport.AddAccountTransfer(account, historyTx);

    await this.insertAdjustmentOrder(
      account,          // account
      tx,               // transaction
      orderAction,      // action
      quantity,         // quantity
      price,            // executedPrice
      amount,           // orderAmount
      actionDesc        // adjustedComment
    );

    console.log(actionDesc);
    return true;
  }

  /**
   * Build the cash-equivalent transfer recorded in account history for a symbol transfer.
   * The amount is positive when shares come into the account and negative when they leave it.
   *
   * @param signedQuantity shares moved, negative when they leave the account
   * @param price per-share price used for the transfer orders
   */
  public static BuildSymbolTransferHistoryTransaction(
    brokerTransactionId: number,
    transactionDate: Date,
    symbol: string,
    signedQuantity: number,
    price: number,
    brokerDescription: string | null
  ): Transaction {
    const quantity = RoundUtil.RoundForDB(Math.abs(signedQuantity))!;
    const amount = RoundUtil.RoundForDB(quantity * price * (signedQuantity < 0 ? -1 : 1))!;
    const direction = signedQuantity < 0 ? 'out' : 'in';
    let description = `${quantity} ${symbol} transferred ${direction} at $${price}`;
    if (brokerDescription != null && brokerDescription.trim() !== '') {
      description += ` (${brokerDescription.trim()})`;
    }
    return new Transaction(null, brokerTransactionId, transactionDate, description, TransactionType.Transfer, null, null, null, amount);
  }

  /**
   * Estimate the per-share price for a symbol transfer. In order of preference:
   * 1. The price already used by the other side of the same transfer.
   * 2. The market price around the transfer date (see estimateMarketPrice).
   */
  private static async estimateTransferPrice(
    account: Account,
    symbol: string,
    transferDate: Date,
    action: OrderAction,
    quantity: number
  ): Promise<{ price: number; source: string } | null> {
    const otherSideAction: OrderAction = action.IsBuy() ? new OrderActionSell() : new OrderActionBuy();
    const otherSide = await DataAccess.GetMatchingTransferOrder(account, symbol, otherSideAction, quantity, transferDate, TransactionImport.TRANSFER_COMMENT_PREFIX);
    if (otherSide != null && otherSide.ExecutedPrice > 0) {
      return { price: otherSide.ExecutedPrice, source: 'the other side of this transfer' };
    }
    return this.estimateMarketPrice(symbol, transferDate);
  }

  /**
   * Estimate the market price of a symbol at a point in time. In order of preference:
   * 1. The latest quote, when it was taken within QUOTE_MAX_AGE_HOURS of the date.
   * 2. The end-of-day price recorded in trade history on or shortly before the date.
   * 3. The most recent broker order for the symbol in any account.
   * 4. The most recent order of any kind. Adjustment orders (repairs, transfers, dividends) carry
   *    estimated prices, so they are only a last resort.
   */
  private static async estimateMarketPrice(symbol: string, date: Date): Promise<{ price: number; source: string } | null> {
    const quote = await DataAccess.GetLatestQuoteForSymbol(symbol);
    const quoteMaxAgeMs = TransactionImport.QUOTE_MAX_AGE_HOURS * 60 * 60 * 1000;
    if (quote != null && quote.Price > 0 && quote.LastUpdated != null && Math.abs(quote.LastUpdated.getTime() - date.getTime()) <= quoteMaxAgeMs) {
      return { price: quote.Price, source: `quote at ${quote.LastUpdated.toISOString()}` };
    }

    const easternDate = DateUtils.ToDateStringInTimeZone(date, 'America/New_York');
    if (easternDate != null) {
      const historical = await DataAccess.GetHistoricalPriceForSymbol(symbol, easternDate);
      if (historical != null) {
        return { price: historical.price, source: `closing price on ${DateUtils.formatDateOnly(historical.date)}` };
      }
    }

    const brokerOrder = await DataAccess.GetLatestOrderForSymbolAllAccounts(symbol, date, true);
    if (brokerOrder != null && brokerOrder.ExecutedPrice > 0) {
      return { price: Math.abs(brokerOrder.ExecutedPrice), source: `order executed ${brokerOrder.ExecutedTime.toISOString()}` };
    }

    const anyOrder = await DataAccess.GetLatestOrderForSymbolAllAccounts(symbol, date);
    if (anyOrder != null && anyOrder.ExecutedPrice > 0) {
      return { price: Math.abs(anyOrder.ExecutedPrice), source: `adjustment order dated ${anyOrder.ExecutedTime.toISOString()}` };
    }

    return null;
  }

  private static async processAccountFundsTransfer(account: Account, tx: Transaction): Promise<boolean> {
      console.log(`Processing funds transfer for Account ${account.Name} (${account.AccountID}): Amount: ${tx.Amount}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
      return await AccountImport.AddAccountTransfer(account, tx);
  }

  private static async processDividendTransaction(account: Account, tx: Transaction): Promise<boolean> {
    if(tx.Amount==null || tx.Amount >=0 ) {
        console.error(`Dividend transaction must have negative Amount. Got: ${tx.Amount}. TransctionID: ${tx.BrokerTransactionID}, Symbol: ${tx.Symbol}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
        return false;
    }
    if(tx.Symbol==null) {
        console.error(`Dividend transaction must have a Symbol. TransctionID: ${tx.BrokerTransactionID}, Amount: ${tx.Amount}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
        return false;
    }
    if(tx.TransactionDate==null) {
        console.error(`Dividend transaction must have a TransactionDate. TransctionID: ${tx.BrokerTransactionID}, Symbol: ${tx.Symbol}, Amount: ${tx.Amount}, Desc: ${tx.Description}`);
        return false;
    }
    let adjustedComment = `Dividend: ${tx.Description}`;

    // Calculate quantity and price to use. (Etrade sometimes returns incomplete data here).
    let amount = tx.Amount;
    let quantity : number = tx.Quantity ?? 0;
    let price : number = tx.Price ?? 0;

    // If we didn't get quantity or price, try to infer it from the other and the amount.
    if(quantity == 0 && price !=0) {
        quantity = amount / price;
    } else if (price == 0 && quantity !=0) { 
        price = amount / quantity;
    }

    // If we still don't have quantity or price, estimate the market price at the time of the dividend.
    if(price == 0) {
      const estimate = await this.estimateMarketPrice(tx.Symbol, tx.TransactionDate);
      if(estimate==null) {
        console.warn(`Unable to determine price for dividend transaction. Skipping. Symbol: ${tx.Symbol}, Amount: ${tx.Amount}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
        return false;
      }
      price = estimate.price;
      adjustedComment+=". NOTE: price unavailable so using best guess amount of " + price + " from " + estimate.source;
      quantity = amount / price;
    }

    // Give up if we still have nothing.
    if(quantity == 0 || price == 0) {
        console.warn(`Unable to determine quantity and price for dividend transaction. Skipping. Symbol: ${tx.Symbol}, Amount: ${tx.Amount}, Date: ${tx.TransactionDate}, Desc: ${tx.Description}`);
        return false;
    }

    // Clean up the values
    quantity = Math.abs(quantity);  
    price = Math.abs(price);
    amount = Math.abs(amount);  
    quantity = RoundUtil.RoundForDB(quantity)!;
    price = RoundUtil.RoundForDB(price)!;
    amount = RoundUtil.RoundForDB(amount)!;

    // Insert new order representing this dividend
    await this.insertAdjustmentOrder(
      account,                 // account
      tx,                      // transaction
      new OrderActionBuy(),    // action
      quantity,                // quantity
      price,                   // executedPrice
      amount,                  // orderAmount
      adjustedComment          // adjustedComment
    );
    return true;
  }

  private static async insertAdjustmentOrder(
    account: Account,
    transaction: Transaction,
    action: OrderAction,
    quantity: number,
    executedPrice: number,
    orderAmount: number,
    adjustedComment: string
  ): Promise<void> {
    if(transaction.Symbol==null) {
      throw new Error('Cannot insert adjustment order with null symbol.');
    }

    const newOrder = new Order(
      null,                           // BrokerOrderID
      null,                           // BrokerOrderStep
      transaction.Symbol,             // Symbol
      transaction.TransactionDate,    // ExecutedTime
      action,                         // Action
      quantity,                       // Quantity
      executedPrice,                  // ExecutedPrice
      orderAmount,                    // OrderAmount
      0,                              // Fees
      null,                           // OrderID (optional)
      null                            // TradeID (optional)
    );
    newOrder.ManuallyAdjusted = true;
    newOrder.AdjustedComment = adjustedComment;
    newOrder.BrokerTransactionID = transaction.BrokerTransactionID;

    await DataAccess.OrderInsert(account, newOrder);
  }

  
}

