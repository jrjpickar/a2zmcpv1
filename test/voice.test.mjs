import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import slack from '../netlify/functions/slack-voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';

const base = 'http://127.0.0.1:8888';
const response = content => Response.json({ choices: [{ message: { content } }] });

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
      if (url.includes('groq.com') && options.body instanceof FormData) return Response.json({ text: 'What is our runway?' });
      if (url.includes('groq.com')) return new Response(null, { status: 429 });
      if (url === 'http://tts.test/speech') return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } });
      return response('Sample runway is approximately four months.');
    },
  };
  const makeRequest = (action, data, headers = {}) => new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ action, ...data }),
  });
  const call = (action, data, headers) => (action === 'turn' ? ask : voice)(makeRequest(action, data, headers), context);
  const start = async () => {
    const result = await call('start', {}, { 'x-a2z-key': env.DASHBOARD_KEY });
    assert.equal(result.status, 200);
    return { 'x-a2z-voice': (await result.json()).token };
  };
  return { env, calls, call, start, context };
}

function wav() {
  const file = Buffer.alloc(3244);
  file.write('RIFF');
  file.writeUInt32LE(file.length - 8, 4);
  file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(16000, 24);
  file.writeUInt32LE(32000, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write('data', 36);
  file.writeUInt32LE(file.length - 44, 40);
  return file.toString('base64');
}

test('voice requires an approved origin, authenticated session and approved reasoning', async () => {
  const f = fixture();
  assert.equal((await f.call('start', {}, { Origin: 'https://other.test', 'x-a2z-key': f.env.DASHBOARD_KEY })).status, 403);
  assert.equal((await f.call('start', {})).status, 401);
  const auth = await f.start();
  assert.equal((await f.call('resume', {}, auth)).status, 200);
  f.env.DASHBOARD_KEY = 'new-dashboard-key';
  assert.equal((await f.call('resume', {}, auth)).status, 401);
  f.env.VOICE_APPROVED_REASONING = '';
  assert.equal((await f.call('start', {}, { 'x-a2z-key': f.env.DASHBOARD_KEY })).status, 503);
});

test('audio traverses local failure, Groq STT, real sample MCP, Gemini fallback, and local TTS', async () => {
  const f = fixture({ VOICE_WHISPER_URL: 'http://stt.test/transcriptions', VOICE_GROQ_STT_APPROVED: '1', VOICE_TTS_URL: 'http://tts.test/speech' });
  const original = f.context.fetchImpl;
  f.context.fetchImpl = async (url, options) => {
    if (url !== f.env.VOICE_WHISPER_URL) return original(url, options);
    f.calls.push({ url, options });
    return new Response(null, { status: 502 });
  };
  const auth = await f.start();
  const turn = { id: randomUUID(), audio: wav(), history: [], speak: true };
  const concurrent = await Promise.all([f.call('turn', turn, auth), f.call('turn', turn, auth)]);
  assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 409]);
  const result = await concurrent.find(item => item.ok).json();
  assert.equal(result.transcript, 'What is our runway?');
  assert.equal(result.provider, 'gemini');
  assert.deepEqual(result.audio, { type: 'audio/mpeg', base64: 'AQID' });
  assert.deepEqual(Object.keys(result.timings), ['mcpMs', 'reasoningMs', 'sttMs', 'sttBy', 'ttsMs']);
  assert.equal(f.calls.length, 6, 'local STT, Groq STT, Groq 120b, Groq 20b, Gemini, TTS');
  const messages = JSON.parse(f.calls[3].options.body).messages;
  assert.deepEqual(Object.keys(JSON.parse(messages.at(-1).content)), ['question']);
  const report = JSON.parse(messages[1].content).operatingReport;
  assert.equal(report.mode, 'sample');
  assert.ok(report.dispatchToday.bookedJobLabels.length > 0);
  assert.equal(report.dispatchToday.crew, undefined);
  assert.equal(f.calls[1].options.body.get('file').size, 3244);
  assert.equal((await f.call('end', {}, auth)).status, 200);
  assert.equal((await f.call('resume', {}, auth)).status, 401);
});

test('accepted turns are capped across sessions and reconnect preserves the duplicate record', async () => {
  const f = fixture({ VOICE_DAILY_TURNS: '1' });
  const first = await f.start();
  const second = await f.start();
  const turn = { id: randomUUID(), text: 'How many proposals went out this week?', history: [] };
  const result = await f.call('turn', turn, first);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).preset, 'wtd');
  assert.equal((await f.call('resume', {}, first)).status, 200);
  assert.equal((await f.call('turn', turn, first)).status, 409);
  assert.equal((await f.call('turn', turn, second)).status, 429);
  assert.equal(f.calls.length, 3, 'Groq 120b, Groq 20b, Gemini: one accepted turn');
});

