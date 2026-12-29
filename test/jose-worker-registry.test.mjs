import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJoseWorkerRegistry } from '../netlify/functions/lib/jose-worker-registry.mjs';
import { createJoseDelegation } from '../netlify/functions/lib/jose-delegation.mjs';

const scope = { organization: 'a2z', project: 'ops', device: 'office' };
const payload = { version: 1, scope, action: 'verify', input: { expected: 1, actual: 1 },
  objective: 'Verify the value', acceptanceCriteria: ['Values match'], mode: 'zero-inference' };
const capability = { app: 'jose', action: 'verify', kind: 'read' };
const description = [{ action: 'verify', capability }];
const credential = Symbol('worker credential');

// In-memory host adapter with the same method signatures and fence checks as Donut.
function coordinator(initial = payload) {
  const state = { payload: structuredClone(initial), status: 'queued', fence: 0, results: [], calls: [] };
  const check = (id, fence) => {
    assert.equal(id, 'job-1');
    if (state.status !== 'running' || fence !== state.fence)
      throw Object.assign(new Error('Lost'), { code: 'lease_lost' });
  };
  const api = {
    register(id, cred, caps) { assert.equal(cred, credential); state.caps = caps; },
    heartbeat(id, cred) { assert.equal(cred, credential); },
    claim(id, cred) {
      assert.equal(cred, credential);
      if (state.status !== 'queued') return null;
      state.status = 'running'; state.fence++;
      return { id: 'job-1', payload: structuredClone(state.payload), requires: ['jose:verify'],
        lease: { workerId: id, fence: state.fence, expiresAt: Date.now() + 10000 } };
    },
    renew(id, cred, job, fence) { check(job, fence); state.calls.push('renew'); },
    complete(id, cred, job, fence, result) {
      check(job, fence); state.results.push(result); state.status = 'done';
    },
    fail(id, cred, job, fence) { check(job, fence); state.status = 'queued'; }
  };
  return { api, state };
}
function delegation(result = { state: 'succeeded', results: [{ matches: true }] }) {
  const state = { submissions: [], cancels: [] };
  return { state, api: {
    describe: () => description,
    submit(cred, request) { state.submissions.push(request); return { id: 'local-1' }; },
    get: () => ({ id: 'local-1', ...result }),
    cancel(cred, id) { state.cancels.push(id); return { state: 'cancelled' }; }
  } };
}
const create = (coord, delegate, overrides = {}) => createJoseWorkerRegistry({
  coordinator: coord.api, coordinatorId: 'authority-1', workerId: 'worker-1', workerCredential: credential, delegation: delegate.api,
  delegationCredential: 'scoped', resolveDelegationScope: () => scope, scope, actions: ['verify'], pollMs: 1, operationMs: 100, maxRunMs: 1000,
  ...overrides
});

test('registers only configured actions and reports a fenced result once', async () => {
  const c = coordinator(), d = delegation(), worker = await create(c, d);
  assert.deepEqual(c.state.caps, ['jose:verify']);
  assert.deepEqual(await worker.runOnce(), { state: 'completed' });
  assert.deepEqual(c.state.results, [{ version: 1, state: 'completed', results: [{ matches: true }] }]);
  assert.deepEqual(await worker.runOnce(), { state: 'idle' });
  assert.equal(d.state.submissions.length, 1);
  assert.match(d.state.submissions[0].idempotencyKey, /^registry-[a-f0-9]{64}$/);
});

test('rejects cross-scope, version, recursive and extra authority fields before submission', async () => {
  for (const p of [
    { ...payload, version: 2 }, { ...payload, scope: { ...scope, device: 'other' } },
    { ...payload, action: 'delegate' }, { ...payload, grants: ['admin'] }
  ]) {
    const c = coordinator(p), d = delegation(), worker = await create(c, d);
    assert.deepEqual(await worker.runOnce(), { state: 'rejected' });
    assert.equal(d.state.submissions.length, 0);
    assert.equal(c.state.results[0].code, 'invalid_job');
  }
  const c = coordinator(), d = delegation();
  d.api.describe = () => [{ action: 'verify', capability: { ...capability, kind: 'delegate' } }];
  await assert.rejects(create(c, d), { code: 'scope_denied' });
  assert.equal(c.state.caps, undefined);
  await assert.rejects(create(c, delegation(), { resolveDelegationScope: () => ({ ...scope, project: 'other' }) }), { code: 'scope_denied' });
});

