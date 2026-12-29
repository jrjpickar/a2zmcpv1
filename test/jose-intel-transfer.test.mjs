import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuditor } from '../netlify/functions/lib/jose-intel/auditor.mjs';
import { CHECKS, reviewWorkflow } from '../netlify/functions/lib/jose-intel/checks.mjs';
import { ContractError, problemSignature, validateFinding, validatePackage } from '../netlify/functions/lib/jose-intel/contracts.mjs';
import { buildPackage, createOutbox, packageForDonut } from '../netlify/functions/lib/jose-intel/transfer.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const at = (ageMs = 0) => new Date(NOW - ageMs).toISOString();
const scope = { organization: 'a2z', project: 'mcp' };
const otherScope = { organization: 'lcp', project: 'mcp' };
const subject = { kind: 'donut-execution', ref: 'exec-42' };
const totals = (a, b) => ({ value: { left: { label: 'Donut', value: a, observedAt: at() }, right: { label: 'Ledger', value: b, observedAt: at() } }, observedAt: at(), source: 'read-only ledger', summary: 'Donut ' + a + ', ledger ' + b });
const criteria = [
  { id: 'C1', text: 'Totals match.', collector: 'totals', check: 'compareTotals', options: {} },
  { id: 'C2', text: 'Ledger is reachable.', collector: 'reach', check: 'compareTotals', options: {} },
];
const collectors = { totals: async () => totals(10, 12), reach: async () => totals(3, 3) };

// A real audit run: C1 fails on independent evidence, C2 passes. Used as the producer of the package.
async function auditResult(useCollectors = collectors) {
  const auditor = createAuditor({ collectors: useCollectors, checks: CHECKS, now: () => NOW });
  return auditor.audit({ target: 'data', subject, claims: [], acceptance: criteria, scope, executionId: 'exec-42' });
}
const opts = (over = {}) => ({ scope, producer: { executionId: 'exec-42', mode: 'strictly-local' }, now: NOW, ...over });

// Stand-in Donut consumer. It keeps facts and hypotheses apart and stores a package once, however often it arrives.
function consumeInTest() {
  const facts = new Map(), hypotheses = new Map(), seen = new Set();
  return {
    facts, hypotheses,
    receive(pack) {
      if (seen.has(pack.package.id)) return 'duplicate';
      seen.add(pack.package.id);
      for (const fact of pack.facts) facts.set(pack.package.id + ':' + fact.id, fact);
      for (const hypothesis of pack.hypotheses) hypotheses.set(pack.package.id + ':' + hypothesis.id, hypothesis);
      return 'stored';
    },
  };
}

test('a confirmed defect becomes a verified claim; a pass becomes a verified claim too', async () => {
  const result = await auditResult();
  const pack = buildPackage(result, opts());
  assert.equal(pack.kind, 'intelligence');
  assert.equal(pack.producer.agent, 'jose');
  const failed = pack.claims.find(c => c.text.startsWith('Criterion C1 does not hold: '));
  assert.equal(failed.status, 'verified', 'a failed criterion is a defect fact');
  assert.equal(pack.claims.find(c => c.text.startsWith('Criterion C2 holds')).status, 'verified');
  assert.ok(pack.claims.some(c => c.status === 'verified' && c.evidence.length), 'verified claims cite evidence');
});

test('a suspicion without independent proof is only a hypothesis and never a fact', () => {
  // A workflow check with no evidence attached gives suspected findings.
  const findings = reviewWorkflow({ name: 'w', steps: [{ action: 'mail.send', detail: 'Send.', expect: 'Sent.' }] }, { now: NOW, options: { allowedActions: { 'mail.send': 'write' } } }).findings;
  assert.equal(findings[0].status, 'suspected');
  const pack = buildPackage(findings, opts());
  assert.equal(pack.claims[0].status, 'hypothesis');
  const donut = packageForDonut(pack, { scope });
  assert.deepEqual(donut.facts, []);
  assert.equal(donut.hypotheses.length, 1);
});

test('packageForDonut: facts are only verified claims, and hypotheses never appear in facts', async () => {
  const result = await auditResult();
  const findings = reviewWorkflow({ name: 'w', steps: [{ action: 'mail.send', detail: 'Send.', expect: 'Sent.' }] }, { now: NOW, options: { allowedActions: { 'mail.send': 'write' } } }).findings;
  const pack = buildPackage({ ...result, findings: [...result.findings, ...findings] }, opts());
  const out = packageForDonut(pack, { scope });
  const factIds = out.facts.map(f => f.id), hypothesisIds = out.hypotheses.map(h => h.id);
  assert.ok(out.facts.length > 0);
  assert.ok(out.hypotheses.length > 0);
  assert.deepEqual(factIds.filter(id => hypothesisIds.includes(id)), []);
  assert.ok(out.facts.every(f => pack.claims.find(c => c.id === f.id).status === 'verified'));
  assert.ok(out.facts.every(f => f.applicability && f.evidence.length));
  assert.ok(out.hypotheses.every(h => h.status !== 'verified'));
  assert.equal(out.workflow, null);
  assert.ok(Array.isArray(out.monitors));
});

