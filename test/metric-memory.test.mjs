import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { supabaseStore } from '../netlify/functions/lib/jarvis-store.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { withMemoryOutbox } from '../netlify/functions/lib/memory-outbox.mjs';
import { metricHistory, newMetricRows, recordMetrics, rollupMetrics, rollupRows } from '../netlify/functions/lib/metric-history.mjs';
import { claimRun } from '../netlify/functions/lib/schedules.mjs';
import { readBehavior, saveBehavior } from '../netlify/functions/lib/behavior.mjs';

test('A2Z Supabase storage refuses LCP table and key namespaces', async () => {
  const options = { url: 'https://example.test', key: 'fixture', fetchImpl: () => { throw new Error('Unexpected network request'); } };
  assert.throws(() => supabaseStore({ ...options, table: 'lcp_jarvis_kv' }), /Invalid A2Z memory table/);
  const store = supabaseStore(options);
  await assert.rejects(store.getWithMetadata('lcp_jarvis_kv/foo'), /Invalid A2Z memory key/);
  await assert.rejects(store.setJSON('lcp/memory', {}), /Invalid A2Z memory key/);
});

test('outage buffers writes and an intervening conditional write wins when replayed', async () => {
  let offline = false;
  const remote = memoryAdapter();
  const disk = memoryAdapter();
  const checked = name => async (...args) => {
    if (offline) throw new Error('Unavailable');
    return remote[name](...args);
  };
  await remote.setJSON('memory/main', 'before');
  const store = withMemoryOutbox({ getWithMetadata: checked('getWithMetadata'), setJSON: checked('setJSON'), delete: checked('delete') }, disk);
  const baseline = await store.getWithMetadata('memory/main');
  offline = true;
  await assert.rejects(store.setJSON('memory/main', 'queued', { onlyIfMatch: baseline.etag }), /unavailable/);
  await assert.rejects(store.setJSON('memory/email', 'queued safely'), /unavailable/);
  assert.equal(store.degraded, true);
  offline = false;
  await remote.setJSON('memory/main', 'winner', { onlyIfMatch: baseline.etag });
  await store.flush();
  assert.equal((await remote.getWithMetadata('memory/main')).data, 'winner');
  assert.equal((await remote.getWithMetadata('memory/email')).data, 'queued safely');
  assert.equal(store.degraded, false);
});

const row = (taken_at, value, sourceTime = null, period = 'raw') => ({
  taken_at, value, dims: { sourceTime }, metric: 'funnel.leads', source: 'estimating', period,
});

test('metric snapshots dedupe both value and source time', () => {
  const first = row('2026-11-20T08:00:00.000Z', 2);
  const same = row('2026-11-20T08:01:00.000Z', 2);
  const newer = row('2026-11-20T08:02:00.000Z', 2, '2026-11-20');
  assert.deepEqual(newMetricRows([first], [same, newer]), [newer]);
});

test('rollups average per bucket and retain raw for 14 days and hour for 180 days', () => {
  const rows = rollupRows([
    row('2026-11-10T08:00:00.000Z', 2), row('2026-11-10T08:30:00.000Z', 8),
    row('2026-01-01T00:00:00.000Z', 1, null, 'day'),
    row('2026-01-01T00:00:00.000Z', 2, null, 'hour'),
  ], Date.parse('2026-11-30'));
  assert.deepEqual(rows.map(r => [r.period, r.value]), [['day', 1], ['hour', 5], ['day', 5]]);
});

test('file fallback records and reads rows through the public metric history contract', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a2z-metric-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { DATA_DIR: dir };
  const report = { range: { from: '2026-11-24', to: '2026-11-25' }, generatedAt: '2026-11-25T10:00:00.000Z', kpis: { funnel: { leads: 3 } } };
  await recordMetrics(report, { env });
  await recordMetrics(report, { env });
  await rollupMetrics({ env, now: Date.parse('2026-11-26') });
  const query = { metric: 'funnel.leads', from: '2026-11-24', to: '2026-11-25', period: 'day' };
  const result = await metricHistory(query, { env });
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.trend, { first: 3, last: 3, change: 0, min: 3, max: 3 });
});

test('metric RPC queries limit rows and daily lease is exclusive', async () => {
  const env = { SUPABASE_URL: 'https://example.test', SUPABASE_SERVICE_ROLE_KEY: 'fixture' };
  const store = memoryAdapter();
  const options = { env, now: Date.parse('2026-11-30'), openStore: async () => store };
  assert.deepEqual(await Promise.all([claimRun('metric-rollup', options), claimRun('metric-rollup', options)]), [true, false]);
  const fetchImpl = target => {
    assert.equal(target.searchParams.get('limit'), '500');
    return Response.json([]);
  };
  assert.deepEqual(await metricHistory({ metric: 'funnel.leads', from: '2026-11-01', to: '2026-11-30', period: 'raw' }, { env, fetchImpl }), { rows: [], trend: null });
});

test('behavior retains 20 versions and restores a version with immediate cache invalidation', async () => {
  const store = memoryAdapter();
  for (let i = 0; i < 21; i++) await saveBehavior(store, 'flags', { research: i === 2 });
  assert.equal((await readBehavior(store)).flags.research, false);
  const history = await saveBehavior(store, 'flags', null, 3);
  assert.equal(history.versions.length, 20);
  assert.equal((await readBehavior(store)).flags.research, true);
});
