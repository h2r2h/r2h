import { describe, it, expect, beforeEach } from 'vitest';
import { setConnected, isConnected, getHealthStatus } from '../../src/health.js';

describe('health', () => {
  beforeEach(() => {
    setConnected(false);
  });

  describe('setConnected / isConnected', () => {
    it('should default to disconnected', () => {
      expect(isConnected()).toBe(false);
    });

    it('should update connection state', () => {
      setConnected(true);
      expect(isConnected()).toBe(true);
      setConnected(false);
      expect(isConnected()).toBe(false);
    });
  });

  describe('getHealthStatus', () => {
    it('should return degraded when disconnected', () => {
      setConnected(false);
      expect(getHealthStatus()).toEqual({
        status: 'degraded',
        rabbitmq: 'disconnected',
      });
    });

    it('should return ok when connected', () => {
      setConnected(true);
      expect(getHealthStatus()).toEqual({
        status: 'ok',
        rabbitmq: 'connected',
      });
    });
  });
});
