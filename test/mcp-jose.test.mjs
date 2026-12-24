import assert from 'node:assert/strict';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';

const key = 'mcp-client-key-at-least-sixteen';
const hash = 'a'.repeat(64);
const uuid = '2469fce3-ae54-4d08-bd4c-618f4828ea13';
const desk = { ESTIMATING_URL: 'https://desk.example', ESTIMATING_ACTION_KEY: 'desk-key-0123456789', ESTIMATING_DASHBOARD_USER_ID: 'ghlUser123', EDGE_URL: 'https://edge.example', EDGE_KEY: 'edge-key', MCP_MAIL_TOKEN: 'read' };
const base = { MCP_KEY: key, DATA_MODE: 'sample' };
const calls = [];
const fetchImpl = async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : {};
  calls.push({ url: String(url), body });
  if (String(url).includes('jarvis-actions')) {
    if (body.action === 'read_job') return Response.json({ job: { id: 'j1', name: '123 Main St' }, facts: [{ label: 'Current Desk stage', value: 'Contacted', source: 'GHL' }], total: 1 });
    const op = body.operation || body.action;
    if (body.dryRun) return Response.json({ preview: { action: op, canConfirm: true, hash, jobName: '123 Main St' } });
    return Response.json({ ok: true, jobName: '123 Main St' });
  }
  if (String(url).includes('/v1/jobs/search')) return Response.json({ jobs: [{ id: 'j1', name: '123 Main St', stage: 'Contacted' }] });
  if (String(url).includes('/v1/texts')) return Response.json({ conversations: [{ contactName: 'Sam', lastBody: 'hi' }] });
  throw new Error('unexpected ' + url);
};
const rpc = (method, params, env, token = key) => mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env, fetchImpl }).then(r => r.json());
const call = (name, args, env) => rpc('tools/call', { name, arguments: args }, env);
const names = async env => (await rpc('tools/list', {}, env)).result.tools.map(tool => tool.name);

test('Jose tools appear only when their bridges are configured; writes need MCP_DESK_WRITE=on', async () => {
  assert.ok(!(await names(base)).some(name => name.startsWith('jose_')));
  assert.deepEqual((await names({ ...base, ...desk })).filter(name => name.startsWith('jose_')), ['jose_capabilities', 'jose_open', 'jose_chat', 'jose_desk_read', 'jose_find_jobs', 'jose_read_texts']);
  const on = await names({ ...base, ...desk, MCP_DESK_WRITE: 'on' });
  assert.ok(on.includes('jose_desk_preview') && on.includes('jose_desk_confirm'));
  const noOperator = { ...base, ...desk, ESTIMATING_DASHBOARD_USER_ID: '', MCP_DESK_WRITE: 'on' };
  assert.match((await call('jose_desk_read', { query: 'x' }, noOperator)).result.content[0].text, /No Desk operator/);
});

test('reads go through the Desk and the job search with the configured operator', async () => {
  const env = { ...base, ...desk };
  const read = (await call('jose_desk_read', { query: '123 Main St' }, env)).result.structuredContent;
  assert.equal(read.verified, true);
  assert.equal(read.jobId, 'j1');
  assert.equal(calls.at(-1).body.actor, 'ghlUser123');
  const found = (await call('jose_find_jobs', { query: '123 Main' }, env)).result.structuredContent;
  assert.equal(found.jobs[0].id, 'j1');
  const texts = (await call('jose_read_texts', {}, env)).result.structuredContent;
  assert.equal(texts.conversations[0].contactName, 'Sam');
  const bad = await call('jose_desk_read', {}, env);
  assert.equal(bad.result.isError, true);
});

test('preview writes nothing; confirm needs the user, the hash and the key', async () => {
  const env = { ...base, ...desk, MCP_DESK_WRITE: 'on' };
  const before = calls.length;
  const preview = (await call('jose_desk_preview', { action: 'draft_change_order', args: { jobId: 'j1', description: 'extra wall' } }, env)).result.structuredContent;
  assert.equal(preview.ready, true);
  assert.equal(calls.slice(before).every(entry => entry.body.dryRun === true), true);
  assert.match(preview.idempotencyKey, /^[\da-f-]{36}$/);
  const args = { action: 'draft_change_order', args: { jobId: 'j1', description: 'extra wall' }, hash: preview.hash, idempotencyKey: preview.idempotencyKey };
  const mark = calls.length;
  assert.equal((await call('jose_desk_confirm', { ...args, userConfirmed: false }, env)).result.isError, true);
  assert.equal((await call('jose_desk_confirm', { ...args, hash: 'short', userConfirmed: true }, env)).result.isError, true);
  assert.equal(calls.length, mark, 'no Desk call before a valid confirm');
  const done = (await call('jose_desk_confirm', { ...args, userConfirmed: true }, env)).result.structuredContent;
  assert.equal(done.done, true);
  assert.equal(calls.at(-1).body.dryRun, false);
  assert.equal(calls.at(-1).body.action, 'jose_write');
  assert.equal(calls.at(-1).body.operation, 'draft_change_order');
  assert.equal((await call('jose_desk_preview', { action: 'send_to_gc', args: {} }, env)).result.isError, true);
});

