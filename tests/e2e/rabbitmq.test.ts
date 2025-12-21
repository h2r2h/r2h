import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import amqp, { type ChannelModel, type Channel } from 'amqplib';
import { setupRabbitMQ, teardownRabbitMQ, type RabbitMQTestContext } from '../fixtures/rabbitmq-test-helper.js';

interface ReceivedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

describe('r2h e2e', () => {
  let rabbitCtx: RabbitMQTestContext;
  let targetServer: FastifyInstance;
  let targetPort: number;
  let amqpUrl: string;
  let publishConnection: ChannelModel;
  let publishChannel: Channel;

  const receivedRequests: ReceivedRequest[] = [];
  let nextResponseStatus = 200;
  let responseDelay = 0;

  const QUEUE_NAME = 'my-user1.http';
  const EXCHANGE_CONSUME = 'consume';
  const EXCHANGE_PUBLISH = 'publish';

  beforeAll(async () => {
    rabbitCtx = await setupRabbitMQ({
      deleteQueues: [`${QUEUE_NAME}.main`, `${QUEUE_NAME}.limbo`, `${QUEUE_NAME}.trash`],
    });
    amqpUrl = rabbitCtx.config.amqpUrl;

    targetServer = Fastify({ logger: false });

    targetServer.all('/*', async (request, reply) => {
      if (responseDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, responseDelay));
      }

      receivedRequests.push({
        method: request.method,
        url: request.url,
        headers: request.headers as Record<string, string>,
        body: request.body as string || '',
      });

      reply.status(nextResponseStatus).send({ status: 'ok' });
    });

    await targetServer.listen({ port: 0, host: '127.0.0.1' });
    const address = targetServer.server.address();
    targetPort = typeof address === 'object' && address ? address.port : 0;

    publishConnection = await amqp.connect(amqpUrl);
    publishChannel = await publishConnection.createChannel();
  }, 120000);

  afterAll(async () => {
    await publishChannel?.close();
    await publishConnection?.close();
    await targetServer?.close();
    await teardownRabbitMQ(rabbitCtx);
  });

  beforeEach(() => {
    receivedRequests.length = 0;
    nextResponseStatus = 200;
    responseDelay = 0;
    vi.resetModules();
  });

  async function drainQueues(timeoutMs = 10000): Promise<void> {
    const start = Date.now();
    let stableCount = 0;
    while (true) {
      const mainCount = await getQueueMessageCount(`${QUEUE_NAME}.main`);
      const limboCount = await getQueueMessageCount(`${QUEUE_NAME}.limbo`);
      if (mainCount === 0 && limboCount === 0) {
        stableCount++;
        if (stableCount >= 3) return;
      } else {
        stableCount = 0;
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timeout draining queues, main=${mainCount}, limbo=${limboCount}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function initializeR2H(overrides: Record<string, string> = {}) {
    process.env.RABBITMQ_URL = amqpUrl;
    process.env.TARGET_BASE_URL = `http://127.0.0.1:${targetPort}`;
    process.env.RABBITMQ_QUEUE = QUEUE_NAME;
    process.env.RABBITMQ_EXCHANGE = EXCHANGE_CONSUME;
    process.env.RABBITMQ_PUBLISH_EXCHANGE = EXCHANGE_PUBLISH;
    process.env.RABBITMQ_ROUTING_KEY = `${QUEUE_NAME}.#`;
    process.env.RETRY_ATTEMPTS = '2';
    process.env.RETRY_DELAY_MS = '500';
    process.env.PREFETCH_COUNT = '1';
    process.env.ADMIN_PORT = '0';

    Object.assign(process.env, overrides);

    const { initialize, startConsuming, shutdown } = await import('../../src/rabbitmq.js');
    await initialize();
    await startConsuming();

    await drainQueues();
    receivedRequests.length = 0;

    return { shutdown };
  }

  function createHttpMessage(overrides: Partial<{
    method: string;
    url: string;
    headers: Record<string, string[]>;
    body: string;
    bodyEncoding: 'utf8' | 'base64';
  }> = {}) {
    return {
      method: 'POST',
      url: '/test-endpoint',
      headers: { 'content-type': ['application/json'] },
      body: JSON.stringify({ data: 'test' }),
      bodyEncoding: 'utf8' as const,
      ...overrides,
    };
  }

  function wrapInEnvelope(content: object) {
    return {
      metadata: {
        metadata_version: 'v1',
        created_at: new Date().toISOString(),
        message_type: 'h2r',
        message_version: 'v1',
      },
      content,
    };
  }

  function publishMessage(message: object, routingKey = `${QUEUE_NAME}.request`) {
    const envelope = wrapInEnvelope(message);
    publishChannel.publish(
      EXCHANGE_PUBLISH,
      routingKey,
      Buffer.from(JSON.stringify(envelope)),
      { persistent: true }
    );
  }

  async function waitForRequests(count: number, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (receivedRequests.length < count) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timeout waiting for ${count} requests, got ${receivedRequests.length}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function waitForQueueEmpty(queueName: string, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (true) {
      const info = await publishChannel.checkQueue(queueName);
      if (info.messageCount === 0) return;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timeout waiting for queue ${queueName} to be empty, has ${info.messageCount} messages`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function getQueueMessageCount(queueName: string): Promise<number> {
    try {
      const info = await publishChannel.checkQueue(queueName);
      return info.messageCount;
    } catch {
      return 0;
    }
  }

  async function waitForTrashCount(expected: number, timeoutMs = 15000): Promise<void> {
    const start = Date.now();
    while (true) {
      const count = await getQueueMessageCount(`${QUEUE_NAME}.trash`);
      if (count >= expected) return;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timeout waiting for trash count ${expected}, got ${count}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it('should create queues with proper configuration (setup-only)', async () => {
    process.env.RABBITMQ_URL = amqpUrl;
    process.env.TARGET_BASE_URL = `http://127.0.0.1:${targetPort}`;
    process.env.RABBITMQ_QUEUE = QUEUE_NAME;
    process.env.RABBITMQ_EXCHANGE = EXCHANGE_CONSUME;
    process.env.RABBITMQ_PUBLISH_EXCHANGE = EXCHANGE_PUBLISH;
    process.env.RABBITMQ_ROUTING_KEY = `${QUEUE_NAME}.#`;
    process.env.RETRY_ATTEMPTS = '2';
    process.env.RETRY_DELAY_MS = '500';

    const { initialize, shutdown, declareResources } = await import('../../src/rabbitmq.js');
    await initialize();

    try {
      const mainQueue = await publishChannel.checkQueue(`${QUEUE_NAME}.main`);
      expect(mainQueue.queue).toBe(`${QUEUE_NAME}.main`);

      const limboQueue = await publishChannel.checkQueue(`${QUEUE_NAME}.limbo`);
      expect(limboQueue.queue).toBe(`${QUEUE_NAME}.limbo`);

      const trashQueue = await publishChannel.checkQueue(`${QUEUE_NAME}.trash`);
      expect(trashQueue.queue).toBe(`${QUEUE_NAME}.trash`);

      const testChannel = await publishConnection.createChannel();

      const queueParts = QUEUE_NAME.split('.');
      const queueLogin = queueParts[0];
      const queueSuffix = queueParts.slice(1).join('.');
      const rkInternal = queueSuffix ? `${queueLogin}._r2h.${queueSuffix}` : `${queueLogin}._r2h`;
      const mainInfo = await testChannel.assertQueue(`${QUEUE_NAME}.main`, {
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-dead-letter-exchange': EXCHANGE_PUBLISH,
          'x-dead-letter-routing-key': `${rkInternal}.limbo`,
        },
      });
      expect(mainInfo.queue).toBe(`${QUEUE_NAME}.main`);

      const limboInfo = await testChannel.assertQueue(`${QUEUE_NAME}.limbo`, {
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
          'x-message-ttl': 500,
          'x-dead-letter-exchange': EXCHANGE_PUBLISH,
          'x-dead-letter-routing-key': `${rkInternal}.requeue`,
        },
      });
      expect(limboInfo.queue).toBe(`${QUEUE_NAME}.limbo`);

      const trashInfo = await testChannel.assertQueue(`${QUEUE_NAME}.trash`, {
        durable: true,
        arguments: {
          'x-queue-type': 'quorum',
        },
      });
      expect(trashInfo.queue).toBe(`${QUEUE_NAME}.trash`);

      await testChannel.close();
    } finally {
      await shutdown();
    }
  }, 60000);

  it('should consume message and replay HTTP request', async () => {
    const { shutdown } = await initializeR2H();

    try {
      const message = createHttpMessage();
      publishMessage(message);

      await waitForRequests(1);

      expect(receivedRequests).toHaveLength(1);
      expect(receivedRequests[0].method).toBe('POST');
      expect(receivedRequests[0].url).toBe('/test-endpoint');
    } finally {
      await shutdown();
    }
  }, 30000);

  it('should replay GET request without body', async () => {
    const { shutdown } = await initializeR2H();

    try {
      const message = createHttpMessage({
        method: 'GET',
        url: '/api/resource?id=123',
        body: '',
      });
      publishMessage(message);

      await waitForRequests(1);

      expect(receivedRequests[0].method).toBe('GET');
      expect(receivedRequests[0].url).toBe('/api/resource?id=123');
    } finally {
      await shutdown();
    }
  }, 30000);

  it('should decode base64 body', async () => {
    const { shutdown } = await initializeR2H();

    try {
      const originalBody = JSON.stringify({ secret: 'data' });
      const message = createHttpMessage({
        body: Buffer.from(originalBody).toString('base64'),
        bodyEncoding: 'base64',
      });
      publishMessage(message);

      await waitForRequests(1);

      expect(receivedRequests[0].body).toEqual({ secret: 'data' });
    } finally {
      await shutdown();
    }
  }, 30000);

  it('should retry on 5xx error and eventually succeed', async () => {
    const { shutdown } = await initializeR2H();

    try {
      const initialCount = receivedRequests.length;
      nextResponseStatus = 500;

      const message = createHttpMessage({ url: '/retry-test' });
      publishMessage(message);

      await waitForRequests(initialCount + 1);

      nextResponseStatus = 200;

      await waitForRequests(initialCount + 2, 10000);

      const retryRequests = receivedRequests.filter(r => r.url === '/retry-test');
      expect(retryRequests).toHaveLength(2);
    } finally {
      await shutdown();
    }
  }, 30000);

  it('should send to trash on 4xx error without retry', async () => {
    const { shutdown } = await initializeR2H();

    try {
      const initialTrashCount = await getQueueMessageCount(`${QUEUE_NAME}.trash`);
      nextResponseStatus = 400;

      const message = createHttpMessage({ url: '/trash-4xx-test' });
      publishMessage(message);

      await waitForRequests(1);
      await new Promise((resolve) => setTimeout(resolve, 200));

      const trashCount = await getQueueMessageCount(`${QUEUE_NAME}.trash`);
      expect(trashCount).toBe(initialTrashCount + 1);
    } finally {
      nextResponseStatus = 200;
      await shutdown();
    }
  }, 30000);

  it('should send to trash after max retries exceeded', async () => {
    const { shutdown } = await initializeR2H({ RETRY_ATTEMPTS: '1' });

    try {
      const initialCount = receivedRequests.length;
      const initialTrashCount = await getQueueMessageCount(`${QUEUE_NAME}.trash`);
      nextResponseStatus = 500;

      const message = createHttpMessage({ url: '/max-retries-test' });
      publishMessage(message);

      await waitForRequests(initialCount + 2, 15000);
      await waitForTrashCount(initialTrashCount + 1);

      const testRequests = receivedRequests.filter(r => r.url === '/max-retries-test');
      expect(testRequests).toHaveLength(2);

      const trashCount = await getQueueMessageCount(`${QUEUE_NAME}.trash`);
      expect(trashCount).toBe(initialTrashCount + 1);
    } finally {
      await shutdown();
    }
  }, 30000);

  it('should send malformed message to trash', async () => {
    const { shutdown } = await initializeR2H();

    try {
      const initialTrashCount = await getQueueMessageCount(`${QUEUE_NAME}.trash`);

      publishChannel.publish(
        EXCHANGE_PUBLISH,
        `${QUEUE_NAME}.malformed`,
        Buffer.from('not valid json'),
        { persistent: true }
      );

      await waitForTrashCount(initialTrashCount + 1);

      const trashCount = await getQueueMessageCount(`${QUEUE_NAME}.trash`);
      expect(trashCount).toBe(initialTrashCount + 1);
    } finally {
      await shutdown();
    }
  }, 30000);

  it('should handle multiple messages concurrently', async () => {
    const { shutdown } = await initializeR2H({ PREFETCH_COUNT: '5' });

    try {
      const messages = Array.from({ length: 5 }, (_, i) =>
        createHttpMessage({ url: `/endpoint-${i}` })
      );

      for (const msg of messages) {
        publishMessage(msg);
      }

      await waitForRequests(5);

      expect(receivedRequests).toHaveLength(5);
      const urls = receivedRequests.map((r) => r.url).sort();
      expect(urls).toEqual([
        '/endpoint-0',
        '/endpoint-1',
        '/endpoint-2',
        '/endpoint-3',
        '/endpoint-4',
      ]);
    } finally {
      await shutdown();
    }
  }, 30000);
});
