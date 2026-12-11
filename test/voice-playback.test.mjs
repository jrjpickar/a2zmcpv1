import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTurnJoiner } from '../public/voice-endpoint.mjs';

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

// Exercise the actual page controller with a small DOM/audio boundary, without downloading a model.
async function page(tts = { engine: 'kokoro', voice: 'am_michael', device: 'wasm' }) {
  const source = (await readFile(new URL('../public/voice.js', import.meta.url), 'utf8'))
    .replace(/^import .*;\n/gm, '').replace('export function mountVoice', 'function mountVoice');
  const elements = new Map();
  const element = () => ({ textContent: '', value: '', checked: true, children: [],
    append(...items) { this.children.push(...items); }, replaceChildren() { this.children = []; } });
  const get = name => { if (!elements.has(name)) elements.set(name, element()); return elements.get(name); };
  get('fastvoice').checked = false;
  const form = element();
  form.querySelector = () => get('send');
  const root = { insertAdjacentHTML() {}, addEventListener() {}, querySelector(selector) {
    return selector === 'form' ? form : get(selector.match(/data-([^\]]+)/)[1]);
  } };
  const events = new Map(), engines = [], requests = [];
  let turnController;
  const utterances = [], saved = new Map();
  const window = { addEventListener(type, fn) { events.set(type, fn); }, speechSynthesis: {
    getVoices: () => [{ localService: true, lang: 'en-US' }], cancel() {}, speak(utterance) { utterances.push(utterance); },
  }, localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) }, AudioContext: class { async resume() {} } };
  const document = { hidden: false, addEventListener() {}, removeEventListener() {}, createElement: element, createTextNode: value => value };
  const fakeJob = () => {
    const { promise: done, resolve } = Promise.withResolvers();
    return { done, pieces: [], stopped: false, ended: false, add(text) { this.pieces.push(text); },
      stop() { this.stopped = true; resolve(); }, end() { this.ended = true; resolve(); } };
  };
  const createKokoro = () => {
    const engine = { preloadCalls: 0, disposed: false, jobs: [],
      async preload() { this.preloadCalls++; }, async unlock() {}, dispose() { this.disposed = true; },
      speak(text) { const job = fakeJob(); job.pieces.push(text); this.jobs.push(job); return job; },
      ack() { const job = fakeJob(); job.pieces.push('One moment.'); this.jobs.push(job); return job; },
      stream() { const job = fakeJob(); this.jobs.push(job); return job; } };
    engines.push(engine);
    return engine;
  };
  const fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.action === 'turn') return new Response(new ReadableStream({ start(c) { turnController = c; } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    return Response.json({ token: 'test-token', expires: Date.now() + 600000, stt: [], tts });
  };
  const mount = new Function('window', 'document', 'fetch', 'createKokoro', 'isInterruption', 'isNoiseTranscript', 'createChunkPlayer', 'createTurnJoiner', 'SpeechSynthesisUtterance', source + '\nreturn mountVoice;')
    (window, document, fetch, createKokoro, () => false, () => false, () => { throw new Error('Unexpected server audio'); }, createTurnJoiner, class { constructor(text) { this.text = text; } });
  const call = mount(root);
  await flush();
  const emit = event => turnController.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
  const start = async () => { await get('start').onclick(); await flush(); };
  const send = async () => { get('text').value = 'What is our runway?'; form.onsubmit({ preventDefault() {} }); await flush(); };
  return { get, call, engines, requests, events, utterances, saved, start, send, emit, finish() { turnController.close(); } };
}

test('voice preloads before Start, stays warm across calls, and closes its worker on page exit', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  assert.equal(p.requests[0].action, 'prepare');
  assert.equal(p.engines.length, 1);
  assert.equal(p.engines[0].preloadCalls, 1);
  assert.match(p.get('status').textContent, /Voice ready/);
  await p.start();
  p.get('end').onclick();
  await p.start();
  assert.equal(p.engines.length, 1, 'the same page keeps its compiled model');
  assert.equal(p.engines[0].disposed, false);
  p.events.get('pagehide')();
  assert.equal(p.engines[0].disposed, true);
});

