// Encryption of everything Jose saves. Made-up data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECK_KEY, DataLockedError, dataStatus, isLocked, isSealed, sealValue, dataSettings, sealedStore } from '../netlify/functions/lib/data-seal.mjs';
import { convertLocalFiles, convertStore, supabaseNames } from '../netlify/functions/lib/data-convert.mjs';
import { openJarvisStore, STORE_NAME, supabaseStore } from '../netlify/functions/lib/jarvis-store.mjs';
import { createMemory, memoryAdapter, update } from '../netlify/functions/lib/jarvis-memory.mjs';
import { withMemoryOutbox } from '../netlify/functions/lib/memory-outbox.mjs';
import { localKeyedStore } from '../netlify/functions/lib/local-store.mjs';
import { charge, update as voiceUpdate } from '../netlify/functions/lib/voice/state.mjs';
import { loadSettings, runCheck, saveSettings } from '../netlify/functions/lib/alerts.mjs';
import { metricHistory, recordMetrics, rollupMetrics } from '../netlify/functions/lib/metric-history.mjs';
import { loadDirectory } from '../netlify/functions/lib/users.mjs';
import { createRuntime } from '../jose/runtime.mjs';

const key = () => randomBytes(32).toString('hex');
const A = key(), B = key();
const SECRET = 'gate code is under the blue bucket at Harbor Plaza';
const on = { A2Z_DATA_KEY: A, A2Z_DATA_ENCRYPT: 'on' }, ready = { A2Z_DATA_KEY: A }, bare = {};
const wrap = (inner, env, extra = {}) => sealedStore(inner, { store: STORE_NAME, env, ...extra });
const stored = inner => JSON.stringify([...inner.items.entries()].map(([name, item]) => [name, item.data]));
const locked = error => error instanceof DataLockedError && error.status === 503;
const folder = t => { const dir = mkdtempSync(join(tmpdir(), 'a2z-seal-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const bytesIn = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => readFileSync(join(f.parentPath, f.name), 'utf8')).join('\n');

// A small PostgREST for the one table, so the real Supabase adapter is used.
function supabase() {
  const rows = new Map(), state = { offline: false, calls: 0 };
  const eq = (url, name) => url.searchParams.get(name)?.replace(/^eq\./, '');
  const fetchImpl = async (target, { method = 'GET', body } = {}) => {
    state.calls++;
    if (state.offline) throw new TypeError('fetch failed');
    const url = new URL(target), name = eq(url, 'key'), etag = eq(url, 'etag'), input = body && JSON.parse(body);
    if (method === 'GET') {
      if (url.searchParams.get('select') === 'data,etag') return Response.json(rows.has(name) ? [rows.get(name)] : []);
      assert.equal(url.searchParams.get('select'), 'key,sealed:data->>a2z_sealed,k:data->>k');
      const after = url.searchParams.get('key')?.replace(/^gt\./, '') ?? '';
      return Response.json([...rows].filter(([k]) => k > after).sort(([a], [b]) => a < b ? -1 : 1).slice(0, 3)
        .map(([k, { data }]) => ({ key: k, sealed: data?.a2z_sealed ?? null, k: data?.k ?? null })));
    }
    if (method === 'POST') {
      if (rows.has(input.key) && !url.searchParams.has('on_conflict')) return new Response(null, { status: 409 });
      rows.set(input.key, { data: input.data, etag: input.etag });
      return new Response(null, { status: 201 });
    }
    if (method === 'PATCH') {
      if (rows.get(name)?.etag !== etag) return Response.json([]);
      rows.set(name, { data: input.data, etag: input.etag });
      return Response.json([{ key: name }]);
    }
    if (!etag || rows.get(name)?.etag === etag) rows.delete(name);
    return new Response(null, { status: 204 });
  };
  return { rows, state, fetchImpl, raw: supabaseStore({ url: 'https://db.test', key: 'k', fetchImpl }), text: () => JSON.stringify([...rows]) };
}

test('nothing readable is stored, every write looks different, and Jose reads his chats back', async () => {
  const db = supabase(), store = wrap(db.raw, on);
  const memory = createMemory(store, 'u_abcdefghij');
  const { id } = await memory.createThread('main', SECRET);
  await memory.appendExchange('main', id, { content: SECRET }, { content: 'Noted: ' + SECRET });
  await store.setJSON('people/u_abcdefghij/prefs', { notes: [{ text: SECRET }] });
  const first = db.rows.get('people/u_abcdefghij/prefs').data.d;
  await store.setJSON('people/u_abcdefghij/prefs', { notes: [{ text: SECRET }] });
  assert.match(JSON.stringify(await createMemory(store, 'u_abcdefghij').getThread('main', id)), /Noted: gate code/);
  assert.notEqual(db.rows.get('people/u_abcdefghij/prefs').data.d, first);
  assert.deepEqual((await store.getWithMetadata('people/u_abcdefghij/prefs')).data, { notes: [{ text: SECRET }] });
  assert.ok(!/gate code|blue bucket|Harbor|notes/.test(db.text()));
  assert.ok([...db.rows.values()].every(row => isSealed(row.data)));
  assert.ok(!db.text().includes(A));
});

test('any JSON value keeps its shape, and a missing record stays missing', async () => {
  const store = wrap(memoryAdapter(), on);
  for (const value of [0, 7, '', 'text', false, [], [1, { a: null }], {}, { a2z: 'é漢😀' }]) {
    await store.setJSON('x/y', value);
    assert.deepEqual((await store.getWithMetadata('x/y', { type: 'json' })).data, value);
  }
  assert.equal(await store.getWithMetadata('x/none'), null);
  assert.equal(await store.get('x/none'), null);
});

test('conditional writes, delete and list keep their contract', async () => {
  const db = supabase(), store = wrap(db.raw, on);
  assert.equal((await store.setJSON('c/1', { n: 1 }, { onlyIfNew: true })).modified, true);
  assert.equal((await store.setJSON('c/1', { n: 9 }, { onlyIfNew: true })).modified, false);
  const { etag } = await store.getWithMetadata('c/1');
  assert.equal((await store.setJSON('c/1', { n: 2 }, { onlyIfMatch: etag })).modified, true);
  assert.equal((await store.setJSON('c/1', { n: 3 }, { onlyIfMatch: etag })).modified, false);
  assert.deepEqual((await store.getWithMetadata('c/1')).data, { n: 2 });
  await Promise.all([1, 2, 3].map(() => update(store, 'c/count', () => ({ n: 0 }), data => { data.n++; })));
  assert.equal((await store.getWithMetadata('c/count')).data.n, 3);
  await store.delete('c/1');
  assert.equal(await store.getWithMetadata('c/1'), null);
  const listed = sealedStore({ ...memoryAdapter(), list: async options => ({ blobs: [{ key: options.prefix + 'a' }] }) }, { store: 'x', env: on });
  assert.deepEqual(await listed.list({ prefix: 'metrics/' }), { blobs: [{ key: 'metrics/a' }] });
});

test('old readable records work, and their next write encrypts them', async () => {
  const inner = memoryAdapter();
  await inner.setJSON('memory/main', { facts: [SECRET] });
  const store = wrap(inner, on);
  await update(store, 'memory/main', () => ({ facts: [] }), data => { data.facts.push('second'); });
  assert.deepEqual((await store.getWithMetadata('memory/main')).data.facts, [SECRET, 'second']);
  assert.ok(!stored(inner).includes('Harbor'));
});

test('a changed, moved or cut record is an error, never another answer', async () => {
  const inner = memoryAdapter(), store = wrap(inner, on);
  await store.setJSON('people/u_a/prefs', { who: 'a' });
  await store.setJSON('people/u_b/prefs', { who: 'b' });
  const item = name => inner.items.get(name);
  const good = item('people/u_a/prefs').data;
  item('people/u_b/prefs').data = good;
  await assert.rejects(store.getWithMetadata('people/u_b/prefs'), locked, 'moved to another person');
  await inner.setJSON('people/u_a/prefs', good);
  await assert.rejects(sealedStore(inner, { store: 'a2z-operations', env: on, check: false }).getWithMetadata('people/u_a/prefs'), locked, 'moved to another store');
  const flip = Buffer.from(good.d, 'base64'); flip[30] ^= 1;
  for (const bad of [{ ...good, d: flip.toString('base64') }, { ...good, d: good.d.slice(0, 8) }, { ...good, d: 5 }, { ...good, k: '00000000' }, { ...good, a2z_sealed: 2 }]) {
    await inner.setJSON('people/u_a/prefs', bad);
    await assert.rejects(store.getWithMetadata('people/u_a/prefs'), locked);
  }
});

test('a missing or wrong key never reads as empty and never overwrites', async () => {
  const inner = memoryAdapter();
  await wrap(inner, on).setJSON('memory/main', { facts: [SECRET] });
  const before = stored(inner);
  for (const env of [bare, { A2Z_DATA_KEY: B }, { A2Z_DATA_KEY: B, A2Z_DATA_ENCRYPT: 'on' }, { A2Z_DATA_ENCRYPT: 'on' }, { A2Z_DATA_KEY: 'short' }, { ...on, A2Z_DATA_ENCRYPT: 'yes' }, { ...on, A2Z_DATA_KEYS_READ: 'bad' }]) {
    const store = wrap(inner, env);
    await assert.rejects(store.getWithMetadata('memory/main'), locked);
    await assert.rejects(store.setJSON('memory/main', { facts: [] }), locked, 'blind write');
    await assert.rejects(update(store, 'memory/main', () => ({ facts: [] }), data => { data.facts.push('x'); }), locked);
    if (env.A2Z_DATA_ENCRYPT) await assert.rejects(store.setJSON('memory/new', {}, { onlyIfNew: true }), locked, 'no records under a second key');
    await assert.rejects(store.delete('memory/main'), locked);
    await assert.rejects(store.verifyKey(), locked);
    assert.equal(stored(inner), before);
  }
  const text = await wrap(inner, { A2Z_DATA_KEY: B }).getWithMetadata('memory/main').catch(error => error.message);
  assert.ok(!text.includes(B) && !text.includes('memory/main'));
});

test('a failed key check is tried again, and a storage error is not taken for a good key', async () => {
  const inner = memoryAdapter(); let down = true;
  const store = wrap({ ...inner, getWithMetadata: async (...args) => { if (down) throw new Error('down'); return inner.getWithMetadata(...args); } }, on);
  await assert.rejects(store.setJSON('a/b', 1), /down/);
  assert.equal(inner.items.size, 0);
  down = false;
  assert.equal((await store.setJSON('a/b', 1)).modified, true);
});

test('two servers that start with different keys cannot both write', async () => {
  const inner = memoryAdapter();
  const results = await Promise.allSettled([wrap(inner, on).setJSON('a/1', 1), wrap(inner, { ...on, A2Z_DATA_KEY: B }).setJSON('a/2', 1)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
});

test('mixed settings: the updated server that is not switched on yet reads encrypted records and saves readable ones', async () => {
  const inner = memoryAdapter(), vm = wrap(inner, on), netlify = wrap(inner, ready);
  await vm.setJSON('memory/main', { n: 1 });
  await update(netlify, 'memory/main', () => ({ n: 0 }), data => { data.n++; });
  assert.deepEqual(inner.items.get('memory/main').data, { n: 2 });
  await update(vm, 'memory/main', () => ({ n: 0 }), data => { data.n++; });
  assert.ok(isSealed(inner.items.get('memory/main').data));
  assert.deepEqual((await netlify.getWithMetadata('memory/main')).data, { n: 3 });
});

test('mixed versions: an old server does not understand encrypted records, which is why both are updated first', async () => {
  const inner = memoryAdapter();
  await wrap(inner, on).setJSON('memory/main', { facts: [SECRET] });
  // The old version reads the store without this file: it sees no facts, and its next save would drop them.
  assert.equal((await inner.getWithMetadata('memory/main')).data.facts, undefined);
  // The way back makes the record readable for it again.
  const counts = await convertStore(inner, [...inner.items.keys()].map(name => ({ key: name })), { env: ready, store: STORE_NAME, apply: true });
  assert.deepEqual([counts.total, counts.changed], [1, 1]);
  assert.deepEqual((await inner.getWithMetadata('memory/main')).data, { facts: [SECRET] });
  assert.equal(inner.items.has(CHECK_KEY), false);
  await wrap(inner, bare).setJSON('memory/main', { facts: [] });
});

test('strict refuses a readable record that someone put in the store', async () => {
  const inner = memoryAdapter(), strict = { ...on, A2Z_DATA_ENCRYPT: 'strict' };
  await wrap(inner, strict).setJSON('config:users', { ok: 1 });
  assert.deepEqual((await wrap(inner, strict).getWithMetadata('config:users')).data, { ok: 1 });
  await inner.setJSON('config:users', { versions: [{ value: 'intruder' }] });
  await assert.rejects(wrap(inner, strict).getWithMetadata('config:users'), locked);
});

test('changing the key: both keys read, the script moves the rest, then the old key can go', async () => {
  const db = supabase();
  for (let i = 0; i < 8; i++) await wrap(db.raw, on).setJSON('thread/main/' + i, { text: SECRET + i });
  const first = { A2Z_DATA_KEY: A, A2Z_DATA_KEYS_READ: B, A2Z_DATA_ENCRYPT: 'on' }, second = { A2Z_DATA_KEY: B, A2Z_DATA_KEYS_READ: A, A2Z_DATA_ENCRYPT: 'on' };
  await wrap(db.raw, second).setJSON('thread/main/0', { text: 'new key' });
  assert.equal((await wrap(db.raw, first).getWithMetadata('thread/main/0')).data.text, 'new key', 'the server that still writes with the old key');
  const counts = await convertStore(db.raw, supabaseNames(db.raw), { env: second, store: STORE_NAME, apply: true, keepEtag: true });
  assert.deepEqual([counts.total, counts.same, counts.changed, counts.locked], [8, 1, 7, 0]);
  const only = wrap(db.raw, { A2Z_DATA_KEY: B, A2Z_DATA_ENCRYPT: 'on' });
  await only.verifyKey();
  for (let i = 1; i < 8; i++) assert.equal((await only.getWithMetadata('thread/main/' + i)).data.text, SECRET + i);
  await assert.rejects(wrap(db.raw, on).getWithMetadata('thread/main/3'), locked);
});

test('moving old records: dry run writes nothing, it resumes after a stop, and a newer save wins', async () => {
  const db = supabase();
  for (let i = 0; i < 9; i++) await db.raw.setJSON('thread/main/' + i, { text: SECRET + i });
  const run = (apply, raw = db.raw) => convertStore(raw, supabaseNames(raw), { env: on, store: STORE_NAME, apply, keepEtag: true, parallel: 1 });
  const before = db.text();
  assert.deepEqual(await run(false), { total: 9, same: 0, changed: 9, busy: 0, locked: 0, damaged: 0 });
  assert.equal(db.text(), before);
  let writes = 0;
  await assert.rejects(run(true, { ...db.raw, setJSON: (...args) => { if (++writes > 4) throw new Error('cut off'); return db.raw.setJSON(...args); } }), /cut off/);
  assert.deepEqual(await run(false), { total: 9, same: 4, changed: 5, busy: 0, locked: 0, damaged: 0 });
  // A person saves a chat between the script's read and its write.
  let raced = false;
  const live = wrap(db.raw, on);
  const result = await run(true, { ...db.raw, getWithMetadata: async name => {
    const entry = await db.raw.getWithMetadata(name);
    if (name === 'thread/main/7' && !raced) { raced = true; await live.setJSON(name, { text: 'newer' }, { onlyIfMatch: entry.etag }); }
    return entry;
  } });
  assert.deepEqual([result.busy, result.locked, result.damaged], [0, 0, 0]);
  assert.equal((await live.getWithMetadata('thread/main/7')).data.text, 'newer');
  assert.equal((await live.getWithMetadata('thread/main/8')).data.text, SECRET + 8);
  assert.ok(!db.text().includes('Harbor'));
  assert.deepEqual(await run(true), { total: 9, same: 9, changed: 0, busy: 0, locked: 0, damaged: 0 });
});

test('the script keeps the version id in Supabase, so a save that is in progress is not lost', async () => {
  const db = supabase();
  await db.raw.setJSON('memory/main', { n: 1 });
  const store = wrap(db.raw, on), held = await store.getWithMetadata('memory/main');
  await convertStore(db.raw, supabaseNames(db.raw), { env: on, store: STORE_NAME, apply: true, keepEtag: true });
  assert.ok(isSealed(db.rows.get('memory/main').data));
  assert.equal((await store.setJSON('memory/main', { n: 2 }, { onlyIfMatch: held.etag })).modified, true);
});

test('records that cannot be opened are counted and left alone', async () => {
  const inner = memoryAdapter();
  await inner.setJSON('a/1', sealValue(dataSettings({ A2Z_DATA_KEY: B }), STORE_NAME, 'a/1', { x: 1 }));
  const before = stored(inner);
  const counts = await convertStore(inner, [{ key: 'a/1' }], { env: on, store: STORE_NAME, apply: true });
  assert.equal(counts.locked, 1);
  assert.equal(stored(inner), before);
});

test('VM: queue and mirror hold no readable text while Supabase is down, and the queue reaches Supabase encrypted', async t => {
  const db = supabase(), dir = folder(t);
  const store = wrap(withMemoryOutbox(db.raw, localKeyedStore(dir)), on);
  await store.setJSON('memory/main', { facts: [SECRET] });
  await store.getWithMetadata('memory/main');
  db.state.offline = true;
  assert.deepEqual((await store.getWithMetadata('memory/main')).data, { facts: [SECRET] }, 'mirror answers');
  await assert.rejects(store.setJSON('memory/main', { facts: [SECRET, 'queued'] }), /unavailable/);
  await assert.rejects(store.setJSON('memory/other', { facts: ['queued Harbor'] }), /unavailable/);
  assert.equal(store.degraded, true);
  assert.ok(!/Harbor|gate code|queued/.test(bytesIn(dir)));
  await assert.rejects(store.getWithMetadata('memory/never-seen'), /unavailable/, 'an outage is not an empty record');
  db.state.offline = false;
  await store.flush();
  assert.equal(store.degraded, false);
  assert.deepEqual((await store.getWithMetadata('memory/main')).data.facts, [SECRET, 'queued']);
  assert.ok(!db.text().includes('Harbor'));
});

test('VM: a wrong key while Supabase is down cannot replace a record later', async t => {
  const db = supabase(), dir = folder(t);
  await wrap(db.raw, on).setJSON('memory/main', { facts: [SECRET] });
  db.state.offline = true;
  const wrong = wrap(withMemoryOutbox(db.raw, localKeyedStore(dir)), { ...on, A2Z_DATA_KEY: B });
  await assert.rejects(wrong.setJSON('memory/main', { facts: [] }), /unavailable/);
  db.state.offline = false;
  await wrong.flush();
  assert.deepEqual((await wrap(db.raw, on).getWithMetadata('memory/main')).data, { facts: [SECRET] });
});

test('VM: a record that could not be opened is not replaced through the queue', async t => {
  const db = supabase(), dir = folder(t);
  await wrap(db.raw, on).setJSON('slack/conv', { threads: { a: SECRET } });
  const inner = withMemoryOutbox(db.raw, localKeyedStore(dir)), store = wrap(inner, bare);
  await assert.rejects(store.getWithMetadata('slack/conv'), locked);
  db.state.offline = true;
  await assert.rejects(store.setJSON('slack/conv', { threads: {} }));
  db.state.offline = false;
  await inner.flush();
  assert.equal((await wrap(db.raw, on).getWithMetadata('slack/conv')).data.threads.a, SECRET);
});

test('a locked people list never falls back to the settings list, where a person who left may still be active', async () => {
  const inner = memoryAdapter(), person = { uid: 'u_abcdefghij', name: 'Test Person', active: true };
  await wrap(inner, on).setJSON('config:users', { managed: true, versions: [{ value: { u_abcdefghij: { name: 'Test Person', active: false } } }] });
  for (const strict of [true, false]) await assert.rejects(loadDirectory({ env: { A2Z_USERS: JSON.stringify([person]) }, openStore: async () => wrap(inner, bare), strict }), locked);
});

test('VM: files that are already on the disk are encrypted at start, and readable again after going back', async t => {
  const db = supabase(), dir = folder(t), plain = wrap(withMemoryOutbox(db.raw, localKeyedStore(dir)), ready);
  await db.raw.setJSON('thread/main/a-b', { text: SECRET });
  await plain.getWithMetadata('thread/main/a-b');
  await plain.getWithMetadata('config:keys');
  db.state.offline = true;
  await assert.rejects(plain.setJSON('memory/main', { facts: [SECRET] }), /unavailable/);
  await assert.rejects(plain.delete('memory/gone'), /unavailable/);
  writeFileSync(join(dir, 'x.json.' + crypto.randomUUID()), JSON.stringify({ data: SECRET }));
  writeFileSync(join(dir, 'broken.json'), '{');
  assert.match(bytesIn(dir), /Harbor/);
  const counts = convertLocalFiles(dir, { env: on, store: STORE_NAME });
  assert.deepEqual([counts.changed, counts.locked, counts.damaged], [2, 0, 1]);
  assert.ok(!bytesIn(dir).includes('Harbor'));
  assert.equal(convertLocalFiles(dir, { env: on, store: STORE_NAME }).changed, 0);
  assert.equal(convertLocalFiles(dir, { env: { A2Z_DATA_KEY: B, A2Z_DATA_ENCRYPT: 'on' }, store: STORE_NAME }).locked, 2);
  const store = wrap(withMemoryOutbox(db.raw, localKeyedStore(dir)), on);
  assert.equal((await store.getWithMetadata('thread/main/a-b')).data.text, SECRET);
  db.state.offline = false;
  await store.flush();
  assert.deepEqual((await store.getWithMetadata('memory/main')).data.facts, [SECRET]);
  assert.equal(convertLocalFiles(dir, { env: ready, store: STORE_NAME }).locked, 0);
  assert.match(bytesIn(dir), /Harbor/);
  assert.ok(!readdirSync(dir).some(file => file.includes('encryption__check')), 'no readable key check record is left');
});

test('voice sessions: encrypted, conditional, and the key check adds no storage call', async () => {
  const inner = memoryAdapter(); let calls = 0;
  const counted = Object.fromEntries(['getWithMetadata', 'setJSON'].map(name => [name, (...args) => { calls++; return inner[name](...args); }]));
  const store = sealedStore(counted, { store: 'a2z-voice', env: on, check: false });
  await inner.setJSON('session/old', { turns: [], unanswered: { text: SECRET } });
  await voiceUpdate(store, 'session/old', session => ({ ...session, turns: ['one'] }));
  assert.equal(calls, 2);
  assert.ok(!stored(inner).includes('Harbor'));
  const env = { ...on, VOICE_DAILY_TURNS: '2' };
  await charge(store, env, 'turn'); await charge(store, env, 'turn');
  await assert.rejects(charge(store, env, 'turn'), /limit reached/);
});

test('speed: a long chat costs a few milliseconds at most', async () => {
  const store = wrap(memoryAdapter(), on), chat = { messages: Array.from({ length: 80 }, () => ({ text: SECRET.repeat(20) })) };
  await store.setJSON('t/1', chat);
  const start = performance.now();
  for (let i = 0; i < 50; i++) { await store.setJSON('t/1', chat); await store.getWithMetadata('t/1'); }
  const each = (performance.now() - start) / 100;
  assert.ok(each < 20, each + ' ms');
});

test('alerts: locked settings are an error, not the default settings, and a check changes nothing', async () => {
  const inner = memoryAdapter(), store = env => sealedStore(inner, { store: 'a2z-operations', env });
  await saveSettings({ enabled: true, webhookUrl: 'https://example.com/hook', cooldownMinutes: 60, rules: {} }, store(on));
  const before = stored(inner);
  assert.equal((await loadSettings(store(on))).webhookUrl, 'https://example.com/hook');
  await assert.rejects(loadSettings(store(bare)), locked);
  await runCheck({ env: { DATA_MODE: 'sample' }, store: store(bare) });
  assert.equal(stored(inner), before);
});

test('metric files on the VM are encrypted line by line, and old lines stay readable to Jose', async t => {
  const dir = folder(t);
  const report = (generatedAt, leads) => ({ generatedAt, range: { from: '2026-11-01', to: '2026-11-30' }, kpis: { funnel: { leads } }, system: {} });
  const read = env => metricHistory({ metric: 'funnel.leads', from: '2026-11-01', to: '2026-11-30', period: 'raw' }, { env: { DATA_DIR: dir, ...env } });
  await recordMetrics(report('2026-11-20T08:00:00.000Z', 41), { env: { DATA_DIR: dir } });
  await recordMetrics(report('2026-11-20T09:00:00.000Z', 42), { env: { DATA_DIR: dir, ...on } });
  assert.deepEqual((await read(on)).rows.map(row => row.value), [41, 42]);
  await rollupMetrics({ env: { DATA_DIR: dir, ...on }, now: Date.parse('2026-11-21') });
  assert.ok(!/funnel|leads/.test(bytesIn(dir)));
  const before = bytesIn(dir);
  await assert.rejects(read(bare), locked);
  await assert.rejects(recordMetrics(report('2026-11-20T10:00:00.000Z', 1), { env: { DATA_DIR: dir, A2Z_DATA_KEY: B, A2Z_DATA_ENCRYPT: 'on' } }), locked);
  assert.equal(bytesIn(dir), before);
});

test('the JOSE task state is encrypted, and a wrong key stops the service instead of starting empty', t => {
  const dir = folder(t), env = { JOSE_TOKEN: 'j'.repeat(40), JOSE_STATE_DIR: dir, JOSE_CONFIG: join(dir, 'config.json') };
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ tasks: [{ id: 't1', status: 'running', prompt: SECRET }], stopped: false, usage: {}, events: [], monitors: {} }));
  createRuntime({ ...env, ...on });
  const saved = readFileSync(join(dir, 'state.json'), 'utf8');
  assert.ok(isSealed(JSON.parse(saved)) && !saved.includes('Harbor'));
  assert.throws(() => createRuntime(env), isLocked);
  assert.throws(() => createRuntime({ ...env, A2Z_DATA_KEY: B }), isLocked);
  assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), saved);
});

