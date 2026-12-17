import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import slack from '../netlify/functions/slack-voice.mjs';
import behavior from '../netlify/functions/behavior.mjs';
import { digest, linkedIdentity, memoryStore, update } from '../netlify/functions/lib/voice/state.mjs';
import { clearUsersCache, createDirectory, identityRefusal, loadDirectory, parseUsers, permissionsOf, resolveActor } from '../netlify/functions/lib/users.mjs';
import { dashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';

const base = 'http://127.0.0.1:8888';
const person = (uid, name, ghl, slack, extra = {}) => ({ uid, name, ghlUserId: ghl, slackUserId: slack, deskAdmin: false, roles: [], active: true, ...extra });
// One person per role the existing systems really have. 'senior-admin' is a stored role name with no meaning in Jose.
const USERS = [
  person('u_aaaaaaaaaa', 'Plain user', 'g-user', 'U0USER'),
  person('u_bbbbbbbbbb', 'Admin, no Desk writes', 'g-admin', 'U0ADMIN', { roles: ['admin'] }),
  person('u_cccccccccc', 'Admin with Desk writes', 'g-desk', 'U0DESK', { roles: ['admin'], deskAdmin: true }),
  person('u_dddddddddd', 'Senior admin label only', 'g-senior', 'U0SENIOR', { roles: ['senior-admin'] }),
  person('u_eeeeeeeeee', 'Deactivated', 'g-gone', 'U0GONE', { active: false, roles: ['admin'], deskAdmin: true }),
];
const baseEnv = (extra = {}) => ({
  DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key-0123456789',
  MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq,gemini', GROQ_API_KEY: 'test-groq',
  GEMINI_API_KEY: 'test-gemini', VOICE_GEMINI_MODEL: 'test-model', SLACK_SIGNING_SECRET: 'test-slack-signing-secret',
  VOICE_SLACK_APP_ID: 'A99', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location',
  GHL_MARKETPLACE_ALLOWED_USERS: 'g-user,g-admin,g-desk,g-senior,g-gone', GHL_APP_SHARED_SECRET: 'test-shared-key',
  GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345', A2Z_USERS: JSON.stringify(USERS), ...extra,
});

// ---- permission matrix (pure) -------------------------------------------------------------------------------
// access mirrors the sign-in: admin and mailbox come from the existing per-system lists, never from the directory alone.
const MATRIX = [
  // who, access flags, expected { report, deskRead, deskWrite, mailbox }
  ['user', 'g-user', { admin: false, mailbox: false }, { report: true, deskRead: true, deskWrite: false, mailbox: false }],
  ['user with mailbox flag', 'g-user', { admin: false, mailbox: true }, { report: true, deskRead: true, deskWrite: false, mailbox: true }],
  ['admin without deskAdmin', 'g-admin', { admin: true, mailbox: false }, { report: true, deskRead: true, deskWrite: false, mailbox: false }],
  ['admin with deskAdmin', 'g-desk', { admin: true, mailbox: false }, { report: true, deskRead: true, deskWrite: true, mailbox: false }],
  ['deskAdmin but not a sign-in admin', 'g-desk', { admin: false, mailbox: false }, { report: true, deskRead: true, deskWrite: false, mailbox: false }],
  ['senior-admin label, sign-in admin', 'g-senior', { admin: true, mailbox: false }, { report: true, deskRead: true, deskWrite: false, mailbox: false }],
  ['deactivated user', 'g-gone', { admin: true, mailbox: true }, { report: false, deskRead: false, deskWrite: false, mailbox: false }],
];
for (const [label, ghl, flags, expected] of MATRIX) {
  test('permission matrix: ' + label, () => {
    const directory = createDirectory(parseUsers(USERS));
    const access = { userId: ghl, ...flags };
    assert.deepEqual(permissionsOf(resolveActor(access, baseEnv(), directory), access), expected);
  });
}

test('a senior-admin role name never grants Slack admin links or Desk writes', () => {
  const directory = createDirectory(parseUsers(USERS));
  assert.equal(directory.slackAdmins().includes('U0SENIOR'), false);
  assert.deepEqual(directory.slackAdmins().sort(), ['U0ADMIN', 'U0DESK']);
});

// ---- negative cases (pure) ------------------------------------------------------------------------------------
test('forged and unlinked identities get nothing', () => {
  const directory = createDirectory(parseUsers(USERS));
  const unknownSlack = resolveActor({ admin: true, mailbox: true, slackUserId: 'U0FORGED' }, baseEnv(), directory);
  assert.equal(unknownSlack.unlinked, true);
  assert.deepEqual(permissionsOf(unknownSlack, { mailbox: true }), { report: false, deskRead: false, deskWrite: false, mailbox: false });
  assert.match(identityRefusal(unknownSlack), /not linked/);
  // Another person's ID in a Slack header does not borrow their Desk rights: the Slack ID decides, not a claimed GHL ID.
  const borrowed = resolveActor({ admin: true, mailbox: true, slackUserId: 'U0USER' }, baseEnv(), directory);
  assert.equal(borrowed.uid, 'u_aaaaaaaaaa');
  assert.equal(permissionsOf(borrowed, { mailbox: true }).deskWrite, false);
  // A GHL ID outside GHL_MARKETPLACE_ALLOWED_USERS is not an identity at all.
  const request = new Request('https://a.test', { headers: { 'x-a2z-session': 'forged.' + 'A'.repeat(43) } });
  assert.equal(dashboardAccess(request, baseEnv()), null);
});

test('deactivated people are denied on every resolve path, including Slack and the configured dashboard operator', () => {
  const directory = createDirectory(parseUsers(USERS));
  for (const access of [{ userId: 'g-gone', admin: true }, { slackUserId: 'U0GONE', admin: true }]) {
    const who = resolveActor(access, baseEnv(), directory);
    assert.ok(who.denied || who.unlinked, JSON.stringify(access));
    assert.equal(permissionsOf(who, access).deskWrite, false);
  }
  const operator = resolveActor({ admin: true, mailbox: true }, baseEnv({ ESTIMATING_DASHBOARD_USER_ID: 'g-gone' }), directory);
  assert.equal(operator.denied, 'revoked');
  assert.equal(operator.deskActor, null);
});

test('the shared dashboard key is not a person once users exist', () => {
  const directory = createDirectory(parseUsers(USERS));
  const keyed = dashboardAccess(new Request('https://a.test', { headers: { 'x-a2z-key': baseEnv().DASHBOARD_KEY } }), baseEnv());
  const who = resolveActor(keyed, baseEnv(), directory);
  assert.equal(who.shared, true);
  assert.equal(permissionsOf(who, keyed).deskWrite, false);
  assert.match(identityRefusal(who), /shared dashboard key is not a person/);
  // Explicit, temporary opt-out, and the pre-rollout (empty directory) behavior.
  assert.equal(identityRefusal(resolveActor(keyed, baseEnv({ A2Z_LEGACY_SHARED_KEY: '1' }), directory)), null);
  assert.equal(identityRefusal(resolveActor(keyed, baseEnv(), createDirectory())), null);
});

test('Slack voice links come from the directory once it has users, not from VOICE_SLACK_LINKS', () => {
  const directory = createDirectory(parseUsers(USERS));
  const env = baseEnv({ VOICE_SLACK_LINKS: '{"T01:U0FORGED":"g-admin","T01:U0GONE":"g-gone"}' });
  assert.equal(linkedIdentity(env, 'T01:U0USER', directory)?.userId, 'g-user');
  assert.equal(linkedIdentity(env, 'T01:U0FORGED', directory), null, 'env-only link ignored');
  assert.equal(linkedIdentity(env, 'T01:U0GONE', directory), null, 'deactivated person has no link');
  assert.equal(linkedIdentity(env, 'T01:U0FORGED', createDirectory())?.userId, 'g-admin', 'empty directory keeps the old map');
});

// ---- admin interface ----------------------------------------------------------------------------------------
function behaviorStore() {
  const data = new Map();
  return {
    async getWithMetadata(key) { const entry = data.get(key); return entry ? { data: structuredClone(entry.data), etag: entry.etag } : null; },
    async setJSON(key, value, options = {}) {
      const old = data.get(key);
      if (options.onlyIfNew ? old : options.onlyIfMatch && old?.etag !== options.onlyIfMatch) return { modified: false };
      data.set(key, { data: structuredClone(value), etag: randomUUID() });
      return { modified: true };
    },
    async delete(key) { data.delete(key); },
  };
}
const usersObject = list => Object.fromEntries(list.map(({ uid, ...rest }) => [uid, rest]));
const post = (env, body, headers) => new Request(base + '/api/behavior', { method: 'POST',
  headers: { origin: base, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('user admin: shared key bootstraps an empty directory, then only named admins may change it, and the last admin stays', async () => {
  const store = behaviorStore();
  const openStore = async () => store;
  clearUsersCache();
  const keyHeader = { 'x-a2z-key': baseEnv().DASHBOARD_KEY };
  const empty = baseEnv({ A2Z_USERS: '' });
  const first = await behavior(post(empty, { key: 'users', value: usersObject(USERS.slice(1, 3)) }, keyHeader), { env: empty, openStore });
  assert.equal(first.status, 200, 'bootstrap with the shared key while the directory is empty');
  assert.equal((await first.json()).versions[0].by, 'shared-key');
  clearUsersCache();
  const env = baseEnv({ A2Z_USERS: '' });
  const again = await behavior(post(env, { key: 'users', value: usersObject(USERS.slice(0, 3)) }, keyHeader), { env, openStore });
  assert.equal(again.status, 403, 'the shared key can no longer edit users');
  assert.match((await again.json()).error, /individual admin/);
  const noAdmin = await behavior(post(env, { key: 'users', value: usersObject([USERS[0]]) }, keyHeader), { env: { ...env, A2Z_LEGACY_SHARED_KEY: '1' }, openStore });
  assert.equal(noAdmin.status, 400, 'a directory with no active admin is refused even for the legacy key');
});

// ---- voice end to end ---------------------------------------------------------------------------------------
function launchFor(env, slackUser, team = 'T01') {
  const payload = Buffer.from(JSON.stringify({ id: randomUUID().replaceAll('-', '').repeat(2), slackId: team + ':' + slackUser, expires: Date.now() + 60000 })).toString('base64url');
  return payload + '.' + createHmac('sha256', env.SLACK_SIGNING_SECRET).update('a2z-voice-launch-v1.' + payload).digest('base64url');
}
function rig(extra = {}, { latency = 0 } = {}) {
  const env = baseEnv(extra);
  clearUsersCache();
  const calls = [];
  const context = { env, store: memoryStore(), async fetchImpl(url, options) {
    calls.push(url);
    if (latency) await new Promise(resolve => setTimeout(resolve, latency));
    if (url.includes('groq.com')) return new Response(null, { status: 429 });
    return Response.json({ choices: [{ message: { content: 'Sample runway is approximately four months.' } }] });
  } };
  const call = (action, data, headers) => (action === 'turn' ? ask : voice)(new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) }), context);
  const begin = async slackUser => {
    const response = await call('start', { launch: launchFor(env, slackUser) });
    return { response, auth: response.ok ? { 'x-a2z-voice': (await response.clone().json()).token } : null };
  };
  return { env, calls, call, begin, context };
}
const turn = (f, auth, text = 'What is our runway?') => f.call('turn', { id: randomUUID(), text, history: [] }, auth);

test('voice: the shared dashboard key cannot open a call once users exist, and can before rollout or with the legacy flag', async () => {
  const keyed = f => f.call('start', {}, { 'x-a2z-key': f.env.DASHBOARD_KEY });
  assert.equal((await keyed(rig())).status, 401);
  assert.equal((await f2(rig())).status, 401);
  assert.equal((await keyed(rig({ A2Z_USERS: '' }))).status, 200);
  assert.equal((await keyed(rig({ A2Z_LEGACY_SHARED_KEY: '1' }))).status, 200);
  async function f2(f) { return f.call('prepare', {}, { 'x-a2z-key': f.env.DASHBOARD_KEY }); }
});

test('voice: a directory-linked person can call without a VOICE_SLACK_LINKS entry; unlinked, env-only and deactivated people cannot', async () => {
  const f = rig({ VOICE_SLACK_LINKS: '{"T01:U0FORGED":"g-admin"}' });
  assert.equal((await f.begin('U0USER')).response.status, 200);
  assert.equal((await f.begin('U0FORGED')).response.status, 401);
  assert.equal((await f.begin('U0GONE')).response.status, 401);
  assert.equal((await f.begin('U0NOBODY')).response.status, 401);
});

test('voice: forged or tampered launch links and unknown session tokens are rejected', async () => {
  const f = rig();
  const launch = launchFor(f.env, 'U0USER');
  const [payload, signature] = launch.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), slackId: 'T01:U0ADMIN' })).toString('base64url');
  assert.equal((await f.call('start', { launch: forged + '.' + signature })).status, 401);
  assert.equal((await f.call('resume', {}, { 'x-a2z-voice': 'A'.repeat(43) })).status, 401);
});

