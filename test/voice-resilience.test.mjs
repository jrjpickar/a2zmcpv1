import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { readFile } from 'node:fs/promises';
import ask from '../netlify/functions/ask.mjs';
import voice, { approvalOf, DECISION } from '../netlify/functions/voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { createTurnJoiner } from '../public/voice-endpoint.mjs';
import { initialRoute, reduceRoute, ROUTE_TEXT, routeQuiet, routeText } from '../public/voice-status.mjs';
import { createOnce } from '../public/voice-once.mjs';

const base = 'http://127.0.0.1:8888';
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };

// Route status: only real results move the route, and only fixed words reach the page.
test('route follows the worker that really answered and returns to primary only on a result', () => {
  let s = initialRoute();
  s = reduceRoute(s, { type: 'served', role: 'primary', at: 1 });
  s = reduceRoute(s, { type: 'served', role: 'backup', at: 2 });
  assert.equal(routeText(s), 'Backup active');
  assert.equal(s.switches, 1);
  assert.equal(s.at, 2);
  s = reduceRoute(s, { type: 'served', role: 'primary', at: 3 });
  assert.equal(routeText(s), 'Primary available');
  assert.equal(s.switches, 2);
  assert.equal(routeQuiet(s), true, 'the line stays hidden while primary is fine');
});

test('a reconnect alone is not proof of primary; a failed health check is not either', () => {
  let s = reduceRoute(initialRoute(), { type: 'served', role: 'backup', at: 1 });
  s = reduceRoute(s, { type: 'lost' });
  assert.equal(routeText(s), 'Reconnecting');
  assert.equal(routeQuiet(s), false);
  s = reduceRoute(s, { type: 'health', role: 'primary', ok: false, at: 2 });
  assert.equal(routeText(s), 'Reconnecting');
  s = reduceRoute(s, { type: 'health', role: 'primary', ok: true, at: 3 });
  assert.equal(routeText(s), 'Primary available');
});

test('DENIED ends in one plain state and no other route is tried until a real result', () => {
  let s = reduceRoute(initialRoute(), { type: 'served', role: 'backup', at: 1 });
  s = reduceRoute(s, { type: 'failure', code: 'DENIED' });
  assert.equal(routeText(s), 'Voice temporarily unavailable');
  assert.equal(s.code, 'DENIED');
  s = reduceRoute(s, { type: 'failure', code: 'TIMEOUT' });
  assert.equal(routeText(s), 'Voice temporarily unavailable', 'another failure does not reopen a route');
  s = reduceRoute(s, { type: 'served', role: 'primary', at: 2 });
  assert.equal(routeText(s), 'Primary available');
});

test('a failure while reconnecting means voice is unavailable', () => {
  const s = reduceRoute(reduceRoute(initialRoute(), { type: 'lost' }), { type: 'failure', code: 'UNAVAILABLE' });
  assert.equal(routeText(s), 'Voice temporarily unavailable');
});

test('the normal page never names a host or worker', () => {
  for (const text of Object.values(ROUTE_TEXT)) assert.doesNotMatch(text, /host|tailnet|mac|worker|backup-|\.|:|\d/i, text);
});

// Once-only guards: a repeated thing is handled once, the set stays bounded.
test('transcripts, answers, pieces and approvals are each handled once, keyed by turn', () => {
  const once = createOnce();
  assert.equal(once.once('t1', 'transcript'), true);
  assert.equal(once.once('t1', 'transcript'), false, 'a repeated transcript is dropped');
  assert.equal(once.once('t2', 'transcript'), true, 'another turn is its own key');
  assert.equal(once.once('t1', 'piece', 0), true);
  assert.equal(once.once('t1', 'piece', 0), false);
  assert.equal(once.once('t1', 'piece', 1), true);
});

test('an approval runs once across a switch or a replay', () => {
  const once = createOnce();
  assert.equal(once.once('t1', 'approval', 'a1'), true, 'voice confirm runs it');
  assert.equal(once.once('t1', 'approval', 'a1'), false, 'a replay or a click on the same approval does not run it again');
  assert.equal(once.once('t1', 'approval', 'a2'), true, 'a different approval is its own key');
});

test('the once set is bounded: the oldest keys go first', () => {
  const once = createOnce(2);
  once.once('t', 'a'); once.once('t', 'b'); once.once('t', 'c');
  assert.equal(once.once('t', 'c'), false, 'recent keys are kept');
  assert.equal(once.once('t', 'a'), true, 'the oldest key was dropped');
});

test('after a switch, a replayed stream skips heard pieces and speech goes on from the first new one', () => {
  const once = createOnce();
  const played = [];
  const pieces = [[0, 'One.'], [1, 'Two.'], [0, 'One.'], [1, 'Two.'], [2, 'Three.']];
  for (const [index, text] of pieces) if (once.once('t1', 'piece', index)) played.push(text);
  assert.deepEqual(played, ['One.', 'Two.', 'Three.']);
});

// Server: a repeated turn id is refused without a second model call.
function fixture(overrides = {}) {
  const env = {
    DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key-0123456789abcdef',
    MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq,gemini', GROQ_API_KEY: 'test-groq',
    GEMINI_API_KEY: 'test-gemini', VOICE_GEMINI_MODEL: 'test-model',
    SLACK_SIGNING_SECRET: 'test-slack-signing-secret', VOICE_SLACK_APP_ID: 'A99',
    VOICE_SLACK_LINKS: '{"T01:U01":"ghl-user"}', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location',
    GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-user', GHL_APP_SHARED_SECRET: 'test-shared-key',
    GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345', ...overrides,
  };
  const calls = [];
  const context = {
    env, store: memoryStore(),
    async fetchImpl(url, options) {
      calls.push({ url, options });
      if (url.includes('groq.com')) return new Response(null, { status: 429 });
      return Response.json({ choices: [{ message: { content: 'Sample runway is approximately four months.' } }] });
    },
  };
  const makeRequest = (action, data, headers = {}) => new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ action, ...data }),
  });
  const call = (action, data, headers) => (action === 'turn' ? ask : voice)(makeRequest(action, data, headers), context);
  const start = async () => {
    const result = await call('start', {}, { 'x-a2z-key': env.DASHBOARD_KEY });
    return { 'x-a2z-voice': (await result.json()).token };
  };
  return { calls, call, start, context };
}

test('a repeated turn id runs once: the repeat is refused as already handled with no second model call', async () => {
  const f = fixture();
  const auth = await f.start();
  const turn = { id: randomUUID(), text: 'How many proposals went out this week?', history: [] };
  assert.equal((await f.call('turn', turn, auth)).status, 200);
  const before = f.calls.length;
  const again = await f.call('turn', turn, auth);
  assert.equal(again.status, 409);
  const body = await again.json();
  assert.equal(body.code, 'already_handled');
  assert.match(body.error, /already has that message/);
  assert.equal(f.calls.length, before, 'no model call for the repeat');
});

