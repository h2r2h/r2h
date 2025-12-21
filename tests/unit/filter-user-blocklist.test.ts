import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BLOCKED_ID = '00000000-0000-0000-0000-000000000001';
const BLOCKED_ID_2 = '00000000-0000-0000-0000-000000000002';
const ALLOWED_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const blocklistPath = join(tmpdir(), `blocklist-test-${Date.now()}.txt`);

let filter: (input: { body: string; bodyEncoding?: string }) => { forward: boolean; reason?: string };

describe('filter-user-blocklist', () => {
  beforeAll(async () => {
    writeFileSync(blocklistPath, `${BLOCKED_ID}\n${BLOCKED_ID_2}\n`);
    process.env.BLOCKLIST_PATH = blocklistPath;
    const module = await import('../../examples/filter-user-blocklist.js');
    filter = module.filter;
  });

  afterAll(() => {
    unlinkSync(blocklistPath);
    delete process.env.BLOCKLIST_PATH;
  });

  describe('utf8 body', () => {
    it('should block request with blocked userId', () => {
      const result = filter({
        body: JSON.stringify({ userId: BLOCKED_ID }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(false);
      expect(result.reason).toContain(BLOCKED_ID);
    });

    it('should forward request with allowed userId', () => {
      const result = filter({
        body: JSON.stringify({ userId: ALLOWED_ID }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should forward request without userId field', () => {
      const result = filter({
        body: JSON.stringify({ other: 'data' }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });
  });

  describe('base64 body', () => {
    it('should block request with blocked userId', () => {
      const body = Buffer.from(JSON.stringify({ userId: BLOCKED_ID })).toString('base64');

      const result = filter({ body, bodyEncoding: 'base64' });

      expect(result.forward).toBe(false);
      expect(result.reason).toContain(BLOCKED_ID);
    });

    it('should forward request with allowed userId', () => {
      const body = Buffer.from(JSON.stringify({ userId: ALLOWED_ID })).toString('base64');

      const result = filter({ body, bodyEncoding: 'base64' });

      expect(result.forward).toBe(true);
    });
  });

  describe('invalid input', () => {
    it('should forward on invalid JSON', () => {
      const result = filter({
        body: 'not valid json',
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should forward on empty body', () => {
      const result = filter({
        body: '',
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should forward on invalid base64', () => {
      const result = filter({
        body: '!!!invalid-base64!!!',
        bodyEncoding: 'base64',
      });

      expect(result.forward).toBe(true);
    });
  });

  describe('edge cases', () => {
    it('should forward when userId is null', () => {
      const result = filter({
        body: JSON.stringify({ userId: null }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should forward when userId is empty string', () => {
      const result = filter({
        body: JSON.stringify({ userId: '' }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should handle nested userId (only checks top level)', () => {
      const result = filter({
        body: JSON.stringify({ data: { userId: BLOCKED_ID } }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should handle undefined bodyEncoding as utf8', () => {
      const result = filter({
        body: JSON.stringify({ userId: BLOCKED_ID }),
        bodyEncoding: undefined,
      });

      expect(result.forward).toBe(false);
    });

    it('should forward when userId is an integer', () => {
      const result = filter({
        body: JSON.stringify({ userId: 12345 }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should forward when userId is an array', () => {
      const result = filter({
        body: JSON.stringify({ userId: [BLOCKED_ID] }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should forward when userId is an object', () => {
      const result = filter({
        body: JSON.stringify({ userId: { id: BLOCKED_ID } }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });

    it('should forward when userId is a boolean', () => {
      const result = filter({
        body: JSON.stringify({ userId: true }),
        bodyEncoding: 'utf8',
      });

      expect(result.forward).toBe(true);
    });
  });
});
