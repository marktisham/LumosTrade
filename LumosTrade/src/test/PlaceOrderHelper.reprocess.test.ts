import { PlaceOrderHelper } from '../processor/Order/PlaceOrderHelper';
import { OrderStatus } from '../interfaces/OrderStatus';

describe('PlaceOrderHelper.AllowReprocess', () => {
  it('should place an order that was never placed', () => {
    expect(PlaceOrderHelper.AllowReprocess({ Status: null, BrokerOrderID: null })).toBe(true);
  });

  it('should place an order again once the broker confirms it is no longer live', () => {
    for (const status of [OrderStatus.CANCELLED, OrderStatus.EXPIRED, OrderStatus.REJECTED]) {
      expect(PlaceOrderHelper.AllowReprocess({ Status: status, BrokerOrderID: 123 })).toBe(true);
    }
  });

  it('should not place an order again while the old one may still fill', () => {
    for (const status of [OrderStatus.OPEN, OrderStatus.INDIVIDUAL_FILLS, OrderStatus.CANCEL_REQUESTED, OrderStatus.EXECUTED]) {
      expect(PlaceOrderHelper.AllowReprocess({ Status: status, BrokerOrderID: 123 })).toBe(false);
    }
    // Placed, but the broker's status wasn't one we recognize
    expect(PlaceOrderHelper.AllowReprocess({ Status: null, BrokerOrderID: 123 })).toBe(false);
  });
});

describe('PlaceOrderHelper.ProcessOrders', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should report an order for a broker Lumos cannot place orders with, without sending it', async () => {
    const { DataAccess } = require('../database/DataAccess');
    const { BrokerManager } = require('../processor/BrokerManager');
    const { ErrorHelper } = require('../utils/ErrorHelper');
    const { PlaceOrder } = require('../interfaces/PlaceOrder');
    const { OrderAction } = require('../interfaces/OrderAction');

    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(PlaceOrderHelper, 'RefreshOrderStatus').mockResolvedValue(undefined);
    jest.spyOn(PlaceOrderHelper as any, 'FetchQuotesForOrders').mockResolvedValue(new Map());
    jest.spyOn(DataAccess, 'GetAllPlaceOrders').mockResolvedValue([
      new PlaceOrder(6, 'SGOV', OrderAction.CreateFromActionType('BUY'), 100, 10, null, null, 1)
    ]);
    jest.spyOn(DataAccess, 'GetAccount').mockResolvedValue({ AccountID: 6, Name: 'Conservative' });
    const client = {
      SupportsPlacingOrders: () => false,
      GetBrokerName: () => 'Schwab',
      PreviewOrder: jest.fn(),
      PlaceOrder: jest.fn()
    };
    jest.spyOn(BrokerManager, 'MapAccountToBroker').mockResolvedValue(client);
    const upsertSpy = jest.spyOn(DataAccess, 'UpsertPlaceOrder').mockResolvedValue(undefined);
    const errorSpy = jest.spyOn(ErrorHelper, 'LogErrorForGCP').mockImplementation(() => {});

    await PlaceOrderHelper.ProcessOrders();

    expect(client.PreviewOrder).not.toHaveBeenCalled();
    expect(client.PlaceOrder).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0][0])).toMatch(/can't place orders with Schwab/);
  });
});