// Page: a fake DOM and a fake turn stream, as the playback test uses. Only the parts these tests read are kept.
async function page(tts = { engine: 'kokoro', voice: 'am_michael', device: 'wasm' }, chunkPlayer = () => { throw new Error('Unexpected server audio'); }) {
  const source = (await readFile(new URL('../public/voice.js', import.meta.url), 'utf8'))
    .replace(/^import .*;\n/gm, '').replace('export function mountVoice', 'function mountVoice');
  const elements = new Map();
  const element = () => ({ textContent: '', value: '', checked: true, hidden: false, children: [],
    append(...items) { this.children.push(...items); }, replaceChildren() { this.children = []; } });
  const get = name => { if (!elements.has(name)) elements.set(name, element()); return elements.get(name); };
  get('fastvoice').checked = false;
  const form = element();
  form.querySelector = () => get('send');
  const root = { insertAdjacentHTML() {}, addEventListener() {}, querySelector(selector) {
    return selector === 'form' ? form : get(selector.match(/data-([^\]]+)/)[1]);
  } };
  const engines = [], requests = [], state = { deny: false, stops: 0, refuse: 0, opened: 0, timeout: false };
  let turnController;
  const window = { addEventListener() {}, speechSynthesis: { getVoices: () => [{ localService: true, lang: 'en-US' }], cancel() {}, speak() {} },
    localStorage: { getItem: () => null, setItem() {} }, isSecureContext: true,
    AudioContext: class { state = 'running'; sampleRate = 48000; currentTime = 0; destination = {}; audioWorklet = { async addModule() {} }; async resume() {} async close() {} createMediaStreamSource() { return { connect: node => node }; } } };
  const navigator = { mediaDevices: { async getUserMedia() { state.opened++; return { getTracks: () => [{ stop() { state.stops++; } }] }; } } };
  const AudioWorkletNode = class { constructor() { this.port = { postMessage() {} }; } connect() { return this; } };
  const document = { hidden: false, addEventListener() {}, removeEventListener() {}, createElement: element, createTextNode: value => value };
  const fakeJob = () => {
    const { promise: done, resolve, reject } = Promise.withResolvers();
    return { done, fail: reject, pieces: [], stopped: false, add(text) { this.pieces.push(text); }, stop() { this.stopped = true; resolve(); }, end() { resolve(); } };
  };
  const createKokoro = () => {
    const engine = { jobs: [], async preload() {}, async unlock() {}, dispose() {}, setPass() {},
      speak() { const job = fakeJob(); this.jobs.push(job); return job; },
      ack() { const job = fakeJob(); this.jobs.push(job); return job; },
      stream() { const job = fakeJob(); this.jobs.push(job); return job; } };
    engines.push(engine);
    return engine;
  };
  const createTailnetVoice = () => Object.assign(createKokoro(), { where: ' (office voice)' });
  const fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.action === 'turn') {
      if (state.deny) return Response.json({ error: 'Voice temporarily unavailable.', code: 'DENIED' }, { status: 403 });
      if (body.approvalId && state.refuse > 0) { state.refuse--; return Response.json({ error: 'Voice temporarily unavailable.' }, { status: 503 }); }
      if (body.approvalId && state.timeout) { state.timeout = false; throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }); }
      return new Response(new ReadableStream({ start(c) { turnController = c; } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return Response.json({ token: 'test-token', expires: Date.now() + 600000, stt: ['vm'], tts, ttsPass: 'test-pass' });
  };
  const mount = new Function('window', 'document', 'fetch', 'createKokoro', 'createTailnetVoice', 'isInterruption', 'isNoiseTranscript', 'createChunkPlayer', 'createTurnJoiner', 'initialRoute', 'reduceRoute', 'routeQuiet', 'routeText', 'createOnce', 'SpeechSynthesisUtterance', 'navigator', 'AudioWorkletNode', source + '\nreturn mountVoice;')
    (window, document, fetch, createKokoro, createTailnetVoice, () => false, () => false, chunkPlayer, createTurnJoiner, initialRoute, reduceRoute, routeQuiet, routeText, createOnce, class { constructor(text) { this.text = text; } }, navigator, AudioWorkletNode);
  const call = mount(root);
  await flush();
  const emit = event => turnController.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
  return {
    get, call, engines, requests, state, form, emit,
    start: async () => { await call.start(false); await flush(); },
    startMic: async () => { await call.start(true); await flush(); },
    send: async () => { get('text').value = 'What is our runway?'; form.onsubmit({ preventDefault() {} }); await flush(); },
    finish: () => turnController.close(),
    drop: () => turnController.error(new TypeError('network down')),
  };
}
const result = extra => ({ type: 'result', answer: '', transcript: 'What is our runway?', preset: 'mtd', timings: { sttMs: 0, mcpMs: 2, reasoningMs: 10 }, ...extra });

test('voice refused for isolation shows one plain line, does not try another route, and typing stays on', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  p.state.deny = true;
  await p.send();
  assert.equal(p.get('status').textContent, 'Voice temporarily unavailable');
  assert.equal(p.get('route').hidden, false);
  assert.equal(p.get('route').textContent, 'Voice temporarily unavailable');
  assert.match(p.get('facts').textContent, /Last error code: DENIED/);
  assert.equal(p.requests.filter(r => r.action === 'turn').length, 1, 'no second route is tried');
  assert.notEqual(p.get('text').disabled, true, 'typing stays available');
});

test('a switch in the middle of an answer repeats no piece and reports the backup', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit({ type: 'sentence', text: 'One.', seq: 0 });
  p.emit({ type: 'sentence', text: 'Two.', seq: 1 });
  await flush();
  // The backup replays from the start; the first two pieces were already heard.
  p.emit({ type: 'sentence', text: 'One.', seq: 0 });
  p.emit({ type: 'sentence', text: 'Two.', seq: 1 });
  p.emit({ type: 'sentence', text: 'Three.', seq: 2 });
  p.emit(result({ answer: 'One. Two. Three.', worker: 'backup' }));
  p.finish();
  await flush();
  assert.deepEqual(p.engines[0].jobs[0].pieces, ['One.', 'Two.', 'Three.']);
  assert.equal(p.get('route').textContent, 'Backup active');
  assert.match(p.get('facts').textContent, /Duplicates dropped: 2/);
});

test('a duplicate transcript is shown once', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit({ type: 'transcript', text: 'What is our runway?' });
  p.emit({ type: 'transcript', text: 'What is our runway?' });
  await flush();
  assert.match(p.get('facts').textContent, /Duplicates dropped: 1/);
  p.finish();
  await flush();
});

test('barge-in during a switch cancels the turn once and counts one interruption', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit({ type: 'sentence', text: 'One.', seq: 0 });
  await flush();
  p.get('interrupt').onclick();
  await flush();
  assert.equal(p.requests.filter(r => r.action === 'cancel').length, 1);
  assert.match(p.get('facts').textContent, /Interruptions: 1/);
  p.finish();
});

