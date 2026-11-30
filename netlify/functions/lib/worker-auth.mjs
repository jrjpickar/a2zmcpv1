import { createHash, createHmac } from 'node:crypto';
import { safeEqual } from './voice/state.mjs';
import { update } from './jarvis-memory.mjs';
import { securityEvent } from './security-log.mjs';

const maxAge = 5 * 60 * 1000;

export function signWorker(secret, kind, body, now = Date.now()) {
  const signature = createHmac('sha256', secret).update(kind + ':' + now + ':' + body).digest('hex');
  return now + '.' + signature;
}

export function acceptsWorker(secret, kind, body, value, now = Date.now()) {
  const [, stamp] = /^(\d{13})\.[\da-f]{64}$/.exec(value || '') || [];
  const valid = Boolean(secret?.length >= 16 && stamp && Math.abs(now - Number(stamp)) <= maxAge &&
    safeEqual(Buffer.from(value), Buffer.from(signWorker(secret, kind, body, Number(stamp)))));
  if (!valid) securityEvent('worker_denied', 401);
  return valid;
}

export async function boundedText(input, maxBytes) {
  if (Number(input.headers.get('content-length')) > maxBytes) throw Object.assign(new Error('Input too large.'), { status: 413 });
  if (!input.body) return '';
  const reader = input.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw Object.assign(new Error('Input too large.'), { status: 413 });
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function claimDelivery(store, kind, id, now = Date.now()) {
  const key = createHash('sha256').update(id).digest('hex');
  const { result } = await update(store, kind + '/worker-deliveries', () => ({}), records => {
    if (records[key] && now - records[key] < 2 * maxAge) return false;
    for (const [entry, at] of Object.entries(records)) if (now - at >= 2 * maxAge) delete records[entry];
    if (Object.keys(records).length >= 1000) throw new Error('Worker delivery limit reached.');
    records[key] = now;
    return true;
  });
  return result;
}
