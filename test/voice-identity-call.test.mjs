// "Who am I" on a call is answered from the verified sign-in: no model, no upstream call, and any open task or held approval stays as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import slack from '../netlify/functions/slack-voice.mjs';
import { digest, memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';

const base = 'http://127.0.0.1:8888';
const users = [
  { uid: 'u_aaaaaaaaaa', name: 'Test One', ghlUserId: 'ghl-one', slackUserId: 'U01', active: true, roles: ['admin'], deskAdmin: true },
  { uid: 'u_bbbbbbbbbb', name: 'Test Two', ghlUserId: 'ghl-two', slackUserId: 'U02', active: true, roles: [], deskAdmin: false },
];

function fixture() {
  const env = { DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'k',
    SLACK_SIGNING_SECRET: 'test-slack-signing-secret', VOICE_SLACK_APP_ID: 'A99', VOICE_SLACK_LINKS: '{"T01:U01":"ghl-one","T01:U02":"ghl-two"}', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location',
    GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-one,ghl-two', GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345', A2Z_USERS: JSON.stringify(users),
    ESTIMATING_URL: 'https://estimating.test', ESTIMATING_ACTION_KEY: 'test-estimating-action-key' };
  const shared = memoryStore(), store = memoryStore();
  const f = { env, store, upstream: 0 };
  const context = { env, store, openStore: async () => shared, async fetchImpl() {
    f.upstream++;
    return Response.json({ choices: [{ message: { content: 'Sample answer.' } }] });
  } };
  const send = async (fn, path, body, headers = {}) => {
    const response = await fn(new Request(base + path, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), context);
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  };
  // Returns the call's voice token and a function that says one line on that call.
  const open = async launch => {
    const { token } = await send(voice, '/api/voice', { action: 'start', launch });
    const say = async text => (await send(ask, '/api/ask', { action: 'turn', id: randomUUID(), text, history: [] }, { 'x-a2z-voice': token })).answer;
    return { token, say, sessionKey: 'session/' + digest(token) };
  };
  f.dashboard = async userId => {
    const { url } = await send(voice, '/api/voice', { action: 'launch' }, { 'x-a2z-session': createMarketplaceSession({ userId, companyId: 'company', activeLocation: 'location' }, env).token });
    return open(url.split('#launch=')[1]);
  };
  f.slack = async slackUser => {
    const now = Date.now(), at = String(Math.floor(now / 1000));
    const body = new URLSearchParams({ command: '/call-a2z', team_id: 'T01', user_id: slackUser, api_app_id: 'A99' }).toString();
    const response = await slack(new Request(base + '/api/slack-voice', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': at,
      'x-slack-signature': 'v0=' + createHmac('sha256', env.SLACK_SIGNING_SECRET).update('v0:' + at + ':' + body).digest('hex') } }), { ...context, now });
    const link = /\/voice\.html#launch=([^|]+)/.exec((await response.json()).text);
    assert.ok(link, 'Slack opens the call page');
    return open(link[1]);
  };
  f.sharedKey = async () => open((await send(voice, '/api/voice', { action: 'launch' }, { 'x-a2z-key': env.DASHBOARD_KEY })).url.split('#launch=')[1]);
  f.session = async call => structuredClone((await store.getWithMetadata(call.sessionKey, { type: 'json' }))?.data);
  // Sets state the way an earlier turn would have left it, for the parts of a call that need a live draft or approval.
  f.setSession = async (call, patch) => {
    const current = (await store.getWithMetadata(call.sessionKey, { type: 'json' })).data;
    await store.setJSON(call.sessionKey, { ...current, ...patch }, { onlyIfMatch: (await store.getWithMetadata(call.sessionKey, { type: 'json' })).etag });
  };
  return f;
}

test('who am I gives each person their own name on a dashboard call and on a Slack call', async () => {
  const f = fixture();
  const one = await f.dashboard('ghl-one'), two = await f.slack('U02');
  assert.equal(await one.say('who am I'), "You're Test One, an A2Z admin.");
  assert.equal(await two.say('Who am I?'), "You're Test Two, on the A2Z team.");
  assert.equal(await f.slack('U01').then(call => call.say('hey Jose, who am I')), "You're Test One, an A2Z admin.");
});

test('who am I does not reach the model, the Desk or any upstream fetch', async () => {
  const f = fixture(), call = await f.dashboard('ghl-two');
  const before = f.upstream;
  assert.equal(await call.say('do you know who I am'), "You're Test Two, on the A2Z team.");
  assert.equal(f.upstream - before, 0, 'no upstream call for an identity question');
});

test('role and access differ between the admin and the plain member', async () => {
  const f = fixture();
  const admin = await f.dashboard('ghl-one'), member = await f.dashboard('ghl-two');
  const adminRole = await admin.say('what is my role'), memberRole = await member.say('what is my role');
  assert.equal(adminRole, "You're Test One, an A2Z admin. You can change Estimating Desk jobs.");
  assert.equal(memberRole, "You're Test Two, on the A2Z team.");
  const adminAccess = await admin.say('what can I access'), memberAccess = await member.say('what can I access');
  assert.match(adminAccess, /create a lead/);
  assert.doesNotMatch(memberAccess, /create a lead/);
  assert.match(memberAccess, /never send email/);
  assert.notEqual(adminAccess, memberAccess);
});

test('an open email draft stays open after who am I', async () => {
  const f = fixture(), call = await f.dashboard('ghl-one');
  const task = { action: 'draft_email', recipient: 'Art', address: '', body: '', awaiting: 'body', updatedAt: Date.now(), ownerless: true };
  await f.setSession(call, { task });
  await call.say('who am I');
  const after = await f.session(call);
  assert.deepEqual(after.task, task);
});

test('a held approval is still there, and not suspended, after who am I', async () => {
  const f = fixture(), call = await f.dashboard('ghl-one');
  const pending = { action: 'send_note', text: 'hold this', expires: Date.now() + 300000 };
  await f.setSession(call, { pending });
  await call.say('who am I');
  const after = await f.session(call);
  assert.deepEqual(after.pending, pending);
  assert.ok(!after.pending.suspended);
});

test('who am I meeting today is not answered by identity', async () => {
  const f = fixture(), call = await f.dashboard('ghl-one');
  const before = f.upstream;
  const answer = await call.say('who am I meeting today');
  assert.doesNotMatch(answer, /^You're /);
  assert.doesNotMatch(answer, /an A2Z admin|on the A2Z team/);
  assert.ok(f.upstream > before, 'the normal path handles it');
});

test('a shared key call acts for the operator but is not told it is the operator, and gets none of their memory', async () => {
  const f = fixture();
  Object.assign(f.env, { A2Z_LEGACY_SHARED_KEY: '1', ESTIMATING_DASHBOARD_USER_ID: 'ghl-one' });
  await (await f.dashboard('ghl-one')).say('Remember that I like metric units');
  const call = await f.sharedKey();
  assert.match(await call.say('Who am I?'), /not linked to a person/);
  const memory = await call.say('What do you remember about me?');
  assert.match(memory, /signed in/);
  assert.doesNotMatch(memory, /metric/);
});
