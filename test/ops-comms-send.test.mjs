// Donut Ops: dispatch and estimating audit fixes, ops_change_orders, Slack and conversation reads, and the guarded write tools.
// Every upstream is faked. No live send ever runs. Fixtures are sanitized: no real people, numbers or keys.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import mcp from '../netlify/functions/mcp.mjs';
import { actions, ROLES, SCOPES } from '../netlify/functions/lib/actions.mjs';
import { setCoreClientForTests } from '../netlify/functions/lib/core-store.mjs';
import { mapBids, mapChangeOrders, mapDispatchJobs } from '../netlify/functions/lib/ops-read.mjs';
import { callOutcome, mapEvent, opsConversations, opsSlackFeed, slackAllowlist } from '../netlify/functions/lib/ops-comms.mjs';
import { smsSend, tenDigits } from '../netlify/functions/lib/ops-send.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const KEY = 'main-mcp-key-at-least-sixteen';
const T = { view: 'viewer-token-0123456789abcd', disp: 'dispatcher-token-0123456789ab', est: 'estimator-token-0123456789abc',
  adm: 'admin-token-0123456789abcdef', old: 'legacy-token-0123456789abcdef', comms: 'comms-token-0123456789abcdef' };
const user = (id, role, ghlUserId) => ({ id, display: id.toUpperCase() + ' (sample)', role, ghlUserId });
const tokens = [
  { name: 'v', sha256: sha(T.view), user: user('vera', 'viewer', 'ghl-v') },
  { name: 'd', sha256: sha(T.disp), user: user('dan', 'dispatcher', 'ghl-d') },
  { name: 'e', sha256: sha(T.est), user: user('eli', 'estimator', 'ghl-e') },
  { name: 'a', sha256: sha(T.adm), user: user('ada', 'admin', 'ghl-a') },
  { name: 'reports', sha256: sha(T.old), scopes: ['report:read'] },
  { name: 'c', sha256: sha(T.comms), user: user('cy', 'comms', 'ghl-c') },
];
const baseEnv = { MCP_KEY: KEY, DATA_MODE: 'sample', MCP_TOKENS: JSON.stringify(tokens) };
const NOON = Date.parse('2026-12-17T20:00:00Z'); // 12:00 Pacific
const NIGHT = Date.parse('2026-12-18T07:00:00Z'); // 23:00 Pacific
const commsEnv = { ...baseEnv, GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123', SLACK_BOT_TOKEN: 'xoxb-sample-token', A2Z_SLACK_CHANNELS: 'C0AAAAAAAA:ops,C0BBBBBBBB:dispatch' };
const sendEnv = { ...commsEnv, MCP_SEND: 'on' };

const call = async (token, name, args = {}, { env = baseEnv, fetchImpl = async () => { throw new Error('no network'); }, now = NOON, openStore, audit = () => {} } = {}) => {
  const response = await mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), { env, fetchImpl, openStore, audit, now: () => now });
  return (await response.json());
};
const list = async (token, env) => {
  const response = await mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), { env, fetchImpl: async () => { throw new Error('no network'); } });
  return (await response.json()).result.tools.map(tool => tool.name);
};
const fakeStore = () => {
  const data = new Map();
  let n = 0;
  return {
    data,
    async getWithMetadata(key) { return data.has(key) ? { data: data.get(key).data, etag: data.get(key).etag } : null; },
    async setJSON(key, value, condition = {}) {
      const have = data.get(key);
      if (condition.onlyIfNew && have) return { modified: false };
      if (condition.onlyIfMatch && have?.etag !== condition.onlyIfMatch) return { modified: false };
      data.set(key, { data: value, etag: 'e' + ++n });
      return { modified: true, etag: 'e' + n };
    },
    async delete(key) { data.delete(key); },
  };
};

// ---------------- scopes and roles ----------------
test('new scopes: sms for every role, slack write for every role but viewer, no forbidden scopes; old keys and tokens still work', async () => {
  assert.deepEqual(Object.keys(ROLES), ['viewer', 'dispatcher', 'estimator', 'comms', 'admin']);
  for (const scope of ['ops:slack:read', 'ops:conv:read', 'ops:slack:write', 'ops:sms:write']) assert.ok(SCOPES.includes(scope));
  for (const role of Object.keys(ROLES)) assert.ok(ROLES[role].includes('ops:sms:write'), role + ' holds ops:sms:write');
  assert.ok(!ROLES.viewer.includes('ops:slack:write'));
  for (const role of ['dispatcher', 'estimator', 'comms', 'admin']) assert.ok(ROLES[role].includes('ops:slack:write'), role + ' holds ops:slack:write');
  for (const role of ['viewer', 'dispatcher', 'estimator', 'comms']) {
    for (const scope of ['mail:read', 'mail:draft', 'desk:write']) assert.ok(!ROLES[role].includes(scope), role + ' must not hold ' + scope);
  }
  for (const role of ['viewer', 'dispatcher', 'estimator']) for (const scope of ['ops:slack:read', 'ops:conv:read']) assert.ok(!ROLES[role].includes(scope), role + ' must not hold ' + scope);
  assert.deepEqual(ROLES.viewer, ['report:read', 'ops:read', 'ops:sms:write', 'memory:read']);
  assert.deepEqual(ROLES.dispatcher, ['report:read', 'core:read', 'ops:read', 'ops:slack:write', 'ops:sms:write', 'ops:dispatch:write', 'ops:contract:read', 'memory:read', 'ops:contacts:read', 'ops:tasks:read', 'ops:tasks:write', 'ops:call:write']);
  assert.deepEqual(ROLES.estimator, ['report:read', 'core:read', 'desk:read', 'ops:read', 'ops:slack:write', 'ops:sms:write', 'ops:contract:read', 'memory:read', 'ops:contacts:read', 'ops:tasks:read', 'ops:tasks:write', 'ops:call:write']);
  assert.deepEqual(ROLES.comms, ['ops:read', 'ops:slack:read', 'ops:conv:read', 'ops:slack:write', 'ops:sms:write', 'memory:read', 'ops:contacts:read', 'ops:tasks:read', 'ops:tasks:write', 'ops:call:write', 'ops:conv:write']);
  assert.deepEqual(ROLES.admin, SCOPES);
  assert.deepEqual(await list(T.old, sendEnv), ['a2z_operating_report', 'metric_history', 'whoami']);
  assert.ok((await list(KEY, baseEnv)).includes('whoami'));
  assert.ok((await list(T.adm, baseEnv)).includes('whoami'));
});