test('voice: deactivating a person in the directory ends their live call on the next request', async () => {
  const f = rig();
  const { auth } = await f.begin('U0USER');
  assert.equal((await f.call('resume', {}, auth)).status, 200);
  assert.equal((await turn(f, auth, 'Jose, can you hear me?')).status, 200);
  f.env.A2Z_USERS = JSON.stringify(USERS.map(user => user.uid === 'u_aaaaaaaaaa' ? { ...user, active: false } : user));
  clearUsersCache();
  assert.equal((await f.call('resume', {}, auth)).status, 401);
  assert.equal((await turn(f, auth, 'Jose, can you hear me?')).status, 401);
});

test('voice: a pending Desk action belongs to one session and one person', async () => {
  const f = rig();
  const a = await f.begin('U0DESK'), b = await f.begin('U0ADMIN');
  const keyA = 'session/' + digest(a.auth['x-a2z-voice']), keyB = 'session/' + digest(b.auth['x-a2z-voice']);
  const pending = { action: 'draft_change_order', args: { jobId: 'job-1' }, hash: 'h', idempotencyKey: 'k', expires: Date.now() + 60000 };
  await update(f.context.store, keyA, session => ({ ...session, pending, deskActor: 'g-desk' }));
  const answer = await (await turn(f, b.auth, 'confirm')).json();
  assert.doesNotMatch(answer.answer || '', /created|done|sent/i);
  const recordA = (await f.context.store.getWithMetadata(keyA)).data, recordB = (await f.context.store.getWithMetadata(keyB)).data;
  assert.deepEqual(recordA.pending, pending, 'person A keeps their pending action untouched');
  assert.equal(recordB.pending ?? null, null, 'person B never received it');
  assert.equal(f.calls.some(url => /estimat|desk/i.test(url)), false, 'no Desk call was made for B confirming A\'s action');
  assert.equal(recordA.userId, 'g-desk');
  assert.equal(recordB.userId, 'g-admin');
});

