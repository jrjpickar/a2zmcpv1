import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJoseDelegation } from '../netlify/functions/lib/jose-delegation.mjs';

const delegate = { app: 'jose', action: 'delegate', kind: 'delegate' };
const read = { app: 'desk', action: 'lookup', kind: 'read' };
const write = { app: 'desk', action: 'create', kind: 'write' };
const scope = { organization: 'org', project: 'project', device: 'device' };
const grant = (identity, cap) => ({ identity, ...cap, enabled: true, requiresApproval: false });
function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'jose-delegation-'));
  const principals = new Map(['alice', 'bob'].map(id => [id, {
    identity: { id, role: 'member' }, scope: { ...scope }, grants: [delegate, read, write].map(c => grant(id, c))
  }]));
  const events = [], calls = [];
  let approved = false;
  const options = { home, authenticate: token => principals.get(token),
    resolvePrincipal: ref => principals.get(ref.identityId),
    verifyApproval: () => approved, emit: e => events.push(e),
    actions: {
      lookup: { capability: read, reasoning: 'zero-inference', retrySafe: true,
        execute: async (input, context) => { calls.push({ input, context }); return { found: input.query }; } },
      create: { capability: write, reasoning: 'zero-inference', execute: async () => ({ created: true }) },
      infer: { capability: read, reasoning: 'strictly-local', execute: async () => null }
    } };
  const api = createJoseDelegation(options);
  t.after(() => { api.close(); rmSync(home, { recursive: true, force: true }); });
  const request = { action: 'lookup', input: { query: 'job' }, idempotencyKey: 'key',
    objective: 'Find the job', acceptanceCriteria: ['Return its name'], mode: 'zero-inference' };
  return { api, options, principals, events, calls, request, approve: () => { approved = true; } };
}
test('delegation is scoped, durable and idempotent with metadata-only events', async t => {
  const { api, request, events, calls } = fixture(t);
  assert.throws(() => api.submit('invalid', request));
  const job = api.submit('alice', request);
  assert.equal(api.submit('alice', request).id, job.id);
  assert.throws(() => api.submit('alice', { ...request, objective: 'Different' }), { code: 'idempotency_conflict' });
  assert.equal(api.get('bob', job.id), null);
  assert.equal(api.cancel('bob', job.id), null);
  assert.equal((await api.runNext()).state, 'succeeded');
  assert.deepEqual(api.get('alice', job.id).results, [{ found: 'job' }]);
  assert.equal(calls[0].context.objective, request.objective);
  assert.equal(events[0].type, 'subagent_dispatch');
  assert.equal(events.at(-1).type, 'agent_complete');
  assert.ok(!JSON.stringify(events).includes('Find the job'));
});
test('rejects client authority, invalid modes and budget escalation', t => {
  const { api, request } = fixture(t);
  for (const change of [{ grants: [] }, { mode: 'remote' }, { budget: { calls: 1 } },
    { acceptanceCriteria: [] }, { action: 'infer' }, { budget: { milliseconds: 99999999 } }]) {
    assert.throws(() => api.submit('alice', { ...request, ...change }));
  }
  assert.throws(() => api.submit('alice', { ...request, action: 'create' }), { code: 'permission_denied' });
});
test('rechecks current scope and grants before execution', async t => {
  const { api, request, principals, calls } = fixture(t);
  const job = api.submit('alice', request);
  principals.get('alice').grants = [grant('alice', delegate)];
  assert.notEqual((await api.runNext()).state, 'succeeded');
  assert.equal(calls.length, 0);
  principals.get('alice').scope.device = 'other';
  assert.equal(api.get('alice', job.id), null);
});
test('write approval is host verified at submission and execution', async t => {
  const { api, request, approve } = fixture(t);
  approve();
  const job = api.submit('alice', { ...request, action: 'create' });
  assert.equal((await api.runNext()).state, 'succeeded');
  assert.equal(api.get('alice', job.id).state, 'succeeded');
});
test('queued jobs can be suspended, resumed and cancelled', async t => {
  const { api, request } = fixture(t);
  const job = api.submit('alice', request);
  assert.equal(api.suspend('alice', job.id).state, 'suspended');
  assert.equal(await api.runNext(), null);
  assert.equal(api.resume('bob', job.id), null);
  assert.equal(api.resume('alice', job.id).state, 'queued');
  assert.equal(api.cancel('alice', job.id).state, 'cancelled');
  assert.equal(await api.runNext(), null);
});
test('queue survives reopening and approval is checked again before effects', async t => {
  const { api, options, request, approve } = fixture(t);
  approve();
  const job = api.submit('alice', { ...request, action: 'create' });
  api.close();
  const reopened = createJoseDelegation({ ...options, verifyApproval: () => false });
  try {
    assert.equal(reopened.get('alice', job.id).state, 'queued');
    assert.equal((await reopened.runNext()).state, 'failed');
    assert.equal(reopened.get('alice', job.id).results.length, 0);
  } finally { reopened.close(); }
});
test('running read receives cancellation through its signal', async t => {
  const { api, options, request } = fixture(t);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const worker = createJoseDelegation({ ...options, leaseMs: 3000, actions: {
    lookup: { capability: read, reasoning: 'zero-inference', retrySafe: true,
      execute: async (_, { signal }) => {
        started();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
      } }
  } });
  try {
    const job = api.submit('alice', request);
    const running = worker.runNext();
    await ready;
    api.cancel('alice', job.id);
    // Keep the event loop alive while the runtime's unref'ed lease timer runs.
    const keepAlive = setTimeout(() => {}, 10000);
    try { assert.equal((await running).state, 'cancelled'); } finally { clearTimeout(keepAlive); }
  } finally { worker.close(); }
});

test('deep mode requires current host authorization for every entry point', async t => {
  const { options, request } = fixture(t);
  let allowed = true;
  const worker = createJoseDelegation({ ...options, allowDeep: () => allowed });
  try {
    const job = worker.submit('alice', { ...request, mode: 'deep' });
    allowed = false;
    assert.throws(() => worker.submit('alice', { ...request, mode: 'deep', idempotencyKey: 'other' }),
      { code: 'permission_denied' });
    assert.equal((await worker.runNext()).state, 'failed');
    assert.equal(worker.get('alice', job.id).results.length, 0);
  } finally { worker.close(); }
});
