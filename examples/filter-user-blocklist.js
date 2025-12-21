import { readFileSync } from 'node:fs';

const BLOCKLIST_PATH = process.env.BLOCKLIST_PATH;
if (!BLOCKLIST_PATH) {
  throw new Error('BLOCKLIST_PATH environment variable is required');
}

const content = readFileSync(BLOCKLIST_PATH, 'utf-8');
const BLOCKED_USER_IDS = new Set(
  content.split('\n').map(line => line.trim()).filter(Boolean)
);

console.log(`Loaded ${BLOCKED_USER_IDS.size} blocked userIds from ${BLOCKLIST_PATH}`);

export function filter({ body, bodyEncoding }) {
  let parsed;
  try {
    const decoded = bodyEncoding === 'base64'
      ? Buffer.from(body, 'base64').toString('utf-8')
      : body;
    parsed = JSON.parse(decoded);
  } catch {
    return { forward: true };
  }

  const userId = parsed.userId;
  if (userId && BLOCKED_USER_IDS.has(userId)) {
    return { forward: false, reason: `blocked userId: ${userId}` };
  }

  return { forward: true };
}
