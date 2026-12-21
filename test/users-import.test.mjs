// HighLevel user import: preview, apply, permissions, and failure safety. Sanitized fixtures only.
import assert from 'node:assert/strict';
import test from 'node:test';
import importer from '../netlify/functions/users-import.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache, loadDirectory } from '../netlify/functions/lib/users.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { saveBehavior } from '../netlify/functions/lib/behavior.mjs';

const base = 'http://127.0.0.1:8888';
const DASH = 'test-dashboard-key-0123456789';
const person = (uid, name, ghl, extra = {}) => ({ uid, name, ghlUserId: ghl, slackUserId: null, deskAdmin: false, roles: [], active: true, ...extra });
const ADMIN = person('u_aaaaaaaaaa', 'Admin (sample)', 'g-admin', { roles: ['admin'], deskAdmin: true });
const DANA = person('u_bbbbbbbbbb', 'Dana (sample)', 'g-dana', { roles: ['estimator'] });
const toObject = list => Object.fromEntries(list.map(({ uid, ...rest }) => [uid, rest]));
const ghlRows = () => [
  { id: 'g-admin', name: 'Admin (sample)' }, { id: 'g-dana', name: 'Dana (sample)' },
  { id: 'g-new1', name: 'New One (sample)' }, { id: 'g-new2', firstName: 'New', lastName: 'Two' },
  { id: 'g-off', name: 'Off (sample)', deleted: true },
];
const env = (extra = {}) => ({ DASHBOARD_KEY: DASH, DATA_MODE: 'sample', GHL_PIT_TOKEN: 'test-pit-token-value', GHL_LOCATION_ID: 'loc1',
  GHL_MARKETPLACE_COMPANY_ID: 'co', GHL_APP_SHARED_SECRET: 'shared', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345',
  GHL_MARKETPLACE_ALLOWED_USERS: 'g-admin,g-dana,g-new1', GHL_MARKETPLACE_ADMIN_USERS: 'g-admin,g-dana,g-new1', ...extra });
const session = (e, userId) => ({ 'x-a2z-session': createMarketplaceSession({ userId, companyId: 'co', activeLocation: 'loc1' }, e).token });
async function setup(users = [ADMIN, DANA]) {
  clearUsersCache();
  const store = memoryAdapter();
  if (users) await saveBehavior(store, 'users', toObject(users), undefined, store, 'seed');
  clearUsersCache();
  return { store, openStore: async () => store };
}
const ghlFetch = (body, status = 200) => { const calls = []; const fn = async url => { calls.push(String(url)); return status === 200 ? Response.json(body) : new Response(null, { status }); }; fn.calls = calls; return fn; };
const call = (e, openStore, fetchImpl, action, headers) => importer(new Request(base + '/api/users/import', { method: 'POST',
  headers: { origin: base, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ action }) }), { env: e, openStore, fetchImpl });
const stored = async store => (await store.getWithMetadata('config:users')).data;

test('preview lists GHL users as new, linked or deactivated and writes nothing', async () => {
  const { store, openStore } = await setup(); const e = env();
  const before = await stored(store);
  const response = await call(e, openStore, ghlFetch({ users: ghlRows() }), 'preview', session(e, 'g-admin'));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.counts, { total: 5, new: 2, linked: 2, deactivated: 1 });
  assert.deepEqual(Object.fromEntries(result.users.map(user => [user.ghlUserId, user.status])),
    { 'g-admin': 'linked', 'g-dana': 'linked', 'g-new1': 'new', 'g-new2': 'new', 'g-off': 'deactivated' });
  assert.equal(result.users.find(user => user.ghlUserId === 'g-new2').name, 'New Two');
  assert.equal(JSON.stringify(result).includes('@'), false, 'no email field');
  assert.deepEqual(await stored(store), before, 'preview does not save');
});

test('apply adds only new people with no role, keeps existing records byte-equal, and is idempotent', async () => {
  const { store, openStore } = await setup(); const e = env();
  const before = (await stored(store)).versions[0].value;
  const first = await call(e, openStore, ghlFetch({ users: ghlRows() }), 'apply', session(e, 'g-admin'));
  assert.equal(first.status, 200);
  const done = await first.json();
  assert.equal(done.added.length, 2);
  const data = await stored(store);
  assert.equal(data.versions.length, 2, 'one new version');
  assert.equal(data.versions[0].by, 'u_aaaaaaaaaa');
  const value = data.versions[0].value;
  for (const uid of ['u_aaaaaaaaaa', 'u_bbbbbbbbbb']) assert.deepEqual(value[uid], before[uid], 'existing record untouched');
  const added = Object.entries(value).filter(([uid]) => !before[uid]);
  assert.equal(added.length, 2);
  for (const [, user] of added) assert.deepEqual([user.roles, user.deskAdmin, user.active, user.slackUserId], [[], false, true, null]);
  assert.deepEqual(added.map(([, user]) => user.ghlUserId).sort(), ['g-new1', 'g-new2']);
  assert.equal(Object.values(value).some(user => user.ghlUserId === 'g-off'), false, 'deactivated GHL user is reported, not added');
  const second = await call(e, openStore, ghlFetch({ users: ghlRows() }), 'apply', session(e, 'g-admin'));
  const again = await second.json();
  assert.deepEqual([again.added.length, again.unchanged], [0, true]);
  assert.equal((await stored(store)).versions.length, 2, 'second run saves no version');
});

