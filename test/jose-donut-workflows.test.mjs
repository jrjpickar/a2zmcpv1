import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createJoseDonutWorkflows } from '../netlify/functions/lib/jose-donut-workflows.mjs';

const scope = { organization: 'a2z', project: 'ops', device: 'office' };
test('Donut workflow client submits only authorized deterministic work and owns its references', async () => {
  const calls = [], id = randomUUID();
  let allowed = true;
  const client = createJoseDonutWorkflows({ scope,
    authorize: () => ({ allowed, scope, depth: 0 }),
    request: async (method, route, body) => {
      calls.push({ method, route, body });
      if (route === 'enqueue') return { id, state: 'queued' };
      if (route === 'status') return { executions: [{ id, state: 'succeeded' }] };
      return { id, state: 'cancelled' };
    } });
  await assert.rejects(client.get(id), { code: 'permission_denied' });
  const job = await client.status({ idempotencyKey: 'request-1' });
  assert.equal(job.id, id);
  assert.deepEqual(calls[0].body.steps, [{ type: 'system.status' }]);
  assert.equal(calls[0].body.mode, 'zero-inference');
  await client.status({ idempotencyKey: 'request-1' });
  assert.equal(calls[0].body.idempotencyKey, calls[1].body.idempotencyKey);
  assert.equal((await client.get(id)).state, 'succeeded');
  await client.cancel(id);
  allowed = false;
  await assert.rejects(client.status({ idempotencyKey: 'request-2' }), { code: 'permission_denied' });
  await assert.rejects(client.cancel(id), { code: 'permission_denied' });
  assert.throws(() => createJoseDonutWorkflows({ scope: { ...scope, organization: 'lcp' },
    authorize() {}, request() {} }), { code: 'permission_denied' });
});

test('Jose executes an authorized Donut status workflow without inference', async () => {
  const { createJoseWorker } = await import('../server/jose-worker.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'jose-donut-workflow-')), id = randomUUID();
  const client = createJoseDonutWorkflows({ scope, authorize: () => ({ allowed: true, scope, depth: 0 }),
    request: async (_method, route) => route === 'enqueue' ? { id, state: 'succeeded', results: [{ healthy: true }] } : null });
  const token = 'synthetic-workflow-token-123456789';
  const worker = createJoseWorker({ managed: true, donutWorkflows: client, env: {
    JOSE_WORKER_TOKEN: token, JOSE_WORKER_ID: 'user', JOSE_WORKER_ORG: 'a2z',
    JOSE_WORKER_PROJECT: 'ops', JOSE_WORKER_DEVICE: 'office', JOSE_WORKER_HOME: home
  } });
  try {
    worker.delegation.submit(token, { action: 'donut_status', input: null, idempotencyKey: 'status',
      objective: 'Check Donut', acceptanceCriteria: ['Return status'], mode: 'zero-inference' });
    const job = await worker.delegation.runNext();
    assert.equal(job.state, 'succeeded');
    assert.deepEqual(job.results, [{ id, state: 'succeeded', results: [{ healthy: true }] }]);
    assert.equal(job.inferenceCalls, 0);
  } finally { await worker.close(); rmSync(home, { recursive: true, force: true }); }
});

test('completed references are bounded without permanently blocking new work', async () => {
  const ids = [];
  const client = createJoseDonutWorkflows({ scope, authorize: () => ({ allowed: true, scope, depth: 0 }),
    request: async (_method, route) => {
      if (route === 'enqueue') { const id = randomUUID(); ids.push(id); return { id, state: 'succeeded' }; }
      return { id: randomUUID(), state: 'cancelled' };
    } });
  for (let n = 0; n < 1025; n++) await client.status({ idempotencyKey: 'request-' + n });
  await assert.rejects(client.get(ids[0]), { code: 'permission_denied' });
  await assert.rejects(client.cancel(ids.at(-1)), { code: 'permission_denied' });
});