test('scoped tokens without desk scopes cannot see Jose tools; initialize carries Jose instructions', async () => {
  const env = { ...base, ...desk, MCP_DESK_WRITE: 'on' };
  const init = (await rpc('initialize', { protocolVersion: '2025-06-18' }, env)).result;
  assert.match(init.instructions, /never confirm on your own/i);
  assert.ok(init.capabilities.resources);
});

test('dashboard widget is served for Claude and ChatGPT and the report tool points at it', async () => {
  const env = { ...base, DASHBOARD_URL: 'https://dash.example/' };
  const tools = (await rpc('tools/list', {}, env)).result.tools;
  const report = tools.find(tool => tool.name === 'a2z_operating_report');
  assert.equal(report._meta.ui.resourceUri, 'ui://a2z/dashboard.html');
  assert.equal(report._meta['openai/outputTemplate'], 'ui://widget/a2z-dashboard.html');
  const listed = (await rpc('resources/list', {}, env)).result.resources;
  assert.deepEqual(listed.map(item => item.mimeType), ['text/html;profile=mcp-app', 'text/html+skybridge']);
  for (const item of listed) {
    const content = (await rpc('resources/read', { uri: item.uri }, env)).result.contents[0];
    assert.equal(content.mimeType, item.mimeType);
    assert.match(content.text, /const DASHBOARD_URL = "https:\/\/dash\.example\/"/);
    assert.doesNotMatch(content.text, /__DASHBOARD_URL__/);
  }
  const plain = (await rpc('resources/read', { uri: 'ui://a2z/dashboard.html' }, { ...base, DASHBOARD_URL: 'http://insecure.example' })).result.contents[0].text;
  assert.match(plain, /const DASHBOARD_URL = ""/);
  assert.equal((await rpc('resources/read', { uri: 'ui://nope' }, env)).error.code, -32002);
  const denied = await mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer wrong-token-0123456789abc' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/list' }) }), { env, fetchImpl });
  assert.equal(denied.status, 401);
});

test('multi-user: shared key loses the Desk once the directory has users; tokens bind to active people; writes need deskAdmin', async () => {
  const { createHash } = await import('node:crypto');
  const { clearUsersCache } = await import('../netlify/functions/lib/users.mjs');
  const sha = value => createHash('sha256').update(value).digest('hex');
  const tokens = { admin: 'admin-token-0123456789abcdef', reader: 'reader-token-0123456789abcdef', gone: 'gone-token-0123456789abcdefgh', free: 'free-token-0123456789abcdefgh' };
  const users = [
    { uid: 'u_aaaaaaaaaa', name: 'Ada', ghlUserId: 'ghlAda', deskAdmin: true, roles: ['admin'], active: true },
    { uid: 'u_bbbbbbbbbb', name: 'Ben', ghlUserId: 'ghlBen', deskAdmin: false, roles: [], active: true },
    { uid: 'u_cccccccccc', name: 'Cy', ghlUserId: 'ghlCy', deskAdmin: true, roles: ['admin'], active: false },
  ];
  const scopes = ['desk:read', 'desk:write', 'report:read'];
  const env = { ...base, ...desk, MCP_DESK_WRITE: 'on', A2Z_USERS: JSON.stringify(users), MCP_TOKENS: JSON.stringify([
    { name: 'ada', sha256: sha(tokens.admin), scopes, ghlUserId: 'ghlAda' }, { name: 'ben', sha256: sha(tokens.reader), scopes, ghlUserId: 'ghlBen' },
    { name: 'cy', sha256: sha(tokens.gone), scopes, ghlUserId: 'ghlCy' }, { name: 'free', sha256: sha(tokens.free), scopes }]) };
  clearUsersCache();
  const text = out => out.result.content[0].text;
  const as = (token, name, args) => rpc('tools/call', { name, arguments: args }, env, token);
  assert.match(text(await call('jose_desk_read', { query: 'x' }, env)), /not linked to a person/);
  assert.match(text(await as(tokens.free, 'jose_desk_read', { query: 'x' })), /not linked to a person/);
  assert.match(text(await as(tokens.gone, 'jose_desk_read', { query: 'x' })), /not active/);
  const mark = calls.length;
  assert.match(text(await as(tokens.reader, 'jose_desk_preview', { action: 'move_stage', args: { jobId: 'j1', stage: 'contacted' } })), /not a Desk admin/);
  assert.equal(calls.length, mark);
  assert.equal((await as(tokens.reader, 'jose_desk_read', { query: '123 Main St' })).result.structuredContent.verified, true);
  assert.equal(calls.at(-1).body.actor, 'ghlBen');
  const ada = await as(tokens.admin, 'jose_desk_preview', { action: 'move_stage', args: { jobId: 'j1', stage: 'contacted' } });
  assert.equal(ada.result.structuredContent.ready, true);
  assert.equal(calls.at(-1).body.actor, 'ghlAda');
  const caps = (await as(tokens.reader, 'jose_capabilities', {})).result.structuredContent;
  assert.equal(caps.writesEnabled, false);
  assert.equal(caps.can.deskRead, true);
  assert.equal((await call('jose_desk_read', { query: '123 Main St' }, { ...env, A2Z_LEGACY_SHARED_KEY: '1', ESTIMATING_DASHBOARD_USER_ID: 'ghlBen' })).result.structuredContent.verified, true);
  clearUsersCache();
});
