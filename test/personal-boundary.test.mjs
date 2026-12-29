import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMarketplaceSession, ownerSigningKey, verifiedDashboardAccess, opensAdminMenu } from '../netlify/functions/lib/dashboard-auth.mjs';
import { markSlackRequest } from '../netlify/functions/lib/slack-request-capability.mjs';
import { newAdminSession } from '../netlify/functions/lib/admin-session.mjs';
import { cloudflareModel } from '../netlify/functions/lib/jarvis-agents.mjs';
import { createMemory, memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { createHandler as createConfirmHandler } from '../netlify/functions/jarvis-confirm.mjs';
import { permissionsOf, resolveActor, createDirectory } from '../netlify/functions/lib/users.mjs';
import { createJarvisMemoryHandler } from '../netlify/functions/jarvis-memory.mjs';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';

const base = 'https://a2z.test';
const env = {
  DASHBOARD_KEY: 'fixture-dashboard-key-0123456789', DONUT_KEY: 'a'.repeat(32),
  ESTIMATING_DASHBOARD_USER_ID: 'ghl-ana', A2Z_OWNER_GHL_USER_ID: 'ghl-ana',
  GHL_APP_SHARED_SECRET: 'fixture', GHL_SESSION_SECRET: 's'.repeat(32),
  GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location',
  GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-ana', GHL_MARKETPLACE_ADMIN_USERS: 'ghl-ana',
  DASHBOARD_UNUSED: '', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_AI_TOKEN: 'fixture',
  A2Z_USERS: JSON.stringify([{ uid: 'u_aaaaaaaaaa', name: 'Ana', ghlUserId: 'ghl-ana',
    slackUserId: 'U01', active: true, roles: ['admin'], deskAdmin: true, accessManaged: true }]),
};
const session = createMarketplaceSession({ userId: 'ghl-ana', companyId: 'company', activeLocation: 'location' }, env).token;
const cookie = value => value.split(';')[0];
const post = (path, body, headers = {}) => new Request(base + path, { method: 'POST',
  headers: { origin: base, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = headers => new Request(base + '/api/jarvis-memory?role=main', { headers });

test('shared credentials and dashboard-signed Slack claims cannot access personal data', async () => {
  const store = memoryAdapter(), options = { env, openStore: async () => store };
  const memory = createJarvisMemoryHandler(options), ask = createJarvisHandler(options);
  const shared = { 'x-a2z-key': env.DASHBOARD_KEY };
  const forgedCookie = { cookie: cookie(newAdminSession(env.DASHBOARD_KEY, 'U01')) };
  const attempts = [shared, { ...shared, 'x-a2z-slack-user': 'U01' }, forgedCookie];
  for (const headers of attempts) {
    assert.ok([401, 403].includes((await memory(get(headers))).status));
    assert.ok([401, 403].includes((await ask(post('/api/jarvis', { role: 'main', prompt: 'hello', newThread: true }, headers))).status));
    assert.ok([401, 403].includes((await ask(post('/api/jarvis', { role: 'bot-bid', prompt: 'hello' }, headers))).status));
  }
  const unbound = createJarvisMemoryHandler({ ...options, env: { ...env, A2Z_OWNER_GHL_USER_ID: 'other' } });
  assert.equal((await unbound(get({ 'x-a2z-key': env.DONUT_KEY }))).status, 403);
  assert.equal((await memory(get({ 'x-a2z-key': env.DONUT_KEY }))).status, 200);
  assert.equal((await memory(get({ 'x-a2z-session': session }))).status, 200);
  const ownerCookie = cookie(newAdminSession(ownerSigningKey(env), 'U01'));
  assert.equal((await memory(get({ cookie: ownerCookie }))).status, 200);
});

test('sensitive stateless prompts never reach the model or memory', async () => {
  const store = memoryAdapter();
  let calls = 0;
  const ask = createJarvisHandler({ env, openStore: async () => store, fetchImpl: async () => { calls++; throw Error(); } });
  for (const headers of [{ 'x-a2z-session': session }, { 'x-a2z-key': env.DASHBOARD_KEY }]) {
    const response = await ask(post('/api/jarvis', { role: 'main', prompt: 'remember: password is fixture-password' }, headers));
    assert.equal(response.status, 400);
  }
  const previous = await ask(post('/api/jarvis', { role: 'main', prompt: 'Continue', previousTask: 'password is fixture-password' },
    { 'x-a2z-session': session }));
  assert.equal(previous.status, 400);
  assert.equal(calls, 0);
});

test('shared credentials retain stateless model access without personal data', async () => {
  const store = memoryAdapter();
  let payload;
  const ask = createJarvisHandler({ env, openStore: async () => store, readSystems: async () => ({}),
    fetchImpl: async (_url, init) => {
      payload = JSON.parse(init.body);
      return Response.json({ choices: [{ message: { content: 'Ready.' } }] });
    } });
  const response = await ask(post('/api/jarvis', { role: 'cloudflare', prompt: 'Draft a summary' }, { 'x-a2z-key': env.DASHBOARD_KEY }));
  assert.equal(response.status, 200);
  assert.ok(payload);
});

test('Workers AI errors never expose upstream messages', async () => {
  for (const status of [401, 500, 429]) {
    const model = cloudflareModel(env.CLOUDFLARE_ACCOUNT_ID, 'fixture', async () =>
      Response.json({ errors: [{ message: 'upstream secret fixture' }] }, { status }));
    await assert.rejects(model('test', {}), error => !error.message.includes('upstream secret fixture') &&
      (status !== 429 || error.agentStatus === 429));
  }
});

test('deleting bots cannot be used or changed, and deletion can be retried', async () => {
  const store = memoryAdapter();
  const memory = createMemory(store, 'u_aaaaaaaaaa');
  const bot = await memory.saveBot({ name: 'Bid helper', instructions: 'Draft bids', provider: 'cloudflare', tasks: ['draft'] });
  const key = 'users/' + createHash('sha256').update('u_aaaaaaaaaa').digest('hex') + '/bots';
  await store.setJSON(key, { bots: [{ ...bot, deleting: true }] });
  const options = { env, openStore: async () => store, fetchImpl: async () => assert.fail('No model call') };
  const api = createJarvisMemoryHandler(options), ask = createJarvisHandler(options);
  const headers = { 'x-a2z-session': session };
  assert.equal((await api(new Request(base + '/api/jarvis-memory?role=' + bot.id, { headers }))).status, 404);
  assert.equal((await api(post('/api/jarvis-memory', { action: 'bot-update', role: bot.id, bot }, headers))).status, 404);
  assert.equal((await ask(post('/api/jarvis', { role: bot.id, prompt: 'Draft a bid' }, headers))).status, 404);
  assert.equal((await api(post('/api/jarvis-memory', { action: 'bot-delete', role: bot.id }, headers))).status, 200);
});

test('personal metrics bots enforce company numbers permission before reading', async () => {
  const people = JSON.parse(env.A2Z_USERS);
  people.push({ uid: 'u_bbbbbbbbbb', name: 'Ben', slackUserId: 'U02',
    active: true, roles: [], deskAdmin: false, accessManaged: true });
  const local = { ...env, A2Z_USERS: JSON.stringify(people) }, store = memoryAdapter();
  let reads = 0;
  const options = { env: local, openStore: async () => store, readSystems: async () => { reads++; return {}; },
    fetchImpl: async () => Response.json({ choices: [{ message: { content: 'Ready.' } }] }) };
  const api = createJarvisMemoryHandler(options), ask = createJarvisHandler(options);
  const headers = { 'x-a2z-key': local.DASHBOARD_KEY, 'x-a2z-slack-user': 'U02' };
  const slackPost = (path, body) => markSlackRequest(post(path, body, headers), 'U02');
  const bot = { name: 'Metrics helper', instructions: 'Summarize metrics', context: 'metrics',
    provider: 'cloudflare', tasks: ['summarize'] };
  const created = await api(slackPost('/api/jarvis-memory', { action: 'bot-create', role: 'main', bot }));
  assert.equal(created.status, 200);
  const id = (await created.json()).bot.id;
  const denied = await ask(slackPost('/api/jarvis', { role: id, prompt: 'Summarize', task: 'summarize' }));
  assert.equal(denied.status, 403);
  assert.equal(reads, 0);
  const own = memoryAdapter(); // Separate authorized personal session.
  const allowedOptions = { ...options, openStore: async () => own };
  const allowedApi = createJarvisMemoryHandler(allowedOptions), allowedAsk = createJarvisHandler(allowedOptions);
  const authorized = { 'x-a2z-session': session };
  const made = await allowedApi(post('/api/jarvis-memory', { action: 'bot-create', role: 'main', bot }, authorized));
  const allowedId = (await made.json()).bot.id;
  assert.equal((await allowedAsk(post('/api/jarvis', { role: allowedId, prompt: 'Summarize', task: 'summarize' }, authorized))).status, 200);
  assert.equal(reads, 1);
});

test('forged Slack headers cannot open a named mailbox in stateless requests', async () => {
  let calls = 0;
  const ask = createJarvisHandler({ env, openStore: async () => memoryAdapter(),
    fetchImpl: async () => { calls++; throw Error('Unexpected fetch'); }, readMail: async () => { calls++; return {}; } });
  const response = await ask(post('/api/jarvis', { role: 'email', prompt: 'Summarize inbox' },
    { 'x-a2z-key': env.DASHBOARD_KEY, 'x-a2z-slack-user': 'U01' }));
  assert.ok([401, 403].includes(response.status));
  assert.equal(calls, 0);
});

test('forged shared-key Slack cookies cannot select a mailbox or open the owner menu', async () => {
  const store = memoryAdapter(), openStore = async () => store;
  const forged = cookie(newAdminSession(env.DASHBOARD_KEY, 'U01'));
  const request = new Request(base + '/api/metrics', { headers: { cookie: forged } });
  assert.equal(await verifiedDashboardAccess(request, env, openStore), null);
  assert.equal(await opensAdminMenu(request, { admin: true, slackUserId: 'U01' }, env, openStore), false);
  const ordinary = new Request(base + '/api/metrics', { headers: { cookie: cookie(newAdminSession(env.DASHBOARD_KEY)) } });
  assert.equal((await verifiedDashboardAccess(ordinary, env, openStore)).admin, true);
  const owner = new Request(base + '/api/metrics', { headers: { cookie: cookie(newAdminSession(ownerSigningKey(env), 'U01')) } });
  assert.equal((await verifiedDashboardAccess(owner, env, openStore)).donut, true);
});

test('mapped shared dashboard operators cannot read or write the Desk without legacy opt-in', async () => {
  const directory = createDirectory(JSON.parse(env.A2Z_USERS));
  const shared = resolveActor({ admin: true, mailbox: true }, env, directory);
  assert.equal(shared.shared, true);
  assert.equal(permissionsOf(shared).deskRead, false);
  assert.equal(permissionsOf(shared).deskWrite, false);
  const individual = resolveActor({ admin: true, userId: 'ghl-ana' }, env, directory);
  assert.equal(permissionsOf(individual).deskWrite, true);
  const owner = resolveActor({ admin: true, donut: true }, env, directory);
  assert.equal(permissionsOf(owner).deskWrite, true);
  const store = memoryAdapter();
  let writes = 0;
  const options = { env, openStore: async () => store, book: async () => {
    writes++; return { status: 200, data: { ok: true } };
  } };
  const confirm = createConfirmHandler(options);
  const body = { action: 'create_opportunity', dryRun: false, args: {},
    hash: 'a'.repeat(64), idempotencyKey: '12345678-1234-1234-1234-123456789abc' };
  assert.equal((await confirm(post('/api/jarvis/confirm', body, { 'x-a2z-key': env.DASHBOARD_KEY }))).status, 403);
  assert.equal(writes, 0);
  assert.equal((await confirm(post('/api/jarvis/confirm', body, { 'x-a2z-session': session }))).status, 200);
  assert.equal((await confirm(post('/api/jarvis/confirm', body, { 'x-a2z-key': env.DONUT_KEY }))).status, 200);
  const legacy = createConfirmHandler({ ...options, env: { ...env, A2Z_LEGACY_SHARED_KEY: '1' } });
  assert.equal((await legacy(post('/api/jarvis/confirm', body, { 'x-a2z-key': env.DASHBOARD_KEY }))).status, 200);
  assert.equal(writes, 3);
});
