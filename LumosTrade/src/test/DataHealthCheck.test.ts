import { DataHealthCheck, DataHealthIssue } from '../database/DataHealthCheck';
import { ErrorHelper } from '../utils/ErrorHelper';

const issue = (check: string, accountId: number | null, detail: string): DataHealthIssue => ({ Check: check, AccountID: accountId, Detail: detail });

describe('DataHealthCheck.FormatIssues', () => {
  it('should report nothing when there are no issues', () => {
    expect(DataHealthCheck.FormatIssues([])).toBeNull();
  });

  it('should group issues by check', () => {
    const report = DataHealthCheck.FormatIssues([
      issue('Open trades without a recent quote', 1, 'AAPL (trade 5): no quote'),
      issue('Recent orders left out of trade results', 3, 'EDV: 3 order(s)'),
      issue('Open trades without a recent quote', 2, 'MSFT (trade 6): last quote 2026-11-01')
    ])!;

    expect(report).toBe([
      'Data health check found 3 issue(s):',
      'Open trades without a recent quote (2):',
      '  - Account 1: AAPL (trade 5): no quote',
      '  - Account 2: MSFT (trade 6): last quote 2026-11-01',
      'Recent orders left out of trade results (1):',
      '  - Account 3: EDV: 3 order(s)'
    ].join('\n'));
  });

  it('should list at most 20 issues per check', () => {
    const issues = Array.from({ length: 25 }, (_, i) => issue('Check', 1, `issue ${i}`));
    const report = DataHealthCheck.FormatIssues(issues)!;
    expect(report).toContain('issue 19');
    expect(report).not.toContain('issue 20');
    expect(report).toContain('...and 5 more');
  });
});

describe('DataHealthCheck.RunAndReport', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should log the issues found as one error', async () => {
    jest.spyOn(DataHealthCheck, 'Run').mockResolvedValue([issue('Check', 4, 'something')]);
    const errorSpy = jest.spyOn(ErrorHelper, 'LogErrorForGCP').mockImplementation(() => {});

    const issues = await DataHealthCheck.RunAndReport();

    expect(issues).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('Account 4: something');
  });

  it('should log no error when the data is healthy', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(DataHealthCheck, 'Run').mockResolvedValue([]);
    const errorSpy = jest.spyOn(ErrorHelper, 'LogErrorForGCP').mockImplementation(() => {});

    await DataHealthCheck.RunAndReport();

    expect(errorSpy).not.toHaveBeenCalled();
  });
});
