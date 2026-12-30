// Moving between voice computers: who is asked, when the next one is asked, and what each one is told. All made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pageHosts, requestTailnetSpeech, speechHosts } from '../netlify/functions/lib/voice/hosts.mjs';
import { synthesizeStream, ttsConfig, voicePass } from '../netlify/functions/lib/voice/providers.mjs';
import { createTailnetVoice } from '../public/voice-tailnet.mjs';
import { createVoiceSwitch } from '../public/voice-switch.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const wav = ms => new Response(new Uint8Array(44 + ms * 48), { headers: { 'Content-Type': 'audio/wav' } });
const stuck = signal => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
const never = () => new AbortController().signal;
const MAIN = 'http://tts.test/speech', PC = 'https://pc.tail1.ts.net', MAC = 'https://mac2.tail1.ts.net', KEY = 'k'.repeat(64), KEY2 = 'q'.repeat(64);
const env = () => ({ VOICE_TTS_URL: MAIN, VOICE_TTS_KEY: 'main-key', VOICE_TTS_VOICE: 'am_michael', VOICE_TTS_BACKUP_URLS: PC + ', ' + MAC, VOICE_TTS_BACKUP_KEYS: KEY + ',' + KEY2 });

test('switch: the main computer leads, a failed one is asked last, and it leads again after its rest', async () => {
  let time = 1e6;
  const s = createVoiceSwitch(['a', 'b'], { now: () => time }), asked = [];
  const run = bad => s.first(async id => { asked.push(id); if (id === bad) throw new Error('down'); return { id, playMs: 1000 }; }, { signal: never(), hedgeMs: 1000 });
  assert.equal((await run()).id, 'a');
  assert.equal((await run('a')).id, 'b');
  assert.deepEqual(s.order(), ['b', 'a']);
  time += 31000;
  assert.deepEqual(s.order(), ['a', 'b']);
  assert.deepEqual(asked, ['a', 'a', 'b']);
});

test('switch: busy moves on at once but is not held against the computer', async () => {
  const s = createVoiceSwitch(['a', 'b']);
  const { id } = await s.first(async who => { if (who === 'a') throw Object.assign(new Error('busy'), { busy: true }); return { id: who, playMs: 1000 }; }, { signal: never(), hedgeMs: 1000 });
  assert.equal(id, 'b');
  assert.deepEqual(s.order(), ['a', 'b']);
});

test('switch: a slow computer is joined by the next one, the first sound wins, and the winner leads', async () => {
  const s = createVoiceSwitch(['a', 'b']), stops = [];
  const result = await s.first(async (id, signal) => { if (id === 'a') { stops.push(signal); await stuck(signal); } await pause(5); return { id, playMs: 1000 }; }, { signal: never(), hedgeMs: 60 });
  assert.equal(result.id, 'b');
  assert.equal(stops[0].aborted, true, 'the slow one is told to stop');
  assert.deepEqual(s.order(), ['b', 'a']);
});

test('switch: a backup that was stopped just after it was asked does not count as fast', async () => {
  const s = createVoiceSwitch(['a', 'b']);
  const { id } = await s.first(async (who, signal) => { if (who === 'b') await stuck(signal); await pause(50); return { id: who, playMs: 1000 }; }, { signal: never(), hedgeMs: 35 });
  assert.equal(id, 'a');
  assert.deepEqual(s.order(), ['a', 'b']);
});

test('switch: a small difference in speed does not make it jump about, and old speeds are forgotten', async () => {
  let time = 1e6;
  const s = createVoiceSwitch(['a', 'b'], { now: () => time });
  const took = async (id, ms) => { await s.first(async who => { if (who !== id) throw Object.assign(new Error(), { busy: true }); time += ms; return { id, playMs: 1000 }; }, { signal: never(), hedgeMs: 1000 }); };
  await took('a', 1000); await took('b', 900);
  assert.deepEqual(s.order(), ['a', 'b']);
  await took('b', 400);
  assert.deepEqual(s.order(), ['b', 'a']);
  time += 121000;
  assert.deepEqual(s.order(), ['a', 'b']);
});

test('switch: a caller who interrupts stops every computer and is held against none', async () => {
  const s = createVoiceSwitch(['a', 'b']), stop = new AbortController(), signals = [];
  const job = s.first((id, signal) => { signals.push(signal); return stuck(signal); }, { signal: stop.signal, hedgeMs: 5 });
  await pause(20);
  stop.abort(new Error('interrupted'));
  await assert.rejects(job, /interrupted/);
  assert.deepEqual([signals.length, signals.every(signal => signal.aborted), s.order()], [2, true, ['a', 'b']]);
});

