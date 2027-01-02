import assert from 'node:assert/strict';
import test from 'node:test';
import { bidsList, callsSummary, contactsSearch, coreEnabled, coreSalesShape, jobDetail, jobsSearch, recentMessages, revenueSummary,
  setCoreClientForTests, syncHealth, wonSalesForRange } from '../netlify/functions/lib/core-store.mjs';
import { containerSales, day, pipelineSales } from '../netlify/functions/lib/metrics.mjs';
import { report } from '../netlify/functions/lib/report.mjs';
import mcp from '../netlify/functions/mcp.mjs';

const WRITE = /\b(insert|update|delete|merge|upsert|create|alter|drop|truncate|grant|revoke|copy|call|lock|vacuum|refresh|nextval|setval|dead_letter|upsert_records|mark_missing|sync_begin|sync_finish)\b/i;

// A fake postgres.js client: records every statement and the transaction mode, answers from `respond`.
function fakeSql(respond = () => []) {
  const log = { modes: [], queries: [], outside: 0 };
  const tx = (strings, ...values) => {
    const text = strings.join('$?');
    log.queries.push({ text, values });
    return Promise.resolve(/statement_timeout/.test(text) ? [] : respond(text, values) ?? []);
  };
  const sql = () => { log.outside++; return Promise.resolve([]); };
  sql.begin = async (mode, fn) => { log.modes.push(mode); return fn(tx); };
  return { sql, log };
}

function assertReadOnly(log) {
  assert.ok(log.modes.length > 0, 'a transaction was opened');
  assert.ok(log.modes.every(mode => mode === 'read only'), 'every transaction is READ ONLY');
  assert.equal(log.outside, 0, 'no statement ran outside the read-only transaction');
  for (const { text } of log.queries) {
    assert.match(text.trim(), /^(select|set local statement_timeout)/i, text);
    assert.doesNotMatch(text, WRITE, text);
  }
  assert.match(log.queries[0].text, /set local statement_timeout/);
}
const lastQuery = log => log.queries.at(-1);

test('flag: core is on only with USE_CORE_STORAGE=true and a reader URL', () => {
  assert.equal(coreEnabled({}), false);
  assert.equal(coreEnabled({ USE_CORE_STORAGE: 'true' }), false);
  assert.equal(coreEnabled({ CORE_READER_DB_URL: 'postgres://x' }), false);
  assert.equal(coreEnabled({ USE_CORE_STORAGE: '1', CORE_READER_DB_URL: 'postgres://x' }), false);
  assert.equal(coreEnabled({ USE_CORE_STORAGE: ' TRUE ', CORE_READER_DB_URL: 'postgres://x' }), true);
});

test('core_jobs_search clamps the limit, escapes patterns and rejects bad input', async () => {
  const { sql, log } = fakeSql(() => [{ job_id: 'a' }]);
  assert.equal((await jobsSearch(sql, { limit: 999 })).limit, 50);
  assert.equal(lastQuery(log).values.at(-1), 50);
  assert.equal((await jobsSearch(sql, { limit: 0 })).limit, 1);
  assert.equal((await jobsSearch(sql, {})).limit, 20);
  const found = await jobsSearch(sql, { query: '50%_off\\', status: 'WON', kind: 'demo', limit: 5.9 });
  assert.equal(found.limit, 5);
  assert.deepEqual(found.jobs, [{ job_id: 'a' }]);
  const values = lastQuery(log).values;
  assert.ok(values.includes('%50\\%\\_off\\\\%'));
  assert.ok(values.includes('won') && values.includes('demo'));
  assert.match(lastQuery(log).text, /from core_api\.jobs/);
  await assert.rejects(jobsSearch(sql, { status: 'pending' }), RangeError);
  await assert.rejects(jobsSearch(sql, { kind: 'x' }), RangeError);
  await assert.rejects(jobsSearch(sql, { query: 'x'.repeat(201) }), RangeError);
  await assert.rejects(jobsSearch(sql, { limit: 'many' }), RangeError);
  await assert.rejects(jobsSearch(sql, { drop: 'table' }), /Unknown argument: drop/);
  assertReadOnly(log);
});

test('core_contacts_search needs a query and caps at 25', async () => {
  const { sql, log } = fakeSql();
  assert.equal((await contactsSearch(sql, { query: 'Acme', limit: 100 })).limit, 25);
  assert.equal(lastQuery(log).values.at(-1), 25);
  assert.match(lastQuery(log).text, /from core_api\.contacts/);
  await assert.rejects(contactsSearch(sql, {}), /at least 2 characters/);
  await assert.rejects(contactsSearch(sql, { query: 'a' }), RangeError);
  assertReadOnly(log);
});

