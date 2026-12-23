// Slows down key guessing. After 30 different wrong keys from one address in a minute, that address is refused until the minute ends.
// Different keys, not requests: one computer that keeps sending one old key never blocks the rest of the office.
// Per instance, like admit() in mcp-runtime.mjs. Only a short hash of a wrong key is held, in memory, for that minute.
//
// The address is x-nf-client-connection-ip. Netlify sets it itself, and server/index.mjs sets it on the VM, so a caller cannot choose it.
// Without that header (calls inside the process, tests) nothing is counted.
import { createHash } from 'node:crypto';
import { securityEvent } from './security-log.mjs';

const WINDOW = 60000, MAX_KEYS = 30, MAX_ADDRESSES = 2000;
const failures = new Map();
const address = request => request.headers.get('x-nf-client-connection-ip')?.trim().slice(0, 64) || null;
const current = (request, now) => {
  const from = address(request), entry = from && failures.get(from);
  return entry && entry.until > now ? entry : null;
};

export const guessingBlocked = (request, now = Date.now()) => (current(request, now)?.keys.size ?? 0) >= MAX_KEYS;

export function wrongKey(request, supplied, now = Date.now()) {
  const from = address(request);
  if (!from || !supplied) return;
  securityEvent('access_denied', 401, now);
  let entry = current(request, now);
  if (!entry) {
    failures.delete(from);
    if (failures.size >= MAX_ADDRESSES) {
      for (const [key, item] of failures) if (item.until <= now) failures.delete(key);
      if (failures.size >= MAX_ADDRESSES) failures.delete(failures.keys().next().value);
    }
    entry = { until: now + WINDOW, keys: new Set() };
    failures.set(from, entry);
  }
  if (entry.keys.size < MAX_KEYS) entry.keys.add(createHash('sha256').update(supplied).digest('hex').slice(0, 16));
}
export const clearWrongKeys = () => failures.clear();
