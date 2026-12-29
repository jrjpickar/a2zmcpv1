// The ways in: wrong-key limit, people turned off, removed Slack admins, worker replays, writes from other sites.
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createAdminSessionHandler } from '../netlify/functions/admin-session.mjs';
import alerts from '../netlify/functions/alerts.mjs';
import ask from '../netlify/functions/ask.mjs';
import { createContractsHandler } from '../netlify/functions/contracts.mjs';
import donutRelease from '../netlify/functions/donut-release.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import { createSlackWorkerHandler } from '../netlify/functions/slack-worker-background.mjs';
import { newAdminSession } from '../netlify/functions/lib/admin-session.mjs';
import { clearWrongKeys } from '../netlify/functions/lib/auth-limit.mjs';
import { slackSigningKey, verifiedDashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { workerSignature } from '../netlify/functions/lib/slack.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { createKey, revokeKey } from '../netlify/functions/lib/user-keys.mjs';

const KEY = 'dashboard-key-sample-0123456789', MCP = 'mcp-key-sample-0123456789', ORIGIN = 'https://ops.example';
const env = { DATA_MODE: 'sample', DASHBOARD_KEY: KEY, MCP_KEY: MCP, A2Z_ADMIN_ORIGIN: ORIGIN };
beforeEach(() => { clearWrongKeys(); clearUsersCache(); });
const from = (path, ip, headers = {}, body) => new Request(ORIGIN + path, { method: body ? 'POST' : 'GET', headers: { ...(ip && { 'x-nf-client-connection-ip': ip }), 'content-type': 'application/json', ...headers }, ...(body && { body: JSON.stringify(body) }) });
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const callMcp = (key, ip, options = { env }) => mcp(from('/mcp', ip, { authorization: 'Bearer ' + key }, list), { audit() {}, openStore: async () => memoryAdapter(), ...options });

test('30 different wrong keys from one address close every door for it, and only for it', async () => {
  for (let i = 0; i < 30; i++) assert.equal((await callMcp('wrong-key-number-' + i, '203.0.113.5')).status, 401);
  assert.equal((await callMcp(MCP, '203.0.113.5')).status, 429, 'also with the right key');
  assert.equal((await donutRelease(from('/api/donut/release', '203.0.113.5', { authorization: 'Bearer ' + MCP }), { env })).status, 429);
  assert.equal(await verifiedDashboardAccess(from('/api/x', '203.0.113.5', { 'x-a2z-key': KEY }), env), null);
  const unlock = createAdminSessionHandler({ env });
  assert.equal((await unlock(from('/api/admin-session', '203.0.113.5', { origin: ORIGIN, 'x-a2z-key': KEY }, { action: 'unlock' }))).status, 429);
  assert.equal((await callMcp(MCP, '203.0.113.6')).status, 200, 'another address');
  assert.equal((await callMcp(MCP, null)).status, 200, 'a call inside the process');
});

test('one old key sent again and again does not lock out the office; wrong dashboard keys count too', async () => {
  for (let i = 0; i < 60; i++) await callMcp('the-same-expired-key', '203.0.113.7');
  assert.equal((await callMcp(MCP, '203.0.113.7')).status, 200);
  for (let i = 0; i < 30; i++) await verifiedDashboardAccess(from('/api/x', '203.0.113.8', { 'x-a2z-key': 'wrong-dashboard-' + i }), env);
  assert.equal(await verifiedDashboardAccess(from('/api/x', '203.0.113.8', { 'x-a2z-key': KEY }), env), null);
  assert.ok(await verifiedDashboardAccess(from('/api/x', '203.0.113.9', { 'x-a2z-key': KEY }), env));
});

const person = { uid: 'u_aaaaaaaaaa', name: 'Dana Sample', ghlUserId: 'user-dana', slackUserId: 'U0DANA001', deskAdmin: false, roles: ['admin'], active: true, accessManaged: true };
const saveUsers = (store, user) => store.setJSON('config:users', { versions: [{ value: [user] }], managed: true });

test('a key stops at the next call when it is revoked or its person is turned off, with the directory still cached', async () => {
  const store = memoryAdapter(), options = { env, openStore: async () => store };
  await saveUsers(store, person);
  const directory = { userByUid: () => person };
  const one = await createKey(store, { uid: person.uid, roles: ['dispatcher'] }, { directory, env }), two = await createKey(store, { uid: person.uid, roles: ['dispatcher'] }, { directory, env });
  assert.equal((await callMcp(one.key, null, options)).status, 200);
  await revokeKey(store, one.id);
  assert.equal((await callMcp(one.key, null, options)).status, 401);
  assert.equal((await callMcp(two.key, null, options)).status, 200);
  await saveUsers(store, { ...person, active: false });
  assert.equal((await callMcp(two.key, null, options)).status, 401);
});

test('contracts: a Slack admin who was removed loses the portal, with the cookie still in date', async () => {
  const store = memoryAdapter(), calls = [];
  await saveUsers(store, person);
  const handler = createContractsHandler({ env: { ...env, SLACK_SIGNING_SECRET: 'fixture-slack-secret', ESTIMATING_URL: 'https://desk.example', ESTIMATING_ACTION_KEY: 'desk-key-sample-1234' }, openStore: async () => store,
    fetchImpl: async url => { calls.push(url); return Response.json({ files: [] }); } });
  const cookie = newAdminSession(slackSigningKey({ SLACK_SIGNING_SECRET: 'fixture-slack-secret' }), person.slackUserId).split(';')[0];
  const ask = () => handler(from('/api/contracts', null, { origin: ORIGIN, cookie }, { action: 'list', jobId: 'AbCdEfGhIjKlMnOp' }));
  assert.equal((await ask()).status, 200);
  await saveUsers(store, { ...person, roles: [] });
  clearUsersCache();
  assert.equal((await ask()).status, 401);
  assert.equal(calls.length, 1);
});

test('Slack worker: a signature is good for 5 minutes, each event runs once, and no secret means no entry', async () => {
  const store = memoryAdapter(), ran = [], secret = 'slack-signing-secret-sample';
  const make = (over = {}) => createSlackWorkerHandler({ env: { SLACK_BOT_TOKEN: 'xoxb-sample', SLACK_SIGNING_SECRET: secret }, openStore: async () => store, run: async event => { ran.push(event.text); }, ...over });
  const body = JSON.stringify({ id: 'Ev1', event: { text: 'hi' } });
  const send = (handler, signature, text = body) => handler(new Request(ORIGIN + '/.netlify/functions/slack-worker-background', { method: 'POST', headers: { 'x-a2z-slack-worker': signature }, body: text }));
  assert.equal((await send(make(), workerSignature(secret, body))).status, 202);
  assert.equal((await send(make(), workerSignature(secret, body))).status, 202, 'another instance, the same event');
  assert.deepEqual(ran, ['hi']);
  assert.equal((await send(make(), workerSignature(secret, body, Date.now() - 6 * 60000))).status, 401, 'old');
  assert.equal((await send(make(), workerSignature(secret, body), body.replace('hi', 'ho'))).status, 401, 'changed');
  assert.equal((await send(make({ env: {} }), workerSignature('', body))).status, 401, 'no secret set');
  await send(make({ openStore: async () => { throw new Error('down'); } }), workerSignature(secret, body));
  assert.deepEqual(ran, ['hi', 'hi'], 'storage trouble does not stop Slack answers');
});

test('alerts and ask: a write from another site is refused', async () => {
  const bad = { origin: 'https://evil.example', 'x-a2z-key': KEY };
  assert.equal((await alerts(from('/api/alerts', null, bad, { action: 'check' }), { env, store: null })).status, 403);
  assert.equal((await ask(from('/api/ask', null, bad, { question: 'hi' }), { env })).status, 403);
});
