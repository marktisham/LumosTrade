import { validateOrderPrice, validateOrderQuantity } from '../request/placeOrders';

describe('validateOrderPrice', () => {
  it('should accept prices with up to 2 decimals, or up to 4 under $1', () => {
    for (const price of [0.4567, 0.0001, 0.5, 1, 2.3, 123.45, 9999.99, '0.4567', '12.50']) {
      expect(validateOrderPrice(price)).toBeNull();
    }
  });

  it('should reject missing, non-positive and non-finite prices', () => {
    for (const price of [undefined, null, '', 'abc', 0, -1, NaN, Infinity]) {
      expect(validateOrderPrice(price)).toBe('Valid Price is required');
    }
  });

  it('should reject too many decimal places', () => {
    expect(validateOrderPrice(0.12345)).toMatch(/at most 4 decimal places/);
    expect(validateOrderPrice(1.234)).toMatch(/\$1 or more can have at most 2 decimal places/);
    expect(validateOrderPrice(12.001)).toMatch(/at most 2 decimal places/);
  });
});

describe('validateOrderQuantity', () => {
  it('should accept positive whole numbers', () => {
    for (const quantity of [1, 10, 1000, '25']) {
      expect(validateOrderQuantity(quantity)).toBeNull();
    }
  });

  it('should reject fractional and non-positive quantities', () => {
    expect(validateOrderQuantity(10.6)).toMatch(/whole number/);
    expect(validateOrderQuantity('10.6')).toMatch(/whole number/);
    for (const quantity of [undefined, null, '', 0, -5, 'abc']) {
      expect(validateOrderQuantity(quantity)).toBe('Valid Quantity is required');
    }
  });
});
