import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createKokoro } from '../public/kokoro-tts.mjs';
import { cleanGpuAudio } from '../public/kokoro-audio.mjs';

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };

function browser(t) {
  const original = { Worker: Object.getOwnPropertyDescriptor(globalThis, 'Worker'), window: Object.getOwnPropertyDescriptor(globalThis, 'window') };
  const workers = [], sources = [];
  class Worker {
    messages = [];
    constructor() { workers.push(this); }
    postMessage(data) { this.messages.push(data); if (data.type === 'load') queueMicrotask(() => this.emit({ type: 'ready' })); }
    emit(data) { this.onmessage({ data }); }
    terminate() { this.terminated = true; }
  }
  class AudioContext {
    currentTime = 0;
    destination = {};
    async resume() {}
    async close() {}
    createBuffer(_channels, length, rate) { return { duration: length / rate, copyToChannel() {} }; }
    createBufferSource() {
      const source = { connect() {}, start(at) { this.at = at; }, stop() { this.stopped = true; } };
      sources.push(source);
      return source;
    }
  }
  Object.defineProperty(globalThis, 'Worker', { value: Worker, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: { AudioContext }, configurable: true });
  t.after(() => {
    for (const [name, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  });
  return { workers, sources };
}

test('Kokoro accepts later sentences, schedules contiguous audio, and waits for playback before finishing', async t => {
  const { workers, sources } = browser(t);
  const engine = createKokoro({ voice: 'am_michael' });
  t.after(() => engine.dispose());
  await engine.preload();
  const chunks = [];
  const job = engine.stream({ onChunk: chunk => chunks.push(chunk) });
  let done = false;
  void job.done.then(() => { done = true; });
  job.add('First.');
  await flush();
  const id = workers[0].messages.find(m => m.type === 'speak').id;
  const emit = () => {
    workers[0].emit({ type: 'chunk', id, rate: 1000, samples: new Float32Array(1000).fill(0.3), generationMs: 20 });
    workers[0].emit({ type: 'batch-done', id });
  };
  emit();
  await flush();
  assert.equal(done, false);
  job.add('Second.');
  job.end();
  await flush();
  emit();
  assert.deepEqual(chunks, [{ generationMs: 20, audioMs: 1000 }, { generationMs: 20, audioMs: 1000 }]);
  assert.equal(sources[1].at, sources[0].at + 1);
  assert.equal(done, false);
  sources.forEach(source => source.onended());
  await job.done;
  assert.equal(done, true);
});

test('cancel drops late Kokoro audio and disposal settles pending jobs', async t => {
  const { workers, sources } = browser(t);
  const engine = createKokoro({ voice: 'am_michael' });
  await engine.preload();
  const ack = engine.speak('Checking.');
  await flush();
  const id = workers[0].messages.find(m => m.type === 'speak').id;
  ack.stop();
  workers[0].emit({ type: 'chunk', id, rate: 1000, samples: new Float32Array(100).fill(0.3) });
  await ack.done;
  assert.equal(sources.length, 0);
  assert.ok(workers[0].messages.some(m => m.type === 'cancel' && m.id === id));
  assert.ok(workers[0].messages.some(m => m.type === 'release' && m.id === id));
  const pending = engine.speak('Answer.');
  const rejected = assert.rejects(pending.done, /Voice closed/);
  engine.dispose();
  await rejected;
  assert.equal(workers[0].terminated, true);
});

test('the real worker serializes inference and skips canceled sentences before starting the answer', async () => {
  const source = (await readFile(new URL('../public/kokoro-worker.mjs', import.meta.url), 'utf8'))
    .replace(/^import .*;\n/gm, '').replace(/^const LIBRARY = .*;$/m, "const LIBRARY = 'test';").replace('await import(LIBRARY)', 'await library()');
  const events = [], generated = [];
  const gate = Promise.withResolvers();
  let active = 0, peak = 0;
  const self = { postMessage: event => events.push(event) };
  const library = async () => ({ KokoroTTS: { async from_pretrained() { return { async generate(text) {
    active++; peak = Math.max(peak, active); generated.push(text);
    if (text === 'Slow ack.') await gate.promise;
    active--;
    return { audio: new Float32Array(100).fill(0.2), sampling_rate: 1000 };
  } }; } } });
  const state = new Function('self', 'library', 'cleanGpuAudio', source + '\nreturn {wait:()=>queue,cancelled};')(self, library, cleanGpuAudio);
  const send = data => self.onmessage({ data });
  await send({ type: 'load', voice: 'am_michael', device: 'wasm' });
  await send({ type: 'speak', id: 1, chunks: ['Slow ack.'] });
  await send({ type: 'speak', id: 1, chunks: ['Canceled sentence.'] });
  await flush();
  await send({ type: 'cancel', id: 1 });
  await send({ type: 'release', id: 1 });
  await send({ type: 'speak', id: 2, chunks: ['Answer.'] });
  gate.resolve();
  await state.wait();
  assert.equal(peak, 1);
  assert.deepEqual(generated, ['One moment.', 'Slow ack.', 'Answer.']);
  assert.deepEqual(events.filter(event => event.type === 'chunk').map(event => event.id), [2]);
  assert.equal(state.cancelled.size, 0);
  await send({ type: 'ack', id: 3 });
  assert.deepEqual(generated, ['One moment.', 'Slow ack.', 'Answer.'], 'cached acknowledgements do not run inference');
  assert.equal(events.find(event => event.type === 'chunk' && event.id === 3).generationMs, 0);
});

test('GPU selection falls back to q8 when no adapter exists or warm-up fails, retaining the voice', async () => {
  const source = (await readFile(new URL('../public/kokoro-worker.mjs', import.meta.url), 'utf8'))
    .replace(/^import .*;\n/gm, '').replace(/^const LIBRARY = .*;$/m, "const LIBRARY = 'test';").replace('await import(LIBRARY)', 'await library()');
  for (const gpuPresent of [false, true]) {
    const configurations = [], voices = [], events = [];
    let disposed = false;
    const self = { navigator: gpuPresent ? { gpu: { requestAdapter: async () => ({}) } } : {}, postMessage: event => events.push(event) };
    const library = async () => ({ KokoroTTS: { async from_pretrained(_model, options) {
      configurations.push(options);
      return { model: { async dispose() { disposed = true; } }, async generate(_text, { voice }) {
        voices.push(voice);
        if (options.device === 'webgpu') throw new Error('GPU inference unavailable');
        return { audio: new Float32Array(100).fill(0.1), sampling_rate: 24000 };
      } };
    } } });
    new Function('self', 'library', 'cleanGpuAudio', source)(self, library, cleanGpuAudio);
    await self.onmessage({ data: { type: 'load', device: 'auto', dtype: 'fp32', voice: 'am_michael' } });
    assert.deepEqual(configurations.at(-1), { device: 'wasm', dtype: 'q8' });
    assert.ok(voices.every(voice => voice === 'am_michael'));
    assert.equal(events.at(-1).type, 'ready');
    assert.equal(disposed, gpuPresent);
  }
});
