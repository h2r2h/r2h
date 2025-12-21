import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/config.js', () => ({
  config: {
    ADMIN_PORT: 9100,
    HOST: '0.0.0.0',
  },
}));

vi.mock('../../src/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
  shouldLogRequest: vi.fn(() => true),
}));

vi.mock('../../src/health.js', () => ({
  getHealthStatus: vi.fn(() => ({ status: 'ok', rabbitmq: 'connected' })),
  isConnected: vi.fn(() => true),
}));

import {
  register,
  messagesConsumed,
  messagesAcked,
  messagesNacked,
  httpRequests,
  rabbitmqConnected,
} from '../../src/metrics.js';

describe('metrics', () => {
  beforeEach(async () => {
    register.resetMetrics();
  });

  it('should expose messages_consumed counter', async () => {
    messagesConsumed.inc();
    messagesConsumed.inc();
    const metrics = await register.metrics();
    expect(metrics).toContain('r2h_messages_consumed_total 2');
  });

  it('should expose messages_acked counter', async () => {
    messagesAcked.inc();
    const metrics = await register.metrics();
    expect(metrics).toContain('r2h_messages_acked_total 1');
  });

  it('should expose messages_nacked counter with labels', async () => {
    messagesNacked.inc({ requeue: 'true' });
    messagesNacked.inc({ requeue: 'false' });
    messagesNacked.inc({ requeue: 'false' });
    const metrics = await register.metrics();
    expect(metrics).toContain('r2h_messages_nacked_total{requeue="true"} 1');
    expect(metrics).toContain('r2h_messages_nacked_total{requeue="false"} 2');
  });

  it('should expose http_requests counter with labels', async () => {
    httpRequests.inc({ status: '2xx' });
    httpRequests.inc({ status: '5xx' });
    const metrics = await register.metrics();
    expect(metrics).toContain('r2h_http_requests_total{status="2xx"} 1');
    expect(metrics).toContain('r2h_http_requests_total{status="5xx"} 1');
  });

  it('should expose rabbitmq_connected gauge', async () => {
    rabbitmqConnected.set(1);
    const metrics = await register.metrics();
    expect(metrics).toContain('r2h_rabbitmq_connected 1');
  });
});

describe('admin server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return 200 on /healthz when connected', async () => {
    const { isConnected } = await import('../../src/health.js');
    vi.mocked(isConnected).mockReturnValue(true);

    const { startAdminServer } = await import('../../src/metrics.js');
    const server = await startAdminServer();

    const response = await server.inject({
      method: 'GET',
      url: '/healthz',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', rabbitmq: 'connected' });

    await server.close();
  });

  it('should return 503 on /healthz when disconnected', async () => {
    const { isConnected, getHealthStatus } = await import('../../src/health.js');
    vi.mocked(isConnected).mockReturnValue(false);
    vi.mocked(getHealthStatus).mockReturnValue({ status: 'degraded', rabbitmq: 'disconnected' });

    const { startAdminServer } = await import('../../src/metrics.js');
    const server = await startAdminServer();

    const response = await server.inject({
      method: 'GET',
      url: '/healthz',
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'degraded', rabbitmq: 'disconnected' });

    await server.close();
  });

  it('should return metrics on /metrics', async () => {
    const { startAdminServer } = await import('../../src/metrics.js');
    const server = await startAdminServer();

    const response = await server.inject({
      method: 'GET',
      url: '/metrics',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');

    await server.close();
  });
});
