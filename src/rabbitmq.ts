import amqp, { type ChannelModel, type Channel, type ConsumeMessage } from 'amqplib';
import { config } from './config.js';
import { setConnected } from './health.js';
import { messagesConsumed, messagesAcked, messagesNacked, rabbitmqConnected } from './metrics.js';
import { replayRequest, type HttpMessage } from './http-client.js';
import { logger } from './logger.js';
import { loadFilter, applyFilter } from './filter.js';

let connection: ChannelModel | null = null;
let channel: Channel | null = null;
let reconnectTimeout: NodeJS.Timeout | null = null;
let isShuttingDown = false;
let consumerTag: string | null = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_DELAY = 30000;

const QUEUE_MAIN = `${config.RABBITMQ_QUEUE}.main`;
const QUEUE_LIMBO = `${config.RABBITMQ_QUEUE}.limbo`;
const QUEUE_TRASH = `${config.RABBITMQ_QUEUE}.trash`;

const queueParts = config.RABBITMQ_QUEUE.split('.');
if (queueParts.length < 2) {
  throw new Error('RABBITMQ_QUEUE must contain at least one dot (format: login.suffix)');
}
const queueLogin = queueParts[0];
const queueSuffix = queueParts.slice(1).join('.');
const rkInternal = `${queueLogin}._r2h.${queueSuffix}.`;
const RK_LIMBO = `${rkInternal}limbo`;
const RK_REQUEUE = `${rkInternal}requeue`;
const RK_TRASH = `${rkInternal}trash`;

interface XDeathEntry {
  count: number;
  queue: string;
  reason: string;
  exchange: string;
  'routing-keys': string[];
  time: Date;
}

function getRetryCount(msg: ConsumeMessage): number {
  const xDeath = msg.properties.headers?.['x-death'] as XDeathEntry[] | undefined;
  if (!xDeath || !Array.isArray(xDeath) || xDeath.length === 0) return 0;

  const limboEntry = xDeath.find((entry) => entry.queue === QUEUE_LIMBO && entry.reason === 'expired');
  return limboEntry?.count || 0;
}

async function connect(): Promise<void> {
  try {
    connection = await amqp.connect(config.RABBITMQ_URL);
    channel = await connection.createChannel();
    await channel.prefetch(config.PREFETCH_COUNT, false);

    connection.on('error', (err) => {
      logger.error({ err: err.message }, 'rabbitmq_connection_error');
    });

    connection.on('close', () => {
      logger.warn('rabbitmq_connection_closed');
      setConnected(false);
      rabbitmqConnected.set(0);
      consumerTag = null;
      if (!isShuttingDown) scheduleReconnect();
    });

    channel.on('error', (err) => {
      logger.error({ err: err.message }, 'rabbitmq_channel_error');
    });

    channel.on('close', () => {
      logger.warn('rabbitmq_channel_closed');
      consumerTag = null;
    });

    setConnected(true);
    rabbitmqConnected.set(1);
    logger.info('rabbitmq_connected');
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'rabbitmq_connect_failed');
    throw err;
  }
}

function scheduleReconnect(): void {
  if (reconnectTimeout) return;

  const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), MAX_RECONNECT_DELAY);
  reconnectAttempts++;

  logger.info({ delay_ms: delay, attempt: reconnectAttempts }, 'rabbitmq_reconnect_scheduled');

  reconnectTimeout = setTimeout(async () => {
    reconnectTimeout = null;
    try {
      await connect();
      await declareResources();
      await startConsuming();
      reconnectAttempts = 0;
    } catch {
      scheduleReconnect();
    }
  }, delay);
}

export async function declareResources(): Promise<void> {
  if (!channel) throw new Error('No channel');

  const publishExchange = config.RABBITMQ_PUBLISH_EXCHANGE;
  const consumeExchange = config.RABBITMQ_EXCHANGE;

  logger.info({ publish: publishExchange, consume: consumeExchange }, 'using_exchanges');

  await channel.assertQueue(QUEUE_LIMBO, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-message-ttl': config.RETRY_DELAY_MS,
      'x-dead-letter-exchange': publishExchange,
      'x-dead-letter-routing-key': RK_REQUEUE,
    },
  });
  await channel.bindQueue(QUEUE_LIMBO, consumeExchange, RK_LIMBO);
  logger.info({ queue: QUEUE_LIMBO, ttl_ms: config.RETRY_DELAY_MS }, 'limbo_queue_declared');

  await channel.assertQueue(QUEUE_TRASH, {
    durable: true,
    arguments: { 'x-queue-type': 'quorum' },
  });
  await channel.bindQueue(QUEUE_TRASH, consumeExchange, RK_TRASH);
  logger.info({ queue: QUEUE_TRASH }, 'trash_queue_declared');

  await channel.assertQueue(QUEUE_MAIN, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-dead-letter-exchange': publishExchange,
      'x-dead-letter-routing-key': RK_LIMBO,
    },
  });
  await channel.bindQueue(QUEUE_MAIN, consumeExchange, RK_REQUEUE);
  logger.info({ queue: QUEUE_MAIN }, 'main_queue_declared');

  await channel.bindQueue(QUEUE_MAIN, consumeExchange, config.RABBITMQ_ROUTING_KEY);
  logger.info({ exchange: consumeExchange, routing_key: config.RABBITMQ_ROUTING_KEY }, 'main_queue_bound');
}

