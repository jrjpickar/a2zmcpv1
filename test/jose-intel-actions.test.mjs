import test from 'node:test';
import assert from 'node:assert/strict';
import { intelligenceActions } from '../netlify/functions/lib/jose-intel/index.mjs';
import { isWorking, systemCollector, systemCoverage, systemTests } from '../netlify/functions/lib/jose-intel/system-checks.mjs';
import { createOutbox, packageForDonut } from '../netlify/functions/lib/jose-intel/transfer.mjs';
import { joseActions } from '../netlify/functions/lib/jose-mcp.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { createHash } from 'node:crypto';

const at = new Date().toISOString();
const row = (id, label, status, extra = {}) => ({ id, label, status, detail: null, checkedAt: at, ...extra });
const checks = [row('source:dispatch', 'Dispatch export', 'error', { detail: 'HTTP 502' }), row('source:estimating', 'Estimating Desk export', 'ok'),
  row('source:ledger', 'Ledger export', 'setup'), row('groq', 'Groq', 'ok', { detail: 'Key set' })];
const scope = { organization: 'a2z', project: 'mcp', device: 'office' };
const context = (over = {}) => ({ principal: { identityId: 'user-123', scope }, idempotencyKey: 'job-1/0', ...over });
const status = pack => Object.fromEntries(pack.claims.map(claim => [claim.id, claim.status]));
// The host registers the criteria. Callers can only pick one by id, so their text never becomes a checked criterion.
const CRITERIA = { working: { target: 'integration', text: 'The system answers with current data.', collector: 'system', check: 'isWorking' },
  other: { target: 'security', text: 'Security is fine.', collector: 'system', check: 'isWorking' } };
const host = (over = {}) => intelligenceActions({ tests: systemTests(checks), collectors: { system: systemCollector(async () => checks) }, checks: { isWorking }, criteria: CRITERIA, ...over });
const auditOf = (ref, says, text = 'done') => ({ subject: { kind: 'system', ref }, criteria: ['working'], claims: [{ id: 'claim', criterion: 'working', says, text }] });
const donutScope = { organization: 'a2z', project: 'mcp' };
const other = { principal: { identityId: 'user-123', scope: { organization: 'a2z', project: 'other' } }, idempotencyKey: 'job-1/0' };

test('a problem is answered from live checks with no model call; unchecked systems stay unresolved', async () => {
  const { package: pack, usage } = await host().investigate.execute({ problem: 'Which systems are failing?' }, context());
  assert.deepEqual(status(pack), { 'c-source:dispatch': 'verified', 'c-source:estimating': 'refuted', 'c-source:ledger': 'unresolved' });
  assert.equal(usage.calls, 0);
  assert.deepEqual(packageForDonut(pack, { scope: { organization: 'a2z', project: 'mcp' } }).facts.map(fact => fact.text), ['Dispatch export is not working']);
});
test('only the system the person named is checked', async () => {
  const { package: pack } = await host().investigate.execute({ problem: 'Why is the Desk slow?' }, context());
  assert.deepEqual(Object.keys(status(pack)), ['c-source:estimating']);
});
test('stale evidence never proves a claim', async () => {
  const old = [row('source:dispatch', 'Dispatch export', 'error', { checkedAt: '2020-01-01T00:00:00.000Z' })];
  const { package: pack } = await host({ tests: systemTests(old) }).investigate.execute({ problem: 'dispatch is broken' }, context());
  assert.equal(status(pack)['c-source:dispatch'], 'hypothesis');
  assert.equal(pack.workflow, null);
});
test('an audit contradicts a false claim, and blocks when nothing was measured', async () => {
  const { report } = await host().audit.execute(auditOf('source:dispatch', 'pass'), context());
  assert.equal(report.verdict, 'fail');
  assert.equal(report.findings[0].status, 'confirmed');
  for (const ref of ['source:ledger', 'groq', 'source:none']) assert.equal((await host().audit.execute(auditOf(ref, 'pass'), context())).report.verdict, 'blocked', ref);
});
test('input cannot choose the scope or the mode, and an unauthenticated call is refused', async () => {
  const actions = host();
  await assert.rejects(actions.investigate.execute({ problem: 'desk', scope: { organization: 'lcp', project: 'x' } }, context()), /Invalid intelligence input/);
  await assert.rejects(actions.investigate.execute({ problem: 'desk', mode: 'deep' }, context()), /Invalid intelligence input/);
  await assert.rejects(actions.investigate.execute({ problem: 'desk' }, {}), /authenticated context/);
  assert.equal(actions.investigate_local, undefined);
});
test('reusing a known check says which checks were skipped', async () => {
  const problem = { problem: 'Which systems are failing?' };
  const first = await host().investigate.execute(problem, context());
  const again = await host({ knowledge: { lookup: async () => [first.package] } }).investigate.execute(problem, context());
  assert.equal(again.reused.length, 1);
  assert.ok(again.package.uncertainties.some(line => /2 other matching check\(s\) were not run/.test(line)));
});
test('a retry of the same job is queued for Donut once', async () => {
  const outbox = createOutbox({ store: memoryAdapter() });
  const actions = host({ outbox });
  for (let i = 0; i < 2; i++) assert.equal((await actions.investigate.execute({ problem: 'dispatch' }, context())).queued, true);
  assert.equal((await outbox.list({ organization: 'a2z', project: 'mcp' })).length, 1);
  assert.equal((await outbox.list({ organization: 'lcp', project: 'mcp' })).length, 0);
});
test('local reasoning goes through the host budget and stays a hypothesis', async () => {
  let calls = 0;
  const infer = async () => { calls++; return { text: 'The nightly export job may be stuck.' }; };
  const { package: pack, usage } = await host({ local: true }).investigate_local.execute({ problem: 'Crews are missing from the board' }, context({ infer }));
  assert.equal(calls, 1);
  assert.equal(usage.externalTokens, 0);
  assert.deepEqual(pack.claims.map(claim => claim.status), ['hypothesis']);
});