test('read tools: hidden without their scope and source; shown to a token with the explicit scope', async () => {
  for (const token of [T.view, T.disp, T.est, T.old]) {
    const names = await list(token, sendEnv);
    for (const name of ['ops_slack_feed', 'ops_conversations', 'ops_conversation_lines']) assert.ok(!names.includes(name), name + ' for ' + token.slice(0, 5));
  }
  assert.ok(!(await list(T.old, sendEnv)).some(name => /^(slack_|sms_)/.test(name)), 'an explicit report-only token sends nothing');
  const viewer = await list(T.view, sendEnv);
  assert.ok(viewer.includes('sms_send') && !viewer.includes('slack_post') && !viewer.includes('slack_reply'));
  for (const token of [T.disp, T.est]) for (const name of ['sms_send', 'slack_post', 'slack_reply']) assert.ok((await list(token, sendEnv)).includes(name), name);
  const comms = await list(T.comms, sendEnv);
  for (const name of ['ops_slack_feed', 'ops_conversations', 'ops_conversation_lines', 'sms_send', 'slack_post']) assert.ok(comms.includes(name), name);
  const adminOff = await list(T.adm, commsEnv);
  assert.ok(adminOff.includes('ops_slack_feed'));
  for (const name of ['slack_post', 'slack_reply', 'sms_send']) assert.ok(!adminOff.includes(name), name + ' hidden while MCP_SEND is off');
  for (const token of [T.view, T.comms]) assert.ok(!(await list(token, commsEnv)).includes('sms_send'), 'hidden while MCP_SEND is off');
  const adminOn = await list(T.adm, sendEnv);
  for (const name of ['slack_post', 'slack_reply', 'sms_send']) assert.ok(adminOn.includes(name), name);
  assert.ok(!(await list(T.adm, baseEnv)).some(name => /^(ops_slack|ops_conv|slack_|sms_)/.test(name)), 'hidden when nothing is configured');
});

test('write tool definitions: own scope, readOnlyHint false, destructiveHint false', () => {
  const want = { slack_post: 'ops:slack:write', slack_reply: 'ops:slack:write', sms_send: 'ops:sms:write' };
  for (const [name, scope] of Object.entries(want)) {
    const entry = actions.find(item => item.name === name);
    assert.equal(entry.scope, scope); assert.equal(entry.risk, 'write');
    assert.equal(entry.annotations.readOnlyHint, false); assert.equal(entry.annotations.destructiveHint, false);
    assert.equal(entry.inputSchema.additionalProperties, false);
  }
  assert.deepEqual(actions.find(item => item.name === 'sms_send').inputSchema.required, ['to', 'body', 'idempotencyKey']);
  assert.deepEqual(actions.find(item => item.name === 'slack_reply').inputSchema.required, ['channel', 'thread_ts', 'text']);
});

// ---------------- part 1: dispatch and estimating fixes ----------------
test('dispatch stage: negations and unknown status are not forced; they are listed as unmapped', () => {
  const jobs = [
    { jobId: 'a', jobName: 'A (sample)', reportDate: '2026-12-17', status: 'Not started' },
    { jobId: 'b', jobName: 'B (sample)', reportDate: '2026-12-17', status: 'Incomplete' },
    { jobId: 'c', jobName: 'C (sample)', reportDate: '2026-12-17', status: 'On hold' },
    { jobId: 'd', jobName: 'D (sample)', reportDate: '2026-12-17', status: 'In progress' },
    { jobId: 'e', jobName: 'E (sample)', reportDate: '2026-12-17' },
    { jobId: 'f', jobName: 'F (sample)', reportDate: '2026-12-17', status: 'Completed' },
    { jobId: 'g', jobName: 'G (sample)', reportDate: '2026-12-17', status: 'Scheduled' },
  ];
  const out = mapDispatchJobs({ version: 1, jobs }, '2026-12-17');
  assert.deepEqual(out.jobs.map(job => [job.id, job.stage]), [['d', 2], ['e', 0], ['f', 3], ['g', 0]]);
  assert.deepEqual(out.unmapped, [{ id: 'a', status: 'Not started' }, { id: 'b', status: 'Incomplete' }, { id: 'c', status: 'On hold' }]);
  assert.ok(out.jobs.every(job => job.site === null));
});

