// Opt-in, process-local failover for private voice workers. No payload logging or persistence.
import { createHash } from 'node:crypto';
import { createPrivateVoiceClient } from './private-client.mjs';
import { AUDIO_MAX, TEXT_MAX, validId, validScope, validWav, voiceError } from './private-wire.mjs';

function integer(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new TypeError('Invalid voice failover limit.');
  return value;
}
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(x));
const keyOf = r => createHash('sha256').update(JSON.stringify(['jose-private-voice-v1', r.orgId, r.deviceId, r.id])).digest('hex');

/**
 * authorize(metadata,{signal}) must use trusted server-side authentication and
 * current device membership/classification. It returns {allowed:true,orgId,
 * deviceId,dataClass:'a2z'}. Only metadata reaches policy. Each controller owns
 * its bounded in-memory claim table. Multiple processes need a shared atomic
 * claim service instead of this process-local controller.
 */
export function createPrivateVoiceFailover({ enabled = false, workers, authorize,
  timeoutMs, attemptMs, healthMs, cooldownMs, ttlMs, maxClaims, maxPending, now = Date.now } = {}) {
  if (enabled !== true || !Array.isArray(workers) || !workers.length || workers.length > 4 ||
      !workers.every(w => record(w) && validId(w.id)) || new Set(workers.map(w => w.id)).size !== workers.length ||
      typeof authorize !== 'function' || typeof now !== 'function') throw new TypeError('Invalid private voice failover configuration.');
  const clients = workers.map(({ id, ...config }) => ({ id, client: createPrivateVoiceClient(config), downUntil: 0 }));
  const total = integer(timeoutMs, 15000, 20, 60000);
  const attempt = integer(attemptMs, Math.min(7000, total), 10, total);
  const probe = integer(healthMs, Math.min(1000, total), 10, total);
  const cooldown = integer(cooldownMs, 5000, 0, 60000);
  const retention = integer(ttlMs, Math.max(120000, total * 2), total * 2, 600000);
  const claimLimit = integer(maxClaims, 1024, 1, 100000);
  const pendingLimit = integer(maxPending, 16, 1, 128);
  const claims = new Map();
  let pending = 0, lastTime = -Infinity;
  function time() {
    const t = now();
    if (!Number.isSafeInteger(t) || t < lastTime) throw voiceError('UNAVAILABLE');
    lastTime = t;
    return t;
  }
  function reserve(meta) {
    const t = time(), key = keyOf(meta);
    for (const [k, expires] of claims) if (expires <= t) claims.delete(k);
    if (claims.has(key)) throw voiceError('DUPLICATE');
    // Never evict live claims to make room for a new request.
    if (claims.size >= claimLimit) throw voiceError('UNAVAILABLE');
    claims.set(key, t + retention);
  }
  async function bounded(fn, parent, ms) {
    if (parent.aborted) throw voiceError('CANCELLED');
    if (pending >= pendingLimit) throw voiceError('BUSY');
    const controller = new AbortController(), signal = AbortSignal.any([parent, controller.signal]);
    let timer, onAbort;
    const stopped = new Promise((_, reject) => {
      onAbort = () => reject(voiceError(parent.aborted ? 'CANCELLED' : 'TIMEOUT'));
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => controller.abort(), ms);
    });
    pending++;
    // Retain the slot until the underlying work settles, even if it ignores abort.
    const work = Promise.resolve().then(() => { signal.throwIfAborted(); return fn(signal); });
    void work.then(() => { pending--; }, () => { pending--; });
    try { return await Promise.race([work, stopped]); }
    catch (error) {
      if (parent.aborted) throw voiceError('CANCELLED');
      if (controller.signal.aborted) throw voiceError('TIMEOUT');
      throw error;
    }
    finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
  }
  async function route(operation, input, { signal: external } = {}) {
    const parent = external || new AbortController().signal;
    if (parent.aborted) throw voiceError('CANCELLED');
    const field = operation === 'stt' ? 'wav' : 'text';
    if (!record(input) || Object.keys(input).some(k => !['id', 'orgId', 'deviceId', 'dataClass', field].includes(k)) ||
        !validId(input.id) || !validScope(input)) throw voiceError('DENIED');
    const meta = Object.freeze({ id: input.id, orgId: input.orgId, deviceId: input.deviceId, dataClass: 'a2z', operation });
    const deadline = time() + total;
    const run = (fn, limit) => {
      const remaining = deadline - time();
      if (parent.aborted) throw voiceError('CANCELLED');
      if (remaining <= 0) throw voiceError('TIMEOUT');
      return bounded(fn, parent, Math.min(limit, remaining));
    };
    let policy;
    try { policy = await run(s => authorize(meta, { signal: s }), total); }
    catch (e) {
      if (['CANCELLED', 'TIMEOUT', 'BUSY'].includes(e?.code)) throw e;
      throw voiceError('DENIED');
    }
    if (policy?.allowed !== true || policy.orgId !== meta.orgId || policy.deviceId !== meta.deviceId ||
        policy.dataClass !== 'a2z') throw voiceError('DENIED');

    let payload;
    if (operation === 'stt') {
      if (!validWav(input.wav) || input.wav.length > AUDIO_MAX) throw voiceError('INVALID_INPUT');
      payload = Buffer.from(input.wav);
    } else {
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > TEXT_MAX) throw voiceError('INVALID_INPUT');
      payload = input.text;
    }
    reserve(meta);
    const scope = Object.freeze({ orgId: meta.orgId, deviceId: meta.deviceId, dataClass: 'a2z' });
    for (const worker of clients) {
      if (worker.downUntil > time()) continue;
      let ready = false;
      try { ready = await run(s => worker.client.health({ signal: s }), probe); }
      catch (e) {
        if (['CANCELLED', 'BUSY'].includes(e?.code)) throw e;
        if (time() >= deadline) throw voiceError('TIMEOUT');
      }
      if (!ready) { worker.downUntil = time() + cooldown; continue; }
      try {
        return await run(s => operation === 'stt'
          ? worker.client.transcribe(payload, scope, { signal: s })
          : worker.client.synthesize(payload, scope, { signal: s }), attempt);
      } catch (e) {
        if (e?.code === 'CANCELLED' || parent.aborted) throw voiceError('CANCELLED');
        if (e?.code === 'BUSY') throw e;
        worker.downUntil = time() + cooldown;
        // Dispatch may have reached the worker. Never replay on a secondary.
        if (e?.code === 'DENIED') throw voiceError('DENIED');
        throw voiceError(e?.code === 'TIMEOUT' ? 'TIMEOUT' : 'DELIVERY_UNKNOWN');
      }
    }
    throw voiceError(time() >= deadline ? 'TIMEOUT' : 'UNAVAILABLE');
  }
  return {
    transcribe(input, options) { return route('stt', input, options); },
    synthesize(input, options) { return route('tts', input, options); }
  };
}
