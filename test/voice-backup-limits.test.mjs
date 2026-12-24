// Past the shared daily limits, calls carry on with the backup Groq keys, up to a hard end.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import voice from '../netlify/functions/voice.mjs';
import ask from '../netlify/functions/ask.mjs';
import { addBackupKey, resetVaultState } from '../netlify/functions/lib/groq-vault.mjs';
import { charge, memoryStore } from '../netlify/functions/lib/voice/state.mjs';

const base = 'http://127.0.0.1:8888';
const MAIN = 'gsk_' + 'm'.repeat(40), SPARE = 'gsk_' + 's'.repeat(40);
beforeEach(() => resetVaultState());

async function fixture({ spare = true, ...overrides } = {}) {
  const env = { DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key',
    VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: MAIN, A2Z_VAULT_KEY: '0f'.repeat(32), ...overrides };
  const records = memoryStore();
  if (spare) await addBackupKey(records, env, { label: 'Spare', key: SPARE });
  const used = [], down = new Set();
  const context = { env, store: memoryStore(), openStore: async () => records, async fetchImpl(url, init) {
    if (!String(url).includes('groq.com')) return Response.json({});
    const key = new Headers(init.headers).get('authorization').slice(7);
    used.push(key === MAIN ? 'main' : 'spare');
    return down.has(key) ? new Response(null, { status: 429, headers: { 'retry-after': '60' } }) : Response.json({ choices: [{ message: { content: 'About four months.' } }] });
  } };
  const call = (action, data, headers) => (action === 'turn' ? ask : voice)(new Request(base + '/api/' + (action === 'turn' ? 'ask' : 'voice'), {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) }), context);
  const start = async () => { const response = await call('start', {}, { 'x-a2z-key': env.DASHBOARD_KEY }); return { status: response.status, auth: { 'x-a2z-voice': (await response.json()).token } }; };
  const turn = async auth => { used.length = 0; const status = (await call('turn', { id: randomUUID(), text: 'How many proposals went out this week?', history: [] }, auth)).status; return [status, [...new Set(used)]]; };
  return { start, turn, down };
}

test('past the daily question limit the backup key answers, then the day ends', async () => {
  const f = await fixture({ VOICE_DAILY_TURNS: '1' });
  const { auth } = await f.start();
  assert.deepEqual(await f.turn(auth), [200, ['main']]);
  assert.deepEqual(await f.turn(auth), [200, ['spare']]);
  assert.deepEqual(await f.turn(auth), [429, []]);
});

test('past the daily limit the main key is still the last resort', async () => {
  const f = await fixture({ VOICE_DAILY_TURNS: '1' });
  const { auth } = await f.start();
  await f.turn(auth);
  f.down.add(SPARE);
  assert.deepEqual(await f.turn(auth), [200, ['spare', 'main']]);
});

test('calls carry on past the daily call limit only when a backup key is saved', async () => {
  const f = await fixture({ VOICE_DAILY_SESSIONS: '1' });
  assert.deepEqual([(await f.start()).status, (await f.start()).status, (await f.start()).status], [200, 200, 429]);
  resetVaultState();
  const none = await fixture({ VOICE_DAILY_SESSIONS: '1', spare: false });
  assert.deepEqual([(await none.start()).status, (await none.start()).status], [200, 429]);
});

test('many calls at once never pass the hard end', async () => {
  const store = memoryStore();
  const results = await Promise.allSettled(Array.from({ length: 30 }, () => charge(store, { VOICE_DAILY_TURNS: '5' }, 'turn', async () => 2)));
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 15);
  assert.equal(results.filter(item => item.value === true).length, 10);
  assert.ok(results.filter(item => item.status === 'rejected').every(item => item.reason.status === 429));
});
