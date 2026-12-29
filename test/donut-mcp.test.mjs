// Donut (DONUT_KEY bearer on /mcp) gets the whole admin view through MCP. Owner-only tools: hidden from MCP_KEY and named tokens.
// Fixtures only: made-up keys and users, in-memory store, no live services.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';
import { donutActions, scrub } from '../netlify/functions/lib/donut-mcp.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';

const DONUT = 'c0ffee00'.repeat(4);
const MCP_KEY = 'separate-mcp-key-0123456789';
const NAMED = 'named-token-with-every-scope-0123456789';
const sha = value => createHash('sha256').update(value).digest('hex');
const USERS = [
  { uid: 'u_aaaaaaaaaa', name: 'Owner', ghlUserId: 'owner-ghl', slackUserId: null, deskAdmin: true, roles: ['admin'], active: true },
  { uid: 'u_bbbbbbbbbb', name: 'Reader', ghlUserId: 'reader-ghl', slackUserId: null, deskAdmin: false, roles: [], active: true },
];
const baseEnv = (extra = {}) => ({ DATA_MODE: 'sample', DASHBOARD_KEY: 'test-dashboard-key-0123456789', DONUT_KEY: DONUT, MCP_KEY,
  A2Z_USERS: JSON.stringify(USERS), A2Z_OWNER_GHL_USER_ID: 'owner-ghl', ESTIMATING_DASHBOARD_USER_ID: 'owner-ghl', MCP_DESK_WRITE: 'on',
  MCP_TOKENS: JSON.stringify([{ name: 'all', sha256: sha(NAMED), scopes: ['report:read', 'mail:read', 'mail:draft', 'desk:read', 'desk:write', 'core:read'], ghlUserId: 'owner-ghl' }]),
  ...extra });
const text = r => r.result.content[0].text;
function client(env = baseEnv(), store = memoryAdapter()) {
  clearUsersCache();
  const rpc = (method, params, token = DONUT, e = env) => mcp(new Request('https://ops.test/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env: e, openStore: async () => store,
    fetchImpl: async url => { throw new Error('unexpected network call ' + url); } });
  const call = async (name, args = {}, token = DONUT, e = env) => (await rpc('tools/call', { name, arguments: args }, token, e)).json();
  const names = async (token = DONUT, e = env) => (await (await rpc('tools/list', {}, token, e)).json()).result.tools.map(tool => tool.name);
  return { rpc, call, names, store, env };
}
const OWNER_TOOLS = donutActions.map(entry => entry.name);
const READ_TOOLS = ['donut_access', 'donut_dashboard_metrics', 'donut_diagnostics', 'donut_alerts_read', 'donut_behavior_read', 'donut_users_read', 'donut_jarvis_memory_read',
  'donut_jarvis_instructions_read', 'donut_jarvis_diagnostics', 'donut_mail_filters_read', 'donut_mail_stats', 'donut_mail_summary', 'donut_sandbox_log', 'brain_snapshot'];
const WRITE_TOOLS = ['donut_admin_preview', 'donut_admin_confirm'];
const everything = JSON.stringify;

test('tool set: the owner key lists every owner tool; MCP_KEY and named tokens list none and cannot call them', async () => {
  const { names, call } = client();
  const owner = await names();
  for (const name of [...READ_TOOLS, 'donut_jose_runtime_status', 'donut_intel_read', ...WRITE_TOOLS]) assert.ok(owner.includes(name), name);
  assert.deepEqual(OWNER_TOOLS.filter(name => !owner.includes(name)), []);
  for (const token of [MCP_KEY, NAMED]) {
    const listed = await names(token);
    assert.deepEqual(OWNER_TOOLS.filter(name => listed.includes(name)), [], 'no owner tool listed');
    assert.ok(listed.includes('a2z_operating_report'), 'existing tools unchanged');
    for (const name of ['brain_snapshot', 'donut_access', 'donut_admin_preview']) {
      const denied = await call(name, {}, token);
      assert.equal(denied.error?.message, 'Unknown tool', name);
    }
  }
  assert.ok(donutActions.every(entry => entry.ownerOnly === true && entry.scope === 'owner:admin'));
});