test('health shows the state and the same key id on both servers, never the key', () => {
  assert.deepEqual(dataStatus({}), { encryption: 'off', encryptionKey: null });
  const { encryption, encryptionKey } = dataStatus(ready);
  assert.equal(encryption, 'ready');
  assert.match(encryptionKey, /^[0-9a-f]{8}$/);
  assert.ok(!A.includes(encryptionKey));
  assert.deepEqual(dataStatus(on), { encryption: 'on', encryptionKey });
  assert.equal(dataStatus({ A2Z_DATA_ENCRYPT: 'on' }).encryption, 'wrong-setting');
});

test('the whole VM server: encrypted on disk, and a wrong key makes /health fail', async t => {
  const dir = folder(t), token = 'server-test-token-0123456789';
  async function start(extra) {
    const port = 21000 + Math.floor(Math.random() * 2000);
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], { stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', DATA_MODE: 'sample', SCHEDULER: 'off', MCP_AUTH_TOKEN: token, ...extra } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    for (let i = 0; i < 200 && !/server on port/.test(output) && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
    const exit = new Promise(resolve => child.on('exit', resolve));
    return { health: () => fetch('http://127.0.0.1:' + port + '/health'), output: () => output, stop: async () => { child.kill('SIGKILL'); await exit; } };
  }
  await localKeyedStore(join(dir, 'jarvis')).setJSON('memory/main', { facts: [SECRET] });
  const good = await start(on);
  const health = await good.health();
  assert.equal(health.status, 200, good.output());
  assert.equal((await health.json()).encryption, 'on');
  await good.stop();
  assert.ok(!bytesIn(dir).includes('Harbor'));
  const before = bytesIn(join(dir, 'jarvis'));
  const wrong = await start({ ...on, A2Z_DATA_KEY: B });
  const bad = await wrong.health();
  assert.equal(bad.status, 503);
  assert.equal((await bad.json()).encryption, 'locked');
  assert.match(wrong.output(), /Saved data is locked/);
  assert.ok(!wrong.output().includes(B));
  await wrong.stop();
  assert.equal(bytesIn(join(dir, 'jarvis')), before);
});