// ---- concurrency and bounded resources --------------------------------------------------------------------
test('voice: concurrent calls stay isolated per person and daily quotas bound the load', async () => {
  const people = Array.from({ length: 40 }, (_, i) => person('u_' + 'abcdefghijklmnopqrstuvwxyz'[i % 26].repeat(5) + (2 + Math.floor(i / 26)).toString().repeat(5),
    'Load ' + i, 'g-load-' + i, 'U0LOAD' + String(i).padStart(2, '0')));
  const extra = { A2Z_USERS: JSON.stringify(people), GHL_MARKETPLACE_ALLOWED_USERS: people.map(p => p.ghlUserId).join(','),
    VOICE_DAILY_SESSIONS: '40', VOICE_DAILY_TURNS: '60' };
  const f = rig(extra, { latency: 40 });
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  const sessions = await Promise.all(people.map(p => f.begin(p.slackUserId)));
  assert.ok(sessions.every(s => s.response.status === 200), 'all 40 sessions open');
  const answers = await Promise.all(sessions.map(s => turn(f, s.auth)));
  const elapsedMs = Math.round(performance.now() - started);
  const statuses = answers.map(answer => answer.status);
  const ok = statuses.filter(code => code === 200).length;
  for (const [i, s] of sessions.entries()) {
    const record = (await f.context.store.getWithMetadata('session/' + digest(s.auth['x-a2z-voice']))).data;
    assert.equal(record.userId, people[i].ghlUserId, 'session ' + i + ' belongs to its own person');
    assert.equal(record.uid, people[i].uid);
    assert.ok(record.turns.length <= 1, 'no turn leaked into another session');
  }
  assert.equal(ok, 40);
  // Quota is the hard bound: a 41st session in the same day is refused, and turns past the daily cap are refused.
  assert.equal((await f.begin(people[0].slackUserId)).response.status, 429);
  const more = await Promise.all(sessions.slice(0, 30).map(s => turn(f, s.auth)));
  assert.equal(more.filter(r => r.status === 200).length, 20, 'only the remaining 20 of the 60 daily turns succeed');
  assert.equal(more.filter(r => r.status === 429).length, 10);
  const heapMb = ((process.memoryUsage().heapUsed - heapBefore) / 1048576).toFixed(1);
  console.log('MEASURED concurrency (mocked providers, one process, in-memory store): 40 sessions + 40 turns in ' + elapsedMs + ' ms, heap +' + heapMb + ' MB');
});

