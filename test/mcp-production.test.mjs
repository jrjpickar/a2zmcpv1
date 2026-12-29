import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import behavior from '../netlify/functions/behavior.mjs';
import keys from '../netlify/functions/keys.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import ready from '../netlify/functions/ready.mjs';
import { createMarketplaceSession, slackSigningKey, verifiedDashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { markSlackRequest } from '../netlify/functions/lib/slack-request-capability.mjs';
import { newAdminSession } from '../netlify/functions/lib/admin-session.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { accessDirectory } from '../netlify/functions/lib/dashboard-auth.mjs';
import { linkedIdentity } from '../netlify/functions/lib/voice/state.mjs';
import { clearUsersCache, slackAllowed } from '../netlify/functions/lib/users.mjs';
import { makeWorld } from './support/report-world.mjs';
import { report, refreshReport } from '../netlify/functions/lib/report.mjs';

const origin = 'https://ops.example';
const uid = 'u_abcdefghij';
const adminKey = 'fixture-admin-key-at-least-24';
const serviceKey = 'fixture-service-token-at-least-24';
const rpc = (env, token, method, params, extra = {}, options = {}) => mcp(new Request(origin + '/mcp', {
  method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...extra },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
}), { env, ...options });

test('admin can onboard, map IDs, issue person keys, and revoke every person-bound access route', async () => {
  clearUsersCache();
  const store = memoryAdapter();
  const openStore = async () => store;
  const env = { DASHBOARD_KEY: adminKey, MCP_KEY: serviceKey, DATA_MODE: 'sample', SLACK_SIGNING_SECRET: 'fixture-slack-secret',
    GHL_APP_SHARED_SECRET: 'fixture', GHL_SESSION_SECRET: 'fixture-session-secret-at-least-32',
    GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location' };
  const ghl = userId => createMarketplaceSession({ userId, companyId: 'company', activeLocation: 'location' }, env).token;
  const post = (path, handler, body, headers) => handler(new Request(origin + path, { method: 'POST', headers: {
    origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), { env, openStore });
  const user = { name: 'Operator', active: true, roles: ['admin', 'mailbox'], deskAdmin: true, ghlUserId: 'ghl-123', slackUserId: 'U123' };
  const boss = { name: 'Boss', active: true, roles: ['admin'], deskAdmin: false, ghlUserId: 'ghl-boss', slackUserId: null };
  const bossId = 'u_bossbossbo';
  // The shared key may only bootstrap an empty directory. After that a named admin makes every change.
  assert.equal((await post('/api/behavior', behavior, { key: 'users', expectedVersion: 0, value: { [uid]: user, [bossId]: boss } }, { 'x-a2z-key': adminKey })).status, 200);
  assert.equal((await post('/api/behavior', behavior, { key: 'users', expectedVersion: 1, value: { [uid]: user, [bossId]: boss } }, { 'x-a2z-key': adminKey })).status, 403);
  const admin = { 'x-a2z-session': ghl(boss.ghlUserId) };
  const save = body => post('/api/behavior', behavior, { key: 'users', ...body }, admin);
  assert.equal((await save({ expectedVersion: 0, value: { [uid]: user, [bossId]: boss } })).status, 409, 'stale version is refused');
  assert.equal((await save({ expectedVersion: 1, value: { [uid]: user, [bossId]: boss, u_klmnopqrst: { ...user, name: 'duplicate' } } })).status, 400);
  const ghlRequest = new Request(origin, { headers: { 'x-a2z-session': ghl(user.ghlUserId) } });
  const cookie = newAdminSession(slackSigningKey(env), user.slackUserId).split(';')[0];
  const slackRequest = new Request(origin, { headers: { cookie } });
  assert.equal((await verifiedDashboardAccess(ghlRequest, env, openStore)).admin, true);
  assert.equal((await verifiedDashboardAccess(slackRequest, env, openStore)).slackUserId, user.slackUserId);
  assert.equal(linkedIdentity(env, 'T123:U123', await accessDirectory(env, openStore)).userId, user.ghlUserId);
  const issued = await (await post('/api/keys', keys, { action: 'create', uid, roles: ['viewer'] }, admin)).json();
  assert.match(issued.key, /^a2z_/);
  const options = { openStore };
  const list = await (await rpc(env, issued.key, 'tools/list', {}, {}, options)).json();
  assert.ok(list.result.tools.some(tool => tool.name === 'a2z_operating_report'));
  assert.equal(list.result.tools.some(tool => tool.scope === 'core:read' || tool.name.startsWith('a2z_mail')), false);
  assert.equal((await rpc(env, issued.key, 'tools/call', { name: 'a2z_operating_report', arguments: { section: 'funnel' } }, {}, options)).status, 200);
  const current = (await (await behavior(new Request(origin + '/api/behavior', { headers: admin }), { env, openStore })).json()).users;
  const offboard = await save({ expectedVersion: current.version, value: { ...current.versions[0].value, [uid]: { ...current.versions[0].value[uid], active: false } } });
  assert.equal(offboard.status, 200);
  const after = (await offboard.json()).versions[0].value;
  assert.ok(after[uid].deactivatedAt > 0);
  assert.equal(await verifiedDashboardAccess(ghlRequest, env, openStore), null);
  assert.equal(await verifiedDashboardAccess(slackRequest, env, openStore), null);
  const directory = await accessDirectory(env, openStore);
  assert.equal(linkedIdentity(env, 'T123:U123', directory), null);
  assert.deepEqual(slackAllowed(directory, { SLACK_ALLOWED_USERS: 'U123' }), []);
  assert.equal((await rpc(env, issued.key, 'tools/list', {}, {}, options)).status, 401);
  assert.equal((await save({ expectedVersion: 2, value: { [bossId]: after[bossId] } })).status, 400, 'records are offboarded, never deleted');
  assert.equal((await save({ expectedVersion: 2, rollback: 1 })).status, 400);
  assert.equal((await save({ expectedVersion: 2, value: { ...after, [uid]: { ...after[uid], active: true } } })).status, 200);
  // Reactivation needs fresh sign-ins and a fresh key. Old ones stay dead.
  assert.equal((await rpc(env, issued.key, 'tools/list', {}, {}, options)).status, 401);
  assert.equal(await verifiedDashboardAccess(ghlRequest, env, openStore), null);
  assert.equal(await verifiedDashboardAccess(slackRequest, env, openStore), null);
  while (Date.now() <= after[uid].deactivatedAt) await new Promise(resolve => setTimeout(resolve, 1)); // a key from the same millisecond stays dead
  const fresh = await (await post('/api/keys', keys, { action: 'create', uid, roles: ['viewer'] }, admin)).json();
  assert.equal((await rpc(env, fresh.key, 'tools/list', {}, {}, options)).status, 200);
  assert.equal((await rpc(env, serviceKey, 'tools/list', {}, {}, options)).status, 200);
});

test('MCP checks origins, protocol headers, envelopes and quotas; deadline aborts downstream work', async () => {
  const env = { MCP_KEY: 'admission-fixture-key', MCP_RATE_PER_MINUTE: '6', MCP_CLIENT_CONCURRENCY: '1', MCP_TOOL_TIMEOUT_MS: '25', MCP_TOOL_LOGS: 'off', MCP_MAIL_TOKEN: 'read' };
  const key = env.MCP_KEY;
  assert.equal((await rpc(env, key, 'tools/list', {}, { origin: 'https://other.example' })).status, 403);
  assert.equal((await rpc(env, key, 'tools/list', {}, { 'mcp-protocol-version': 'unsupported' })).status, 400);
  const bad = await mcp(new Request(origin + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + key }, body: '{"jsonrpc":"2.0","id":{},"method":"ping"}' }), { env });
  assert.equal(bad.status, 400);
  const invalid = await (await rpc(env, key, 'tools/call', { name: 'a2z_mail_read', arguments: { id: 123 } })).json();
  assert.equal(invalid.result.isError, true);
  let started, aborted = false;
  const entered = new Promise(resolve => { started = resolve; });
  const fetchImpl = (_, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json({})), 1000);
    signal.addEventListener('abort', () => { clearTimeout(timer); aborted = true; reject(signal.reason); }, { once: true });
    started();
  });
  const first = rpc(env, key, 'tools/call', { name: 'a2z_mail_read', arguments: { id: 'x' } }, {}, { fetchImpl });
  await entered;
  assert.equal((await rpc(env, key, 'tools/list', {})).status, 429);
  const result = await (await first).json();
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /deadline/);
  assert.equal(aborted, true);
  assert.equal((await rpc(env, key, 'ping', {})).status, 200);
  assert.equal((await rpc(env, key, 'ping', {})).status, 200);
  assert.equal((await rpc(env, key, 'ping', {})).status, 200);
  assert.equal((await rpc(env, key, 'ping', {})).status, 429);
  assert.equal((await ready(new Request(origin + '/ready'), { env: { DATA_MODE: 'sample', MCP_KEY: key } })).status, 200);
});

