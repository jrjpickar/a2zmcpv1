import assert from 'node:assert/strict';
import test from 'node:test';
import { reason, reasoningProviders } from '../netlify/functions/lib/voice/providers.mjs';
import { askVoice } from '../netlify/functions/lib/voice/brain.mjs';
import { routeTurn } from '../netlify/functions/lib/jose-router.mjs';

const BIG = 'openai/gpt-oss-120b', SMALL = 'openai/gpt-oss-20b';
const base = () => ({ VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'g', MCP_KEY: 'test-internal-mcp-key' });
const ok = () => Response.json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 64 } } });
const limited = seconds => new Response('', { status: 429, headers: { 'retry-after': String(seconds) } });
function groq(env, answer) {
  const asked = [];
  return { asked, ctx: { env, signal: new AbortController().signal, fetchImpl: async (_url, init) => { const body = JSON.parse(init.body); asked.push(body.model); return answer(body.model, asked.length); } } };
}

test('either model can lead, and the second one can be changed or turned off', () => {
  const models = extra => reasoningProviders({ ...base(), ...extra }).map(item => item[2]);
  assert.deepEqual(models({}), [BIG, SMALL]);
  assert.deepEqual(models({ VOICE_GROQ_MODEL: SMALL }), [SMALL, BIG]);
  assert.deepEqual(models({ GROQ_MODEL: SMALL }), [BIG, SMALL], 'the shared setting keeps its meaning');
  assert.deepEqual(models({ VOICE_GROQ_BACKUP_MODEL: 'off' }), [BIG]);
  assert.deepEqual(models({ VOICE_GROQ_MODEL: SMALL, VOICE_GROQ_BACKUP_MODEL: 'other/model' }), [SMALL, 'other/model']);
});

test('a limited model rests: later turns do not ask it again until its time is up', async () => {
  const g = groq(base(), model => (model === BIG ? limited(30) : ok()));
  for (let i = 0; i < 4; i++) assert.equal((await reason(g.ctx, [])).model, SMALL);
  assert.deepEqual(g.asked, [BIG, SMALL, SMALL, SMALL, SMALL]);
});

test('a small job uses the small model first and never waits for a limit', async () => {
  const fine = groq(base(), ok);
  assert.equal((await reason(fine.ctx, [], { light: true })).model, SMALL);
  const full = groq(base(), () => limited(2));
  const started = Date.now();
  await assert.rejects(reason(full.ctx, [], { light: true }), { status: 429 });
  assert.ok(Date.now() - started < 500);
});

test('both models limited: a short limit is waited out, a long one is reported with its time and no more calls', async () => {
  const short = groq(base(), (_model, n) => (n <= 2 ? limited(1.6) : ok()));
  assert.equal((await reason(short.ctx, [])).answer, 'ok');
  assert.equal(short.asked.length, 3);
  const long = groq(base(), () => limited(40));
  await assert.rejects(reason(long.ctx, []), error => error.status === 429 && error.retryAfter > 35 && /Try again in (?:39|40) seconds/.test(error.message));
  await assert.rejects(reason(long.ctx, []), { status: 429 });
  assert.equal(long.asked.length, 2, 'the second question does not hit Groq again');
});

test('hanging up ends a wait at once', async () => {
  const g = groq(base(), () => limited(5)), stop = new AbortController();
  g.ctx.signal = stop.signal;
  const started = Date.now(), turn = reason(g.ctx, []);
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(turn);
  assert.ok(Date.now() - started < 1000);
});

test('the start of the prompt is the same for every question, so Groq can reuse it', async () => {
  const bodies = [], env = { ...base(), DATA_MODE: 'sample' };
  const ctx = { env, signal: AbortSignal.timeout(20000), beforeReasoning: async () => {}, openStore: async () => ({ getWithMetadata: async () => null }),
    fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return ok(); } };
  const long = 'x'.repeat(1600), history = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: long }));
  await askVoice(ctx, 'How many leads?', [], 'mtd', { capabilities: 'things' });
  const out = await askVoice(ctx, 'What about runway?', history, 'mtd', { capabilities: 'things' });
  assert.deepEqual(bodies[0].messages.slice(0, 2), bodies[1].messages.slice(0, 2));
  assert.deepEqual(bodies[1].messages.slice(2, -1).map(item => item.content.length), [240, 240, 240, 240, 600, 600]);
  assert.deepEqual(out.usage, { in: 100, cached: 64, out: 5 });
});

test('hello and thanks are answered without a model, but not in the middle of a task', async () => {
  const deps = { env: {}, session: {}, access: {} };
  assert.match((await routeTurn('Hey Jose!', deps)).answer, /What do you need/);
  assert.match((await routeTurn('ok thanks', deps)).answer, /Anything else/);
  assert.doesNotMatch(String((await routeTurn('thanks', { ...deps, session: { pending: { action: 'x' } } }))?.answer), /Anything else/);
});
