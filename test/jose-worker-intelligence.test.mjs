import test from 'node:test';
import assert from 'node:assert/strict';
import { createJoseWorkerIntelligence } from '../server/jose-worker-intelligence.mjs';

const scope = { organization: 'a2z', project: 'ops', device: 'dev1' };
const env = { JOSE_INTEL: '1', JOSE_INTEL_PROJECT: 'ops', JOSE_WORKER_ID: 'admin1', JOSE_WORKER_DESK_PERSON: 'admin1' };
const context = { principal: { identityId: 'admin1', scope }, idempotencyKey: 'job/0' };

test('worker intelligence requires explicit matching scope and administrator authorization', async () => {
  assert.deepEqual(createJoseWorkerIntelligence({ env: { ...env, JOSE_INTEL: '' }, scope }), {});
  assert.deepEqual(createJoseWorkerIntelligence({ env, scope: { ...scope, project: 'other' } }), {});
  let reads = 0;
  const actions = createJoseWorkerIntelligence({ env, scope, authorize: async () => false,
    readDiagnostics: async () => { reads++; } });
  await assert.rejects(actions.investigate.execute({ problem: 'Which systems are failing?' }, context), /Administrator/);
  assert.equal(reads, 0);
});

test('worker intelligence checks only live diagnostics and rejects a different principal', async () => {
  const actions = createJoseWorkerIntelligence({ env, scope, authorize: async () => true,
    readDiagnostics: async () => ({ mode: 'sample', checks: [] }) });
  assert.equal(actions.investigate_local, undefined);
  await assert.rejects(actions.investigate.execute({ problem: 'Which systems are failing?' },
    { ...context, principal: { identityId: 'other', scope } }), /Administrator/);
  const result = await actions.investigate.execute({ problem: 'Which systems are failing?' }, context);
  assert.equal(result.queued, false);
  assert.equal(result.package.claims.filter(c => c.status === 'verified').length, 0);
});
