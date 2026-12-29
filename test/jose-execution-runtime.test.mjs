import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createExecutionRuntime, executionBudget } from '../netlify/functions/lib/jose-execution/runtime.mjs';

function fixture(t, options) {
  const home = mkdtempSync(path.join(tmpdir(), 'jose-runtime-'));
  const api = createExecutionRuntime({ home, ...options });
  t.after(() => { api.close(); rmSync(home, { recursive: true, force: true }); });
  return api;
}
test('crash recovery does not repeat an uncertain external effect', () => {
  let time = 1000;
  const home = mkdtempSync(path.join(tmpdir(), 'jose-recover-'));
  const q = createExecutionRuntime({ home, now: () => time, leaseMs: 10,
    handlers: { effect: { reasoning: 'zero-inference', execute() {} } } });
  try {
    const job = q.enqueue({ owner: 'person', idempotencyKey: 'a', steps: [{ type: 'effect' }] });
    const lease = q.claim('worker').lease;
    q.beginStep(job.id, lease.token);
    time += 11;
    assert.equal(q.recover(), 1);
    assert.equal(q.get('person', job.id).state, 'uncertain');
    assert.equal(q.claim('worker'), null);
    assert.equal(q.resolve('other', job.id, { outcome: 'not-performed' }), null);
    assert.equal(q.resolve('person', job.id, { outcome: 'not-performed' }).state, 'queued');
  } finally { q.close(); rmSync(home, { recursive: true, force: true }); }
});
test('inference budgets cannot exceed mode limits', () => {
  assert.throws(() => executionBudget('zero-inference', { calls: 1, tokens: 1 }));
  assert.throws(() => executionBudget('auto', { tokens: 999999 }));
  assert.deepEqual(executionBudget('zero-inference'), { tokens: 0, calls: 0, milliseconds: 120000 });
});
test('watchdog returns when a handler ignores abort', async t => {
  const q = fixture(t, { leaseMs: 30000, handlers: {
    hang: { reasoning: 'zero-inference', execute: () => new Promise(() => {}) }
  } });
  const job = q.enqueue({ owner: 'person', idempotencyKey: 'hang', mode: 'zero-inference',
    budget: { milliseconds: 2000 }, steps: [{ type: 'hang' }] });
  // Keep the test process alive while the runtime's watchdog is unref'ed.
  const keepAlive = setTimeout(() => {}, 10000);
  try {
    const result = await q.runNext('worker');
    assert.equal(result.state, 'uncertain');
    assert.equal(q.get('person', job.id).state, 'uncertain');
  } finally { clearTimeout(keepAlive); }
});
test('suspension retains the checkpoint and resumes at the next step', async t => {
  let q;
  q = fixture(t, { handlers: {
    first: { reasoning: 'zero-inference', retrySafe: true, async execute(_input, ctx) {
      q.suspend('person', ctx.idempotencyKey.split('/')[0]); return 'first';
    } },
    second: { reasoning: 'zero-inference', retrySafe: true, async execute() { return 'second'; } }
  } });
  const job = q.enqueue({ owner: 'person', idempotencyKey: 'pause', steps: [{ type: 'first' }, { type: 'second' }] });
  assert.equal((await q.runNext('worker')).state, 'suspended');
  assert.deepEqual(q.get('person', job.id).results, ['first']);
  q.resume('person', job.id);
  assert.equal((await q.runNext('worker')).state, 'succeeded');
  assert.deepEqual(q.get('person', job.id).results, ['first', 'second']);
});
