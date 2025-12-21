import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { replayRequest, type HttpMessage } from '../../src/http-client.js';

vi.mock('../../src/config.js', () => ({
  config: {
    TARGET_BASE_URL: 'http://localhost:8080',
    HTTP_TIMEOUT_MS: 30000,
  },
}));

vi.mock('../../src/metrics.js', () => ({
  httpRequests: { inc: vi.fn() },
  httpRequestDuration: { startTimer: vi.fn(() => vi.fn()) },
}));

describe('http-client', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const baseMessage: HttpMessage = {
    method: 'POST',
    url: '/webhook',
    headers: { 'content-type': ['application/json'] },
    body: '{"test": true}',
    bodyEncoding: 'utf8',
  };

  it('should return success for 2xx response', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    const result = await replayRequest(baseMessage);
    expect(result).toEqual({ success: true, status: 200, retryable: false });
  });

  it('should return non-retryable for 4xx response', async () => {
    mockFetch.mockResolvedValue({ status: 400, body: { cancel: vi.fn() } });
    const result = await replayRequest(baseMessage);
    expect(result).toEqual({ success: false, status: 400, retryable: false });
  });

  it('should return retryable for 5xx response', async () => {
    mockFetch.mockResolvedValue({ status: 503, body: { cancel: vi.fn() } });
    const result = await replayRequest(baseMessage);
    expect(result).toEqual({ success: false, status: 503, retryable: true });
  });

  it('should return retryable for network error', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await replayRequest(baseMessage);
    expect(result).toEqual({ success: false, status: 0, retryable: true });
  });

  it('should construct correct URL', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    await replayRequest(baseMessage);
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:8080/webhook',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('should strip host header', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    const msg = { ...baseMessage, headers: { ...baseMessage.headers, host: ['original.com'] } };
    await replayRequest(msg);
    const callHeaders = mockFetch.mock.calls[0][1].headers;
    expect(callHeaders.has('host')).toBe(false);
  });

  it('should not include body for GET requests', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    await replayRequest({ ...baseMessage, method: 'GET' });
    expect(mockFetch.mock.calls[0][1].body).toBeUndefined();
  });

  it('should decode base64 body when bodyEncoding is base64', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    const binaryContent = Buffer.from([0x00, 0x01, 0x02]);
    const msg: HttpMessage = {
      ...baseMessage,
      body: binaryContent.toString('base64'),
      bodyEncoding: 'base64',
    };
    await replayRequest(msg);
    const callBody = mockFetch.mock.calls[0][1].body;
    expect(Buffer.isBuffer(callBody)).toBe(true);
    expect(callBody).toEqual(binaryContent);
  });

  it('should handle missing bodyEncoding (backwards compatibility)', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    const msg: HttpMessage = {
      method: 'POST',
      url: '/test',
      headers: { 'content-type': ['text/plain'] },
      body: 'plain text',
    };
    await replayRequest(msg);
    const callBody = mockFetch.mock.calls[0][1].body;
    expect(callBody).toBe('plain text');
  });

  it('should handle multiple header values using append', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    const msg: HttpMessage = {
      method: 'POST',
      url: '/test',
      headers: {
        'content-type': ['text/plain'],
        'set-cookie': ['session=abc123; Path=/', 'theme=dark; Path=/'],
      },
      body: 'test',
      bodyEncoding: 'utf8',
    };
    await replayRequest(msg);

    const callHeaders = mockFetch.mock.calls[0][1].headers as Headers;
    const setCookies = callHeaders.getSetCookie();
    expect(setCookies).toEqual(['session=abc123; Path=/', 'theme=dark; Path=/']);
  });

  it('should strip content-length header', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    const msg: HttpMessage = {
      ...baseMessage,
      headers: { ...baseMessage.headers, 'content-length': ['100'] },
    };
    await replayRequest(msg);
    const callHeaders = mockFetch.mock.calls[0][1].headers as Headers;
    expect(callHeaders.has('content-length')).toBe(false);
  });

  it('should consume response body to free connection', async () => {
    const mockCancel = vi.fn();
    mockFetch.mockResolvedValue({
      status: 200,
      body: { cancel: mockCancel },
    });
    await replayRequest(baseMessage);
    expect(mockCancel).toHaveBeenCalledOnce();
  });

  it('should return non-retryable error for URL without leading slash', async () => {
    const msg: HttpMessage = {
      ...baseMessage,
      url: 'webhook',
    };
    const result = await replayRequest(msg);
    expect(result).toEqual({ success: false, status: 0, retryable: false, error: 'invalid_url' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('should return non-retryable error for empty URL', async () => {
    const msg: HttpMessage = {
      ...baseMessage,
      url: '',
    };
    const result = await replayRequest(msg);
    expect(result).toEqual({ success: false, status: 0, retryable: false, error: 'invalid_url' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('should return non-retryable error for URL with protocol', async () => {
    const msg: HttpMessage = {
      ...baseMessage,
      url: 'http://evil.com/webhook',
    };
    const result = await replayRequest(msg);
    expect(result).toEqual({ success: false, status: 0, retryable: false, error: 'invalid_url' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('should work normally with valid URL starting with slash', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    const msg: HttpMessage = {
      ...baseMessage,
      url: '/api/v1/webhook',
    };
    const result = await replayRequest(msg);
    expect(result).toEqual({ success: true, status: 200, retryable: false });
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:8080/api/v1/webhook',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('should pass AbortSignal to fetch for timeout', async () => {
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });
    await replayRequest(baseMessage);
    const callArgs = mockFetch.mock.calls[0][1];
    expect(callArgs.signal).toBeInstanceOf(AbortSignal);
  });

  it('should return retryable error on timeout', async () => {
    const abortError = new Error('This operation was aborted');
    abortError.name = 'AbortError';
    mockFetch.mockRejectedValue(abortError);
    const result = await replayRequest(baseMessage);
    expect(result).toEqual({ success: false, status: 0, retryable: true });
  });

  it('should clear timeout on successful response', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    mockFetch.mockResolvedValue({ status: 200, body: { cancel: vi.fn() } });

    const promise = replayRequest(baseMessage);
    await vi.runAllTimersAsync();
    await promise;

    expect(clearTimeoutSpy).toHaveBeenCalled();
    vi.useRealTimers();
    clearTimeoutSpy.mockRestore();
  });

  it('should clear timeout on error response', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    mockFetch.mockRejectedValue(new Error('Network error'));

    const promise = replayRequest(baseMessage);
    await vi.runAllTimersAsync();
    await promise;

    expect(clearTimeoutSpy).toHaveBeenCalled();
    vi.useRealTimers();
    clearTimeoutSpy.mockRestore();
  });
});
