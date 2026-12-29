import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePackage, validateFinding, verifiedClaims, problemSignature, createTelemetry } from '../netlify/functions/lib/jose-intel/contracts.mjs';

const at = '2026-12-29T12:00:00.000Z', scope = { organization: 'a2z', project: 'mcp' };
const proof = { id: 'E1', kind: 'test', source: 'node --test', summary: 'Fails before, passes after.', observedAt: at, independent: true };
export const sample = (change = {}) => ({ version: 1, kind: 'intelligence', id: 'pkg-1', createdAt: at,
  producer: { agent: 'jose', executionId: 'exec-1', mode: 'strictly-local' }, scope, classification: 'internal',
  problem: { statement: 'Voice calls drop after sleep', signature: 'voice:abc' }, evidence: [proof],
  claims: [{ id: 'C1', text: 'The session expires.', status: 'verified', confidence: 0.9, evidence: ['E1'] }, { id: 'C2', text: 'Sleep stops the timer.', status: 'hypothesis', confidence: 0.4, evidence: [] }],
  reasoningSummary: 'The timer stops, so the session ends.', causes: [{ cause: 'C2', effect: 'C1' }], applicability: { appliesWhen: ['Phone calls'], notWhen: [] }, confidence: 0.7,
  workflow: { name: 'check-session', steps: [{ action: 'session.status', detail: 'Read the expiry.', expect: 'In the future.' }] }, ...change });
const code = expected => error => error.code === expected;

test('a package keeps facts apart from guesses, and a workflow is only a suggestion', () => {
  const pack = validatePackage(sample(), { scope });
  assert.deepEqual(verifiedClaims(pack).map(c => c.id), ['C1']);
  assert.equal(pack.workflow.status, 'suggested');
  assert.deepEqual(validatePackage(sample({ workflow: null })).workflow, null);
  assert.deepEqual(validatePackage(pack), pack, 'a checked package can be checked again');
  assert.throws(() => validatePackage({ ...pack, workflow: { ...pack.workflow, status: 'approved' } }), code('bad_contract'));
});
test('a claim is not verified by old knowledge, by copied evidence or by nothing', () => {
  for (const evidence of [[{ ...proof, kind: 'knowledge' }], [{ ...proof, independent: false }]])
    assert.throws(() => validatePackage(sample({ evidence })), code('unverified'));
  assert.throws(() => validatePackage(sample({ claims: [{ id: 'C1', text: 'x', status: 'verified', confidence: 1, evidence: [] }] })), code('unverified'));
});
test('private reasoning, credentials, other companies and unknown fields are refused', () => {
  assert.throws(() => validatePackage(sample({ chainOfThought: 'secret steps' })), code('private_reasoning'));
  assert.throws(() => validatePackage(sample({ reasoningSummary: 'password: hunter2hunter2' })), code('secret'));
  assert.throws(() => validatePackage(sample({ scope: { organization: 'lcp', project: 'mcp' } }), { scope }), code('permission_denied'));
  assert.throws(() => validatePackage(sample({ approved: true })), code('bad_contract'));
});
test('a confirmed finding needs its own evidence and a way to check it', () => {
  const finding = { id: 'F1', target: 'mcp', severity: 'high', status: 'confirmed', title: 'Slow', detail: 'Slow reads.', evidence: [proof], reproduce: ['Run it.'], remediation: ['Cache it.'], acceptance: ['Under 1 s.'] };
  assert.equal(validateFinding(finding).status, 'confirmed');
  assert.throws(() => validateFinding({ ...finding, acceptance: [] }), code('bad_contract'));
  assert.throws(() => validateFinding({ ...finding, evidence: [{ ...proof, independent: false }] }), code('unverified'));
});
test('the same problem with other numbers has the same signature', () => {
  assert.equal(problemSignature('Job 1234 failed to sync at 9:15'), problemSignature('job 88 failed to sync at 10:02'));
  assert.notEqual(problemSignature('Job failed to sync'), problemSignature('Voice call dropped'));
});
test('events carry names and measured counts only', () => {
  const sent = [], event = createTelemetry({ sessionId: 'exec-1', emit: e => sent.push(e), now: () => 5 });
  event('tool_call_end', { tool: 'jose.verify', prompt: 'private words', tokens: undefined, isError: false });
  assert.deepEqual(sent, [{ type: 'tool_call_end', sessionId: 'exec-1', time: 5, payload: { agent: 'jose', tool: 'jose.verify', isError: false } }]);
  assert.throws(() => event('progress_made_up'));
  assert.doesNotThrow(() => createTelemetry({ sessionId: 'x', emit: () => { throw Error('down'); } })('agent_spawn', { name: 'jose' }));
});
