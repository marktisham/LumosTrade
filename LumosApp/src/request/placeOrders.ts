import { Request, Response } from 'express';
import { PlaceOrder, DataAccess, OrderAction, PlaceOrderHelper, BrokerManager, OrderStatus, Order, ErrorHelper } from 'lumostrade';
import { AppDataAccess } from '../database/AppDataAccess';

export type PlaceOrderResponse = {
  PlaceOrderID: number | null;
  AccountID: number;
  AccountName: string;
  BrokerOrderID: number | null;
  Symbol: string;
  Action: string;
  Price: number;
  CurrentPrice?: number | null;
  Quantity: number;
  OrderAmount: number;
  Status: string | null;
  LastUpdated: string | null;
};

/**
 * Cancel a placed order with its broker. Throws if it can't be cancelled, so the caller doesn't go on to change
 * or forget an order that is still live.
 */
async function cancelBrokerOrder(existingOrder: { AccountID: number; BrokerOrderID?: number | null; Symbol: string; Action: any; Quantity: number; Price: number; OrderAmount: number; Status?: OrderStatus | null }): Promise<void> {
  const client = await BrokerManager.MapAccountToBroker(existingOrder.AccountID);
  if (!client) {
    throw new Error(`No broker client for account ${existingOrder.AccountID}`);
  }
  const account = await DataAccess.GetAccount(existingOrder.AccountID);
  if (!account) {
    throw new Error(`Account ${existingOrder.AccountID} not found`);
  }
  const orderToCancel = new Order(
    existingOrder.BrokerOrderID!,
    null,
    existingOrder.Symbol,
    new Date(),
    existingOrder.Action,
    existingOrder.Quantity,
    existingOrder.Price,
    existingOrder.OrderAmount,
    0,
    existingOrder.Status ?? null
  );
  const cancelled = await client.CancelOrder(account, orderToCancel);
  if (!cancelled) {
    throw new Error(`The broker did not accept the cancel for order ${existingOrder.BrokerOrderID}`);
  }
}

/** Broker statuses of an order that is still live, at least in part. */
const isLiveAtBroker = (status?: OrderStatus | null) => status === OrderStatus.OPEN || status === OrderStatus.INDIVIDUAL_FILLS;

/** True if value has at most `places` decimal places (allowing for binary floating point noise). */
const hasAtMostDecimals = (value: number, places: number): boolean => {
  const scaled = value * Math.pow(10, places);
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
};

/**
 * Return an error message if price is not a valid limit price, otherwise null. Prices under $1 may have up to
 * 4 decimal places; prices of $1 or more at most 2 (what brokers accept for stock orders).
 */
export function validateOrderPrice(price: unknown): string | null {
  const value = typeof price === 'string' && price.trim() !== '' ? Number(price) : price;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 'Valid Price is required';
  }
  if (!hasAtMostDecimals(value, 4)) {
    return 'Price can have at most 4 decimal places';
  }
  if (value >= 1 && !hasAtMostDecimals(value, 2)) {
    return 'Prices of $1 or more can have at most 2 decimal places';
  }
  return null;
}

/** Return an error message if quantity is not a positive whole number of shares, otherwise null. */
export function validateOrderQuantity(quantity: unknown): string | null {
  const value = typeof quantity === 'string' && quantity.trim() !== '' ? Number(quantity) : quantity;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 'Valid Quantity is required';
  }
  if (!Number.isInteger(value)) {
    return 'Quantity must be a whole number of shares';
  }
  return null;
}