test('the script itself: dry run, apply, wrong key, going back, and only counts in its output', async t => {
  const db = supabase();
  const http = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const answer = await db.fetchImpl('http://x' + request.url, { method: request.method, body: Buffer.concat(chunks).toString() || undefined });
    response.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const base = { PATH: process.env.PATH, SUPABASE_URL: 'http://127.0.0.1:' + http.address().port, SUPABASE_KEY: 'fixture' };
  const run = (args, env) => new Promise(resolve => execFile(process.execPath, ['server/encrypt-data.mjs', ...args], { env: { ...base, ...env } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr })));
  for (let i = 0; i < 7; i++) await db.raw.setJSON('people/u_person' + i + '/prefs', { notes: [SECRET] });
  const before = db.text();
  const dry = await run([], on);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /dry run, nothing written\): 7 records[\s\S]*to be made encrypted: 7/);
  assert.equal(db.text(), before);
  const applied = await run(['--apply'], on);
  assert.match(applied.out, /made encrypted: 7/);
  assert.ok(!db.text().includes('Harbor'));
  assert.match((await run([], on)).out, /already encrypted: 7[\s\S]*to be made encrypted: 0/);
  const sealed = db.text();
  for (const [args, env] of [[['--apply'], { ...on, A2Z_DATA_KEY: B }], [['--apply'], ready], [['--decrypt', '--apply'], on], [['--decrypt'], bare], [['--aply'], on], [['--store', 'other'], on], [['--store', 'voice'], on]]) {
    assert.notEqual((await run(args, env)).code, 0, args.join(' '));
    assert.equal(db.text(), sealed);
  }
  assert.match((await run(['--decrypt', '--apply'], ready)).out, /made readable: 7/);
  assert.equal(db.rows.size, 7);
  assert.deepEqual(db.rows.get('people/u_person3/prefs').data, { notes: [SECRET] });
  for (const { out } of [dry, applied]) assert.ok(!/Harbor|u_person|notes/.test(out) && !out.includes(A));
});

