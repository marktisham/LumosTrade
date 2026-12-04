import { DataAccess } from '../../database/DataAccess';
import { Order } from '../../interfaces/Order';
import { OrderAction, OrderActionBuy, OrderActionSell, OrderActionBuyToCover, OrderActionSellShort } from '../../interfaces/OrderAction';
import { Account } from '../../interfaces/Account';
import { Position } from '../../interfaces/Position';
import { Quote } from '../../interfaces/Quote';
import { RoundUtil } from '../../utils/RoundUtil';
import { Trade } from '../../interfaces/Trade';

export interface SplitMatch {
  /** Multiplier applied to share quantities (2 for a 2:1 split, 1/3 for a 1:3 reverse split). */
  factor: number;
  /** Human readable ratio, e.g. "2:1" or "1:3". */
  label: string;
}

export class RepairOneOpenTrade {

  public static readonly REPAIR_ORDER_COMMENT_PREFIX = 'Incremental repair order';
  public static readonly MISSING_ORDER_COMMENT_PREFIX = 'Synthetic order created';

  private static readonly REPAIR_ORDER_OFFSET_MS = 1000;

  // Split detection limits. A quantity change only counts as a split when the broker's total cost
  // basis is unchanged; a transfer or an untracked buy/sell moves the basis along with the quantity.
  private static readonly MAX_SPLIT_RATIO = 50;
  private static readonly SPLIT_QUANTITY_TOLERANCE_SHARES = 1;
  private static readonly SPLIT_QUANTITY_TOLERANCE_PCT = 0.005;
  private static readonly SPLIT_BASIS_TOLERANCE_PCT = 0.35;

  // An order amount may differ from quantity * price by up to this much before it is restated.
  private static readonly ORDER_AMOUNT_TOLERANCE = 0.5;

  /**
   * Bring an open trade in line with the quantity the broker reports.
   *
   * The current quantity is taken from every order TradeImport would use for this trade, including
   * orders that are not assigned to it yet, so a repair that is already pending is not repeated.
   * A stock split is applied by rescaling the existing orders. Any other difference becomes a single
   * order at the market price, which leaves the trade's cost basis and gains undistorted.
   * Nothing is done when the orders already overshoot the position, since adding another order
   * would only compound whatever is stopping the pending ones from being assigned.
   *
   * @param targetQty signed broker quantity (negative for a short position, 0 when the position is gone)
   * @param brokerAvgCost the broker's average cost per share, used only to recognize splits
   * @param quote latest quote for the symbol, used to price the repair order
   * @returns true when orders were changed and trades need to be re-imported
   */
  public static async Repair(account: Account, trade: Trade, targetQty: number, brokerAvgCost: number | null, quote: Quote | null): Promise<boolean> {
    let orders: Order[] = (await DataAccess.GetOrdersForOpenTrade(account, trade))
      .filter(o => o.Action.IsLongTrade() === trade.LongTrade);
    if (orders.length === 0) {
      throw new Error(`No orders found for trade ${trade.TradeID} in account ${account.Name} (${account.AccountID}).`);
    }
    if ((trade.LongTrade && targetQty < 0) || (!trade.LongTrade && targetQty > 0)) {
      throw new Error(`Target quantity ${targetQty} does not match the direction of trade ${trade.TradeID} in account ${account.Name} (${account.AccountID}).`);
    }

    let currentQty = this.calculateSignedQuantity(orders);
    if (RoundUtil.EqualWithinPrecision(currentQty, targetQty)) {
      console.log(`Repair skipped: orders for ${trade.Symbol} in account ${account.AccountID} already total the target quantity ${targetQty}.`);
      return false;
    }

    if ((trade.LongTrade && currentQty < 0) || (!trade.LongTrade && currentQty > 0)) {
      console.warn(`Repair skipped: orders for ${trade.Symbol} in account ${account.Name} (${account.AccountID}) total ${currentQty}, which is past zero for trade ${trade.TradeID}. Orders waiting to be assigned to a trade need to be cleaned up first.`);
      return false;
    }

    const split = this.detectSplit(orders, currentQty, targetQty, brokerAvgCost);
    if (split) {
      for (const order of orders) {
        this.applySplitToOrder(order, split);
        await DataAccess.UpdateOrder(account, order);
      }
      currentQty = this.calculateSignedQuantity(orders);
      console.log(`Repair applied ${split.label} split to ${orders.length} orders: AccountID ${account.AccountID}, Symbol: ${trade.Symbol}. Quantity is now ${currentQty}, target ${targetQty}.`);
    }

    if (!RoundUtil.EqualWithinPrecision(currentQty, targetQty)) {
      const price = this.selectRepairPrice(orders, quote);
      const deltaOrder = this.createDeltaOrder(orders, currentQty, targetQty, price, new Date());
      await DataAccess.OrderInsert(account, deltaOrder);
      console.log(`Repair inserted manually adjusted order: AccountID ${account.AccountID}, Symbol: ${deltaOrder.Symbol}, Action: ${deltaOrder.Action.GetActionType()}, Qty: ${deltaOrder.Quantity}, Price: ${deltaOrder.ExecutedPrice.toFixed(4)}, Date: ${deltaOrder.ExecutedTime.toISOString()}. Trade target qty: ${targetQty}.`);
    } else if (orders.every(o => o.TradeID != null)) {
      // Nothing new for TradeImport to pick up, so restate the trade from its rescaled orders here.
      const restated = Trade.CreateOpenTradeFromOrders(orders, account, quote);
      await DataAccess.UpsertTrade(account, restated);
    }

    return true;
  }

