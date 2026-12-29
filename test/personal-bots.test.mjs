import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { createJarvisMemoryHandler } from '../netlify/functions/jarvis-memory.mjs';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { openRawJarvisStore, supabaseStore } from '../netlify/functions/lib/jarvis-store.mjs';
import { botSettings } from '../public/bot-options.mjs';

const env = { GHL_APP_SHARED_SECRET: 'fixture', GHL_SESSION_SECRET: 's'.repeat(32),
  GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'ana,ben',
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_AI_TOKEN: 'fixture' };
function request(user, path, body) {
  const { token } = createMarketplaceSession({ userId: user, companyId: 'company', activeLocation: 'location' }, env);
  return new Request('https://a2z.test' + path, { ...(body && { method: 'POST', body: JSON.stringify(body) }),
    headers: { origin: 'https://a2z.test', 'content-type': 'application/json', 'x-a2z-session': token } });
}

test('personal bots enforce ownership, selected tasks and provider at the API boundary', async () => {
  const store = memoryAdapter(), calls = [];
  const options = { env, openStore: async () => store, fetchImpl: async (url, init) => {
    assert.match(String(url), /^https:\/\/api\.cloudflare\.com\//);
    calls.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: 'Draft ready.' } }] });
  } };
  const memory = createJarvisMemoryHandler(options), ask = createJarvisHandler(options);
  const bot = { name: 'Bid helper', instructions: 'Draft proposals', context: 'none', provider: 'cloudflare', tasks: ['draft', 'review'] };
  const created = await memory(request('ana', '/api/jarvis-memory', { action: 'bot-create', role: 'main', bot }));
  assert.equal(created.status, 200);
  const id = (await created.json()).bot.id;
  const other = await (await memory(request('ben', '/api/jarvis-memory?role=main'))).json();
  assert.deepEqual(other.bots, []);
  assert.equal((await memory(request('ben', '/api/jarvis-memory', { action: 'bot-update', role: id, bot }))).status, 404);
  assert.equal((await memory(request('ana', '/api/jarvis-memory', { action: 'bot-create', role: 'main', bot: { ...bot, provider: 'default' } }))).status, 403);
  assert.equal((await memory(request('ana', '/api/jarvis-memory', { action: 'shared-add', role: 'main', text: 'No' }))).status, 403);
  assert.equal((await memory(request('ana', '/api/jarvis-memory', { action: 'bot-create', role: 'main', bot: { ...bot, context: 'mail' } }))).status, 403);
  assert.equal((await ask(request('ben', '/api/jarvis', { role: id, prompt: 'Draft' }))).status, 404);
  assert.equal((await ask(request('ana', '/api/jarvis', { role: id, prompt: 'Draft', task: 'plan' }))).status, 400);
  assert.equal((await ask(request('ana', '/api/jarvis', { role: 'systems', prompt: 'Report' }))).status, 403);
  assert.equal((await ask(request('ana', '/api/jarvis', { role: 'main', prompt: 'remember: password is fixture-password', newThread: true }))).status, 400);
  assert.equal((await memory(request('ana', '/api/jarvis-memory', { action: 'lesson-add', role: 'main', text: 'password is fixture-password' }))).status, 400);
  const result = await ask(request('ana', '/api/jarvis', { role: id, prompt: 'Draft a bid', task: 'draft', newThread: true }));
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].messages[0].content, /Draft and rewrite text/);
  assert.doesNotMatch(calls[0].messages[0].content, /Review supplied work/);
  assert.equal((await (await memory(request('ben', '/api/jarvis-memory?role=main'))).json()).threads.length, 0);
  assert.throws(() => botSettings({ tasks: ['draft', 'draft'] }));
});

test('production requires configured Supabase and adapter uses conditional writes on the A2Z table', async () => {
  await assert.rejects(openRawJarvisStore({ NODE_ENV: 'production' }), /Supabase storage is required/);
  await assert.rejects(openRawJarvisStore({ SUPABASE_URL: 'https://example.invalid' }), /Supabase storage is required/);
  const seen = [];
  const store = supabaseStore({ url: 'https://example.invalid', key: 'fixture', fetchImpl: async (url, init) => {
    seen.push({ url: String(url), method: init.method || 'GET', body: init.body });
    if (init.method === 'POST') return new Response(null, { status: 201 });
    if (init.method === 'PATCH') return Response.json([]);
    return Response.json([]);
  } });
  assert.equal(await store.getWithMetadata('users/test/bots'), null);
  assert.equal((await store.setJSON('users/test/bots', { bots: [] }, { onlyIfNew: true })).modified, true);
  assert.equal((await store.setJSON('users/test/bots', {}, { onlyIfMatch: 'old' })).modified, false);
  assert.ok(seen.every(call => new URL(call.url).pathname === '/rest/v1/a2z_jarvis_kv'));
  assert.match(seen[2].url, /etag=eq/);
  assert.throws(() => supabaseStore({ url: 'http://example.invalid', key: 'fixture' }));
});
