import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import { config } from './config.js';
import { logger, shouldLogRequest } from './logger.js';
import { getHealthStatus, isConnected } from './health.js';
import { getClientIp } from './utils.js';

export const register = new Registry();
collectDefaultMetrics({ register });

export const messagesConsumed = new Counter({
  name: 'r2h_messages_consumed_total',
  help: 'Total messages consumed from RabbitMQ',
  registers: [register],
});

export const messagesAcked = new Counter({
  name: 'r2h_messages_acked_total',
  help: 'Total messages acknowledged',
  registers: [register],
});

export const messagesNacked = new Counter({
  name: 'r2h_messages_nacked_total',
  help: 'Total messages rejected',
  labelNames: ['requeue'] as const,
  registers: [register],
});

export const httpRequests = new Counter({
  name: 'r2h_http_requests_total',
  help: 'HTTP requests made to target',
  labelNames: ['status'] as const,
  registers: [register],
});

export const httpRequestDuration = new Histogram({
  name: 'r2h_http_request_duration_seconds',
  help: 'HTTP request latency to target',
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

export const rabbitmqConnected = new Gauge({
  name: 'r2h_rabbitmq_connected',
  help: 'RabbitMQ connection state (1=connected)',
  registers: [register],
});

export async function startAdminServer(): Promise<ReturnType<typeof Fastify>> {
  const server = Fastify({
    logger: false,
    disableRequestLogging: true,
  });

  server.addHook('onResponse', (request: FastifyRequest, reply: FastifyReply, done) => {
    const path = request.url.split('?')[0];
    if (!shouldLogRequest(path, reply.statusCode)) {
      done();
      return;
    }

    const processTimeMs = reply.elapsedTime;
    logger.info({
      status_code: reply.statusCode,
      process_time_ms: Math.round(processTimeMs * 1000) / 1000,
      method: request.method,
      path: request.url,
      client_ip: getClientIp(request),
      user_agent: request.headers['user-agent'],
    }, 'access');
    done();
  });

  server.get('/healthz', async (_req, reply) => {
    const status = getHealthStatus();
    reply.status(isConnected() ? 200 : 503);
    return status;
  });

  server.get('/metrics', async (_req, reply) => {
    reply.header('Content-Type', register.contentType);
    return register.metrics();
  });

  await server.listen({ port: config.ADMIN_PORT, host: config.HOST });
  logger.info({ host: config.HOST, port: config.ADMIN_PORT }, 'admin_server_started');
  return server;
}
