import { Conductor } from '../processor/Conductor';
import { DataAccess } from '../database/DataAccess';
import { AccountImport } from '../processor/Account/AccountImport';
import { BrokerManager } from '../processor/BrokerManager';
import { AccountRefresh } from '../processor/Account/AccountRefresh';
import { LumosStateHelper } from '../utils/LumosStateHelper';

describe('Conductor refresh lock', () => {

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(BrokerManager, 'GetBrokerClients').mockReturnValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should report a refresh already running instead of starting a second one', async () => {
    const lockSpy = jest.spyOn(DataAccess, 'WithNamedLock').mockResolvedValue({ acquired: false });
    const importSpy = jest.spyOn(AccountImport, 'ImportAccounts').mockResolvedValue(undefined as any);

    const result = await Conductor.RefreshTheWorld(false, 0);

    expect(result.HasErrors()).toBe(true);
    expect(result.FormatFailures()).toMatch(/already running/);
    expect(importSpy).not.toHaveBeenCalled();
    expect(lockSpy).toHaveBeenCalledWith(expect.any(String), 120, expect.any(Function));
  });

  it('should not wait for the lock on a web app refresh', async () => {
    const lockSpy = jest.spyOn(DataAccess, 'WithNamedLock').mockResolvedValue({ acquired: false });

    await Conductor.RefreshTheWorld(true);
    await Conductor.RefreshAccountBalances();

    expect(lockSpy).toHaveBeenCalledTimes(2);
    expect(lockSpy.mock.calls.every(call => call[1] === 0)).toBe(true);
  });

  it('should run the refresh while holding the lock', async () => {
    jest.spyOn(DataAccess, 'WithNamedLock').mockImplementation(async (_name, _wait, fn) => ({ acquired: true, result: await fn() }));
    const getAccountsSpy = jest.spyOn(DataAccess, 'GetAccounts').mockResolvedValue([]);

    const result = await Conductor.RefreshAccountBalances();

    expect(result.HasErrors()).toBe(false);
    expect(getAccountsSpy).not.toHaveBeenCalled(); // no brokers
  });

  it('should not wait for a running refresh when asked not to, even for a full refresh', async () => {
    const lockSpy = jest.spyOn(DataAccess, 'WithNamedLock').mockResolvedValue({ acquired: false });

    await Conductor.RefreshTheWorld(false, 5, false);

    expect(lockSpy).toHaveBeenCalledWith(expect.any(String), 0, expect.any(Function));
  });

  it('should stop retrying a full refresh once it reaches its time limit', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(LumosStateHelper, 'IsDemoMode').mockReturnValue(false);
    jest.spyOn(DataAccess, 'WithNamedLock').mockImplementation(async (_name, _wait, fn) => ({ acquired: true, result: await fn() }));
    jest.spyOn(AccountImport, 'ImportAccounts').mockResolvedValue(undefined as any);
    const broker = { GetBrokerID: () => 1, GetBrokerName: () => 'Test' } as any;
    jest.spyOn(BrokerManager, 'GetBrokerClients').mockReturnValue([broker]);
    jest.spyOn(DataAccess, 'GetAccounts').mockResolvedValue([{ AccountID: 1, Name: 'A' } as any]);
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const processSpy = jest.spyOn(AccountRefresh, 'ProcessAccount').mockImplementation(async () => {
      now += 250 * 1000; // the first attempt runs past the time limit
      throw new Error('broker down');
    });

    const result = await Conductor.RefreshTheWorld(false, 5);

    expect(processSpy).toHaveBeenCalledTimes(1);
    expect(result.FormatFailures()).toMatch(/broker down/);
  });
});