// ---- going live without stopping anything ------------------------------------------------------------------------------
// The version that is live today: the plain Supabase adapter on Netlify, and the same adapter behind the outbox on the VM.
const oldNetlify = db => db.raw;
const oldVm = (db, dir) => withMemoryOutbox(db.raw, localKeyedStore(dir));

test('with no new setting the new code stores the same records as the version before it', async t => {
  const work = async store => {
    const memory = createMemory(store, 'u_abcdefghij');
    const { id } = await memory.createThread('main', 'made-up question');
    await memory.appendExchange('main', id, { content: 'made-up question' }, { content: 'answer' });
    await memory.addShared('team fact');
    await store.setJSON('config:keys', { a: 1 });
    await store.setJSON('slack/conv', { threads: {} });
    await store.setJSON('slack/conv', { threads: { b: 2 } });
    await store.setJSON('gone', 1);
    await store.delete('gone');
    assert.equal((await store.setJSON('config:keys', { a: 2 }, { onlyIfNew: true })).modified, false);
  };
  // Ids and times are new on every run, so they are blanked before comparing.
  const shape = text => text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'ID').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME');
  const list = db => [...db.rows].map(([name, row]) => shape(name + ' ' + JSON.stringify(row.data))).sort();
  const files = dir => readdirSync(dir).map(file => shape(file + ' ' + JSON.stringify(JSON.parse(readFileSync(join(dir, file), 'utf8')).data))).filter(line => !line.includes('encryption__check')).sort();
  const before = supabase(), after = supabase(), beforeVm = supabase(), afterVm = supabase(), a = folder(t), b = folder(t);
  await work(oldNetlify(before)); await work(wrap(after.raw, bare));
  await work(oldVm(beforeVm, a)); await work(wrap(oldVm(afterVm, b), bare));
  assert.ok(list(before).length > 3);
  assert.deepEqual(list(after), list(before));
  assert.deepEqual(list(afterVm), list(beforeVm));
  assert.deepEqual(files(b), files(a));
  assert.ok(!before.text().includes('a2z_sealed') && !after.text().includes('a2z_sealed') && !after.rows.has(CHECK_KEY));
  const disk = bytesIn(b);
  writeFileSync(join(b, 'x.json.' + crypto.randomUUID()), 'left as it is');
  assert.equal(convertLocalFiles(b, { env: bare, store: STORE_NAME }).total, 0);
  assert.ok(bytesIn(b).includes(disk.slice(0, 200)) && bytesIn(b).includes('left as it is'));
});

