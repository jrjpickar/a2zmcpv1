// Reasoning policy: modes, budgets, external gates, cancellation and measured usage. No network, no real waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, narrowMode } from '../netlify/functions/lib/jose-intel/policy.mjs';

// A fake model that records each call. Fails with an error when given one.
function provider(text = 'ok', { tokens, fail = null } = {}) {
  const fn = async () => {
    fn.calls += 1;
    if (fail) throw fail;
    return { text, tokens, provider: 'fake', model: 'fake-1' };
  };
  fn.calls = 0;
  return fn;
}
const approvedExternal = { externalApproved: true, dataClass: 'public', justified: true, externalTokenBudget: 1000 };
const request = { messages: [{ role: 'user', content: 'Why?' }], maxTokens: 100 };

test('zero-inference never calls any model', async () => {
  const local = provider(), external = provider();
  const policy = createPolicy({ mode: 'zero-inference', ...approvedExternal });
  const reply = await policy.infer(request, { local, external });
  assert.deepEqual(reply, { ok: false, reason: 'zero-inference' });
  assert.equal(local.calls + external.calls, 0);
  assert.equal(policy.usage().calls, 0);
});

test('strictly-local uses only the local model, even when external is approved', async () => {
  const local = provider('local answer'), external = provider();
  const policy = createPolicy({ mode: 'strictly-local', ...approvedExternal });
  const reply = await policy.infer(request, { local, external });
  assert.equal(reply.ok, true);
  assert.equal(reply.via, 'local');
  assert.equal(external.calls, 0);
});

test('strictly-local without a local model refuses instead of going external', async () => {
  const external = provider();
  const reply = await createPolicy({ mode: 'strictly-local', ...approvedExternal }).infer(request, { external });
  assert.deepEqual(reply, { ok: false, reason: 'no-local-model' });
  assert.equal(external.calls, 0);
});

test('auto tries local first and does not call external when local answers', async () => {
  const local = provider('local answer'), external = provider();
  const reply = await createPolicy({ mode: 'auto', ...approvedExternal }).infer(request, { local, external });
  assert.equal(reply.via, 'local');
  assert.equal(local.calls, 1);
  assert.equal(external.calls, 0);
});

test('auto uses external only when every gate is met and no local model exists', async () => {
  const external = provider('external answer', { tokens: 30 });
  const policy = createPolicy({ mode: 'auto', ...approvedExternal });
  const reply = await policy.infer(request, { external });
  assert.equal(reply.via, 'external');
  assert.equal(external.calls, 1);
  assert.equal(policy.usage().externalTokens, 100);
});

test('no silent external fallback: a failed local call does not reach an approved external model', async () => {
  const local = provider('', { fail: new Error('down') }), external = provider();
  const policy = createPolicy({ mode: 'auto', ...approvedExternal });
  const reply = await policy.infer(request, { local, external });
  assert.deepEqual(reply, { ok: false, via: 'local', reason: 'failed' });
  assert.equal(external.calls, 0);
  assert.equal(policy.usage().externalTokens, 0);
});

