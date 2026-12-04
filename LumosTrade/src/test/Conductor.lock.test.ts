import { Conductor } from '../processor/Conductor';
import { DataAccess } from '../database/DataAccess';
import { AccountImport } from '../processor/Account/AccountImport';
import { BrokerManager } from '../processor/BrokerManager';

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
});