test('bad, short and wrong keys are denied; an invalid configured key opens nothing', async () => {
  const { rpc } = client();
  for (const token of [DONUT.replace(/.$/, '1'), DONUT.slice(0, 31), '', 'x']) assert.equal((await rpc('tools/list', {}, token)).status, 401, token);
  assert.equal((await rpc('tools/list', {}, DONUT, baseEnv({ DONUT_KEY: 'short' }))).status, 401);
  assert.equal((await rpc('tools/list', {}, DONUT, baseEnv({ DONUT_KEY: undefined }))).status, 401);
  // A forged owner flag in the arguments changes nothing.
  assert.equal((await (await rpc('tools/call', { name: 'brain_snapshot', arguments: { owner: true } }, MCP_KEY)).json()).error.message, 'Unknown tool');
});

test('reads: the owner key reads the admin view, and a failed section is not shown as zero', async () => {
  const { call } = client();
  const ok = async (name, args) => { const r = await call(name, args); assert.ok(!r.result.isError, name + ': ' + text(r)); return r.result.structuredContent; };
  const access = await ok('donut_access');
  assert.equal(access.operator.id, 'owner-ghl');
  assert.equal(access.operator.deskAdmin, true);
  assert.equal(access.writesEnabled, true);
  assert.equal((await ok('donut_users_read')).users.length, 2);
  assert.ok((await ok('donut_dashboard_metrics', { preset: 'mtd' })).kpis);
  assert.ok((await ok('donut_diagnostics')).checks.length);
  assert.ok((await ok('donut_alerts_read')).settings);
  assert.ok('flags' in (await ok('donut_behavior_read', { key: 'flags' })));
  assert.ok((await ok('donut_jarvis_memory_read', { role: 'main' })).memory);
  assert.equal((await ok('donut_jarvis_instructions_read')).enabled, true);
  assert.ok((await ok('donut_jarvis_diagnostics')).status);
  assert.deepEqual(await ok('donut_mail_filters_read'), { allowlist: [], blocklist: [] });
  assert.equal((await ok('donut_mail_stats')).status, 'ok');
  assert.equal((await ok('donut_mail_summary')).status, 'ok');
  assert.ok((await ok('donut_intel_read', { view: 'status' })).knowledgeSources);
  assert.deepEqual((await ok('donut_sandbox_log')).entries, []);
  // An unconfigured runtime is an error, not an empty status.
  const runtime = await call('donut_jose_runtime_status');
  assert.equal(runtime.result.isError, true);
  assert.match(text(runtime), /not configured/);
  const brain = await ok('brain_snapshot');
  assert.equal(brain.operating.status, 'ok');
  assert.ok(brain.operating.data.report.funnel);
  assert.equal(brain.joseMemory.status, 'ok');
  assert.match(brain.callBrain.data.rules, /You are Jose/);
  assert.equal(brain.callBrain.data.customInstructions.enabled, true);
});

test('brain_snapshot: one section failing is reported as unavailable, not as empty data', async () => {
  const store = memoryAdapter();
  const broken = { ...store, getWithMetadata: async key => { if (String(key).startsWith('settings/instructions')) throw new Error('store down'); return store.getWithMetadata(key); } };
  const { call } = client(baseEnv(), broken);
  const brain = (await call('brain_snapshot')).result.structuredContent;
  assert.equal(brain.operating.status, 'ok');
  assert.equal(brain.callBrain.status, 'unavailable');
  assert.equal(brain.callBrain.data, undefined, 'no empty stand-in for the failed section');
  assert.equal(brain.joseMemory.status, 'ok');
  const direct = await call('donut_jarvis_instructions_read');
  assert.equal(direct.result.isError, true, 'a storage failure is an error, not blank instructions');
});

