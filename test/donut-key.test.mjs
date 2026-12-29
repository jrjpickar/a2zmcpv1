// DONUT_KEY: owner read and write key. Opens the dashboard (admin view) and Call Jose, acts as the configured Desk operator.
// Fixtures only: made up hex keys and users. No live services.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import ask from '../netlify/functions/ask.mjs';
import behavior from '../netlify/functions/behavior.mjs';
import voice from '../netlify/functions/voice.mjs';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { dashboardAccess, donutKey } from '../netlify/functions/lib/dashboard-auth.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache, createDirectory, parseUsers, resolveActor } from '../netlify/functions/lib/users.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { post } from './jarvis-helpers.mjs';

const DONUT = 'c0ffee00'.repeat(4);            // 32 hex characters
const DONUT64 = 'ab12cd34'.repeat(8);          // 64 hex characters (openssl rand -hex 32)
const base = 'http://127.0.0.1:8888';
const USERS = [
  { uid: 'u_aaaaaaaaaa', name: 'Owner', ghlUserId: 'owner-ghl', slackUserId: null, deskAdmin: true, roles: ['admin'], active: true },
  { uid: 'u_bbbbbbbbbb', name: 'Other', ghlUserId: 'other-ghl', slackUserId: null, deskAdmin: false, roles: [], active: true },
];
const baseEnv = (extra = {}) => ({ DATA_MODE: 'sample', DASHBOARD_KEY: 'test-dashboard-key-0123456789', DONUT_KEY: DONUT, MCP_KEY: 'test-internal-mcp-key',
  VOICE_ENABLED: '1', VOICE_ORIGIN: base, VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'test-groq', A2Z_USERS: JSON.stringify(USERS),
  ESTIMATING_DASHBOARD_USER_ID: 'owner-ghl', ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'local-fixture', ...extra });
const req = (key, headers = {}) => new Request('https://ops.test/api/x', { headers: { 'x-a2z-key': key, ...headers } });

test('key format: only 32 to 128 hex characters count, and the shared dashboard key still works', () => {
  assert.equal(donutKey({ DONUT_KEY: DONUT }), DONUT);
  assert.equal(donutKey({ DONUT_KEY: DONUT64 }), DONUT64);
  for (const bad of [undefined, '', 'c0ffee00'.repeat(3), 'not-hex-'.repeat(8), 'g'.repeat(32), DONUT + 'z']) assert.equal(donutKey({ DONUT_KEY: bad }), null, String(bad));
  const env = baseEnv();
  assert.deepEqual(dashboardAccess(req(DONUT), env), { admin: true, mailbox: true, donut: true });
  assert.equal(dashboardAccess(req(DONUT.replace(/.$/, '1')), env), null);
  assert.equal(dashboardAccess(req(DONUT.slice(0, 31)), env), null);
  assert.equal(dashboardAccess(req(''), env), null);
  assert.equal(dashboardAccess(req(DONUT), { ...env, DONUT_KEY: 'short' }), null, 'an invalid configured key opens nothing');
  assert.equal(dashboardAccess(req(DONUT), { ...env, DONUT_KEY: undefined }), null);
  assert.equal(dashboardAccess(req(env.DASHBOARD_KEY), env).donut, undefined);
  assert.equal(dashboardAccess(req(DONUT, { 'x-a2z-slack-user': 'U0FORGED' }), env).slackUserId, undefined, 'the owner key cannot name a Slack sender');
});