async function sendToTrash(msg: ConsumeMessage, reason: string): Promise<void> {
  if (!channel) return;

  const headers = { ...msg.properties.headers, 'x-trash-reason': reason };
  channel.publish(config.RABBITMQ_PUBLISH_EXCHANGE, RK_TRASH, msg.content, {
    persistent: true,
    headers,
  });
  channel.ack(msg);
  messagesNacked.inc({ requeue: 'false' });
}

function parseEnvelope(raw: string): HttpMessage | null {
  const parsed = JSON.parse(raw);

  if (parsed.metadata?.metadata_version === 'v1' && parsed.content) {
    const content = parsed.content;

    if (
      typeof content.method === 'string' &&
      typeof content.url === 'string' &&
      typeof content.headers === 'object' &&
      content.headers !== null &&
      typeof content.body === 'string' &&
      (content.bodyEncoding === undefined ||
       content.bodyEncoding === 'utf8' ||
       content.bodyEncoding === 'base64')
    ) {
      return content as HttpMessage;
    }
  }

  return null;
}

async function handleMessage(msg: ConsumeMessage): Promise<void> {
  messagesConsumed.inc();

  let message: HttpMessage;
  try {
    const parsed = parseEnvelope(msg.content.toString());
    if (!parsed) {
      logger.error('message_envelope_invalid');
      await sendToTrash(msg, 'invalid_envelope');
      return;
    }
    message = parsed;
  } catch {
    logger.error('message_parse_error');
    await sendToTrash(msg, 'parse_error');
    return;
  }

  let filterResult;
  try {
    filterResult = await applyFilter({
      headers: message.headers,
      body: message.body,
      bodyEncoding: message.bodyEncoding,
      method: message.method,
      url: message.url,
    });
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'filter_error');
    await sendToTrash(msg, 'filter_error');
    return;
  }

  if (!filterResult.forward) {
    channel?.ack(msg);
    messagesAcked.inc();
    logger.info({
      method: message.method,
      url: message.url,
      reason: filterResult.reason,
    }, 'request_filtered');
    return;
  }

  const retryCount = getRetryCount(msg);
  const startTime = Date.now();
  const result = await replayRequest(message);
  const processTimeMs = Date.now() - startTime;

  if (result.success) {
    channel?.ack(msg);
    messagesAcked.inc();
    logger.info({
      method: message.method,
      url: message.url,
      status: result.status,
      process_time_ms: processTimeMs,
    }, 'request_replayed');
    return;
  }

  if (!result.retryable) {
    const reason = result.error ?? `http_${result.status}`;
    logger.warn({
      method: message.method,
      url: message.url,
      status: result.status,
      reason,
      process_time_ms: processTimeMs,
    }, 'request_failed_non_retryable');
    await sendToTrash(msg, reason);
    return;
  }

  if (retryCount < config.RETRY_ATTEMPTS) {
    logger.warn({
      method: message.method,
      url: message.url,
      status: result.status,
      retry: retryCount + 1,
      max_retries: config.RETRY_ATTEMPTS,
      process_time_ms: processTimeMs,
    }, 'request_failed_retrying');
    channel?.nack(msg, false, false);
    messagesNacked.inc({ requeue: 'false' });
  } else {
    logger.error({
      method: message.method,
      url: message.url,
      status: result.status,
      retries: config.RETRY_ATTEMPTS,
      process_time_ms: processTimeMs,
    }, 'request_failed_max_retries');
    await sendToTrash(msg, 'max_retries_exceeded');
  }
}

export async function startConsuming(): Promise<void> {
  if (!channel) throw new Error('No channel');

  consumerTag = null;

  const result = await channel.consume(QUEUE_MAIN, async (msg) => {
    if (!msg) return;
    await handleMessage(msg);
  });

  consumerTag = result.consumerTag;
  logger.info({ queue: QUEUE_MAIN }, 'consuming_started');
}

export async function initialize(): Promise<void> {
  await loadFilter();
  await connect();
  await declareResources();
}

export async function shutdown(): Promise<void> {
  isShuttingDown = true;
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
  }
  if (channel && consumerTag) {
    try {
      await channel.cancel(consumerTag);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch {
      // Consumer may already be cancelled
    }
  }
  if (channel) {
    try {
      await channel.close();
    } catch {
      // Channel may already be closed
    }
  }
  if (connection) {
    try {
      await connection.close();
    } catch {
      // Connection may already be closed
    }
  }
  consumerTag = null;
  logger.info('rabbitmq_connection_closed');
}
