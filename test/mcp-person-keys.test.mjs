// Admin-made per-person keys: /api/keys (make, list, revoke) and the MCP sign-in with them.
import assert from 'node:assert/strict';
import test from 'node:test';
import keys from '../netlify/functions/keys.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { ROLES } from '../netlify/functions/lib/actions.mjs';

const base = 'http://127.0.0.1:8888';
const DASH = 'test-dashboard-key-0123456789';
const person = (uid, name, ghl, slack, extra = {}) => ({ uid, name, ghlUserId: ghl, slackUserId: slack, deskAdmin: false, roles: [], active: true, ...extra });
const USERS = [person('u_aaaaaaaaaa', 'Admin (sample)', 'g-admin', 'U0ADMIN', { roles: ['admin'] }), person('u_bbbbbbbbbb', 'Dana (sample)', 'g-dana', 'U0DANA'),
  person('u_cccccccccc', 'Gone (sample)', 'g-gone', 'U0GONE', { active: false })];
const env = (extra = {}) => ({ DASHBOARD_KEY: DASH, A2Z_LEGACY_SHARED_KEY: '1', MCP_KEY: 'main-mcp-key-at-least-sixteen', DATA_MODE: 'sample', A2Z_USERS: JSON.stringify(USERS), ...extra });
const setup = () => { clearUsersCache(); const store = memoryAdapter(); return { store, openStore: async () => store }; };
const admin = (e, openStore, body, method = 'POST') => keys(new Request(base + '/api/keys', { method, headers: { origin: base, 'content-type': 'application/json', 'x-a2z-key': DASH },
  ...(method === 'POST' && { body: JSON.stringify(body) }) }), { env: e, openStore });
const rpc = (e, openStore, token, method, params, audit) => mcp(new Request(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env: e, openStore, audit }).then(async r => ({ status: r.status, body: await r.json() }));
const make = async (e, openStore, body) => (await admin(e, openStore, { action: 'create', uid: 'u_bbbbbbbbbb', roles: ['viewer'], ...body })).json();

test('admin makes a key: shown once, only a hash is stored, list never shows it', async () => {
  const { store, openStore } = setup(); const e = env();
  const response = await admin(e, openStore, { action: 'create', uid: 'u_bbbbbbbbbb', roles: ['viewer', 'dispatcher'], label: 'Dana Mac' });
  assert.equal(response.status, 201);
  const made = await response.json();
  assert.match(made.key, /^a2z_[\w-]{43}$/);
  assert.deepEqual([made.uid, made.roles, made.label, made.status], ['u_bbbbbbbbbb', ['viewer', 'dispatcher'], 'Dana Mac', 'active']);
  const days = (Date.parse(made.expires) - Date.now()) / 86400000;
  assert.ok(days > 89 && days < 91, 'default 90 days');
  assert.ok(!JSON.stringify([...store.items.values()]).includes(made.key), 'the key is not stored');
  assert.match(store.items.get('config:keys').data.keys[0].sha256, /^[a-f0-9]{64}$/);
  const listed = await (await admin(e, openStore, null, 'GET')).json();
  assert.equal(listed.keys.length, 1);
  assert.ok(!JSON.stringify(listed).includes(made.key) && !JSON.stringify(listed).includes('sha256'));
  assert.deepEqual(listed.roles, ['viewer', 'dispatcher', 'estimator', 'comms', 'admin']);
});

test('admin rules: bad person, bad roles, bad expiry, shared key after rollout, no origin', async () => {
  const { openStore } = setup(); const e = env();
  const bad = async body => { const r = await admin(e, openStore, { action: 'create', uid: 'u_bbbbbbbbbb', roles: ['viewer'], ...body }); assert.equal(r.status, 400, JSON.stringify(body)); return (await r.json()).error; };
  assert.match(await bad({ uid: 'u_cccccccccc' }), /not an active user/); // deactivated
  assert.match(await bad({ uid: 'u_zzzzzzzzzz' }), /not an active user/);
  assert.match(await bad({ roles: [] }), /Choose one or more roles/);
  assert.match(await bad({ roles: ['owner'] }), /Choose one or more roles/);
  assert.match(await bad({ expires: '2020-01-01' }), /Expiry/);
  assert.match(await bad({ expires: '2999-01-01' }), /Expiry/);
  assert.match(await bad({ label: 'x'.repeat(61) }), /Label/);
  assert.equal((await admin(e, openStore, { action: 'nope' })).status, 400);
  clearUsersCache();
  const strict = env({ A2Z_LEGACY_SHARED_KEY: undefined });
  const refused = await admin(strict, openStore, { action: 'create', uid: 'u_bbbbbbbbbb', roles: ['viewer'] });
  assert.equal(refused.status, 403); assert.match((await refused.json()).error, /individual admin/);
  const noOrigin = await keys(new Request(base + '/api/keys', { method: 'POST', headers: { 'content-type': 'application/json', 'x-a2z-key': DASH }, body: '{}' }), { env: e, openStore });
  assert.equal(noOrigin.status, 403);
  clearUsersCache();
  const empty = env({ A2Z_USERS: '' });
  assert.match((await (await admin(empty, openStore, { action: 'create', uid: 'u_bbbbbbbbbb', roles: ['viewer'] })).json()).error, /Add people/);
});