test('no fallback on local timeout either', async () => {
  const local = async (req, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const external = provider();
  const reply = await createPolicy({ mode: 'auto', ...approvedExternal }).infer({ ...request, timeoutMs: 10 }, { local, external });
  assert.deepEqual(reply, { ok: false, via: 'local', reason: 'timeout' });
  assert.equal(external.calls, 0);
});

test('external is refused unless approved, public, justified and within its token budget', async () => {
  const cases = [
    [{ ...approvedExternal, externalApproved: false }, 'external-not-allowed'],
    [{ ...approvedExternal, dataClass: 'internal' }, 'external-not-allowed'],
    [{ ...approvedExternal, justified: false }, 'external-not-allowed'],
    [{ ...approvedExternal, externalTokenBudget: 50 }, 'external-budget'],
    [{ mode: 'auto' }, 'external-not-allowed'],
  ];
  for (const [options, reason] of cases) {
    const external = provider();
    const reply = await createPolicy({ mode: 'auto', ...options }).infer(request, { external });
    assert.deepEqual(reply, { ok: false, reason }, reason);
    assert.equal(external.calls, 0);
  }
});

test('deep needs explicit approval and prefers external when allowed, local otherwise', async () => {
  assert.throws(() => createPolicy({ mode: 'deep' }), { code: 'reasoning_denied' });
  const local = provider('local'), external = provider('external');
  const allowed = createPolicy({ mode: 'deep', ...approvedExternal });
  assert.equal((await allowed.infer(request, { local, external })).via, 'external');
  const notPublic = createPolicy({ mode: 'deep', ...approvedExternal, dataClass: 'restricted' });
  assert.equal((await notPublic.infer(request, { local, external })).via, 'local');
  assert.equal(external.calls, 1);
});

test('budget exhaustion: the call limit refuses the next call without calling the model', async () => {
  const local = provider();
  const policy = createPolicy({ mode: 'auto', budget: { calls: 1, tokens: 10000 } });
  assert.equal((await policy.infer(request, { local })).ok, true);
  assert.deepEqual(await policy.infer(request, { local }), { ok: false, reason: 'budget' });
  assert.equal(local.calls, 1);
  assert.equal(policy.usage().calls, 1);
});

test('budget exhaustion: the token limit refuses a call that would exceed it', async () => {
  const local = provider();
  const policy = createPolicy({ mode: 'auto', budget: { calls: 5, tokens: 150 } });
  assert.equal((await policy.infer(request, { local })).ok, true);
  assert.deepEqual(await policy.infer(request, { local }), { ok: false, reason: 'budget' });
  assert.equal(policy.usage().reservedTokens, 100);
});

test('budget is reserved before the call and not given back when the call fails', async () => {
  const local = provider('', { fail: new Error('boom') });
  const policy = createPolicy({ mode: 'auto', budget: { calls: 3, tokens: 1000 } });
  await policy.infer(request, { local });
  assert.deepEqual(policy.usage(), { calls: 1, reservedTokens: 100, externalTokens: 0 });
});

test('a narrower child mode is allowed, a looser one throws reasoning_denied', () => {
  assert.equal(narrowMode('auto', 'strictly-local'), 'strictly-local');
  assert.equal(narrowMode('strictly-local', 'strictly-local'), 'strictly-local');
  assert.equal(narrowMode('auto', 'zero-inference'), 'zero-inference');
  assert.equal(narrowMode('auto', undefined), 'auto');
  assert.throws(() => narrowMode('strictly-local', 'auto'), { code: 'reasoning_denied' });
  assert.throws(() => narrowMode('zero-inference', 'auto'), { code: 'reasoning_denied' });
  assert.throws(() => narrowMode('auto', 'loud'), { code: 'bad_policy' });
});

test('honours AbortSignal before the call and while a call is running', async () => {
  const local = provider();
  const aborted = AbortSignal.abort();
  const before = createPolicy({ mode: 'auto' });
  assert.deepEqual(await before.infer(request, { local, signal: aborted }), { ok: false, reason: 'aborted' });
  assert.equal(before.usage().calls, 0);

  const slow = (req, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  const during = await createPolicy({ mode: 'auto' }).infer(request, { local: slow, signal: controller.signal });
  assert.deepEqual(during, { ok: false, via: 'local', reason: 'aborted' });
});

test('usage is measured: reported tokens are summed only when a provider reports them', async () => {
  const reporting = createPolicy({ mode: 'auto', budget: { calls: 5, tokens: 5000 } });
  await reporting.infer(request, { local: provider('a', { tokens: 42 }) });
  await reporting.infer(request, { local: provider('b', { tokens: 8 }) });
  assert.deepEqual(reporting.usage(), { calls: 2, reservedTokens: 200, externalTokens: 0, reportedTokens: 50 });

  const silent = createPolicy({ mode: 'auto' });
  await silent.infer(request, { local: provider('a') });
  assert.equal('reportedTokens' in silent.usage(), false);
});

test('invalid inputs are refused before any call', async () => {
  assert.throws(() => createPolicy({ mode: 'reckless' }), { code: 'bad_policy' });
  assert.throws(() => createPolicy({ dataClass: 'secret-ish' }), { code: 'bad_policy' });
  assert.throws(() => createPolicy({ budget: { calls: -1 } }), { code: 'bad_policy' });
  const local = provider();
  await assert.rejects(() => createPolicy({ mode: 'auto' }).infer({ maxTokens: 0 }, { local }), { code: 'bad_policy' });
  assert.equal(local.calls, 0);
});