test('transient refresh retains last-good values and the private snapshot survives a fresh module instance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a2z-prod-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envExtra = { A2Z_STORE_DIR: dir, DATA_MODE: 'test', METRIC_HISTORY: 'off', REPORT_PERSIST_CACHE: '1' };
  const world = makeWorld('prod-snapshot', envExtra, { estimating: 0, dispatch: 0, ledger: 0, ghl: 0, twilio: 0, netlify: 0 });
  let fail = false;
  t.mock.method(globalThis, 'fetch', (raw, options) => fail && new URL(raw).hostname === 'estimating.test' ? Promise.resolve(new Response('', { status: 503 })) : world.fetchStub(raw, options));
  const baseline = await report({}, world.env);
  assert.equal(baseline.system.sources.estimating.status, 'ok');
  fail = true;
  await refreshReport(world.env);
  const degraded = await report({}, world.env);
  assert.equal(degraded.system.sources.estimating.status, 'error');
  assert.equal(degraded.system.sources.estimating.stale, true);
  assert.deepEqual(degraded.kpis.funnel, baseline.kpis.funnel);
  assert.equal(degraded.system.sources.estimating.lastSuccessAt, baseline.system.sources.estimating.checkedAt);
  const file = join(dir, 'report-snapshot.json');
  let snapshot;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { snapshot = JSON.parse(await readFile(file, 'utf8')); } catch { /* wait for atomic snapshot write */ }
    if (snapshot?.sources?.estimating?.stale) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(snapshot?.sources?.estimating?.stale, true);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const counts = { ...world.calls };
  const restarted = await import('../netlify/functions/lib/report.mjs?restart-fixture');
  const restored = await restarted.report({}, world.env);
  assert.deepEqual(restored.kpis.funnel, baseline.kpis.funnel);
  assert.deepEqual(world.calls, counts);
});

