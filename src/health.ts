let connected = false;

export function setConnected(state: boolean): void {
  connected = state;
}

export function isConnected(): boolean {
  return connected;
}

export function getHealthStatus(): { status: string; rabbitmq: string } {
  return {
    status: connected ? 'ok' : 'degraded',
    rabbitmq: connected ? 'connected' : 'disconnected',
  };
}