test('estimating stages follow the Desk: Generated Proposal is Review; change orders are not bids', () => {
  const rows = [
    { job_id: 'p1', name: 'P1 (sample)', stage: 'Proposal In Progress', monetary_value: 10 },
    { job_id: 'p2', name: 'P2 (sample)', stage: 'Generated Proposal', monetary_value: 20 },
    { job_id: 'p3', name: 'P3 (sample)', stage: 'Proposal Sent', monetary_value: 30 },
    { job_id: 'p4', name: 'P4 (sample)', stage: 'New Lead', monetary_value: 0 },
    { job_id: 'p5', name: 'P5 (sample)', stage: 'In Negotiation', monetary_value: 40 },
    { job_id: 'c1', name: 'CO (sample)', kind: 'change_order', stage: 'CO Sent', monetary_value: 50 },
  ];
  const { bids, unmapped } = mapBids(rows, null);
  assert.deepEqual(bids.map(bid => [bid.id, bid.stage]), [['p1', 1], ['p2', 2], ['p3', 3], ['p4', 0]]);
  assert.deepEqual(unmapped, [{ id: 'p5', stage: 'In Negotiation' }]);
  assert.equal(bids[3].value, null);
  assert.ok(bids.every(bid => bid.takeoff === null && bid.proposal === null && bid.owner === null));
});

