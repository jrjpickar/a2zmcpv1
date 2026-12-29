import http from 'node:http';
import https from 'node:https';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AUDIO_MAX, TEXT_MAX, validSecret, privateAddress, loopback, validScope, validWav } from './private-wire.mjs';

const digest = value => createHash('sha256').update(value).digest();
const fail = status => Object.assign(new Error('Request failed.'), { status });

function readBody(req, max, signal) {
  if (Number(req.headers['content-length']) > max) return Promise.reject(fail(413));
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => {
      req.off('data', data); req.off('end', end); req.off('error', error);
      signal.removeEventListener('abort', abort);
    };
    const error = () => { cleanup(); reject(fail(400)); };
    const abort = () => { cleanup(); reject(fail(408)); };
    const data = chunk => {
      size += chunk.length;
      if (size > max) { cleanup(); reject(fail(413)); return; }
      chunks.push(chunk);
    };
    const end = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    req.on('data', data); req.once('end', end); req.once('error', error);
  });
}

/**
 * Opt-in service. authorize(scope, {signal}) must validate the authenticated
 * device's current A2Z membership using server-side policy. transcribe(wav,
 * {scope,signal}) returns text; synthesize(text,{scope,signal}) returns WAV.
 * Adapters must keep audio in memory and must honor cancellation. No logs or
 * persistence are performed here. Caller owns listen/close and TLS credentials.
 */
export function createPrivateVoiceWorker({ host, secret, authorize, transcribe, synthesize,
  tls, ready = () => true, timeoutMs = 15000, maxConcurrent = 4 } = {}) {
  if (!privateAddress(host) || !validSecret(secret) || (!loopback(host) && !tls) ||
      ![authorize, transcribe, synthesize, ready].every(fn => typeof fn === 'function') ||
      !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000 ||
      !Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 32) throw new TypeError('Invalid private voice worker configuration.');
  const expected = digest('Bearer ' + secret);
  let active = 0, healthPending = null;
  const handler = async (req, res) => {
    const reply = (status, body, type = 'application/json') => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'connection': 'close',
        'x-content-type-options': 'nosniff' });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || auth.length > 1031 || !timingSafeEqual(expected, digest(auth))) {
      reply(401, { error: 'Unauthorized.' }); return;
    }
    if (req.method === 'GET' && req.url === '/v1/health') {
      // Coalesce probes even if the adapter ignores cancellation.
      const signal = AbortSignal.timeout(Math.min(timeoutMs, 1000));
      if (!healthPending) {
        const pending = Promise.resolve().then(() => ready({ signal }));
        healthPending = pending;
        void pending.then(() => { if (healthPending === pending) healthPending = null; },
          () => { if (healthPending === pending) healthPending = null; });
      }
      let stop;
      try {
        const expired = new Promise(resolve => { stop = () => resolve(false); signal.addEventListener('abort', stop, { once: true }); });
        const ok = await Promise.race([healthPending, expired]);
        reply(ok === true ? 200 : 503, { ready: ok === true });
      } catch { reply(503, { ready: false }); }
      finally { if (stop) signal.removeEventListener('abort', stop); }
      return;
    }
    if (req.method !== 'POST' || !['/v1/stt', '/v1/tts'].includes(req.url)) {
      reply(404, { error: 'Not found.' }); return;
    }
    const scope = Object.freeze({ orgId: req.headers['x-a2z-org'], deviceId: req.headers['x-a2z-device'],
      dataClass: req.headers['x-a2z-class'] });
    if (!validScope(scope)) { reply(403, { error: 'Denied.' }); return; }
    const stt = req.url === '/v1/stt';
    if (req.headers['content-type'] !== (stt ? 'audio/wav' : 'application/json')) {
      reply(415, { error: 'Unsupported media type.' }); return;
    }
    if (active >= maxConcurrent) { reply(503, { error: 'Worker busy.' }); return; }
    active++;
    let pending = 0, finished = false, released = false;
    const release = () => {
      if (finished && !pending && !released) { released = true; active--; }
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abort = () => controller.abort();
    const close = () => { if (!res.writableEnded) abort(); };
    req.once('aborted', abort); req.on('error', abort); res.once('close', close);
    // Bound even adapters that fail to observe the signal.
    const run = fn => new Promise((resolve, reject) => {
      const stopped = () => reject(fail(408));
      if (controller.signal.aborted) { stopped(); return; }
      controller.signal.addEventListener('abort', stopped, { once: true });
      pending++;
      Promise.resolve().then(() => { controller.signal.throwIfAborted(); return fn(); })
        .then(resolve, reject).finally(() => {
          pending--; release(); controller.signal.removeEventListener('abort', stopped);
        });
    });
    try {
      const allowed = await run(() => authorize(scope, { signal: controller.signal }));
      if (allowed !== true) throw fail(403);
      const body = await readBody(req, stt ? AUDIO_MAX : TEXT_MAX * 4 + 100, controller.signal);
      if (stt) {
        if (!validWav(body)) throw fail(400);
        const text = await run(() => transcribe(body, { scope, signal: controller.signal }));
        if (typeof text !== 'string' || text.length > TEXT_MAX) throw fail(502);
        reply(200, { text });
      } else {
        let payload;
        try { payload = JSON.parse(body.toString('utf8')); } catch { throw fail(400); }
        if (typeof payload?.text !== 'string' || !payload.text.trim() || payload.text.length > TEXT_MAX) throw fail(400);
        const audio = await run(() => synthesize(payload.text, { scope, signal: controller.signal }));
        if (!validWav(audio) || audio.length > AUDIO_MAX) throw fail(502);
        reply(200, audio, 'audio/wav');
      }
    } catch (e) {
      reply(controller.signal.aborted ? 408 : (e?.status || 502), { error: 'Request failed.' });
    } finally {
      clearTimeout(timer); controller.abort(); finished = true; release();
      req.off('aborted', abort); res.off('close', close);
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.requestTimeout = timeoutMs + 1000;
  // Listen only on the validated address. The returned server cannot select a
  // different address through the supported start method.
  return {
    async start(port = 0) {
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('Invalid port.');
      await new Promise((resolve, reject) => {
        const failed = e => reject(e);
        server.once('error', failed);
        server.listen(port, host, () => { server.off('error', failed); resolve(); });
      });
      return server.address();
    },
    close() { return new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve())); },
    address() { return server.address(); },
  };
}
