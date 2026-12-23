// A call opened from the city dashboard and one opened with /call-a2z reach the same Jose, the same person and the same memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import slack from '../netlify/functions/slack-voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { memoryRequest, memoryTurn, recallFor } from '../netlify/functions/lib/voice/person-memory.mjs';

const base = 'http://127.0.0.1:8888';
const users = [
  { uid: 'u_aaaaaaaaaa', name: 'Test One', ghlUserId: 'ghl-one', slackUserId: 'U01', active: true, roles: ['admin'], deskAdmin: true },
  { uid: 'u_bbbbbbbbbb', name: 'Test Two', ghlUserId: 'ghl-two', slackUserId: 'U02', active: true, roles: [], deskAdmin: false },
];
function fixture() {
  const env = { DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'k',
    SLACK_SIGNING_SECRET: 'test-slack-signing-secret', VOICE_SLACK_APP_ID: 'A99', VOICE_SLACK_LINKS: '{"T01:U01":"ghl-one","T01:U02":"ghl-two"}', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location',
    GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-one,ghl-two', GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345', A2Z_USERS: JSON.stringify(users) };
  const prompts = [], shared = memoryStore();
  const context = { env, store: memoryStore(), openStore: async () => shared, async fetchImpl(url, options) {
    prompts.push(String(options?.body || ''));
    return Response.json({ choices: [{ message: { content: 'Sample runway is about four months.' } }] });
  } };
  const send = async (fn, path, body, headers = {}) => {
    const response = await fn(new Request(base + path, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), context);
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  };
  const talk = token => text => send(ask, '/api/ask', { action: 'turn', id: randomUUID(), text, history: [] }, { 'x-a2z-voice': token }).then(value => value.answer);
  // The city dashboard button: a signed link to the call page, then Start.
  const dashboard = async userId => {
    const { url } = await send(voice, '/api/voice', { action: 'launch' }, { 'x-a2z-session': createMarketplaceSession({ userId, companyId: 'company', activeLocation: 'location' }, env).token });
    assert.equal(new URL(url).origin, base);
    assert.match(url, /\/voice\.html#launch=/);
    return talk((await send(voice, '/api/voice', { action: 'start', launch: url.split('#launch=')[1] })).token);
  };
  const fromSlack = async slackUser => {
    const now = Date.now(), at = String(Math.floor(now / 1000));
    const body = new URLSearchParams({ command: '/call-a2z', team_id: 'T01', user_id: slackUser, api_app_id: 'A99' }).toString();
    const response = await slack(new Request(base + '/api/slack-voice', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': at,
      'x-slack-signature': 'v0=' + createHmac('sha256', env.SLACK_SIGNING_SECRET).update('v0:' + at + ':' + body).digest('hex') } }), { ...context, now });
    const link = /\/voice\.html#launch=([^|]+)/.exec((await response.json()).text);
    assert.ok(link, 'Slack opens the same page');
    return talk((await send(voice, '/api/voice', { action: 'start', launch: link[1] })).token);
  };
  return { dashboard, fromSlack, prompts, env, shared };
}

test('what a person says on the dashboard is known on their Slack call, and to nobody else', async () => {
  const f = fixture();
  const one = await f.dashboard('ghl-one');
  assert.match(await one('Remember that I want totals rounded to the nearest thousand'), /remember that, just for you: I want totals rounded/);
  assert.match(await one('From now on keep answers short'), /remember that, just for you/);
  const again = await f.fromSlack('U01');
  assert.match(await again('What do you remember about me?'), /keep answers short.*totals rounded/);
  await again('How is our runway looking?');
  assert.ok(f.prompts.some(prompt => prompt.includes('totals rounded to the nearest thousand')), 'the preference reaches the answer');
  f.prompts.length = 0;
  const two = await f.fromSlack('U02');
  assert.match(await two('What do you remember about me?'), /haven't asked me to remember anything/);
  await two('How is our runway looking?');
  assert.ok(f.prompts.length && !f.prompts.some(prompt => prompt.includes('totals rounded')));
  assert.match(await two('Remember for the team: the yard gate closes at six'), /Only an admin/);
});

test('forget that removes the note just saved, secrets are refused', async () => {
  const f = fixture(), one = await f.dashboard('ghl-one');
  await one('Remember that I like metric units');
  assert.match(await one('forget that'), /forgot/);
  assert.match(await one('What do you remember about me?'), /haven't asked/);
  assert.match(await one('Remember the gate password is hunter22'), /do not store passwords/);
});

test('a team point is recalled for another person', async () => {
  const f = fixture(), one = await f.dashboard('ghl-one');
  assert.match(await one('Remember for the team: the Riverside yard gate closes at six'), /Saved for the team/);
  const directory = { userByUid: () => null };
  const found = await recallFor('when does the Riverside yard gate close', { openStore: async () => f.shared, env: f.env, person: users[1], directory });
  assert.match(found[0].text, /closes at six/);
});

test('ordinary talk is never stored, and memory trouble never throws', async () => {
  for (const text of ['I like that', 'never mind', 'call me back later', 'always', 'what do you know about Lacy Construction', 'Remember to call Art', 'forget that', 'I prefer the second one', 'do you remember the Main St job?']) assert.equal(memoryRequest(text), null, text);
  assert.equal(memoryRequest('Call me Chuy').scope, 'me');
  const broken = { openStore: async () => { throw new Error('down'); }, env: {}, person: users[0], directory: null };
  assert.match((await memoryTurn({ text: 'short answers', scope: 'me' }, broken)).answer, /couldn't save/);
  assert.deepEqual(await recallFor('runway', broken), []);
  assert.match((await memoryTurn({ text: 'x y z', scope: 'me' }, { ...broken, person: null })).answer, /signed in/);
});