test('operator rules: an inactive operator is denied everything, a non-admin operator can read but not write, writes need MCP_DESK_WRITE=on', async () => {
  const gone = baseEnv({ A2Z_USERS: JSON.stringify(USERS.map(u => (u.uid === 'u_aaaaaaaaaa' ? { ...u, active: false } : u))) });
  const inactive = client(gone);
  for (const name of ['donut_access', 'brain_snapshot', 'donut_users_read', 'donut_diagnostics']) assert.match(text(await inactive.call(name)), /not active/, name);
  assert.match(text(await inactive.call('donut_admin_preview', { action: 'alerts_check', args: {} })), /not active/);
  const reader = client(baseEnv({ ESTIMATING_DASHBOARD_USER_ID: 'reader-ghl' }));
  assert.ok(!(await reader.call('donut_alerts_read')).result.isError, 'a Desk reader can read');
  const blocked = await reader.call('donut_admin_preview', { action: 'instructions_save', args: { about: 'x' } });
  assert.match(text(blocked), /not a Desk admin/);
  assert.equal((await reader.call('donut_admin_confirm', { action: 'instructions_save', args: { about: 'x' }, hash: 'a'.repeat(64), idempotencyKey: randomUUID(), userConfirmed: true })).result.isError, true);
  assert.equal((await reader.store.getWithMetadata('settings/instructions')), null, 'nothing written');
  // Writes off: the pair is not listed and cannot be called, reads still work.
  const off = client(baseEnv({ MCP_DESK_WRITE: undefined }));
  const listed = await off.names();
  assert.ok(!listed.includes('donut_admin_preview') && !listed.includes('donut_admin_confirm') && listed.includes('brain_snapshot'));
  assert.equal((await off.call('donut_admin_preview', { action: 'alerts_check', args: {} })).error.message, 'Unknown tool');
  assert.equal((await off.call('donut_admin_confirm', {})).error.message, 'Unknown tool');
  // An operator missing from the directory is denied once the directory has people.
  const stranger = client(baseEnv({ ESTIMATING_DASHBOARD_USER_ID: 'stranger-ghl' }));
  assert.match(text(await stranger.call('brain_snapshot')), /not active/);
});

test('write flow: preview writes nothing; confirm needs the user, the hash and the key; a repeat does not write again; it is audited', async () => {
  const { call, store } = client();
  const args = { about: 'Owner of A2Z', style: 'Short answers', enabled: true };
  const preview = (await call('donut_admin_preview', { action: 'instructions_save', args })).result.structuredContent;
  assert.equal(preview.ready, true);
  assert.match(preview.hash, /^[a-f0-9]{64}$/);
  assert.match(preview.idempotencyKey, /^[\da-f-]{36}$/);
  assert.equal(await store.getWithMetadata('settings/instructions'), null, 'preview wrote nothing');
  const confirm = { action: 'instructions_save', args, hash: preview.hash, idempotencyKey: preview.idempotencyKey };
  assert.equal((await call('donut_admin_confirm', { ...confirm, userConfirmed: false })).result.isError, true);
  assert.equal((await call('donut_admin_confirm', { ...confirm, hash: 'short', userConfirmed: true })).result.isError, true);
  assert.equal((await call('donut_admin_confirm', { ...confirm, idempotencyKey: 'nope', userConfirmed: true })).result.isError, true);
  assert.equal(await store.getWithMetadata('settings/instructions'), null, 'no write before a valid confirm');
  // A different change under the same hash is refused as changed.
  const other = (await call('donut_admin_confirm', { ...confirm, args: { ...args, about: 'Someone else' }, userConfirmed: true })).result.structuredContent;
  assert.equal(other.changed, true);
  assert.equal(await store.getWithMetadata('settings/instructions'), null);
  const done = (await call('donut_admin_confirm', { ...confirm, userConfirmed: true })).result.structuredContent;
  assert.equal(done.done, true);
  const saved = (await store.getWithMetadata('settings/instructions')).data;
  assert.equal(saved.about, 'Owner of A2Z');
  // Same key again: first result, no second write.
  const again = (await call('donut_admin_confirm', { ...confirm, userConfirmed: true })).result.structuredContent;
  assert.equal(again.replayed, true);
  assert.deepEqual((await store.getWithMetadata('settings/instructions')).data, saved);
  // Same key, different request: refused.
  const reuse = await call('donut_admin_preview', { action: 'instructions_save', args: { about: 'Changed' } });
  const stolen = (await call('donut_admin_confirm', { action: 'instructions_save', args: { about: 'Changed' }, hash: reuse.result.structuredContent.hash, idempotencyKey: preview.idempotencyKey, userConfirmed: true }));
  assert.equal(stolen.result.isError, true);
  assert.equal((await store.getWithMetadata('settings/instructions')).data.about, 'Owner of A2Z');
  // The record changed since the preview: confirm asks again instead of overwriting.
  const stale = (await call('donut_admin_preview', { action: 'instructions_save', args: { about: 'Newer' } })).result.structuredContent;
  await call('donut_admin_confirm', { action: 'instructions_save', args: { about: 'Newer' }, hash: stale.hash, idempotencyKey: stale.idempotencyKey, userConfirmed: true });
  const lateKey = randomUUID();
  const late = await call('donut_admin_confirm', { action: 'instructions_save', args: { about: 'Newer' }, hash: stale.hash, idempotencyKey: lateKey, userConfirmed: true });
  assert.equal(late.result.structuredContent.changed, true, 'the record moved on since that preview');
  const rows = (await store.getWithMetadata('intel/audit')).data.rows;
  assert.ok(rows.some(row => row.actor === 'donut:owner-ghl' && row.action === 'mcp.instructions_save' && row.result === 'ok'));
});

