import { initialize, startConsuming, shutdown } from './rabbitmq.js';
import { startAdminServer } from './metrics.js';
import { logger } from './logger.js';
import { config } from './config.js';

const setupOnly = process.argv.includes('--setup-only');

async function main(): Promise<void> {
  logger.info({
    version: process.env.VERSION || 'v0.0.0',
    commit_hash: process.env.COMMIT_HASH || '00000000-dirty',
    build_timestamp: process.env.BUILD_TIMESTAMP || '1970-01-01T00:00:00+00:00',
  }, 'startup');

  logger.info({
    queue: config.RABBITMQ_QUEUE,
    exchange: config.RABBITMQ_EXCHANGE,
    publish_exchange: config.RABBITMQ_PUBLISH_EXCHANGE,
    target_base_url: config.TARGET_BASE_URL,
    retry_attempts: config.RETRY_ATTEMPTS,
    retry_delay_ms: config.RETRY_DELAY_MS,
  }, 'config_loaded');

  await initialize();

  if (setupOnly) {
    logger.info('setup_complete');
    await shutdown();
    process.exit(0);
  }

  const adminServer = await startAdminServer();
  await startConsuming();

  logger.info('service_ready');

  const gracefulShutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutdown_started');
    await adminServer.close();
    logger.info('admin_server_closed');
    await shutdown();
    process.exit(0);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

main().catch((err) => {
  logger.error({ err }, 'fatal_error');
  process.exit(1);
});
