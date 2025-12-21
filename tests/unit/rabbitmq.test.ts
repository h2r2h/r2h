import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

function wrapInEnvelope(content: object): string {
  return JSON.stringify({
    metadata: {
      metadata_version: 'v1',
      created_at: new Date().toISOString(),
      message_type: 'h2r',
      message_version: 'v1',
    },
    content,
  });
}

const mockChannel = {
  prefetch: vi.fn(),
  assertQueue: vi.fn(),
  bindQueue: vi.fn(),
  consume: vi.fn(),
  publish: vi.fn(),
  ack: vi.fn(),
  nack: vi.fn(),
  cancel: vi.fn(),
  close: vi.fn(),
  on: vi.fn(),
};

const mockConnection = {
  on: vi.fn(),
  createChannel: vi.fn(),
  close: vi.fn(),
};

const mockAmqp = {
  connect: vi.fn(),
};

vi.mock('amqplib', () => ({
  default: mockAmqp,
}));

vi.mock('../../src/config.js', () => ({
  config: {
    RABBITMQ_URL: 'amqp://localhost',
    RABBITMQ_QUEUE: 'test.queue',
    RABBITMQ_EXCHANGE: 'consume',
    RABBITMQ_PUBLISH_EXCHANGE: 'publish',
    RABBITMQ_ROUTING_KEY: 'test.queue.#',
    PREFETCH_COUNT: 10,
    RETRY_ATTEMPTS: 3,
    RETRY_DELAY_MS: 5000,
    TARGET_BASE_URL: 'http://localhost:8080',
  },
}));

vi.mock('../../src/health.js', () => ({
  setConnected: vi.fn(),
}));

vi.mock('../../src/metrics.js', () => ({
  messagesConsumed: { inc: vi.fn() },
  messagesAcked: { inc: vi.fn() },
  messagesNacked: { inc: vi.fn() },
  rabbitmqConnected: { set: vi.fn() },
}));

vi.mock('../../src/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/http-client.js', () => ({
  replayRequest: vi.fn(),
}));

vi.mock('../../src/filter.js', () => ({
  loadFilter: vi.fn(),
  applyFilter: vi.fn(),
}));