test('core_recent_messages needs a contact or job, caps at 50 and trims snippets in SQL', async () => {
  const { sql, log } = fakeSql();
  await assert.rejects(recentMessages(sql, {}), /contactId or jobId/);
  await assert.rejects(recentMessages(sql, { jobId: "x' or 1=1 --" }), RangeError);
  const result = await recentMessages(sql, { jobId: 'opp_123', channel: 'sms', limit: 500 });
  assert.equal(result.limit, 50);
  assert.match(lastQuery(log).text, /left\(snippet, 300\)/);
  assert.match(lastQuery(log).text, /from core_api\.messages/);
  assert.ok(lastQuery(log).values.includes('opp_123'));
  await assert.rejects(recentMessages(sql, { contactId: 'c1', channel: 'fax' }), RangeError);
  assertReadOnly(log);
});

test('core_job_detail runs every read in one read-only transaction', async () => {
  const { sql, log } = fakeSql(text => /from core_api\.jobs/.test(text) ? [{ job_id: 'j1', name: 'Harbor Plaza' }]
    : /count\(distinct work_date\)/.test(text) ? [{ days: 2, entries: 3, hours_worked: 16 }]
    : /from core\.invoices/.test(text) ? [{ count: 1, total: 5000, balance_due: 0 }] : [{ x: 1 }]);
  const detail = await jobDetail(sql, { jobId: 'j1' });
  assert.equal(detail.found, true);
  assert.equal(detail.job.name, 'Harbor Plaza');
  assert.deepEqual(detail.crew.days, 2);
  assert.equal(detail.invoices.total, 5000);
  assert.equal(log.modes.length, 1);
  assert.ok(log.queries.every(q => !q.values.length || q.values.every(v => v === 'j1')));
  assertReadOnly(log);
  const missing = fakeSql(() => []);
  assert.deepEqual(await jobDetail(missing.sql, { jobId: 'nope' }), { found: false, jobId: 'nope' });
  await assert.rejects(jobDetail(missing.sql, {}), RangeError);
});

test('core_revenue_summary defaults to 12 months and totals by kind', async () => {
  const { sql, log } = fakeSql(() => [
    { month: '2026-10', kind: 'demo', jobs: 2, revenue: 1000.1 }, { month: '2026-11', kind: 'demo', jobs: 1, revenue: 500.2 },
    { month: '2026-11', kind: 'labor', jobs: 3, revenue: 300 }]);
  const result = await revenueSummary(sql, {}, new Date('2026-11-20T12:00:00Z'));
  assert.equal(result.fromMonth, '2025-12');
  assert.equal(result.toMonth, '2026-11');
  assert.deepEqual(lastQuery(log).values.slice(0, 2), ['2025-12-01', '2026-11-01']);
  assert.deepEqual(result.byKind.demo, { jobs: 3, revenue: 1500.3 });
  assert.deepEqual(result.total, { jobs: 6, revenue: 1800.3 });
  assert.match(lastQuery(log).text, /from core_api\.won_revenue_by_month/);
  await assert.rejects(revenueSummary(sql, { fromMonth: '2026-13' }), RangeError);
  await assert.rejects(revenueSummary(sql, { fromMonth: '2026-11', toMonth: '2026-01' }), RangeError);
  await assert.rejects(revenueSummary(sql, { fromMonth: '2010-01', toMonth: '2026-01' }), /60 months/);
  assertReadOnly(log);
});

test('core_calls_summary, core_bids_list and core_sync_health clamp and stay read only', async () => {
  const { sql, log } = fakeSql(text => /count\(\*\)::int as calls/.test(text) ? [{ calls: 4 }]
    : /from core_api\.sync_health/.test(text) ? [{ source: 'ghl', last_status: 'ok', consecutive_failures: 0 }] : []);
  const calls = await callsSummary(sql, { days: 365, limit: 99 });
  assert.equal(calls.days, 90);
  assert.equal(calls.totals.calls, 4);
  assert.equal(lastQuery(log).values.at(-1), 25);
  await assert.rejects(callsSummary(sql, { days: 'week' }), RangeError);
  const bids = await bidsList(sql, { status: 'new', dueFrom: '2026-11-01', dueTo: '2026-11-30', limit: 80 });
  assert.equal(bids.limit, 50);
  assert.match(lastQuery(log).text, /from core_api\.bids/);
  await assert.rejects(bidsList(sql, { dueFrom: '2026-02-30' }), RangeError);
  await assert.rejects(bidsList(sql, { status: 'open' }), RangeError);
  const health = await syncHealth(sql, {});
  assert.equal(health.healthy, false);
  assert.deepEqual(health.missingSources, ['dispatch', 'twilio', 'ledger']);
  assert.deepEqual(health.staleSources, ['ghl']);
  await assert.rejects(syncHealth(sql, { x: 1 }), RangeError);
  assertReadOnly(log);
});