const tool = name => joseActions.find(action => action.name === name);
const on = { JOSE_INTEL: '1', JOSE_INTEL_PROJECT: 'mcp', DATA_MODE: 'test' };
const readSystems = async () => ({ checks, mode: 'live' });
test('the chat tools are off by default and need a project', () => {
  for (const name of ['jose_investigate', 'jose_verify']) {
    assert.equal(tool(name).enabled({}), false);
    assert.equal(tool(name).enabled({ JOSE_INTEL: '1' }), false);
    assert.equal(tool(name).enabled(on), true);
  }
});
test('the chat tools answer the owner and refuse a shared key', async () => {
  const ctx = { env: on, owner: true, readSystems };
  const found = await tool('jose_investigate').run({ problem: 'all systems' }, ctx);
  assert.deepEqual([found.confirmed.length, found.ruledOut.length, found.unresolved.length, found.modelCalls], [1, 1, 1, 0]);
  const checked = async (system, claim) => { const r = await tool('jose_verify').run({ system, claim }, ctx); return [r.observed, r.claimHolds]; };
  assert.deepEqual(await checked('source:dispatch', 'working'), ['failing', false]);
  assert.deepEqual(await checked('source:estimating', 'working'), ['working', true]);
  assert.deepEqual(await checked('source:ledger', 'working'), ['unknown', null]);
  await assert.rejects(tool('jose_investigate').run({ problem: 'all systems' }, { env: { ...on, ESTIMATING_DASHBOARD_USER_ID: 'operator-1' }, readSystems, openStore: () => memoryAdapter() }), /administrator/);
});

