// Multi-user MCP: named users, roles, expiry and revocation, whoami, per-user audit, and the Donut Ops read tools.
// Every upstream is faked. Fixtures are sanitized: no real people, numbers or keys.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import mcp, { scopesFor } from '../netlify/functions/mcp.mjs';
import { actions, ROLES, SCOPES } from '../netlify/functions/lib/actions.mjs';
import { setCoreClientForTests } from '../netlify/functions/lib/core-store.mjs';
import { mapBids, mapDispatchJobs, opsEstimatingPipeline } from '../netlify/functions/lib/ops-read.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const KEY = 'main-mcp-key-at-least-sixteen';
const T = { view: 'viewer-token-0123456789abcd', disp: 'dispatcher-token-0123456789ab', est: 'estimator-token-0123456789abc',
  adm: 'admin-token-0123456789abcdef', old: 'legacy-token-0123456789abcdef', exp: 'expired-token-0123456789abcde',
  rev: 'revoked-token-0123456789abcde', fut: 'future-token-0123456789abcdef', date: 'date-only-token-0123456789abc' };
const user = (id, role, ghlUserId) => ({ id, display: id.toUpperCase() + ' (sample)', role, ghlUserId });
const tokens = [
  { name: 'v', sha256: sha(T.view), user: user('vera', 'viewer', 'ghl-v') },
  { name: 'd', sha256: sha(T.disp), user: user('dan', 'dispatcher', 'ghl-d') },
  { name: 'e', sha256: sha(T.est), user: user('eli', 'estimator', 'ghl-e') },
  { name: 'a', sha256: sha(T.adm), user: user('ada', 'admin', 'ghl-a') },
  { name: 'reports', sha256: sha(T.old), scopes: ['report:read'] }, // the original format
  { name: 'x', sha256: sha(T.exp), user: user('xed', 'admin'), expires: '2020-01-01T00:00:00Z' },
  { name: 'r', sha256: sha(T.rev), user: user('ron', 'admin'), revoked: true },
  { name: 'f', sha256: sha(T.fut), user: user('fay', 'viewer'), expires: '2999-01-01T00:00:00Z' },
  { name: 'p', sha256: sha(T.date), user: user('pat', 'viewer'), expires: '2999-12-31' },
  { name: 'w', sha256: sha('winner-token-0123456789abcdef'), user: user('wes', 'admin'), scopes: ['report:read'] }, // explicit scopes win
];
const baseEnv = { MCP_KEY: KEY, DATA_MODE: 'sample', MCP_TOKENS: JSON.stringify(tokens) };
const req = (token, method, params) => new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
async function rpc(token, method, params, { env = baseEnv, fetchImpl = async () => { throw new Error('no network'); }, audit } = {}) {
  const response = await mcp(req(token, method, params), { env, fetchImpl, audit });
  return { status: response.status, body: await response.json() };
}
const names = async (token, env) => (await rpc(token, 'tools/list', undefined, { env })).body.result.tools.map(tool => tool.name);

test('old MCP_KEY and the old MCP_TOKENS format still work', async () => {
  assert.equal((await rpc(KEY, 'tools/list')).status, 200);
  assert.deepEqual(await names(T.old), ['a2z_operating_report', 'metric_history', 'whoami']);
  assert.equal((await rpc('not-a-known-token-0123456789', 'tools/list')).status, 401);
  assert.equal((await rpc(T.old, 'tools/call', { name: 'a2z_operating_report', arguments: { preset: 'mtd' } })).body.result.structuredContent.mode, 'sample');
});

test('roles map to fixed scope sets; dispatcher and estimator never get mail:draft or desk:write', () => {
  assert.deepEqual(Object.keys(ROLES), ['viewer', 'dispatcher', 'estimator', 'comms', 'admin']);
  for (const [role, scopes] of Object.entries(ROLES)) {
    assert.ok(scopes.every(scope => SCOPES.includes(scope)), role);
    assert.ok(scopes.includes('ops:read'), role + ' reads Ops');
    if (role !== 'admin') assert.ok(!scopes.includes('mail:draft') && !scopes.includes('desk:write') && !scopes.includes('mail:read'), role);
  }
  assert.deepEqual(ROLES.admin, SCOPES);
  const scopeOf = token => [...scopesFor(req(token), baseEnv).scopes].sort();
  assert.deepEqual(scopeOf(T.disp), [...ROLES.dispatcher].sort());
  assert.deepEqual(scopeOf(T.est), [...ROLES.estimator].sort());
  assert.deepEqual(scopeOf('winner-token-0123456789abcdef'), ['report:read']); // explicit scopes win over the role
});