test('with no new setting a storage error during the extra check does not stop a write that would have worked', async () => {
  const inner = memoryAdapter();
  const store = wrap({ ...inner, getWithMetadata: async () => { throw new Error('down'); } }, bare);
  assert.equal((await store.setJSON('a/b', { n: 1 })).modified, true);
});

test('updated in either order, with chats going on at both sides at every step, no save is lost', async t => {
  for (const vmFirst of [true, false]) {
    const db = supabase(), dir = folder(t); let expected = 0;
    // Each side: the version before (null) or the new one with these settings.
    const use = async (netlify, vm) => {
      const stores = [netlify ? wrap(db.raw, netlify) : oldNetlify(db), vm ? wrap(oldVm(db, dir), vm) : oldVm(db, dir)];
      for (let i = 0; i < 3; i++) for (const store of stores) {
        await update(store, 'people/u-a/notes', () => ({ notes: [] }), data => { data.notes.push(++expected); });
        assert.equal((await stores[0].getWithMetadata('people/u-a/notes')).data.notes.length, expected);
        assert.equal((await stores[1].getWithMetadata('people/u-a/notes')).data.notes.length, expected);
      }
      // Both save at the same moment.
      await Promise.all(stores.map(store => update(store, 'people/u-a/notes', () => ({ notes: [] }), data => { data.notes.push('both'); })));
      expected += 2;
    };
    const order = (a, b) => vmFirst ? [b, a] : [a, b]; // which side is first
    await use(null, null);
    for (const [from, to] of [[null, bare], [bare, ready], [ready, on]]) { await use(...order(from, to)); await use(to, to); }
    await convertStore(db.raw, supabaseNames(db.raw), { env: on, store: STORE_NAME, apply: true, keepEtag: true });
    assert.ok(isSealed(db.rows.get('people/u-a/notes').data));
    // The switch off again, one side at a time, with the key still there.
    await use(...order(on, ready)); await use(ready, ready);
    const { notes } = (await wrap(db.raw, ready).getWithMetadata('people/u-a/notes')).data;
    assert.equal(notes.length, expected);
    // Only now, after making everything readable, may the version before come back.
    await convertStore(db.raw, supabaseNames(db.raw), { env: ready, store: STORE_NAME, apply: true, keepEtag: true });
    await use(null, null);
  }
});

