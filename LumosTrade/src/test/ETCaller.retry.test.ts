import { ETCaller } from '../Brokers/ETrade/ETCaller';
import { OAuth1Client } from '../utils/OAuth1Client';

// Builds an error shaped like the AxiosError that OAuth1Client's calls throw
function httpError(status: number, data: any, contentType = 'text/html;charset=utf-8'): any {
  const err: any = new Error(`Request failed with status code ${status}`);
  err.isAxiosError = true;
  err.status = status;
  err.response = { status, data, headers: { 'content-type': contentType } };
  return err;
}

const HTML_404 = '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title><style>body {color:red}</style></head>'
  + '<body><h1>HTTP Status 404 – Not Found</h1></body></html>';
const XML_REJECTION = '<Error><code>1513</code><message>Extended Hours Day orders can only be placed between 4 a.m. and 8 p.m. ET each market day.</message></Error>';

describe('ETCaller.IsTransientError', () => {
  it('treats an HTML 404 page as transient', () => {
    expect(ETCaller.IsTransientError(httpError(404, HTML_404))).toBe(true);
  });

  it('treats a 404 with an empty body as transient', () => {
    expect(ETCaller.IsTransientError(httpError(404, ''))).toBe(true);
  });

  it('does not treat a 404 carrying an E*TRADE API error as transient', () => {
    expect(ETCaller.IsTransientError(httpError(404, XML_REJECTION, 'application/xml'))).toBe(false);
    expect(ETCaller.IsTransientError(httpError(404, { Error: { code: 100, message: 'Invalid account key' } }, 'application/json'))).toBe(false);
  });

  it('treats 5xx and network errors as transient', () => {
    expect(ETCaller.IsTransientError(httpError(503, ''))).toBe(true);
    const timeout: any = new Error('timeout of 15000ms exceeded');
    timeout.isAxiosError = true;
    timeout.code = 'ECONNABORTED';
    expect(ETCaller.IsTransientError(timeout)).toBe(true);
  });

  it('does not treat 400/401 or non-HTTP errors as transient', () => {
    expect(ETCaller.IsTransientError(httpError(400, XML_REJECTION))).toBe(false);
    expect(ETCaller.IsTransientError(httpError(401, 'oauth_problem=token_rejected'))).toBe(false);
    expect(ETCaller.IsTransientError(new TypeError('x is undefined'))).toBe(false);
  });
});

describe('ETCaller.DescribeErrorResponse', () => {
  it('strips HTML down to its text', () => {
    expect(ETCaller.DescribeErrorResponse(httpError(404, HTML_404)))
      .toBe('HTTP 404, text/html, "HTTP Status 404 – Not Found HTTP Status 404 – Not Found"');
  });

  it('reports an empty body', () => {
    expect(ETCaller.DescribeErrorResponse(httpError(404, ''))).toBe('HTTP 404, text/html, empty body');
  });

  it('cuts long bodies', () => {
    const description = ETCaller.DescribeErrorResponse(httpError(502, 'x'.repeat(1000), 'text/plain'));
    expect(description).toBe(`HTTP 502, text/plain, "${'x'.repeat(300)}..."`);
  });

  it('describes a request that got no response', () => {
    const err: any = new Error('socket hang up');
    err.code = 'ECONNRESET';
    expect(ETCaller.DescribeErrorResponse(err)).toBe('no response (ECONNRESET)');
  });
});

describe('ETCaller.PostWithRetry', () => {
  const url = 'https://api.etrade.com/v1/accounts/abc/orders/preview';
  let warn: jest.SpyInstance;

  beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); });

  function clientFailing(...failures: any[]): { client: OAuth1Client; post: jest.Mock } {
    const post = jest.fn();
    for (const f of failures) post.mockRejectedValueOnce(f);
    post.mockResolvedValue({ data: { PreviewOrderResponse: {} } });
    return { client: { post } as unknown as OAuth1Client, post };
  }

  it('retries an HTML 404 and returns the later success', async () => {
    const { client, post } = clientFailing(httpError(404, HTML_404));
    const response = await ETCaller.PostWithRetry(client, url, '{}', [0, 0]);
    expect(response.data).toEqual({ PreviewOrderResponse: {} });
    expect(post).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('/v1/accounts/abc/orders/preview failed with a transient error (HTTP 404'));
  });

  it('gives up after the last retry and throws the last error', async () => {
    const last = httpError(404, HTML_404);
    const { client, post } = clientFailing(httpError(404, HTML_404), httpError(503, ''), last);
    await expect(ETCaller.PostWithRetry(client, url, '{}', [0, 0])).rejects.toBe(last);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('does not retry an E*TRADE rejection', async () => {
    const rejection = httpError(400, XML_REJECTION, 'application/xml');
    const { client, post } = clientFailing(rejection);
    await expect(ETCaller.PostWithRetry(client, url, '{}', [0, 0])).rejects.toBe(rejection);
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('ETClient.formatETradeError', () => {
  // formatETradeError is protected and doesn't use `this`, so call it off the prototype
  const { ETClient } = require('../Brokers/ETrade/ETClient');
  const format = (err: any): string => ETClient.prototype.formatETradeError.call(null, err);

  it('reads an XML E*TRADE API error', () => {
    expect(format(httpError(500, XML_REJECTION, 'application/xml')))
      .toBe('E*TRADE API error (code 1513): Extended Hours Day orders can only be placed between 4 a.m. and 8 p.m. ET each market day.');
  });

  it('reads a JSON E*TRADE API error', () => {
    expect(format(httpError(400, { Error: { code: 100, message: 'Invalid account key' } }, 'application/json')))
      .toBe('E*TRADE API error (code 100): Invalid account key');
  });

  it('says what E*TRADE sent when the response has no API error', () => {
    expect(format(httpError(404, HTML_404)))
      .toBe('Request failed with status code 404 (HTTP 404, text/html, "HTTP Status 404 – Not Found HTTP Status 404 – Not Found")');
  });

  it('falls back to the message when there is no response', () => {
    expect(format(new Error('socket hang up'))).toBe('socket hang up');
  });
});