test('a dropped line shows reconnecting, and cancel during reconnect cancels nothing', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.drop();
  await flush();
  assert.equal(p.get('route').textContent, 'Reconnecting');
  assert.equal(p.get('status').textContent, 'Connection dropped. Reconnecting…');
  p.get('interrupt').onclick();
  await flush();
  assert.equal(p.requests.some(r => r.action === 'cancel'), false, 'nothing was pending to cancel');
  assert.match(p.get('facts').textContent, /Interruptions: 0/);
});

test('a long task keeps the call usable and its result is announced once', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit(result({ task: { id: 'task-1', state: 'running' } }));
  p.finish();
  await flush();
  assert.equal(p.get('status').textContent, 'Connected · mic off · Voice ready', 'the call is idle, not blocked');
  for (let i = 0; i < 2; i++) {
    await p.send();
    p.emit(result({ task: { id: 'task-1', state: 'done' } }));
    p.finish();
    await flush();
  }
  const log = p.get('log').children.map(line => JSON.stringify(line));
  assert.equal(log.filter(line => line.includes('Still working in the background.')).length, 1, 'the running note is logged once');
  assert.equal(log.filter(line => line.includes('Your background task is finished.')).length, 1, 'the finished task is announced once');
});

// Review fixes: a voice-only failure moves the route, a resumed call goes back, and a finished call is quiet.
test('a failure that is not a voice code never changes the route', () => {
  const s = reduceRoute(reduceRoute(initialRoute(), { type: 'lost' }), { type: 'failure', code: 'already_handled' });
  assert.equal(routeText(s), 'Reconnecting');
});

test('a resumed call returns to the route it had before the drop', () => {
  let s = reduceRoute(initialRoute(), { type: 'served', role: 'backup', at: 1 });
  s = reduceRoute(s, { type: 'lost' });
  s = reduceRoute(s, { type: 'resumed' });
  assert.equal(routeText(s), 'Backup active');
});

test('when retries run out the route is unavailable, and when the call ends it is quiet', () => {
  let s = reduceRoute(initialRoute(), { type: 'lost' });
  s = reduceRoute(s, { type: 'gaveUp' });
  assert.equal(routeText(s), 'Voice temporarily unavailable');
  s = reduceRoute(s, { type: 'ended' });
  assert.equal(routeQuiet(s), true);
});

test('sentence and audio pieces have separate keys, so sentence 0 does not block audio 0', () => {
  const once = createOnce();
  assert.equal(once.once('t1', 'sentence', 0), true);
  assert.equal(once.once('t1', 'audio', 0), true);
});

// Server, through voice.mjs: sentences are numbered, and an approval click matches the pending action exactly once.
const sessionKey = token => 'session/' + createHash('sha256').update(token).digest('hex');
async function seedPending(f, auth, pending) {
  const key = sessionKey(auth['x-a2z-voice']);
  const current = await f.context.store.getWithMetadata(key, { type: 'json' });
  assert.equal((await f.context.store.setJSON(key, { ...current.data, pending }, { onlyIfMatch: current.etag })).modified, true, "seed written");
}

test('model sentences carry a seq from the server', async () => {
  const f = fixture({ VOICE_KOKORO_VOICE: 'am_michael', GROQ_MODEL: 'test-model' });
  f.context.fetchImpl = async () => new Response('data: {"choices":[{"delta":{"content":"Cash is healthy. "}}]}\n\ndata: {"choices":[{"delta":{"content":"Runway is four months."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  const auth = await f.start();
  const result = await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [], stream: true, textStream: true }, auth);
  const events = (await result.text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(event => event.type === 'sentence').map(event => event.seq), [0, 1]);
});

test('an approval id is a digest: no content, and no id for expired or suspended pending', () => {
  const pending = { action: 'change_order', lines: ['Private client name'], expires: Date.now() + 60000 };
  const { id } = approvalOf(pending);
  assert.match(id, /^[a-f0-9]{24}$/);
  assert.doesNotMatch(id, /Private/);
  assert.equal(approvalOf({ ...pending, expires: Date.now() + 120000 }).id, id, 'a new expiry is the same action');
  assert.equal(approvalOf({ ...pending, suspended: true }), null);
  assert.equal(approvalOf({ ...pending, expires: Date.now() - 1 }), null);
  assert.equal(approvalOf(null), null);
});

test('a click on an approval runs once, only for the pending action, and a voice confirm then a click do not both run', async () => {
  const f = fixture();
  const auth = await f.start();
  const pending = { action: 'change_order', lines: ['Demo'], expires: Date.now() + 60000 };
  await seedPending(f, auth, pending);
  const before = f.calls.length;
  const stale = await f.call('turn', { id: randomUUID(), text: 'confirm', approvalId: 'not-this-one', history: [] }, auth);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'approval_changed');
  assert.equal(f.calls.length, before, 'a stale click runs nothing');
  await f.call('turn', { id: randomUUID(), text: 'confirm', history: [] }, auth);
  const click = await f.call('turn', { id: randomUUID(), text: 'confirm', approvalId: approvalOf(pending).id, history: [] }, auth);
  assert.equal(click.status, 409);
  assert.equal((await click.json()).code, 'approval_changed');
});

test('an expired approval is refused', async () => {
  const f = fixture();
  const auth = await f.start();
  const pending = { action: 'change_order', lines: ['Demo'], expires: Date.now() - 1000 };
  await seedPending(f, auth, pending);
  const id = approvalOf({ ...pending, expires: Date.now() + 60000 }).id;
  const response = await f.call('turn', { id: randomUUID(), text: 'confirm', approvalId: id, history: [] }, auth);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'approval_changed');
});

// Page: the review's points as the page sees them.
test('a repeated sentence with the same seq is played once', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit({ type: 'sentence', text: 'One.', seq: 0 });
  p.emit({ type: 'sentence', text: 'One.', seq: 0 });
  p.emit({ type: 'sentence', text: 'Two.', seq: 1 });
  await flush();
  assert.deepEqual(p.engines[0].jobs[0].pieces, ['One.', 'Two.']);
  assert.match(p.get('facts').textContent, /Duplicates dropped: 1/);
  p.finish();
  await flush();
});

test('after a dropped line resumes, the route is what it was before the drop', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit(result({ worker: 'backup' }));
  p.finish();
  await flush();
  await p.send();
  p.drop();
  await flush();
  assert.equal(p.get('route').textContent, 'Reconnecting');
  await p.start();
  assert.equal(p.get('route').textContent, 'Backup active');
});

test('voice refused for isolation also stops the microphone for this call', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.startMic();
  assert.equal(p.state.stops, 0);
  p.state.deny = true;
  await p.send();
  assert.ok(p.state.stops > 0, 'the microphone is stopped');
  assert.equal(p.get('status').textContent, 'Voice temporarily unavailable');
});