test('writes that wait in the VM queue survive the update to the new version and the switch', async t => {
  const db = supabase(), dir = folder(t), before = oldVm(db, dir);
  await db.raw.setJSON('memory/main', { facts: [] });
  await before.getWithMetadata('memory/main');
  db.state.offline = true;
  await assert.rejects(before.setJSON('memory/main', { facts: ['queued by the old version'] }), /unavailable/);
  convertLocalFiles(dir, { env: on, store: STORE_NAME });
  db.state.offline = false;
  const after = wrap(oldVm(db, dir), on);
  await after.flush();
  assert.deepEqual((await after.getWithMetadata('memory/main')).data.facts, ['queued by the old version']);
});

test('a call on Netlify goes on through the update, the switch on and the switch off', async () => {
  const inner = memoryAdapter(), call = env => env ? sealedStore(inner, { store: 'a2z-voice', env, check: false }) : inner;
  await call(null).setJSON('session/c', { turns: [], expires: Date.now() + 600000 }, { onlyIfNew: true });
  let turn = 0;
  for (const env of [null, bare, ready, on, ready, on]) await voiceUpdate(call(env), 'session/c', session => ({ ...session, turns: [...session.turns, ++turn] }));
  assert.deepEqual((await call(on).getWithMetadata('session/c')).data.turns, [1, 2, 3, 4, 5, 6]);
});