test('scopesFor returns the caller; the main key is admin-key', () => {
  assert.deepEqual(scopesFor(req(KEY), baseEnv).user, { id: 'admin-key', display: null, role: null, ghlUserId: null });
  const eli = scopesFor(req(T.est), baseEnv);
  assert.deepEqual(eli.user, { id: 'eli', display: 'ELI (sample)', role: 'estimator', ghlUserId: 'ghl-e' });
  assert.equal(eli.scopes.person, 'ghl-e'); // Jose Desk tools act as this person
  assert.equal(scopesFor(req(T.old), baseEnv).user.id, 'reports'); // legacy entries are named by "name"
});

test('expired and revoked tokens get 401; future and date-only expiry still work', async () => {
  assert.equal((await rpc(T.exp, 'tools/list')).status, 401);
  assert.equal((await rpc(T.rev, 'tools/list')).status, 401);
  assert.equal((await rpc(T.fut, 'tools/list')).status, 200);
  assert.equal((await rpc(T.date, 'tools/list')).status, 200);
  const garbage = { ...baseEnv, MCP_TOKENS: JSON.stringify([{ name: 'g', sha256: sha('garbage-token-0123456789abc'), scopes: ['report:read'], expires: 'soon' }]) };
  assert.equal((await rpc('garbage-token-0123456789abc', 'tools/list', undefined, { env: garbage })).status, 401); // unreadable date fails closed
});

test('whoami answers for every caller and holds no secret', async () => {
  const full = token => rpc(token, 'tools/call', { name: 'whoami', arguments: {} }).then(r => r.body.result.structuredContent);
  // The fields from before access was added stay exactly the same.
  const call = async token => { const { access, ...identity } = await full(token); assert.deepEqual(Object.keys(access), ['mail', 'brain', 'conversations']); return identity; };
  assert.deepEqual(Object.values((await full(T.disp)).access).map(part => [part.on, part.code]), [[false, 'no_scope'], [false, 'no_scope'], [false, 'no_scope']]);
  assert.deepEqual(await call(T.disp), { id: 'dan', display: 'DAN (sample)', role: 'dispatcher', roles: ['dispatcher'], ghlUserId: 'ghl-d', slackUserId: null, slackLinked: false,
    accounts: { estimating: { linked: true, ghlUserId: 'ghl-d' }, dispatch: { linked: true, ghlUserId: 'ghl-d' }, email: { address: null, source: 'ghl-users', lookup: 'not_configured' } }, scopes: ROLES.dispatcher });
  assert.deepEqual(await call(KEY), { id: 'admin-key', display: null, role: null, roles: [], ghlUserId: null, slackUserId: null, slackLinked: false, accounts: null, scopes: ['*'] });
  assert.deepEqual((await call(T.old)).scopes, ['report:read']);
  assert.ok(!JSON.stringify(await call(T.est)).includes(T.est));
});