test('first sentence interrupts a hanging acknowledgement and plays before the final result without replay', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  assert.equal(p.requests.at(-1).textStream, true);
  p.emit({ type: 'ack', text: 'Let me look.' });
  await flush();
  const ack = p.engines[0].jobs[0];
  p.emit({ type: 'sentence', text: 'Cash is healthy.' });
  await flush();
  assert.equal(ack.stopped, true);
  assert.deepEqual(p.engines[0].jobs[1].pieces, ['Cash is healthy.']);
  p.emit({ type: 'sentence', text: 'Runway is four months.' });
  p.emit({ type: 'result', answer: 'Cash is healthy. Runway is four months.', transcript: 'What is our runway?', preset: 'mtd', timings: { sttMs: 0, mcpMs: 2, reasoningMs: 10 } });
  p.finish();
  await flush();
  assert.equal(p.engines[0].jobs.length, 2, 'the final response must not synthesize the full answer again');
  assert.equal(p.engines[0].jobs[1].ended, true);
  assert.deepEqual(p.engines[0].jobs[1].pieces, ['Cash is healthy.', 'Runway is four months.']);
  assert.equal(p.get('log').children.length, 2);
});

test('a completed Desk response does not wait for its hanging acknowledgement', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit({ type: 'ack', text: 'Checking now.' });
  await flush();
  const ack = p.engines[0].jobs[0];
  p.emit({ type: 'result', answer: 'Job found.', transcript: 'Find the job.', preset: 'mtd', timings: { sttMs: 0, deskMs: 10 } });
  p.finish();
  await flush();
  assert.equal(ack.stopped, true);
  assert.equal(p.engines[0].jobs.length, 2);
  assert.deepEqual(p.engines[0].jobs[1].pieces, ['Job found.']);
});

test('fast local voice bypasses Kokoro and server synthesis and speaks the ready answer immediately', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  p.get('fastvoice').checked = true;
  p.get('fastvoice').onchange();
  assert.equal(p.saved.get('a2z-voice-fast'), '1');
  assert.equal(p.engines[0].disposed, true, 'fast mode stops CPU model work');
  await p.send();
  const request = p.requests.at(-1);
  assert.equal(request.speak, false);
  assert.equal(request.textStream, undefined);
  assert.equal(request.audioStream, undefined);
  p.emit({ type: 'ack', text: 'Checking.' });
  p.emit({ type: 'result', answer: 'Cash is healthy.', transcript: 'What is our runway?', preset: 'mtd', timings: { sttMs: 0, mcpMs: 2, reasoningMs: 10 } });
  p.finish();
  await flush();
  assert.equal(p.engines[0].jobs.length, 0);
  assert.deepEqual(p.utterances.map(item => item.text), ['Cash is healthy.']);
});

test('server speech shows ready text before audio and reports service failure without changing the voice', async t => {
  const p = await page({ engine: 'server', stream: true });
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit({ type: 'answer', answer: 'Cash is healthy.' });
  await flush();
  assert.equal(p.get('log').children.length, 2, 'answer is visible before audio generation completes');
  p.emit({ type: 'result', answer: 'Cash is healthy.', transcript: 'What is our runway?', preset: 'mtd', audioChunks: 0, audioComplete: false, timings: { sttMs: 0, mcpMs: 2, reasoningMs: 10 } });
  p.finish();
  await flush();
  assert.equal(p.get('log').children.length, 2, 'final result does not duplicate the answer');
  assert.equal(p.engines.length, 0, 'server mode never loads browser Kokoro');
  assert.equal(p.utterances.length, 0, 'a failed service does not silently substitute an OS voice');
  assert.match(p.get('status').textContent, /voice is unavailable/);
});

test('call state shown on screen follows real events and never claims the mic is on', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  const attrs = {};
  p.get('stage').setAttribute = (name, value) => { attrs[name] = value; };
  await p.start();
  assert.equal(attrs['data-state'], 'ready', 'connected with the mic off is not "listening"');
  assert.equal(attrs['data-mic-state'], 'off');
  assert.match(p.get('help').textContent, /cannot hear you/i);
  await p.send();
  assert.equal(attrs['data-state'], 'thinking');
  p.emit({ type: 'answer', answer: 'About four months.' });
  p.finish();
  p.call.unavailable();
  assert.equal(attrs['data-state'], 'error');
  assert.match(p.get('help').textContent, /call-a2z/);
  assert.equal(attrs['data-mic-state'], 'off');
});
