import { AUDIO_MAX, TEXT_MAX, validSecret, privateAddress, loopback, validScope, validWav, voiceError } from './private-wire.mjs';

function originOf(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid private worker origin.'); }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const tailnet = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(privateAddress(host) || tailnet) ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(host)))) {
    throw new TypeError('Invalid private worker origin.');
  }
  return url.origin;
}

async function readResponse(response, max) {
  if (Number(response.headers.get('content-length')) > max) {
    void response.body?.cancel().catch(() => {});
    throw voiceError('RESPONSE_TOO_LARGE');
  }
  if (!response.body) throw voiceError('INVALID_RESPONSE');
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > max) {
        void reader.cancel().catch(() => {});
        throw voiceError('RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}

/** Server-side only. The configured bearer token must never be sent to browsers. */
export function createPrivateVoiceClient({ origin, secret, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const base = originOf(origin);
  if (!validSecret(secret) || typeof fetchImpl !== 'function' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new TypeError('Invalid private worker configuration.');
  async function call(path, { scope, body, type, signal, max = 4096 } = {}) {
    if (path !== '/v1/health' && !validScope(scope)) throw voiceError('DENIED');
    if (signal?.aborted) throw voiceError('CANCELLED');
    const deadline = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const headers = { authorization: 'Bearer ' + secret };
    if (scope) {
      headers['x-a2z-org'] = scope.orgId;
      headers['x-a2z-device'] = scope.deviceId;
      headers['x-a2z-class'] = scope.dataClass;
    }
    if (type) headers['content-type'] = type;
    try {
      const response = await fetchImpl(base + path, { method: body === undefined ? 'GET' : 'POST',
        headers, body, signal: combined, redirect: 'error' });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw voiceError(response.status === 401 || response.status === 403 ? 'DENIED' : 'UNAVAILABLE');
      }
      const expected = path === '/v1/tts' ? 'audio/wav' : 'application/json';
      if (response.headers.get('content-type')?.split(';')[0] !== expected) {
        void response.body?.cancel().catch(() => {});
        throw voiceError('INVALID_RESPONSE');
      }
      return await readResponse(response, max);
    } catch (e) {
      if (signal?.aborted) throw voiceError('CANCELLED');
      if (deadline.aborted) throw voiceError('TIMEOUT');
      if (['DENIED', 'UNAVAILABLE', 'INVALID_RESPONSE', 'RESPONSE_TOO_LARGE'].includes(e?.code)) throw e;
      throw voiceError('UNAVAILABLE');
    }
  }
  const json = bytes => {
    try { return JSON.parse(bytes.toString('utf8')); } catch { throw voiceError('INVALID_RESPONSE'); }
  };
  return {
    async health({ signal } = {}) {
      try { return json(await call('/v1/health', { signal })).ready === true; }
      catch (e) { if (e.code === 'CANCELLED') throw e; return false; }
    },
    async transcribe(wav, scope, { signal } = {}) {
      if (!validWav(wav) || wav.length > AUDIO_MAX) throw voiceError('INVALID_INPUT');
      const result = json(await call('/v1/stt', { scope, body: wav, type: 'audio/wav', signal, max: TEXT_MAX * 4 + 100 }));
      if (typeof result?.text !== 'string' || result.text.length > TEXT_MAX) throw voiceError('INVALID_RESPONSE');
      return result.text;
    },
    async synthesize(text, scope, { signal } = {}) {
      if (typeof text !== 'string' || !text.trim() || text.length > TEXT_MAX) throw voiceError('INVALID_INPUT');
      const result = await call('/v1/tts', { scope, body: JSON.stringify({ text }), type: 'application/json', signal, max: AUDIO_MAX });
      if (!validWav(result)) throw voiceError('INVALID_RESPONSE');
      return result;
    },
  };
}