export default async function placeOrdersRequest(req: Request, res: Response) {
  try {
    // Handle GET requests for listing all place orders
    if (req.method === 'GET') {
      const sort = (req.query.sort as string) || 'Symbol';
      const dir = (req.query.dir as string) || 'asc';

      const orders = await AppDataAccess.GetPlaceOrders(sort, dir as 'asc' | 'desc');
      
      // Compute latest quote LastUpdated across returned rows (if any)
      let latestQuote: Date | null = null;
      for (const o of orders) {
        if (o.QuoteLastUpdated) {
          const d = o.QuoteLastUpdated instanceof Date ? o.QuoteLastUpdated : new Date(o.QuoteLastUpdated as any);
          if (!latestQuote || d > latestQuote) latestQuote = d;
        }
      }

      const response: PlaceOrderResponse[] = orders.map(order => ({
        PlaceOrderID: order.PlaceOrderID ?? null,
        AccountID: order.AccountID,
        AccountName: order.AccountName,
        BrokerOrderID: order.BrokerOrderID ?? null,
        Symbol: order.Symbol,
        Action: typeof order.Action === 'string' ? order.Action : order.Action.GetActionType(),
        Price: order.Price,
        CurrentPrice: order.CurrentPrice ?? null,
        Quantity: order.Quantity,
        OrderAmount: order.OrderAmount,
        Status: order.Status ?? null,
        LastUpdated: order.LastUpdated ? order.LastUpdated.toString() : null
      }));
      
      res.json({
        quotesAsOf: latestQuote ? latestQuote.toISOString() : null,
        orders: response
      });
      return;
    }

    // Handle POST requests for status refresh or adding a new order
    if (req.method === 'POST') {
      // Support an action=refreshStatus for refreshing PlaceOrder statuses from brokers
      const actionParam = (req.query.action as string) || (req.body && req.body.action);
      if (actionParam === 'refreshStatus') {
        try {
          await PlaceOrderHelper.RefreshOrderStatus();
          res.json({ success: true });
        } catch (err) {
          ErrorHelper.LogErrorForGCP(err, 'Failed to refresh place order status:');
          res.status(500).json({ error: 'Failed to refresh order status' });
        }
        return;
      }

      if (actionParam === 'processOrders') {
        try {
          // ProcessOrders reports each order it couldn't place rather than throwing
          const result = await PlaceOrderHelper.ProcessOrders();
          const errors: string[] = result && Array.isArray(result.errors) ? result.errors : [];
          res.json({ success: errors.length === 0, placed: result?.placed ?? 0, errors });
        } catch (err) {
          ErrorHelper.LogErrorForGCP(err, 'Failed to process orders');
          res.status(500).json({ error: 'Failed to process orders' });
        }
        return;
      }

      if (actionParam === 'clearExecuted') {
        try {
          await DataAccess.DeleteExecutedPlaceOrders();
          res.json({ success: true });
        } catch (err) {
          ErrorHelper.LogErrorForGCP(err, 'Failed to clear executed orders');
          res.status(500).json({ error: 'Failed to clear executed orders' });
        }
        return;
      }

      const { accountId, symbol, action, price, quantity } = req.body;

      // Validate required fields
      if (!accountId || isNaN(Number(accountId))) {
        res.status(400).json({ error: 'Valid AccountID is required' });
        return;
      }
      if (!symbol || typeof symbol !== 'string' || symbol.trim() === '') {
        res.status(400).json({ error: 'Symbol is required' });
        return;
      }
      if (!action || typeof action !== 'string') {
        res.status(400).json({ error: 'Action is required' });
        return;
      }
      const priceError = validateOrderPrice(price);
      if (priceError) {
        res.status(400).json({ error: priceError });
        return;
      }
      const quantityError = validateOrderQuantity(quantity);
      if (quantityError) {
        res.status(400).json({ error: quantityError });
        return;
      }

      // Only brokers Lumos can place orders with
      const brokerClient = await BrokerManager.MapAccountToBroker(Number(accountId));
      if (!brokerClient) {
        res.status(400).json({ error: `Account ${accountId} not found` });
        return;
      }
      if (!brokerClient.SupportsPlacingOrders()) {
        res.status(400).json({ error: `Lumos can't place orders with ${brokerClient.GetBrokerName()} yet. Choose an E*TRADE account.` });
        return;
      }

      // Create new PlaceOrder object
      const orderAction = OrderAction.CreateFromActionType(action.toUpperCase());
      if (!orderAction) {
        res.status(400).json({ error: 'Invalid action type' });
        return;
      }
      
      const newOrder = new PlaceOrder(
        Number(accountId),
        symbol.trim().toUpperCase(),
        orderAction,
        Number(price),
        Number(quantity),
        null,
        null,
        null,
        new Date()
      );

      await DataAccess.UpsertPlaceOrder(newOrder);

      // Fetch back with account name
      const orders = await AppDataAccess.GetPlaceOrders('Symbol', 'asc');
      const insertedOrder = orders.find(o => o.PlaceOrderID === newOrder.PlaceOrderID);
      
      if (!insertedOrder) {
        res.status(500).json({ error: 'Failed to retrieve inserted order' });
        return;
      }

      const response: PlaceOrderResponse = {
        PlaceOrderID: insertedOrder.PlaceOrderID ?? null,
        AccountID: insertedOrder.AccountID,
        AccountName: insertedOrder.AccountName,
        BrokerOrderID: insertedOrder.BrokerOrderID ?? null,
        Symbol: insertedOrder.Symbol,
        Action: typeof insertedOrder.Action === 'string' ? insertedOrder.Action : insertedOrder.Action.GetActionType(),
        Price: insertedOrder.Price,
        Quantity: insertedOrder.Quantity,
        OrderAmount: insertedOrder.OrderAmount,
        Status: insertedOrder.Status ?? null,
        LastUpdated: insertedOrder.LastUpdated ? insertedOrder.LastUpdated.toString() : null
      };
      
      res.json(response);
      return;
    }

    // Handle PATCH requests for updating an existing order
    if (req.method === 'PATCH') {
      const pathParts = req.path.split('/');
      const id = pathParts[pathParts.length - 1];

      if (!id || isNaN(Number(id))) {
        res.status(400).json({ error: 'Invalid ID' });
        return;
      }

      const orderId = Number(id);
      const { price, quantity } = req.body;

      const priceError = validateOrderPrice(price);
      if (priceError) {
        res.status(400).json({ error: priceError });
        return;
      }
      const quantityError = validateOrderQuantity(quantity);
      if (quantityError) {
        res.status(400).json({ error: quantityError });
        return;
      }

      // Fetch the existing order
      const orders = await AppDataAccess.GetPlaceOrders('Symbol', 'asc');
      const existingOrder = orders.find(o => o.PlaceOrderID === orderId);
      
      if (!existingOrder) {
        res.status(404).json({ error: 'Order not found' });
        return;
      }

      // An executed order is done; changing it would place it again
      if (existingOrder.Status === OrderStatus.EXECUTED) {
        res.status(409).json({ error: 'This order has already executed, so it can no longer be changed.', code: 'EXECUTED' });
        return;
      }

      // An order that is live at the broker must be cancelled before it changes; otherwise the broker keeps the
      // old order while we show the new one, and the new one would be placed once the old one is gone.
      const cancelExisting = !!req.body && (req.body.cancelExisting === true || req.body.cancelExisting === 'true');
      let status = existingOrder.Status ?? null;
      if (existingOrder.BrokerOrderID && isLiveAtBroker(existingOrder.Status)) {
        if (!cancelExisting) {
          res.status(409).json({ error: 'This order is open with the broker. Confirm cancelling it to save changes.', code: 'CONFIRM_CANCEL' });
          return;
        }
        try {
          await cancelBrokerOrder(existingOrder);
          console.log(`Requested cancel of order with BrokerOrderID=${existingOrder.BrokerOrderID} before modifying`);
        } catch (err) {
          ErrorHelper.LogErrorForGCP(err, 'Failed to cancel order before modifying');
          const message = err instanceof Error ? err.message : String(err);
          res.status(502).json({ error: `Could not cancel the open order with the broker, so nothing was changed: ${message}` });
          return;
        }
        // Not placed again until the broker confirms the cancel (see PlaceOrderHelper.AllowReprocess)
        status = OrderStatus.CANCEL_REQUESTED;
      }

      // Update the order with new values
      const updatedOrder = new PlaceOrder(
        existingOrder.AccountID,
        existingOrder.Symbol,
        existingOrder.Action,
        Number(price),
        Number(quantity),
        status,
        existingOrder.BrokerOrderID,
        orderId,
        new Date()
      );

      await DataAccess.UpsertPlaceOrder(updatedOrder);

      // Refresh statuses from brokers to ensure current state
      try {
        await PlaceOrderHelper.RefreshOrderStatus();
      } catch (err) {
        ErrorHelper.LogErrorForGCP(err, 'Failed to refresh order status after modification');
      }

      // Fetch back the updated order
      const updatedOrders = await AppDataAccess.GetPlaceOrders('Symbol', 'asc');
      const finalOrder = updatedOrders.find(o => o.PlaceOrderID === orderId);
      
      if (!finalOrder) {
        res.status(500).json({ error: 'Failed to retrieve updated order' });
        return;
      }

      const response: PlaceOrderResponse = {
        PlaceOrderID: finalOrder.PlaceOrderID ?? null,
        AccountID: finalOrder.AccountID,
        AccountName: finalOrder.AccountName,
        BrokerOrderID: finalOrder.BrokerOrderID ?? null,
        Symbol: finalOrder.Symbol,
        Action: typeof finalOrder.Action === 'string' ? finalOrder.Action : finalOrder.Action.GetActionType(),
        Price: finalOrder.Price,
        Quantity: finalOrder.Quantity,
        OrderAmount: finalOrder.OrderAmount,
        Status: finalOrder.Status ?? null,
        LastUpdated: finalOrder.LastUpdated ? finalOrder.LastUpdated.toString() : null
      };
      
      res.json(response);
      return;
    }

    // Handle DELETE requests for deleting an order
    if (req.method === 'DELETE') {
      // Extract ID from path
      const pathParts = req.path.split('/');
      const id = pathParts[pathParts.length - 1];

      if (!id || isNaN(Number(id))) {
        res.status(400).json({ error: 'Invalid ID' });
        return;
      }

      const orderId = Number(id);

      // Fetch the existing order to check if it needs to be cancelled
      const orders = await AppDataAccess.GetPlaceOrders('Symbol', 'asc');
      const existingOrder = orders.find(o => o.PlaceOrderID === orderId);
      
      // Cancel a live broker order first. If that fails, keep the row: deleting it would leave a live order
      // that nothing tracks.
      if (existingOrder && existingOrder.BrokerOrderID && isLiveAtBroker(existingOrder.Status)) {
        try {
          await cancelBrokerOrder(existingOrder);
          console.log(`Requested cancel of order with BrokerOrderID=${existingOrder.BrokerOrderID} before deletion`);
        } catch (err) {
          ErrorHelper.LogErrorForGCP(err, 'Failed to cancel order before deletion');
          const message = err instanceof Error ? err.message : String(err);
          res.status(502).json({ error: `Could not cancel the open order with the broker, so it was not deleted: ${message}` });
          return;
        }
      }

      // Create a minimal PlaceOrder object for deletion
      const { OrderActionBuy } = require('lumostrade');
      const orderToDelete = new PlaceOrder(
        1, // dummy accountId
        'DUMMY', // dummy symbol
        new OrderActionBuy(), // dummy action
        1, // dummy price
        1, // dummy quantity
        null,
        null,
        orderId,
        null
      );

      await DataAccess.DeletePlaceOrder(orderToDelete);
      res.json({ success: true });
      return;
    }

    // Method not allowed
    res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    ErrorHelper.LogErrorForGCP(error, 'Error in placeOrdersRequest');
    res.status(500).json({ error: 'Internal server error' });
  }
}