// ---------------- part 1: ops_change_orders ----------------
const coUrl = 'postgres://reader.example:x@pooler.example:6543/postgres';
const coEnv = { ...baseEnv, GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123', USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: coUrl };
const coRows = [
  { job_id: 'co1', name: 'CO 1 (sample)', stage: 'CO Sent', status: 'open', monetary_value: 4200.5, assigned_to: 'u1', created_at: '2026-12-10T18:00:00Z', parent_job_id: 'job1', parent_name: 'Job One (sample)' },
  { job_id: 'co2', name: 'CO 2 (sample)', stage: null, status: 'open', monetary_value: 0, assigned_to: null, created_at: null, parent_job_id: null, parent_name: null },
];
function fakeCoreCo(rows, { fail = false } = {}) {
  const queries = [];
  const tx = (strings, ...values) => {
    const textQuery = strings.join('$?');
    queries.push({ text: textQuery, values });
    if (/statement_timeout/.test(textQuery)) return Promise.resolve([]);
    if (/sync_health/.test(textQuery)) return Promise.resolve([{ source: 'ghl', last_status: 'ok', consecutive_failures: 0, last_success_at: '2026-12-17T20:00:00Z' }]);
    return fail ? Promise.reject(new Error('db password=secret host=pooler')) : Promise.resolve(rows);
  };
  const sql = () => Promise.resolve([]);
  sql.begin = async (mode, fn) => fn(tx);
  return { sql, queries };
}
const usersFetch = async () => Response.json({ users: [{ id: 'u1', name: 'Dana (sample)' }] });

test('ops_change_orders: shape, null stays null, job filter, read only', async t => {
  t.after(() => setCoreClientForTests(null));
  const { sql, queries } = fakeCoreCo(coRows);
  setCoreClientForTests(sql, coUrl);
  const body = await call(T.est, 'ops_change_orders', {}, { env: coEnv, fetchImpl: usersFetch });
  const data = body.result.structuredContent;
  assert.deepEqual(data.orders, [
    { id: 'co1', jobId: 'job1', jobName: 'Job One (sample)', status: 'CO Sent', amount: 4200.5, requestedAt: '2026-12-10T18:00:00.000Z', owner: 'Dana (sample)' },
    { id: 'co2', jobId: null, jobName: null, status: null, amount: null, requestedAt: null, owner: null },
  ]);
  assert.equal(data.source, 'core-jobs'); assert.equal(data.ownersResolved, true); assert.equal(data.truncated, false);
  await call(T.est, 'ops_change_orders', { jobId: 'job1' }, { env: coEnv, fetchImpl: usersFetch });
  assert.ok(queries.some(query => query.values.includes('job1')), 'job filter is a bound parameter');
  assert.ok(queries.every(query => /^\s*(select|set local)/i.test(query.text)));
  assert.deepEqual(mapChangeOrders([{ job_id: 'x', monetary_value: 'abc' }], null)[0].amount, null);
  const bad = await call(T.est, 'ops_change_orders', { jobId: '' }, { env: coEnv, fetchImpl: usersFetch });
  assert.equal(bad.result.isError, true);
});

test('ops_change_orders: failure is an error with no database detail; scope ops:read is required', async t => {
  t.after(() => setCoreClientForTests(null));
  setCoreClientForTests(fakeCoreCo([], { fail: true }).sql, coUrl);
  const body = await call(T.adm, 'ops_change_orders', {}, { env: coEnv, fetchImpl: usersFetch });
  assert.equal(body.result.isError, true);
  assert.ok(!/password|pooler|secret/i.test(JSON.stringify(body)));
  assert.ok(!(await list(T.old, coEnv)).includes('ops_change_orders'));
  assert.equal((await call(T.old, 'ops_change_orders', {}, { env: coEnv })).error.message, 'Unknown tool');
  assert.ok((await list(T.view, coEnv)).includes('ops_change_orders'));
  assert.equal(actions.find(item => item.name === 'ops_change_orders').scope, 'ops:read');
});

// ---------------- part 2: Slack feed ----------------
const slackFetch = (history, { fail } = {}) => async url => {
  const target = new URL(url);
  if (fail) return new Response('x', { status: 500 });
  if (target.pathname.endsWith('/conversations.history')) return Response.json({ ok: true, messages: history[target.searchParams.get('channel')] || [] });
  if (target.pathname.endsWith('/users.info')) return Response.json({ ok: true, user: { id: target.searchParams.get('user'), profile: { display_name: 'Person ' + target.searchParams.get('user') } } });
  throw new Error('unexpected ' + target.pathname);
};
const history = { C0AAAAAAAA: [
  { ts: '1797537600.000100', user: 'UAAA111', text: 'Crew ready' },
  { ts: '1797537500.000100', user: 'UBBB222', text: 'Hey <@UME0001> look at this' },
  { ts: '1797537400.000100', bot_profile: { name: 'Alert Bot' }, text: 'Disk 91%' },
  { ts: 'not-a-time', user: 'UAAA111', text: 'odd' },
] };

test('ops_slack_feed: shape, mention for the signed-in person, unread stays null, allowlist enforced', async () => {
  const out = await opsSlackFeed({ limit: 10 }, commsEnv, { fetchImpl: slackFetch(history), now: NOON, user: { slackUserId: 'UME0001' } });
  assert.equal(out.source, 'slack-api'); assert.equal(out.stale, false); assert.equal(out.mentionsResolved, true);
  const byId = Object.fromEntries(out.items.map(item => [item.id, item]));
  assert.equal(byId['C0AAAAAAAA:1797537500.000100'].kind, 'mention');
  assert.equal(byId['C0AAAAAAAA:1797537600.000100'].kind, 'msg');
  assert.equal(byId['C0AAAAAAAA:1797537600.000100'].by, 'Person UAAA111');
  assert.equal(byId['C0AAAAAAAA:1797537400.000100'].by, 'Alert Bot');
  assert.equal(byId['C0AAAAAAAA:not-a-time'].ts, null);
  assert.ok(out.items.every(item => item.unread === null && item.channel === 'ops'));
  const noMe = await opsSlackFeed({}, commsEnv, { fetchImpl: slackFetch(history), now: NOON, user: {} });
  assert.equal(noMe.mentionsResolved, false); assert.ok(noMe.items.every(item => item.kind === 'msg'));
  await assert.rejects(opsSlackFeed({ channels: ['C0ZZZZZZZZ'] }, commsEnv, { fetchImpl: slackFetch(history) }), /allowlist/);
  await assert.rejects(opsSlackFeed({ channels: ['ops,dispatch'] }, commsEnv, { fetchImpl: slackFetch(history) }), /one channel/);
});

test('ops_slack_feed: upstream failure is an error; through MCP it needs ops:slack:read', async () => {
  const body = await call(T.adm, 'ops_slack_feed', {}, { env: commsEnv, fetchImpl: slackFetch(history, { fail: true }) });
  assert.equal(body.result.isError, true);
  assert.ok(!/xoxb|slack\.com/i.test(JSON.stringify(body)));
  const bad = await call(T.adm, 'ops_slack_feed', { limit: 500 }, { env: commsEnv, fetchImpl: slackFetch(history) });
  assert.equal(bad.result.isError, true);
  assert.equal((await call(T.view, 'ops_slack_feed', {}, { env: commsEnv })).error.message, 'Unknown tool');
  const ok = await call(T.comms, 'ops_slack_feed', { limit: 5 }, { env: commsEnv, fetchImpl: slackFetch(history) });
  assert.ok(Array.isArray(ok.result.structuredContent.items));
});

// ---------------- part 2: conversations ----------------
const ghlConv = ({ failMessages = false } = {}) => async url => {
  const target = new URL(url);
  if (target.pathname === '/conversations/search') return Response.json({ conversations: [
    { id: 'cv1', fullName: 'Pat Sample', phone: '+15552345678', unreadCount: 2 },
    { id: 'cv2', contactName: null, phone: null },
  ] });
  if (target.pathname === '/conversations/cv1/messages') return failMessages ? new Response('x', { status: 502 }) : Response.json({ messages: { messages: [
    { messageType: 'TYPE_SMS', direction: 'inbound', status: 'delivered', body: 'Is the crew coming?', id: 'm1', dateAdded: '2026-12-17T18:00:00Z', to: '+15559876543' },
    { type: 'TYPE_CALL', direction: 'outbound', status: 'completed', meta: { call: { duration: 42 } }, dateAdded: '2026-12-17T17:00:00Z', from: '+15559876543' },
    { type: 'TYPE_EMAIL', direction: 'inbound', body: 'skip me', dateAdded: '2026-12-17T16:00:00Z' },
    { messageType: 'TYPE_SMS', direction: 'outbound', body: '', dateAdded: 'bad' },
  ] } });
  if (target.pathname === '/conversations/cv2/messages') return Response.json({ messages: [] });
  if (target.pathname.startsWith('/phone-system/numbers/location/')) return Response.json({ numbers: [{ phoneNumber: '+15559876543', friendlyName: 'Main (sample)' }, { phoneNumber: '+15550001111' }, { friendlyName: 'no number' }] });
  throw new Error('unexpected ' + target.pathname);
};

test('ops_conversations and lines: shape, null stays null, email skipped', async () => {
  const body = await call(T.comms, 'ops_conversations', { limit: 5 }, { env: commsEnv, fetchImpl: ghlConv() });
  const { threads, source } = body.result.structuredContent;
  assert.equal(source, 'ghl-conversations');
  assert.deepEqual(threads[0], { id: 'cv1', name: 'Pat Sample', phone: '+15552345678', unread: true, events: [
    { id: 'm1', kind: 'msg', dir: 'in', status: 'delivered', outcome: null, durationSec: null, body: 'Is the crew coming?', ts: '2026-12-17T18:00:00.000Z', line: '+15559876543' },
    { id: null, kind: 'call', dir: 'out', status: 'completed', outcome: 'answered', durationSec: 42, body: null, ts: '2026-12-17T17:00:00.000Z', line: '+15559876543' },
    { id: null, kind: 'msg', dir: 'out', status: null, outcome: null, durationSec: null, body: null, ts: null, line: null },
  ] });
  assert.deepEqual(threads[1], { id: 'cv2', name: null, phone: null, unread: null, events: [] });
  const lines = (await call(T.comms, 'ops_conversation_lines', {}, { env: commsEnv, fetchImpl: ghlConv() })).result.structuredContent.lines;
  assert.deepEqual(lines, [{ name: 'Main (sample)', number: '+15559876543' }, { name: null, number: '+15550001111' }]);
});

test('ops_conversations: a failed thread read is an error, not a shorter list; scope required', async () => {
  const body = await call(T.comms, 'ops_conversations', {}, { env: commsEnv, fetchImpl: ghlConv({ failMessages: true }) });
  assert.equal(body.result.isError, true);
  assert.ok(!/ghl-pit|leadconnector/i.test(JSON.stringify(body)));
  const down = await call(T.comms, 'ops_conversation_lines', {}, { env: commsEnv, fetchImpl: async () => new Response('x', { status: 403 }) });
  assert.equal(down.result.isError, true);
  assert.equal((await call(T.est, 'ops_conversations', {}, { env: commsEnv })).error.message, 'Unknown tool');
  assert.equal((await call(T.adm, 'ops_conversations', { limit: 0 }, { env: commsEnv, fetchImpl: ghlConv() })).result.isError, true);
});

// A GHL that applies the documented assignedTo search parameter (or, with ignoreFilter, does not).
const ghlAssigned = ({ users = true, ignoreFilter = false, searchStatus = 200, messageStatus = 200, seen = [] } = {}) => async url => {
  const target = new URL(url); seen.push(target.pathname + target.search);
  const rows = [{ id: 'a1', fullName: 'One Sample', assignedTo: 'ghl-comms' }, { id: 'a2', fullName: 'Two Sample', assignedTo: 'ghl-other' }, { id: 'a3', fullName: 'Three Sample', assignedTo: null }, { id: 'a4', fullName: 'Four Sample' }];
  if (target.pathname === '/conversations/search') {
    const want = target.searchParams.get('assignedTo');
    return searchStatus !== 200 ? new Response('x', { status: searchStatus })
      : Response.json({ conversations: ignoreFilter || !want ? rows : rows.filter(row => (row.assignedTo || 'unassigned') === want) });
  }
  if (target.pathname.endsWith('/messages')) return messageStatus !== 200 ? new Response('x', { status: messageStatus }) : Response.json({ messages: [] });
  if (target.pathname === '/users/') return users ? Response.json({ users: [{ id: 'ghl-comms', name: 'Cam Sample', email: 'cam@example.test' }] }) : new Response('x', { status: 401 });
  throw new Error('unexpected ' + target.pathname);
};
const freshEnv = () => ({ ...commsEnv, GHL_LOCATION_ID: 'loc-' + Math.random().toString(36).slice(2) }); // fresh GHL user cache
const threadsOf = async (args, options, context = {}) => opsConversations(args, freshEnv(), { fetchImpl: ghlAssigned(options), user: { ghlUserId: 'ghl-comms' }, ...context });

test('ops_conversations: assignedTo names the person, null is unassigned, and unknown is left out', async () => {
  const { threads, assigneesResolved } = await threadsOf({});
  assert.deepEqual(threads.map(thread => thread.assignedTo), [{ id: 'ghl-comms', display: 'Cam Sample' }, { id: 'ghl-other', display: null }, null, undefined]);
  assert.ok(!('assignedTo' in threads[3])); assert.equal(assigneesResolved, true);
  const nameless = await threadsOf({}, { users: false });
  assert.deepEqual([nameless.threads.length, nameless.threads[0].assignedTo, nameless.assigneesResolved], [4, { id: 'ghl-comms', display: null }, false], 'no users.readonly: threads still come, without names');
});

test('ops_conversations: filter by a user id, me or unassigned', async () => {
  const ids = async (args, options, context) => (await threadsOf(args, options, context)).threads.map(thread => thread.id);
  const seen = [];
  assert.deepEqual(await ids({ assignedTo: 'ghl-other' }, { seen }), ['a2']);
  assert.equal(new URL('https://x' + seen[0]).searchParams.get('assignedTo'), 'ghl-other');
  assert.deepEqual(await ids({ assignedTo: 'me' }), ['a1']);
  assert.deepEqual(await ids({ assignedTo: 'unassigned' }), ['a3', 'a4']);
  assert.deepEqual((await ids({ assignedTo: 'me' }, { ignoreFilter: true })).filter(id => id === 'a2' || id === 'a3'), [], "someone else's thread is never shown as a match");
  await assert.rejects(ids({ assignedTo: 'me' }, {}, { user: { ghlUserId: null } }), /not linked/);
  await assert.rejects(ids({ assignedTo: 'a b&c' }), /GHL user id, me or unassigned/);
});

test('ops_conversations: a refusal names the exact HighLevel scope to add', async () => {
  await assert.rejects(threadsOf({}, { searchStatus: 401 }), error => /conversations\.readonly/.test(error.message) && !/message\.readonly/.test(error.message));
  await assert.rejects(threadsOf({}, { messageStatus: 401 }), /conversations\/message\.readonly/);
});

test('call outcomes: missed, voicemail, no answer; unknown status stays null', () => {
  assert.equal(callOutcome('completed', 'in'), 'answered');
  assert.equal(callOutcome('no-answer', 'in'), 'missed');
  assert.equal(callOutcome('no-answer', 'out'), 'no_answer');
  assert.equal(callOutcome('busy', 'in'), 'missed');
  assert.equal(callOutcome('voicemail', 'in'), 'voicemail');
  assert.equal(callOutcome('weird-new-status', 'in'), null);
  assert.equal(callOutcome(null, 'in'), null);
  assert.equal(mapEvent({ type: 'TYPE_CALL', direction: 'inbound', status: 'voicemail', meta: { call: { duration: 'x' } }, dateAdded: '2026-12-17T17:00:00Z', to: '+15559876543' }).durationSec, null);
});

test('ops_slack_channels: allowlist from config only; hidden when Slack is not configured; scope required', async () => {
  const out = await call(T.comms, 'ops_slack_channels', {}, { env: commsEnv, fetchImpl: async () => assert.fail('no network call') });
  assert.deepEqual(out.result.structuredContent.channels, slackAllowlist(commsEnv).map(({ id, label }) => ({ id, label })));
  assert.equal(out.result.structuredContent.source, 'config');
  assert.equal((await call(T.est, 'ops_slack_channels', {}, { env: commsEnv })).error.message, 'Unknown tool');
  assert.equal((await call(T.comms, 'ops_slack_channels', {}, { env: { ...commsEnv, A2Z_SLACK_CHANNELS: '' } })).error.message, 'Unknown tool');
  assert.ok(!JSON.stringify(out).includes('xoxb'));
});

test('slack feed items carry channel id, thread, author id and bot flag', async () => {
  const withThread = { C0AAAAAAAA: [{ ts: '1797537600.000100', thread_ts: '1797537000.000100', reply_count: 3, user: 'UAAA111', text: 'in thread' }, { ts: '1797537400.000100', bot_id: 'B1', bot_profile: { name: 'Alert Bot' }, text: 'Disk 91%' }] };
  const out = await opsSlackFeed({ limit: 5 }, commsEnv, { fetchImpl: slackFetch(withThread), now: NOON, user: {} });
  const a = out.items.find(item => item.text === 'in thread'), b = out.items.find(item => item.text === 'Disk 91%');
  assert.deepEqual([a.channelId, a.threadTs, a.replyCount, a.authorId, a.bot], ['C0AAAAAAAA', '1797537000.000100', 3, 'UAAA111', false]);
  assert.deepEqual([b.threadTs, b.replyCount, b.authorId, b.bot], [null, null, 'B1', true]);
});

test('GHL 401 names the scope to check, with no token or URL', async () => {
  const body = await call(T.comms, 'ops_conversation_lines', {}, { env: commsEnv, fetchImpl: async () => new Response('x', { status: 401 }) });
  assert.match(body.result.content[0].text, /^Phone numbers is unavailable: HTTP 401 \(GHL rejected the token for this call: check the private integration has scope phonenumbers\.read and belongs to GHL_LOCATION_ID\)\.$/);
  assert.ok(!/leadconnector|ghl-pit/i.test(JSON.stringify(body)));
});

// Slack writes (as the signed-in person) are tested in mcp-slack-person.test.mjs.

// ---------------- part 2: SMS ----------------
const contact = (over = {}) => ({ id: 'ct1', phone: '+15552345678', ...over });
const smsFetch = ({ contacts = [contact()], sendStatus = 200, sent = [], search = [] } = {}) => async (url, init = {}) => {
  const target = new URL(url);
  if (target.pathname === '/contacts/') { search.push(target.searchParams.get('query')); return Response.json({ contacts }); }
  if (target.pathname === '/conversations/messages') {
    sent.push(JSON.parse(init.body));
    return sendStatus === 200 ? Response.json({ messageId: 'msg-1' }) : new Response('x', { status: sendStatus });
  }
  throw new Error('unexpected ' + target.pathname);
};
const sms = (args, opts = {}) => call(T.adm, 'sms_send', { to: '(555) 234-5678', body: 'Crew arrives at 7.', idempotencyKey: 'key-0001-abcd', ...args }, { env: sendEnv, now: NOON, ...opts });

test('tenDigits: one full US number only', () => {
  for (const good of ['5552345678', '(555) 234-5678', '+1 555 234 5678', '1-555-234-5678']) assert.equal(tenDigits(good), '5552345678');
  for (const bad of ['555234567', '55523456789', '+44 20 7946 0958', '5552345678, 5552345679', '5552345678;5552345679', '555-CALL-NOW', '1555234567', '0552345678', '5551345678', ['5552345678'], 5552345678, '']) {
    assert.throws(() => tenDigits(bad), RangeError, String(bad));
  }
});

test('sms_send: sends to the one matching GHL contact and returns a masked number', async () => {
  const sent = [], search = [];
  const store = fakeStore();
  const body = await sms({}, { fetchImpl: smsFetch({ sent, search }), openStore: async () => store });
  assert.deepEqual(body.result.structuredContent, { ok: true, duplicate: false, sent: true, messageId: 'msg-1', to: '***-***-5678' });
  assert.deepEqual(sent, [{ type: 'SMS', contactId: 'ct1', message: 'Crew arrives at 7.' }]);
  assert.deepEqual(search, ['5552345678']);
});

test('sms_send: refuses bulk, bad numbers, missing key and unknown fields; nothing reaches GHL', async () => {
  const sent = [];
  const opts = { fetchImpl: smsFetch({ sent }), openStore: async () => fakeStore() };
  for (const bad of [{ to: ['5552345678'] }, { to: '5552345678,5552345679' }, { to: '555234567' }, { to: '+44 20 7946 0958' }, { body: '' }, { body: ['a'] }, { body: 'x'.repeat(641) },
    { idempotencyKey: 'short' }, { idempotencyKey: undefined }, { extra: true }]) {
    assert.equal((await sms(bad, opts)).result.isError, true, JSON.stringify(bad));
  }
  assert.equal(sent.length, 0);
  assert.equal((await sms({ to: '5552345678' }, { fetchImpl: smsFetch({ contacts: [] }), openStore: async () => fakeStore() })).result.isError, true, 'no contact');
  assert.equal((await sms({}, { fetchImpl: smsFetch({ contacts: [contact(), contact({ id: 'ct2' })] }), openStore: async () => fakeStore() })).result.isError, true, 'two contacts');
  assert.equal((await sms({}, { fetchImpl: smsFetch({ contacts: [contact({ phone: '+15559990000' })] }), openStore: async () => fakeStore() })).result.isError, true, 'fuzzy match is not a match');
});

test('sms_send: STOP list (env and GHL do-not-disturb)', async () => {
  const sent = [];
  const envStop = await sms({}, { env: { ...sendEnv, A2Z_SMS_STOP: '+1 (555) 234-5678, 5550001111' }, fetchImpl: smsFetch({ sent }), openStore: async () => fakeStore() });
  assert.equal(envStop.result.isError, true); assert.match(envStop.result.content[0].text, /STOP/);
  for (const flag of [{ dnd: true }, { dndSettings: { SMS: { status: 'active' } } }]) {
    const out = await sms({}, { fetchImpl: smsFetch({ sent, contacts: [contact(flag)] }), openStore: async () => fakeStore() });
    assert.equal(out.result.isError, true); assert.match(out.result.content[0].text, /opted out/);
  }
  assert.equal(sent.length, 0);
  const free = await sms({}, { fetchImpl: smsFetch({ sent, contacts: [contact({ dnd: false, dndSettings: { SMS: { status: 'inactive' } } })] }), openStore: async () => fakeStore() });
  assert.equal(free.result.structuredContent.sent, true);
});

test('sms_send: quiet hours (default 21:00 to 07:00 Pacific, env override)', async () => {
  const sent = [];
  const opts = { fetchImpl: smsFetch({ sent }), openStore: async () => fakeStore() };
  const night = await sms({}, { ...opts, now: NIGHT });
  assert.equal(night.result.isError, true); assert.match(night.result.content[0].text, /Quiet hours/);
  assert.equal(sent.length, 0);
  assert.equal((await sms({}, { ...opts, now: NOON })).result.structuredContent.sent, true);
  const early = Date.parse('2026-12-17T14:59:00Z'); // 06:59 Pacific
  assert.equal((await sms({ idempotencyKey: 'key-early-0001' }, { ...opts, now: early })).result.isError, true);
  const seven = Date.parse('2026-12-17T15:00:00Z'); // 07:00 Pacific
  assert.equal((await sms({ idempotencyKey: 'key-seven-0001' }, { ...opts, now: seven })).result.structuredContent.sent, true);
  assert.equal((await sms({ idempotencyKey: 'key-off-00001' }, { ...opts, env: { ...sendEnv, A2Z_SMS_QUIET: 'off' }, now: NIGHT })).result.structuredContent.sent, true);
  assert.equal((await sms({ idempotencyKey: 'key-win-00001' }, { ...opts, env: { ...sendEnv, A2Z_SMS_QUIET: '12:00-13:00' }, now: NOON })).result.isError, true, 'override window');
  assert.equal((await sms({ idempotencyKey: 'key-bad-00001' }, { ...opts, env: { ...sendEnv, A2Z_SMS_QUIET: 'whenever' } })).result.isError, true, 'a broken setting fails closed');
});

test('sms_send: per-user rate limit, 6 a minute and 40 an hour; another person is not affected', async () => {
  const sent = [];
  const store = fakeStore();
  const opts = { fetchImpl: smsFetch({ sent }), openStore: async () => store, now: NOON };
  for (let i = 0; i < 6; i++) assert.equal((await sms({ idempotencyKey: 'rate-key-000' + i }, opts)).result.structuredContent.sent, true, 'send ' + i);
  const seventh = await sms({ idempotencyKey: 'rate-key-0006' }, opts);
  assert.equal(seventh.result.isError, true); assert.match(seventh.result.content[0].text, /Rate limit/);
  assert.equal(sent.length, 6);
  // a refused call does not burn its idempotency key: the same key works in the next minute
  assert.equal((await sms({ idempotencyKey: 'rate-key-0006' }, { ...opts, now: NOON + 61000 })).result.structuredContent.sent, true);
  assert.equal((await call(T.old, 'sms_send', {}, { env: sendEnv })).error.message, 'Unknown tool', 'a token with explicit scopes and no sms scope still cannot');
  // every role may text; the limit is per person
  const viewerText = await call(T.view, 'sms_send', { to: '5552345678', body: 'Viewer text', idempotencyKey: 'view-key-0001' }, { env: sendEnv, fetchImpl: smsFetch({ sent }), openStore: async () => store, now: NOON });
  assert.equal(viewerText.result.structuredContent.sent, true, 'vera is not blocked by ada\'s used-up minute');
  // hourly: 40 per person. Spread over minutes so the minute limit never trips.
  const hourStore = fakeStore();
  let count = 0, last;
  for (let minute = 0; minute < 10 && count < 41; minute++) {
    for (let i = 0; i < 5 && count < 41; i++, count++) {
      last = await sms({ idempotencyKey: 'hour-key-' + String(count).padStart(4, '0') }, { fetchImpl: smsFetch({ sent: [] }), openStore: async () => hourStore, now: NOON + minute * 60000 });
    }
  }
  assert.equal(last.result.isError, true); assert.match(last.result.content[0].text, /Rate limit/);
  assert.equal([...hourStore.data.keys()].filter(key => key.includes('/idem/')).length, 40);
  // another person has their own counters
  const other = await call(KEY, 'sms_send', { to: '5552345678', body: 'x', idempotencyKey: 'other-key-0001' }, { env: sendEnv, now: NOON, fetchImpl: smsFetch({ sent: [] }), openStore: async () => store });
  assert.equal(other.result.structuredContent.sent, true);
});

test('sms_send: idempotencyKey makes a retry a no-op; a refusal allows a retry; a timeout or server error does not', async () => {
  const sent = [];
  const store = fakeStore();
  const opts = { fetchImpl: smsFetch({ sent }), openStore: async () => store };
  const first = await sms({}, opts);
  const again = await sms({}, opts);
  assert.equal(first.result.structuredContent.duplicate, false);
  assert.deepEqual(again.result.structuredContent, { ok: true, duplicate: true, sent: true, outcomeUnknown: false, messageId: 'msg-1' });
  assert.equal(sent.length, 1);
  assert.equal((await sms({ idempotencyKey: 'key-0002-abcd' }, opts)).result.structuredContent.duplicate, false, 'a new key sends');
  assert.equal(sent.length, 2);
  // GHL refuses with a 4xx: nothing was sent, the key is free again
  for (const sendStatus of [400, 422, 429]) {
    const refused = fakeStore();
    assert.equal((await sms({}, { fetchImpl: smsFetch({ sendStatus }), openStore: async () => refused })).result.isError, true);
    assert.equal((await sms({}, { fetchImpl: smsFetch({ sent }), openStore: async () => refused })).result.structuredContent.sent, true, String(sendStatus));
  }
  // 408 and 5xx: GHL may have sent it before the error, so the same key never sends again
  for (const sendStatus of [408, 500, 502, 504]) {
    const unclear = fakeStore(), second = [];
    assert.match((await sms({}, { fetchImpl: smsFetch({ sendStatus }), openStore: async () => unclear })).result.content[0].text, /may or may not have been sent/);
    const retry = (await sms({}, { fetchImpl: smsFetch({ sent: second }), openStore: async () => unclear })).result.structuredContent;
    assert.deepEqual([retry.sent, retry.outcomeUnknown, second.length], [false, true, 0], String(sendStatus));
  }
  // a timeout leaves the outcome unknown: the key stays, and a retry does not send a second text
  const store3 = fakeStore();
  const timedOut = async (url, init) => { if (new URL(url).pathname === '/conversations/messages') throw Object.assign(new Error('t'), { name: 'TimeoutError' }); return smsFetch()(url, init); };
  assert.equal((await sms({ idempotencyKey: 'key-time-0001' }, { fetchImpl: timedOut, openStore: async () => store3 })).result.isError, true);
  const sentAfter = [];
  const retry = await sms({ idempotencyKey: 'key-time-0001' }, { fetchImpl: smsFetch({ sent: sentAfter }), openStore: async () => store3 });
  assert.equal(retry.result.structuredContent.outcomeUnknown, true); assert.equal(sentAfter.length, 0);
});

test('sms_send: a state store failure sends nothing; flag off refuses', async () => {
  const sent = [];
  const brokenStore = async () => ({ setJSON: async () => { throw new Error('store down'); }, getWithMetadata: async () => null, delete: async () => {} });
  const out = await sms({}, { fetchImpl: smsFetch({ sent }), openStore: brokenStore });
  assert.equal(out.result.isError, true); assert.equal(sent.length, 0);
  await assert.rejects(smsSend({ to: '5552345678', body: 'x', idempotencyKey: 'key-0001-abcd' }, commsEnv, { user: { id: 'ada' }, openStore: async () => fakeStore(), now: NOON, fetchImpl: smsFetch({ sent }) }), /MCP_SEND/);
  assert.equal(sent.length, 0);
});

// ---------------- audit ----------------
test('audit: ts, user, tool, ok and a hash prefix. Never the body, the number or a token', async () => {
  const lines = [];
  const audit = line => lines.push(JSON.stringify(line));
  const sent = [];
  await sms({ to: '+1 (555) 234-5678', body: 'Secret crew note 8841', idempotencyKey: 'audit-key-0001' }, { fetchImpl: smsFetch({ sent }), openStore: async () => fakeStore(), audit });
  await sms({ to: '5552345678', body: 'Secret crew note 8841', idempotencyKey: 'audit-key-0002' }, { fetchImpl: smsFetch({ sent, sendStatus: 500 }), openStore: async () => fakeStore(), audit });
  assert.equal(lines.length, 2);
  const parsed = lines.map(line => JSON.parse(line));
  assert.deepEqual(parsed.map(line => [line.tool, line.ok]), [['sms_send', true], ['sms_send', false]]);
  for (const line of parsed) {
    assert.deepEqual(Object.keys(line).sort(), ['event', 'hash', 'ok', 'tool', 'ts', 'user']);
    assert.match(line.hash, /^[a-f0-9]{8}$/); assert.equal(line.user, 'ada'); assert.ok(Number.isFinite(Date.parse(line.ts)));
  }
  const all = lines.join('\n');
  for (const secret of ['Secret crew note', '5552345678', '555) 234', '234-5678', 'xoxb', 'ghl-pit', 'audit-key', 'C0AAAAAAAA']) assert.ok(!all.includes(secret), 'audit leaked ' + secret);
});

test('dispatch: jobs without usable coordinates have site null and are counted in noSite', () => {
  const out = mapDispatchJobs({ jobs: [
    { jobId: 'a', jobName: 'A (sample)', reportDate: '2026-12-17', status: 'scheduled', lat: 30.04, lng: -90.03, area: 'Metairie' },
    { jobId: 'b', jobName: 'B (sample)', reportDate: '2026-12-17', status: 'scheduled' },
    { jobId: 'c', jobName: 'C (sample)', reportDate: '2026-12-17', status: 'scheduled', lat: 0, lng: 0 },
    { jobId: 'd', jobName: 'D (sample)', reportDate: '2026-12-17', status: 'mystery' },
  ] }, '2026-12-17');
  assert.deepEqual(out.jobs.map(job => [job.id, job.site]), [['a', { area: 'Metairie', lat: 30.04, lng: -90.03 }], ['b', null], ['c', null]]);
  assert.equal(out.noSite, 2);
  assert.deepEqual(out.unmapped, [{ id: 'd', status: 'mystery' }]);
});