test('apply into an env-only directory keeps the env people', async () => {
  clearUsersCache();
  const store = memoryAdapter(); const openStore = async () => store;
  const e = env({ A2Z_USERS: JSON.stringify([ADMIN, DANA]) });
  const response = await call(e, openStore, ghlFetch({ users: ghlRows() }), 'apply', session(e, 'g-admin'));
  assert.equal(response.status, 200);
  const value = (await stored(store)).versions[0].value;
  assert.equal(Object.keys(value).length, 4);
  assert.deepEqual(value.u_aaaaaaaaaa.roles, ['admin']);
});

test('GHL failure, empty answer and incomplete page leave the directory unchanged and show an error', async () => {
  for (const [label, fetchImpl, status] of [
    ['HTTP 500', ghlFetch({}, 500), 502], ['HTTP 401', ghlFetch({}, 401), 502], ['rate limit', ghlFetch({}, 429), 429],
    ['empty list', ghlFetch({ users: [] }), 502], ['bad shape', ghlFetch({ nope: 1 }), 502],
    ['incomplete', ghlFetch({ users: ghlRows(), total: 99 }), 502],
  ]) {
    const { store, openStore } = await setup(); const e = env();
    const before = JSON.stringify(await stored(store));
    for (const action of ['preview', 'apply']) {
      const response = await call(e, openStore, fetchImpl, action, session(e, 'g-admin'));
      assert.equal(response.status, status, label + ' ' + action);
      const body = await response.json();
      assert.ok(body.error && !body.users && !body.counts, label + ': error, not zero users');
      assert.equal(body.error.includes('test-pit-token-value'), false);
    }
    assert.equal(JSON.stringify(await stored(store)), before, label + ': directory unchanged');
    clearUsersCache();
    assert.equal((await loadDirectory({ env: e, openStore })).users.length, 2);
  }
});

test('non-admins and the shared dashboard key are refused once the directory has people', async () => {
  const { store, openStore } = await setup(); const e = env();
  const before = JSON.stringify(await stored(store));
  const fetchImpl = ghlFetch({ users: ghlRows() });
  const cases = [
    ['shared key', { 'x-a2z-key': DASH }, 403],
    ['named person without admin role', session(e, 'g-dana'), 403],
    // The saved directory is authoritative: a HighLevel user missing from it has no session at all.
    ['signed in but not in directory', session(e, 'g-new1'), 401],
  ];
  for (const [label, headers, status] of cases) for (const action of ['preview', 'apply']) {
    const response = await call(e, openStore, fetchImpl, action, headers);
    assert.equal(response.status, status, label + ' ' + action);
  }
  assert.equal((await call(e, openStore, fetchImpl, 'apply', {})).status, 401, 'no key');
  assert.equal(fetchImpl.calls.length, 0, 'refused before any GHL call');
  assert.equal(JSON.stringify(await stored(store)), before);
  const legacy = env({ A2Z_LEGACY_SHARED_KEY: '1' });
  assert.equal((await call(legacy, openStore, fetchImpl, 'apply', { 'x-a2z-key': DASH })).status, 403, 'legacy flag does not make the shared key an admin');
});

test('deactivated admin is refused, and an empty directory cannot be applied into', async () => {
  const gone = await setup([ADMIN, DANA, person('u_cccccccccc', 'Gone (sample)', 'g-gone', { roles: ['admin'], active: false })]);
  const e = env({ GHL_MARKETPLACE_ALLOWED_USERS: 'g-admin,g-gone', GHL_MARKETPLACE_ADMIN_USERS: 'g-admin,g-gone' });
  assert.equal((await call(e, gone.openStore, ghlFetch({ users: ghlRows() }), 'preview', session(e, 'g-gone'))).status, 401, 'a deactivated person loses the session');
  const empty = await setup(null);
  const response = await call(env(), empty.openStore, ghlFetch({ users: ghlRows() }), 'apply', { 'x-a2z-key': DASH });
  assert.equal(response.status, 409);
  assert.equal(await empty.store.getWithMetadata('config:users'), null);
  assert.equal((await call(env(), empty.openStore, ghlFetch({ users: ghlRows() }), 'preview', { 'x-a2z-key': DASH })).status, 200, 'preview works before rollout');
});

test('logs carry counts and uids only', async () => {
  const { openStore } = await setup(); const e = env();
  const lines = []; const original = console.log; console.log = (...args) => lines.push(args.join(' '));
  try { await call(e, openStore, ghlFetch({ users: ghlRows() }), 'preview', session(e, 'g-admin')); await call(e, openStore, ghlFetch({ users: ghlRows() }), 'apply', session(e, 'g-admin')); }
  finally { console.log = original; }
  const text = lines.join('\n');
  assert.match(text, /users-import preview total=5 new=2 linked=2 deactivated=1/);
  assert.match(text, /users-import applied added=2 uids=u_[a-z2-7]{10},u_[a-z2-7]{10}/);
  for (const secret of ['test-pit-token-value', 'Sample', 'New One', 'New Two', 'g-new1']) assert.equal(text.includes(secret), false, secret);
});
