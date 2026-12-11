import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { synthesize } from '../netlify/functions/lib/voice/providers.mjs';

test('native speech uses an authenticated private Unix socket without calling a network provider', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a2z-tts-socket-'));
  const path = join(dir, 'native.sock');
  let received;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-key');
    let body = '';
    for await (const chunk of req) body += chunk;
    received = JSON.parse(body);
    res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(Buffer.from([1, 2, 3]));
  });
  await new Promise(resolve => server.listen(path, resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const result = await synthesize({ env: { VOICE_TTS_URL: 'unix:' + path, VOICE_TTS_KEY: 'test-key', VOICE_TTS_VOICE: 'am_michael' },
    signal: new AbortController().signal, fetchImpl: async () => { throw new Error('Unexpected external request'); },
  }, 'Ready.');
  assert.deepEqual(received, { text: 'Ready.', voice: 'am_michael' });
  assert.deepEqual(result, { type: 'audio/wav', base64: 'AQID' });
});

test('an unavailable private speech socket returns no audio rather than selecting an external provider', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a2z-tts-missing-'));
  try {
    const result = await synthesize({ env: { VOICE_TTS_URL: 'unix:' + join(dir, 'missing.sock') }, signal: new AbortController().signal,
      fetchImpl: async () => { throw new Error('Unexpected external request'); } }, 'Ready.');
    assert.equal(result, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