test('interrupt aborts an in-flight model call in the same instance', async () => {
  const f = fixture();
  const auth = await f.start();
  const { promise, resolve } = Promise.withResolvers();
  let canceled = false;
  f.context.fetchImpl = async (_url, { signal }) => {
    resolve();
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { canceled = true; reject(signal.reason); }, { once: true });
    });
  };
  const turn = { id: randomUUID(), text: 'Check Twilio balance', history: [] };
  const pending = f.call('turn', turn, auth);
  await promise;
  assert.equal((await f.call('cancel', { id: turn.id }, auth)).status, 200);
  assert.equal((await pending).status, 409);
  assert.ok(canceled);
});

test('Slack validates the signature and age, issues a private link, and permits exactly one redemption', async () => {
  const f = fixture();
  const now = Date.now();
  const body = 'team_id=T01&user_id=U01&api_app_id=A99&command=%2Fcall-a2z';
  const signed = (timestamp, payload = body, submitted = payload) => {
    const signature = createHmac('sha256', f.env.SLACK_SIGNING_SECRET).update('v0:' + timestamp + ':' + payload).digest('hex');
    return slack(new Request(base + '/api/slack/voice', {
      method: 'POST', body: submitted,
      headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': 'v0=' + signature },
    }), { env: f.env, now });
  };
  const seconds = Math.floor(now / 1000);
  assert.equal((await signed(seconds - 400)).status, 401);
  assert.equal((await signed(seconds, body, body + '&text=tampered')).status, 401);
  const result = await signed(seconds);
  const value = await result.json();
  assert.equal(value.response_type, 'ephemeral');
  assert.equal(value.unfurl_links, false);
  assert.equal((await (await signed(seconds)).json()).text, value.text);
  const launch = value.text.match(/#launch=([^|]+)/)[1];
  const redeemed = await Promise.all([f.call('start', { launch }), f.call('start', { launch })]);
  assert.deepEqual(redeemed.map(item => item.status).sort(), [200, 409]);
  const session = await redeemed.find(item => item.ok).json();
  f.env.VOICE_SLACK_LINKS = '{}';
  assert.equal((await f.call('resume', {}, { 'x-a2z-voice': session.token })).status, 401);
  assert.match((await (await signed(seconds)).json()).text, /not linked/);
});

test('acknowledgement is short, only for slow work, and never for sends or refusals', async () => {
  const { ackFor } = await import('../netlify/functions/voice.mjs');
  const now = Date.now();
  assert.equal(ackFor('what is the status of 123 Main', { lookup: { address: '123 Main' } }), 'Let me check.');
  assert.equal(ackFor('explain the flow', { lookup: { flow: true } }), '');
  assert.equal(ackFor('confirm', { pending: { expires: now + 1000 }, now }), 'On it.');
  assert.equal(ackFor('confirm', { pending: { expires: now - 1000 }, now }), '');
  assert.equal(ackFor('hey make this change order for me'), 'On it.');
  assert.equal(ackFor('good morning'), '');
});

test('streamed turn sends transcript, ack and result as newline-delimited events', async () => {
  const f = fixture({ VOICE_WHISPER_URL: 'http://stt.test/transcriptions', VOICE_GROQ_STT_APPROVED: '1' });
  const original = f.context.fetchImpl;
  f.context.fetchImpl = async (url, options) => url === f.env.VOICE_WHISPER_URL ? Response.json({ text: 'What is our runway?' }) : original(url, options);
  const auth = await f.start();
  const request = new Request(base + '/api/ask', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ action: 'turn', id: randomUUID(), audio: wav(), history: [], stream: true }),
  });
  const result = await ask(request, f.context);
  assert.equal(result.status, 200);
  assert.match(result.headers.get('content-type'), /^application\/x-ndjson/);
  const events = (await result.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events[0].type, 'transcript');
  assert.equal(events[0].text, 'What is our runway?');
  assert.ok(events.some(event => event.type === 'ack'));
  const last = events.at(-1);
  assert.equal(last.type, 'result');
  assert.ok(last.answer);
  assert.equal(events.filter(event => event.type === 'result' || event.type === 'error').length, 1);
});

test('without stream the turn is a single JSON response as before', async () => {
  const f = fixture();
  const auth = await f.start();
  const result = await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [] }, auth);
  assert.match(result.headers.get('content-type'), /application\/json/);
  assert.ok((await result.json()).answer);
});