test('lost fence never completes or cancels; replay uses the same durable key', async () => {
  const c = coordinator(), d = delegation(), worker = await create(c, d);
  const renew = c.api.renew;
  let renewals = 0;
  c.api.renew = (...args) => {
    if (++renewals === 2) {
      c.state.status = 'queued';
      throw Object.assign(new Error('Lost'), { code: 'lease_lost' });
    }
    return renew(...args);
  };
  assert.deepEqual(await worker.runOnce(), { state: 'lease_lost' });
  assert.equal(c.state.results.length, 0);
  assert.equal(d.state.cancels.length, 0);
  assert.deepEqual(await worker.runOnce(), { state: 'completed' });
  assert.equal(d.state.submissions[0].idempotencyKey, d.state.submissions[1].idempotencyKey);
});

test('unsafe results and raw errors never reach coordinator', async () => {
  const c = coordinator(), d = delegation({ state: 'succeeded', results: [{ token: 'private-value' }] });
  const worker = await create(c, d);
  assert.deepEqual(await worker.runOnce(), { state: 'rejected' });
  assert.deepEqual(c.state.results, [{ version: 1, state: 'rejected', code: 'unsafe_result' }]);
});

test('bounded polling cancels the local job while holding its lease', async () => {
  const c = coordinator(), d = delegation({ state: 'running' });
  const worker = await create(c, d, { maxRunMs: 5 });
  assert.deepEqual(await worker.runOnce(), { state: 'cancelled' });
  assert.deepEqual(d.state.cancels, ['local-1']);
  assert.deepEqual(c.state.results, [{ version: 1, state: 'cancelled' }]);
});

test('scoped Jose delegation uses its durable idempotency store', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'jose-registry-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const grant = cap => ({ identity: 'alice', ...cap, enabled: true, requiresApproval: false });
  const principal = { identity: { id: 'alice', role: 'member' }, scope,
    grants: [{ app: 'jose', action: 'delegate', kind: 'delegate' }, capability].map(grant) };
  let executions = 0;
  const api = createJoseDelegation({ home, authenticate: c => c === 'scoped' ? principal : null,
    resolvePrincipal: () => principal, actions: { verify: { capability, reasoning: 'zero-inference', retrySafe: true,
      execute: async () => { executions++; return { matches: true }; } } } });
  t.after(() => api.close());
  const c = coordinator();
  // The host owns execution scheduling. This adapter drives it locally for the test.
  const d = { api: { ...api, async get(cred, id) {
    while (await api.runNext('test-worker')) {}
    return api.get(cred, id);
  } } };
  const worker = await create(c, d);
  assert.deepEqual(await worker.runOnce(), { state: 'completed' });
  assert.equal(executions, 1);
  assert.deepEqual(c.state.results[0].results, [{ matches: true }]);
});

test('abort requests cancellation without claiming an unconfirmed cancellation', async () => {
  const c = coordinator(), d = delegation({ state: 'running' });
  const controller = new AbortController();
  d.api.get = () => {
    controller.abort();
    return { id: 'local-1', state: 'running' };
  };
  d.api.cancel = () => ({ state: 'running', cancelRequested: true });
  const worker = await create(c, d);
  assert.deepEqual(await worker.runOnce({ signal: controller.signal }), { state: 'cancel_requested' });
  assert.deepEqual(c.state.results, [{ version: 1, state: 'cancel_requested' }]);
});

test('revoked or remapped credential cannot claim a job', async () => {
  const c = coordinator(), d = delegation();
  let valid = true;
  const worker = await create(c, d, { resolveDelegationScope: () => valid ? scope : { ...scope, device: 'other' } });
  valid = false;
  assert.deepEqual(await worker.runOnce(), { state: 'unavailable' });
  assert.equal(c.state.status, 'queued');
  assert.equal(d.state.submissions.length, 0);
});

test('overlapping polls do not claim or execute twice', async () => {
  const c = coordinator(), d = delegation();
  let unblock;
  d.api.get = () => new Promise(resolve => { unblock = () => resolve({ id: 'local-1', state: 'succeeded', results: [] }); });
  const worker = await create(c, d);
  const running = worker.runOnce();
  while (!unblock) await new Promise(resolve => setTimeout(resolve, 1));
  assert.deepEqual(await worker.runOnce(), { state: 'busy' });
  unblock();
  assert.deepEqual(await running, { state: 'completed' });
  assert.equal(d.state.submissions.length, 1);
});