test('audit: one line per tools/call with ts, user, tool, ok; no token, key or argument text', async () => {
  const lines = [];
  const audit = line => lines.push(line);
  const env = { ...baseEnv, MCP_MAIL_TOKEN: 'mail-read-secret-value', MCP_MAIL_DRAFT_TOKEN: 'mail-draft-secret-value', GHL_PIT_TOKEN: 'ghl-audit-test', GHL_LOCATION_ID: 'loc-audit' };
  const secretBody = 'DRAFT BODY SECRET TEXT';
  // ada is a person: her draft goes to her own mailbox (her GHL email), and the Inbox echoes it.
  const draftFetch = async input => new URL(String(input)).hostname === 'services.leadconnectorhq.com'
    ? Response.json({ users: [{ id: 'ghl-a', name: 'Ada', email: 'ada@example.test' }] })
    : Response.json({ status: 'draft_saved' }, { headers: { 'x-a2z-mailbox': 'ada@example.test' } });
  await rpc(T.adm, 'tools/list', undefined, { env, audit });
  await rpc(T.adm, 'tools/call', { name: 'whoami', arguments: {} }, { env, audit });
  await rpc(T.adm, 'tools/call', { name: 'a2z_mail_create_draft', arguments: { id: '2469fce3-ae54-4d08-bd4c-618f4828ea13', body: secretBody, to: 'someone@example.test' } },
    { env, audit, fetchImpl: draftFetch });
  await rpc(T.view, 'tools/call', { name: 'a2z_mail_create_draft', arguments: { body: secretBody } }, { env, audit }); // not allowed: unknown to this caller
  await rpc(KEY, 'tools/call', { name: 'a2z_operating_report', arguments: { preset: 'nope' } }, { env, audit }); // fails: ok false
  assert.equal(lines.length, 4, 'tools/list is not audited');
  assert.deepEqual(lines.map(line => [line.user, line.tool, line.ok]),
    [['ada', 'whoami', true], ['ada', 'a2z_mail_create_draft', true], ['vera', 'unknown', false], ['admin-key', 'a2z_operating_report', false]]);
  for (const line of lines) {
    assert.deepEqual(Object.keys(line).sort(), ['event', 'ok', 'tool', 'ts', 'user']);
    assert.ok(Number.isFinite(Date.parse(line.ts)));
  }
  const text = JSON.stringify(lines);
  for (const secret of [...Object.values(T), KEY, 'winner-token', 'mail-read-secret-value', 'mail-draft-secret-value', secretBody, 'someone@example.test', 'ada@example.test', ...tokens.map(t => t.sha256)]) {
    assert.ok(!text.includes(secret), 'audit holds no ' + secret.slice(0, 12));
  }
});

test('default audit writes JSON lines to the log without secrets', async t => {
  const out = [];
  t.mock.method(console, 'log', line => out.push(String(line)));
  await rpc(T.est, 'tools/call', { name: 'whoami', arguments: {} });
  assert.equal(out.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(out[0])).sort(), ['event', 'ok', 'tool', 'ts', 'user']);
  assert.ok(!out[0].includes(T.est));
});

test('roles see the right tools; Ops tools need ops:read and their source', async () => {
  const env = { ...baseEnv, DISPATCH_URL: 'https://dispatch.example', DISPATCH_EXPORT_KEY: 'dispatch-export-key-0123', GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123',
    USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: 'postgres://reader.example:x@pooler.example:6543/postgres' };
  const ops = ['ops_dispatch_jobs', 'ops_estimating_pipeline', 'ops_users'];
  for (const token of [T.view, T.disp, T.est, T.adm, KEY]) {
    const list = await names(token, env);
    for (const name of ops) assert.ok(list.includes(name), name + ' for ' + token.slice(0, 5));
  }
  assert.ok(!(await names(T.old, env)).some(name => name.startsWith('ops_'))); // legacy report-only token
  for (const token of [T.view, T.disp, T.est]) {
    const list = await names(token, env);
    assert.ok(!list.includes('a2z_mail_create_draft') && !list.includes('a2z_create_opportunity'));
  }
  assert.ok(!(await names(T.adm, baseEnv)).some(name => name.startsWith('ops_')), 'hidden when the source is not configured');
  for (const entry of actions.filter(item => item.name.startsWith('ops_') && !/^ops_(slack_feed|slack_channels|conversations|conversation_lines|contacts_search|contact|tasks_list|task_save|task_complete|call_preview|call_start|conversation_mark)$/.test(item.name))) {
    assert.equal(entry.scope, 'ops:read'); assert.equal(entry.risk, 'read'); assert.equal(entry.annotations.readOnlyHint, true);
  }
});