test('streamed turn reports a canceled turn as an error event', async () => {
  const f = fixture();
  const auth = await f.start();
  const { promise, resolve } = Promise.withResolvers();
  f.context.fetchImpl = async (_url, { signal }) => {
    resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const id = randomUUID();
  const pending = ask(new Request(base + '/api/ask', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ action: 'turn', id, text: 'Check Twilio balance', history: [], stream: true }),
  }), f.context);
  await promise;
  await f.call('cancel', { id }, auth);
  const events = (await (await pending).text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.at(-1).type, 'error');
  assert.equal(events.at(-1).status, 409);
});

test('acknowledgements rotate and never repeat back to back', async () => {
  const { rotating, ackFor } = await import('../netlify/functions/voice.mjs');
  const lines = ['a', 'b', 'c'];
  let previous = null;
  const seen = new Set();
  for (let i = 0; i < 60; i++) { const line = rotating(lines); assert.notEqual(line, previous); seen.add(line); previous = line; }
  assert.equal(seen.size, 3, 'every line gets used');
  const said = new Set(Array.from({ length: 40 }, () => ackFor('hey make this change order for me', { pick: rotating })));
  assert.ok(said.size > 1 && [...said].every(Boolean));
});

test('prepare requires authentication and does not create a session, spend quota, or redeem a Slack link', async () => {
  const f = fixture({ VOICE_KOKORO_VOICE: 'am_michael', VOICE_DAILY_SESSIONS: '1' });
  assert.equal((await f.call('prepare', {})).status, 401);
  assert.equal((await f.call('prepare', {}, { Origin: 'https://other.test', 'x-a2z-key': f.env.DASHBOARD_KEY })).status, 403);
  const prepared = await (await f.call('prepare', {}, { 'x-a2z-key': f.env.DASHBOARD_KEY })).json();
  assert.equal(prepared.tts.engine, 'kokoro');
  assert.deepEqual(Object.keys(prepared), ['tts']);
  const payload = Buffer.from(JSON.stringify({ id: 'a'.repeat(64), slackId: 'T01:U01', expires: Date.now() + 60000 })).toString('base64url');
  const signature = createHmac('sha256', f.env.SLACK_SIGNING_SECRET).update('a2z-voice-launch-v1.' + payload).digest('base64url');
  const launch = payload + '.' + signature;
  assert.equal((await f.call('prepare', { launch })).status, 200);
  assert.equal((await f.call('prepare', { launch })).status, 200);
  assert.equal((await f.call('start', { launch })).status, 200, 'prepare must leave redemption and session quota untouched');
  assert.equal((await f.call('start', { launch })).status, 409);
});

test('Kokoro opt-in sends model sentences before the final result and uses the shorter spoken budget', async () => {
  const f = fixture({ VOICE_KOKORO_VOICE: 'am_michael', GROQ_MODEL: 'test-model' });
  f.context.fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.stream, true);
    assert.equal(body.max_completion_tokens, 128);
    assert.match(body.messages[0].content, /one or two short sentences/);
    return new Response('data: {"choices":[{"delta":{"content":"Cash is healthy. "}}]}\n\ndata: {"choices":[{"delta":{"content":"Runway is four months."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const auth = await f.start();
  const result = await f.call('turn', { id: randomUUID(), text: 'What is our runway?', history: [], stream: true, textStream: true }, auth);
  const events = (await result.text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(event => event.type === 'sentence').map(event => event.text), ['Cash is healthy.', 'Runway is four months.']);
  assert.equal(events.at(-1).type, 'result');
  assert.equal(events.at(-1).answer, 'Cash is healthy. Runway is four months.');
});