test('an unresolved criterion (blocked) is never a fact, and becomes a diagnostic and an uncertainty', async () => {
  const result = await auditResult({ totals: async () => null, reach: async () => totals(3, 3) });
  const pack = buildPackage(result, opts());
  const out = packageForDonut(pack, { scope });
  assert.ok(pack.claims.some(c => c.status === 'unresolved'));
  assert.equal(out.facts.some(f => f.text.startsWith('Criterion C1')), false);
  assert.ok(pack.uncertainties.some(u => u.startsWith('C1: no data')));
  assert.ok(out.monitors.some(m => m.check === 'Totals match.'));
});

test('a workflow is a suggestion: it is kept as suggested and marked for Donut to validate', () => {
  const workflow = { name: 'check-totals', steps: [{ action: 'totals.compare', detail: 'Compare.', expect: 'Totals agree.' }] };
  const idea = { id: 'F1', target: 'data', severity: 'info', status: 'suspected', title: 'Idea', detail: 'Maybe a check.', evidence: [], reproduce: [], remediation: [], acceptance: [] };
  const pack = buildPackage([idea], opts({ workflow }));
  const out = packageForDonut(pack, { scope });
  assert.equal(out.workflow.status, 'suggested');
  assert.equal(out.workflow.name, 'check-totals');
});

test('packageForDonut refuses restricted material and another organization or project', async () => {
  const result = await auditResult();
  const restricted = buildPackage(result, opts({ classification: 'restricted' }));
  assert.throws(() => packageForDonut(restricted, { scope }), error => error.code === 'restricted');
  const internal = buildPackage(result, opts());
  assert.throws(() => packageForDonut(internal, { scope: otherScope }), error => error.code === 'permission_denied');
  assert.throws(() => packageForDonut(internal), error => error.code === 'bad_contract', 'no scope is refused');
  const foreign = buildPackage(result, opts({ scope: otherScope }));
  assert.throws(() => packageForDonut(foreign, { scope }), error => error.code === 'permission_denied');
});

test('buildPackage refuses an empty audit and a secret in the statement', () => {
  assert.throws(() => buildPackage([], opts({ problem: 'nothing' })), error => error instanceof ContractError);
  const empty = { target: 'data', executionId: 'exec-42', criteria: [], findings: [], evidence: [] };
  assert.throws(() => buildPackage(empty, opts()), /at least one claim/);
  const result = { target: 'data', executionId: 'exec-42', criteria: [{ id: 'C1', text: 'x', verdict: 'blocked', reason: 'no data', evidenceIds: [] }], findings: [], evidence: [] };
  assert.throws(() => buildPackage(result, opts({ problem: 'password: hunter2hunter2' })), error => error.code === 'secret');
});

test('outbox: put is idempotent by id and hash, and a same id with other content is a conflict', async () => {
  const store = memoryAdapter(), outbox = createOutbox({ store, now: () => NOW });
  const pack = buildPackage(await auditResult(), opts());
  const first = await outbox.put(pack);
  assert.deepEqual([first.status, first.duplicate], ['pending', false]);
  const again = await outbox.put(pack);
  assert.equal(again.duplicate, true);
  assert.equal((await outbox.list(scope)).length, 1, 'stored once');
  const other = validatePackage({ ...pack, reasoningSummary: 'A different summary with the same id.' }, { scope });
  await assert.rejects(outbox.put(other), error => error.code === 'conflict');
});

test('outbox: list returns pending packages for one scope only', async () => {
  const store = memoryAdapter(), outbox = createOutbox({ store, now: () => NOW });
  await outbox.put(buildPackage(await auditResult(), opts()));
  await outbox.put(buildPackage(await auditResult(), opts({ scope: otherScope, problem: 'Another company problem' })));
  const mine = await outbox.list(scope);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].package.scope.organization, 'a2z');
  const theirs = await outbox.list(otherScope);
  assert.equal(theirs.length, 1);
  assert.equal(theirs[0].package.scope.organization, 'lcp');
});

