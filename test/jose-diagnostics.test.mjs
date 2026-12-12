import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnostics, KINDS, RETENTION_MS } from '../netlify/functions/lib/jose-diagnostics.mjs';
import voice from '../netlify/functions/voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { diagnostics } from '../netlify/functions/lib/jose-diagnostics.mjs';

test('events carry kinds and counts, never text, names or the raw user key', () => {
  let at = 0;
  const d = createDiagnostics({ now: () => at });
  d.record('held_sentence', { user: 'u_abc' });
  d.record('lookup_no_results', { user: 'u_abc', source: 'estimating', reason: 'no_results', ms: 800 });
  assert.equal(d.record('not_a_kind', { user: 'u' }), false);
  const text = JSON.stringify(d.summary());
  assert.ok(!text.includes('u_abc'));
  assert.deepEqual(d.summary().counts, { held_sentence: 1, 'lookup_no_results:estimating:no_results': 1 });
  assert.ok(KINDS.includes('late_turn_dropped'));
});
test('retention expires old events and forgetUser deletes one person only', () => {
  let at = 0;
  const d = createDiagnostics({ now: () => at });
  d.record('barge_in', { user: 'a' });
  d.record('barge_in', { user: 'b' });
  assert.equal(d.forgetUser('a'), 1);
  assert.equal(d.size(), 1);
  at += RETENTION_MS + 1;
  d.record('barge_in', { user: 'b' });
  assert.equal(d.size(), 1, 'the old event aged out');
});
test('feedback keeps a note only when the caller typed one', () => {
  const d = createDiagnostics();
  assert.equal(d.feedback('a', 't1', 'cut_me_off'), true);
  assert.equal(d.feedback('a', 't1', 'nope'), false);
  d.feedback('a', 't2', 'wrong_name', '  said Bard, meant Art  ');
  assert.deepEqual(d.summary().counts, { 'feedback:cut_me_off': 1, 'feedback:wrong_name': 1 });
});
test('voice feedback action needs a live session and a known kind', async () => {
  const base = 'http://127.0.0.1:8888';
  const env = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'g', DATA_MODE: 'sample' };
  const context = { env, store: memoryStore(), fetchImpl: async () => Response.json({}) };
  const req = (action, data, headers = {}) => new Request(base + '/api/voice', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) });
  assert.equal((await voice(req('feedback', { kind: 'cut_me_off' }), context)).status, 401);
  const started = await voice(req('start', {}, { 'x-a2z-key': env.DASHBOARD_KEY }), context);
  const auth = { 'x-a2z-voice': (await started.json()).token };
  assert.equal((await voice(req('feedback', { kind: 'cut_me_off', id: 't' }, auth), context)).status, 200);
  assert.equal((await voice(req('feedback', { kind: 'bogus' }, auth), context)).status, 400);
  assert.ok(diagnostics.summary().counts['feedback:cut_me_off'] >= 1);
});