test('legacy stored directories import missing allowlisted people before the managed cutover', async () => {
  clearUsersCache();
  const store = memoryAdapter();
  const openStore = async () => store;
  const env = { DASHBOARD_KEY: adminKey, GHL_APP_SHARED_SECRET: 'fixture', GHL_SESSION_SECRET: 'fixture-session-secret-at-least-32',
    GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'legacy-ghl', SLACK_ALLOWED_USERS: 'U999', A2Z_LEGACY_SHARED_KEY: '1' };
  await store.setJSON('config:users', { version: 1, versions: [{ version: 1, at: new Date().toISOString(), value: { [uid]: { name: 'Existing', active: true, roles: ['admin'] } } }] });
  const identity = { userId: 'legacy-ghl', companyId: 'company', activeLocation: 'location' };
  const old = createMarketplaceSession(identity, env, Date.now() - 100).token;
  const request = token => new Request(origin, { headers: { 'x-a2z-session': token } });
  assert.ok(await verifiedDashboardAccess(request(old), env, openStore));
  const history = await (await behavior(new Request(origin + '/api/behavior', { headers: { 'x-a2z-key': adminKey } }), { env, openStore })).json();
  const records = history.users.editorUsers;
  assert.equal(Object.values(records).some(user => user.ghlUserId === 'legacy-ghl'), true);
  assert.equal(Object.values(records).some(user => user.slackUserId === 'U999'), true);
  const saved = await behavior(new Request(origin + '/api/behavior', { method: 'POST', headers: { origin, 'Content-Type': 'application/json', 'x-a2z-key': adminKey },
    body: JSON.stringify({ key: 'users', expectedVersion: 1, value: records }) }), { env, openStore });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).managed, true);
  assert.equal(await verifiedDashboardAccess(request(old), env, openStore), null);
  assert.ok(await verifiedDashboardAccess(request(createMarketplaceSession(identity, env).token), env, openStore));
});