test('a signed call-a2z launch from a configured Slack admin can enter the change-order handler', async () => {
  const f = fixture({ SLACK_ALLOWED_USERS: 'U01', A2Z_SLACK_ADMIN_USERS: 'U01' });
  const payload = Buffer.from(JSON.stringify({ id: 'b'.repeat(64), slackId: 'T01:U01', expires: Date.now() + 60000 })).toString('base64url');
  const signature = createHmac('sha256', f.env.SLACK_SIGNING_SECRET).update('a2z-voice-launch-v1.' + payload).digest('base64url');
  const started = await (await f.call('start', { launch: payload + '.' + signature })).json();
  const auth = { 'x-a2z-voice': started.token };
  const response = await f.call('turn', { id: randomUUID(), text: 'Can you create a change order for me?', history: [] }, auth);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.provider, 'jose');
  assert.doesNotMatch(result.answer, /isn't one|only do.*admins/);
  assert.match(result.answer, /Desk|job|address|change|work/i);
  f.env.A2Z_SLACK_ADMIN_USERS = '';
  const revoked = await (await f.call('turn', { id: randomUUID(), text: 'Can you create a change order for me?', history: [] }, auth)).json();
  assert.match(revoked.answer, /isn't one/);
});

test('Jose confirms a voice connection check without waiting for the model or report', async () => {
  const f = fixture();
  const auth = await f.start();
  const result = await (await f.call('turn', { id: randomUUID(), text: 'Jose, can you hear me?', history: [] }, auth)).json();
  assert.match(result.answer, /received your words/);
  assert.equal(result.provider, 'jose');
  assert.equal(result.timings.mcpMs, 0);
  assert.equal(result.timings.reasoningMs, 0);
  assert.equal(f.calls.length, 0);
});


test('dashboard launch targets private HTTPS and its ticket is single-use', async () => {
  const { default: link } = await import('../netlify/functions/voice-link.mjs');
  const target = 'https://ops.example.ts.net';
  const f = fixture({ VOICE_ORIGIN: target });
  const request = (headers = {}) => new Request('https://dashboard.example/api/voice-link', {
    method: 'POST', headers: { Origin: 'https://dashboard.example', ...headers },
  });
  assert.equal((await link(request(), f.context)).status, 401);
  const auth = { 'x-a2z-key': f.env.DASHBOARD_KEY };
  assert.equal((await link(request({ ...auth, Origin: 'https://other.example' }), f.context)).status, 403);
  const response = await link(request(auth), f.context);
  assert.equal(response.status, 200);
  const url = new URL((await response.json()).url);
  assert.equal(url.origin, target);
  assert.equal(url.pathname, '/voice.html');
  assert.ok(!url.href.includes(f.env.DASHBOARD_KEY));
  const launch = new URLSearchParams(url.hash.slice(1)).get('launch');
  const start = () => voice(new Request(target + '/api/voice', {
    method: 'POST', headers: { Origin: target, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'start', launch }),
  }), f.context);
  assert.equal((await start()).status, 200);
  assert.equal((await start()).status, 409);
  f.env.VOICE_ORIGIN = 'https://public.example';
  assert.equal((await link(request(auth), f.context)).status, 503);
});


test('HighLevel dashboard launch maintains the caller identity and rejects revoked access', async () => {
  const { default: link } = await import('../netlify/functions/voice-link.mjs');
  const { createMarketplaceSession } = await import('../netlify/functions/lib/dashboard-auth.mjs');
  const target = 'https://ops.example.ts.net';
  const f = fixture({ VOICE_ORIGIN: target });
  const { token } = createMarketplaceSession({ userId: 'ghl-user', companyId: 'company', activeLocation: 'location' }, f.env);
  const response = await link(new Request('https://dashboard.example/api/voice-link', {
    method: 'POST', headers: { Origin: 'https://dashboard.example', 'x-a2z-session': token },
  }), f.context);
  assert.equal(response.status, 200);
  const launch = new URLSearchParams(new URL((await response.json()).url).hash.slice(1)).get('launch');
  const start = () => voice(new Request(target + '/api/voice', {
    method: 'POST', headers: { Origin: target, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'start', launch }),
  }), f.context);
  f.env.GHL_MARKETPLACE_ALLOWED_USERS = '';
  assert.equal((await start()).status, 401);
  f.env.GHL_MARKETPLACE_ALLOWED_USERS = 'ghl-user';
  const session = await start();
  assert.equal(session.status, 200);
  const { digest } = await import('../netlify/functions/lib/voice/state.mjs');
  const record = await f.context.store.getWithMetadata('session/' + digest((await session.json()).token));
  assert.equal(record.data.userId, 'ghl-user');
  assert.equal(record.data.dashboard, undefined);
});

test('private voice advertises only private services and never falls back on failure', async () => {
  const f = fixture({ VOICE_WHISPER_URL: 'http://stt.test/transcriptions', VOICE_TTS_URL: 'http://tts.test/speech' });
  let stt = 0, tts = 0;
  f.context.privateVoice = {
    async reason() { throw new Error('Unexpected inference'); },
    async transcribe({ payload }) { stt++; assert.ok(Buffer.isBuffer(payload)); return 'Can you hear me?'; },
    async synthesize() { tts++; throw new Error('Unavailable'); }
  };
  const start = await f.call('start', {}, { 'x-a2z-key': f.env.DASHBOARD_KEY });
  const body = await start.json();
  assert.deepEqual(body.stt, ['private']);
  assert.deepEqual(body.tts, { engine: 'private' });
  assert.equal(body.ttsPass, undefined);
  const auth = { 'x-a2z-voice': body.token };
  const resumed = await (await f.call('resume', {}, auth)).json();
  assert.deepEqual(resumed.stt, ['private']);
  const result = await (await f.call('turn', { id: randomUUID(), audio: wav(), history: [], speak: true }, auth)).json();
  assert.equal(result.audio, null);
  assert.equal(stt, 1); assert.equal(tts, 1); assert.equal(f.calls.length, 0);
});
