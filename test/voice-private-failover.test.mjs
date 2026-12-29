import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateVoiceFailover } from '../netlify/functions/lib/voice/private-failover.mjs';

const secret = 's'.repeat(40);
const wav = Buffer.alloc(44);
wav.write('RIFF', 0); wav.write('WAVE', 8);
const scope = { id: 'request1', orgId: 'a2z', deviceId: 'device', dataClass: 'a2z' };
const authorize = async ({ orgId, deviceId, dataClass }) => ({ allowed: true, orgId, deviceId, dataClass });
function setup(overrides = {}, behavior = () => {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const address = String(url);
    const worker = address.includes('127.0.0.1:1111') ? 'primary' : 'secondary';
    const path = new URL(address).pathname;
    calls.push({ worker, path, init });
    const custom = await behavior(worker, path, init);
    if (custom) return custom;
    if (path === '/v1/health') return Response.json({ ready: true });
    if (path === '/v1/stt') return Response.json({ text: 'hello' });
    return new Response(wav, { headers: { 'content-type': 'audio/wav' } });
  };
  const workers = [
    { id: 'primary', origin: 'http://127.0.0.1:1111', secret, fetchImpl },
    { id: 'secondary', origin: 'http://127.0.0.1:2222', secret, fetchImpl }
  ];
  return { calls, workers, api: createPrivateVoiceFailover({ enabled: true, workers, authorize, ...overrides }) };
}

test('opt-in and private origins are mandatory', () => {
  assert.throws(() => createPrivateVoiceFailover());
  assert.throws(() => createPrivateVoiceFailover({ enabled: true, workers: [{ id: 'bad', origin: 'https://example.com', secret }], authorize }));
});
test('policy sees only metadata and rejects private/LCP and mismatched scopes before sending', async () => {
  const seen = [];
  const { api, calls } = setup({ authorize: async meta => {
    seen.push(meta);
    return { allowed: true, orgId: 'other', deviceId: 'device', dataClass: 'a2z' };
  } });
  await assert.rejects(api.transcribe({ ...scope, dataClass: 'private', wav }), { code: 'DENIED' });
  await assert.rejects(api.synthesize({ ...scope, dataClass: 'lcp', text: 'private' }), { code: 'DENIED' });
  await assert.rejects(api.transcribe({ ...scope, wav }), { code: 'DENIED' });
  assert.deepEqual(seen, [{ ...scope, operation: 'stt' }]);
  assert.equal(calls.length, 0);
});
test('STT and TTS use bounded private clients and atomic duplicate claims', async () => {
  const { api, calls } = setup();
  const results = await Promise.allSettled([
    api.transcribe({ ...scope, wav }), api.transcribe({ ...scope, wav })
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'DUPLICATE');
  assert.equal(results.find(r => r.status === 'fulfilled').value, 'hello');
  await assert.rejects(api.synthesize({ ...scope, text: 'hello' }), { code: 'DUPLICATE' });
  assert.deepEqual(await api.synthesize({ ...scope, id: 'request2', text: 'hello' }), wav);
  assert.equal(calls.filter(c => c.path === '/v1/stt').length, 1);
  assert.equal(calls.filter(c => c.path === '/v1/tts').length, 1);
});
test('unhealthy primary cools down and is retried after cooldown', async () => {
  let t = 1000, healthy = false;
  const { api, calls } = setup({ now: () => t, cooldownMs: 100 }, (worker, path) =>
    worker === 'primary' && path === '/v1/health' && !healthy ? Response.json({ ready: false }, { status: 503 }) : null);
  await api.transcribe({ ...scope, wav });
  healthy = true;
  await api.synthesize({ ...scope, id: 'request2', text: 'hello' });
  assert.equal(calls.filter(c => c.worker === 'primary' && c.path === '/v1/health').length, 1);
  t += 101;
  await api.transcribe({ ...scope, id: 'request3', wav });
  assert.equal(calls.at(-1).worker, 'primary');
});
test('ambiguous dispatch and timeout never replay to another worker', async () => {
  const failure = setup({}, (worker, path) => worker === 'primary' && path === '/v1/stt'
    ? Response.json({}, { status: 503 }) : null);
  await assert.rejects(failure.api.transcribe({ ...scope, wav }), { code: 'DELIVERY_UNKNOWN' });
  assert.ok(failure.calls.every(c => c.worker === 'primary'));
  await assert.rejects(failure.api.transcribe({ ...scope, wav }), { code: 'DUPLICATE' });

  const hung = setup({ timeoutMs: 150, attemptMs: 25, healthMs: 50 },
    (worker, path) => worker === 'primary' && path === '/v1/tts' ? new Promise(() => {}) : null);
  await assert.rejects(hung.api.synthesize({ ...scope, text: 'hello' }), { code: 'TIMEOUT' });
  assert.ok(hung.calls.every(c => c.worker === 'primary'));
});
test('claim capacity fails closed and expired claims can be reclaimed', async () => {
  let t = 1000;
  const { api } = setup({ now: () => t, timeoutMs: 100, ttlMs: 200, maxClaims: 1 });
  await api.transcribe({ ...scope, wav });
  await assert.rejects(api.transcribe({ ...scope, id: 'request2', wav }), { code: 'UNAVAILABLE' });
  t += 201;
  assert.equal(await api.transcribe({ ...scope, id: 'request2', wav }), 'hello');
});
test('cancellation and malformed payload do not dispatch', async () => {
  const { api, calls } = setup();
  const c = new AbortController(); c.abort();
  await assert.rejects(api.transcribe({ ...scope, wav }, { signal: c.signal }), { code: 'CANCELLED' });
  await assert.rejects(api.transcribe({ ...scope, wav: Buffer.from('bad') }), { code: 'INVALID_INPUT' });
  await assert.rejects(api.synthesize({ ...scope, text: ' ' }), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, 0);
});
test('a stalled health probe can fail over without sending its payload', async () => {
  const { api, calls } = setup({ timeoutMs: 300, healthMs: 20 }, (worker, path) =>
    worker === 'primary' && path === '/v1/health' ? new Promise(() => {}) : null);
  assert.equal(await api.transcribe({ ...scope, wav }), 'hello');
  assert.deepEqual(calls.map(c => [c.worker, c.path]), [
    ['primary', '/v1/health'], ['secondary', '/v1/health'], ['secondary', '/v1/stt']
  ]);
});
test('aborting a dispatched request does not release the claim or replay it', async () => {
  let dispatched;
  const ready = new Promise(resolve => { dispatched = resolve; });
  const { api, calls } = setup({}, (worker, path) => {
    if (worker === 'primary' && path === '/v1/tts') { dispatched(); return new Promise(() => {}); }
  });
  const controller = new AbortController();
  const pending = api.synthesize({ ...scope, text: 'hello' }, { signal: controller.signal });
  await ready;
  controller.abort();
  await assert.rejects(pending, { code: 'CANCELLED' });
  await assert.rejects(api.synthesize({ ...scope, text: 'hello' }), { code: 'DUPLICATE' });
  assert.ok(calls.every(c => c.worker === 'primary'));
});