test('admin endpoints refuse unauthenticated calls, and a non-admin Slack sender cannot change users', async () => {
  clearUsersCache();
  const store = memoryAdapter();
  const openStore = async () => store;
  const env = { DASHBOARD_KEY: adminKey, DATA_MODE: 'sample', SLACK_ALLOWED_USERS: 'U0WORKER' };
  const { default: slackLink } = await import('../netlify/functions/slack-link.mjs');
  const { default: usersImport } = await import('../netlify/functions/users-import.mjs');
  const bare = (path, method = 'GET') => new Request(origin + path, { method, headers: { origin, 'Content-Type': 'application/json' }, ...(method === 'POST' && { body: '{}' }) });
  // Each handler must await the dashboard guard. An un-awaited guard would let these through.
  assert.equal((await keys(bare('/api/keys'), { env, openStore })).status, 401);
  assert.equal((await keys(bare('/api/keys', 'POST'), { env, openStore })).status, 401);
  assert.equal((await slackLink(bare('/api/slack-link'), { env, openStore })).status, 401);
  assert.equal((await usersImport(bare('/api/users/import', 'POST'), { env, openStore })).status, 401);

  const value = { [uid]: { name: 'Admin', active: true, roles: ['admin'], ghlUserId: 'ghl-admin', slackUserId: 'U0ADMIN' },
    u_klmnopqrst: { name: 'Crew', active: true, roles: [], slackUserId: 'U0CREW' } };
  const save = (headers, body, internal = false) => {
    const req = new Request(origin + '/api/behavior', { method: 'POST', headers: {
      origin, 'Content-Type': 'application/json', 'x-a2z-key': adminKey, ...headers }, body: JSON.stringify({ key: 'users', ...body }) });
    return behavior(internal ? markSlackRequest(req, headers['x-a2z-slack-user']) : req, { env, openStore });
  };
  const first = await save({}, { expectedVersion: 0, value });
  assert.equal(first.status, 200);
  // The first managed save carries over the legacy SLACK_ALLOWED_USERS person instead of dropping them.
  const saved = (await first.json()).versions[0].value;
  assert.ok(Object.values(saved).some(user => user.slackUserId === 'U0WORKER'));
  const promote = { ...saved, u_klmnopqrst: { ...saved.u_klmnopqrst, roles: ['admin'] } };
  assert.equal((await save({ 'x-a2z-slack-user': 'U0CREW' }, { expectedVersion: 1, value: promote }, true)).status, 403, 'a mapped non-admin cannot promote themself');
  assert.equal((await save({ 'x-a2z-slack-user': 'U0ADMIN' }, { expectedVersion: 1, value: promote }, true)).status, 200, 'a mapped Slack admin can');
});
