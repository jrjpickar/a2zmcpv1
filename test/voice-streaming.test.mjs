import test from 'node:test';
import assert from 'node:assert/strict';
import { reason } from '../netlify/functions/lib/voice/providers.mjs';
import { warmVoiceInstructions } from '../netlify/functions/lib/voice/brain.mjs';

const env = { VOICE_APPROVED_REASONING: 'groq,gemini', GROQ_API_KEY: 'test', GROQ_MODEL: 'test-model', GEMINI_API_KEY: 'test', VOICE_GEMINI_MODEL: 'test' };
const frame = (text, finish_reason = null) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason }] }) + '\r\n\r\n';
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

test('model sentences arrive before completion, across byte boundaries, without splitting decimals', async () => {
  let controller, body;
  const sentences = [];
  const response = new Response(new ReadableStream({ start(c) { controller = c; } }), { headers: { 'Content-Type': 'text/event-stream' } });
  const ctx = { env, signal: new AbortController().signal, fetchImpl: async (_url, options) => { body = JSON.parse(options.body); return response; } };
  let done = false;
  const answer = reason(ctx, [], { onSentence: text => sentences.push(text), maxTokens: 128 }).finally(() => { done = true; });
  const bytes = new TextEncoder().encode(frame('Café revenue is 0.12 million. Next'));
  for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
  await flush();
  assert.deepEqual(sentences, ['Café revenue is 0.12 million.']);
  assert.equal(done, false, 'speech starts while the provider is still generating');
  assert.equal(body.stream, true);
  assert.equal(body.max_completion_tokens, 128);
  controller.enqueue(new TextEncoder().encode(frame(' quarter is steady.', 'stop') + 'data: [DONE]\r\n\r\n'));
  controller.close();
  assert.equal((await answer).answer, 'Café revenue is 0.12 million. Next quarter is steady.');
  assert.deepEqual(sentences, ['Café revenue is 0.12 million.', 'Next quarter is steady.']);
});

test('provider failure before speech can fall back; failure after speech cannot replay the answer', async () => {
  for (const partial of [false, true]) {
    let calls = 0;
    const sentences = [];
    const ctx = { env, signal: new AbortController().signal, fetchImpl: async () => {
      calls++;
      if (calls > 1) return Response.json({ choices: [{ message: { content: 'Fallback.' } }] });
      return new Response(new TextEncoder().encode(partial ? frame('Already spoken. More') : frame('Unfinished')), { headers: { 'Content-Type': 'text/event-stream' } });
    } };
    const result = reason(ctx, [], { onSentence: text => sentences.push(text) });
    if (partial) {
      await assert.rejects(result, error => error.status === 502);
      assert.equal(calls, 1);
      assert.deepEqual(sentences, ['Already spoken.']);
    } else {
      assert.equal((await result).answer, 'Fallback.');
      assert.equal(calls, 2);
      assert.deepEqual(sentences, ['Fallback.']);
    }
  }
});

test('stream cancellation stops provider work and never falls back', async () => {
  const controller = new AbortController();
  let calls = 0;
  const ctx = { env, signal: controller.signal, fetchImpl: async () => {
    calls++;
    return new Response(new TextEncoder().encode(frame('First sentence. More')), { headers: { 'Content-Type': 'text/event-stream' } });
  } };
  await assert.rejects(reason(ctx, [], { onSentence() { controller.abort(); } }), error => error.name === 'AbortError');
  assert.equal(calls, 1);
});

test('existing token overrides are honored and reasoning models retain room for hidden reasoning', async () => {
  for (const [overrides, expected] of [[{ GROQ_MODEL: 'openai/gpt-oss-20b' }, 256], [{ GROQ_MODEL: 'openai/gpt-oss-20b', VOICE_MAX_OUTPUT_TOKENS: '320' }, 320]]) {
    let body;
    await reason({ env: { ...env, ...overrides }, signal: new AbortController().signal,
      fetchImpl: async (_url, options) => { body = JSON.parse(options.body); return Response.json({ choices: [{ message: { content: 'Ready.' } }] }); },
    }, [], { maxTokens: 128 });
    assert.equal(body.max_completion_tokens, expected);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.include_reasoning, false);
  }
});

test('custom instructions coalesce reads, expire after a minute, and stay isolated by store', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let reads = 0;
  const openStore = async () => ({ getWithMetadata: async () => { reads++; return { data: { about: 'Company A' } }; } });
  const [a, b] = await Promise.all([warmVoiceInstructions({}, openStore), warmVoiceInstructions({}, openStore)]);
  assert.equal(reads, 1);
  assert.equal(a, b);
  assert.match(a, /Company A/);
  await warmVoiceInstructions({}, openStore);
  assert.equal(reads, 1);
  const other = await warmVoiceInstructions({}, async () => ({ getWithMetadata: async () => ({ data: { about: 'Company B' } }) }));
  assert.match(other, /Company B/);
  t.mock.timers.tick(60001);
  await warmVoiceInstructions({}, openStore);
  assert.equal(reads, 2);
});
