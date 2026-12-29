import test from 'node:test';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import { createPrivateVoiceWorker } from '../netlify/functions/lib/voice/private-worker.mjs';
import { createPrivateVoiceClient } from '../netlify/functions/lib/voice/private-client.mjs';
import { AUDIO_MAX, privateAddress } from '../netlify/functions/lib/voice/private-wire.mjs';

const secret = 's'.repeat(40);
const scope = { orgId: 'a2z', deviceId: 'phone1', dataClass: 'a2z' };
function wav() {
  const bytes = Buffer.alloc(44);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(36, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  return bytes;
}
const options = () => ({
  host: '127.0.0.1', secret,
  authorize: async s => s.orgId === 'a2z' && s.deviceId === 'phone1',
  transcribe: async bytes => { assert.deepEqual(bytes, wav()); return 'hello'; },
  synthesize: async text => { assert.equal(text, 'hello'); return wav(); },
});
async function fixture(t, overrides = {}) {
  const worker = createPrivateVoiceWorker({ ...options(), ...overrides });
  const address = await worker.start();
  t.after(() => worker.close());
  const origin = 'http://127.0.0.1:' + address.port;
  return { origin, client: createPrivateVoiceClient({ origin, secret }) };
}
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code);

test('private origins and explicit bind addresses only', () => {
  for (const host of ['0.0.0.0', '::', '8.8.8.8', 'localhost', 'example.com']) {
    assert.equal(privateAddress(host), false);
    assert.throws(() => createPrivateVoiceWorker({ ...options(), host }), TypeError);
  }
  assert.throws(() => createPrivateVoiceWorker({ ...options(), host: '100.64.1.1' }), TypeError);
  for (const origin of ['http://10.1.2.3', 'https://example.com', 'http://0.0.0.0', 'https://user@10.1.2.3', 'https://10.1.2.3/path']) {
    assert.throws(() => createPrivateVoiceClient({ origin, secret }), TypeError);
  }
  assert.doesNotThrow(() => createPrivateVoiceClient({ origin: 'https://host.tail.ts.net', secret }));
  assert.throws(() => createPrivateVoiceClient({ origin: 'http://127.0.0.1', secret: 'short' }), TypeError);
});

test('authenticated synthetic STT and TTS, scoped authorization and health', async t => {
  const { client, origin } = await fixture(t);
  assert.equal(await client.health(), true);
  assert.equal(await client.transcribe(wav(), scope), 'hello');
  assert.deepEqual(await client.synthesize('hello', scope), wav());
  await rejects(client.transcribe(wav(), { ...scope, deviceId: 'other' }), 'DENIED');
  await rejects(client.synthesize('hello', { ...scope, dataClass: 'lcp' }), 'DENIED');
  const wrong = createPrivateVoiceClient({ origin, secret: 'x'.repeat(40) });
  assert.equal(await wrong.health(), false);
  await rejects(wrong.synthesize('hello', scope), 'DENIED');
  // Reject from the declared length before uploading an oversized body.
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest(origin + '/v1/stt', { method: 'POST', headers: {
      authorization: 'Bearer ' + secret, 'x-a2z-org': 'a2z', 'x-a2z-device': 'phone1',
      'x-a2z-class': 'a2z', 'content-type': 'audio/wav', 'content-length': AUDIO_MAX + 1,
    } }, res => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }); });
    req.on('error', reject);
    req.flushHeaders();
  });
  assert.equal(response.status, 413);
  assert.equal(response.headers['cache-control'], 'no-store');
});

test('malformed content is rejected and adapters never see it', async t => {
  let calls = 0;
  const { origin } = await fixture(t, { transcribe: async () => { calls++; return ''; } });
  const headers = { authorization: 'Bearer ' + secret, 'x-a2z-org': 'a2z',
    'x-a2z-device': 'phone1', 'x-a2z-class': 'a2z', 'content-type': 'audio/wav' };
  const response = await fetch(origin + '/v1/stt', { method: 'POST', headers, body: 'bad' });
  assert.equal(response.status, 400);
  assert.equal(calls, 0);
});

test('worker timeout aborts adapters and holds concurrency until they settle', async t => {
  let signal, finish;
  const started = new Promise(resolve => { finish = resolve; });
  const { client } = await fixture(t, { timeoutMs: 100, maxConcurrent: 1,
    transcribe: async (_bytes, ctx) => {
      signal = ctx.signal;
      return new Promise(resolve => { finish(resolve); });
    } });
  const pending = client.transcribe(wav(), scope);
  const resolveAdapter = await started;
  await rejects(pending, 'UNAVAILABLE');
  assert.equal(signal.aborted, true);
  await rejects(client.synthesize('hello', scope), 'UNAVAILABLE');
  resolveAdapter('late');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await client.synthesize('hello', scope), wav());
});

test('client cancellation reaches worker adapter', async t => {
  let started, stopped;
  const ready = new Promise(resolve => { started = resolve; });
  const aborted = new Promise(resolve => { stopped = resolve; });
  const { client } = await fixture(t, { transcribe: async (_bytes, { signal }) => {
    started();
    return new Promise(resolve => signal.addEventListener('abort', () => { stopped(); resolve(''); }, { once: true }));
  } });
  const controller = new AbortController();
  const pending = client.transcribe(wav(), scope, { signal: controller.signal });
  await ready;
  controller.abort();
  await rejects(pending, 'CANCELLED');
  await aborted;
});

test('readiness failure and oversized or invalid client responses fail closed', async t => {
  const { client } = await fixture(t, { ready: async () => false });
  assert.equal(await client.health(), false);
  const bad = createPrivateVoiceClient({ origin: 'http://127.0.0.1', secret,
    fetchImpl: async () => new Response('bad', { headers: { 'content-type': 'audio/wav' } }) });
  await rejects(bad.synthesize('hello', scope), 'INVALID_RESPONSE');
  const large = createPrivateVoiceClient({ origin: 'http://127.0.0.1', secret,
    fetchImpl: async () => new Response('bad', { headers: { 'content-type': 'audio/wav', 'content-length': String(AUDIO_MAX + 1) } }) });
  await rejects(large.synthesize('hello', scope), 'RESPONSE_TOO_LARGE');
});