test('loadDirectory is cached and survives a bad store without granting anyone new access', async () => {
  clearUsersCache();
  const env = baseEnv();
  const directory = await loadDirectory({ env, openStore: async () => { throw new Error('store down'); } });
  assert.equal(directory.users.length, USERS.length);
  assert.equal(directory.userBySlack('U0GONE'), null);
});

test('voice: a client that speaks on its own device gets sentence events and never server audio, even when server TTS is configured', async () => {
  const f = rig({ VOICE_TTS_URL: 'http://tts.test/speech', VOICE_TTS_STREAM: '1' });
  f.context.fetchImpl = async url => {
    f.calls.push(url);
    return new Response('data: {"choices":[{"delta":{"content":"Cash is healthy. "}}]}\n\ndata: {"choices":[{"delta":{"content":"Runway is four months."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const { auth } = await f.begin('U0USER');
  const result = await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [], stream: true, clientSpeech: true, speak: false }, auth);
  const events = (await result.text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(event => event.type === 'sentence').map(event => event.text), ['Cash is healthy.', 'Runway is four months.']);
  assert.equal(events.some(event => event.type === 'audio'), false);
  assert.equal(f.calls.some(url => String(url).includes('tts.test')), false, 'no server speech call');
  assert.equal(events.at(-1).type, 'result');
});
