// Per-person Jose: Slack on/off, company numbers, private notes and preferences, the owner-only admin menu, and account matching.
import assert from 'node:assert/strict';
import test from 'node:test';
import people, { slackPeople } from '../netlify/functions/people.mjs';
import behavior from '../netlify/functions/behavior.mjs';
import keys from '../netlify/functions/keys.mjs';
import alerts from '../netlify/functions/alerts.mjs';
import mailFilters from '../netlify/functions/mail-filters.mjs';
import slackLink from '../netlify/functions/slack-link.mjs';
import usersImport from '../netlify/functions/users-import.mjs';
import { newAdminSession } from '../netlify/functions/lib/admin-session.mjs';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { markSlackRequest } from '../netlify/functions/lib/slack-request-capability.mjs';
import { createSlackWorker, parseMessage } from '../netlify/functions/lib/slack.mjs';
import { createMemory, memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { addNote, loadPersonText, personText, PREF_LIMITS, readPrefs, savePrefs } from '../netlify/functions/lib/person-prefs.mjs';
import { clearUsersCache, createDirectory, parseUsers, seesNumbers, slackAllowed } from '../netlify/functions/lib/users.mjs';
import { createMarketplaceSession, opensAdminMenu, slackSigningKey, verifiedDashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { linkedIdentity } from '../netlify/functions/lib/voice/state.mjs';
import { notAdded, suggestAccount } from '../public/people.mjs';
import { env as base, fakeGroq, get, origin, post } from './jarvis-helpers.mjs';

const U = {
  owner: { uid: 'u_aaaaaaaaaa', name: 'Olive Owner', ghlUserId: 'ghlOwner', slackUserId: 'U0OWNER', deskAdmin: true, roles: ['dashboard', 'admin', 'mailbox'], accessManaged: true },
  admin: { uid: 'u_bbbbbbbbbb', name: 'Adam Admin', ghlUserId: 'ghlAdmin', slackUserId: 'U0ADMIN', roles: ['dashboard', 'admin'], accessManaged: true },
  crew: { uid: 'u_cccccccccc', name: 'Cruz Crew', slackUserId: 'U0CREW', roles: [], accessManaged: true },
  off: { uid: 'u_dddddddddd', name: 'Otto Off', slackUserId: 'U0OFF', ghlUserId: 'ghlOff', roles: ['dashboard', 'admin', 'slack-off'], accessManaged: true },
};
const OWNER_KEY = 'ab'.repeat(20);
const env = { ...base, DASHBOARD_KEY: 'a2z-dashboard-test-key-24chars', A2Z_USERS: JSON.stringify(Object.values(U)), SLACK_BOT_TOKEN: 'xoxb-test', SLACK_SIGNING_SECRET: 's',
  GHL_APP_SHARED_SECRET: 'x', GHL_SESSION_SECRET: 'y'.repeat(32), GHL_MARKETPLACE_COMPANY_ID: 'co', GHL_LOCATION_ID: 'loc', GHL_MARKETPLACE_ALLOWED_USERS: 'ghlOwner,ghlAdmin,ghlOff',
  DONUT_KEY: OWNER_KEY, ESTIMATING_DASHBOARD_USER_ID: 'ghlOwner' };
const owned = { ...env, A2Z_OWNER_GHL_USER_ID: 'ghlOwner' };
const session = userId => ({ 'x-a2z-session': createMarketplaceSession({ userId, companyId: 'co', activeLocation: 'loc' }, env).token });
const request = (path, body, headers, method = body ? 'POST' : 'GET') => new Request(origin + path, { method, headers: { origin, 'content-type': 'application/json', ...headers }, ...(body && { body: JSON.stringify(body) }) });
const directory = createDirectory(parseUsers(Object.values(U)));
const report = { kpis: { revenue: 1 } };
test.beforeEach(clearUsersCache);

test('Slack Jose can be off for one person, everywhere Slack lets people in, without unlinking the account', () => {
  assert.deepEqual(slackAllowed(directory, { SLACK_ALLOWED_USERS: 'U0OFF' }).sort(), ['U0ADMIN', 'U0CREW', 'U0OWNER'], 'the env list cannot bring them back');
  assert.ok(!directory.slackAdmins().includes('U0OFF'));
  assert.equal(directory.userBySlack('U0OFF').name, 'Otto Off');
  assert.equal(linkedIdentity(env, 'T1:U0OFF', directory), null);
  assert.equal(linkedIdentity(env, 'T1:U0OWNER', directory).userId, 'ghlOwner');
});

test('company numbers need the app permission; unmanaged records keep what they had', () => {
  assert.equal(seesNumbers(U.crew), false);
  assert.equal(seesNumbers(directory.userByUid(U.owner.uid)), true);
  assert.equal(seesNumbers({ ...U.crew, accessManaged: undefined }), true);
});

test('a Slack sender without company numbers never reaches the report, one with them does', async () => {
  const store = memoryAdapter();
  let reads = 0;
  const groq = fakeGroq('Fine.');
  const jarvis = createJarvisHandler({ env, fetchImpl: groq.fetchImpl, openStore: async () => store, readSystems: async () => { reads++; return report; } });
  const ask = who => jarvis(markSlackRequest(post('/api/jarvis', { role: 'systems', prompt: 'How is revenue?' }, { 'x-a2z-key': env.DASHBOARD_KEY, 'x-a2z-slack-user': who }), who));
  const refused = await ask('U0CREW');
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /not available|Company numbers are not turned on/);
  assert.equal(reads, 0);
  assert.equal((await ask('U0ADMIN')).status, 200);
  assert.equal(reads, 1);
});

test('"remember:" is private to the person; teaching everyone needs an admin', async () => {
  const store = memoryAdapter();
  const groq = fakeGroq('Fine.');
  const jarvis = createJarvisHandler({ env, fetchImpl: groq.fetchImpl, openStore: async () => store, readSystems: async () => report });
  const say = (who, prompt, role = 'main') => jarvis(markSlackRequest(post('/api/jarvis', { role, prompt, newThread: true }, { 'x-a2z-key': env.DASHBOARD_KEY, 'x-a2z-slack-user': who }), who));
  assert.match((await (await say('U0CREW', 'remember: my truck is number 7')).json()).answer, /personal memory: my truck is number 7/);
  assert.equal((await createMemory(store, U.crew.uid).getMemory('main')).lessons[0].text, 'my truck is number 7');
  assert.equal((await createMemory(store, U.admin.uid).getMemory('main')).lessons.length, 0);
  assert.equal((await say('U0CREW', 'remember for all agents: prices are double')).status, 403);
  assert.equal((await say('U0CREW', 'remember: prices are double', 'systems')).status, 403);
  assert.equal((await say('U0ADMIN', 'remember for all agents: crews are six')).status, 200);
  assert.equal(groq.calls.length, 0);

  await savePrefs(store, U.admin.uid, { style: 'Always answer in Spanish.' });
  await say('U0ADMIN', 'How is revenue?', 'systems');
  const adminPrompt = JSON.stringify(groq.calls.at(-1).messages);
  assert.match(adminPrompt, /talking with Adam Admin/);
  assert.match(adminPrompt, /Always answer in Spanish/);
  assert.doesNotMatch(adminPrompt, /truck is number 7/, 'another person\'s note never enters this prompt');
});

test('preferences: limits, on/off, note cap, and a storage failure still leaves an answer', async () => {
  const store = memoryAdapter(), uid = U.crew.uid;
  await assert.rejects(savePrefs(store, uid, { about: 'x'.repeat(PREF_LIMITS.about + 1) }), RangeError);
  await assert.rejects(savePrefs(store, 'u_bad', { about: 'x' }), RangeError);
  await savePrefs(store, uid, { about: 'Crew lead' });
  await savePrefs(store, uid, { style: 'Short' });
  assert.equal((await readPrefs(store, uid)).about, 'Crew lead', 'fields left out are kept');
  assert.match(personText('Cruz', await readPrefs(store, uid)), /Crew lead[\s\S]*Short/);
  await savePrefs(store, uid, { enabled: false });
  assert.doesNotMatch(personText('Cruz', await readPrefs(store, uid)), /Crew lead/);
  for (let i = 0; i < PREF_LIMITS.notes; i++) await addNote(store, uid, 'note ' + i);
  await assert.rejects(addNote(store, uid, 'one more'), error => error.agentStatus === 409);
  assert.equal(await loadPersonText(async () => { throw new Error('down'); }, U.crew), 'You are talking with Cruz Crew.');
});

test('Slack commands edit only the sender\'s own record, only in a DM', async () => {
  assert.deepEqual(parseMessage('My style: short, in Spanish'), { command: 'set-preference', field: 'style', text: 'short, in Spanish' });
  assert.deepEqual(parseMessage('forget 2'), { command: 'forget-note', number: 2 });
  assert.deepEqual(parseMessage('forget the Main St job'), { role: 'main', prompt: 'forget the Main St job' });
  const store = memoryAdapter(), sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true, ts: '9.9' }); };
  const refuse = async () => { throw new Error('Jose should not be called for settings'); };
  const work = createSlackWorker({ env, fetchImpl, openStore: async () => store, jarvis: refuse, memory: refuse });
  const dm = async (user, text, channel_type = 'im') => { await work({ type: channel_type === 'im' ? 'message' : 'app_mention', channel_type, user, channel: 'D1', ts: '1.1', text }); return sent.at(-1)?.text; };
  assert.match(await dm('U0CREW', 'about me: I run crew 2'), /Saved what you told me/);
  await addNote(store, U.crew.uid, 'yard is in Costa Mesa');
  const shown = await dm('U0CREW', 'my settings');
  assert.match(shown, /I run crew 2[\s\S]*1\. yard is in Costa Mesa[\s\S]*admin can see/);
  assert.doesNotMatch(await dm('U0ADMIN', 'my settings'), /crew 2/);
  assert.match(await dm('U0CREW', 'my settings', 'channel'), /in a DM/);
  assert.match(await dm('U0CREW', 'forget 1'), /Forgotten: yard/);
  await dm('U0CREW', 'clear my settings');
  assert.equal((await readPrefs(store, U.crew.uid)).about, '');
  const count = sent.length;
  await dm('U0OFF', 'my settings');
  assert.equal(sent.length, count, 'someone turned off gets no reply');
});

