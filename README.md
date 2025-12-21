# r2h - RabbitMQ to HTTP Consumer

Consumes messages from RabbitMQ and replays them as HTTP requests to a target service.

## Usage

```bash
npm install
npm run build
npm start
```

Development mode with hot reload:
```bash
npm run dev
```

Setup queues only (no consuming):
```bash
npm run setup
# or: npm start -- --setup-only
```

## Configuration

| Variable                    | Required | Default         | Description                                              |
| --------------------------- | -------- | --------------- | -------------------------------------------------------- |
| `RABBITMQ_URL`              | Yes      | -               | AMQP connection URL                                      |
| `TARGET_BASE_URL`           | Yes      | -               | Base URL for HTTP replay (e.g., `http://localhost:3000`) |
| `ADMIN_PORT`                | No       | `9100`          | Admin/metrics server port                                |
| `HOST`                      | No       | `0.0.0.0`       | Listen address                                           |
| `RABBITMQ_EXCHANGE`         | No       | `consume`       | Exchange to consume from                                 |
| `RABBITMQ_PUBLISH_EXCHANGE` | No       | `publish`       | Exchange for internal routing (DLX)                      |
| `RABBITMQ_QUEUE`            | No       | `http-requests` | Queue name prefix                                        |
| `RABBITMQ_ROUTING_KEY`      | No       | (empty)         | Routing key filter (empty = `#` wildcard)                |
| `PREFETCH_COUNT`            | No       | `10`            | Concurrent messages per consumer                         |
| `RETRY_ATTEMPTS`            | No       | `3`             | Max retry attempts before trash                          |
| `RETRY_DELAY_MS`            | No       | `10000`         | Delay between retries (limbo TTL)                        |
| `HTTP_TIMEOUT_MS`           | No       | `30000`         | HTTP request timeout in milliseconds                     |
| `FILTER_PLUGIN_PATH`        | No       | (empty)         | Path to optional filter plugin                           |

Supports `.env` files.

## Endpoints

### Admin Server (ADMIN_PORT)

- `GET /healthz` - Health check (200 if RabbitMQ connected, 503 otherwise)
- `GET /metrics` - Prometheus metrics

## Message Format

Expects messages with envelope:

```json
{
  "metadata": {
    "metadata_version": "v1",
    "created_at": "2024-01-15T10:30:00.000Z",
    "traceparent": "00-...",
    "message_type": "h2r",
    "message_version": "v1"
  },
  "content": {
    "method": "POST",
    "url": "/api/webhook",
    "headers": {"content-type": ["application/json"]},
    "body": "...",
    "bodyEncoding": "utf8"
  }
}
```

Messages without valid `metadata.metadata_version` are sent to trash with reason `invalid_envelope`.

## Queue Topology

Three-queue DLX pattern:

```
{queue}.main → {queue}.limbo (TTL delay) → back to main or {queue}.trash
```

| Queue           | Purpose                                    |
| --------------- | ------------------------------------------ |
| `{queue}.main`  | Primary work queue                         |
| `{queue}.limbo` | Retry delay queue (TTL = `RETRY_DELAY_MS`) |
| `{queue}.trash` | Dead-letter queue for failed messages      |

All queues use quorum queue type.

## Retry Logic

| HTTP Status   | Behavior                                        |
| ------------- | ----------------------------------------------- |
| 2xx           | Ack (success)                                   |
| 4xx           | Send to trash (non-retryable)                   |
| 5xx           | Retry with delay, then trash after max attempts |
| Network error | Retry                                           |

## Filter Plugin

Optional message filtering via external module. Set `FILTER_PLUGIN_PATH` to a JS module path.

Plugin interface:
```typescript
export interface FilterInput {
  headers: Record<string, string[]>;
  body: string;
  bodyEncoding?: 'utf8' | 'base64';
  method: string;
  url: string;
}

export interface FilterResult {
  forward: boolean;
  reason?: string;
}

export function filter(input: FilterInput): FilterResult | Promise<FilterResult>;
```

Filters can use either named exports or default exports:

**Named export:**
```javascript
export function filter(input) {
  if (input.url.startsWith('/internal')) {
    return { forward: false, reason: 'internal_endpoint' };
  }
  return { forward: true };
}
```

**Default export (function):**
```javascript
export default function(input) {
  if (input.url.startsWith('/internal')) {
    return { forward: false, reason: 'internal_endpoint' };
  }
  return { forward: true };
}
```

## Metrics

| Metric                              | Type      | Labels    | Description                                                |
| ----------------------------------- | --------- | --------- | ---------------------------------------------------------- |
| `r2h_messages_consumed_total`       | Counter   | -         | Messages received                                          |
| `r2h_messages_acked_total`          | Counter   | -         | Successfully processed                                     |
| `r2h_messages_nacked_total`         | Counter   | `requeue` | Rejected messages (`false` = sent to DLX for retry/trash) |
| `r2h_http_requests_total`           | Counter   | `status`  | Outgoing HTTP requests                                     |
| `r2h_http_request_duration_seconds` | Histogram | -         | HTTP latency to target                                     |
| `r2h_rabbitmq_connected`            | Gauge     | -         | Connection state (1=up)                                    |

Plus Node.js default metrics.

## Testing

```bash
npm run test:unit          # Unit tests only
npm run test:e2e           # E2E tests (starts RabbitMQ via testcontainers)
npm test                   # All tests
```

### Reusing RabbitMQ container

Keep the container running after tests for faster re-runs:

```bash
KEEP_CONTAINERS=true npm run test:e2e
```

Output shows connection details:
```
🐰 RabbitMQ container kept running:
   AMQP: amqp://my-user1:my-user1@localhost:32825/
   Management: http://guest:guest@localhost:32826
   Stop with: docker stop <container_id>
```

### Using external RabbitMQ

Run tests against an existing RabbitMQ instance:

```bash
EXTERNAL_RABBITMQ_URL=amqp://my-user1:my-user1@localhost:32825/ npm run test:e2e
```

## Behavior

- Automatic reconnection on connection loss
- Graceful shutdown: stops consuming, waits for in-flight messages
- `host` and `content-length` headers stripped before replay
