import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createJoseWorker } from '../server/jose-worker.mjs';

const token = 'synthetic-worker-credential-for-tests-only';
const envFor = home => ({ JOSE_WORKER_TOKEN: token, JOSE_WORKER_ID: 'tester',
  JOSE_WORKER_ORG: 'a2z', JOSE_WORKER_PROJECT: 'jose', JOSE_WORKER_DEVICE: 'test-device', JOSE_WORKER_HOME: home });
test('private host authenticates, executes, streams and deduplicates', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'jose-host-'));
  const worker = createJoseWorker({ env: envFor(home) });
  const port = await worker.listen(0), base = 'http://127.0.0.1:' + port;
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const request = { action: 'verify', input: { expected: { value: 1 }, actual: { value: 1 } },
    idempotencyKey: 'verify-1', objective: 'Check result', acceptanceCriteria: ['Values match'], mode: 'zero-inference' };
  try {
    assert.equal((await fetch(base + '/v1/capabilities')).status, 403);
    assert.equal((await fetch(base + '/v1/capabilities', { headers: { ...headers, origin: 'https://example.test' } })).status, 403);
    assert.equal((await fetch(base + '/v1/capabilities', { headers })).status, 200);
    const post = body => fetch(base + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await post({ ...request, mode: 'deep' })).status, 403);
    const first = await (await post(request)).json();
    assert.equal((await (await post(request)).json()).id, first.id);
    assert.equal((await post({ ...request, objective: 'Different' })).status, 400);
    const stream = await fetch(base + '/v1/jobs/' + first.id + '?stream=1', { headers });
    const lines = (await stream.text()).trim().split('\n').map(JSON.parse);
    assert.equal(lines.at(-1).state, 'succeeded');
    assert.deepEqual(lines.at(-1).results, [{ matches: true }]);
    const artifactUrl = base + '/v1/jobs/' + first.id + '/artifact';
    const bytes = Buffer.from(await (await fetch(artifactUrl, { headers })).arrayBuffer());
    const meta = await (await fetch(artifactUrl + '?metadata=1', { headers })).json();
    assert.equal(meta.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(meta.size, bytes.length);
    assert.deepEqual(JSON.parse(bytes).results, [{ matches: true }]);
    const events = await (await fetch(base + '/v1/events', { headers })).json();
    assert.ok(events.events.some(e => e.type === 'agent_complete'));
    assert.ok(!JSON.stringify(events).includes('Check result'));
  } finally { await worker.close(); rmSync(home, { recursive: true, force: true }); }
});
test('rejects external inference and non-A2Z scope', () => {
  assert.throws(() => createJoseWorker({ env: { ...envFor('/tmp/unused'), JOSE_WORKER_ORG: 'lcp' } }));
  assert.throws(() => createJoseWorker({ env: { ...envFor('/tmp/unused'), JOSE_WORKER_OLLAMA_MODEL: 'test',
    JOSE_WORKER_OLLAMA_URL: 'http://example.test' } }));
});

test('local inference verifies the model before transmitting messages', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'jose-local-model-'));
  const calls = [];
  let remote = true;
  const worker = createJoseWorker({ managed: true, env: { ...envFor(home), JOSE_WORKER_OLLAMA_MODEL: 'local-model' },
    async fetchImpl(url, init) {
      calls.push(new URL(url).pathname);
      if (new URL(url).pathname === '/api/show') return Response.json({
        details: { format: 'gguf' }, model_info: { 'general.architecture': 'test' },
        ...(remote && { remote_host: 'remote.invalid' })
      });
      assert.ok(JSON.parse(init.body).messages.length);
      return Response.json({ message: { content: 'Local response' } });
    } });
  const request = { action: 'analyze', input: { messages: [{ role: 'user', content: 'Synthetic input' }], maxTokens: 100 },
    objective: 'Summarize', acceptanceCriteria: ['Provide text'], mode: 'strictly-local' };
  try {
    worker.delegation.submit(token, { ...request, idempotencyKey: 'remote' });
    assert.equal((await worker.delegation.runNext()).state, 'failed');
    assert.deepEqual(calls, ['/api/show']);
    remote = false;
    worker.delegation.submit(token, { ...request, idempotencyKey: 'local' });
    const result = await worker.delegation.runNext();
    assert.equal(result.state, 'succeeded');
    assert.deepEqual(result.results, [{ text: 'Local response' }]);
    assert.deepEqual(calls, ['/api/show', '/api/show', '/api/chat']);
  } finally { await worker.close(); rmSync(home, { recursive: true, force: true }); }
});