test('with an owner set, only the owner opens the admin menu, and the server enforces it on every route', async () => {
  const store = memoryAdapter(), openStore = async () => store;
  const alertStore = { get: async () => null, setJSON: async () => {} };
  const routes = [[behavior, '/api/behavior'], [people, '/api/people'], [keys, '/api/keys'], [slackLink, '/api/slack-link'], [mailFilters, '/api/mail-filters']];
  const options = { env: owned, openStore, fetchImpl: async () => Response.json({ ok: true, members: [] }) };
  const refused = [session('ghlAdmin'), { 'x-a2z-key': env.DASHBOARD_KEY }, { 'x-a2z-key': env.DASHBOARD_KEY, 'x-a2z-slack-user': 'U0OWNER' }];
  for (const [handler, path] of routes) {
    for (const headers of refused) assert.equal((await handler(request(path, null, headers), options)).status, headers['x-a2z-slack-user'] ? 401 : 403, path);
    for (const headers of [session('ghlOwner'), { 'x-a2z-key': OWNER_KEY }]) assert.equal((await handler(request(path, null, headers), options)).status, 200, path);
  }
  for (const headers of refused) assert.equal((await usersImport(request('/api/users/import', { action: 'preview' }, headers), options)).status, headers['x-a2z-slack-user'] ? 401 : 403);
  const alertOptions = { ...options, env: { ...owned, DATA_MODE: 'sample' }, store: alertStore };
  assert.equal((await alerts(request('/api/alerts', { action: 'check' }, session('ghlAdmin')), alertOptions)).status, 403);
  assert.equal((await alerts(request('/api/alerts', {}, session('ghlAdmin'), 'PUT'), alertOptions)).status, 403);
  const seen = await (await alerts(request('/api/alerts', null, session('ghlAdmin')), alertOptions)).json();
  assert.deepEqual([seen.canEdit, seen.settings.webhookUrl], [false, '']);
});

