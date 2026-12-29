import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createAdminSessionHandler } from '../netlify/functions/admin-session.mjs';
import { adminSessionIdentity, newAdminSession } from '../netlify/functions/lib/admin-session.mjs';
import { slackSigningKey, verifiedDashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';

const KEY = 'test-dashboard-key-at-least-24', ORIGIN = 'https://ops.a2z.test', DAY = 86400000;
const setup = (extra = {}) => {
  const env = { DASHBOARD_KEY: KEY, A2Z_ADMIN_ORIGIN: ORIGIN, ...extra };
  const store = memoryAdapter(), openStore = async () => store;
  const handler = createAdminSessionHandler({ env, openStore });
  const call = (body, headers = {}) => handler(new Request(ORIGIN + '/api/admin-session', { method: body ? 'POST' : 'GET',
    headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers }, ...(body && { body: JSON.stringify(body) }) }));
  return { env, store, openStore, call };
};
const cookieOf = response => response.headers.get('set-cookie').split(';')[0];
const later = (t, ms) => { const now = Date.now(); t.mock.method(Date, 'now', () => now + ms); };

test('stay signed in: 30 days with the choice, 30 minutes without it', async t => {
  const { env, call } = setup();
  const short = await call({ action: 'unlock' }, { 'x-a2z-key': KEY }), long = await call({ action: 'unlock', remember: true }, { 'x-a2z-key': KEY });
  assert.match(short.headers.get('set-cookie'), /Max-Age=1800;/);
  assert.match(long.headers.get('set-cookie'), /Max-Age=2592000; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.ok(!long.headers.get('set-cookie').includes(KEY));
  assert.deepEqual(await (await call(null, { cookie: cookieOf(long) })).json(), { active: true, remembered: true });
  assert.equal((await call({ action: 'unlock', remember: true }, { 'x-a2z-key': 'wrong-key-wrong-key-wrong' })).status, 401);
  const access = cookie => verifiedDashboardAccess(new Request(ORIGIN, { headers: { cookie, 'x-a2z-key': '' } }), env);
  later(t, 29 * DAY);
  assert.equal(await access(cookieOf(short)), null);
  assert.equal((await access(cookieOf(long))).admin, true);
  assert.equal(await verifiedDashboardAccess(new Request(ORIGIN, { headers: { cookie: cookieOf(long) } }), { ...env, DASHBOARD_KEY: 'another-dashboard-key-24-chars' }), null, 'a new key signs every device out');
  t.mock.restoreAll(); later(t, 31 * DAY);
  assert.equal(await access(cookieOf(long)), null);
});

test('a short session cannot be edited into a long one', () => {
  const cookie = newAdminSession(KEY).split(';')[0].replace('=v2.', '=v3.');
  assert.equal(adminSessionIdentity(new Request(ORIGIN, { headers: { cookie } }), KEY), null);
});

test('a Slack admin can stay signed in as themselves, until they are removed', async () => {
  const slack = { SLACK_ALLOWED_USERS: 'U123', A2Z_SLACK_ADMIN_USERS: 'U123', SLACK_SIGNING_SECRET: 'fixture-slack-secret' };
  const { env, openStore, call } = setup(slack);
  const cookie = newAdminSession(slackSigningKey(slack), 'U123').split(';')[0];
  const kept = await call({ action: 'remember' }, { cookie });
  assert.equal(kept.status, 200);
  assert.equal((await verifiedDashboardAccess(new Request(ORIGIN, { headers: { cookie: cookieOf(kept) } }), env, openStore)).slackUserId, 'U123');
  const removed = createAdminSessionHandler({ env: { ...env, A2Z_SLACK_ADMIN_USERS: '' }, openStore });
  const ask = body => removed(new Request(ORIGIN + '/api/admin-session', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: cookieOf(kept) }, body: JSON.stringify(body) }));
  assert.equal((await ask({ action: 'remember' })).status, 401);
  assert.equal((await call({ action: 'remember' })).status, 401, 'no session, nothing to keep');
  assert.equal((await call({ action: 'remember' }, { cookie, origin: 'https://other.example' })).status, 403);
  assert.match((await call({ action: 'signout' }, { cookie: cookieOf(kept) })).headers.get('set-cookie'), /Max-Age=0/);
});

test('the owner stays the owner', async () => {
  const { env, call } = setup({ DONUT_KEY: 'ab'.repeat(24) });
  const first = await call({ action: 'unlock' }, { 'x-a2z-key': env.DONUT_KEY });
  const kept = await call({ action: 'remember' }, { cookie: cookieOf(first) });
  assert.equal((await verifiedDashboardAccess(new Request(ORIGIN, { headers: { cookie: cookieOf(kept) } }), env)).donut, true);
});

test('the app manifest is complete and every page links it', () => {
  const read = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
  const manifest = JSON.parse(read('app.webmanifest'));
  assert.equal(manifest.display, 'standalone');
  assert.deepEqual(manifest.icons.map(icon => icon.sizes + ' ' + icon.purpose), ['192x192 any', '512x512 any', '512x512 maskable']);
  for (const icon of manifest.icons) {
    const file = readFileSync(new URL('../public' + icon.src, import.meta.url));
    assert.equal(file.readUInt32BE(16) + 'x' + file.readUInt32BE(20), icon.sizes);
  }
  for (const page of ['index.html', 'voice.html']) assert.match(read(page), /rel="manifest" href="\/app\.webmanifest"/);
  assert.ok(existsSync(new URL('../public/app-icon-180.png', import.meta.url)));
});