test('Confirm and Cancel are labelled native buttons', async () => {
  const source = await readFile(new URL('../public/voice.js', import.meta.url), 'utf8');
  assert.match(source, /<button[^>]*data-confirm[^>]*>Confirm<\/button>/);
  assert.match(source, /<button[^>]*data-cancel[^>]*>Cancel<\/button>/);
});

test('a pending approval shows buttons; a click runs it once with its id and removes the buttons', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  const approval = { id: 'a1b2c3d4e5f6a1b2c3d4e5f6', expires: Date.now() + 60000 };
  p.emit(result({ answer: 'Send the change order?', approval }));
  p.finish();
  await flush();
  assert.equal(p.get('approval').hidden, false);
  p.get('confirm').onclick();
  await flush();
  const turns = p.requests.filter(r => r.action === 'turn');
  assert.equal(turns.at(-1).approvalId, approval.id);
  assert.equal(turns.at(-1).text, 'confirm');
  assert.equal(p.get('approval').hidden, true);
  p.get('confirm').onclick();
  await flush();
  assert.equal(p.requests.filter(r => r.action === 'turn').length, turns.length, 'a second click sends nothing');
});

test('a click made while reconnecting is not lost and runs once after the call resumes', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  const approval = { id: 'a1b2c3d4e5f6a1b2c3d4e5f6', expires: Date.now() + 60000 };
  p.emit(result({ answer: 'Send the change order?', approval }));
  p.finish();
  await flush();
  await p.send();
  p.drop();
  await flush();
  assert.equal(p.get('approval').hidden, false, 'the buttons stay through a drop');
  p.get('confirm').onclick();
  await flush();
  assert.equal(p.requests.filter(r => r.approvalId).length, 0, 'nothing is sent while offline');
  await p.start();
  p.get('confirm').onclick();
  await flush();
  assert.equal(p.requests.filter(r => r.approvalId === approval.id).length, 1);
});

test('a click refused before the server ran it keeps the buttons, and the next click runs once', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  const approval = { id: 'b1c2d3e4f5a6b1c2d3e4f5a6', expires: Date.now() + 60000 };
  p.emit(result({ answer: 'Send the change order?', approval }));
  p.finish();
  await flush();
  p.state.refuse = 1;
  p.get('confirm').onclick();
  await flush();
  assert.equal(p.get('approval').hidden, false, 'refused before it ran: the choice is still open');
  p.get('confirm').onclick();
  await flush();
  assert.equal(p.requests.filter(r => r.approvalId === approval.id).length, 2, 'two clicks went out; the server runs one');
});

test('a click that timed out may already have run, so its buttons are not offered again', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  const approval = { id: 'c1d2e3f4a5b6c1d2e3f4a5b6', expires: Date.now() + 60000 };
  p.emit(result({ answer: 'Send the change order?', approval }));
  p.finish();
  await flush();
  p.state.timeout = true;
  p.get('confirm').onclick();
  await flush();
  assert.equal(p.get('approval').hidden, true, 'a timeout may be after the run: no buttons');
});

test('after voice is refused for isolation, the mic does not come back until the call ends', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  p.state.deny = true;
  await p.send();
  p.state.deny = false;
  const opened = p.state.opened;
  p.get('mic').onclick?.();
  await flush();
  assert.equal(p.state.opened, opened, 'the mic was not opened again');
});

test('a new answer without an approval removes the old buttons', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  p.emit(result({ answer: 'Send it?', approval: { id: 'a1b2c3d4e5f6a1b2c3d4e5f6', expires: Date.now() + 60000 } }));
  p.finish();
  await flush();
  await p.send();
  p.emit(result({ answer: 'Here is the job.' }));
  p.finish();
  await flush();
  assert.equal(p.get('approval').hidden, true);
});

test('a matching click is accepted, and the same click again is refused', async () => {
  const f = fixture();
  const auth = await f.start();
  const pending = { action: 'change_order', lines: ['Demo'], expires: Date.now() + 60000 };
  await seedPending(f, auth, pending);
  const id = approvalOf(pending).id;
  const first = await f.call('turn', { id: randomUUID(), text: 'cancel', approvalId: id, history: [] }, auth);
  assert.notEqual(first.status, 409, 'the pending action is still the one clicked');
  const again = await f.call('turn', { id: randomUUID(), text: 'cancel', approvalId: id, history: [] }, auth);
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'approval_changed');
});

// Real preview through voice.mjs: "have the AI write the bid", then "is the bid ready". The Desk is faked by fetchImpl and counted.
const bidAddress = '600 Town Center Dr, Costa Mesa, CA 92626';
const bidReady = { status: 'ready', runId: 'run-1', bid: 18631, cost: 8100, scopes: [{ title: 'INTERIOR DEMOLITION', lines: ['Remove carpet'], price: '$14,950' }], questions: [], warnings: [], lessons: [] };
function bidWriter(heard) {
  return { heard, state: { bid: 'none', failWrite: false }, log: [] };
}
function wavAudio() {
  const file = Buffer.alloc(3244);
  file.write('RIFF'); file.writeUInt32LE(file.length - 8, 4); file.write('WAVEfmt ', 8); file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(16000, 24); file.writeUInt32LE(32000, 28);
  file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34); file.write('data', 36); file.writeUInt32LE(file.length - 44, 40);
  return file.toString('base64');
}
async function bidCall() {
  const heard = [], state = { bid: 'none', failWrite: false }, log = [];
  const respond = async body => {
    log.push(body);
    const op = body.operation || body.action, { args = {} } = body;
    if (op === 'ask_ai_start') { state.bid = 'running'; return Response.json({ status: 'running', runId: 'run-1', jobName: bidAddress }); }
    if (op === 'ask_ai_read') return Response.json(state.bid === 'ready' ? bidReady : { status: state.bid });
    if (op === 'use_ai_bid') {
      if (body.dryRun) return Response.json({ preview: { action: op, canConfirm: true, jobName: bidAddress, replaces: 1, fillsCostSheet: true, hash: 'c'.repeat(64) } });
      if (state.failWrite) return Response.json({ error: 'Desk timed out' }, { status: 500 });
      await new Promise(resolve => setTimeout(resolve, 150)); // slow write: a second confirm can arrive while it is in flight
      return Response.json({ jobId: 'opp1', jobName: bidAddress, bid: 18631, costSheet: { sent: true, verified: true, updatedCells: 58 }, hasCostSheet: true });
    }
    if (op === 'read_job') return Response.json({ job: { id: 'opp1', name: bidAddress }, facts: [], links: [] });
    return Response.json({ error: 'Unsupported Desk action.' }, { status: 400 });
  };
  const env = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'k', VOICE_GROQ_STT_APPROVED: '1', DATA_MODE: 'sample',
    ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-user', GHL_MARKETPLACE_ADMIN_USERS: 'ghl-user',
    GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345' };
  const context = { env, store: memoryStore(), async fetchImpl(url, init) {
    if (String(url) === 'https://desk.test/.netlify/functions/jarvis-actions') return respond(JSON.parse(init.body));
    if (String(url).includes('groq.com') && init.body instanceof FormData) return Response.json({ text: heard.shift() || 'confirm' });
    if (String(url).includes('groq.com')) return Response.json({ choices: [{ message: { content: '{"job":"","change":"","contact":""}' } }] });
    throw new Error('Unexpected fetch ' + url);
  } };
  const post = (body, headers = {}) => voice(new Request(base + '/api/voice', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), context);
  const started = await (await post({ action: 'start' }, { 'x-a2z-session': createMarketplaceSession({ userId: 'ghl-user', companyId: 'company', activeLocation: 'location' }, env).token })).json();
  const auth = { 'x-a2z-voice': started.token };
  const turn = (data = {}) => ask(new Request(base + '/api/ask', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...auth }, body: JSON.stringify({ action: 'turn', id: randomUUID(), history: [], ...data }) }), context);
  const writes = () => log.filter(b => (b.operation || b.action) === 'use_ai_bid' && !b.dryRun).length;
  async function preview() {
    const first = await turn({ text: 'Jose, have the AI write the bid for ' + bidAddress + ': demo 2,400 square feet of carpet' }); assert.equal(first.status, 200, JSON.stringify(await first.clone().json()));
    state.bid = 'ready';
    const response = await turn({ text: 'How about now, is the bid ready?' });
    assert.equal(response.status, 200);
    return response.json();
  }
  return { env, heard, state, log, writes, turn, preview, auth, context, post };
}

