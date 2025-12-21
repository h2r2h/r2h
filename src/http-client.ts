import { config } from './config.js';
import { httpRequests, httpRequestDuration } from './metrics.js';

export interface HttpMessage {
  method: string;
  url: string;
  headers: Record<string, string[]>;
  body: string;
  bodyEncoding?: 'utf8' | 'base64';
}

export interface Metadata {
  metadata_version: 'v1';
  created_at: string;
  traceparent?: string;
  message_type: string;
  message_version: string;
}

export interface Envelope {
  metadata: Metadata;
  content: HttpMessage;
}

export interface HttpResult {
  success: boolean;
  status: number;
  retryable: boolean;
  error?: 'invalid_url' | 'network_error';
}

function getStatusCategory(status: number): string {
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500) return '5xx';
  return 'other';
}

function decodeBody(body: string, encoding: 'utf8' | 'base64' | undefined): string | Buffer {
  if (!body) return '';
  if (encoding === 'base64') {
    return Buffer.from(body, 'base64');
  }
  return body;
}

function buildHeaders(messageHeaders: Record<string, string[]>): Headers {
  const headers = new Headers();
  for (const [key, values] of Object.entries(messageHeaders)) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'host' || lowerKey === 'content-length') continue;
    for (const v of values) {
      headers.append(key, v);
    }
  }
  return headers;
}

export async function replayRequest(message: HttpMessage): Promise<HttpResult> {
  const end = httpRequestDuration.startTimer();

  if (!message.url || !message.url.startsWith('/')) {
    end();
    httpRequests.inc({ status: 'error' });
    return { success: false, status: 0, retryable: false, error: 'invalid_url' };
  }

  const url = `${config.TARGET_BASE_URL}${message.url}`;
  const headers = buildHeaders(message.headers);
  const body = decodeBody(message.body, message.bodyEncoding);
  const hasBody = message.method !== 'GET' && message.method !== 'HEAD' && body;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.HTTP_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: message.method,
      headers,
      body: hasBody ? body : undefined,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    await response.body?.cancel();

    end();
    httpRequests.inc({ status: getStatusCategory(response.status) });

    return {
      success: response.status >= 200 && response.status < 300,
      status: response.status,
      retryable: response.status >= 500,
    };
  } catch (error) {
    clearTimeout(timeoutId);
    end();
    httpRequests.inc({ status: 'error' });
    return {
      success: false,
      status: 0,
      retryable: true,
    };
  }
}