  /**
   * Net signed share quantity of the orders: positive for a long position, negative for a short one.
   */
  private static calculateSignedQuantity(orders: Order[]): number {
    let qty = 0;
    for (const order of orders) {
      if (order.Action.IsBuy() || order.Action.IsBuyToCover()) {
        qty += order.Quantity;
      } else {
        qty -= order.Quantity;
      }
    }
    return RoundUtil.RoundForDB(qty)!;
  }

  /**
   * Decide whether the gap between our quantity and the broker's is a stock split.
   * Requires a whole-number ratio (forward or reverse) and a broker cost basis that still matches
   * the basis of the shares we hold. Returns null when the change is not a split.
   */
  private static detectSplit(orders: Order[], currentQty: number, targetQty: number, brokerAvgCost: number | null): SplitMatch | null {
    if (currentQty === 0 || targetQty === 0 || brokerAvgCost == null || brokerAvgCost <= 0) {
      return null;
    }

    const current = Math.abs(currentQty);
    const target = Math.abs(targetQty);
    const ratio = target / current;
    const n = Math.round(ratio >= 1 ? ratio : 1 / ratio);
    if (n < 2 || n > this.MAX_SPLIT_RATIO) {
      return null;
    }

    const forward = ratio >= 1;
    const factor = forward ? n : 1 / n;
    const expected = current * factor;
    const diff = Math.abs(expected - target);
    const closeEnough = diff <= this.SPLIT_QUANTITY_TOLERANCE_SHARES && diff <= target * this.SPLIT_QUANTITY_TOLERANCE_PCT;
    // A reverse split pays cash for the leftover fraction, so the broker holds the whole shares only.
    const wholeSharesOnly = !forward && RoundUtil.EqualWithinPrecision(target, Math.floor(expected + 0.0001));
    if (!closeEnough && !wholeSharesOnly) {
      return null;
    }

    let enteredQty = 0;
    let entryCost = 0;
    for (const order of orders) {
      if (order.Action.IsBuy() || order.Action.IsSellShort()) {
        enteredQty += order.Quantity;
        entryCost += order.Quantity * order.ExecutedPrice;
      }
    }
    if (enteredQty <= 0 || entryCost <= 0) {
      return null;
    }
    const ourBasis = current * (entryCost / enteredQty);
    const brokerBasis = target * brokerAvgCost;
    if (Math.abs(brokerBasis - ourBasis) > ourBasis * this.SPLIT_BASIS_TOLERANCE_PCT) {
      return null;
    }

    return { factor, label: forward ? `${n}:1` : `1:${n}` };
  }