test('outbox: acknowledge deletes the body and keeps only id, hash and receipt status', async () => {
  const store = memoryAdapter(), outbox = createOutbox({ store, now: () => NOW });
  const pack = buildPackage(await auditResult(), opts());
  const { hash } = await outbox.put(pack);
  const receipt = await outbox.acknowledge(scope, pack.id, 'accepted');
  assert.deepEqual([receipt.status, receipt.duplicate], ['accepted', false]);
  assert.equal((await outbox.acknowledge(scope, pack.id, 'accepted')).duplicate, true, 'a repeat ack is harmless');
  await assert.rejects(outbox.acknowledge(scope, pack.id, 'rejected'), error => error.code === 'conflict');
  await assert.rejects(outbox.acknowledge(scope, 'no-such-package', 'accepted'), error => error.code === 'not_found');
  await assert.rejects(outbox.acknowledge(scope, pack.id, 'maybe'), /receipt/);
  const raw = store.items.get('jose-outbox').data.items[pack.id];
  assert.deepEqual(Object.keys(raw).sort(), ['at', 'expiresAt', 'hash', 'id', 'scope', 'status']);
  assert.equal(raw.hash, hash);
  assert.equal(raw.status, 'accepted');
  const verified = pack.claims.find(c => c.status === 'verified').text;
  assert.equal(JSON.stringify(store.items.get('jose-outbox').data).includes(verified), false, 'no body text remains');
  assert.equal((await outbox.list(scope)).length, 0);
});

test('outbox: an unread package expires after the default 14 days and is never re-queued', async () => {
  let t = NOW;
  const store = memoryAdapter(), outbox = createOutbox({ store, now: () => t, ttlMs: 14 * 86_400_000 });
  const pack = buildPackage(await auditResult(), opts());
  await outbox.put(pack);
  t += 13 * 86_400_000;
  assert.equal((await outbox.list(scope)).length, 1, 'still pending on day 13');
  t += 2 * 86_400_000;
  assert.equal((await outbox.list(scope)).length, 0, 'expired on day 15');
  assert.equal((await outbox.put(pack)).status, 'expired', 'putting it again does not re-queue it');
  assert.equal(store.items.get('jose-outbox').data.items[pack.id].body, undefined, 'the body is gone');
  await assert.rejects(outbox.acknowledge(scope, pack.id, 'accepted'), error => error.code === 'expired');
});

test('outbox: a full queue refuses new packages and drops none that are unread', async () => {
  const store = memoryAdapter(), outbox = createOutbox({ store, now: () => NOW, maxPending: 2 });
  const packs = [];
  for (const problem of ['First problem', 'Second problem', 'Third problem']) packs.push(buildPackage(await auditResult(), opts({ problem })));
  await outbox.put(packs[0]);
  await outbox.put(packs[1]);
  await assert.rejects(outbox.put(packs[2]), error => error.code === 'outbox_full');
  assert.deepEqual((await outbox.list(scope)).map(i => i.id).sort(), [packs[0].id, packs[1].id].sort(), 'unread items are still there');
  await outbox.acknowledge(scope, packs[0].id, 'accepted');
  assert.equal((await outbox.put(packs[2])).status, 'pending', 'room again after an acknowledgement');
});

test('outbox: concurrent puts all land once, and the same package sent concurrently is stored once', async () => {
  const store = memoryAdapter(), outbox = createOutbox({ store, now: () => NOW, maxPending: 50 });
  const packs = [];
  for (let i = 0; i < 12; i++) packs.push(buildPackage(await auditResult(), opts({ problem: 'Concurrent problem ' + i })));
  const results = await Promise.all(packs.map(p => outbox.put(p)));
  assert.equal(results.filter(r => !r.duplicate).length, 12);
  assert.equal((await outbox.list(scope)).length, 12);
  const same = await Promise.all([1, 2, 3, 4, 5].map(() => outbox.put(packs[0])));
  assert.equal(same.filter(r => r.duplicate).length, 5, 'all five are duplicates of the stored one');
  assert.equal((await outbox.list(scope)).length, 12);
});

test('the stand-in Donut consumer stores facts without hypotheses, and stores a package once', async () => {
  const findings = reviewWorkflow({ name: 'w', steps: [{ action: 'mail.send', detail: 'Send.', expect: 'Sent.' }] }, { now: NOW, options: { allowedActions: { 'mail.send': 'write' } } }).findings;
  const result = await auditResult();
  const pack = buildPackage({ ...result, findings: [...result.findings, ...findings] }, opts());
  const delivered = packageForDonut(pack, { scope });
  const donut = consumeInTest();
  assert.equal(donut.receive(delivered), 'stored');
  assert.equal(donut.receive(delivered), 'duplicate');
  assert.equal(donut.facts.size, delivered.facts.length, 'facts stored once');
  assert.equal(donut.hypotheses.size, delivered.hypotheses.length);
  for (const fact of donut.facts.values()) assert.equal(donut.hypotheses.has(fact.id), false);
  assert.ok([...donut.facts.values()].every(f => f.evidence.length > 0));
});

