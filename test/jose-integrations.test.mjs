import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJoseVoiceIntegration, startJoseDonutIntegration, loadJoseVoiceIntegration } from '../server/jose-integrations.mjs';
import { createJoseDelegation } from '../netlify/functions/lib/jose-delegation.mjs';
import { reason } from '../netlify/functions/lib/voice/providers.mjs';

test('host voice policy checks actual payload before any worker receives it', async () => {
  const calls = [], wav = Buffer.alloc(44);
  wav.write('RIFF'); wav.write('WAVE', 8);
  const worker = { id: 'primary', origin: 'http://127.0.0.1:1111', secret: 's'.repeat(40),
    async fetchImpl(url) {
      const endpoint = new URL(url).pathname; calls.push(endpoint);
      if (endpoint === '/v1/health') return Response.json({ ready: true });
      if (endpoint === '/v1/stt') return Response.json({ text: 'hello' });
      return new Response(wav, { headers: { 'content-type': 'audio/wav' } });
    } };
  const voice = createJoseVoiceIntegration({ workers: [worker], resolveScope: ({ session, payload }) =>
    session.userId === 'authorized' && payload !== 'private'
      ? { allowed: true, orgId: 'a2z', deviceId: 'phone', dataClass: 'a2z' } : null });
  await assert.rejects(voice.synthesize({ session: { userId: 'other' }, turnId: 'a', payload: 'hello' }), { code: 'DENIED' });
  await assert.rejects(voice.synthesize({ session: { userId: 'authorized' }, turnId: 'b', payload: 'private' }), { code: 'DENIED' });
  assert.deepEqual(calls, []);
  assert.equal(await voice.transcribe({ session: { userId: 'authorized' }, turnId: 'c', payload: wav }), 'hello');
  assert.deepEqual(await voice.synthesize({ session: { userId: 'authorized' }, turnId: 'd', payload: 'hello' }), wav);
  assert.equal(await loadJoseVoiceIntegration({}), undefined);
});

test('host runs the Donut claim through the durable Jose queue', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'jose-host-bridge-'));
  const scope = { organization: 'a2z', project: 'ops', device: 'office' };
  const caps = [{ app: 'jose', action: 'delegate', kind: 'delegate' }, { app: 'jose', action: 'verify', kind: 'read' }];
  const principal = { identity: { id: 'user', role: 'member' }, scope,
    grants: caps.map(c => ({ ...c, identity: 'user', enabled: true, requiresApproval: false })) };
  const delegation = createJoseDelegation({ home, authenticate: c => c === 'token' ? principal : null,
    resolvePrincipal: () => principal, actions: { verify: { capability: caps[1], reasoning: 'zero-inference',
      retrySafe: true, execute: input => ({ matches: input.expected === input.actual }) } } });
  let status = 'queued', result;
  const coordinator = {
    register() {}, heartbeat() {}, renew() {}, fail() { status = 'failed'; },
    claim(id) {
      if (status !== 'queued') return null;
      status = 'running';
      return { id: 'job-1', requires: ['jose:verify'], lease: { workerId: id, fence: 1, expiresAt: Date.now() + 30000 },
        payload: { version: 1, scope, action: 'verify', input: { expected: 1, actual: 1 },
          objective: 'Verify', acceptanceCriteria: ['Match'], mode: 'zero-inference' } };
    },
    complete(_id, _credential, _job, _fence, value) { result = value; status = 'done'; }
  };
  const host = await startJoseDonutIntegration({ coordinator, coordinatorId: 'authority', workerId: 'worker',
    workerCredential: 'worker-token', delegation, delegationCredential: 'token', scope, actions: ['verify'],
    resolveDelegationScope: () => scope, pollMs: 100 });
  try {
    const deadline = Date.now() + 10000;
    while (status !== 'done' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(status, 'done');
    assert.deepEqual(result, { version: 1, state: 'completed', results: [{ matches: true }] });
  } finally { await host.close(); delegation.close(); rmSync(home, { recursive: true, force: true }); }
});

test('private voice reasoning never falls back to external providers', async () => {
  let external = 0;
  const ctx = { env: { VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'fixture' },
    signal: new AbortController().signal, fetchImpl: () => { external++; throw new Error('external'); },
    localReason: async () => { throw new Error('local unavailable'); } };
  await assert.rejects(reason(ctx, [{ role: 'user', content: 'Synthetic question' }]));
  assert.equal(external, 0);
  ctx.localReason = async () => ({ text: 'Local answer' });
  assert.equal((await reason(ctx, [{ role: 'user', content: 'Synthetic question' }])).provider, 'local');
});

test('private voice cannot start the external Desk AI bid', async () => {
  const { joseDesk } = await import('../netlify/functions/lib/jose-desk.mjs');
  let calls = 0;
  const now = Date.now();
  const result = await joseDesk('Demo the exterior wall', null, { localOnly: true, voice: true,
    actor: 'person', access: { admin: true }, now: () => now,
    lastState: { joseIntent: 'ai', joseAt: now, joseAi: { jobId: 'job1', needsNotes: true } },
    fetchImpl: async () => { calls++; throw new Error('Unexpected external call'); } });
  assert.match(result.answer, /unavailable in private mode/);
  assert.equal(calls, 0);
});
