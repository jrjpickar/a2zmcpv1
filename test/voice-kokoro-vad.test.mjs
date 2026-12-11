import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isNoiseTranscript, kokoroConfig } from '../netlify/functions/lib/voice/providers.mjs';

test('kokoroConfig is off by default and validates voice and dtype', () => {
  assert.equal(kokoroConfig({}), null);
  assert.equal(kokoroConfig({ VOICE_KOKORO_VOICE: 'bad voice' }), null);
  assert.deepEqual(kokoroConfig({ VOICE_KOKORO_VOICE: 'am_michael' }), { engine: 'kokoro', voice: 'am_michael', dtype: '', device: 'wasm' });
  // Whine regression: auto and unknown values stay on CPU; only explicit webgpu reaches the GPU path.
  assert.equal(kokoroConfig({ VOICE_KOKORO_VOICE: 'am_michael', VOICE_KOKORO_DEVICE: 'auto' }).device, 'wasm');
  assert.deepEqual(kokoroConfig({ VOICE_KOKORO_VOICE: 'am_michael', VOICE_KOKORO_DEVICE: 'webgpu', VOICE_KOKORO_DTYPE: 'fp32' }), { engine: 'kokoro', voice: 'am_michael', dtype: 'q8', device: 'wasm' });
  assert.equal(kokoroConfig({ VOICE_KOKORO_VOICE: 'am_michael', VOICE_KOKORO_DEVICE: 'wasm' }).device, 'wasm');
  assert.equal(kokoroConfig({ VOICE_KOKORO_VOICE: 'am_michael', VOICE_KOKORO_DTYPE: 'fp32' }).dtype, 'fp32');
  assert.equal(kokoroConfig({ VOICE_KOKORO_VOICE: 'am_michael', VOICE_KOKORO_DTYPE: 'nope' }).dtype, '');
});

test('Whisper noise phrases are dropped, real questions are kept', () => {
  for (const text of ['', ' Thank you. ', 'you', 'Thanks for watching!', 'Um...']) assert.equal(isNoiseTranscript(text), true, text);
  for (const text of ['How many dials yesterday?', 'Thank you, now show leads']) assert.equal(isNoiseTranscript(text), false, text);
});

// Runs the real worklet source with a fake AudioWorklet global scope.
async function loadVad(rate = 48000) {
  const source = await readFile(new URL('../public/voice-vad.js', import.meta.url), 'utf8');
  let Processor;
  const scope = {
    sampleRate: rate, currentTime: 0,
    AudioWorkletProcessor: class { constructor() { this.port = { messages: [], postMessage(m) { this.messages.push(m); } }; } },
    registerProcessor: (_, cls) => { Processor = cls; },
  };
  new Function(...Object.keys(scope), source)(...Object.values(scope));
  return { vad: new Processor(), rate };
}
const frame = (level, n = 128) => [[Float32Array.from({ length: n }, (_, i) => (i % 2 ? level : -level))]];
const run = (vad, level, seconds, rate) => { for (let i = 0; i < Math.round(seconds * rate / 128); i++) vad.process(frame(level)); };
const types = vad => vad.port.messages.map(m => m.type);

test('VAD sends a real utterance after a pause', async () => {
  const { vad, rate } = await loadVad();
  run(vad, 0.002, 1, rate);
  run(vad, 0.2, 1, rate);
  run(vad, 0.002, 0.5, rate);
  assert.deepEqual(types(vad), ['onset', 'utterance']);
});

test('VAD drops short blips', async () => {
  const { vad, rate } = await loadVad();
  run(vad, 0.002, 1, rate);
  run(vad, 0.2, 0.1, rate);
  run(vad, 0.002, 0.5, rate);
  assert.deepEqual(types(vad), ['onset', 'noise']);
});

test('VAD learns constant background noise instead of sending it forever', async () => {
  const { vad, rate } = await loadVad();
  run(vad, 0.05, 30, rate); // Fan or TV with no pauses.
  const sent = types(vad);
  assert.equal(sent.includes('utterance'), false);
  assert.ok(sent.includes('noise'));
  vad.port.messages.length = 0;
  run(vad, 0.05, 10, rate); // Same noise afterwards is now below the floor.
  assert.deepEqual(types(vad), []);
  run(vad, 0.4, 1, rate); // Speech over the noise still counts.
  run(vad, 0.05, 0.6, rate);
  assert.deepEqual(types(vad), ['onset', 'utterance']);
});

test('speech chunks: plain text, fast first piece, decimals intact', async () => {
  const { speechChunks } = await import('../public/kokoro-tts.mjs');
  const chunks = speechChunks('The report looks mostly consistent, but a few fields are missing: - **Connect rate** is 0.1226 now. Short one.');
  assert.equal(chunks[0], 'The report looks mostly consistent,');
  assert.ok(chunks.every(c => !/[*#`]/.test(c)));
  assert.ok(chunks.some(c => c.includes('0.1226')));
  assert.deepEqual(speechChunks(''), []);
});

test('Netlify and the VM send the same Kokoro CSP', async () => {
  const read = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
  const netlify = (await read('netlify.toml')).match(/Content-Security-Policy = "([^"]+)"/)[1];
  const vm = (await read('server/index.mjs')).match(/'Content-Security-Policy': "([^"]+)"/)[1];
  assert.equal(netlify, vm);
  assert.match(vm, /worker-src 'self' blob:/);
});

test('browser barge-in ignores Jose\'s own echo and one-word blips but accepts a real interruption', async () => {
  const { isEcho, isInterruption } = await import('../public/voice-noise.mjs');
  const said = "Okay, I'll draft Change Order 2 for 123 Main Street. Say confirm, or cancel.";
  assert.equal(isEcho('draft change order 2 for 123 main', said), true);
  assert.equal(isInterruption('draft change order 2 for 123 main', said), false);
  assert.equal(isInterruption('stop', said), false);
  assert.equal(isInterruption('um', said), false);
  assert.equal(isInterruption('no wait, use 456 Elm instead', said), true);
  assert.equal(isInterruption('cancel that', said), true);
  assert.equal(isInterruption('say confirm or cancel', said), false); // repeating his own words is an echo
});

test('trimSilence cuts the quiet edges of a Kokoro piece and keeps a margin around the speech', async () => {
  const { trimSilence } = await import('../public/kokoro-tts.mjs');
  const rate = 1000;
  const piece = new Float32Array(1000);
  for (let i = 300; i < 600; i++) piece[i] = 0.4; // speech from 300 to 599, silence around it
  const trimmed = trimSilence(piece, rate);
  assert.equal(trimmed.length, 20 + 300 + 60, 'margin kept: 20 ms before, 60 ms after');
  assert.ok(trimmed[20] > 0.39 && trimmed[19] === 0);
  const silent = new Float32Array(500);
  assert.equal(trimSilence(silent, rate).length, 500, 'all-silent input is returned untouched');
  const tight = new Float32Array(100).fill(0.3);
  assert.equal(trimSilence(tight, rate).length, 100, 'no silence, nothing cut');
});