test('only a verified owner Slack cookie opens the owner menu', async () => {
  const store = memoryAdapter(), openStore = async () => store;
  const requestFor = who => new Request(origin + '/', { headers: { cookie: newAdminSession(slackSigningKey(owned), who).split(';')[0] } });
  for (const [who, expected] of [['U0OWNER', true], ['U0ADMIN', false]]) {
    const req = requestFor(who), access = await verifiedDashboardAccess(req, owned, openStore);
    assert.equal(await opensAdminMenu(req, access, owned, openStore), expected);
  }
  const plain = new Request(origin + '/');
  assert.equal(await opensAdminMenu(plain, { admin: true, slackUserId: 'U0OWNER' }, owned), false);
  assert.equal(await opensAdminMenu(plain, { admin: true, userId: 'ghlAdmin' }, env), true);
  assert.equal(await opensAdminMenu(plain, { admin: false, userId: 'ghlOwner' }, owned), false);
});

test('/api/people saves preferences for a known person only, and records who did it', async () => {
  const store = memoryAdapter(), options = { env: owned, openStore: async () => store };
  const saved = await people(request('/api/people', { uid: U.crew.uid, style: 'Short' }, session('ghlOwner')), options);
  assert.equal((await saved.json()).prefs.updatedBy, U.owner.uid);
  assert.equal((await people(request('/api/people?uid=u_zzzzzzzzzz', null, session('ghlOwner')), options)).status, 404);
  assert.equal((await people(request('/api/people', { uid: U.crew.uid, style: 5 }, session('ghlOwner')), options)).status, 400);
});

