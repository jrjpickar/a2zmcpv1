import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceWorkerRouter } from '../netlify/functions/lib/voice/worker-router.mjs';

const input = (id = 'turn1') => ({ id, orgId: 'a2z', deviceId: 'phone1', dataClass: 'a2z', text: 'What is the status?' });
function fixture(overrides = {}) {
  const claims = new Set(), calls = [];
  const options = {
    workers: ['primary', 'backup'], timeoutMs: 300, attemptMs: 100, healthMs: 50,
    authorize: async r => ({ allowed: true, orgId: r.orgId, deviceId: r.deviceId, dataClass: 'a2z' }),
    claim: async key => { if (claims.has(key)) return false; claims.add(key); return true; },
    health: async id => { calls.push('health:' + id); return true; },
    send: async (id, r, { idempotencyKey }) => { calls.push('send:' + id); return { id, key: idempotencyKey }; },
    ...overrides,
  };
  return { route: createVoiceWorkerRouter(options), calls, claims };
}
const rejects = (p, code) => assert.rejects(p, e => e.code === code);

test('deny untrusted scope, device mismatch, and policy failures before any dispatch', async () => {
  const f = fixture();
  for (const dataClass of ['lcp', 'private', '', undefined]) await rejects(f.route({ ...input(), dataClass }), 'DENIED');
  assert.equal(f.claims.size, 0);
  assert.deepEqual(f.calls, []);
  for (const authorize of [
    async () => ({ allowed: true, orgId: 'other', deviceId: 'phone1', dataClass: 'a2z' }),
    async () => ({ allowed: true, orgId: 'a2z', deviceId: 'other', dataClass: 'a2z' }),
    async () => ({ allowed: true, orgId: 'a2z', deviceId: 'phone1', dataClass: 'private' }),
    async () => { throw Error('unavailable'); },
  ]) {
    const denied = fixture({ authorize });
    await rejects(denied.route(input()), 'DENIED');
    assert.deepEqual(denied.calls, []);
    assert.equal(denied.claims.size, 0);
  }
});

test('atomic claim rejects concurrent duplicates without storing text', async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.route(input()), f.route(input())]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'DUPLICATE');
  assert.equal(f.calls.filter(c => c.startsWith('send:')).length, 1);
  assert.match([...f.claims][0], /^[a-f0-9]{64}$/);
});

test('unhealthy primary fails over and recovers on a subsequent request', async () => {
  let clock = 1000, primary = false;
  const f = fixture({ now: () => clock, cooldownMs: 20,
    health: async id => id === 'backup' || primary });
  assert.equal((await f.route(input())).id, 'backup');
  primary = true;
  clock += 21;
  assert.equal((await f.route(input('turn2'))).id, 'primary');
});

test('only proven non-acceptance permits retry on a different worker', async () => {
  const sent = [];
  const f = fixture({ send: async (id, _r, { idempotencyKey }) => {
    sent.push([id, idempotencyKey]);
    if (id === 'primary') throw Object.assign(Error(), { notAccepted: true });
    return id;
  } });
  assert.equal(await f.route(input()), 'backup');
  assert.equal(sent.length, 2);
  assert.equal(sent[0][1], sent[1][1]);
  let count = 0;
  const unknown = fixture({ send: async () => { count++; throw Error('connection lost'); } });
  await rejects(unknown.route(input()), 'DELIVERY_UNKNOWN');
  assert.equal(count, 1);
  await rejects(unknown.route(input()), 'DUPLICATE');
});

test('timeouts and cancellation abort in-flight transport without duplicate delivery', async () => {
  let count = 0, aborted = false;
  const f = fixture({ attemptMs: 20, send: async (_id, _r, { signal }) => {
    count++;
    signal.addEventListener('abort', () => { aborted = true; });
    return new Promise(() => {});
  } });
  await rejects(f.route(input()), 'TIMEOUT');
  assert.equal(count, 1);
  assert.equal(aborted, true);
  const cancel = new AbortController();
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const g = fixture({ send: async (_id, _r, { signal }) => {
    started();
    return new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); });
  } });
  aborted = false;
  const pending = g.route(input(), { signal: cancel.signal });
  await ready;
  cancel.abort();
  await rejects(pending, 'CANCELLED');
  assert.equal(aborted, true);
});

test('unavailable health and claim fail closed, pre-cancel does no work', async () => {
  const f = fixture({ health: async () => new Promise(() => {}), healthMs: 10 });
  await rejects(f.route(input()), 'UNAVAILABLE');
  assert.deepEqual(f.calls, []);
  const g = fixture({ claim: async () => { throw Error(); } });
  await rejects(g.route(input()), 'UNAVAILABLE');
  assert.deepEqual(g.calls, []);
  const signal = AbortSignal.abort();
  await rejects(g.route(input(), { signal }), 'CANCELLED');
});

test('caller cannot select endpoint or inject extra transport fields', async () => {
  const f = fixture({ send: async (_id, request) => request });
  const result = await f.route({ ...input(), endpoint: 'bad', audio: Buffer.from('audio') });
  assert.deepEqual(result, input());
  assert.throws(() => createVoiceWorkerRouter({ workers: ['a'] }), TypeError);
});
