import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { clearUsersCache, createDirectory, loadDirectory, newUid, parseUsers, resolveActor, slackAdmins, slackAllowed, UID_PATTERN } from '../netlify/functions/lib/users.mjs';
import { cleanupUsers, migrateUsers } from '../netlify/functions/lib/users-migrate.mjs';
import { createMemory, memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { saveBehavior } from '../netlify/functions/lib/behavior.mjs';
import { dashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { createSlackWorker } from '../netlify/functions/lib/slack.mjs';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { post } from './jarvis-helpers.mjs';

const jesse = { uid: 'u_abcdefghij', name: 'Jesse', ghlUserId: 'ghlJesse', slackUserId: 'U0JESSE', deskAdmin: true, roles: ['admin'], active: true };
const viewer = { uid: 'u_klmnopqrst', name: 'Viewer', ghlUserId: 'ghlViewer', slackUserId: 'U0VIEW', deskAdmin: false, roles: [], active: true };
const gone = { uid: 'u_uvwxyz2345', name: 'Former', ghlUserId: 'ghlGone', slackUserId: 'U0GONE', deskAdmin: true, roles: ['admin'], active: false };
const directory = createDirectory(parseUsers([jesse, viewer, gone]));
const key = 'a2z-dashboard-test-key-24chars';

test('uid format and generator', () => {
  for (let i = 0; i < 50; i++) assert.match(newUid(), UID_PATTERN);
  assert.equal(newUid(Buffer.alloc(10)), 'u_aaaaaaaaaa');
});

test('parseUsers validates fields, accepts an object keyed by uid, and rejects duplicates', () => {
  assert.deepEqual(parseUsers({ [jesse.uid]: { ...jesse, uid: undefined } }).map(user => user.uid), [jesse.uid]);
  assert.equal(parseUsers([{ uid: jesse.uid, name: 'J' }])[0].active, true);
  for (const bad of [[{ ...jesse, uid: 'jesse' }], [{ ...jesse, name: '' }], [{ ...jesse, slackUserId: 'bad' }],
    [{ ...jesse, deskAdmin: 'yes' }], [{ ...jesse, roles: ['Admin!'] }], [{ ...jesse, email: 'x@y.z' }], 'nope',
    [jesse, { ...viewer, uid: jesse.uid }], [jesse, { ...viewer, ghlUserId: jesse.ghlUserId }], [jesse, { ...viewer, slackUserId: jesse.slackUserId }]]) {
    assert.throws(() => parseUsers(bad), RangeError);
  }
});

test('lookups return active users only', () => {
  assert.equal(directory.userByUid(jesse.uid).name, 'Jesse');
  assert.equal(directory.userBySlack('U0JESSE').uid, jesse.uid);
  assert.equal(directory.userByGhl('ghlViewer').uid, viewer.uid);
  assert.equal(directory.userBySlack('U0GONE'), null);
  assert.equal(directory.userByUid('u_zzzzzzzzzz'), null);
});

test('directory loads from config:users first, then A2Z_USERS, and survives invalid JSON', async () => {
  const store = memoryAdapter();
  const openStore = async () => store;
  const env = { A2Z_USERS: JSON.stringify([viewer]) };
  clearUsersCache();
  assert.equal((await loadDirectory({ env, openStore })).userByUid(viewer.uid).name, 'Viewer');
  await saveBehavior(store, 'users', { [jesse.uid]: { ...jesse, uid: undefined } });
  assert.equal((await loadDirectory({ env, openStore })).userByUid(jesse.uid).name, 'Jesse');
  assert.equal((await loadDirectory({ env, openStore })).userByUid(viewer.uid), null);
  await assert.rejects(saveBehavior(store, 'users', { u_bad: { name: 'x' } }), RangeError);
  clearUsersCache();
  assert.equal((await loadDirectory({ env: { A2Z_USERS: '{not json' } })).empty, true);
  clearUsersCache();
});

test('resolution order: HighLevel sign-in, then Slack sender, then ESTIMATING_DASHBOARD_USER_ID', () => {
  const env = { ESTIMATING_DASHBOARD_USER_ID: 'ghlJesse' };
  const ghl = resolveActor({ userId: 'ghlViewer', admin: true, slackUserId: 'U0JESSE' }, env, directory);
  assert.deepEqual([ghl.uid, ghl.deskActor, ghl.chatIdentity, ghl.deskAccess.admin], [viewer.uid, 'ghlViewer', viewer.uid, false]);
  const slack = resolveActor({ admin: true, slackUserId: 'U0JESSE' }, env, directory);
  assert.deepEqual([slack.uid, slack.deskActor, slack.chatIdentity, slack.deskAccess.admin], [jesse.uid, 'ghlJesse', jesse.uid, true]);
  const dash = resolveActor({ admin: true }, env, directory);
  assert.deepEqual([dash.uid, dash.deskActor, dash.chatIdentity], [jesse.uid, 'ghlJesse', jesse.uid]);
  assert.equal(slack.chatIdentity, dash.chatIdentity, 'one history across Slack and the dashboard');
  const unlinked = resolveActor({ admin: true, slackUserId: 'U0OTHER' }, env, directory);
  assert.deepEqual([unlinked.uid, unlinked.deskActor, unlinked.unlinked, unlinked.deskAccess.admin], [null, null, true, false]);
  assert.equal(resolveActor({ admin: true, slackUserId: 'U0GONE' }, env, directory).unlinked, true);
});

test('empty directory keeps the legacy identities exactly', () => {
  const env = { ESTIMATING_DASHBOARD_USER_ID: 'first' };
  const empty = createDirectory();
  assert.equal(resolveActor({ userId: 'ghlA', admin: true }, env, empty).chatIdentity, 'ghlA');
  assert.equal(resolveActor({ admin: true }, env, empty).chatIdentity, 'dashboard:first');
  assert.equal(resolveActor({ admin: true, slackUserId: 'U1' }, env, empty).chatIdentity, 'dashboard:first');
  assert.equal(resolveActor({ admin: true }, {}, empty).chatIdentity, null);
});

test('Slack allow and admin lists use the directory, with env fallback', () => {
  const env = { SLACK_ALLOWED_USERS: 'U0ENV,U0OLD', A2Z_SLACK_ADMIN_USERS: 'U0OLD' };
  assert.deepEqual(slackAllowed(directory, env).sort(), ['U0ENV', 'U0JESSE', 'U0OLD', 'U0VIEW']);
  assert.deepEqual(slackAdmins(directory, env), ['U0JESSE']);
  assert.deepEqual(slackAdmins(createDirectory(), env), ['U0OLD']);
  assert.deepEqual(slackAdmins(createDirectory(), { A2Z_SLACK_ADMIN_USERS: 'U0OLD' }), []);
});

test('unverified Slack sender headers are rejected even with the dashboard key', () => {
  const env = { DASHBOARD_KEY: key };
  for (const sender of ['U0JESSE', 'nope']) {
    assert.equal(dashboardAccess(new Request('https://a.test', {
      headers: { 'x-a2z-key': key, 'x-a2z-slack-user': sender },
    }), env), null);
  }
  assert.equal(dashboardAccess(new Request('https://a.test', { headers: { 'x-a2z-slack-user': 'U0JESSE' } }), env), null);
});

test('Slack worker sends the sender, admits directory users, and grants admin links by role', async () => {
  clearUsersCache();
  const store = memoryAdapter();
  await saveBehavior(store, 'users', Object.fromEntries([jesse, viewer].map(user => [user.uid, { ...user, uid: undefined }])));
  const env = { DASHBOARD_KEY: key, A2Z_ADMIN_ORIGIN: 'https://ops.a2z.test', SLACK_BOT_TOKEN: 'fixture' };
  const seen = [], sent = [];
  const jarvis = async request => { seen.push(request.headers.get('x-a2z-slack-user')); return Response.json({ answer: 'ok' }); };
  const memory = async () => Response.json({ bots: [] });
  const worker = createSlackWorker({ env, openStore: async () => store, jarvis, memory,
    fetchImpl: async (_, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); } });
  await worker({ type: 'message', user: 'U0VIEW', channel: 'D1', channel_type: 'im', text: 'hello' });
  assert.deepEqual(seen, ['U0VIEW']);
  await worker({ type: 'message', user: 'U0STRANGER', channel: 'D1', channel_type: 'im', text: 'hello' });
  assert.deepEqual(seen, ['U0VIEW']);
  await worker({ type: 'message', user: 'U0VIEW', channel: 'D1', channel_type: 'im', text: 'admin link' });
  assert.match(sent.at(-1).text, /unavailable/);
  await worker({ type: 'message', user: 'U0JESSE', channel: 'D1', channel_type: 'im', text: 'admin link' });
  assert.match(sent.at(-1).text, /#ticket=/);
  clearUsersCache();
});

test('unverified Slack claims cannot access Jose or the Desk', async () => {
  clearUsersCache();
  const env = { DASHBOARD_KEY: 'a2z-dashboard-test-key', ESTIMATING_DASHBOARD_USER_ID: 'ghlJesse', ESTIMATING_URL: 'https://desk.test',
    ESTIMATING_ACTION_KEY: 'local-fixture', A2Z_USERS: JSON.stringify([jesse]) };
  const store = memoryAdapter();
  const handler = createJarvisHandler({ env, openStore: async () => store, fetchImpl: async () => assert.fail('No Desk call for unlinked users') });
  const response = await handler(post('/api/jarvis', { role: 'main', prompt: 'What is the status of our AutoZone bid?', newThread: true }, { 'x-a2z-slack-user': 'U0OTHER' }));
  assert.equal(response.status, 401);
  clearUsersCache();
});

test('history and memory are keyed by uid, and migration copies, verifies and keeps old keys', async () => {
  const store = memoryAdapter();
  const legacy = createMemory(store, 'dashboard:ghlJesse');
  const old = await legacy.createThread('main', 'Old dashboard chat');
  const fromGhl = await createMemory(store, 'ghlJesse').createThread('main', 'Old HighLevel chat');
  const dry = await migrateUsers(store, [jesse]);
  assert.deepEqual(dry, [{ uid: jesse.uid, sources: 2, threads: 2, copied: 0, missing: null }]);
  assert.equal((await createMemory(store, jesse.uid).listThreads('main')).length, 0, 'dry run writes nothing');
  const applied = await migrateUsers(store, [jesse], { apply: true });
  assert.deepEqual(applied, [{ uid: jesse.uid, sources: 2, threads: 2, copied: 2, missing: 0 }]);
  const mine = createMemory(store, jesse.uid);
  assert.deepEqual((await mine.listThreads('main')).map(entry => entry.id).sort(), [old.id, fromGhl.id].sort());
  assert.ok(await mine.getThread('main', old.id));
  assert.ok(await legacy.getThread('main', old.id), 'old keys stay');
  assert.equal((await migrateUsers(store, [jesse], { apply: true }))[0].copied, 0, 'idempotent');
  assert.equal((await cleanupUsers(store, [jesse]))[0].skipped, 'too-recent');
  const later = await cleanupUsers(store, [jesse], { now: Date.now() + 31 * 86400000 });
  assert.equal(later[0].deleted, 2);
  assert.equal(await legacy.getThread('main', old.id), null);
  assert.ok(await mine.getThread('main', old.id));
});

test('email code does not use the user directory', async () => {
  const dir = new URL('../netlify/functions/', import.meta.url);
  const files = [...(await readdir(dir)).map(name => new URL(name, dir)), ...(await readdir(new URL('lib/', dir))).map(name => new URL('lib/' + name, dir))]
    .filter(url => /(mail|email)[^/]*\.mjs$/.test(url.pathname));
  assert.ok(files.length >= 5);
  for (const file of files) assert.doesNotMatch(await readFile(file, 'utf8'), /users\.mjs/, file.pathname);
  assert.doesNotMatch(await readFile(new URL('../netlify/functions/lib/users.mjs', import.meta.url), 'utf8'), /email:|userByEmail/);
});

test('directory callers time out while underlying loads retain their slots', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = {}, resolveLoads = [];
  const openStore = () => new Promise(resolve => resolveLoads.push(resolve));
  const first = assert.rejects(loadDirectory({ env, openStore, strict: true, now: 1000 }), /timed out/);
  const shared = assert.rejects(loadDirectory({ env, openStore, strict: true, now: 1000 }), /timed out/);
  t.mock.timers.tick(10000);
  await Promise.all([first, shared]);
  const second = assert.rejects(loadDirectory({ env, openStore, strict: true, now: 11001 }), /timed out/);
  t.mock.timers.tick(10000);
  await second;
  await assert.rejects(loadDirectory({ env, openStore, strict: true, now: 21002 }), /unavailable/);
  assert.equal(resolveLoads.length, 2);
  for (const resolve of resolveLoads) resolve({ async getWithMetadata() { return null; } });
  await new Promise(resolve => setImmediate(resolve));
});