test('five active keys per person at most', async () => {
  const { openStore } = setup(); const e = env();
  for (let i = 0; i < 5; i++) assert.equal((await admin(e, openStore, { action: 'create', uid: 'u_bbbbbbbbbb', roles: ['viewer'] })).status, 201);
  const sixth = await admin(e, openStore, { action: 'create', uid: 'u_bbbbbbbbbb', roles: ['viewer'] });
  assert.equal(sixth.status, 400); assert.match((await sixth.json()).error, /5 active keys/);
  assert.equal((await admin(e, openStore, { action: 'create', uid: 'u_aaaaaaaaaa', roles: ['admin'] })).status, 201);
});

test('one key signs a person in: roles combine, identity comes from the directory, Jose acts as their GHL user', async () => {
  const { openStore } = setup(); const e = env();
  const { key } = await make(e, openStore, { roles: ['dispatcher', 'estimator'] });
  const who = (await rpc(e, openStore, key, 'tools/call', { name: 'whoami', arguments: {} })).body.result.structuredContent;
  const { access, ...identity } = who;
  assert.deepEqual(identity, { id: 'u_bbbbbbbbbb', display: 'Dana (sample)', role: 'dispatcher', roles: ['dispatcher', 'estimator'], ghlUserId: 'g-dana', slackUserId: 'U0DANA', slackLinked: false,
    accounts: { estimating: { linked: true, ghlUserId: 'g-dana' }, dispatch: { linked: true, ghlUserId: 'g-dana' }, email: { address: null, source: 'ghl-users', lookup: 'not_configured' } },
    scopes: [...new Set([...ROLES.dispatcher, ...ROLES.estimator])] });
  assert.deepEqual([access.mail.code, access.brain.code, access.conversations.code], ['mailbox_off', 'brain_off', 'no_comms_role']);
  assert.ok(!who.scopes.includes('mail:draft') && !who.scopes.includes('desk:write') && !who.scopes.includes('mail:read'));
  const list = (await rpc(e, openStore, key, 'tools/list')).body.result.tools.map(t => t.name);
  assert.ok(list.includes('whoami') && !list.includes('a2z_mail_create_draft'));
  assert.ok(!list.includes('jose_desk_preview') && !list.includes('jose_desk_confirm'), 'no Desk write tool without desk:write');
});

test('revoke is instant; expired, deactivated person, unknown and tampered keys get 401', async () => {
  const { store, openStore } = setup(); const e = env();
  const dana = await make(e, openStore, {});
  assert.equal((await rpc(e, openStore, dana.key, 'tools/list')).status, 200);
  const revoked = await admin(e, openStore, { action: 'revoke', id: dana.id });
  assert.equal((await revoked.json()).status, 'revoked');
  assert.equal((await rpc(e, openStore, dana.key, 'tools/list')).status, 401);
  assert.equal((await (await admin(e, openStore, null, 'GET')).json()).keys[0].status, 'revoked');
  assert.equal((await admin(e, openStore, { action: 'revoke', id: 'k_zzzzzzzz' })).status, 400);
  // expired
  const old = await make(e, openStore, {});
  store.items.get('config:keys').data.keys.find(k => k.id === old.id).expires = '2020-01-01T00:00:00.000Z';
  assert.equal((await rpc(e, openStore, old.key, 'tools/list')).status, 401);
  // deactivated person: the key stops working when the directory says so
  const fresh = await make(e, openStore, {});
  const off = env({ A2Z_USERS: JSON.stringify(USERS.map(u => (u.uid === 'u_bbbbbbbbbb' ? { ...u, active: false } : u))) });
  clearUsersCache();
  assert.equal((await rpc(off, openStore, fresh.key, 'tools/list')).status, 401);
  clearUsersCache();
  assert.equal((await rpc(e, openStore, fresh.key, 'tools/list')).status, 200);
  assert.equal((await rpc(e, openStore, fresh.key.slice(0, -1) + (fresh.key.endsWith('A') ? 'B' : 'A'), 'tools/list')).status, 401);
  assert.equal((await rpc(e, openStore, 'a2z_notarealkey0123456789abcdef', 'tools/list')).status, 401);
});

test('existing MCP_KEY keeps working and never opens the store; storage failure does not open a door', async () => {
  const e = env();
  let opened = 0;
  const openStore = async () => { opened++; throw new Error('store down'); };
  assert.equal((await rpc(e, openStore, e.MCP_KEY, 'tools/list')).status, 200);
  assert.equal((await rpc(e, openStore, 'plain-wrong-token-0123456789', 'tools/list')).status, 401);
  assert.equal(opened, 0, 'only a2z_ keys read the store');
  assert.equal((await rpc(e, openStore, 'a2z_notarealkey0123456789abcdef', 'tools/list')).status, 401);
  assert.equal(opened, 1);
});

test('audit names the person, not the key', async () => {
  const { openStore } = setup(); const e = env();
  const { key } = await make(e, openStore, {});
  const lines = [];
  await rpc(e, openStore, key, 'tools/call', { name: 'whoami', arguments: {} }, line => lines.push(line));
  assert.deepEqual(lines.map(l => [l.user, l.tool, l.ok]), [['u_bbbbbbbbbb', 'whoami', true]]);
  assert.ok(!JSON.stringify(lines).includes(key));
});