test('identity: the owner key acts as the configured operator and is not the shared key', () => {
  const directory = createDirectory(parseUsers(USERS));
  const owner = resolveActor({ admin: true, mailbox: true, donut: true }, baseEnv(), directory);
  assert.equal(owner.deskActor, 'owner-ghl');
  assert.equal(owner.uid, 'u_aaaaaaaaaa');
  assert.ok(!owner.shared);
  assert.equal(owner.deskAccess.admin, true, 'deskAdmin operator can write');
  const reader = resolveActor({ admin: true, mailbox: true, donut: true }, baseEnv({ ESTIMATING_DASHBOARD_USER_ID: 'other-ghl' }), directory);
  assert.equal(reader.deskAccess.admin, false, 'a non-deskAdmin operator stays read only on Desk writes');
  const none = resolveActor({ admin: true, mailbox: true, donut: true }, baseEnv({ ESTIMATING_DASHBOARD_USER_ID: '' }), directory);
  assert.equal(none.deskActor, null);
  const gone = createDirectory(parseUsers(USERS.map(u => (u.uid === 'u_aaaaaaaaaa' ? { ...u, active: false } : u))));
  assert.ok(resolveActor({ admin: true, mailbox: true, donut: true }, baseEnv(), gone).denied, 'a deactivated operator is denied');
  // Operator not in the directory: the shared key is refused, the owner key still acts as that operator.
  const outside = baseEnv({ ESTIMATING_DASHBOARD_USER_ID: 'outside-ghl' });
  const shared = resolveActor({ admin: true, mailbox: true }, outside, directory);
  assert.equal(shared.shared, true);
  assert.equal(shared.sharedAllowed, false);
  const viaOwner = resolveActor({ admin: true, mailbox: true, donut: true }, outside, directory);
  assert.equal(viaOwner.deskActor, 'outside-ghl');
  assert.ok(!viaOwner.shared);
});

test('dashboard chat: the owner key reads the Desk as the operator; the shared key is still refused', async () => {
  clearUsersCache();
  const calls = [];
  const env = baseEnv({ A2Z_OWNER_GHL_USER_ID: 'outside-ghl', ESTIMATING_DASHBOARD_USER_ID: 'outside-ghl' });
  const handler = createJarvisHandler({ env, openStore: async () => memoryAdapter(),
    fetchImpl: async (_url, init) => { calls.push(JSON.parse(init.body)); return Response.json({ job: { id: 'j1', name: 'Fixture St' }, facts: [{ label: 'Current Desk stage', value: 'Proposal Sent', source: 'Desk' }], links: [] }); } });
  const send = key => handler(post('/api/jarvis', { role: 'main', prompt: "what's next on Fixture St", newThread: true }, { 'x-a2z-key': key })).then(r => r.json());
  const owner = await send(DONUT);
  assert.match(owner.answer, /Proposal Sent/);
  assert.equal(calls[0].actor, 'outside-ghl');
  const shared = await send(env.DASHBOARD_KEY);
  assert.match(shared.error || shared.answer, /personal sign-in|shared dashboard key is not a person/);
  assert.equal(calls.length, 1);
});

test('admin view: the owner key can change users when its operator is a named admin, and the shared key cannot', async () => {
  clearUsersCache();
  const env = baseEnv();
  const store = { async getWithMetadata() { return null; }, async setJSON() { return { modified: true }; }, async get() { return null; }, async list() { return { blobs: [] }; } };
  const call = key => behavior(post('/api/behavior', { key: 'users', value: [] }, { 'x-a2z-key': key }), { env, openStore: async () => store });
  assert.equal((await call(env.DASHBOARD_KEY)).status, 403);
  assert.notEqual((await call(DONUT)).status, 403);
  clearUsersCache();
  const unmapped = { ...env, ESTIMATING_DASHBOARD_USER_ID: '' };
  const blocked = await behavior(post('/api/behavior', { key: 'users', value: [] }, { 'x-a2z-key': DONUT }), { env: unmapped, openStore: async () => store });
  assert.equal(blocked.status, 403, 'an owner key with no named operator cannot edit users');
});

function voiceRig(extra = {}) {
  clearUsersCache();
  const env = baseEnv(extra);
  const context = { env, store: memoryStore(), async fetchImpl(url) {
    if (String(url).includes('groq.com')) return Response.json({ choices: [{ message: { content: 'Sample runway is about four months.' } }] });
    return Response.json({ choices: [{ message: { content: 'Sample runway is about four months.' } }] });
  } };
  const call = (action, data, headers) => (action === 'turn' ? ask : voice)(new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) }), context);
  return { env, call };
}