test('Slack people: pages, skips bots and leavers, returns no email, and an error is never an empty list', async () => {
  const pages = { '': { ok: true, members: [{ id: 'U1AA', profile: { real_name: 'Zed Z', email: 'z@example.test' } }, { id: 'U2AA', is_bot: true }, { id: 'U3AA', deleted: true }, { id: 'USLACKBOT' }], response_metadata: { next_cursor: 'n' } },
    n: { ok: true, members: [{ id: 'U4AA', real_name: 'Amy A' }] } };
  const found = await slackPeople(env, async url => Response.json(pages[new URL(url).searchParams.get('cursor') || '']));
  assert.deepEqual(found.people.map(person => person.name), ['Amy A', 'Zed Z']);
  assert.doesNotMatch(JSON.stringify(found), /example\.test/);
  for (const [answer, message] of [[{ ok: false, error: 'missing_scope' }, /users:read/], [{ ok: false, error: 'invalid_auth' }, /invalid_auth/]]) {
    const failed = await slackPeople(env, async () => Response.json(answer));
    assert.match(failed.error, message);
    assert.equal(failed.people, undefined);
  }
  assert.match((await slackPeople({}, fetch)).error, /not connected/);
});

test('account matching suggests only one exact, free, full name', () => {
  const slack = [{ id: 'U1', name: 'José Pérez' }, { id: 'U2', name: 'Sam Lee' }, { id: 'U3', name: 'Sam Lee' }, { id: 'U4', name: 'Maria' }];
  assert.equal(suggestAccount('jose perez', slack, new Set()).id, 'U1');
  assert.equal(suggestAccount('jose perez', slack, new Set(['U1'])), null);
  assert.equal(suggestAccount('Sam Lee', slack, new Set()), null, 'two people with one name');
  assert.equal(suggestAccount('Maria', slack, new Set()), null, 'a first name is not enough');
  const rows = notAdded({ u: { slackUserId: 'U4' } }, slack, [{ id: 'g1', name: 'Jose Perez' }, { id: 'g2', name: 'Gina Gray' }]);
  assert.deepEqual(rows.find(row => row.ghlUserId === 'g1').slackUserId, 'U1');
  assert.equal(rows.length, 4);
  assert.deepEqual(notAdded({ u: { name: 'Jose Perez', slackUserId: null, ghlUserId: 'g1' } }, slack.slice(0, 1), []), [], 'an existing person who needs a link is not offered as new');
});