  /**
   * Restate an order in post-split shares. The dollar amount of the order does not change.
   */
  private static applySplitToOrder(order: Order, split: SplitMatch): void {
    order.Quantity = RoundUtil.RoundForDB(order.Quantity * split.factor)!;
    order.ExecutedPrice = RoundUtil.RoundForDB(order.ExecutedPrice / split.factor)!;
    const restatedAmount = order.Quantity * order.ExecutedPrice;
    if (Math.abs(order.OrderAmount - restatedAmount) > this.ORDER_AMOUNT_TOLERANCE) {
      order.OrderAmount = RoundUtil.RoundForDB(restatedAmount)!;
    }

    const note = `Restated for ${split.label} split detected ${new Date().toISOString()}`;
    order.ManuallyAdjusted = true;
    order.AdjustedComment = order.AdjustedComment ? `${order.AdjustedComment}. ${note}` : note;
  }

  /**
   * Price for a repair order: the latest quote, else the most recent broker order in the trade,
   * else the most recent order of any kind.
   */
  private static selectRepairPrice(orders: Order[], quote: Quote | null): number {
    if (quote && quote.Price > 0) {
      return quote.Price;
    }
    for (let i = orders.length - 1; i >= 0; i--) {
      if (!orders[i].ManuallyAdjusted && orders[i].ExecutedPrice > 0) {
        return orders[i].ExecutedPrice;
      }
    }
    return orders[orders.length - 1].ExecutedPrice;
  }

  /**
   * Create the order that moves the trade from its current quantity to the target quantity.
   * Quantities are signed (negative for short positions).
   */
  private static createDeltaOrder(
    orders: Order[],
    currentQty: number,
    targetQty: number,
    price: number,
    now: Date
  ): Order {
    const lastOrder = orders[orders.length - 1];
    const deltaQty = targetQty - currentQty;

    let action: OrderAction;
    if (lastOrder.Action.IsLongTrade()) {
      action = deltaQty > 0 ? new OrderActionBuy() : new OrderActionSell();
    } else {
      action = deltaQty < 0 ? new OrderActionSellShort() : new OrderActionBuyToCover();
    }
    const adjustmentQty = RoundUtil.RoundForDB(Math.abs(deltaQty))!;
    const orderPrice = RoundUtil.RoundForDB(price)!;

    // The repair order must sort after every existing order. A null BrokerOrderID sorts first on an
    // equal ExecutedTime, which would put a reducing order ahead of the orders it reduces, and
    // ExecutedTime is stored with second precision, so stay at least a full second past the last order.
    const earliest = lastOrder.ExecutedTime.getTime() + this.REPAIR_ORDER_OFFSET_MS;
    const executedTime = new Date(Math.max(now.getTime(), earliest));

    const deltaOrder = new Order(
      null,
      null,
      lastOrder.Symbol,
      executedTime,
      action,
      adjustmentQty,
      orderPrice,
      RoundUtil.RoundForDB(adjustmentQty * orderPrice)!,
      0
    );
    deltaOrder.ManuallyAdjusted = true;
    deltaOrder.AdjustedComment = `${this.REPAIR_ORDER_COMMENT_PREFIX} to reach target trade quantity ${targetQty} as of ${executedTime.toISOString()}`;
    return deltaOrder;
  }

  // Create a missing order to match an open position on the broker.
  public static async CreateMissingOrder(account : Account, position: Position) : Promise<boolean> {
    if(position == null || position.Quantity == 0) {
        throw new Error(`Invalid position quantity ${position.Quantity} for symbol ${position.Symbol} in account ${account.Name} (${account.AccountID}).`);
    }

    // Create a buy order to match the open position
    let isLong : boolean = position.Quantity > 0;
    let qty : number = Math.abs(position.Quantity);
    let order : Order = new Order(
      null,
      null,
      position.Symbol,
      new Date(), // Use current date/time for the order
      isLong ? new OrderActionBuy() : new OrderActionSellShort(),
      qty,
      position.Price,
      qty * position.Price,
      0 // Assume no fees for this synthetic order
    );
    order.ManuallyAdjusted = true;
    order.AdjustedComment = `${this.MISSING_ORDER_COMMENT_PREFIX} to match open position for symbol ${position.Symbol} as of ${new Date().toISOString()}`;
    await DataAccess.OrderInsert(account, order);

    console.log(`Created missing order to match open position: AccountID ${account.AccountID}, Symbol: ${order.Symbol}, Action: ${order.Action.GetActionType()}, Qty: ${order.Quantity}, Price: ${order.ExecutedPrice.toFixed(4)}, Date: ${order.ExecutedTime.toISOString()}.`);
    return true;
  }

}