test('sync health requires successful, recent runs for every scheduled source', async () => {
  const now = new Date('2026-12-28T12:00:00Z');
  const rows = ['ghl', 'dispatch', 'twilio', 'ledger'].map(source => ({ source, last_status: 'ok',
    consecutive_failures: 0, last_success_at: '2026-12-28T11:30:00Z' }));
  const { sql, log } = fakeSql(() => rows);
  assert.equal((await syncHealth(sql, {}, now)).healthy, true);
  rows[0].last_success_at = '2026-12-28T10:29:59Z';
  rows[1].last_success_at = '2026-12-28T12:00:01Z';
  rows[2].last_success_at = 'invalid';
  rows[3].last_success_at = '2026-12-28T09:00:00Z';
  const stale = await syncHealth(sql, {}, now);
  assert.equal(stale.healthy, false);
  assert.deepEqual(stale.staleSources, ['ghl', 'dispatch', 'twilio']);
  rows[3].last_status = 'partial';
  assert.equal((await syncHealth(sql, {}, now)).healthy, false);
  assert.deepEqual((await syncHealth(fakeSql().sql, {}, now)).missingSources, ['ghl', 'dispatch', 'twilio', 'ledger']);
  assertReadOnly(log);
});

// ---------- report source swap ----------
const today = '2026-11-20';
const now = new Date('2026-11-20T20:00:00Z');
const pipelines = [{ id: 'F8i8hB7E5xHrJbJUXFr4', name: 'Containers' }, { id: 'main', name: 'Demolition' }, { id: 'lab', name: 'Labor' }, { id: 'multi', name: 'Multiple GCs Bidding' }];
// GHL-shaped won opportunities (what wonSales returns), including undated, out-of-range and unknown-pipeline rows.
const ghlRows = [
  { id: '1', name: 'Roll off', pipelineId: 'F8i8hB7E5xHrJbJUXFr4', status: 'won', at: '2026-11-20T18:00:00.000Z', value: 400 },
  { id: '2', name: 'Harbor', pipelineId: 'main', status: 'won', at: '2026-11-03T17:00:00.000Z', value: 1500 },
  { id: '3', name: 'Old job', pipelineId: 'main', status: 'won', at: '2026-10-02T17:00:00.000Z', value: 900 },
  { id: '4', name: 'Crew', pipelineId: 'lab', status: 'won', at: '2026-11-19T17:00:00.000Z', value: 700 },
  { id: '5', name: null, pipelineId: 'lab', status: 'won', at: '2026-11-18T17:00:00.000Z', value: null },
  { id: '6', name: 'No date', pipelineId: 'main', status: 'won', at: null, value: 300 },
  { id: '7', name: 'Ghost', pipelineId: 'gone', status: 'won', at: '2026-01-05T17:00:00.000Z', value: 50 },
  { id: '8', name: 'Loose', pipelineId: null, status: 'won', at: null, value: 10 },
  { id: '9', name: 'GC', pipelineId: 'multi', status: 'won', at: '2026-11-04T17:00:00.000Z', value: 99 },
  { id: '10', name: 'Pacific edge', pipelineId: 'main', status: 'won', at: '2026-11-01T07:30:00.000Z', value: 20 },
];

// Answers the three report queries the way Postgres would over ghlRows.
function coreResponder(rows = ghlRows) {
  return (text, values) => {
    if (/from core\.pipelines/.test(text)) return pipelines.map(p => ({ id: p.id, name: p.name }));
    if (/group by pipeline_source_id/.test(text)) {
      const groups = new Map();
      for (const r of rows) {
        const g = groups.get(r.pipelineId) || { pipeline_id: r.pipelineId, undated: 0, last_at: null };
        if (!r.at) g.undated++; else if (!g.last_at || r.at > g.last_at.toISOString()) g.last_at = new Date(r.at);
        groups.set(r.pipelineId, g);
      }
      return [...groups.values()];
    }
    if (/from core\.jobs j/.test(text)) {
      const [from, to] = values;
      return rows.filter(r => r.at && day(r.at) >= from && day(r.at) <= to)
        .map(r => ({ id: r.id, name: r.name, pipeline_id: r.pipelineId, at: new Date(r.at), value: r.value }));
    }
    throw new Error('unexpected query ' + text);
  };
}

