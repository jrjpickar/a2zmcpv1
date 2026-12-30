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
  return { env, context, ttsBodies, start, turn };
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

test('native speech starts on the first model sentence while the model stream is still open', async () => {
  const f = fixture();
  let model;
  const encoder = new TextEncoder();
  const original = f.context.fetchImpl;
  f.context.fetchImpl = async (url, options) => {
    if (url === f.env.VOICE_TTS_URL) return original(url, options);
    assert.equal(JSON.parse(options.body).stream, true);
    return new Response(new ReadableStream({ start(controller) {
      model = controller;
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"First sentence. "}}]}\n\n'));
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const auth = await f.start();
  const response = await ask(new Request(base + '/api/ask', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ action: 'turn', id: randomUUID(), text: 'What is our runway?', history: [], stream: true, speak: true, audioStream: true }),
  }), f.context);
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes('"type":"audio"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += new TextDecoder().decode(chunk.value);
  }
  assert.deepEqual(f.ttsBodies.map(body => body.text), ['First sentence.']);
  assert.ok(!text.includes('"type":"result"'), 'first speech precedes model completion');
  model.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Second sentence."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  model.close();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  const events = text.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(event => event.type === 'audio').map(event => event.seq), [0, 1]);
  assert.deepEqual(f.ttsBodies.map(body => body.text), ['First sentence.', 'Second sentence.']);
  assert.equal(events.find(event => event.type === 'answer').answer, 'First sentence. Second sentence.');
  assert.equal(events.at(-1).audioChunks, 2);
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
  assert.equal(events.at(-1).unspoken, ANSWER, 'the page gets the words it must say itself');
  assert.equal(f.ttsBodies.length, 4, 'a busy service is asked again, but not for ever');
});

test('a busy voice service is asked again, one piece at a time, and the reply is spoken in full', async () => {
  let open = 0, most = 0, calls = 0;
  const f = fixture({}, async () => {
    most = Math.max(most, ++open);
    await new Promise(resolve => setTimeout(resolve, 5));
    open--;
    return ++calls % 2 ? new Response(null, { status: 503 }) : new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'audio/wav' } });
  });
  const last = (await f.turn(await f.start(), { audioStream: true })).at(-1);
  assert.equal(last.audioChunks, 3);
  assert.equal(last.audioComplete, true);
  assert.equal(last.unspoken, undefined);
  assert.equal(most, 1, 'a second request would only take the place of another caller');
});

test('when the time for speech is over the rest goes to the page instead of ending the turn', async () => {
  const sent = [];
  const ctx = { env: { VOICE_TTS_URL: 'http://tts.test/speech' }, signal: new AbortController().signal, speechUntil: Date.now() + 60,
    fetchImpl: async () => { await new Promise(resolve => setTimeout(resolve, 70)); return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'audio/wav' } }); } };
  const result = await synthesizeStream(ctx, 'One is first. Two is second.', chunk => sent.push(chunk.text));
  assert.equal(result.complete, false);
  assert.match(result.unspoken, /Two is second\.$/);
  assert.equal(result.sent, sent.length);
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

// A WAV that plays for this many milliseconds, from a voice computer that needs makeMs[i] for piece i. No real waiting:
// a limit shorter than the work ends the request, as a timeout does.
const wav = ms => new Response(new Uint8Array(44 + ms * 48), { headers: { 'Content-Type': 'audio/wav' } });
function slowVoice(t, makeMs, playMs) {
  const limits = [];
  let call = 0;
  t.mock.method(AbortSignal, 'timeout', ms => { assert.ok(Number.isInteger(ms)); limits.push(ms); const c = new AbortController(); if (ms < makeMs[call]) c.abort(new DOMException('Timed out', 'TimeoutError')); return c.signal; });
  const ctx = { env: { VOICE_TTS_URL: 'http://tts.test/speech' }, signal: new AbortController().signal,
    async fetchImpl(url, options) { call++; options.signal.throwIfAborted(); return wav(playMs); } };
  return { ctx, limits, miss: () => { call++; } };
}

test('a slow piece may take longer while earlier words are still playing', async t => {
  const { ctx } = slowVoice(t, [3000, 12000, 12000], 6000);
  const result = await synthesizeStream(ctx, 'One is first. Two is second. Three is third.', () => {});
  assert.deepEqual([result.sent, result.complete], [3, true]);
});

test('no piece may keep the page waiting until it gives the turn up', async t => {
  const { ctx, limits } = slowVoice(t, [], 60000);
  await synthesizeStream(ctx, 'One is first. Two is second.', () => {});
  assert.ok(Math.max(...limits) <= 25000);
});

test('one slow moment does not shorten the wait of the next reply; two in a row do, and a success clears it', async t => {
  const { ctx, limits, miss } = slowVoice(t, [9000, 6000, 9000, 9000, 5000, 3000, 6000], 100);
  const reply = async () => { limits.length = 0; const { complete } = await synthesizeStream({ ...ctx }, 'One is first.', () => {}); if (!complete) miss(); return [complete, limits[0]]; };
  assert.deepEqual(await reply(), [false, 8000]);
  assert.deepEqual(await reply(), [true, 8000]);
  assert.deepEqual(await reply(), [false, 8000]);
  assert.deepEqual(await reply(), [false, 8000]);
  assert.deepEqual(await reply(), [false, 4000]);
  assert.deepEqual(await reply(), [true, 4000]);
  assert.deepEqual(await reply(), [true, 8000]);
});

test('the voice computer starts the next piece while the turn is still being checked', async () => {
  const log = [];
  const ctx = { env: { VOICE_TTS_URL: 'http://tts.test/speech' }, signal: new AbortController().signal,
    async fetchImpl(url, options) { log.push('ask ' + JSON.parse(options.body).text[0]); return wav(100); } };
  await synthesizeStream(ctx, 'One is first. Two is second.', chunk => log.push('send ' + chunk.text[0]), { before: () => new Promise(resolve => setTimeout(resolve, 20)) });
  assert.deepEqual(log, ['ask O', 'ask T', 'send O', 'send T']);
});

test('an interrupted turn sends nothing more and drops the piece that was asked for ahead', async () => {
  const sent = [], signals = [];
  const ctx = { env: { VOICE_TTS_URL: 'http://tts.test/speech' }, signal: new AbortController().signal,
    async fetchImpl(url, options) { signals.push(options.signal); return signals.length === 1 ? wav(100) : new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason))); } };
  await assert.rejects(synthesizeStream(ctx, 'One is first. Two is second.', chunk => sent.push(chunk), { before: async () => { throw new Error('Voice turn interrupted.'); } }), /interrupted/);
  assert.deepEqual([sent.length, signals.length, signals[1].aborted], [0, 2, true]);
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

test('a queued piece reports that it plays only when it starts to sound, and never after a stop', async () => {
  const context = fakeContext();
  const player = createChunkPlayer({ context });
  const played = [];
  player.add('AQID', { onPlay: () => played.push('first') });
  player.add('AQID', { onPlay: () => played.push('second') }); // starts one second later
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(played, ['first']);
  player.stop();
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.deepEqual(played, ['first']);
});