test('write actions: behavior, alerts, mail filters, JARVIS memory, Intel and the sandbox go through the real endpoint rules', async () => {
  const { call, store } = client();
  const run = async (action, args) => {
    const p = (await call('donut_admin_preview', { action, args })).result;
    if (p.isError) return { error: text({ result: p }) };
    const { hash, idempotencyKey } = p.structuredContent;
    const c = (await call('donut_admin_confirm', { action, args, hash, idempotencyKey, userConfirmed: true })).result;
    return c.isError ? { error: text({ result: c }) } : c.structuredContent;
  };
  const flags = await run('behavior_save', { key: 'flags', value: { demoMode: true } });
  assert.equal(flags.done, true);
  assert.equal((await store.getWithMetadata('config:flags')).data.versions[0].value.demoMode, true);
  const rolled = await run('behavior_save', { key: 'flags', value: { demoMode: false } });
  assert.equal(rolled.done, true);
  assert.equal((await run('behavior_save', { key: 'flags', rollback: 1 })).done, true);
  assert.equal((await store.getWithMetadata('config:flags')).data.versions[0].value.demoMode, true);
  // The endpoint's own validation still rules: a user directory with no admin is refused and nothing is saved.
  const noAdmin = await run('behavior_save', { key: 'users', value: { u_cccccccccc: { name: 'Nobody', roles: [], active: true } } });
  assert.equal(noAdmin.done, false);
  assert.match(noAdmin.error, /admin/i);
  assert.equal(await store.getWithMetadata('config:users'), null);
  assert.equal((await run('behavior_save', { key: 'nope', value: {} })).error.includes('key must be one of'), true);
  assert.equal((await run('mail_filters_save', { allowlist: ['@a2z.test'], blocklist: [] })).done, true);
  assert.deepEqual((await call('donut_mail_filters_read')).result.structuredContent, { allowlist: ['@a2z.test'], blocklist: [] });
  assert.equal((await run('mail_filters_save', { allowlist: ['not an address'], blocklist: [] })).done, false);
  const alerts = await run('alerts_save', { cooldownMinutes: 60 });
  assert.equal(alerts.done, true);
  const after = (await call('donut_alerts_read')).result.structuredContent;
  assert.equal(after.settings.cooldownMinutes, 60);
  assert.equal(after.settings.webhookUrl.host, 'hook.us2.make.com', 'a partial save keeps the webhook');
  assert.equal((await run('alerts_save', { cooldownMinutes: 1 })).done, false);
  assert.equal((await run('jarvis_memory', { action: 'lesson-add', role: 'main', text: 'Say job names in full' })).done, true);
  assert.match(everything((await call('donut_jarvis_memory_read', { role: 'main' })).result.structuredContent.memory.lessons), /Say job names in full/);
  assert.equal((await run('jarvis_memory', { action: 'format-disk', role: 'main' })).error.includes('args.action must be one of'), true);
  assert.equal((await run('intel', { op: 'memory.add', text: 'Owner prefers morning calls', kind: 'preference' })).done !== undefined, true);
  assert.match((await run('intel', { op: 'research', objective: 'x', deep: true })).error, /background worker/);
  assert.match((await run('intel', { op: 'knowledge.sync', repo: 'a/b' })).error, /args\.op must be one of/);
  const checked = await run('sandbox', { action: 'validate', plan: { not: 'a plan' } });
  assert.equal(checked.result.validation.ok, false, 'validation reports the bad plan');
  assert.equal((await run('sandbox', { action: 'run', plan: { not: 'a plan' }, planHash: 'x' })).done, false);
  assert.match((await run('nope', {})).error || '', /./);
  const rows = (await store.getWithMetadata('intel/audit')).data.rows;
  assert.ok(rows.filter(row => row.actor === 'donut:owner-ghl').length >= 5);
});

