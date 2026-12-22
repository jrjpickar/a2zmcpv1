// Speech goes browser -> Netlify (session check) -> our speech service on the VM. Every failure there falls back.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';

const base = 'http://127.0.0.1:8888';
const VM = 'https://speech.example.test/v1/audio/transcriptions';
const GROQ = 'https://api.groq.com/openai/v1/audio/transcriptions';

function wav(seconds = 0.2, change = () => {}) {
  const file = Buffer.alloc(44 + Math.round(seconds * 16000) * 2);
  file.write('RIFF'); file.writeUInt32LE(file.length - 8, 4); file.write('WAVEfmt ', 8); file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(16000, 24); file.writeUInt32LE(32000, 28);
  file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34); file.write('data', 36); file.writeUInt32LE(file.length - 44, 40);
  change(file);
  return file.toString('base64');
}

async function call({ vm = () => Response.json({ text: 'Can you hear me?' }), groq = () => Response.json({ text: 'Can you hear me?' }), env: extra = {} } = {}) {
  const env = { DATA_MODE: 'sample', VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'groq-fixture',
    VOICE_WHISPER_URL: VM, VOICE_WHISPER_KEY: 'vm-fixture', VOICE_WHISPER_ACCESS_CLIENT_ID: 'access-id', VOICE_WHISPER_ACCESS_CLIENT_SECRET: 'access-secret', VOICE_GROQ_STT_APPROVED: '1', VOICE_BROWSER_STT_APPROVED: '1', ...extra };
  const calls = [];
  const context = { env, store: memoryStore(), fetchImpl: async (url, init) => {
    calls.push({ url, headers: new Headers(init.headers), body: init.body });
    if (url === VM) return vm(init);
    if (url === GROQ) return groq(init);
    throw new Error('Unexpected fetch ' + url);
  } };
  const send = (action, data, headers) => (action === 'turn' ? ask : voice)(new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) }), context);
  const started = await (await send('start', {}, { 'x-a2z-key': env.DASHBOARD_KEY })).json();
  const turn = async (audio = wav(), headers = { 'x-a2z-voice': started.token }, more = {}) => {
    const response = await send('turn', { id: randomUUID(), history: [], audio, ...more }, headers);
    return { status: response.status, ...(await response.json()) };
  };
  return { started, calls, turn, urls: () => calls.map(item => item.url) };
}

test('the VM gets the audio, its keys and nothing about the caller', async () => {
  const c = await call();
  assert.deepEqual(c.started.stt, ['local', 'groq', 'browser']);
  assert.doesNotMatch(JSON.stringify(c.started), /speech\.example|vm-fixture|access-/, 'the page never learns the address or keys');
  const result = await c.turn(wav(), undefined, { mailbox: 'ana@example.test', prefix: '' });
  assert.equal(result.transcript, 'Can you hear me?');
  assert.equal(result.timings.sttBy, 'vm');
  assert.deepEqual(c.urls(), [VM]);
  const [{ headers, body }] = c.calls;
  assert.deepEqual(Object.fromEntries(headers), { authorization: 'Bearer vm-fixture', 'cf-access-client-id': 'access-id', 'cf-access-client-secret': 'access-secret' });
  assert.deepEqual([...body.keys()], ['file', 'model', 'response_format']);
  assert.equal(body.get('file').name, 'utterance.wav');
});

test('a VM that is full, refuses the key, redirects to a login or sends junk falls back to Groq, without the Access keys', async () => {
  const failures = {
    full: () => Response.json({ error: 'Speech is busy' }, { status: 503, headers: { 'Retry-After': '1' } }),
    key: () => Response.json({ error: 'Unauthorized' }, { status: 401 }),
    access: () => new Response('<html>Sign in</html>', { status: 403 }),
    down: () => { throw new TypeError('fetch failed'); },
    html: () => new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } }),
    shape: () => Response.json({ text: { words: 'no' } }),
    huge: () => new Response(JSON.stringify({ text: 'x'.repeat(40000) })),
  };
  for (const [name, vm] of Object.entries(failures)) {
    const c = await call({ vm });
    const result = await c.turn();
    assert.equal(result.transcript, 'Can you hear me?', name);
    assert.equal(result.timings.sttBy, 'groq', name);
    assert.deepEqual(c.urls(), [VM, GROQ], name);
    assert.deepEqual(Object.fromEntries(c.calls[1].headers), { authorization: 'Bearer groq-fixture' }, name);
  }
});

test('a slow VM is dropped in time for Groq', async () => {
  const c = await call({ env: { VOICE_WHISPER_TIMEOUT_MS: '60' }, vm: init => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))) });
  const result = await c.turn();
  assert.equal(result.timings.sttBy, 'groq');
  assert.ok(result.timings.sttMs < 2000);
});

test('Groq is used only when approved; with nothing left the page is told speech is unavailable', async () => {
  const vm = () => new Response('', { status: 401 });
  for (const approved of [undefined, '0', 'true']) {
    const c = await call({ vm, env: { VOICE_GROQ_STT_APPROVED: approved } });
    assert.deepEqual(c.started.stt, ['local', 'browser']);
    const result = await c.turn();
    assert.deepEqual([result.status, result.code], [502, 'speech_unavailable']);
    assert.ok(c.urls().every(url => url === VM));
  }
  const both = await call({ vm, groq: () => new Response('', { status: 429 }) });
  const result = await both.turn();
  assert.deepEqual([result.status, result.code], [429, 'speech_unavailable']);
  // The streamed turn the page uses carries the same code.
  assert.equal((await (async () => { const c = await call({ vm, env: { VOICE_GROQ_STT_APPROVED: '0' } }); return c.turn(wav(), undefined, { stream: true }); })()).code, 'speech_unavailable');
});

test('no session, or bad or oversized audio, never reaches the VM', async () => {
  const c = await call();
  for (const headers of [{}, { 'x-a2z-voice': 'x' }, { 'x-a2z-voice': 'A'.repeat(43) }]) assert.equal((await c.turn(wav(), headers)).status, 401);
  assert.equal((await c.turn(wav(12.1))).status, 413);
  for (const audio of ['not audio!', Buffer.from('junk'.repeat(2000)).toString('base64'), wav(0.2, file => file.writeUInt32LE(8000, 24)), wav(0.2, file => file.writeUInt16LE(2, 22))]) {
    assert.equal((await c.turn(audio)).status, 400);
  }
  assert.deepEqual(c.urls(), []);
});

test('Access keys are sent over HTTPS only', async () => {
  const { transcribe } = await import('../netlify/functions/lib/voice/providers.mjs');
  let headers;
  await transcribe({ env: { VOICE_WHISPER_URL: 'http://127.0.0.1:8890/x', VOICE_WHISPER_ACCESS_CLIENT_ID: 'a', VOICE_WHISPER_ACCESS_CLIENT_SECRET: 'b' }, signal: AbortSignal.timeout(1000),
    fetchImpl: async (_url, init) => { headers = init.headers; return Response.json({ text: 'ok' }); } }, Buffer.alloc(10), ['local']);
  assert.deepEqual(headers, {});
});
