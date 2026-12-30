// The page asks the office Mac for speech over Tailscale, with a pass from the server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { ttsConfig, voicePass } from '../netlify/functions/lib/voice/providers.mjs';
import { createTailnetVoice } from '../public/voice-tailnet.mjs';

const env = { VOICE_KOKORO_VOICE: 'am_michael', VOICE_TAILNET_URL: 'https://mac.tail1.ts.net', VOICE_TAILNET_SECRET: 's'.repeat(40) };
globalThis.window = { AudioContext: class { async resume() {} async close() {} } };

function voice(answer = () => new Response(new ArrayBuffer(4844))) {
  const calls = [], played = [];
  const engine = createTailnetVoice(ttsConfig(env), { retryMs: 1, fetchImpl: async (url, init) => {
    if (url.endsWith('/health')) return Response.json({ ok: true });
    calls.push({ url, ...init, text: JSON.parse(init.body).text });
    return answer(calls.length);
  }, createPlayer: ({ onStart }) => ({ done: Promise.resolve(), add(audio) { if (!played.length) onStart?.(); played.push(audio); }, end() {}, stop() {} }) });
  return { engine, calls, played };
}

test('the office voice is offered only with a Tailscale address and a long secret, and never over server speech', () => {
  assert.equal(ttsConfig(env).tailnet, 'https://mac.tail1.ts.net');
  assert.equal(ttsConfig({ ...env, VOICE_KOKORO_VOICE: '' }).voice, 'am_michael');
  for (const change of [{ VOICE_TAILNET_SECRET: 'short' }, { VOICE_TAILNET_URL: 'http://mac.tail1.ts.net' }, { VOICE_TAILNET_URL: 'https://mac.tail1.ts.net.evil.test' }, { VOICE_TAILNET_URL: 'https://mac.tail1.ts.net/x' }]) {
    assert.equal(ttsConfig({ ...env, ...change }).tailnet, undefined);
    assert.deepEqual(voicePass({ ...env, ...change }, 1), {});
  }
  const server = { ...env, VOICE_TTS_STREAM: '1', VOICE_TTS_URL: 'unix:/run/a.sock' };
  assert.deepEqual(ttsConfig(server), { engine: 'server', stream: true });
  assert.deepEqual(voicePass(server, 1), {});
});

test('the pass ends a minute after the call and matches the signature the Mac checks', () => {
  const [expires, id, signature] = voicePass(env, 1000).ttsPass.split('.');
  assert.equal(expires, '61000');
  assert.equal(signature, createHmac('sha256', env.VOICE_TAILNET_SECRET).update('a2z-tailnet-voice-v1.' + expires + '.' + id).digest('base64url'));
  assert.doesNotMatch(JSON.stringify([ttsConfig(env), voicePass(env, 1)]), /ssss/);
});

test('sentences are asked for in order, one at a time, with only the words and the voice', async () => {
  const v = voice();
  const chunks = [];
  const job = v.engine.stream({ onChunk: chunk => chunks.push(chunk.audioMs) });
  v.engine.setPass('p');
  job.add('Cash is healthy.');
  job.add('Runway is four months.');
  job.end();
  await job.done;
  assert.deepEqual(v.calls.map(call => call.text).filter(text => text !== 'One moment.'), ['Cash is healthy.', 'Runway is four months.']);
  assert.deepEqual(chunks, [100, 100]);
  assert.ok(v.calls.every(call => call.headers.Authorization === 'Bearer p' && call.credentials === 'omit' && Object.keys(JSON.parse(call.body)).join() === 'text,voice'));
});

test('a busy Mac is retried, a refusal is not, and stop ends quietly', async () => {
  const busy = voice(n => n === 1 ? new Response('', { status: 503 }) : new Response(new ArrayBuffer(4844)));
  await busy.engine.speak('Hello there.').done;
  assert.equal(busy.calls.length, 2);
  const refused = voice(() => new Response('', { status: 401 }));
  await assert.rejects(refused.engine.speak('Hello there.').done, /401/);
  assert.equal(refused.calls.length, 1);
  const stopped = voice();
  const job = stopped.engine.stream();
  job.stop();
  await job.done;
  assert.equal(stopped.calls.length, 0);
});

test('a short network break is asked again once, and a second one is an error', async () => {
  const broken = () => { throw new TypeError('Failed to fetch'); };
  const once = voice(n => n === 1 ? broken() : new Response(new ArrayBuffer(4844)));
  await once.engine.speak('Hello there.').done;
  assert.equal(once.calls.length, 2);
  const down = voice(broken);
  await assert.rejects(down.engine.speak('Hello there.').done, /Failed to fetch/);
  assert.equal(down.calls.length, 2);
});

test('the next sentence may take longer while the last one still plays', async t => {
  const limits = [], timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => { limits.push(ms); return timeout.call(AbortSignal, ms); });
  const v = voice(() => new Response(new ArrayBuffer(44 + 6000 * 48)));
  await v.engine.speak('Cash is healthy. Runway is four months.').done;
  const [first, second] = limits.filter(ms => ms !== 2500);
  assert.equal(first, 10000);
  assert.ok(second > 15000 && second <= 16000, String(second));
});
