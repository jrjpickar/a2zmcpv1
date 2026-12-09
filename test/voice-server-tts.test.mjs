import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { ttsConfig, synthesizeStream } from '../netlify/functions/lib/voice/providers.mjs';
import { createChunkPlayer } from '../public/voice-chunks.mjs';

const base = 'http://127.0.0.1:8888';
const ANSWER = 'Runway is four months. Burn is steady, and cash is healthy. Revenue grew twelve percent last quarter.';

function fixture(overrides = {}, tts = async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/wav' } })) {
  const env = {
    DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key',
    MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'test-groq',
    VOICE_TTS_URL: 'http://tts.test/speech', VOICE_TTS_STREAM: '1', VOICE_TTS_VOICE: 'am_michael', ...overrides,
  };
  const ttsBodies = [];
  const context = {
    env, store: memoryStore(),
    async fetchImpl(url, options) {
      if (url === env.VOICE_TTS_URL) {
        const body = JSON.parse(options.body);
        ttsBodies.push(body);
        return tts(body, ttsBodies.length);
      }
      return Response.json({ choices: [{ message: { content: ANSWER } }] });
    },
  };
  const start = async () => {
    const result = await voice(new Request(base + '/api/voice', { method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', 'x-a2z-key': env.DASHBOARD_KEY }, body: JSON.stringify({ action: 'start' }) }), context);
    return { 'x-a2z-voice': (await result.json()).token };
  };
  const turn = async (auth, extra) => {
    const result = await ask(new Request(base + '/api/ask', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ action: 'turn', id: randomUUID(), text: 'What is our runway?', history: [], stream: true, speak: true, ...extra }) }), context);
    assert.equal(result.status, 200);
    return (await result.text()).trim().split('\n').map(line => JSON.parse(line));
  };
  return { env, ttsBodies, start, turn };
}

test('server speech is only advertised when the stream flag and the TTS URL are both set', () => {
  assert.deepEqual(ttsConfig({ VOICE_TTS_URL: 'http://tts.test/speech', VOICE_TTS_STREAM: '1' }), { engine: 'server', stream: true });
  assert.equal(ttsConfig({ VOICE_TTS_URL: 'http://tts.test/speech' }), null);
  assert.equal(ttsConfig({ VOICE_TTS_STREAM: '1' }), null);
  assert.equal(ttsConfig({ VOICE_TTS_URL: 'http://tts.test/speech', VOICE_KOKORO_VOICE: 'am_michael' }).engine, 'kokoro');
});

test('a streamed spoken turn sends the reply as ordered audio pieces and asks for the configured voice', async () => {
  const f = fixture();
  const events = await f.turn(await f.start(), { audioStream: true });
  const audio = events.filter(event => event.type === 'audio' && event.kind === 'answer');
  assert.deepEqual(audio.map(event => event.seq), [0, 1, 2]);
  assert.equal(audio.map(event => event.text).join(' '), ANSWER);
  assert.ok(audio.every(event => event.audio.type === 'audio/wav' && event.audio.base64));
  assert.ok(f.ttsBodies.every(body => body.voice === 'am_michael'));
  const last = events.at(-1);
  assert.equal(last.type, 'result');
  assert.equal(last.audio, null);
  assert.equal(last.audioChunks, 3);
  assert.equal(last.audioComplete, true);
  assert.equal(typeof last.ttsFirstMs, 'number');
});

test('without audioStream the reply is one audio blob, as before', async () => {
  const f = fixture();
  const events = await f.turn(await f.start());
  assert.equal(events.filter(event => event.type === 'audio').length, 0);
  assert.ok(events.at(-1).audio.base64);
});

test('a piece that fails ends the speech there instead of skipping into the next sentence', async () => {
  const f = fixture({}, async (body, n) => n === 2 ? new Response(null, { status: 500 }) : new Response(new Uint8Array([9]), { headers: { 'Content-Type': 'audio/wav' } }));
  const events = await f.turn(await f.start(), { audioStream: true });
  assert.deepEqual(events.filter(event => event.type === 'audio').map(event => event.seq), [0]);
  const last = events.at(-1);
  assert.equal(last.audioChunks, 1);
  assert.equal(last.audioComplete, false);
  assert.ok(last.answer);
});

test('if the speech service is down the reply still arrives with no audio pieces', async () => {
  const f = fixture({}, async () => new Response(null, { status: 503 }));
  const events = await f.turn(await f.start(), { audioStream: true });
  assert.equal(events.filter(event => event.type === 'audio' && event.kind === 'answer').length, 0);
  assert.equal(events.at(-1).audioChunks, 0);
  assert.ok(events.at(-1).answer);
});