// Defect 1: evidence ids restart at E1 in every audit, so packaging two audits must not mix their proof.
test('two audits that both call their evidence E1 keep their own proof after packaging', async () => {
  const first = await auditResult();
  const second = await auditResult({ ...collectors, totals: async () => ({ ...totals(5, 9), summary: 'Second audit proof' }) });
  assert.equal(first.findings[0].evidence[0].id, second.findings[0].evidence[0].id, 'both audits use the same id');
  const pack = buildPackage([...first.findings, ...second.findings], opts());
  assert.equal(new Set(pack.evidence.map(e => e.id)).size, pack.evidence.length, 'package evidence ids are unique');
  const cited = pack.claims.map(c => c.evidence.map(id => pack.evidence.find(e => e.id === id).summary));
  assert.deepEqual(cited, [['Donut 10, ledger 12'], ['Second audit proof']]);
});

// Defect 2: the fields a reviewer needs must survive packaging.
test('severity, remediation, reproduce steps and acceptance criteria are carried into the package', async () => {
  const result = await auditResult();
  const finding = result.findings[0];
  const pack = buildPackage(result, opts());
  const claim = pack.claims.find(c => c.text.includes(finding.title));
  assert.match(claim.text, new RegExp('\\[' + finding.severity + '\\]'));
  for (const line of finding.remediation) assert.ok(pack.strategies.some(s => s.includes(line)), 'remediation: ' + line);
  for (const line of finding.reproduce) assert.ok(pack.diagnostics.some(d => d.check.includes(line)), 'reproduce: ' + line);
  for (const line of finding.acceptance) assert.ok(pack.verification.some(v => v.includes(line)), 'acceptance: ' + line);
});

test('items beyond the 20-item limits are never dropped silently: each kind says what was left out', () => {
  const findings = Array.from({ length: 25 }, (_, i) => validateFinding({ id: 'F' + (i + 1), target: 'data', severity: 'low', status: 'suspected', title: 'Issue ' + (i + 1), detail: 'Detail ' + (i + 1), evidence: [], reproduce: ['Step ' + (i + 1)], remediation: ['Fix ' + (i + 1)], acceptance: ['Pass ' + (i + 1)] }));
  const pack = buildPackage(findings, opts());
  assert.equal(pack.strategies.length, 20);
  assert.ok(pack.uncertainties.some(u => /strategies not carried: 5 more/.test(u)), pack.uncertainties.join(' | '));
  assert.ok(pack.uncertainties.some(u => /verification not carried/.test(u)));
});

// Defect 3: the statuses are the facts. A failed criterion is a verified defect, not a refuted claim.
test('a failed criterion is a verified claim that says it does not hold, and no refuted claim reads as a double negative', async () => {
  const pack = buildPackage(await auditResult(), opts());
  assert.ok(pack.claims.every(c => !(c.status === 'refuted' && c.text.includes('does not hold'))));
  const failed = pack.claims.find(c => c.text.startsWith('Criterion C1 does not hold: '));
  assert.equal(failed.status, 'verified');
  assert.ok(failed.text.length > 'Criterion C1 does not hold: '.length, 'the reason is in the text');
});

// Defect 6: the signature domain.
test('the signature uses opts.domain (default general) for a given problem, and the target only for a generated statement', async () => {
  const result = await auditResult();
  const given = buildPackage(result, opts({ problem: 'Totals drift at month end' }));
  assert.equal(given.problem.signature, problemSignature('Totals drift at month end', { domain: 'general' }));
  assert.match(given.problem.signature, /^general:/);
  const domained = buildPackage(result, opts({ problem: 'Totals drift at month end', domain: 'billing' }));
  assert.match(domained.problem.signature, /^billing:/);
  const generated = buildPackage(result, opts());
  assert.equal(generated.problem.signature, problemSignature(generated.problem.statement, { domain: 'data' }));
});

// Defect 5: createdAt is not part of the content, so a later packaging of the same audit is a duplicate.
test('the same audit packaged at another time keeps its id and is a duplicate, not a conflict, in the outbox', async () => {
  const result = await auditResult();
  const a = buildPackage(result, opts());
  const b = buildPackage(result, opts({ now: NOW + 3_600_000 }));
  assert.notEqual(a.createdAt, b.createdAt);
  assert.equal(a.id, b.id);
  const outbox = createOutbox({ store: memoryAdapter(), now: () => NOW });
  await outbox.put(a);
  assert.equal((await outbox.put(b)).duplicate, true);
});

test('acknowledge needs the scope: another scope gets not_found and the package stays pending', async () => {
  const outbox = createOutbox({ store: memoryAdapter(), now: () => NOW });
  const pack = buildPackage(await auditResult(), opts());
  await outbox.put(pack);
  await assert.rejects(outbox.acknowledge(otherScope, pack.id, 'accepted'), error => error.code === 'not_found');
  assert.equal((await outbox.list(scope)).length, 1);
});