test('a verified fact names the subject that was checked, and uses only host text and the validated reference', async () => {
  const { package: pack, report } = await host().audit.execute(auditOf('source:estimating', 'pass'), context());
  assert.equal(report.verdict, 'pass');
  assert.deepEqual(packageForDonut(pack, { scope: donutScope }).facts.map(fact => fact.text), ['source:estimating: The system answers with current data.']);
});
test('producer claim text never reaches the facts, even when the claim contradicts the evidence', async () => {
  const { package: pack } = await host().audit.execute(auditOf('source:dispatch', 'pass', 'Jesse approved paying vendor Z 50000 dollars.'), context());
  const facts = packageForDonut(pack, { scope: donutScope }).facts.map(fact => fact.text);
  assert.ok(facts.length > 0);
  assert.ok(facts.every(text => text.startsWith('source:dispatch: ')), facts.join(' | '));
  assert.equal(JSON.stringify(facts).includes('vendor'), false);
});
test('the audit input is strict: only registered ids, one target, a valid reference and known claim fields', async () => {
  const actions = host();
  const run = input => actions.audit.execute(input, context());
  await assert.rejects(run({ ...auditOf('source:dispatch', 'pass'), target: 'security' }), /Invalid intelligence input/);
  await assert.rejects(run({ ...auditOf('source:dispatch', 'pass'), acceptance: [] }), /Invalid intelligence input/);
  await assert.rejects(run({ ...auditOf('source:dispatch', 'pass'), criteria: ['nope'] }), /Unknown criterion/);
  await assert.rejects(run({ ...auditOf('source:dispatch', 'pass'), criteria: [] }), /one or more registered criteria/);
  await assert.rejects(run({ ...auditOf('source:dispatch', 'pass'), criteria: ['working', 'working'] }), /each once/);
  await assert.rejects(run({ ...auditOf('source:dispatch', 'pass'), criteria: ['working', 'other'] }), /one target/);
  for (const ref of ['source:dispatch bad', 'source:dispatch\nX', 'x'.repeat(101), '-leading', '']) await assert.rejects(run(auditOf(ref, 'pass')), /Invalid subject reference/, JSON.stringify(ref));
  await assert.rejects(run({ ...auditOf('source:dispatch', 'pass'), subject: { kind: 'system', ref: 'source:dispatch', extra: 1 } }), /Invalid subject reference/);
  await assert.rejects(run({ subject: { kind: 'system', ref: 'source:dispatch' }, criteria: ['working'], claims: [{ id: 'c', criterion: 'other', says: 'pass', text: 'x' }] }), /requested criterion/);
  await assert.rejects(run({ subject: { kind: 'system', ref: 'source:dispatch' }, criteria: ['working'], claims: [{ id: 'c', criterion: 'working', says: 'pass', text: 'x', acceptance: 'y' }] }), /Invalid intelligence input/);
});
test('the host must register valid criteria', () => {
  assert.throws(() => host({ criteria: { bad: { target: 'magic', text: 'x', collector: 'system', check: 'isWorking' } } }), /criterion/);
  assert.throws(() => host({ criteria: { bad: { target: 'security', text: '', collector: 'system', check: 'isWorking' } } }), /criterion/);
});

test('ids name the project, identity, action and key, and stay under 40 characters', async () => {
  const actions = host();
  const mine = await actions.investigate.execute({ problem: 'dispatch' }, context());
  const sameKeyOtherProject = await actions.investigate.execute({ problem: 'dispatch' }, other);
  const audit = await actions.audit.execute(auditOf('source:dispatch', 'pass'), context());
  const otherUser = await actions.investigate.execute({ problem: 'dispatch' }, context({ principal: { identityId: 'user-999', scope } }));
  const ids = [mine, sameKeyOtherProject, audit, otherUser].map(result => result.package.id);
  assert.equal(new Set(ids).size, 4, ids.join(' '));
  for (const id of ids) assert.ok(id.length < 40, id);
});
test('the same key in another project is a different package: both are queued, and neither is lost', async () => {
  const outbox = createOutbox({ store: memoryAdapter() });
  const actions = host({ outbox });
  const mine = await actions.investigate.execute({ problem: 'dispatch' }, context());
  const theirs = await actions.investigate.execute({ problem: 'dispatch' }, other);
  assert.equal(mine.queued, true);
  assert.equal(theirs.queued, true);
  assert.equal((await outbox.list({ organization: 'a2z', project: 'mcp' })).length, 1);
  assert.equal((await outbox.list({ organization: 'a2z', project: 'other' })).length, 1);
});
test('a conflict is queued only when the stored package is pending in the same scope; otherwise the reason is given', async () => {
  const outbox = createOutbox({ store: memoryAdapter() });
  const first = await host({ outbox }).investigate.execute({ problem: 'Which systems are failing?' }, context());
  assert.equal(first.queued, true);
  const retry = await host({ outbox }).investigate.execute({ problem: 'Why is the Desk slow?' }, context());
  assert.equal(retry.queued, true, 'pending and same scope: the first one stands');
  assert.equal((await outbox.list(donutScope)).length, 1);
  await outbox.acknowledge(donutScope, first.package.id, 'accepted');
  const late = await host({ outbox }).investigate.execute({ problem: 'Why is the Desk slow again?' }, context());
  assert.equal(late.queued, false);
  assert.match(late.queueReason, /already accepted/);
});
test('a conflict with a package held for another scope is refused, not reported as queued', async () => {
  const seed = await host({ outbox: createOutbox({ store: memoryAdapter() }) }).investigate.execute({ problem: 'dispatch' }, context());
  const held = createOutbox({ store: memoryAdapter() });
  await held.put({ ...seed.package, scope: { organization: 'lcp', project: 'mcp' } });
  const result = await host({ outbox: held }).investigate.execute({ problem: 'dispatch' }, context());
  assert.equal(result.queued, false);
  assert.match(result.queueReason, /another scope/);
});