// ---------------- ops_dispatch_jobs ----------------
const dispatchEnv = { ...baseEnv, DISPATCH_URL: 'https://dispatch.example', DISPATCH_EXPORT_KEY: 'dispatch-export-key-0123' };
const exportBody = serverTime => ({ version: 1, ...(serverTime && { serverTime }), jobs: [
  { jobId: 'j1', jobName: 'Site 1 (sample)', reportDate: '2026-12-17', reportTime: '07:00', status: 'en route', crew: [{ name: 'Mike (sample)' }, { name: 'Sam (sample)' }], lat: 30.04, lng: -90.03, area: 'North' },
  { jobId: 'j2', jobName: 'Site 2 (sample)', reportDate: '2026-12-17', crew: [], address: 'unknown' },
  { jobId: 'j3', jobName: 'Site 3 (sample)', reportDate: '2026-12-17', reportTime: 'soon', status: 'Completed', crew: [{ name: 'Crew B (sample)' }], site: { lat: 0, lng: 0 } },
  { jobId: 'j4', jobName: 'Site 4 (sample)', reportDate: '2026-12-16', crew: [{ name: 'X' }] }, // another day
  { jobId: 'j5', jobName: 'Site 5 (sample)', crew: [{ name: 'X' }] }, // no date
  { jobId: 'j6', jobName: 'Site 6 (sample)', reportDate: '2026-12-17', status: 'Cancelled' },
  { jobId: 'j7', jobName: 'Site 7 (sample)', reportDate: '2026-12-17', status: 'on site', lat: 'abc', lng: 200 },
] });

test('ops_dispatch_jobs: shape, null stays null, no guessed coordinates', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url: String(url), key: init.headers['x-metrics-key'] }); return Response.json(exportBody(new Date().toISOString())); };
  const { body } = await rpc(T.disp, 'tools/call', { name: 'ops_dispatch_jobs', arguments: { date: '2026-12-17' } }, { env: dispatchEnv, fetchImpl });
  const data = body.result.structuredContent;
  assert.equal(seen[0].url, 'https://dispatch.example/.netlify/functions/metrics-export');
  assert.equal(data.source, 'dispatch-export');
  assert.equal(data.stale, false);
  assert.ok(Number.isFinite(Date.parse(data.asOf)));
  assert.deepEqual(data.jobs, [
    { id: 'j1', name: 'Site 1 (sample)', time: '07:00', crew: 'Mike (sample), Sam (sample)', stage: 1, site: { area: 'North', lat: 30.04, lng: -90.03 } },
    { id: 'j2', name: 'Site 2 (sample)', time: null, crew: null, stage: 0, site: null },
    { id: 'j3', name: 'Site 3 (sample)', time: null, crew: 'Crew B (sample)', stage: 3, site: null },
    { id: 'j7', name: 'Site 7 (sample)', time: null, crew: null, stage: 2, site: null },
  ]);
  assert.deepEqual(data.skipped, { undated: 1, cancelled: 1 });
  assert.ok(!JSON.stringify(body).includes('dispatch-export-key')); // the export key never reaches the caller
});

test('ops_dispatch_jobs: no timestamp is unknown, an old one is stale; mapper keeps unknown null', async () => {
  const fresh = async () => Response.json(exportBody(null));
  const unknown = (await rpc(T.adm, 'tools/call', { name: 'ops_dispatch_jobs', arguments: { date: '2026-12-17' } }, { env: dispatchEnv, fetchImpl: fresh })).body.result.structuredContent;
  assert.equal(unknown.asOf, null); assert.equal(unknown.stale, null);
  const old = async () => Response.json(exportBody('2020-01-01T00:00:00Z'));
  assert.equal((await rpc(T.adm, 'tools/call', { name: 'ops_dispatch_jobs', arguments: { date: '2026-12-17' } }, { env: dispatchEnv, fetchImpl: old })).body.result.structuredContent.stale, true);
  assert.equal(mapDispatchJobs({ jobs: [] }, '2026-12-17').jobs.length, 0);
});

test('ops_dispatch_jobs: a failed upstream is an error, not an empty list', async () => {
  for (const fetchImpl of [async () => new Response('no', { status: 503 }), async () => { throw new TypeError('connect ECONNREFUSED dispatch-export-key-0123'); }, async () => Response.json({ nope: true })]) {
    const { body } = await rpc(T.adm, 'tools/call', { name: 'ops_dispatch_jobs', arguments: { date: '2026-12-17' } }, { env: dispatchEnv, fetchImpl });
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /^Dispatch export is unavailable: (HTTP 503|invalid response)\.$/);
    assert.equal(body.result.structuredContent, undefined);
    assert.ok(!body.result.content[0].text.includes('dispatch-export-key'));
  }
  const bad = await rpc(T.adm, 'tools/call', { name: 'ops_dispatch_jobs', arguments: { date: '2026-02-31' } }, { env: dispatchEnv });
  assert.equal(bad.body.result.isError, true);
  assert.match(bad.body.result.content[0].text, /YYYY-MM-DD/);
});

