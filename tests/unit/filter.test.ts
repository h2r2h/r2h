import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeFileSync, unlinkSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

vi.mock('../../src/logger.js', () => ({
  logger: mockLogger,
}));

describe('filter', () => {
  const testDir = join(tmpdir(), `r2h-filter-test-${Date.now()}`);
  let originalFilterPath: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mkdirSync(testDir, { recursive: true });
    originalFilterPath = process.env.FILTER_PLUGIN_PATH;
  });

  afterEach(() => {
    if (originalFilterPath !== undefined) {
      process.env.FILTER_PLUGIN_PATH = originalFilterPath;
    } else {
      delete process.env.FILTER_PLUGIN_PATH;
    }
    try {
      rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  describe('loadFilter', () => {
    it('should do nothing when FILTER_PLUGIN_PATH is not set', async () => {
      delete process.env.FILTER_PLUGIN_PATH;

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: '' },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      const result = await applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      });

      expect(result).toEqual({ forward: true });
      expect(mockLogger.info).not.toHaveBeenCalled();
    });

    it('should load filter from path', async () => {
      const filterPath = join(testDir, 'test-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          return { forward: true };
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      expect(mockLogger.info).toHaveBeenCalledWith(
        { path: filterPath },
        'filter_plugin_loaded'
      );

      const result = await applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should load filter with default export', async () => {
      const filterPath = join(testDir, 'default-filter.js');
      writeFileSync(filterPath, `
        export default {
          filter(input) {
            return { forward: false, reason: 'blocked' };
          }
        };
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      expect(mockLogger.info).toHaveBeenCalledWith(
        { path: filterPath },
        'filter_plugin_loaded'
      );

      const result = await applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(false);
      expect(result.reason).toBe('blocked');
    });

    it('should load filter with default export function directly', async () => {
      const filterPath = join(testDir, 'default-fn-filter.js');
      writeFileSync(filterPath, `
        const filter = (input) => ({ forward: true });
        export default { filter };
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      expect(mockLogger.info).toHaveBeenCalledWith(
        { path: filterPath },
        'filter_plugin_loaded'
      );

      const result = await applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should load filter with default export as function', async () => {
      const filterPath = join(testDir, 'default-export-fn.js');
      writeFileSync(filterPath, `
        export default function(input) {
          return { forward: false, reason: 'default_export' };
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      expect(mockLogger.info).toHaveBeenCalledWith(
        { path: filterPath },
        'filter_plugin_loaded'
      );

      const result = await applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(false);
      expect(result.reason).toBe('default_export');
    });

    it('should throw when filter does not export filter function', async () => {
      const filterPath = join(testDir, 'invalid-filter.js');
      writeFileSync(filterPath, `
        export function notFilter(input) {
          return { forward: true };
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter } = await import('../../src/filter.js');

      await expect(loadFilter()).rejects.toThrow('Filter must export a function as default or named "filter"');
      expect(mockLogger.error).toHaveBeenCalled();
    });

    it('should throw when filter path does not exist', async () => {
      const filterPath = join(testDir, 'nonexistent.js');

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter } = await import('../../src/filter.js');

      await expect(loadFilter()).rejects.toThrow();
      expect(mockLogger.error).toHaveBeenCalled();
    });
  });

  describe('applyFilter', () => {
    it('should pass all input fields to filter', async () => {
      const filterPath = join(testDir, 'echo-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          return {
            forward: true,
            reason: JSON.stringify(input),
          };
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      const input = {
        method: 'POST',
        url: '/webhook',
        headers: { 'content-type': ['application/json'] },
        body: '{"test":true}',
        bodyEncoding: 'utf8' as const,
      };

      const result = await applyFilter(input);
      const echoed = JSON.parse(result.reason!);

      expect(echoed.method).toBe('POST');
      expect(echoed.url).toBe('/webhook');
      expect(echoed.headers['content-type']).toEqual(['application/json']);
      expect(echoed.body).toBe('{"test":true}');
      expect(echoed.bodyEncoding).toBe('utf8');
    });

    it('should handle async filter', async () => {
      const filterPath = join(testDir, 'async-filter.js');
      writeFileSync(filterPath, `
        export async function filter(input) {
          await new Promise(r => setTimeout(r, 10));
          return { forward: false, reason: 'async_filter' };
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      const result = await applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(false);
      expect(result.reason).toBe('async_filter');
    });

    it('should propagate sync filter exception', async () => {
      const filterPath = join(testDir, 'throwing-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          throw new Error('Filter crashed');
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      await expect(applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      })).rejects.toThrow('Filter crashed');
    });

    it('should propagate async filter exception', async () => {
      const filterPath = join(testDir, 'async-throwing-filter.js');
      writeFileSync(filterPath, `
        export async function filter(input) {
          await new Promise(r => setTimeout(r, 5));
          throw new Error('Async filter crashed');
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      await expect(applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      })).rejects.toThrow('Async filter crashed');
    });

    it('should throw when filter returns null', async () => {
      const filterPath = join(testDir, 'null-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          return null;
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      await expect(applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      })).rejects.toThrow('Filter returned null or undefined');
    });

    it('should throw when filter returns undefined', async () => {
      const filterPath = join(testDir, 'undefined-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          return undefined;
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      await expect(applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      })).rejects.toThrow('Filter returned null or undefined');
    });

    it('should throw when filter returns non-object', async () => {
      const filterPath = join(testDir, 'string-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          return "invalid";
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      await expect(applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      })).rejects.toThrow('Filter returned invalid type: string');
    });

    it('should throw when filter result missing forward field', async () => {
      const filterPath = join(testDir, 'no-forward-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          return { reason: 'test' };
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      await expect(applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      })).rejects.toThrow('Filter result must have a boolean "forward" field');
    });

    it('should throw when forward is not boolean', async () => {
      const filterPath = join(testDir, 'non-bool-forward-filter.js');
      writeFileSync(filterPath, `
        export function filter(input) {
          return { forward: 1 };
        }
      `);

      vi.doMock('../../src/config.js', () => ({
        config: { FILTER_PLUGIN_PATH: filterPath },
      }));

      const { loadFilter, applyFilter } = await import('../../src/filter.js');
      await loadFilter();

      await expect(applyFilter({
        method: 'GET',
        url: '/test',
        headers: {},
        body: '',
        bodyEncoding: 'utf8',
      })).rejects.toThrow('Filter result must have a boolean "forward" field');
    });
  });
});
