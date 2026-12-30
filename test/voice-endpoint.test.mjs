import test from 'node:test';
import assert from 'node:assert/strict';
import { completeness, createTurnJoiner, HOLD_MS, holdFor, joinFragments } from '../public/voice-endpoint.mjs';

// Fake clock: timers fire in order when time is advanced.
function clock() {
  let at = 0, id = 0;
  const timers = new Map();
  return {
    now: () => at,
    setTimer: (fn, ms) => { timers.set(++id, { fn, at: at + ms }); return id; },
    clearTimer: handle => timers.delete(handle),
    advance(ms) {
      const end = at + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        at = next[1].at;
        next[1].fn();
      }
      at = end;
    },
  };
}
const joiner = (c, out) => createTurnJoiner({ flush: text => out.push({ text, at: c.now() }), now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });

test('sentences that stop mid-way are not finished', () => {
  for (const text of ['Hey, Jose, I need you to draft', 'Hey Jose', 'I need you to draft an', 'send it to', 'draft... ', 'can you pull the', 'and', 'Hey, Jose,']) {
    assert.equal(completeness(text), 'hard', text);
  }
});
test('finished thoughts are answered at once', () => {
  for (const text of ['What awarded jobs do we have right now?', 'confirm', 'cancel', 'do it', 'make this', 'Create a change order.', 'Art Junior.', 'thank you', 'start the estimate on 123 Main']) {
    assert.equal(completeness(text), text === 'Create a change order.' ? 'soft' : 'complete', text);
  }
});
test('a request that usually has a name still to come waits a little', () => {
  assert.equal(completeness('I need you to draft an email'), 'soft');
  assert.equal(holdFor('draft an email'), HOLD_MS.soft);
});

test('joining keeps what was said and does not double a repeated opening', () => {
  assert.equal(joinFragments('Hey Jose, I need you to draft...', 'an email to Art Jr.'), 'Hey Jose, I need you to draft an email to Art Jr.');
  assert.equal(joinFragments('draft an email', 'draft an email to Art'), 'draft an email to Art');
  assert.equal(joinFragments('', 'hello'), 'hello');
});

test('the supplied call: a mid-sentence pause does not start a reply, the joined sentence does', () => {
  const c = clock(), out = [];
  const j = joiner(c, out);
  j.add('Hey, Jose, I need you to draft');       // caller pauses here
  c.advance(1000);
  assert.deepEqual(out, [], 'no reply while the sentence is unfinished');
  j.add('an email to Art Jr.');                  // caller continues 1 s later
  assert.equal(out.length, 1);
  assert.equal(out[0].text, 'Hey, Jose, I need you to draft an email to Art Jr.');
  assert.equal(out[0].at, 1000, 'flushed the moment the sentence completed, no added delay');
});

test('latency is bounded: a caller who really stopped mid-phrase is answered within the cap', () => {
  const c = clock(), out = [];
  const j = joiner(c, out);
  j.add('I need you to draft');
  c.advance(HOLD_MS.hard - 1);
  assert.equal(out.length, 0);
  c.advance(1);
  assert.equal(out.length, 1);
  assert.equal(out[0].at, HOLD_MS.hard);
  // Many hesitant fragments in a row never wait past the total cap.
  const c2 = clock(), out2 = [];
  const j2 = joiner(c2, out2);
  for (let i = 0; i < 10; i++) { j2.add('and'); c2.advance(1500); }
  assert.ok(out2.length >= 1 && out2[0].at <= HOLD_MS.max, 'first flush at ' + out2[0]?.at);
});

test('measured added wait by kind of utterance', () => {
  const rows = [['What is the status of 123 Main?', 0], ['Create a change order.', HOLD_MS.soft], ['I need you to draft', HOLD_MS.hard]];
  for (const [text, expected] of rows) {
    const c = clock(), out = [];
    joiner(c, out).add(text);
    c.advance(HOLD_MS.max);
    assert.equal(out[0].at, expected, text);
  }
});

test('cancel drops held text so it cannot fire later', () => {
  const c = clock(), out = [];
  const j = joiner(c, out);
  j.add('I need you to draft');
  j.cancel();
  c.advance(10000);
  assert.deepEqual(out, []);
  assert.equal(j.held(), '');
});

// Server side of the same rule: audio that transcribes to an unfinished sentence is held, not answered.
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';

const base = 'http://127.0.0.1:8888';
function wavBase64() {
  const file = Buffer.alloc(3244);
  file.write('RIFF'); file.writeUInt32LE(file.length - 8, 4); file.write('WAVEfmt ', 8); file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(16000, 24); file.writeUInt32LE(32000, 28);
  file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34); file.write('data', 36); file.writeUInt32LE(file.length - 44, 40);
  return file.toString('base64');
}
function server(texts) {
  const env = { DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq',
    GROQ_API_KEY: 'g', VOICE_WHISPER_URL: 'http://stt.test/t', VOICE_GROQ_STT_APPROVED: '1' };
  const queue = [...texts];
  const stt = [];
  const context = { env, store: memoryStore(), async fetchImpl(url) {
    if (url === env.VOICE_WHISPER_URL) { stt.push(1); return Response.json({ text: queue.shift() }); }
    return Response.json({ choices: [{ message: { content: 'Sample answer.' } }] });
  } };
  const req = (action, data, headers = {}) => new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) });
  return { context, req, stt, env };
}
test('server: a mid-sentence pause is held, the next piece is joined, and the held turn does not use up the turn limit', async () => {
  const s = server(['Hey, Jose, I need you to draft', 'an email to Art Jr.']);
  const started = await voice(s.req('start', {}, { 'x-a2z-key': s.env.DASHBOARD_KEY }), s.context);
  const auth = { 'x-a2z-voice': (await started.json()).token };
  const first = await ask(s.req('turn', { id: randomUUID(), audio: wavBase64(), history: [] }, auth), s.context).then(r => r.json());
  assert.equal(first.held, true, JSON.stringify(first));
  assert.equal(first.answer, '');
  assert.equal(first.transcript, 'Hey, Jose, I need you to draft');
  const second = await ask(s.req('turn', { id: randomUUID(), audio: wavBase64(), history: [], prefix: first.transcript }, auth), s.context).then(r => r.json());
  assert.equal(second.held, undefined);
  assert.equal(second.transcript, 'Hey, Jose, I need you to draft an email to Art Jr.');
  assert.ok(second.answer);
});
test('server: force answers an unfinished sentence instead of holding it again', async () => {
  const s = server(['I need you to draft']);
  const started = await voice(s.req('start', {}, { 'x-a2z-key': s.env.DASHBOARD_KEY }), s.context);
  const auth = { 'x-a2z-voice': (await started.json()).token };
  const out = await ask(s.req('turn', { id: randomUUID(), text: 'I need you to draft', force: true, history: [] }, auth), s.context).then(r => r.json());
  assert.ok(out.answer, JSON.stringify(out));
  assert.equal(out.held, undefined);
});

test('an identity question without its question mark is not held as an unfinished sentence', () => {
  for (const text of ['who am i', 'Hey Jose, who am I', 'do you know who I am', 'what do I have access to', 'who am I signed in as']) assert.equal(completeness(text), 'soft', text);
  for (const text of ['who am I meeting with', 'I need to know who I', 'what do I have to send to']) assert.equal(completeness(text), 'hard', text);
});
