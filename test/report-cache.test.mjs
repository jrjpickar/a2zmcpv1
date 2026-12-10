import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { report } from '../netlify/functions/lib/report.mjs';
import { startReportWarmer } from '../netlify/functions/lib/report-warmer.mjs';
import { setCoreClientForTests } from '../netlify/functions/lib/core-store.mjs';
import { makeWorld } from './support/report-world.mjs';

const start = new Date('2026-11-16T12:00:00Z');
const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
async function advance(t, ms, step = 1000) {
  for (let done = 0; done < ms; done += step) { t.mock.timers.tick(Math.min(step, ms - done)); await flush(); }
}
// Resolves true when the call finishes without any timer being advanced, i.e. without waiting on a source.
async function instantly(promise) {
  let finished = false;
  promise.then(() => { finished = true; }, () => { finished = true; });
  await flush();
  return finished;
}
const mock = (t, world) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start.getTime() });
  return t.mock.method(globalThis, 'fetch', world.fetchStub);
};
async function coldRead(t, env) {
  const first = report({}, env, new Date());
  await advance(t, 9000);
  await first;
}

test('stale flag is honored when A2Z_STORE_DIR is set after report.mjs was imported', async t => {
  const world = makeWorld('late-flag', { DATA_MODE: undefined });
  mock(t, world);
  const { env } = world;
  env.METRIC_HISTORY = 'off';
  env.A2Z_STORE_DIR = '/tmp/a2z-test-late-flag'; // set now, long after the import
  await coldRead(t, env);
  t.mock.timers.tick(100_000);
  assert.equal(await instantly(report({}, env, new Date())), true, 'past ttl must serve the last good read');
  assert.equal(world.calls.estimating, 2);
});

test('different env objects with the same settings share one cache entry', async t => {
  const world = makeWorld('shared-key', { METRIC_HISTORY: 'off' });
  mock(t, world);
  await coldRead(t, world.env);
  const calls = { ...world.calls };
  assert.equal(await instantly(report({}, { ...world.env }, new Date())), true);
  assert.equal(await instantly(report({}, Object.assign(Object.create(null), world.env), new Date())), true);
  assert.deepEqual(world.calls, calls);
});

test('between ttl and ttl + stale limit a call returns at once and starts exactly one refresh', async t => {
  const world = makeWorld('one-refresh', { METRIC_HISTORY: 'off', A2Z_STORE_DIR: '/tmp/a2z-test-one-refresh', GHL_TTL_MS: '0' });
  mock(t, world);
  const { env } = world;
  await coldRead(t, env);
  assert.equal(world.calls.ghl, 1);
  t.mock.timers.tick(200_000);
  const before = Date.now();
  assert.equal(await instantly(report({}, env, new Date())), true);
  assert.equal(await instantly(report({}, env, new Date())), true);
  assert.equal(Date.now() - before, 0, 'no fake time spent');
  assert.equal(world.calls.estimating, 2, 'one refresh only');
  assert.equal(world.calls.ghl, 2);
});

test('a refresh that throws keeps the last good record', async t => {
  const world = makeWorld('failed-refresh', { METRIC_HISTORY: 'off', A2Z_STORE_DIR: '/tmp/a2z-test-failed-refresh', GHL_TTL_MS: '0' });
  mock(t, world);
  const { env } = world;
  await coldRead(t, env);
  // A hidden getter makes the next read start throw once (readSources reads DATA_MODE first). It is not enumerable, so the cache key is unchanged.
  let armed = false;
  Object.defineProperty(env, 'DATA_MODE', { enumerable: false, get() { if (armed) { armed = false; throw new Error('boom'); } return undefined; } });
  t.mock.timers.tick(150_000);
  armed = true;
  const served = await report({}, env, new Date());
  assert.equal(served.system.sources.estimating.status, 'ok');
  await flush();
  const next = report({}, env, new Date());
  assert.equal(await instantly(next), true, 'still served from the last good record');
  assert.equal((await next).system.sources.estimating.status, 'ok');
});