test('Call Jose: the owner key opens a call and takes turns; the shared key still cannot once users exist', async () => {
  const f = voiceRig();
  assert.equal((await f.call('start', {}, { 'x-a2z-key': f.env.DASHBOARD_KEY })).status, 401);
  const started = await f.call('start', {}, { 'x-a2z-key': DONUT });
  assert.equal(started.status, 200);
  const auth = { 'x-a2z-voice': (await started.json()).token };
  const turn = await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [] }, auth);
  assert.equal(turn.status, 200);
  assert.match((await turn.json()).answer, /runway/i);
  assert.equal((await f.call('start', {}, { 'x-a2z-key': DONUT.replace(/.$/, '1') })).status, 401);
});

test('Call Jose: a running owner call ends when the operator is deactivated or the key is changed', async () => {
  const f = voiceRig();
  const auth = { 'x-a2z-voice': (await (await f.call('start', {}, { 'x-a2z-key': DONUT })).json()).token };
  assert.equal((await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [] }, auth)).status, 200);
  f.env.DONUT_KEY = 'beadfeed'.repeat(4);
  assert.equal((await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [] }, auth)).status, 401);
  f.env.DONUT_KEY = DONUT;
  f.env.A2Z_USERS = JSON.stringify(USERS.map(u => (u.uid === 'u_aaaaaaaaaa' ? { ...u, active: false } : u)));
  clearUsersCache();
  assert.equal((await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [] }, auth)).status, 403);
});

test('standalone server: the owner key signs in to the dashboard with its own session cookie', async t => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'a2z-donut-'));
  const port = 20000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], {
    env: { PATH: process.env.PATH, DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', DATA_MODE: 'sample', SCHEDULER: 'off',
      MCP_AUTH_TOKEN: 'server-test-token-0123456789', DASHBOARD_KEY: 'dashboard-test-key-0123456789', DONUT_KEY: DONUT },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  t.after(() => { child.kill('SIGTERM'); rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 150 && child.exitCode === null && !/A2Z MCP server on port/.test(output); i++) await new Promise(r => setTimeout(r, 100));
  assert.match(output, /A2Z MCP server on port/, 'server must start before login');
  const url = 'http://127.0.0.1:' + port;
  const proxy = { 'x-forwarded-proto': 'https' };
  const login = key => fetch(url + '/login', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ key }),
    headers: { ...proxy, origin: 'null', 'sec-fetch-site': 'same-origin' } });
  assert.equal((await login('f'.repeat(32))).status, 401);
  const response = await login(DONUT);
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie');
  assert.ok(!cookie.includes(DONUT));
  const headers = { ...proxy, cookie: cookie.split(';')[0] };
  assert.equal((await fetch(url + '/', { headers })).status, 200);
  assert.equal((await fetch(url + '/api/metrics', { headers })).status, 200);
  const shared = await login('dashboard-test-key-0123456789');
  assert.equal(shared.status, 303, 'the shared key login is unchanged');
  assert.equal((await fetch(url + '/api/metrics', { headers: { ...proxy, cookie: shared.headers.get('set-cookie').split(';')[0] } })).status, 200);
});

// ---- Slack and admin session ----
import { createHash } from 'node:crypto';
import adminSessionHandler, { createAdminSessionHandler } from '../netlify/functions/admin-session.mjs';
import { issueAdminLink } from '../netlify/functions/lib/admin-session.mjs';