// ---------------- ops_users ----------------
test('ops_users: shape from the GHL users API; failure is an error', async () => {
  const env = { ...baseEnv, GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123' };
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url: String(url), auth: init.headers.Authorization }); return Response.json({ users: [
    { id: 'u1', name: 'Dana (sample)', email: 'dana@example.test', phone: '(555) 010-0001' },
    { id: 'u2', firstName: 'Sam', lastName: '(sample)' }, { id: 'u3', deleted: true, name: 'Gone' }, { id: 'u4' }] }); };
  const { body } = await rpc(T.view, 'tools/call', { name: 'ops_users', arguments: {} }, { env, fetchImpl });
  const data = body.result.structuredContent;
  assert.deepEqual(data.users, [{ id: 'u1', display: 'Dana (sample)', ghlUserId: 'u1' }, { id: 'u2', display: 'Sam (sample)', ghlUserId: 'u2' }, { id: 'u4', display: null, ghlUserId: 'u4' }]);
  assert.equal(data.source, 'ghl-users');
  assert.match(seen[0].url, /^https:\/\/services\.leadconnectorhq\.com\/users\/\?locationId=/);
  assert.ok(!JSON.stringify(body).includes('ghl-pit-sample-token') && !JSON.stringify(body).includes('example.test') && !JSON.stringify(body).includes('010-0001') && !JSON.stringify(body).includes('5550100001'));
  const down = await rpc(T.view, 'tools/call', { name: 'ops_users', arguments: {} }, { env, fetchImpl: async () => new Response('x', { status: 401 }) });
  assert.equal(down.body.result.isError, true);
  assert.match(down.body.result.content[0].text, /^GHL users is unavailable: HTTP 401 \(GHL rejected the token for this call: check the private integration has scope users\.readonly and belongs to GHL_LOCATION_ID\)\.$/);
});

