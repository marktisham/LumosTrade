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