const ORIGIN = 'https://ops.a2z.test';
const slackUsers = [
  { ...USERS[0], slackUserId: 'U0OWNER' },
  { ...USERS[1], slackUserId: 'U0OTHER', roles: ['admin'] },
];
function slackRig() {
  clearUsersCache();
  const data = new Map();
  const store = {
    async setJSON(key, value) { data.set(key, { data: value, etag: String(Math.random()) }); return { modified: true }; },
    async getWithMetadata(key) { return data.get(key) || null; },
  };
  const env = baseEnv({ A2Z_USERS: JSON.stringify(slackUsers), SLACK_ALLOWED_USERS: 'U0OWNER,U0OTHER', A2Z_SLACK_ADMIN_USERS: 'U0OWNER,U0OTHER',
    A2Z_ADMIN_ORIGIN: ORIGIN, A2Z_OWNER_GHL_USER_ID: 'owner-ghl', SLACK_SIGNING_SECRET: 'fixture-slack-signing-secret', DASHBOARD_KEY: 'test-dashboard-key-0123456789' });
  const handler = createAdminSessionHandler({ env, openStore: async () => store });
  const redeem = async slackId => {
    const { link } = await issueAdminLink(store, env, slackId);
    const token = new URL(link).hash.replace('#ticket=', '');
    return handler(new Request(ORIGIN + '/api/admin-session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'redeem', token }) }));
  };
  const unlock = key => handler(new Request(ORIGIN + '/api/admin-session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-a2z-key': key }, body: JSON.stringify({ action: 'unlock' }) }));
  return { env, redeem, unlock };
}
const withCookie = (response, env) => dashboardAccess(new Request(ORIGIN + '/api/x', { headers: { cookie: response.headers.get('set-cookie').split(';')[0] } }), env, createDirectory(parseUsers(JSON.parse(env.A2Z_USERS))));

test('Slack: the owner redeeming a Slack admin link gets an owner session; another Slack admin stays on the dashboard session', async () => {
  const f = slackRig();
  const owner = await f.redeem('U0OWNER');
  assert.equal(owner.status, 200);
  assert.deepEqual(withCookie(owner, f.env), { admin: true, mailbox: false, donut: true, ownerBound: true, slackUserId: 'U0OWNER' });
  const other = await f.redeem('U0OTHER');
  assert.equal(other.status, 200);
  // The Slack admin cookie is person-bound, so it names the admin it was issued to.
  assert.deepEqual(withCookie(other, f.env), { admin: true, mailbox: false, slackUserId: 'U0OTHER' });
  assert.equal(withCookie(other, f.env).donut, undefined);
});

test('Slack: the owner session needs DONUT_KEY, so turning the key off ends it; unlock accepts the key', async () => {
  const f = slackRig();
  const owner = await f.redeem('U0OWNER');
  assert.equal(withCookie(owner, { ...f.env, DONUT_KEY: undefined }), null);
  assert.equal(withCookie(owner, { ...f.env, DONUT_KEY: 'beadfeed'.repeat(4) }), null, 'a rotated key ends old owner sessions');
  const unlocked = await f.unlock(DONUT);
  assert.equal(unlocked.status, 200);
  assert.equal(withCookie(unlocked, f.env).donut, true);
  assert.equal((await f.unlock('f'.repeat(32))).status, 401);
  const noKey = await adminSessionHandler(new Request(ORIGIN + '/api/admin-session', { method: 'GET', headers: { cookie: owner.headers.get('set-cookie').split(';')[0] } }), {});
  assert.equal(noKey.status, 200);
});

test('Slack: the worker never sends DONUT_KEY, and a Slack message containing it is just text for the model', async () => {
  const { createSlackWorker } = await import('../netlify/functions/lib/slack.mjs');
  const keys = [], prompts = [];
  const env = baseEnv({ SLACK_BOT_TOKEN: 'xoxb-test', SLACK_SIGNING_SECRET: 'sig', SLACK_ALLOWED_USERS: 'U0OWNER', A2Z_USERS: JSON.stringify(slackUsers) });
  clearUsersCache();
  const data = new Map();
  const store = { async getWithMetadata(k) { return data.get(k) || null; }, async setJSON(k, v) { data.set(k, { data: v }); return { modified: true }; } };
  const jarvis = async request => { keys.push(request.headers.get('x-a2z-key')); prompts.push((await request.json()).prompt); return Response.json({ answer: 'ok' }); };
  const memory = async request => { keys.push(request.headers.get('x-a2z-key')); return Response.json({ bots: [] }); };
  const work = createSlackWorker({ env, fetchImpl: async () => Response.json({ ok: true }), openStore: async () => store, jarvis, memory });
  await work({ type: 'message', channel_type: 'im', user: 'U0OWNER', text: 'status of the Lacy job', channel: 'D1', ts: '1.0' });
  await work({ type: 'message', channel_type: 'im', user: 'U0STRANGER', text: DONUT, channel: 'D1', ts: '1.1' });
  assert.ok(keys.length >= 2);
  assert.ok(keys.every(key => key === env.DASHBOARD_KEY), 'internal calls use the dashboard key that names the Slack sender');
  assert.ok(!keys.includes(DONUT));
  assert.equal(prompts.length, 1, 'a Slack user who is not allowed gets nothing, whatever they type');
});

