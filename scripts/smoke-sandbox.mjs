import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'a2z-sandbox-'));
const port = 15000 + Math.floor(Math.random() * 5000);
const base = 'http://127.0.0.1:' + port;
const child = spawn(process.execPath, ['sandbox/server.mjs'], {
  env: { PATH: process.env.PATH, PORT: String(port), A2Z_JARVIS_LOCAL_DIR: dir,
    GROQ_API_KEY: 'ignored-test-value', SUPABASE_URL: 'https://fixture.invalid', SUPABASE_SERVICE_ROLE_KEY: 'ignored-test-value' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
try {
  let response;
  for (let attempt = 0; attempt < 40; attempt++) {
    response = await fetch(base).catch(() => null);
    if (response?.ok) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(response?.ok, 'Sandbox dashboard starts');
  const headers = { 'x-a2z-key': 'a2z-local-sandbox-key' };
  const get = async path => {
    const res = await fetch(base + path, { headers });
    assert.ok(res.ok, 'GET ' + path);
    return res.json();
  };
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { ...headers, origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const value = await res.json();
    assert.ok(res.ok, path + ' ' + JSON.stringify(value));
    return value;
  };
  assert.equal((await get('/api/metrics')).mode, 'sample');
  assert.ok((await get('/api/intel')).tools.available > 0);
  assert.match((await post('/api/jarvis', { role: 'systems', prompt: 'How are sales?' })).answer, /Fixture reply/);
  assert.ok((await post('/api/voice', { action: 'start' })).token);
  const saved = await post('/api/behavior', { key: 'flags', value: { research: false } });
  assert.equal(saved.version, 1);
  console.log('Credential-free dashboard, Intel, Jarvis, voice and behavior routes passed.');
} finally {
  child.kill();
  await rm(dir, { recursive: true, force: true });
}
