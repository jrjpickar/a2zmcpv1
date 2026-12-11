import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPreviewHandler, fixtureKey } from '../netlify/preview-functions/sandbox.mjs';

const origin = 'https://deploy-preview.example';

test('preview dashboard requires the fixture key and unlocks sample admin access without live credentials', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Preview attempted an external request'); });
  const run = createPreviewHandler();
  const request = (path, key, body, headers = {}) => run(new Request(origin + path, {
    method: body ? 'POST' : 'GET',
    headers: { origin, 'Content-Type': 'application/json', ...(key && { 'x-a2z-key': key }), ...headers },
    ...(body && { body: JSON.stringify(body) }),
  }));
  for (const key of [null, 'incorrect-dashboard-key']) {
    const response = await request('/api/metrics', key);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('X-A2Z-Preview'), 'fixture');
  }
  const response = await request('/api/metrics', fixtureKey);
  assert.equal(response.status, 200);
  const dashboard = await response.json();
  assert.equal(dashboard.mode, 'sample');
  assert.equal(dashboard.access.admin, true);
  for (const endpoint of ['/api/diagnostics', '/api/mail', '/api/intel']) {
    assert.equal((await request(endpoint, fixtureKey)).status, 200, endpoint);
  }
  const previewAsk = await request('/api/ask', fixtureKey, { question: 'How are sales?' });
  assert.match((await previewAsk.json()).answer, /Fixture reply/);
  const jarvis = await request('/api/jarvis', fixtureKey, { role: 'systems', prompt: 'How are sales?' });
  assert.match((await jarvis.json()).answer, /Fixture reply/);
  const saved = await request('/api/behavior', fixtureKey, { key: 'flags', value: { research: false } });
  assert.equal((await saved.json()).version, 1);
  const start = await request('/api/voice', fixtureKey, { action: 'start' });
  const { token } = await start.json();
  assert.ok(token);
  const turn = await request('/api/ask', null, { action: 'turn', id: randomUUID(), history: [], text: 'How are sales?' }, { 'x-a2z-voice': token });
  assert.match((await turn.json()).answer, /Fixture reply/);
  for (const endpoint of ['/api/slack/events', '/api/admin-session', '/mcp']) {
    assert.equal((await request(endpoint, fixtureKey)).status, 404, endpoint);
  }
});

test('custom preview key replaces the public fixture and is not returned by the API', async () => {
  const previewKey = 'private-preview-key-12345';
  const run = createPreviewHandler(previewKey);
  const request = key => run(new Request(origin + '/api/metrics', { headers: { 'x-a2z-key': key } }));
  const denied = await request(fixtureKey);
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('X-A2Z-Preview'), 'key');
  assert.doesNotMatch(await denied.text(), /private-preview-key/);
  assert.equal((await request(previewKey)).status, 200);
});