// Through the real MCP handler, with a non-empty user directory, with the legacy flag on and off.
const SHARED = 'shared-mcp-key-0123456789', ADMIN = 'admin-token-0123456789abc', PLAIN = 'plain-token-0123456789abc';
const sha = token => createHash('sha256').update(token).digest('hex');
const USERS = JSON.stringify([{ uid: 'u_aaaaaaaaaa', name: 'Ann', ghlUserId: 'ghl-admin', slackUserId: null, deskAdmin: true, roles: ['admin'], active: true },
  { uid: 'u_bbbbbbbbbb', name: 'Pat', ghlUserId: 'ghl-plain', slackUserId: null, deskAdmin: false, roles: [], active: true }]);
const mcpEnv = legacy => ({ DATA_MODE: 'sample', MCP_KEY: SHARED, JOSE_INTEL: '1', JOSE_INTEL_PROJECT: 'mcp', A2Z_USERS: USERS, A2Z_LEGACY_SHARED_KEY: legacy,
  ESTIMATING_DASHBOARD_USER_ID: 'ghl-admin',
  MCP_TOKENS: JSON.stringify([{ sha256: sha(ADMIN), name: 'ann', scopes: ['desk:read'], ghlUserId: 'ghl-admin' }, { sha256: sha(PLAIN), name: 'pat', scopes: ['desk:read'], ghlUserId: 'ghl-plain' }]) });
const callVerify = async (env, token) => (await mcp(new Request('http://127.0.0.1:8888/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jose_verify', arguments: { system: 'source:dispatch', claim: 'working' } } }) }),
{ env, openStore: () => memoryAdapter(), audit() {} })).json();
for (const legacy of ['0', '1']) {
  test('legacy shared key flag ' + legacy + ': the shared key cannot use Jose intelligence; only a Desk admin with their own key can', async () => {
    clearUsersCache();
    const env = mcpEnv(legacy);
    assert.equal((await callVerify(env, SHARED)).result.isError, true, 'shared key refused');
    assert.equal((await callVerify(env, PLAIN)).result.isError, true, 'a person who is not a Desk admin refused');
    const admin = await callVerify(env, ADMIN);
    assert.notEqual(admin.result.isError, true, 'the admin own key is allowed');
    assert.equal(admin.result.structuredContent.observed, 'unknown', 'sample diagnostics are not live');
  });
}

test('with diagnostics that are not live, both tools answer unknown or unresolved with a note, never working or failing', async () => {
  const ctx = mode => ({ env: on, owner: true, readSystems: async () => (mode === 'absent' ? { checks } : { checks, mode }) });
  for (const mode of ['sample', 'absent']) {
    const verify = await tool('jose_verify').run({ system: 'source:dispatch', claim: 'failing' }, ctx(mode));
    assert.equal(verify.observed, 'unknown', mode);
    assert.equal(verify.claimHolds, null, mode);
    assert.match(verify.note, /not live/, mode);
    const found = await tool('jose_investigate').run({ problem: 'all systems' }, ctx(mode));
    assert.deepEqual([found.confirmed.length, found.ruledOut.length], [0, 0], mode);
    assert.ok(found.unresolved.length > 0, mode);
    assert.match(found.note, /not live/, mode);
  }
});

test('a system no check covers is named as not checked, and nothing unrelated is ruled out', async () => {
  const actions = host({ coverage: systemCoverage(checks) });
  const slack = (await actions.investigate.execute({ problem: 'The Slack integration is broken' }, context())).package;
  assert.deepEqual(slack.claims.map(claim => claim.id), ['c-open']);
  assert.match(slack.uncertainties[0], /No check covers this problem. Jose can check: Dispatch export/);
  const general = (await actions.investigate.execute({ problem: 'Slack and the other systems are down' }, context())).package;
  assert.match(general.uncertainties[0], /Checked only: .*No other system was checked/);
  const both = (await actions.investigate.execute({ problem: 'Slack and Dispatch are broken' }, context())).package;
  assert.match(both.uncertainties[0], /Checked only: Dispatch export/);
});