test('secrets: no result, preview or audit row contains a configured secret; webhook URLs show the host only', async () => {
  const secretEnv = baseEnv({ GROQ_API_KEY: 'gsk_live_fixture_0123456789abcdef', MCP_MAIL_TOKEN: 'mail-token-fixture-0123456789', ESTIMATING_ACTION_KEY: 'desk-action-key-fixture-1234' });
  const { call, store } = client(secretEnv);
  const seen = [];
  for (const name of READ_TOOLS) seen.push(everything((await call(name)).result));
  await call('donut_admin_preview', { action: 'alerts_save', args: { webhookUrl: 'https://hooks.example.com/services/T000/B000/SECRETPART' } });
  seen.push(everything((await call('donut_admin_preview', { action: 'alerts_save', args: { webhookUrl: 'https://hooks.example.com/services/T000/B000/SECRETPART' } })).result));
  const blob = seen.join('\n') + everything((await store.getWithMetadata('intel/audit'))?.data || {});
  for (const secret of [DONUT, MCP_KEY, NAMED, secretEnv.DASHBOARD_KEY, secretEnv.GROQ_API_KEY, secretEnv.MCP_MAIL_TOKEN, secretEnv.ESTIMATING_ACTION_KEY, 'SECRETPART', 'hook.us2.make.com/bjl5']) {
    assert.ok(!blob.includes(secret), 'leaked: ' + secret.slice(0, 6));
  }
  // The scrubber itself.
  const env = { DASHBOARD_KEY: 'k'.repeat(24), OTHER: 'short' };
  assert.deepEqual(scrub({ note: 'see ' + 'k'.repeat(24) + ' here', apiKey: 'abc', password: 'p', webhookUrl: 'https://h.example/x/secret', ok: 1, list: [{ authToken: 't' }] }, env),
    { note: 'see [hidden] here', apiKey: '[hidden]', password: '[hidden]', webhookUrl: { host: 'h.example' }, ok: 1, list: [{ authToken: '[hidden]' }] });
});

test('existing tools and guards are unchanged for the owner key and the main key', async () => {
  const { call, rpc } = client();
  for (const token of [DONUT, MCP_KEY]) {
    const report = (await call('a2z_operating_report', { preset: 'mtd' }, token)).result.structuredContent;
    assert.equal(report.mode, 'sample');
  }
  const init = await (await rpc('initialize', {}, MCP_KEY)).json();
  assert.equal(init.result.instructions, undefined, 'MCP_KEY gets no owner instructions');
  const owner = await (await rpc('initialize', {}, DONUT)).json();
  assert.match(owner.result.instructions, /donut_admin_preview/);
});

test('brain_snapshot ships a view page for owner connections only', async () => {
  const { rpc } = client();
  const tools = (await (await rpc('tools/list', {}, DONUT)).json()).result.tools;
  const uri = tools.find(tool => tool.name === 'brain_snapshot')?._meta?.ui?.resourceUri;
  assert.equal(typeof uri, 'string');
  const page = (await (await rpc('resources/read', { uri }, DONUT)).json()).result.contents[0];
  assert.match(page.mimeType, /mcp-app/);
  assert.match(page.text, /brain_snapshot/);
  assert.ok((await (await rpc('resources/list', {}, DONUT)).json()).result.resources.some(r => r.uri === uri));
  assert.ok(!(await (await rpc('resources/list', {}, MCP_KEY)).json()).result.resources.some(r => r.uri === uri));
  assert.ok((await (await rpc('resources/read', { uri }, MCP_KEY)).json()).error);
});