test('a real preview leaves an approval, and the Desk write waits for the yes', async () => {
  const f = await bidCall();
  const result = await f.preview();
  assert.match(result.answer, /Say use it|Say confirm/);
  assert.match(result.approval.id, /^[a-f0-9]{24}$/);
  assert.ok(result.approval.expires > Date.now());
  assert.equal(f.writes(), 0, 'nothing written before the yes');
});

test('a spoken confirm and a click together write to the Desk once', async () => {
  const f = await bidCall();
  const { approval } = await f.preview();
  f.heard.push('confirm');
  const [spoken, clicked] = await Promise.all([
    f.turn({ audio: wavAudio() }),
    f.turn({ text: 'confirm', approvalId: approval.id }),
  ]);
  assert.ok([spoken.status, clicked.status].includes(200), 'one of them runs ' + JSON.stringify([spoken.status, await spoken.clone().json(), clicked.status, await clicked.clone().json()]));
  assert.equal(f.writes(), 1, 'the Desk write ran once; writes ' + f.writes());
});

test('a confirm that fails before the claim can be confirmed again', async () => {
  const f = await bidCall();
  const { approval } = await f.preview();
  f.env.VOICE_SESSION_TURNS = '2'; // the preview used both turns, so the next turn is refused before any claim
  const refused = await f.turn({ text: 'confirm', approvalId: approval.id });
  assert.equal(refused.status, 429);
  assert.equal(f.writes(), 0);
  f.env.VOICE_SESSION_TURNS = '20';
  const again = await f.turn({ text: 'confirm', approvalId: approval.id });
  assert.equal(again.status, 200);
  assert.equal(f.writes(), 1, 'the confirm that was refused earlier can now run once');
});

test('a failure after the claim is not run again', async () => {
  const f = await bidCall();
  const { approval } = await f.preview();
  f.state.failWrite = true;
  const first = await f.turn({ text: 'confirm', approvalId: approval.id });
  assert.equal(first.status, 200);
  assert.equal(f.writes(), 1, 'the Desk was asked once');
  f.state.failWrite = false;
  const second = await f.turn({ text: 'confirm', approvalId: approval.id });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, 'approval_changed');
  assert.equal(f.writes(), 1, 'the outcome is unknown, so it is never asked again');
});

// Confirmed writes that are still in flight when the call moves on. Each Desk write takes 150 ms; these send the next thing during it.
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const SENT_TEXT = 'That was already sent. Check the Desk.';
const storedState = async (f, auth) => (await f.context.store.getWithMetadata(sessionKey(auth['x-a2z-voice']), { type: 'json' })).data;

test('a cancel during a bid write says it was sent, shows no approval, and writes nothing more', async () => {
  const f = await bidCall();
  const { approval } = await f.preview();
  const confirm = f.turn({ text: 'confirm', approvalId: approval.id });
  await pause(40);
  const cancel = await (await f.turn({ text: 'cancel' })).json();
  assert.equal(cancel.answer, SENT_TEXT);
  assert.equal(cancel.approval, null);
  assert.equal((await confirm).status, 200);
  assert.equal(f.writes(), 1, 'the bid was written once');
  const again = await f.turn({ text: 'confirm', approvalId: approval.id });
  assert.equal((await again.json()).code, 'approval_changed');
  assert.equal(f.writes(), 1);
});

