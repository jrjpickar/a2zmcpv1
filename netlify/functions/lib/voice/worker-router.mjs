import { createHash } from 'node:crypto';

// The caller supplies authenticated device identity and server-side policy. The
// transport must never persist audio. claim must atomically reserve a key across
// instances for at least ttlMs; it stores only the opaque key and expiry.
const error = code => Object.assign(new Error('Voice worker request failed.'), { code });
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const bounded = (value, fallback, min, max) => Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;

async function within(fn, parent, ms) {
  parent.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  let timer, onAbort;
  const stopped = new Promise((_, reject) => {
    onAbort = () => reject(error(parent.aborted ? 'CANCELLED' : 'TIMEOUT'));
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => controller.abort(), ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return fn(signal);
    }), stopped]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * createVoiceWorkerRouter({ workers, authorize, health, send, claim, ...limits })
 * workers is a primary-first list of server-configured IDs. authorize(request, {signal}) returns
 * { allowed: true, orgId, deviceId, dataClass: 'a2z' } from trusted policy.
 * Policy must verify device membership and data classification independently
 * of caller-supplied fields, including any referenced private or LCP data.
 * health(id, {signal}) returns true only for a ready worker. send(id, request,
 * {signal, idempotencyKey}) returns the response. A transport error may set
 * notAccepted=true ONLY when it can prove no worker accepted the request.
 * claim(key, {ttlMs, signal}) returns true only for a new atomic reservation.
 * route({id, orgId, deviceId, dataClass, text}, {signal}) never stores content.
 */
export function createVoiceWorkerRouter({ workers, authorize, health, send, claim,
  timeoutMs, attemptMs, healthMs, cooldownMs, ttlMs, now = Date.now } = {}) {
  if (!Array.isArray(workers) || !workers.length || workers.length > 4 ||
      !workers.every(identifier) || new Set(workers).size !== workers.length ||
      ![authorize, health, send, claim].every(fn => typeof fn === 'function')) throw new TypeError('Invalid voice router configuration.');
  const order = [...workers];
  const total = bounded(timeoutMs, 15000, 20, 60000);
  const attempt = bounded(attemptMs, 7000, 10, total);
  const probe = bounded(healthMs, 1000, 10, total);
  const cooldown = bounded(cooldownMs, 5000, 0, 60000);
  const retention = bounded(ttlMs, 120000, total * 2, 600000);
  const downUntil = new Map();

  return async function route(input, { signal: external } = {}) {
    const parent = external || new AbortController().signal;
    if (parent.aborted) throw error('CANCELLED');
    if (!input || ![input.id, input.orgId, input.deviceId].every(identifier) ||
        input.orgId !== 'a2z' || input.dataClass !== 'a2z' || typeof input.text !== 'string' ||
        !input.text.trim() || input.text.length > 16000) throw error('DENIED');
    // Snapshot only the allowed fields. No caller-selected endpoint or routing hints.
    const request = Object.freeze({ id: input.id, orgId: input.orgId, deviceId: input.deviceId,
      dataClass: input.dataClass, text: input.text });
    const deadline = now() + total;
    const remaining = () => Math.max(0, deadline - now());
    const run = async (fn, limit) => {
      if (parent.aborted) throw error('CANCELLED');
      if (!remaining()) throw error('TIMEOUT');
      try { return await within(fn, parent, Math.min(limit, remaining())); }
      catch (e) { if (parent.aborted) throw error('CANCELLED'); throw e; }
    };
    let policy;
    try {
      policy = await run(s => authorize(request, { signal: s }), total);
    } catch (e) {
      if (e?.code === 'CANCELLED' || e?.code === 'TIMEOUT') throw e;
      throw error('DENIED');
    }
    if (policy?.allowed !== true || policy.orgId !== request.orgId ||
        policy.deviceId !== request.deviceId || policy.dataClass !== 'a2z') throw error('DENIED');

    const key = createHash('sha256').update(JSON.stringify(['jose-voice-v1', request.orgId, request.deviceId, request.id])).digest('hex');
    let reserved;
    try { reserved = await run(s => claim(key, { ttlMs: retention, signal: s }), total); }
    catch (e) {
      if (e?.code === 'CANCELLED' || e?.code === 'TIMEOUT') throw e;
      throw error('UNAVAILABLE');
    }
    if (reserved !== true) throw error('DUPLICATE');

    for (const worker of order) {
      if ((downUntil.get(worker) || 0) > now()) continue;
      let ready = false;
      try { ready = await run(s => health(worker, { signal: s }), probe); }
      catch (e) { if (e?.code === 'CANCELLED') throw e; }
      if (ready !== true) {
        downUntil.set(worker, now() + cooldown);
        continue;
      }
      try {
        return await run(s => send(worker, request, { signal: s, idempotencyKey: key }), attempt);
      } catch (e) {
        if (e?.code === 'CANCELLED' || parent.aborted) throw error('CANCELLED');
        downUntil.set(worker, now() + cooldown);
        // Timeouts and unknown errors can mean the request was already accepted.
        // Never fail over in that case, even if the transport ignored cancellation.
        if (e?.notAccepted !== true) throw error(e?.code === 'TIMEOUT' ? 'TIMEOUT' : 'DELIVERY_UNKNOWN');
      }
    }
    throw error(remaining() ? 'UNAVAILABLE' : 'TIMEOUT');
  };
}