test('with the warmer on, no turn waits on a source at 30 s, 2, 5, 11, 30 min gaps or across Pacific midnight', async t => {
  const world = makeWorld('warmer-gaps', { METRIC_HISTORY: 'off', A2Z_STORE_DIR: '/tmp/a2z-test-warmer-gaps' });
  mock(t, world);
  const { env } = world;
  const stop = startReportWarmer(env);
  try {
    await advance(t, 10_000); // first warm read after boot
    for (const gap of [30_000, 120_000, 300_000, 660_000, 1_800_000]) {
      await advance(t, gap);
      assert.equal(await instantly(report({}, env, new Date())), true, 'gap ' + gap);
    }
    assert.equal(stop.stats.errors, 0);
    assert.ok(world.calls.ghl <= 1 + Math.ceil(2_920_000 / 300_000), 'GoHighLevel pulled on its own 5 minute window, not every warm tick');
    // 23:58 Pacific on 15 Nov (08:00Z is midnight): the new day must be loaded before the first turn after midnight.
    t.mock.timers.setTime(Date.parse('2026-11-16T07:58:00Z'));
    await advance(t, 70_000);
    await advance(t, 120_000 - 70_000 + 15_000); // 00:00:15 Pacific, read for the new day started at 00:00:01.5
    assert.equal(await instantly(report({}, env, new Date())), true, 'first turn of the new day');
  } finally { stop(); }
});

test('a cached call with no new data does not write metric history again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a2z-report-cache-'));
  const world = makeWorld('history', { A2Z_STORE_DIR: dir, DATA_DIR: dir, GHL_TTL_MS: '0' }, { estimating: 0, dispatch: 0, ledger: 0, ghl: 0, twilio: 0, netlify: 0 });
  t.mock.method(globalThis, 'fetch', world.fetchStub);
  let file;
  const lines = async () => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  const settle = () => new Promise(resolve => setTimeout(resolve, 150));
  const at = new Date();
  file = join(dir, 'metrics', at.toISOString().slice(0, 7) + '.jsonl');
  await report({}, world.env, at);
  await settle();
  const written = await lines();
  assert.ok(written > 0, 'first read stores history');
  await rm(file); // had the cached calls recorded again, the emptied history would be written anew
  for (let i = 0; i < 3; i++) await report({}, world.env, new Date(at.getTime() + 1000 * (i + 1)));
  await settle();
  assert.equal(await lines(), 0);
});

test('the warmer wakes just after Pacific midnight even on a long interval, so the new day is loaded first', async t => {
  const world = makeWorld('midnight', { METRIC_HISTORY: 'off', A2Z_STORE_DIR: '/tmp/a2z-test-midnight', REPORT_WARM_MS: '600000' });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-16T07:58:00Z') });
  t.mock.method(globalThis, 'fetch', world.fetchStub);
  const stop = startReportWarmer(world.env);
  try {
    await advance(t, 10_000);
    await advance(t, 120_000 - 10_000 + 15_000); // 00:00:15 Pacific
    assert.equal(await instantly(report({}, world.env, new Date())), true);
    assert.ok(world.calls.estimating >= 2, 'new day read happened');
  } finally { stop(); }
});

test('core database reads are served stale and warmed for every preset, so no turn waits on a slow read', async t => {
  t.after(() => setCoreClientForTests(null));
  const url = 'postgres://reader@core.test/db';
  const world = makeWorld('core-swr', { METRIC_HISTORY: 'off', A2Z_STORE_DIR: '/tmp/a2z-test-core-swr', USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: url }, { estimating: 0, dispatch: 0, ledger: 0, ghl: 0, twilio: 0, netlify: 0 });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start.getTime() });
  t.mock.method(globalThis, 'fetch', world.fetchStub);
  let reads = 0, failing = false;
  const tx = () => Promise.resolve([]);
  const sql = () => Promise.resolve([]);
  sql.begin = async (mode, fn) => {
    reads++;
    await new Promise(resolve => setTimeout(resolve, 5800)); // the slow database read seen on the VM
    if (failing) throw new Error('down');
    return fn(tx);
  };
  setCoreClientForTests(sql, url);
  const { env } = world;
  const stop = startReportWarmer(env);
  try {
    await advance(t, 10_000);
    assert.ok(reads >= 4 && reads <= 5, 'one core read per distinct preset range at boot (today and week start can coincide)');
    // 100 s later the 90 s window is over: every preset still answers at once, and one refresh each runs.
    await advance(t, 100_000);
    for (const preset of ['today', 'wtd', 'mtd', '30d', 'ytd']) assert.equal(await instantly(report({ preset }, env, new Date())), true, preset);
    failing = true;
    await advance(t, 130_000); // a failed refresh must not replace the good reads
    const kept = report({ preset: 'ytd' }, env, new Date());
    assert.equal(await instantly(kept), true);
    assert.equal((await kept).system.sources.ghl.status, 'ok');
  } finally { stop(); }
});