test('Call Jose prepare: the owner key passes the warm up step; the shared key is refused once users exist', async () => {
  const f = voiceRig();
  assert.equal((await f.call('prepare', {}, { 'x-a2z-key': DONUT })).status, 200);
  assert.equal((await f.call('prepare', {}, { 'x-a2z-key': f.env.DASHBOARD_KEY })).status, 401);
});

// ---- /mcp ----
import mcp from '../netlify/functions/mcp.mjs';

test('MCP: the owner key as bearer opens every tool and acts as the operator; a wrong or invalid key does not', async () => {
  clearUsersCache();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    if (String(url).includes('jarvis-actions')) return Response.json({ job: { id: 'j1', name: '123 Main St' }, facts: [{ label: 'Current Desk stage', value: 'Contacted', source: 'GHL' }], total: 1 });
    throw new Error('unexpected ' + url);
  };
  const env = baseEnv({ MCP_KEY: 'separate-mcp-key-0123456789', MCP_DESK_WRITE: 'on' });
  const rpc = (method, params, token, e = env) => mcp(new Request('https://ops.test/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env: e, fetchImpl });
  const names = async token => (await (await rpc('tools/list', {}, token)).json()).result.tools.map(t => t.name);
  assert.equal((await rpc('tools/list', {}, DONUT.replace(/.$/, '1'))).status, 401);
  assert.equal((await rpc('tools/list', {}, DONUT, { ...env, DONUT_KEY: 'short' })).status, 401);
  assert.equal((await rpc('tools/list', {}, DONUT, { ...env, DONUT_KEY: undefined })).status, 401);
  const owner = await names(DONUT);
  assert.ok(owner.includes('jose_desk_read') && owner.includes('jose_desk_preview') && owner.includes('jose_desk_confirm'), 'read and write tools');
  // The owner key has everything the main key has, plus the owner-only admin tools (test/donut-mcp.test.mjs). The main key never gets those.
  const shared = await names(env.MCP_KEY);
  assert.deepEqual(owner.filter(name => shared.includes(name)), shared, 'every tool the main MCP key has');
  assert.ok(owner.includes('brain_snapshot') && !shared.includes('brain_snapshot') && !shared.some(name => name.startsWith('donut_')));
  const text = r => r.result.content[0].text;
  const read = await (await rpc('tools/call', { name: 'jose_desk_read', arguments: { query: '123 Main St' } }, DONUT)).json();
  assert.match(text(read), /Contacted/);
  assert.equal(calls.at(-1).body.actor, 'owner-ghl', 'Desk read runs as the configured operator');
  // The shared MCP key still has no Desk access once users exist.
  assert.match(text(await (await rpc('tools/call', { name: 'jose_desk_read', arguments: { query: 'x' } }, env.MCP_KEY)).json()), /not linked to a person/);
  // A non-admin operator can read but not write; a deactivated operator can do neither.
  const reader = { ...env, ESTIMATING_DASHBOARD_USER_ID: 'other-ghl' };
  assert.match(text(await (await rpc('tools/call', { name: 'jose_desk_preview', arguments: { action: 'move_stage', args: { jobId: 'j1', stage: 'contacted' } } }, DONUT, reader)).json()), /not a Desk admin/);
  clearUsersCache();
  const gone = { ...env, A2Z_USERS: JSON.stringify(USERS.map(u => (u.uid === 'u_aaaaaaaaaa' ? { ...u, active: false } : u))) };
  assert.match(text(await (await rpc('tools/call', { name: 'jose_desk_read', arguments: { query: 'x' } }, DONUT, gone)).json()), /not active/);
});