test('moving old records while people keep saving: every save is kept, with and without kept version ids', async () => {
  for (const keepEtag of [true, false]) {
    const db = supabase(), live = wrap(db.raw, on), other = wrap(db.raw, ready);
    for (let i = 0; i < 12; i++) await db.raw.setJSON('thread/main/' + String(i).padStart(2, '0'), { saves: 0 });
    let moving = true; const saves = new Map();
    const person = async (store, offset) => {
      for (let i = offset; moving || i < 24; i++) {
        const name = 'thread/main/' + String(i % 12).padStart(2, '0');
        // A save that loses the race is told so (409), as today, and is not counted as saved.
        await update(store, name, () => ({ saves: 0 }), data => { data.saves++; }).then(() => saves.set(name, (saves.get(name) || 0) + 1), error => assert.equal(error.agentStatus, 409));
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    const people = [person(live, 0), person(other, 5)];
    for (let round = 0; round < 3; round++) await convertStore(db.raw, supabaseNames(db.raw), { env: on, store: STORE_NAME, apply: true, keepEtag });
    moving = false;
    await Promise.all(people);
    for (const [name, count] of saves) assert.equal((await live.getWithMetadata(name)).data.saves, count);
  }
});

test('openJarvisStore with no new setting still needs nothing but the old settings', async () => {
  const store = await openJarvisStore({ SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'k' });
  assert.deepEqual(['getWithMetadata', 'setJSON', 'delete'].map(name => typeof store[name]), ['function', 'function', 'function']);
});
