// Signing in on a phone with your own a2z_ key. All people and keys here are samples.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createAdminSessionHandler } from '../netlify/functions/admin-session.mjs';
import voice, { voiceAccess } from '../netlify/functions/voice.mjs';
import { opensAdminMenu, verifiedDashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { clearWrongKeys } from '../netlify/functions/lib/auth-limit.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { createKey, revokeKey } from '../netlify/functions/lib/user-keys.mjs';
import { clearUsersCache, loadDirectory } from '../netlify/functions/lib/users.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { installHint } from '../public/login.mjs';

const base = 'https://ops.example.ts.net';
const person = (uid, name, ghlUserId, roles, extra = {}) => ({ uid, name, ghlUserId, slackUserId: null, deskAdmin: false, roles, active: true, accessManaged: true, ...extra });
const PEOPLE = [person('u_aaaaaaaaaa', 'Ana Owner', 'g-ana', ['dashboard', 'admin', 'mailbox']), person('u_bbbbbbbbbb', 'Ben Sample', 'g-ben', ['dashboard', 'mailbox']),
  person('u_cccccccccc', 'Cy Sample', 'g-cy', []), person('u_dddddddddd', 'Di Sample', null, ['dashboard'])];

async function world() {
  clearWrongKeys();
  const env = { DASHBOARD_KEY: 'test-dashboard-key-0123456789', GHL_APP_SHARED_SECRET: 'fixture-app', GHL_SESSION_SECRET: 'fixture-session-secret-0123456789abcdef', GHL_MARKETPLACE_COMPANY_ID: 'co',
    GHL_LOCATION_ID: 'loc', A2Z_OWNER_GHL_USER_ID: 'g-ana', VOICE_ENABLED: '1', VOICE_ORIGIN: base, VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'gsk_fixture', MCP_KEY: 'test-internal-mcp-key' };
  const store = memoryAdapter(), openStore = async () => store;
  const setPeople = next => { store.items.set('config:users', { data: { managed: true, versions: [{ value: next }] }, etag: randomUUID() }); clearUsersCache(); };
  setPeople(PEOPLE);
  const makeKey = async (uid, roles) => createKey(store, { uid, roles }, { directory: await loadDirectory({ env, openStore, strict: true, fresh: true }), env });
  const handler = createAdminSessionHandler({ env, openStore });
  const unlock = (key, remember = true, headers = {}) => handler(new Request(base + '/api/admin-session', { method: 'POST',
    headers: { origin: base, 'content-type': 'application/json', 'x-a2z-key': key, 'x-nf-client-connection-ip': '203.0.113.9', ...headers }, body: JSON.stringify({ action: 'unlock', remember }) }));
  const cookieOf = response => response.headers.getSetCookie().find(item => item.startsWith('__Host-a2z-person='));
  const signIn = async key => cookieOf(await unlock(key)).split(';')[0];
  const access = (cookie, { method = 'GET', headers = {} } = {}) => verifiedDashboardAccess(new Request(base + '/api/metrics', { method, headers: { cookie, 'x-a2z-key': '', ...headers } }), env, openStore);
  return { env, store, openStore, setPeople, makeKey, handler, unlock, cookieOf, signIn, access };
}

test('a personal key signs the phone in as that person for 30 days, and the key is not kept', async () => {
  const w = await world();
  const { key } = await w.makeKey('u_bbbbbbbbbb', ['viewer']);
  const response = await w.unlock(' "' + key + '"\n'.trimEnd());
  assert.equal(response.status, 200);
  const set = w.cookieOf(response);
  assert.match(set, /Max-Age=2592000; Path=\/; Secure; HttpOnly; SameSite=Lax/);
  assert.ok(!set.includes(key.slice(4)));
  assert.match(response.headers.getSetCookie().join('\n'), /__Host-a2z-admin=; Max-Age=0/, 'an older sign-in on this device ends');
  assert.match(w.cookieOf(await w.unlock(key, false)), /Max-Age=28800;/);
  const access = await w.access(set.split(';')[0]);
  assert.equal(access.userId, 'g-ben');
  assert.equal(access.mailbox, true);
  assert.equal(access.admin, false);
  const status = await (await w.handler(new Request(base + '/api/admin-session', { headers: { cookie: set.split(';')[0] } }))).json();
  assert.deepEqual(status, { active: true, remembered: true, personal: true });
});

test('revoking the key, or turning the person or the app off, signs only that phone out', async () => {
  const w = await world();
  const ana = await w.makeKey('u_aaaaaaaaaa', ['admin']), ben = await w.makeKey('u_bbbbbbbbbb', ['viewer']), ben2 = await w.makeKey('u_bbbbbbbbbb', ['viewer']);
  const [a, b, b2] = [await w.signIn(ana.key), await w.signIn(ben.key), await w.signIn(ben2.key)];
  await revokeKey(w.store, ben.id);
  assert.equal(await w.access(b), null);
  assert.equal((await w.access(b2)).userId, 'g-ben');
  w.setPeople(PEOPLE.map(user => user.name === 'Ben Sample' ? { ...user, roles: ['mailbox-none'].slice(1) } : user));
  assert.equal(await w.access(b2), null, 'app switched off');
  w.setPeople(PEOPLE.map(user => user.name === 'Ben Sample' ? { ...user, active: false } : user));
  assert.equal(await w.access(b2), null, 'person switched off');
  assert.equal((await w.access(a)).userId, 'g-ana');
});

test('the admin menu needs the owner and an admin key; a smaller key never gives more, on calls too', async () => {
  const w = await world();
  const full = await w.access(await w.signIn((await w.makeKey('u_aaaaaaaaaa', ['admin'])).key));
  const smallCookie = await w.signIn((await w.makeKey('u_aaaaaaaaaa', ['viewer'])).key), small = await w.access(smallCookie);
  const request = new Request(base + '/api/behavior');
  assert.equal(await opensAdminMenu(request, full, w.env, w.openStore), true);
  assert.equal(small.admin, false);
  assert.equal(await opensAdminMenu(request, small, w.env, w.openStore), false);
  const voiceStore = memoryStore(), options = { env: w.env, openStore: w.openStore, store: voiceStore };
  const post = body => voice(new Request(base + '/api/voice', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', cookie: smallCookie }, body: JSON.stringify(body) }), options);
  const opened = await (await post({ action: 'launch' })).json(), { url } = opened;
  assert.ok(url, JSON.stringify(opened));
  for (const body of [{ action: 'start' }, { action: 'start', launch: url.split('launch=')[1] }]) {
    const started = await (await post(body)).json();
    assert.ok(started.token, JSON.stringify(started));
  }
  const directory = await loadDirectory({ env: w.env, openStore: w.openStore, strict: true });
  const session = { userId: 'g-ana', companyId: 'co', activeLocation: 'loc' };
  assert.equal(voiceAccess(session, w.env, directory).admin, true);
  assert.equal(voiceAccess({ ...session, limited: true }, w.env, directory).admin, false);
});

test('clear answers for a wrong key, no HighLevel link and app switched off; forged or foreign requests are refused', async () => {
  const w = await world();
  const say = async key => { const response = await w.unlock(key); return [response.status, (await response.json()).error]; };
  assert.match((await say('a2z_' + 'x'.repeat(43))).join(' '), /^401 .*Copy the whole key/);
  assert.match((await say((await w.makeKey('u_dddddddddd', ['viewer'])).key)).join(' '), /^403 .*not linked to HighLevel/);
  assert.match((await say((await w.makeKey('u_cccccccccc', ['viewer'])).key)).join(' '), /^403 .*not turned on for you/);
  const { key } = await w.makeKey('u_bbbbbbbbbb', ['viewer']);
  assert.equal((await w.unlock(key, true, { origin: 'https://other.example' })).status, 403);
  const cookie = await w.signIn(key);
  assert.equal(await w.access(cookie, { method: 'POST', headers: { origin: 'https://other.example' } }), null);
  assert.equal(await w.access(cookie, { method: 'POST' }), null);
  assert.equal((await w.access(cookie, { method: 'POST', headers: { origin: base } })).userId, 'g-ben');
  assert.equal(await w.access(cookie.slice(0, -2) + (cookie.endsWith('AA') ? 'BB' : 'AA')), null);
  assert.equal(await w.access(cookie.replace(/=\d{13}/, match => '=' + (Number(match.slice(1)) + 5))), null, 'the time is signed');
  assert.equal(await w.access(cookie.replace('.r.', '.s.')), null, 'the length is signed');
  for (let i = 0; i < 30; i++) await w.unlock('a2z_' + String(i).padStart(43, 'y'));
  assert.equal((await w.unlock(key)).status, 429, 'guessing is limited');
});

test('install steps: iPhone installs first, Android after, nothing inside the installed app', () => {
  assert.equal(installHint({ userAgent: 'iPhone', standalone: true }), null);
  assert.equal(installHint({ userAgent: 'Mozilla iPhone' }).kind, 'ios');
  assert.equal(installHint({ userAgent: 'Android' }).kind, 'android');
  assert.equal(installHint({ userAgent: 'Windows' }), null);
});
