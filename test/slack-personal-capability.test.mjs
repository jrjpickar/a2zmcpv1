import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlackWorker } from '../netlify/functions/lib/slack.mjs';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { createJarvisMemoryHandler } from '../netlify/functions/jarvis-memory.mjs';
import { newAdminSession } from '../netlify/functions/lib/admin-session.mjs';
import { ownerSigningKey } from '../netlify/functions/lib/dashboard-auth.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';

const env = {
  DASHBOARD_KEY: 'fixture-dashboard-key-0123456789', DONUT_KEY: 'a'.repeat(32), SLACK_BOT_TOKEN: 'fixture',
  A2Z_OWNER_GHL_USER_ID: 'owner', ESTIMATING_DASHBOARD_USER_ID: 'owner',
  A2Z_USERS: JSON.stringify([
    { uid: 'u_aaaaaaaaaa', name: 'Owner', ghlUserId: 'owner', slackUserId: 'U01', roles: ['admin'], active: true },
    { uid: 'u_bbbbbbbbbb', name: 'Viewer', ghlUserId: 'viewer', slackUserId: 'U02', roles: [], active: true, accessManaged: true },
  ]),
};
const url = 'https://ops.test';
const cookie = value => value.split(';')[0];

test('Slack worker passes a request-bound capability and a copied header cannot access personal data', async () => {
  const store = memoryAdapter(), options = { env, openStore: async () => store };
  const memory = createJarvisMemoryHandler(options), jarvis = createJarvisHandler(options);
  const statuses = [];
  const worker = createSlackWorker({ ...options,
    memory: async request => { const response = await memory(request); statuses.push(response.status); return response; },
    jarvis: async request => { const response = await jarvis(request); statuses.push(response.status); return response; },
    fetchImpl: async () => Response.json({ ok: true, ts: '1.0' }),
  });
  await worker({ type: 'message', user: 'U02', channel: 'D1', channel_type: 'im', ts: '1.0', text: 'remember: fixture note' });
  assert.deepEqual(statuses, [200, 200]);
  const headers = { 'x-a2z-key': env.DASHBOARD_KEY, 'x-a2z-slack-user': 'U02' };
  assert.equal((await memory(new Request(url + '/api/jarvis-memory?role=main', { headers }))).status, 401);
  assert.equal((await jarvis(new Request(url + '/api/jarvis', { method: 'POST', headers,
    body: JSON.stringify({ role: 'main', prompt: 'hello', newThread: true }) }))).status, 401);
});

test('owner credentials require the configured owner to match the Desk operator', async () => {
  const store = memoryAdapter();
  const check = async (settings, headers) => {
    const memory = createJarvisMemoryHandler({ env: settings, openStore: async () => store });
    return (await memory(new Request(url + '/api/jarvis-memory?role=main', { headers }))).status;
  };
  const key = { 'x-a2z-key': env.DONUT_KEY };
  const owner = { cookie: cookie(newAdminSession(ownerSigningKey(env))) };
  const ownerSlack = { cookie: cookie(newAdminSession(ownerSigningKey(env), 'U01')) };
  assert.equal(await check(env, key), 200);
  assert.equal(await check(env, owner), 200);
  assert.equal(await check(env, ownerSlack), 200);
  for (const headers of [key, owner, ownerSlack]) {
    assert.ok([401, 403].includes(await check({ ...env, ESTIMATING_DASHBOARD_USER_ID: 'viewer' }, headers)));
    assert.ok([401, 403].includes(await check({ ...env, A2Z_OWNER_GHL_USER_ID: '' }, headers)));
  }
  assert.ok([401, 403].includes(await check(env, { cookie: cookie(newAdminSession(ownerSigningKey(env), 'U02')) })));
  const reassigned = { ...env, A2Z_OWNER_GHL_USER_ID: 'viewer', ESTIMATING_DASHBOARD_USER_ID: 'viewer' };
  assert.equal(await check(reassigned, ownerSlack), 401);
  assert.ok([401, 403].includes(await check(env, { cookie: cookie(newAdminSession(env.DASHBOARD_KEY, 'U01')) })));
});

test('channel mentions never load personal chat or bots', async () => {
  const store = memoryAdapter(), sent = [];
  const worker = createSlackWorker({ env, openStore: async () => store,
    memory: async () => assert.fail('No personal memory in a channel'),
    jarvis: async () => assert.fail('No personal chat in a channel'),
    fetchImpl: async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); },
  });
  await worker({ type: 'app_mention', user: 'U02', channel: 'C1', channel_type: 'channel', ts: '1.0', text: 'Show my previous chat' });
  assert.match(sent[0].text, /DM/);
});

test('only Slack admins can run a plan in a DM', async () => {
  const store = memoryAdapter(), sent = [];
  const worker = createSlackWorker({ env, openStore: async () => store,
    execute: async () => assert.fail('Non-admin cannot execute'),
    fetchImpl: async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); },
  });
  await worker({ type: 'message', user: 'U02', channel: 'D1', channel_type: 'im', ts: '1.0', text: 'run plan' });
  assert.match(sent[0].text, /Administrator access/);
});