test('a cancel during a lead write is answered as sent, not as nothing created', async () => {
  const f = leadCall();
  const s = await f.start();
  const preview = await leadPreview(f, s);
  const confirm = s.turn({ text: 'confirm', approvalId: preview.approval.id });
  await pause(40);
  const cancel = await s.say('cancel');
  assert.equal(cancel.answer, SENT_TEXT);
  assert.doesNotMatch(cancel.answer, /didn't create|left it/i);
  await confirm;
  assert.equal(f.writes('create_opportunity'), 1);
});

test('a page cancel and a new message during a bid write: one write, the outcome is kept and told on the next turn', async () => {
  const f = await bidCall();
  const { approval } = await f.preview();
  const id = randomUUID();
  const confirm = f.turn({ id, text: 'confirm', approvalId: approval.id });
  await pause(40);
  const closed = await f.post({ action: 'cancel', id }, f.auth);
  assert.equal(closed.status, 200);
  const other = await (await f.turn({ text: 'what is the runway?' })).json();
  assert.ok(other.answer && other.answer !== SENT_TEXT, 'an unrelated question is answered, not blocked');
  await confirm;
  assert.equal(f.writes(), 1, 'one Desk write');
  const state = await storedState(f, f.auth);
  assert.match(state.notice, /\S/, 'the outcome is saved');
  assert.ok(state.approved.includes(approval.id), 'the pending action is spent');
  const next = await (await f.turn({ text: 'hello again' })).json();
  assert.ok(next.answer.startsWith(state.notice), 'the outcome is told on the next turn');
  assert.equal((await storedState(f, f.auth)).notice, null, 'and told once');
  assert.equal(f.writes(), 1);
});

test('a barge-in that closes the request during a bid write still writes once and keeps the outcome', async () => {
  const f = await bidCall();
  const { approval } = await f.preview();
  const controller = new AbortController();
  const pending = ask(new Request(base + '/api/ask', { method: 'POST', signal: controller.signal,
    headers: { Origin: base, 'Content-Type': 'application/json', ...f.auth },
    body: JSON.stringify({ action: 'turn', id: randomUUID(), history: [], text: 'confirm', approvalId: approval.id }) }), f.context).catch(error => error);
  await pause(40);
  controller.abort();
  await pending;
  await pause(300); // the write has its own time, so the closed request does not stop it
  assert.equal(f.writes(), 1, 'the Desk write ran once');
  const state = await storedState(f, f.auth);
  assert.match(state.notice, /\S/, 'the outcome is saved');
  assert.equal((await (await f.turn({ text: 'confirm', approvalId: approval.id })).json()).code, 'approval_changed');
  assert.equal(f.writes(), 1, 'a click after the barge-in is not written again');
});

test('a single confirm by text, by voice, or by click each writes once', async () => {
  for (const how of ['text', 'voice', 'click']) {
    const f = await bidCall();
    const { approval } = await f.preview();
    let response;
    if (how === 'text') response = await f.turn({ text: 'confirm' });
    else if (how === 'voice') { f.heard.push('confirm'); response = await f.turn({ audio: wavAudio() }); }
    else response = await f.turn({ text: 'confirm', approvalId: approval.id });
    assert.equal(response.status, 200, how + ' ' + JSON.stringify(await response.clone().json()));
    assert.equal(f.writes(), 1, how);
  }
});

// Lead and bid writes through voice.mjs. Every Desk write is counted by operation; dryRun previews are not writes.
function leadCall({ conflict = false } = {}) {
  const log = [], bids = new Map(), state = { conflict, conflicted: false, heard: [] };
  const respond = async body => {
    log.push(body);
    if (body.action === 'read_job') return Response.json({ job: { id: 'opp1', name: bidAddress }, facts: [], links: [] });
    const { args = {} } = body;
    if (body.action === 'create_opportunity') {
      const missing = [...(args.companyName || args.email ? [] : ['companyName or email']), ...(args.phone || args.email ? [] : ['contactId, phone, or email'])];
      if (missing.length) return Response.json({ missing_fields: missing }, { status: 422 });
      if (body.dryRun) return Response.json({ preview: { outcome: 'new_opportunity', canConfirm: true, hash: 'd'.repeat(64), stage: 'New Lead' } });
      if (state.conflict && !state.conflicted) {
        state.conflicted = true; // the Desk changed since the preview: it answers with a new preview
        return Response.json({ preview: { outcome: 'new_opportunity', canConfirm: true, hash: 'e'.repeat(64), stage: 'New Lead' } }, { status: 409 });
      }
      await new Promise(resolve => setTimeout(resolve, 150)); // slow write: a second confirm can arrive while it is in flight
      return Response.json({ opportunityId: 'opp1' });
    }
    const op = body.operation || body.action;
    if (op !== 'write_bid') return Response.json({ error: 'Unsupported Desk action.' }, { status: 400 });
    const lines = [...(bids.get(args.jobId) || []).filter(row => !(args.replaces || '').split('\n').includes(row))];
    for (const row of args.lines.split('\n')) if (row && !lines.includes(row)) lines.push(row);
    const price = args.price ? '$' + Number(args.price).toLocaleString('en-US') : '';
    if (body.dryRun) return Response.json({ preview: { action: 'write_bid', canConfirm: true, jobName: bidAddress, lines, price, missingPrice: !price, hash: 'b'.repeat(64) } });
    await new Promise(resolve => setTimeout(resolve, 150));
    bids.set(args.jobId, lines);
    return Response.json({ jobId: args.jobId, jobName: bidAddress, title: 'Demolition', lines, price, missingPrice: !price });
  };
  const env = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'k', VOICE_GROQ_STT_APPROVED: '1', DATA_MODE: 'sample',
    ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-user', GHL_MARKETPLACE_ADMIN_USERS: 'ghl-user',
    GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345' };
  const context = { env, store: memoryStore(), async fetchImpl(url, init) {
    if (String(url) === 'https://desk.test/.netlify/functions/jarvis-actions') return respond(JSON.parse(init.body));
    if (String(url).includes('groq.com') && init.body instanceof FormData) return Response.json({ text: state.heard.shift() || 'confirm' });
    if (String(url).includes('groq.com')) return Response.json({ choices: [{ message: { content: '{"job":"","change":"","contact":""}' } }] });
    throw new Error('Unexpected fetch ' + url);
  } };
  const post = (body, headers = {}) => voice(new Request(base + '/api/voice', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), context);
  return { log, state, env, context, post,
    writes: op => log.filter(body => (body.operation || body.action) === op && body.dryRun === false).length,
    start: async () => {
      const started = await (await post({ action: 'start' }, { 'x-a2z-session': createMarketplaceSession({ userId: 'ghl-user', companyId: 'company', activeLocation: 'location' }, env).token })).json();
      const auth = { 'x-a2z-voice': started.token };
      const turn = (data = {}) => ask(new Request(base + '/api/ask', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...auth }, body: JSON.stringify({ action: 'turn', id: randomUUID(), history: [], ...data }) }), context);
      return { auth, turn, say: text => turn({ text }).then(r => r.json()) };
    } };
}
// Lead with its GC, phone and preview: leaves a pending create_opportunity.
async function leadPreview(f, s) {
  await s.say('Hey Jose, I need you to create an opportunity in the demo pipeline for ' + bidAddress + ' with Brayden Stephanson as GC');
  await s.say('Lacy Construction.');
  return s.say('(951) 454-5917');
}
// Lead, then bid, to a pending write_bid ("Say save it").
async function bidPreview(f, s) {
  await leadPreview(f, s);
  await s.say('Yes create it in the estimating desk');
  await s.say('Nice, now can you write the bid for me?');
  await s.say('In the bid, I want you to write demolish exterior wall');
  await s.say('Eight feet tall, 100 feet tall.');
  await s.say('In the demolition bin, I need you to write it as demolish');
  await s.say('136 foot long wall.');
  return s.say('the price is twelve thousand dollars');
}

test('confirm with nothing pending gives a normal reply, not a refusal', async () => {
  const f = leadCall();
  const s = (await f.start());
  const response = await s.turn({ text: 'confirm' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).code, undefined);
  assert.equal(f.writes('create_opportunity'), 0);
});

for (const [word, label] of [['yes', 'yes'], ['do it', 'do it'], ['create it', 'create it']]) {
  test(`voice "${label}" plus a click on the lead writes once`, async () => {
    const f = leadCall();
    const s = await f.start();
    const preview = await leadPreview(f, s);
    assert.ok(preview.approval?.id, 'the preview leaves an approval');
    f.state.heard.push(word);
    const [spoken, clicked] = await Promise.all([
      s.turn({ audio: wavAudio() }),
      s.turn({ text: 'confirm', approvalId: preview.approval.id }),
    ]);
    assert.ok([spoken.status, clicked.status].includes(200), word);
    assert.equal(f.writes('create_opportunity'), 1, word);
  });
}

