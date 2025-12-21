import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

describe('config', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should load config with defaults', async () => {
    process.env.RABBITMQ_URL = 'amqp://localhost';
    process.env.TARGET_BASE_URL = 'http://localhost:8080';
    process.env.RABBITMQ_ROUTING_KEY = 'test.routing.key';

    const { loadConfig } = await import('../../src/config.js');
    const config = loadConfig();

    expect(config.ADMIN_PORT).toBe(9100);
    expect(config.HOST).toBe('0.0.0.0');
    expect(config.RABBITMQ_EXCHANGE).toBe('consume');
    expect(config.RABBITMQ_PUBLISH_EXCHANGE).toBe('publish');
    expect(config.RABBITMQ_QUEUE).toBe('http-requests');
    expect(config.RABBITMQ_ROUTING_KEY).toBe('test.routing.key');
    expect(config.PREFETCH_COUNT).toBe(10);
    expect(config.RETRY_ATTEMPTS).toBe(3);
    expect(config.RETRY_DELAY_MS).toBe(10000);
  });

  it('should load custom values from env', async () => {
    process.env.ADMIN_PORT = '9199';
    process.env.HOST = '127.0.0.1';
    process.env.RABBITMQ_URL = 'amqp://custom:5672';
    process.env.RABBITMQ_EXCHANGE = 'custom-consume';
    process.env.RABBITMQ_PUBLISH_EXCHANGE = 'custom-publish';
    process.env.RABBITMQ_QUEUE = 'custom-queue';
    process.env.RABBITMQ_ROUTING_KEY = 'custom.routing.key';
    process.env.TARGET_BASE_URL = 'http://custom:9000';
    process.env.PREFETCH_COUNT = '20';
    process.env.RETRY_ATTEMPTS = '5';
    process.env.RETRY_DELAY_MS = '5000';

    const { loadConfig } = await import('../../src/config.js');
    const config = loadConfig();

    expect(config.ADMIN_PORT).toBe(9199);
    expect(config.HOST).toBe('127.0.0.1');
    expect(config.RABBITMQ_URL).toBe('amqp://custom:5672');
    expect(config.RABBITMQ_EXCHANGE).toBe('custom-consume');
    expect(config.RABBITMQ_PUBLISH_EXCHANGE).toBe('custom-publish');
    expect(config.RABBITMQ_QUEUE).toBe('custom-queue');
    expect(config.RABBITMQ_ROUTING_KEY).toBe('custom.routing.key');
    expect(config.TARGET_BASE_URL).toBe('http://custom:9000');
    expect(config.PREFETCH_COUNT).toBe(20);
    expect(config.RETRY_ATTEMPTS).toBe(5);
    expect(config.RETRY_DELAY_MS).toBe(5000);
  });

  it('should throw on missing required TARGET_BASE_URL', async () => {
    process.env.RABBITMQ_URL = 'amqp://localhost';
    delete process.env.TARGET_BASE_URL;

    await expect(import('../../src/config.js')).rejects.toThrow(/TARGET_BASE_URL/);
  });

  it('should throw on missing required RABBITMQ_URL', async () => {
    delete process.env.RABBITMQ_URL;
    process.env.TARGET_BASE_URL = 'http://localhost:8080';

    await expect(import('../../src/config.js')).rejects.toThrow(/RABBITMQ_URL/);
  });
});