test('server: the reply goes on in the same voice when the main computer fails, and only words and the voice are sent', async () => {
  const seen = [], sent = [];
  const ctx = { env: env(), signal: never(), session: { ghlUserId: 'person-1', scopes: ['*'] },
    async fetchImpl(url, options) { seen.push([url, options]); return new Response(null, { status: 500 }); },
    async tailnetImpl(url, options) { seen.push([url, options]); return wav(100); } };
  const result = await synthesizeStream(ctx, 'One is first. Two is second.', chunk => sent.push(chunk.text));
  assert.deepEqual([result.complete, sent], [true, ['One is first.', 'Two is second.']]);
  assert.deepEqual(seen.map(([url]) => url), [MAIN, PC, PC], 'the failed computer is not asked again for each sentence');
  for (const [url, { headers, body }] of seen) {
    assert.deepEqual(Object.keys(JSON.parse(body)), ['text', 'voice']);
    assert.deepEqual(Object.keys(headers).sort(), ['Authorization', 'Content-Type']);
    assert.equal(headers.Authorization, 'Bearer ' + (url === MAIN ? 'main-key' : KEY), 'each computer gets only its own key');
  }
});

test('server: only when every computer fails do the words go to the page', async () => {
  const asked = [];
  const ctx = { env: env(), signal: never(), async fetchImpl(url) { asked.push(url); return new Response(null, { status: 500 }); }, async tailnetImpl(url) { asked.push(url); return new Response(null, { status: 500 }); } };
  const result = await synthesizeStream(ctx, 'One is first.', () => {});
  assert.deepEqual([result.complete, result.unspoken, asked], [false, 'One is first.', [MAIN, PC, MAC]]);
});

test('settings: a backup needs a Tailscale address and its own key; a bad one is left out alone', () => {
  assert.deepEqual(speechHosts(env()).map(host => host.url), [MAIN, PC, MAC]);
  assert.deepEqual(speechHosts({ ...env(), VOICE_TTS_BACKUP_URLS: 'https://evil.test,' + MAC }).map(host => [host.url, host.key]).at(-1), [MAC, KEY2]);
  assert.deepEqual(speechHosts({ ...env(), VOICE_TTS_BACKUP_KEYS: 'short,' + KEY2 }).map(host => host.url), [MAIN, MAC]);
  assert.deepEqual(speechHosts({ VOICE_TTS_BACKUP_URLS: PC, VOICE_TTS_BACKUP_KEYS: KEY }), [], 'no main computer, no server speech');
  assert.equal(speechHosts({ VOICE_TTS_URL: MAIN }).length, 1);
});

test('a voice computer is reached at a Tailscale name only', async () => {
  for (const url of ['https://example.com', 'http://pc.tail1.ts.net', 'https://pc.tail1.ts.net.evil.test', 'https://pc.tail1.ts.net/x']) await assert.rejects(requestTailnetSpeech(url, { body: '{}' }, { address: async () => '100.64.0.1' }), /Invalid voice computer/);
});

const office = { VOICE_KOKORO_VOICE: 'am_michael', VOICE_TAILNET_URL: 'https://mac.tail1.ts.net', VOICE_TAILNET_SECRET: 's'.repeat(40), VOICE_TAILNET_BACKUP_URLS: PC, VOICE_TAILNET_BACKUP_SECRETS: 'b'.repeat(40) };
globalThis.window = { AudioContext: class { async resume() {} async close() {} } };

test('page: each computer gets its own pass, no secret reaches the page, and the call goes on when the main one is off', async () => {
  const config = ttsConfig(office), passes = voicePass(office, 1000);
  assert.deepEqual(config.tailnetBackups, [PC]);
  assert.notEqual(passes.ttsPass, passes.ttsBackupPasses[0]);
  assert.doesNotMatch(JSON.stringify([config, passes]), /ssss|bbbb/);
  assert.deepEqual(pageHosts({ ...office, VOICE_TAILNET_SECRET: 'short' }), [], 'no main computer, no office voice');
  const asked = [];
  const engine = createTailnetVoice(config, { retryMs: 1, fetchImpl: async (url, init) => {
    if (!url.startsWith(PC)) throw new TypeError('Failed to fetch');
    if (url.endsWith('/health')) return Response.json({ ok: true });
    asked.push([JSON.parse(init.body).text, init.headers.Authorization]);
    return new Response(new ArrayBuffer(4844));
  }, createPlayer: ({ onStart }) => ({ done: Promise.resolve(), add() { onStart?.(); }, end() {}, stop() {} }) });
  engine.setPass(passes.ttsPass, passes.ttsBackupPasses);
  await engine.speak('Cash is healthy.').done;
  assert.ok(asked.some(([text]) => text === 'Cash is healthy.'));
  assert.ok(asked.every(([, key]) => key === 'Bearer ' + passes.ttsBackupPasses[0]));
});