test('voice "save it" plus a click on the bid writes once', async () => {
  const f = leadCall();
  const s = await f.start();
  const preview = await bidPreview(f, s);
  assert.match(preview.answer, /Say save it/);
  f.state.heard.push('save it');
  await Promise.all([
    s.turn({ audio: wavAudio() }),
    s.turn({ text: 'save it', approvalId: preview.approval.id }),
  ]);
  assert.equal(f.writes('write_bid'), 1);
});

test('a Desk 409 with a new preview gets a new approval that can be confirmed', async () => {
  const f = leadCall({ conflict: true });
  const s = await f.start();
  const preview = await leadPreview(f, s);
  const changed = await (await s.turn({ text: 'confirm', approvalId: preview.approval.id })).json();
  assert.match(changed.answer, /Heads up, the Desk changed/);
  assert.ok(changed.approval?.id && changed.approval.id !== preview.approval.id, 'the new preview has its own approval');
  const again = await s.turn({ text: 'confirm', approvalId: changed.approval.id });
  assert.equal(again.status, 200);
  assert.equal(f.writes('create_opportunity'), 2, 'the refused write, then the confirmed one');
});

test('a click on Cancel writes nothing', async () => {
  const f = leadCall();
  const s = await f.start();
  const preview = await leadPreview(f, s);
  const response = await s.turn({ text: 'cancel', approvalId: preview.approval.id });
  assert.equal(response.status, 200);
  assert.equal(f.writes('create_opportunity'), 0);
});

test('a call that gave up and then came back returns to its route; a refusal for isolation does not', () => {
  let s = reduceRoute(initialRoute(), { type: 'served', role: 'backup', ok: true });
  s = reduceRoute(s, { type: 'lost' });
  s = reduceRoute(s, { type: 'gaveUp' });
  assert.equal(routeText(s), 'Voice temporarily unavailable');
  s = reduceRoute(s, { type: 'resumed' });
  assert.equal(s.route, 'backup', 'it came back, so the route it had is restored');
  let d = reduceRoute(initialRoute(), { type: 'lost' });
  d = reduceRoute(d, { type: 'gaveUp' });
  d = reduceRoute(d, { type: 'failure', code: 'DENIED' });
  d = reduceRoute(d, { type: 'resumed' });
  assert.equal(d.route, 'unavailable', 'DENIED stays unavailable even after a resume');
});