test('core won sales give the same pipeline, labor and container figures as the full GoHighLevel list', async () => {
  const ranges = [{ from: '2026-11-01', to: today }, { from: today, to: today }, { from: '2026-01-01', to: today }, { from: '2025-01-01', to: '2025-12-31' }, { from: '2026-10-01', to: '2026-10-31' }];
  for (const range of ranges) {
    const { sql, log } = fakeSql(coreResponder());
    const core = await wonSalesForRange(sql, range);
    assertReadOnly(log);
    const full = { pipelines, opportunities: ghlRows };
    const exclude = ['multi'];
    assert.deepEqual(pipelineSales(core, range, 'F8i8hB7E5xHrJbJUXFr4', exclude), pipelineSales(full, range, 'F8i8hB7E5xHrJbJUXFr4', exclude), JSON.stringify(range));
    const containers = data => containerSales(data.opportunities.filter(r => r.pipelineId === 'F8i8hB7E5xHrJbJUXFr4'), range);
    assert.deepEqual(containers(core), containers(full));
    // Egress: only in-range rows come back as rows.
    assert.ok(core.core.wonInRange <= ghlRows.length);
  }
  await assert.rejects(wonSalesForRange(fakeSql().sql, { from: 'x', to: today }), RangeError);
});

test('core won sales refuse to truncate an oversized range', async () => {
  const { sql } = fakeSql(text => /from core\.jobs j/.test(text) ? { length: 20001, map: () => [] } : []);
  await assert.rejects(wonSalesForRange(sql, { from: '2026-01-01', to: today }), /more than 20000/);
});

test('coreSalesShape keeps the GHL row shape', () => {
  const shape = coreSalesShape({ pipelines: [{ id: 'p', name: ' P ' }], groups: [], range: { from: today, to: today },
    rows: [{ id: 'a', name: 'A', pipeline_id: 'p', at: new Date('2026-11-20T18:00:00Z'), value: 5 }] });
  assert.deepEqual(shape.pipelines, [{ id: 'p', name: 'P' }]);
  assert.deepEqual(shape.opportunities, [{ id: 'a', name: 'A', pipelineId: 'p', status: 'won', at: '2026-11-20T18:00:00.000Z', value: 5 }]);
});

const ghlEnv = { GHL_PIT_TOKEN: 'ghl-example-token' };
const coreUrl = 'postgres://jarvis_reader.example:placeholder@pooler.example:6543/postgres';

function mockGhl(t) {
  return t.mock.method(globalThis, 'fetch', async raw => {
    const url = new URL(raw);
    if (url.hostname !== 'services.leadconnectorhq.com') throw new Error('Unexpected host ' + url.hostname);
    if (url.pathname === '/opportunities/pipelines') return Response.json({ pipelines });
    return Response.json({ opportunities: ghlRows.map(r => ({ id: r.id, name: r.name, pipelineId: r.pipelineId, status: r.status, lastStatusChangeAt: r.at, monetaryValue: r.value })), meta: { total: ghlRows.length } });
  });
}

test('report: flag on reads won sales from core with no GoHighLevel call and the same KPI shape', async t => {
  t.after(() => setCoreClientForTests(null));
  const fetch = mockGhl(t);
  const legacy = await report({ preset: 'ytd' }, { ...ghlEnv }, now);
  const legacyMtd = await report({}, { ...ghlEnv }, now);
  const ghlCalls = fetch.mock.callCount();
  assert.ok(ghlCalls >= 2);
  assert.equal(legacy.kpis.labor.amount, 700);
  assert.ok(legacy.kpis.pipelines.length >= 2 && legacy.kpis.containers.count === 1);
  assert.ok(legacy.kpis.pipelines.some(p => p.missingDate > 0), 'undated rows are exercised');

  const { sql, log } = fakeSql(coreResponder());
  setCoreClientForTests(sql, coreUrl);
  const env = { ...ghlEnv, USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: coreUrl };
  const core = await report({ preset: 'ytd' }, env, now);
  const coreMtd = await report({}, env, now);
  assert.equal(fetch.mock.callCount(), ghlCalls, 'no GoHighLevel call with the flag on');
  assertReadOnly(log);
  for (const key of ['labor', 'containers', 'pipelines']) {
    assert.deepEqual(core.kpis[key], legacy.kpis[key], key);
    assert.deepEqual(coreMtd.kpis[key], legacyMtd.kpis[key], key + ' mtd');
  }
  assert.equal(core.system.sources.ghl.status, 'ok');
  // MTD is read once (shared by the source read and the report), YTD once, and the 90-day to-do list once.
  assert.equal(log.modes.length, 3);
  await report({}, env, now);
  assert.equal(log.modes.length, 3, 'cached for the report window');
});

