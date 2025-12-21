import envSchema from 'env-schema';

const schema = {
  type: 'object',
  required: ['TARGET_BASE_URL', 'RABBITMQ_URL', 'RABBITMQ_ROUTING_KEY'],
  properties: {
    ADMIN_PORT: { type: 'number', default: 9100 },
    HOST: { type: 'string', default: '0.0.0.0' },
    RABBITMQ_URL: { type: 'string' },
    RABBITMQ_EXCHANGE: { type: 'string', default: 'consume' },
    RABBITMQ_PUBLISH_EXCHANGE: { type: 'string', default: 'publish' },
    RABBITMQ_QUEUE: { type: 'string', default: 'http-requests' },
    RABBITMQ_ROUTING_KEY: { type: 'string' },
    TARGET_BASE_URL: { type: 'string' },
    PREFETCH_COUNT: { type: 'number', default: 10 },
    RETRY_ATTEMPTS: { type: 'number', default: 3 },
    RETRY_DELAY_MS: { type: 'number', default: 10000 },
    HTTP_TIMEOUT_MS: { type: 'number', default: 30000 },
    FILTER_PLUGIN_PATH: { type: 'string', default: '' },
  },
} as const;

export interface Config {
  ADMIN_PORT: number;
  HOST: string;
  RABBITMQ_URL: string;
  RABBITMQ_EXCHANGE: string;
  RABBITMQ_PUBLISH_EXCHANGE: string;
  RABBITMQ_QUEUE: string;
  RABBITMQ_ROUTING_KEY: string;
  TARGET_BASE_URL: string;
  PREFETCH_COUNT: number;
  RETRY_ATTEMPTS: number;
  RETRY_DELAY_MS: number;
  HTTP_TIMEOUT_MS: number;
  FILTER_PLUGIN_PATH: string;
}

export function loadConfig(): Config {
  return envSchema<Config>({ schema, dotenv: { quiet: true } });
}

export const config = loadConfig();
