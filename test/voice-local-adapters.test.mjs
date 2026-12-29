import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalSpeechAdapters } from '../netlify/functions/lib/voice/local-speech-adapters.mjs';
import { devicePolicy, startPrivateVoiceHost } from '../deploy/voice-private-host.mjs';
import { AUDIO_MAX } from '../netlify/functions/lib/voice/private-wire.mjs';

function wav() {
  const b = Buffer.alloc(44);
  b.write('RIFF'); b.writeUInt32LE(36, 4); b.write('WAVE', 8);
  return b;
}
const config = { whisperUrl: 'http://127.0.0.1:8080/inference', kokoroUrl: 'http://127.0.0.1:8880/' };
const signal = new AbortController().signal;

test('local adapters reject non-loopback, redirects in configuration and unsupported paths', () => {
  for (const url of ['http://10.1.1.1/inference', 'https://example.com/inference',
    'http://localhost/inference', 'http://127.0.0.1/inference?redirect=1',
    'http://user@127.0.0.1/inference', 'http://127.0.0.1/other']) {
    assert.throws(() => createLocalSpeechAdapters({ ...config, whisperUrl: url }), TypeError);
  }
  assert.throws(() => createLocalSpeechAdapters({ ...config, kokoroUrl: 'http://10.0.0.2/' }), TypeError);
  assert.throws(() => createLocalSpeechAdapters({ ...config, kokoroKey: 'short' }), TypeError);
});

test('whisper.cpp and Kokoro contracts use bounded synthetic payloads and deny redirects', async () => {
  const calls = [];
  const adapters = createLocalSpeechAdapters({ ...config, whisperKey: 'w'.repeat(32), kokoroKey: 'k'.repeat(32),
    fetchImpl: async (url, init) => {
      calls.push([url, init]);
      assert.equal(init.redirect, 'error');
      assert.equal(init.signal, signal);
      if (!init.method) return new Response('ready');
      if (url.endsWith('/inference')) return Response.json({ text: ' hello ' });
      return new Response(wav(), { headers: { 'content-type': 'audio/wav' } });
    } });
  assert.equal(await adapters.ready({ signal }), true);
  assert.equal(await adapters.transcribe(wav(), { signal }), 'hello');
  assert.deepEqual(await adapters.synthesize('hello', { signal }), wav());
  const stt = calls.find(([url, init]) => url.endsWith('/inference') && init.method === 'POST')[1];
  assert.equal(stt.body.get('file').type, 'audio/wav');
  assert.equal(stt.body.get('response_format'), 'json');
  assert.equal(stt.headers.authorization, 'Bearer ' + 'w'.repeat(32));
  const tts = calls.find(([, init]) => init.method === 'POST' && typeof init.body === 'string')[1];
  assert.deepEqual(JSON.parse(tts.body), { text: 'hello', voice: 'am_michael' });
  assert.equal(tts.headers.authorization, 'Bearer ' + 'k'.repeat(32));
});

test('A2Z STT uses its OpenAI-compatible form and health paths', async () => {
  const calls = [];
  const adapters = createLocalSpeechAdapters({ ...config, whisperUrl: 'http://127.0.0.1:8890/v1/audio/transcriptions',
    fetchImpl: async (url, init) => {
      calls.push([url, init]);
      return init.method ? Response.json({ text: 'ok' }) : new Response('ready');
    } });
  assert.equal(await adapters.ready({ signal }), true);
  assert.equal(calls.filter(([url]) => url.endsWith('/health')).length, 2);
  assert.equal(await adapters.transcribe(wav(), { signal }), 'ok');
  assert.equal(calls.at(-1)[1].body.get('model'), 'whisper-1');
});

test('invalid and oversized provider replies fail closed', async () => {
  const adapters = createLocalSpeechAdapters({ ...config, fetchImpl: async () =>
    new Response('x', { headers: { 'content-type': 'audio/wav', 'content-length': String(AUDIO_MAX + 1) } }) });
  await assert.rejects(adapters.synthesize('hello', { signal }), e => e.code === 'UNAVAILABLE');
  await assert.rejects(adapters.synthesize('x'.repeat(1201), { signal }), e => e.code === 'INVALID_INPUT');
  await assert.rejects(adapters.transcribe(Buffer.from('bad'), { signal }), e => e.code === 'INVALID_INPUT');
});

test('local allowlist binds each device to its organization and rejects private scope', async () => {
  const allow = devicePolicy('[{"orgId":"a2z","deviceId":"phone1"}]');
  assert.equal(allow({ orgId: 'a2z', deviceId: 'phone1', dataClass: 'a2z' }), true);
  assert.equal(allow({ orgId: 'other', deviceId: 'phone1', dataClass: 'a2z' }), false);
  assert.equal(allow({ orgId: 'a2z', deviceId: 'phone1', dataClass: 'lcp' }), false);
  for (const bad of ['[]', 'null', '{}', '[{"orgId":"a2z"}]', 'invalid']) {
    assert.throws(() => devicePolicy(bad), TypeError);
  }
  await assert.rejects(startPrivateVoiceHost({}), /disabled/);
});