test('report: a core failure is reported and never falls back to GoHighLevel', async t => {
  t.after(() => setCoreClientForTests(null));
  const fetch = mockGhl(t);
  const sql = () => Promise.reject(new Error('outside'));
  sql.begin = async () => { throw Object.assign(new Error('connection refused to secret-host'), { code: 'ECONNREFUSED' }); };
  setCoreClientForTests(sql, coreUrl);
  // Same settings now share a cache entry across env objects, so mark this one as its own configuration.
  const result = await report({}, { ...ghlEnv, USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: coreUrl, TEST_CASE: 'core-failure' }, now);
  assert.equal(result.system.sources.ghl.status, 'error');
  assert.equal(result.system.sources.ghl.detail, 'Core storage unavailable');
  assert.equal(result.kpis.labor, null);
  assert.equal(fetch.mock.callCount(), 0);
});

test('report: flag off keeps the GoHighLevel pull even when a reader URL is set', async t => {
  t.after(() => setCoreClientForTests(null));
  const fetch = mockGhl(t);
  const { sql, log } = fakeSql(coreResponder());
  setCoreClientForTests(sql, coreUrl);
  const result = await report({}, { ...ghlEnv, USE_CORE_STORAGE: 'false', CORE_READER_DB_URL: coreUrl }, now);
  assert.ok(fetch.mock.callCount() >= 2);
  assert.equal(log.modes.length, 0);
  assert.equal(result.system.sources.ghl.status, 'ok');
});

// ---------- MCP registration ----------
const key = 'mcp-client-key-at-least-sixteen';
const rpc = (env, method, params) => mcp(new Request('https://ops.example/mcp', {
  method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
}), { env }).then(r => r.json());

test('MCP lists core tools only when the flag and reader URL are set, and maps errors', async t => {
  t.after(() => setCoreClientForTests(null));
  const off = await rpc({ MCP_KEY: key, CORE_READER_DB_URL: coreUrl }, 'tools/list');
  assert.ok(!off.result.tools.some(tool => tool.name.startsWith('core_')));
  const blocked = await rpc({ MCP_KEY: key, CORE_READER_DB_URL: coreUrl }, 'tools/call', { name: 'core_jobs_search', arguments: {} });
  assert.equal(blocked.error.message, 'Unknown tool');

  const { sql, log } = fakeSql(() => [{ job_id: 'j1' }]);
  setCoreClientForTests(sql, coreUrl);
  const env = { MCP_KEY: key, USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: coreUrl };
  const names = (await rpc(env, 'tools/list')).result.tools.map(tool => tool.name).filter(n => n.startsWith('core_'));
  assert.deepEqual(names, ['core_jobs_search', 'core_job_detail', 'core_revenue_summary', 'core_contacts_search', 'core_recent_messages',
    'core_calls_summary', 'core_bids_list', 'core_bid_triage', 'core_sync_health']);
  const call = await rpc(env, 'tools/call', { name: 'core_jobs_search', arguments: { query: 'harbor', limit: 999 } });
  assert.equal(call.result.structuredContent.limit, 50);
  const bad = await rpc(env, 'tools/call', { name: 'core_jobs_search', arguments: { status: 'nope' } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /status must be one of/);
  assertReadOnly(log);

  const broken = () => Promise.reject(new Error('x'));
  broken.begin = async () => { throw new Error('password authentication failed for user jarvis_reader'); };
  setCoreClientForTests(broken, coreUrl);
  t.mock.method(console, 'warn', () => {});
  const failed = await rpc(env, 'tools/call', { name: 'core_sync_health', arguments: {} });
  assert.equal(failed.result.content[0].text, 'Core storage unavailable');
});
