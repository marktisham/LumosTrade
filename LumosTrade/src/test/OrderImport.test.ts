import { OrderImport } from '../processor/Order/OrderImport';
import { DataAccess } from '../database/DataAccess';
import { Order } from '../interfaces/Order';
import { OrderActionBuy } from '../interfaces/OrderAction';

const account = () => ({ AccountID: 1, Name: 'Test' } as any);

const order = (time: string, brokerOrderId: number | null): Order =>
  new Order(brokerOrderId, brokerOrderId == null ? null : 1, 'SPY', new Date(time), new OrderActionBuy(), 1, 700, 700, 0);

describe('OrderImport.Import', () => {

  let getOrders: jest.Mock;
  let mostRecentSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.MAX_IMPORT_DAYS = '365';
    getOrders = jest.fn().mockResolvedValue([]);
    mostRecentSpy = jest.spyOn(DataAccess, 'GetMostRecentOrder');
    jest.spyOn(DataAccess, 'FindNewOrders').mockResolvedValue([]);
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.MAX_IMPORT_DAYS;
  });

  const broker = () => ({ GetOrders: getOrders, GetBrokerName: () => 'Test' } as any);

  it('should start from the most recent broker order, not a later repair or transfer order', async () => {
    mostRecentSpy.mockImplementation(async (_account: any, _symbol: any, _before: any, brokerOrdersOnly?: boolean) =>
      brokerOrdersOnly ? order('2026-11-16T20:06:57Z', 478) : order('2026-11-30T15:17:43Z', null));

    const firstImport = await OrderImport.Import(broker(), account());

    expect(firstImport).toBe(false);
    expect(getOrders.mock.calls[0][1]).toEqual(new Date('2026-11-16T20:06:57Z'));
  });

  it('should not treat an account holding only orders created here as a first import', async () => {
    mostRecentSpy.mockImplementation(async (_account: any, _symbol: any, _before: any, brokerOrdersOnly?: boolean) =>
      brokerOrdersOnly ? null : order('2025-12-29T23:11:46Z', null));

    const firstImport = await OrderImport.Import(broker(), account());

    expect(firstImport).toBe(false);
    const fromDate: Date = getOrders.mock.calls[0][1];
    // Falls back to the maximum import window.
    expect(Date.now() - fromDate.getTime()).toBeGreaterThan(364 * 24 * 60 * 60 * 1000);
  });

  it('should report a first import when the account has no orders', async () => {
    mostRecentSpy.mockResolvedValue(null);

    expect(await OrderImport.Import(broker(), account())).toBe(true);
  });

});
