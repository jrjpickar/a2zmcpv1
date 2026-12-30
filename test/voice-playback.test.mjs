import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTurnJoiner } from '../public/voice-endpoint.mjs';
import { initialRoute, reduceRoute, routeQuiet, routeText } from '../public/voice-status.mjs';
import { createOnce } from '../public/voice-once.mjs';

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

// Exercise the actual page controller with a small DOM/audio boundary, without downloading a model.
async function page(tts = { engine: 'kokoro', voice: 'am_michael', device: 'wasm' }, { officeUp = true, stt = [], recognition = true, micError = null } = {}) {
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
  }, localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) }, isSecureContext: true, AudioContext: class { state = 'running'; sampleRate = 48000; currentTime = 0; destination = {}; audioWorklet = { async addModule() {} }; async resume() {} async close() { this.state = 'closed'; }
    createMediaStreamSource() { return { connect: node => node }; } } };
  const recognizers = [], worklets = [];
  if (recognition) window.webkitSpeechRecognition = class { constructor() { recognizers.push(this); } start() { this.started = true; } abort() { this.aborted = true; } };
  const navigator = { mediaDevices: { async getUserMedia() { if (micError) throw micError; return { getTracks: () => [{ stop() {} }] }; } } };
  const AudioWorkletNode = class { constructor() { this.port = { postMessage() {} }; worklets.push(this); } connect() { return this; } };
  const document = { hidden: false, addEventListener() {}, removeEventListener() {}, createElement: element, createTextNode: value => value };
  const fakeJob = () => {
    const { promise: done, resolve, reject } = Promise.withResolvers();
    return { done, fail: reject, pieces: [], stopped: false, ended: false, add(text) { this.pieces.push(text); },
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
  const createTailnetVoice = () => Object.assign(createKokoro(), { where: ' (office voice)', setPass(value) { this.pass = value; },
    async preload() { if (!officeUp) throw new Error('unreachable'); } });
  const fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.action === 'turn') return new Response(new ReadableStream({ start(c) { turnController = c; } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    return Response.json({ token: 'test-token', expires: Date.now() + 600000, stt, tts, ttsPass: 'test-pass' });
  };
  const mount = new Function('window', 'document', 'fetch', 'createKokoro', 'createTailnetVoice', 'isInterruption', 'isNoiseTranscript', 'createChunkPlayer', 'createTurnJoiner', 'initialRoute', 'reduceRoute', 'routeQuiet', 'routeText', 'createOnce', 'SpeechSynthesisUtterance', 'navigator', 'AudioWorkletNode', source + '\nreturn mountVoice;')
    (window, document, fetch, createKokoro, createTailnetVoice, () => false, () => false, () => { throw new Error('Unexpected server audio'); }, createTurnJoiner, initialRoute, reduceRoute, routeQuiet, routeText, createOnce, class { constructor(text) { this.text = text; } }, navigator, AudioWorkletNode);
  const call = mount(root);
  await flush();
  const emit = event => turnController.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
  // start: connected with the mic left off, as after a dropped line. press: the person presses Start.
  const start = async () => { await call.start(false); await flush(); };
  const press = async () => { await get('start').onclick(); await flush(); };
  const send = async () => { get('text').value = 'What is our runway?'; form.onsubmit({ preventDefault() {} }); await flush(); };
  const speakTurn = async () => { worklets.at(-1).port.onmessage({ data: { type: 'utterance', samples: new Float32Array(3200), endedAt: 0 } }); await flush(); };
  return { recognizers, worklets, speakTurn, get, call, engines, requests, events, utterances, saved, start, press, send, emit, finish() { turnController.close(); } };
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

test('server speech shows ready text before audio and says the reply in the device voice when the service fails', async t => {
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
  assert.deepEqual(p.utterances.map(item => item.text), ['Cash is healthy.'], 'the caller never sits in silence');
  assert.match(p.get('status').textContent, /backup voice/, 'and the change of voice is not hidden');
  p.utterances[0].onend();
  assert.match(p.get('status').textContent, /Connected/);
});

test('with no device voice the page still says that Jose cannot be heard', async t => {
  const p = await page({ engine: 'server', stream: true });
  t.after(() => p.call.unavailable());
  await p.start();
  p.get('speak').checked = false;
  await p.send();
  p.emit({ type: 'result', answer: 'Cash is healthy.', transcript: 'What is our runway?', preset: 'mtd', audioChunks: 0, audioComplete: false, timings: { sttMs: 0, mcpMs: 2, reasoningMs: 10 } });
  p.finish();
  await flush();
  assert.equal(p.utterances.length, 0, 'replies turned off stay silent');
});

test('a dropped line comes back by itself, with the microphone as it was', async t => {
  const p = await page({ engine: 'server', stream: true }, { stt: ['groq'] });
  t.after(() => p.call.unavailable());
  await p.start();
  p.get('mic').onclick();
  await flush();
  assert.equal(p.worklets.length, 1);
  await p.send();
  p.finish(); // the stream ends with no result
  await flush();
  assert.match(p.get('status').textContent, /could not|unavailable|Listening/i, 'a server fault keeps the call open');
  p.events.get('offline')();
  assert.match(p.get('status').textContent, /Offline/);
  p.events.get('online')();
  await new Promise(resolve => setTimeout(resolve, 800));
  await flush();
  assert.equal(p.requests.filter(item => item.action === 'resume').length, 1);
  assert.equal(p.worklets.length, 2, 'the mic is on again');
  p.get('end').onclick();
  p.events.get('online')();
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(p.requests.filter(item => item.action === 'resume').length, 1, 'an ended call stays ended');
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

test('a browser recognition network error moves to server speech once and keeps the call', async t => {
  const p = await page(null, { stt: ['local', 'browser'] });
  t.after(() => p.call.unavailable());
  await p.start();
  p.get('browser').onclick();
  await flush();
  assert.equal(p.recognizers.length, 1);
  p.recognizers[0].onerror({ error: 'network' });
  await flush();
  assert.equal(p.worklets.length, 1, 'server speech is listening');
  assert.match(p.get('status').textContent, /^Listening · Switched to Jose’s own speech service/);
  assert.equal(p.get('micstate').textContent, 'Mic on');
  assert.equal(p.requests.some(r => r.action === 'end'), false);
  // The server then fails too. It does not bounce back to the browser that just failed.
  await p.speakTurn();
  assert.equal(typeof p.requests.at(-1).audio, 'string');
  p.emit({ type: 'error', status: 502, code: 'speech_unavailable', error: 'Speech transcription failed.' });
  p.finish();
  await flush();
  assert.equal(p.recognizers.length, 1);
  assert.match(p.get('help').textContent, /speech service is not answering\. Say it again, or type/);
  assert.equal(p.get('send').disabled, false, 'typing still works');
});

test('when no speech service is left the page says so and does not blame the connection', async t => {
  const p = await page(null, { stt: ['browser'] });
  t.after(() => p.call.unavailable());
  await p.start();
  p.get('mic').onclick();
  await flush();
  p.recognizers[0].onerror({ error: 'network' });
  await flush();
  assert.equal(p.worklets.length, 0);
  assert.match(p.get('help').textContent, /No speech service is working right now.*Your connection is fine\. Type/);
  assert.doesNotMatch(p.get('help').textContent + p.get('status').textContent, /check/i);
  assert.equal(p.get('send').disabled, false);
  // A press on the button is a new try.
  p.get('mic').onclick();
  await flush();
  assert.equal(p.recognizers.length, 2);
});

test('failed server speech falls back to the browser, then to typing', async t => {
  const p = await page(null, { stt: ['local', 'groq', 'browser'] });
  t.after(() => p.call.unavailable());
  await p.start();
  p.get('mic').onclick();
  await flush();
  assert.equal(p.recognizers.length, 0, 'server speech comes first');
  await p.speakTurn();
  p.emit({ type: 'error', status: 504, code: 'speech_unavailable', error: 'Speech transcription timed out. Try again.' });
  p.finish();
  await flush();
  assert.equal(p.recognizers.length, 1);
  assert.match(p.get('status').textContent, /Please say that again/);
  p.recognizers[0].onerror({ error: 'network' });
  await flush();
  assert.equal(p.worklets.length, 1, 'no bounce back to the server');
  assert.match(p.get('help').textContent, /No speech service/);
});

test('an ordinary failed turn or a blocked microphone does not change the speech choice', async t => {
  const p = await page(null, { stt: ['local', 'browser'] });
  t.after(() => p.call.unavailable());
  await p.start();
  p.get('mic').onclick();
  await flush();
  await p.speakTurn();
  p.emit({ type: 'error', status: 502, error: 'Voice providers are unavailable.' });
  p.finish();
  await flush();
  assert.equal(p.recognizers.length, 0);
  assert.equal(p.get('micstate').textContent, 'Mic on');
  const blocked = await page(null, { stt: ['local', 'browser'], micError: Object.assign(new Error('x'), { name: 'NotAllowedError' }) });
  t.after(() => blocked.call.unavailable());
  await blocked.start();
  blocked.get('mic').onclick();
  await flush();
  assert.equal(blocked.recognizers.length, 0);
  assert.match(blocked.get('status').textContent, /permission denied/);
  const none = await page(null, { stt: [] });
  t.after(() => none.call.unavailable());
  await none.start();
  assert.match(none.get('help').textContent, /voice input is not set up here/);
});

const office = { engine: 'kokoro', voice: 'am_michael', device: 'wasm', tailnet: 'https://mac.tail1.ts.net' };

test('the office voice is used first and gets the pass from the call', async t => {
  const p = await page(office);
  t.after(() => p.call.unavailable());
  await p.start();
  assert.equal(p.engines.length, 1);
  assert.equal(p.engines[0].pass, 'test-pass');
  assert.match(p.get('status').textContent, /Voice ready/);
  p.get('fastvoice').checked = true;
  p.get('fastvoice').onchange();
  p.get('fastvoice').checked = false;
  p.get('fastvoice').onchange();
  assert.equal(p.engines[1].pass, 'test-pass', 'a voice made during the call gets the pass too');
});

test('without Tailscale the page uses Kokoro in the browser, and tries the office again on the next call', async t => {
  const p = await page(office, { officeUp: false });
  t.after(() => p.call.unavailable());
  assert.equal(p.engines.length, 2);
  assert.equal(p.engines[0].disposed, true);
  assert.equal(p.engines[1].where, undefined);
  await p.start();
  assert.equal(p.engines[2].where, ' (office voice)');
});

test('an office failure before any sound speaks once with browser Kokoro, not the system voice', async t => {
  const p = await page(office);
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit({ type: 'sentence', text: 'Cash is healthy.' });
  await flush();
  p.engines[0].jobs[0].fail(new Error('down'));
  await flush();
  p.emit({ type: 'result', answer: 'Cash is healthy.', transcript: 'What is our runway?', preset: 'mtd', timings: { sttMs: 0, mcpMs: 2, reasoningMs: 10 } });
  p.finish();
  await flush();
  assert.equal(p.engines.length, 2);
  assert.deepEqual(p.engines[1].jobs.map(job => job.pieces), [['Cash is healthy.']]);
  assert.equal(p.utterances.length, 0);
});

test('pressing Start turns the microphone on with the call, and a muted caller stays muted after a dropped line', async t => {
  const p = await page({ engine: 'server', stream: true }, { stt: ['groq'] });
  t.after(() => p.call.unavailable());
  await p.press();
  assert.equal(p.worklets.length, 1);
  assert.equal(p.get('micstate').textContent, 'Mic on');
  p.get('mic').onclick();
  assert.equal(p.get('micstate').textContent, 'Mic off');
  p.events.get('offline')();
  await p.press(); // Reconnect
  assert.equal(p.requests.at(-1).action, 'resume');
  assert.equal(p.worklets.length, 1, 'still muted');
});

test('a refused microphone keeps the call open, says what to do, and leaves typing on', async t => {
  const p = await page(null, { stt: ['groq'], micError: Object.assign(new Error('x'), { name: 'NotAllowedError' }) });
  t.after(() => p.call.unavailable());
  await p.press();
  assert.match(p.get('help').textContent, /Allow the microphone/);
  assert.equal(p.get('mic').textContent, 'Try mic again');
  assert.equal(p.get('send').disabled, false);
  const typed = await page(null, { stt: [] });
  t.after(() => typed.call.unavailable());
  await typed.press();
  assert.match(typed.get('help').textContent, /voice input is not set up here/);
});