// ---------------- ops_estimating_pipeline ----------------
const coreUrl = 'postgres://reader.example:x@pooler.example:6543/postgres';
function fakeCore(jobs, { syncAt = '2026-12-17T20:00:00Z', failSync = false } = {}) {
  const queries = [];
  const tx = (strings, ...values) => {
    const text = strings.join('$?');
    queries.push(text);
    if (/statement_timeout/.test(text)) return Promise.resolve([]);
    if (/core_api\.sync_health/.test(text)) return failSync ? Promise.reject(new Error('boom')) : Promise.resolve([{ source: 'ghl', last_status: 'ok', consecutive_failures: 0, last_success_at: syncAt }]);
    return Promise.resolve(jobs);
  };
  const sql = () => Promise.resolve([]);
  sql.begin = async (mode, fn) => fn(tx);
  return { sql, queries };
}
const ghlUsers = async () => Response.json({ users: [{ id: 'u1', name: 'Dana (sample)' }, { id: 'u2', name: 'Sam (sample)' }] });
const jobRows = [
  { job_id: 'b1', name: 'Job G (sample)', stage: 'Proposal In Progress', assigned_to: 'u1', monetary_value: 48000, updated_at: '2026-12-17T10:00:00Z' },
  { job_id: 'b2', name: 'Job H (sample)', stage: 'Takeoff', assigned_to: 'u1', monetary_value: 0 },
  { job_id: 'b3', name: 'Job I (sample)', stage: 'New Lead', assigned_to: null, monetary_value: null },
  { job_id: 'b4', name: 'Job J (sample)', stage: 'Review', assigned_to: 'u2', monetary_value: '92000.5' },
  { job_id: 'b5', name: 'Job K (sample)', stage: 'Proposal Sent', assigned_to: 'u-gone', monetary_value: 31000 },
  { job_id: 'b6', name: 'Job L (sample)', stage: 'Lost Cause', assigned_to: 'u2', monetary_value: 5 },
];
const coreEnv = { ...baseEnv, GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123', USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: coreUrl };

test('ops_estimating_pipeline: shape, owners by display name, null value stays null', async t => {
  t.after(() => setCoreClientForTests(null));
  const { sql, queries } = fakeCore(jobRows);
  setCoreClientForTests(sql, coreUrl);
  const { body } = await rpc(T.est, 'tools/call', { name: 'ops_estimating_pipeline', arguments: {} }, { env: coreEnv, fetchImpl: ghlUsers });
  const data = body.result.structuredContent;
  assert.deepEqual(data.stages, ['Takeoff', 'Draft', 'Review', 'Sent']);
  assert.deepEqual(data.bids, [
    { id: 'b1', name: 'Job G (sample)', takeoff: null, proposal: null, stage: 1, owner: 'Dana (sample)', value: 48000 },
    { id: 'b2', name: 'Job H (sample)', takeoff: null, proposal: null, stage: 0, owner: 'Dana (sample)', value: null },
    { id: 'b3', name: 'Job I (sample)', takeoff: null, proposal: null, stage: 0, owner: null, value: null },
    { id: 'b4', name: 'Job J (sample)', takeoff: null, proposal: null, stage: 2, owner: 'Sam (sample)', value: 92000.5 },
    { id: 'b5', name: 'Job K (sample)', takeoff: null, proposal: null, stage: 3, owner: null, value: 31000 },
  ]);
  assert.deepEqual(data.unmapped, [{ id: 'b6', stage: 'Lost Cause' }]);
  assert.equal(data.ownersResolved, true);
  assert.equal(data.asOf, '2026-12-17T20:00:00.000Z');
  assert.equal(data.stale, true); // that sync is old by the real clock
  assert.ok(queries.every(text => /^\s*(select|set local)/i.test(text)));
});

test('ops_estimating_pipeline: owner filter, and owner lookup failure is reported, not guessed', async t => {
  t.after(() => setCoreClientForTests(null));
  setCoreClientForTests(fakeCore(jobRows).sql, coreUrl);
  const call = (args, fetchImpl) => rpc(T.adm, 'tools/call', { name: 'ops_estimating_pipeline', arguments: args }, { env: coreEnv, fetchImpl });
  assert.deepEqual((await call({ owner: 'sam (sample)' }, ghlUsers)).body.result.structuredContent.bids.map(b => b.id), ['b4']);
  assert.deepEqual((await call({ owner: 'u1' }, ghlUsers)).body.result.structuredContent.bids.map(b => b.id), ['b1', 'b2']);
  const noUsers = (await call({}, async () => new Response('x', { status: 500 }))).body.result.structuredContent;
  assert.equal(noUsers.ownersResolved, false);
  assert.ok(noUsers.bids.every(bid => bid.owner === null));
  const filtered = (await call({ owner: 'Dana (sample)' }, async () => new Response('x', { status: 500 }))).body.result;
  assert.equal(filtered.isError, true);
  assert.match(filtered.content[0].text, /owner filter needs the GHL user list/);
  assert.equal((await call({ owner: '  ' }, ghlUsers)).body.result.isError, true);
});

test('ops_estimating_pipeline: core failure is an error with no database detail; unknown sync time is null', async t => {
  t.after(() => setCoreClientForTests(null));
  const sql = () => Promise.resolve([]);
  sql.begin = async () => { throw Object.assign(new Error('connection refused to secret-host'), { code: 'ECONNREFUSED' }); };
  setCoreClientForTests(sql, coreUrl);
  const { body } = await rpc(T.adm, 'tools/call', { name: 'ops_estimating_pipeline', arguments: {} }, { env: coreEnv, fetchImpl: ghlUsers });
  assert.equal(body.result.isError, true);
  assert.equal(body.result.content[0].text, 'Estimating pipeline is unavailable: invalid response.');
  assert.ok(!JSON.stringify(body).includes('secret-host'));
  setCoreClientForTests(fakeCore(jobRows, { failSync: true }).sql, coreUrl);
  const ok = await opsEstimatingPipeline({}, coreEnv, { fetchImpl: ghlUsers });
  assert.equal(ok.asOf, null); assert.equal(ok.stale, null);
  await assert.rejects(() => opsEstimatingPipeline({}, { ...baseEnv }, {}), /not configured/);
});

test('ops_estimating_pipeline: reports truncation when a read hits its limit; mapper never forces an unknown stage', async t => {
  t.after(() => setCoreClientForTests(null));
  const many = Array.from({ length: 50 }, (_, i) => ({ job_id: 'n' + i, name: 'Job ' + i, stage: 'Takeoff', assigned_to: null, monetary_value: null }));
  setCoreClientForTests(fakeCore(many).sql, coreUrl);
  assert.equal((await opsEstimatingPipeline({}, coreEnv, { fetchImpl: ghlUsers })).truncated, true);
  assert.deepEqual(mapBids([{ job_id: 'z', name: 'Z', stage: null }], null).bids, []);
  assert.deepEqual(mapBids([{ job_id: 'z', name: 'Z', stage: null }], null).unmapped, [{ id: 'z', stage: null }]);
});

test('whoami maps the person to their estimating, dispatch and email accounts by GHL user id', async () => {
  const env = { ...baseEnv, GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123', GHL_LOCATION_ID: 'loc-accounts-test' };
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json({ users: [{ id: 'ghl-e', name: 'Eli (sample)', email: 'Eli@Example.Test' }, { id: 'ghl-x', name: 'No Email' }] }); };
  const who = async (token, e = env, f = fetchImpl) => (await rpc(token, 'tools/call', { name: 'whoami', arguments: {} }, { env: e, fetchImpl: f })).body.result.structuredContent;
  const eli = await who(T.est);
  assert.deepEqual(eli.accounts, { estimating: { linked: true, ghlUserId: 'ghl-e' }, dispatch: { linked: true, ghlUserId: 'ghl-e' },
    email: { address: 'eli@example.test', source: 'ghl-users', lookup: 'ok' } });
  await who(T.est); assert.equal(calls, 1, 'the GHL lookup is cached');
  // GHL down: identity still maps, the email says so, nothing is guessed
  const down = await who(T.adm, { ...env, GHL_LOCATION_ID: 'loc-down' }, async () => new Response('x', { status: 500 }));
  assert.deepEqual(down.accounts.email, { address: null, source: 'ghl-users', lookup: 'unavailable' });
  assert.equal(down.accounts.estimating.ghlUserId, 'ghl-a');
  // not in GHL, or no GHL id at all
  const gone = { ...baseEnv, MCP_TOKENS: JSON.stringify([{ name: 'n', sha256: sha('nolink-token-0123456789abcdef'), user: { id: 'nina', role: 'viewer', ghlUserId: 'ghl-none' } },
    { name: 'u', sha256: sha('unlinked-token-0123456789abc'), user: { id: 'ulla', role: 'viewer' } }]), GHL_PIT_TOKEN: env.GHL_PIT_TOKEN, GHL_LOCATION_ID: 'loc-gone' };
  assert.equal((await who('nolink-token-0123456789abcdef', gone)).accounts.email.lookup, 'not_found');
  assert.equal((await who('unlinked-token-0123456789abc', gone)).accounts, null);
  // the email never leaks through ops_users
  const users = (await rpc(T.view, 'tools/call', { name: 'ops_users', arguments: {} }, { env, fetchImpl })).body.result;
  assert.ok(!JSON.stringify(users).includes('example.test'));
});

test('ops_estimating_pipeline owner "me" uses the signed-in person\'s GHL user id', async t => {
  t.after(() => setCoreClientForTests(null));
  const env = { ...coreEnv, GHL_LOCATION_ID: 'loc-me' };
  const me = [{ job_id: 'm1', name: 'Mine', stage: 'Takeoff', assigned_to: 'ghl-e', monetary_value: 10 }, { job_id: 'm2', name: 'Other', stage: 'Takeoff', assigned_to: 'u2', monetary_value: 5 }];
  setCoreClientForTests(fakeCore(me).sql, coreUrl);
  const users = async () => Response.json({ users: [{ id: 'ghl-e', name: 'Eli (sample)' }, { id: 'u2', name: 'Sam (sample)' }] });
  const mine = await rpc(T.est, 'tools/call', { name: 'ops_estimating_pipeline', arguments: { owner: 'me' } }, { env, fetchImpl: users });
  assert.deepEqual(mine.body.result.structuredContent.bids.map(b => b.id), ['m1']);
  const nolink = { ...env, MCP_TOKENS: JSON.stringify([{ name: 'u', sha256: sha('unlinked-token-0123456789abc'), user: { id: 'ulla', role: 'viewer' } }]) };
  const refused = await rpc('unlinked-token-0123456789abc', 'tools/call', { name: 'ops_estimating_pipeline', arguments: { owner: 'me' } }, { env: nolink, fetchImpl: users });
  assert.equal(refused.body.result.isError, true);
  assert.match(refused.body.result.content[0].text, /not linked to a GHL user/);
});