test('pieces stay in order even when a later piece is made first', async () => {
  const sent = [];
  const ctx = { env: { VOICE_TTS_URL: 'http://tts.test/speech' }, signal: new AbortController().signal,
    async fetchImpl(url, options) {
      const { text } = JSON.parse(options.body);
      if (text.startsWith('One')) await new Promise(resolve => setTimeout(resolve, 40));
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'audio/wav' } });
    } };
  const result = await synthesizeStream(ctx, 'One is first. Two is second. Three is third.', chunk => sent.push(chunk.text));
  assert.deepEqual(sent, ['One is first.', 'Two is second.', 'Three is third.']);
  assert.equal(result.complete, true);
});

function fakeContext() {
  const sources = [];
  return {
    sources, currentTime: 0, destination: {},
    async decodeAudioData() { return { duration: 1 }; },
    createBufferSource() {
      const source = { starts: [], connect() {}, start(at) { this.starts.push(at); }, stop() { this.stopped = true; } };
      sources.push(source);
      return source;
    },
  };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('the chunk player schedules pieces back to back and finishes after the last one ends', async () => {
  const context = fakeContext();
  let started = 0;
  const player = createChunkPlayer({ context, onStart: () => { started++; } });
  player.add('AQID');
  player.add('AQID');
  await tick();
  assert.equal(started, 1);
  assert.equal(context.sources.length, 2);
  assert.ok(Math.abs(context.sources[1].starts[0] - (context.sources[0].starts[0] + 1)) < 1e-9);
  player.end();
  let finished = false;
  void player.done.then(() => { finished = true; });
  await tick();
  assert.equal(finished, false);
  context.sources.forEach(source => source.onended());
  await tick();
  assert.equal(finished, true);
});

test('stopping the chunk player stops what is playing and drops what is queued', async () => {
  const context = fakeContext();
  const player = createChunkPlayer({ context });
  player.add('AQID');
  await tick();
  player.stop();
  player.add('AQID');
  await tick();
  assert.equal(context.sources.length, 1);
  assert.equal(context.sources[0].stopped, true);
  await player.done;
});

// Reply streamed from the model: sentences are spoken before the reply has finished.
function sseResponse(parts) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: part } }] }) + '\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

const STREAMED = 'Runway is four months. Burn is steady, and cash is healthy.';

test('a streamed model reply is requested as a stream and spoken in ordered pieces', async () => {
  const f = fixture();
  const requests = [];
  const context = {
    env: f.env, store: memoryStore(),
    async fetchImpl(url, options) {
      if (url === f.env.VOICE_TTS_URL) return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'audio/wav' } });
      requests.push(JSON.parse(options.body));
      return sseResponse(['Runway is four months. Burn is ', 'steady, and cash ', 'is healthy.']);
    },
  };
  const started = await voice(new Request(base + '/api/voice', { method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'x-a2z-key': f.env.DASHBOARD_KEY }, body: JSON.stringify({ action: 'start' }) }), context);
  const auth = { 'x-a2z-voice': (await started.json()).token };
  const result = await ask(new Request(base + '/api/ask', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ action: 'turn', id: randomUUID(), text: 'What is our runway?', history: [], stream: true, speak: true, audioStream: true }) }), context);
  const events = (await result.text()).trim().split('\n').map(line => JSON.parse(line));
  const audio = events.filter(event => event.type === 'audio' && event.kind === 'answer');
  assert.equal(requests[0].stream, true);
  assert.ok(audio.length >= 2);
  assert.deepEqual(audio.map(event => event.seq), audio.map((_, i) => i));
  assert.equal(audio.map(event => event.text).join(' '), STREAMED);
  const last = events.at(-1);
  assert.equal(last.answer, STREAMED);
  assert.equal(last.audioComplete, true);
  assert.equal(last.audioChunks, audio.length);
});

test('takeSpeech cuts whole sentences, keeps decimals together and takes an early clause only for the first piece', async () => {
  const { takeSpeech } = await import('../netlify/functions/lib/voice/providers.mjs');
  assert.deepEqual(takeSpeech('Rate is 0.1226 now. Next', false), ['Rate is 0.1226 now.', 'Next']);
  assert.equal(takeSpeech('Rate is 0.1226 now', false), null);
  assert.deepEqual(takeSpeech('Runway is four months, and more ', true), ['Runway is four months,', 'and more ']);
  assert.equal(takeSpeech('Runway is four months, and more ', false), null);
  assert.equal(takeSpeech('Short, one ', true), null);
});
