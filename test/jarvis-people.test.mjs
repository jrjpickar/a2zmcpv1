import assert from 'node:assert/strict';
import test from 'node:test';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';

test('two people can chat at once; one person still runs one task at a time', async () => {
  const env = { GHL_APP_SHARED_SECRET: 'x', GHL_SESSION_SECRET: 's'.repeat(32), GHL_MARKETPLACE_COMPANY_ID: 'c', GHL_LOCATION_ID: 'l',
    GHL_MARKETPLACE_ALLOWED_USERS: 'ana,ben', GHL_MARKETPLACE_ADMIN_USERS: 'ana,ben', GROQ_API_KEY: 'test-key' };
  let open; const gate = new Promise(resolve => { open = resolve; });
  let started = 0;
  const handler = createJarvisHandler({ env, openStore: async () => ({ getWithMetadata: async () => null, setJSON: async () => ({ modified: true }) }), readSystems: async () => ({}),
    fetchImpl: async () => { started++; await gate; return Response.json({ choices: [{ message: { content: 'Done.' } }] }); } });
  const ask = userId => handler(new Request('https://a2z.test/api/jarvis', { method: 'POST', body: JSON.stringify({ role: 'systems', prompt: 'How are we doing?' }),
    headers: { origin: 'https://a2z.test', 'content-type': 'application/json', 'x-a2z-session': createMarketplaceSession({ userId, companyId: 'c', activeLocation: 'l' }, env).token } }));
  const first = ask('ana'), other = ask('ben');
  while (started < 2) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await ask('ana')).status, 429);
  open();
  assert.deepEqual([(await first).status, (await other).status], [200, 200]);
  assert.equal((await ask('ana')).status, 200);
});