// A confirmed write is sent, then the page cancels while the Desk is still working.
async function cancelDuringWrite(f, s, preview, words = 'confirm') {
  const id = randomUUID();
  const running = s.turn({ id, text: words, approvalId: preview.approval.id });
  while (!f.log.some(body => body.dryRun === false)) await new Promise(resolve => setTimeout(resolve, 5));
  return { id, running };
}
test('noise does not use up the outcome of a write that finished while the call moved on', async () => {
  const f = leadCall();
  const s = await f.start();
  const { running } = await cancelDuringWrite(f, s, await leadPreview(f, s));
  assert.equal((await s.say('cancel')).answer, 'That was already sent. Check the Desk.');
  await running.catch(() => {});
  f.state.heard.push('Thank you.');
  await s.turn({ audio: wavAudio() });
  const next = await s.say('What about the Desk?');
  assert.match(next.answer, /I created the opportunity.*say that last part again/);
  assert.doesNotMatch((await s.say('confirm')).answer, /I created the opportunity/);
  assert.equal(f.writes('create_opportunity'), 1);
});
test('a spent action does not block a new question', async () => {
  const f = leadCall();
  const s = await f.start();
  const { running } = await cancelDuringWrite(f, s, await leadPreview(f, s));
  const other = await s.say('Generate the proposal for 99 Elm Street');
  assert.notEqual(other.answer, 'That was already sent. Check the Desk.');
  await running.catch(() => {});
  assert.equal(f.writes('create_opportunity'), 1);
});
test('a repeat of a write with an unknown outcome warns before it can be confirmed', async () => {
  const f = leadCall();
  const s = await f.start();
  const preview = await leadPreview(f, s);
  const real = f.context.fetchImpl;
  f.context.fetchImpl = async (url, init) => {
    const response = await real(url, init);
    return typeof init?.body === 'string' && JSON.parse(init.body).dryRun === false ? new Response('gateway', { status: 502 }) : response;
  };
  assert.match((await (await s.turn({ text: 'confirm', approvalId: preview.approval.id })).json()).answer, /couldn't verify/);
  const again = await leadPreview(f, s);
  assert.match(again.answer, /^Check the Desk first\./);
  assert.equal(f.writes('create_opportunity'), 1);
});

test('only a bare decision counts as one; a request that starts with yes, no or save does not', () => {
  for (const text of ['confirm', 'Yes.', 'yes, do it please', 'Save it', 'Actually, cancel that', 'Wait, cancel that', 'I changed my mind', 'Submit it', 'Put it in the desk', 'Yes create it in the estimating desk', 'looks good', "don't save it", 'never mind', 'No.', 'no, cancel'])
    assert.ok(DECISION.test(text), text);
  for (const text of ['Save this email to Bob as a draft', 'Make it a proposal for 12 Main', 'No, the phone is 714 555 0100', 'No problem, what is the runway?', 'Yes, and what is the cash balance?', 'Send the proposal for 12 Main', 'Stop by the job at 12 Main tomorrow'])
    assert.ok(!DECISION.test(text), text);
});
// An earlier outcome is waiting to be told, and a newer lead preview is open.
async function waitingOutcome() {
  const f = leadCall();
  const s = await f.start();
  const preview = await leadPreview(f, s);
  const key = sessionKey(s.auth['x-a2z-voice']);
  const current = await f.context.store.getWithMetadata(key, { type: 'json' });
  assert.equal((await f.context.store.setJSON(key, { ...current.data, notice: 'Saved. The earlier bid is in the Desk.' }, { onlyIfMatch: current.etag })).modified, true);
  return { f, s, preview };
}
test('Cancel on a newer action cancels it even while an earlier outcome is waiting', async () => {
  const { f, s, preview } = await waitingOutcome();
  const cancelled = await (await s.turn({ text: 'cancel', approvalId: preview.approval.id })).json();
  assert.match(cancelled.answer, /canceled/);
  assert.equal(cancelled.approval, null);
  assert.match((await s.say('confirm')).answer, /^Saved\. The earlier bid/);
  await s.say('confirm');
  assert.equal(f.writes('create_opportunity'), 0);
});
test('Confirm on a newer action runs it once, and the earlier outcome is still told', async () => {
  const { f, s, preview } = await waitingOutcome();
  assert.match((await (await s.turn({ text: 'confirm', approvalId: preview.approval.id })).json()).answer, /I created the opportunity/);
  assert.match((await s.say('What about the Desk?')).answer, /^Saved\. The earlier bid/);
  assert.equal(f.writes('create_opportunity'), 1);
});
test('a store failure after the write leaves the outcome for the next turn', async () => {
  const f = leadCall();
  const s = await f.start();
  const preview = await leadPreview(f, s);
  const real = f.context.store.setJSON.bind(f.context.store);
  let failed = 0;
  f.context.store.setJSON = async (key, value, options) => {
    if (value.sent?.length === 0 && failed++ < 1) throw new Error('store down');
    return real(key, value, options);
  };
  assert.notEqual((await s.turn({ text: 'confirm', approvalId: preview.approval.id })).status, 200);
  assert.ok(failed >= 1);
  assert.match((await s.say('confirm')).answer, /I created the opportunity/);
  assert.equal(f.writes('create_opportunity'), 1);
});
test('a refused second confirm leaves no false message behind', async () => {
  const f = leadCall();
  const s = await f.start();
  const preview = await leadPreview(f, s);
  f.state.heard.push('yes');
  await Promise.all([s.turn({ audio: wavAudio() }), s.turn({ text: 'confirm', approvalId: preview.approval.id })]);
  assert.doesNotMatch((await s.say('What about the Desk?')).answer, /lost track/);
  assert.equal(f.writes('create_opportunity'), 1);
});

// A confirmed lead whose reply is cut off while it is spoken: the answer and its first sound went out, the second never comes.
async function cutWhileSpeaking(act = 'confirm', seed = null) {
  const f = leadCall();
  Object.assign(f.env, { VOICE_TTS_URL: 'http://tts.test/speech', VOICE_TTS_STREAM: '1' });
  const real = f.context.fetchImpl;
  let sounds = 0;
  f.context.fetchImpl = async (url, init) => {
    if (url !== f.env.VOICE_TTS_URL) return real(url, init);
    if (++sounds === 1) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/wav' } });
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  };
  const s = await f.start();
  const preview = await leadPreview(f, s);
  const key = sessionKey(s.auth['x-a2z-voice']);
  if (seed) {
    const current = await f.context.store.getWithMetadata(key, { type: 'json' });
    await f.context.store.setJSON(key, { ...current.data, pending: null, notice: seed }, { onlyIfMatch: current.etag });
  }
  const id = randomUUID();
  const response = await s.turn({ id, text: act, ...(!seed && { approvalId: preview.approval.id }), stream: true, speak: true, audioStream: true });
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let text = '';
  while (!/"type":"audio","kind":"answer"/.test(text)) { const { done, value } = await reader.read(); assert.ok(!done, text); text += decoder.decode(value); }
  assert.match(text, /"type":"answer"/);
  const rest = async () => { while (!(await reader.read()).done); };
  return { f, s, id, rest, cancel: data => f.post({ action: 'cancel', id, ...data }, s.auth) };
}
test('a result that was heard before the interruption is not told again', async () => {
  const { f, s, rest, cancel } = await cutWhileSpeaking();
  assert.equal((await cancel({ told: true })).status, 200);
  await rest();
  const next = await s.say('What about the Desk?');
  assert.doesNotMatch(next.answer, /I created the opportunity|say that last part again/);
  assert.equal(f.writes('create_opportunity'), 1);
});
test('a result the page did not play is still told on the next turn', async () => {
  const { f, s, rest, cancel } = await cutWhileSpeaking();
  await cancel();
  await rest();
  assert.match((await s.say('What about the Desk?')).answer, /I created the opportunity.*say that last part again/);
  assert.doesNotMatch((await s.say('What about the Desk?')).answer, /I created the opportunity/);
  assert.equal(f.writes('create_opportunity'), 1);
});
test('when the cancel does not say it, the next turn can: the result is not told again', async () => {
  const { f, s, id, rest, cancel } = await cutWhileSpeaking();
  await cancel();
  await rest();
  assert.match((await storedState(f, s.auth)).notice, /I created the opportunity/);
  assert.doesNotMatch((await (await s.turn({ text: 'What about the Desk?', told: id })).json()).answer, /I created the opportunity/);
});
test('an earlier result interrupted while it is being told is not told a third time, and a newer one is kept', async () => {
  const { f, s, rest, cancel } = await cutWhileSpeaking('What about the Desk?', 'Saved. The earlier bid is in the Desk.');
  const key = sessionKey(s.auth['x-a2z-voice']);
  const current = await f.context.store.getWithMetadata(key, { type: 'json' });
  await f.context.store.setJSON(key, { ...current.data, notice: current.data.notice + ' A newer lead was saved.' }, { onlyIfMatch: current.etag });
  await cancel({ told: true });
  await rest();
  assert.match((await s.say('What about the Desk?')).answer, /^A newer lead was saved\./);
});
test('naming a turn this call never had changes nothing', async () => {
  const { s } = await waitingOutcome();
  assert.match((await (await s.turn({ text: 'What about the Desk?', told: randomUUID() })).json()).answer, /^Saved\. The earlier bid/);
});

test('the page says a result was told only after it was shown and started to sound', async t => {
  for (const heard of [true, false]) {
    let play = null;
    const p = await page({ engine: 'server', stream: true }, () => ({ add(_audio, { onPlay } = {}) { play = onPlay; }, end() {}, stop() {}, done: new Promise(() => {}) }));
    t.after(() => p.call.unavailable());
    await p.start();
    await p.send();
    const first = p.requests.at(-1).id;
    p.emit({ type: 'answer', answer: 'Saved.' });
    p.emit({ type: 'audio', kind: 'answer', seq: 0, text: 'Saved.', audio: { type: 'audio/wav', base64: 'AQID' } });
    await flush();
    assert.equal(typeof play, 'function');
    if (heard) play();
    p.get('interrupt').onclick();
    await flush();
    assert.equal(p.requests.find(r => r.action === 'cancel').told, heard ? true : undefined);
    await p.send();
    assert.equal(p.requests.at(-1).told, heard ? first : undefined);
  }
});

test('with Kokoro on the page the turn is finished before Jose speaks, so an interruption leaves nothing to repeat', async t => {
  const p = await page();
  t.after(() => p.call.unavailable());
  await p.start();
  await p.send();
  assert.equal(p.requests.at(-1).speak, false);
  assert.equal(p.requests.at(-1).audioStream, undefined);
  p.emit(result({ answer: 'Saved.' }));
  p.finish();
  await flush();
  assert.equal(p.engines[0].jobs.length, 1, 'Jose is speaking');
  p.get('interrupt').onclick();
  await flush();
  assert.equal(p.engines[0].jobs[0].stopped, true);
  assert.equal(p.requests.some(r => r.action === 'cancel'), false, 'no turn is open to cancel');
});