describe('rabbitmq', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();

    mockAmqp.connect.mockResolvedValue(mockConnection);
    mockConnection.createChannel.mockResolvedValue(mockChannel);
    mockConnection.on.mockReturnValue(mockConnection);
    mockConnection.close.mockResolvedValue(undefined);
    mockChannel.prefetch.mockResolvedValue(undefined);
    mockChannel.assertQueue.mockResolvedValue({ queue: 'test' });
    mockChannel.bindQueue.mockResolvedValue(undefined);
    mockChannel.consume.mockResolvedValue({ consumerTag: 'test-tag' });
    mockChannel.cancel.mockResolvedValue(undefined);
    mockChannel.close.mockResolvedValue(undefined);
    mockChannel.ack.mockReturnValue(undefined);
    mockChannel.nack.mockReturnValue(undefined);
    mockChannel.publish.mockReturnValue(true);
    mockChannel.on.mockReturnValue(mockChannel);

    const { applyFilter } = await import('../../src/filter.js');
    (applyFilter as ReturnType<typeof vi.fn>).mockResolvedValue({ forward: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('initialize', () => {
    it('should connect and declare resources', async () => {
      const { initialize, shutdown } = await import('../../src/rabbitmq.js');
      const { setConnected } = await import('../../src/health.js');
      const { rabbitmqConnected } = await import('../../src/metrics.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();

      expect(mockAmqp.connect).toHaveBeenCalledWith('amqp://localhost');
      expect(mockConnection.createChannel).toHaveBeenCalled();
      expect(mockChannel.prefetch).toHaveBeenCalledWith(10, false);
      expect(setConnected).toHaveBeenCalledWith(true);
      expect(rabbitmqConnected.set).toHaveBeenCalledWith(1);
      expect(logger.info).toHaveBeenCalledWith('rabbitmq_connected');

      expect(mockChannel.assertQueue).toHaveBeenCalledTimes(3);
      expect(mockChannel.bindQueue).toHaveBeenCalledTimes(4);

      await shutdown();
    });

    it('should handle connection failure', async () => {
      mockAmqp.connect.mockRejectedValue(new Error('Connection refused'));

      const { initialize } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await expect(initialize()).rejects.toThrow('Connection refused');
      expect(logger.error).toHaveBeenCalledWith(
        { err: 'Connection refused' },
        'rabbitmq_connect_failed'
      );
    });

    it('should throw if no channel when declaring resources', async () => {
      const { declareResources } = await import('../../src/rabbitmq.js');

      await expect(declareResources()).rejects.toThrow('No channel');
    });
  });

  describe('reconnect', () => {
    it('should schedule reconnect on connection close', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');
      const { setConnected } = await import('../../src/health.js');
      const { rabbitmqConnected } = await import('../../src/metrics.js');

      await initialize();

      closeHandler!();

      expect(logger.warn).toHaveBeenCalledWith('rabbitmq_connection_closed');
      expect(setConnected).toHaveBeenCalledWith(false);
      expect(rabbitmqConnected.set).toHaveBeenCalledWith(0);

      vi.useRealTimers();
      await shutdown();
    });

    it('should reconnect successfully after connection close', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();
      mockAmqp.connect.mockClear();
      mockConnection.createChannel.mockClear();
      mockChannel.assertQueue.mockClear();

      closeHandler!();

      await vi.advanceTimersByTimeAsync(5000);

      expect(mockAmqp.connect).toHaveBeenCalledTimes(1);
      expect(mockConnection.createChannel).toHaveBeenCalledTimes(1);
      expect(mockChannel.assertQueue).toHaveBeenCalledTimes(3);

      vi.useRealTimers();
      await shutdown();
    });

    it('should retry reconnect on failure', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();

      mockAmqp.connect
        .mockRejectedValueOnce(new Error('Connection refused'))
        .mockResolvedValueOnce(mockConnection);

      closeHandler!();

      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(5000);

      expect(mockAmqp.connect).toHaveBeenCalledTimes(3);

      vi.useRealTimers();
      await shutdown();
    });

    it('should not schedule reconnect if already reconnecting', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();
      mockAmqp.connect.mockClear();

      closeHandler!();
      closeHandler!();
      closeHandler!();

      await vi.advanceTimersByTimeAsync(5000);

      expect(mockAmqp.connect).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
      await shutdown();
    });

    it('should handle connection error event', async () => {
      let errorHandler: (err: Error) => void;

      mockConnection.on.mockImplementation((event: string, handler: (err: Error) => void) => {
        if (event === 'error') errorHandler = handler;
        return mockConnection;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();

      const testError = new Error('Connection lost');
      errorHandler!(testError);

      expect(logger.error).toHaveBeenCalledWith(
        { err: 'Connection lost' },
        'rabbitmq_connection_error'
      );

      await shutdown();
    });

    it('should not reconnect during shutdown', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();
      mockAmqp.connect.mockClear();

      await shutdown();

      closeHandler!();
      await vi.advanceTimersByTimeAsync(5000);

      expect(mockAmqp.connect).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
    });

    it('should clear consumer tag on connection close', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();
      await startConsuming();

      closeHandler!();

      mockChannel.consume.mockClear();
      await vi.advanceTimersByTimeAsync(5000);

      expect(mockChannel.consume).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
      await shutdown();
    });

    it('should properly manage consumer tag lifecycle during reconnection', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;
      let consumeCallCount = 0;

      mockChannel.consume.mockImplementation(() => {
        consumeCallCount++;
        return Promise.resolve({ consumerTag: `tag-${consumeCallCount}` });
      });

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();
      await startConsuming();

      expect(mockChannel.consume).toHaveBeenCalledTimes(1);

      closeHandler!();

      await vi.advanceTimersByTimeAsync(5000);

      expect(mockChannel.consume).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
      await shutdown();

      expect(mockChannel.cancel).toHaveBeenCalledWith('tag-2');
    });

    it('should clear consumer tag on channel close', async () => {
      let channelCloseHandler: () => void;

      mockChannel.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') channelCloseHandler = handler;
        return mockChannel;
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      channelCloseHandler!();

      expect(logger.warn).toHaveBeenCalledWith('rabbitmq_channel_closed');

      await shutdown();

      expect(mockChannel.cancel).not.toHaveBeenCalled();
    });

    it('should handle channel error event', async () => {
      let channelErrorHandler: (err: Error) => void;

      mockChannel.on.mockImplementation((event: string, handler: (err: Error) => void) => {
        if (event === 'error') channelErrorHandler = handler;
        return mockChannel;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();

      const testError = new Error('Channel error');
      channelErrorHandler!(testError);

      expect(logger.error).toHaveBeenCalledWith(
        { err: 'Channel error' },
        'rabbitmq_channel_error'
      );

      await shutdown();
    });

  describe('startConsuming', () => {
    it('should start consuming from main queue', async () => {
      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      expect(mockChannel.consume).toHaveBeenCalledWith(
        'test.queue.main',
        expect.any(Function)
      );
      expect(logger.info).toHaveBeenCalledWith(
        { queue: 'test.queue.main' },
        'consuming_started'
      );

      await shutdown();
    });

    it('should throw if no channel', async () => {
      const { startConsuming } = await import('../../src/rabbitmq.js');

      await expect(startConsuming()).rejects.toThrow('No channel');
    });
  });

  describe('message handling', () => {
    it('should ack successful message', async () => {
      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        status: 200,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { messagesConsumed, messagesAcked } = await import('../../src/metrics.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(messagesConsumed.inc).toHaveBeenCalled();
      expect(mockChannel.ack).toHaveBeenCalledWith(mockMsg);
      expect(messagesAcked.inc).toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'POST', url: '/test', status: 200 }),
        'request_replayed'
      );

      await shutdown();
    });

    it('should send malformed message to trash', async () => {
      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');
      const { messagesNacked } = await import('../../src/metrics.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from('invalid json'),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(logger.error).toHaveBeenCalledWith('message_parse_error');
      expect(mockChannel.publish).toHaveBeenCalledWith(
        'publish',
        'test._r2h.queue.trash',
        mockMsg.content,
        expect.objectContaining({
          headers: { 'x-trash-reason': 'parse_error' },
          persistent: true,
        })
      );
      expect(mockChannel.ack).toHaveBeenCalledWith(mockMsg);
      expect(messagesNacked.inc).toHaveBeenCalledWith({ requeue: 'false' });

      await shutdown();
    });

    it('should send message to trash on filter error', async () => {
      const { applyFilter } = await import('../../src/filter.js');
      (applyFilter as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Filter execution failed'));

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');
      const { messagesNacked } = await import('../../src/metrics.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(logger.error).toHaveBeenCalledWith(
        { err: 'Filter execution failed' },
        'filter_error'
      );
      expect(mockChannel.publish).toHaveBeenCalledWith(
        'publish',
        'test._r2h.queue.trash',
        mockMsg.content,
        expect.objectContaining({
          headers: { 'x-trash-reason': 'filter_error' },
          persistent: true,
        })
      );
      expect(mockChannel.ack).toHaveBeenCalledWith(mockMsg);
      expect(messagesNacked.inc).toHaveBeenCalledWith({ requeue: 'false' });

      await shutdown();
    });

    it('should send message with invalid envelope to trash', async () => {
      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');
      const { messagesNacked } = await import('../../src/metrics.js');

      await initialize();
      await startConsuming();

      const invalidEnvelope = JSON.stringify({
        metadata: { metadata_version: 'v1' },
        content: { invalid: 'structure' },
      });

      const mockMsg = {
        content: Buffer.from(invalidEnvelope),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(logger.error).toHaveBeenCalledWith('message_envelope_invalid');
      expect(mockChannel.publish).toHaveBeenCalledWith(
        'publish',
        'test._r2h.queue.trash',
        mockMsg.content,
        expect.objectContaining({
          headers: { 'x-trash-reason': 'invalid_envelope' },
          persistent: true,
        })
      );
      expect(mockChannel.ack).toHaveBeenCalledWith(mockMsg);
      expect(messagesNacked.inc).toHaveBeenCalledWith({ requeue: 'false' });

      await shutdown();
    });

    it.each([
      { name: 'missing method', content: { url: '/test', headers: {}, body: '', bodyEncoding: 'utf8' } },
      { name: 'missing url', content: { method: 'POST', headers: {}, body: '', bodyEncoding: 'utf8' } },
      { name: 'missing headers', content: { method: 'POST', url: '/test', body: '', bodyEncoding: 'utf8' } },
      { name: 'invalid headers type', content: { method: 'POST', url: '/test', headers: 'not-an-object', body: '', bodyEncoding: 'utf8' } },
      { name: 'null headers', content: { method: 'POST', url: '/test', headers: null, body: '', bodyEncoding: 'utf8' } },
      { name: 'missing body', content: { method: 'POST', url: '/test', headers: {}, bodyEncoding: 'utf8' } },
      { name: 'invalid bodyEncoding', content: { method: 'POST', url: '/test', headers: {}, body: 'test', bodyEncoding: 'latin1' } },
    ])('should send message with $name to trash', async ({ content }) => {
      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');
      const { messagesNacked } = await import('../../src/metrics.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope(content)),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(logger.error).toHaveBeenCalledWith('message_envelope_invalid');
      expect(mockChannel.publish).toHaveBeenCalledWith(
        'publish',
        'test._r2h.queue.trash',
        mockMsg.content,
        expect.objectContaining({
          headers: { 'x-trash-reason': 'invalid_envelope' },
          persistent: true,
        })
      );
      expect(mockChannel.ack).toHaveBeenCalledWith(mockMsg);
      expect(messagesNacked.inc).toHaveBeenCalledWith({ requeue: 'false' });

      await shutdown();
    });

    it.each([
      { name: 'utf8', body: 'test', bodyEncoding: 'utf8' },
      { name: 'base64', body: 'dGVzdA==', bodyEncoding: 'base64' },
      { name: 'undefined', body: 'test', bodyEncoding: undefined },
    ])('should accept message with bodyEncoding $name', async ({ body, bodyEncoding }) => {
      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        status: 200,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { messagesAcked } = await import('../../src/metrics.js');

      await initialize();
      await startConsuming();

      const envelopeContent: Record<string, unknown> = {
        method: 'POST',
        url: '/test',
        headers: {},
        body,
      };
      if (bodyEncoding !== undefined) {
        envelopeContent.bodyEncoding = bodyEncoding;
      }

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope(envelopeContent)),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(mockChannel.ack).toHaveBeenCalledWith(mockMsg);
      expect(messagesAcked.inc).toHaveBeenCalled();

      await shutdown();
    });

    it('should nack retryable failure and send to limbo', async () => {
      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');
      const { messagesNacked } = await import('../../src/metrics.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: 'test',
          bodyEncoding: 'latin1',
        })),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(logger.error).toHaveBeenCalledWith('message_envelope_invalid');
      expect(mockChannel.publish).toHaveBeenCalledWith(
        'publish',
        'test._r2h.queue.trash',
        mockMsg.content,
        expect.objectContaining({
          headers: { 'x-trash-reason': 'invalid_envelope' },
          persistent: true,
        })
      );
      expect(mockChannel.ack).toHaveBeenCalledWith(mockMsg);
      expect(messagesNacked.inc).toHaveBeenCalledWith({ requeue: 'false' });

      await shutdown();
    });

    it('should nack retryable failure and send to limbo', async () => {
      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        status: 500,
        retryable: true,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { messagesNacked } = await import('../../src/metrics.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(mockChannel.nack).toHaveBeenCalledWith(mockMsg, false, false);
      expect(messagesNacked.inc).toHaveBeenCalledWith({ requeue: 'false' });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ retry: 1, max_retries: 3 }),
        'request_failed_retrying'
      );

      await shutdown();
    });

    it('should send to trash on non-retryable failure (4xx)', async () => {
      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        status: 400,
        retryable: false,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: { headers: {} },
      };

      await messageHandler!(mockMsg);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ status: 400 }),
        'request_failed_non_retryable'
      );
      expect(mockChannel.publish).toHaveBeenCalledWith(
        'publish',
        'test._r2h.queue.trash',
        mockMsg.content,
        expect.objectContaining({
          headers: { 'x-trash-reason': 'http_400' },
          persistent: true,
        })
      );

      await shutdown();
    });

    it('should send to trash after max retries exceeded', async () => {
      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        status: 500,
        retryable: true,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: {
          headers: {
            'x-death': [
              { queue: 'test.queue.main', reason: 'rejected', count: 4 },
              { queue: 'test.queue.limbo', reason: 'expired', count: 3 },
            ],
          },
        },
      };

      await messageHandler!(mockMsg);

      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ retries: 3 }),
        'request_failed_max_retries'
      );
      expect(mockChannel.publish).toHaveBeenCalledWith(
        'publish',
        'test._r2h.queue.trash',
        mockMsg.content,
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-trash-reason': 'max_retries_exceeded' }),
          persistent: true,
        })
      );

      await shutdown();
    });

    it('should ignore null messages', async () => {
      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { messagesConsumed } = await import('../../src/metrics.js');

      await initialize();
      await startConsuming();

      await messageHandler!(null);

      expect(messagesConsumed.inc).not.toHaveBeenCalled();

      await shutdown();
    });
  });

  describe('shutdown', () => {
    it('should cancel consumer and close connections', async () => {
      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();
      await shutdown();

      expect(mockChannel.cancel).toHaveBeenCalledWith('test-tag');
      expect(mockChannel.close).toHaveBeenCalled();
      expect(mockConnection.close).toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith('rabbitmq_connection_closed');
    });

    it('should handle errors during shutdown gracefully', async () => {
      mockChannel.cancel.mockRejectedValue(new Error('Already cancelled'));
      mockChannel.close.mockRejectedValue(new Error('Already closed'));
      mockConnection.close.mockRejectedValue(new Error('Already closed'));

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();
      await startConsuming();

      await expect(shutdown()).resolves.toBeUndefined();
    });

    it('should clear pending reconnect timeout', async () => {
      vi.useFakeTimers();
      let closeHandler: () => void;

      mockConnection.on.mockImplementation((event: string, handler: () => void) => {
        if (event === 'close') closeHandler = handler;
        return mockConnection;
      });

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();
      mockAmqp.connect.mockClear();

      closeHandler!();

      await shutdown();

      await vi.advanceTimersByTimeAsync(10000);

      expect(mockAmqp.connect).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe('declareResources', () => {
    it('should bind with configured routing key', async () => {
      vi.resetModules();

      vi.doMock('../../src/config.js', () => ({
        config: {
          RABBITMQ_URL: 'amqp://localhost',
          RABBITMQ_QUEUE: 'test.queue',
          RABBITMQ_EXCHANGE: 'consume',
          RABBITMQ_PUBLISH_EXCHANGE: 'publish',
          RABBITMQ_ROUTING_KEY: 'test.routing.key',
          PREFETCH_COUNT: 10,
          RETRY_ATTEMPTS: 3,
          RETRY_DELAY_MS: 5000,
          TARGET_BASE_URL: 'http://localhost:8080',
        },
      }));

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();

      expect(logger.info).toHaveBeenCalledWith(
        { exchange: 'consume', routing_key: 'test.routing.key' },
        'main_queue_bound'
      );

      await shutdown();
    });
  });

  describe('routing key generation', () => {
    it('should generate correct routing keys for dotted queue names', async () => {
      vi.resetModules();

      vi.doMock('../../src/config.js', () => ({
        config: {
          RABBITMQ_URL: 'amqp://localhost',
          RABBITMQ_QUEUE: 'http.requests',
          RABBITMQ_EXCHANGE: 'consume',
          RABBITMQ_PUBLISH_EXCHANGE: 'publish',
          RABBITMQ_ROUTING_KEY: 'test.#',
          PREFETCH_COUNT: 10,
          RETRY_ATTEMPTS: 3,
          RETRY_DELAY_MS: 5000,
          TARGET_BASE_URL: 'http://localhost:8080',
        },
      }));

      const { initialize, shutdown } = await import('../../src/rabbitmq.js');

      await initialize();

      expect(mockChannel.bindQueue).toHaveBeenCalledWith(
        'http.requests.limbo',
        'consume',
        'http._r2h.requests.limbo'
      );
      expect(mockChannel.bindQueue).toHaveBeenCalledWith(
        'http.requests.trash',
        'consume',
        'http._r2h.requests.trash'
      );
      expect(mockChannel.bindQueue).toHaveBeenCalledWith(
        'http.requests.main',
        'consume',
        'http._r2h.requests.requeue'
      );

      await shutdown();
    });

    it('should reject non-dotted queue names', async () => {
      vi.resetModules();

      vi.doMock('../../src/config.js', () => ({
        config: {
          RABBITMQ_URL: 'amqp://localhost',
          RABBITMQ_QUEUE: 'requests',
          RABBITMQ_EXCHANGE: 'consume',
          RABBITMQ_PUBLISH_EXCHANGE: 'publish',
          RABBITMQ_ROUTING_KEY: 'test.#',
          PREFETCH_COUNT: 10,
          RETRY_ATTEMPTS: 3,
          RETRY_DELAY_MS: 5000,
          TARGET_BASE_URL: 'http://localhost:8080',
        },
      }));

      await expect(import('../../src/rabbitmq.js')).rejects.toThrow(
        'RABBITMQ_QUEUE must contain at least one dot'
      );
    });
  });

  describe('retry count calculation', () => {
    it('should use limbo queue x-death entry count for retry tracking', async () => {
      vi.resetModules();

      vi.doMock('../../src/config.js', () => ({
        config: {
          RABBITMQ_URL: 'amqp://localhost',
          RABBITMQ_QUEUE: 'test.queue',
          RABBITMQ_EXCHANGE: 'consume',
          RABBITMQ_PUBLISH_EXCHANGE: 'publish',
          RABBITMQ_ROUTING_KEY: 'test.queue.#',
          PREFETCH_COUNT: 10,
          RETRY_ATTEMPTS: 3,
          RETRY_DELAY_MS: 5000,
          TARGET_BASE_URL: 'http://localhost:8080',
        },
      }));

      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        status: 500,
        retryable: true,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: {
          headers: {
            'x-death': [
              { queue: 'test.queue.main', reason: 'rejected', count: 3 },
              { queue: 'test.queue.limbo', reason: 'expired', count: 2 },
              { queue: 'test.queue.main', reason: 'rejected', count: 1 },
            ],
          },
        },
      };

      await messageHandler!(mockMsg);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ retry: 3, max_retries: 3 }),
        'request_failed_retrying'
      );

      await shutdown();
    });

    it('should return 0 for message with no x-death headers', async () => {
      vi.resetModules();

      vi.doMock('../../src/config.js', () => ({
        config: {
          RABBITMQ_URL: 'amqp://localhost',
          RABBITMQ_QUEUE: 'test.queue',
          RABBITMQ_EXCHANGE: 'consume',
          RABBITMQ_PUBLISH_EXCHANGE: 'publish',
          RABBITMQ_ROUTING_KEY: 'test.queue.#',
          PREFETCH_COUNT: 10,
          RETRY_ATTEMPTS: 3,
          RETRY_DELAY_MS: 5000,
          TARGET_BASE_URL: 'http://localhost:8080',
        },
      }));

      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        status: 500,
        retryable: true,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: {
          headers: {},
        },
      };

      await messageHandler!(mockMsg);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ retry: 1, max_retries: 3 }),
        'request_failed_retrying'
      );

      await shutdown();
    });

    it('should return 0 for message with empty x-death array', async () => {
      vi.resetModules();

      vi.doMock('../../src/config.js', () => ({
        config: {
          RABBITMQ_URL: 'amqp://localhost',
          RABBITMQ_QUEUE: 'test.queue',
          RABBITMQ_EXCHANGE: 'consume',
          RABBITMQ_PUBLISH_EXCHANGE: 'publish',
          RABBITMQ_ROUTING_KEY: 'test.queue.#',
          PREFETCH_COUNT: 10,
          RETRY_ATTEMPTS: 3,
          RETRY_DELAY_MS: 5000,
          TARGET_BASE_URL: 'http://localhost:8080',
        },
      }));

      const { replayRequest } = await import('../../src/http-client.js');
      (replayRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: false,
        status: 500,
        retryable: true,
      });

      let messageHandler: (msg: unknown) => Promise<void>;
      mockChannel.consume.mockImplementation((_queue: string, handler: (msg: unknown) => Promise<void>) => {
        messageHandler = handler;
        return Promise.resolve({ consumerTag: 'test-tag' });
      });

      const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
      const { logger } = await import('../../src/logger.js');

      await initialize();
      await startConsuming();

      const mockMsg = {
        content: Buffer.from(wrapInEnvelope({
          method: 'POST',
          url: '/test',
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        })),
        properties: {
          headers: {
            'x-death': [],
          },
        },
      };

      await messageHandler!(mockMsg);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ retry: 1, max_retries: 3 }),
        'request_failed_retrying'
      );

      await shutdown();
    });
  });
});
