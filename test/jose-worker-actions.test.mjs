import test from 'node:test';
import assert from 'node:assert/strict';
import { createJoseWorkerActions } from '../netlify/functions/lib/jose-worker-actions.mjs';

const user = { uid: 'u_aaaaaaaaaa', name: 'Ada', ghlUserId: 'ghlAda', active: true };
const env = {
  A2Z_USERS: JSON.stringify([user]),
  ESTIMATING_URL: 'https://desk.example', ESTIMATING_ACTION_KEY: 'desk-key',
  EDGE_URL: 'https://edge.example', EDGE_KEY: 'edge-key'
};
const context = () => ({ principal: { identityId: 'ghlAda' }, signal: new AbortController().signal });

test('only configured read actions are bound to the server identity', async () => {
  const calls = [];
  const actions = createJoseWorkerActions({ env, person: 'ghlAda', fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body); calls.push({ url: String(url), body, signal: init.signal });
    return String(url).includes('jarvis-actions')
      ? Response.json({ job: { id: 'j1', name: '123 Main St' }, facts: [{ label: 'Current Desk stage', value: 'Contacted', source: 'GHL' }], total: 1 })
      : Response.json({ jobs: [{ id: 'j1', name: '123 Main St' }] });
  } });
  assert.deepEqual(Object.keys(actions), ['jose_desk_read', 'jose_find_jobs']);
  assert.deepEqual(actions.jose_desk_read.capability, { app: 'jose', action: 'jose_desk_read', kind: 'read' });
  const result = await actions.jose_desk_read.execute({ query: '123 Main St' }, context());
  assert.equal(result.verified, true);
  assert.equal(calls[0].body.actor, 'ghlAda');
  const found = await actions.jose_find_jobs.execute({ query: '123 Main', pipelines: ['demo'] }, context());
  assert.equal(found.jobs[0].id, 'j1');
  assert.deepEqual(calls[1].body.pipelines, ['demo']);
  assert.ok(calls.every(c => c.signal instanceof AbortSignal));
});

test('rejects identity selection, writes and malformed inputs before fetching', async () => {
  let calls = 0;
  const actions = createJoseWorkerActions({ env, person: 'ghlAda', fetchImpl: async () => { calls++; } });
  for (const [name, input, ctx] of [
    ['jose_desk_read', { query: 'x', person: 'ghlBen' }, context()],
    ['jose_desk_read', { query: 'x', view: 'write' }, context()],
    ['jose_desk_read', { query: 'x', jobId: 'j1' }, context()],
    ['jose_desk_read', { query: 'x' }, { principal: { identityId: 'ghlBen' } }],
    ['jose_desk_read', { query: 'x' }, {}],
    ['jose_find_jobs', { won: true, pipelines: ['unknown'] }, context()],
    ['jose_find_jobs', { won: true, pipelines: 'demo' }, context()],
    ['jose_find_jobs', { won: true, limit: 9 }, context()],
    ['jose_find_jobs', { query: '  ' }, context()]
  ]) await assert.rejects(actions[name].execute(input, ctx));
  assert.equal(calls, 0);
  assert.throws(() => createJoseWorkerActions({ env }));
  assert.deepEqual(createJoseWorkerActions({ env: {}, person: 'ghlAda' }), {});
});

test('requires an active directory user and fails closed on directory errors', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; };
  const inactive = createJoseWorkerActions({ env: { ...env, A2Z_USERS: JSON.stringify([{ ...user, active: false }]) }, person: 'ghlAda', fetchImpl });
  await assert.rejects(inactive.jose_find_jobs.execute({ won: true }, context()), { code: 'permission_denied' });
  const unavailable = createJoseWorkerActions({ env, person: 'ghlAda', fetchImpl,
    openStore: async () => { throw new Error('directory offline'); } });
  await assert.rejects(unavailable.jose_find_jobs.execute({ won: true }, context()), /directory offline/);
  assert.equal(calls, 0);
});

test('propagates cancellation to the upstream fetch', async () => {
  const controller = new AbortController();
  let received;
  const actions = createJoseWorkerActions({ env, person: 'ghlAda', fetchImpl: async (_, init) => {
    received = init.signal;
    controller.abort();
    received.throwIfAborted();
  } });
  await assert.rejects(actions.jose_find_jobs.execute({ query: 'Main' }, {
    principal: { identityId: 'ghlAda' }, signal: controller.signal
  }));
  assert.equal(received.aborted, true);
});

test('delegation executes the bound read with the authenticated person', async t => {
  const { createJoseDelegation } = await import('../netlify/functions/lib/jose-delegation.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'jose-bound-read-'));
  const principal = { identity: { id: 'ghlAda', role: 'member' },
    scope: { organization: 'org', project: 'project', device: 'device' },
    grants: [{ identity: 'ghlAda', app: 'jose', action: 'delegate', kind: 'delegate', enabled: true, requiresApproval: false },
      { identity: 'ghlAda', app: 'jose', action: 'jose_find_jobs', kind: 'read', enabled: true, requiresApproval: false }] };
  const actions = createJoseWorkerActions({ env, person: 'ghlAda', fetchImpl: async () =>
    Response.json({ jobs: [{ id: 'j1', name: 'Main' }] }) });
  const api = createJoseDelegation({ home, actions, authenticate: token => token === 'verified' ? principal : null,
    resolvePrincipal: () => principal });
  t.after(() => { api.close(); rmSync(home, { recursive: true, force: true }); });
  const job = api.submit('verified', { action: 'jose_find_jobs', input: { query: 'Main' }, idempotencyKey: 'search',
    objective: 'Find Main', acceptanceCriteria: ['Return matching jobs'], mode: 'zero-inference' });
  assert.equal((await api.runNext()).state, 'succeeded');
  assert.equal(api.get('verified', job.id).results[0].jobs[0].id, 'j1');
});
