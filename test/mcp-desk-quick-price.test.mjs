import assert from 'node:assert/strict';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';

const env = {
  MCP_KEY: 'test-mcp-key-at-least-sixteen',
  DATA_MODE: 'sample',
  ESTIMATING_URL: 'https://desk.example',
  ESTIMATING_ACTION_KEY: 'test-desk-key',
  ESTIMATING_DASHBOARD_USER_ID: 'operator1',
  MCP_DESK_WRITE: 'on',
};
const args = {
  jobId: 'co1', mode: 'tm', scopeTitle: 'Extra work', scope: 'Remove drywall',
  items: [{ desc: 'Labor', qty: 8, unit: 'hr', rate: 50 }],
  markup: 15, nte: 600, exclusions: 'Disposal',
};
const form = { id: 'co1', kind: 'change_order', tool: 'desk.quick_price', args,
  stage: { key: 'customer_requested', label: 'Customer Requested' } };

function fixture() {
  const state = { calls: [], hash: 'a'.repeat(64), allowed: true, denied: false, loseReply: false, writes: 0, saved: new Map() };
  const fetchImpl = async (url, init) => {
    assert.equal(String(url), 'https://desk.example/.netlify/functions/jarvis-actions');
    assert.equal(init.headers['x-jarvis-action-key'], env.ESTIMATING_ACTION_KEY);
    const body = JSON.parse(init.body);
    state.calls.push(body);
    assert.equal(body.actor, 'operator1');
    if (state.denied) return Response.json({ error: 'Access denied' }, { status: 403 });
    if (body.action === 'read_job') return Response.json({
      job: { id: 'co1', name: 'Sample CO' }, facts: body.args.view === 'due' ? [{ label: 'Change order due', value: '2026-12-31' }] : [], links: [], form,
      item: { id: 'co1', kind: 'change_order', deskUrl: null, name: 'Call 555-123-4567', exclusions: 'sk-testabcdefghijklmnopqrstuv' },
    });
    assert.equal(body.action, 'jose_write');
    assert.equal(body.operation, 'quick_price');
    const preview = { action: 'quick_price', canConfirm: state.allowed, hash: state.hash, total: 600 };
    if (body.dryRun) return Response.json({ preview });
    const saved = state.saved.get(body.idempotencyKey);
    if (saved) return saved.hash === body.hash
      ? Response.json(saved.result)
      : Response.json({ error: 'The idempotency key is already in use.' }, { status: 409 });
    if (body.hash !== state.hash || !state.allowed) return Response.json({ preview }, { status: 409 });
    state.writes++;
    const result = { jobId: 'co1', total: 600 };
    state.saved.set(body.idempotencyKey, { hash: body.hash, result });
    if (state.loseReply) throw new Error('Connection lost');
    return Response.json(result);
  };
  const call = async (name, args, overrides = {}) => {
    const response = await mcp(new Request('https://ops.example/mcp', {
      method: 'POST', headers: { Authorization: 'Bearer ' + env.MCP_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), { env: { ...env, ...overrides }, fetchImpl });
    return (await response.json()).result;
  };
  const preview = async () => (await call('jose_desk_preview', { action: 'quick_price', args })).structuredContent;
  const confirm = async p => (await call('jose_desk_confirm', {
    action: 'quick_price', args: p.args, hash: p.hash, idempotencyKey: p.idempotencyKey, userConfirmed: true,
  })).structuredContent;
  return { state, call, preview, confirm };
}

test('item read binds the verified record to a trusted Desk link', async () => {
  const { call } = fixture();
  const r = (await call('jose_desk_read', { view: 'item', jobId: 'co1' })).structuredContent;
  assert.equal(r.verified, true);
  assert.equal(r.item.id, 'co1');
  assert.equal(r.item.deskUrl, 'https://desk.example/#job=co1&kind=change_order');
  assert.equal(r.item.name, 'Call [phone]');
  assert.equal(r.item.exclusions, '[redacted]');
});
test('due read exposes the verified Desk date as structured data', async () => {
  const { call } = fixture();
  const r = (await call('jose_desk_read', { view: 'due', jobId: 'co1' })).structuredContent;
  assert.equal(r.verified, true);
  assert.equal(r.dueDate, '2026-12-31');
});

test('form read and Quick Price preview use the existing scoped bridge', async () => {
  const { state, call, preview } = fixture();
  const read = (await call('jose_desk_read', { view: 'form', jobId: 'co1' })).structuredContent;
  assert.equal(read.verified, true);
  assert.deepEqual(read.form, { ...form, deskUrl: 'https://desk.example/#job=co1&kind=change_order' });
  assert.equal(state.calls[0].args.view, 'form');
  const p = await preview();
  assert.equal(p.ready, true);
  assert.deepEqual(p.args, args);
  assert.equal(state.writes, 0);
  assert.equal(state.calls.at(-1).dryRun, true);
});

test('denied and unconfirmed requests never write', async () => {
  const { state, call, preview } = fixture();
  state.denied = true;
  assert.equal((await preview()).ready, false);
  assert.equal((await call('jose_desk_read', { view: 'form', jobId: 'co1' })).structuredContent.verified, false);
  state.denied = false;
  const p = await preview();
  const before = state.calls.length;
  assert.equal((await call('jose_desk_confirm', { action: 'quick_price', args, hash: p.hash, idempotencyKey: p.idempotencyKey, userConfirmed: false })).isError, true);
  assert.equal((await call('jose_desk_confirm', { action: 'quick_price', args, hash: 'bad', idempotencyKey: p.idempotencyKey, userConfirmed: true })).isError, true);
  assert.equal(state.calls.length, before);
  assert.equal(state.writes, 0);
});

test('changed preview requires fresh confirmation and replay does not write twice', async () => {
  const { state, preview, confirm } = fixture();
  const p = await preview();
  state.hash = 'b'.repeat(64);
  const changed = await confirm(p);
  assert.equal(changed.changed, true);
  assert.equal(changed.hash, state.hash);
  assert.notEqual(changed.idempotencyKey, p.idempotencyKey);
  assert.equal(state.writes, 0);
  const fresh = { ...p, hash: changed.hash, idempotencyKey: changed.idempotencyKey };
  assert.equal((await confirm(fresh)).done, true);
  assert.equal((await confirm(fresh)).done, true);
  assert.equal(state.writes, 1);
  assert.equal(state.calls.at(-1).idempotencyKey, fresh.idempotencyKey);
});

test('blocked replacement preview and lost write reply remain unconfirmed', async () => {
  const { state, preview, confirm } = fixture();
  const p = await preview();
  state.allowed = false;
  const blocked = await confirm(p);
  assert.equal(blocked.changed, true);
  assert.equal(blocked.preview.canConfirm, false);
  assert.equal(blocked.idempotencyKey, undefined);
  state.allowed = true;
  state.loseReply = true;
  const unknown = await confirm(p);
  assert.equal(unknown.unknown, true);
  assert.equal(state.writes, 1);
  assert.equal(state.calls.filter(c => c.dryRun === false).length, 2);
});
