import assert from 'node:assert/strict';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';

test('save proposal uses the scoped Desk bridge and requires confirmation', async () => {
  const env = { MCP_KEY: 'test-mcp-key-at-least-sixteen', DATA_MODE: 'sample', ESTIMATING_URL: 'https://desk.example',
    ESTIMATING_ACTION_KEY: 'test-desk-key', ESTIMATING_DASHBOARD_USER_ID: 'operator1', MCP_DESK_WRITE: 'on' };
  const args = { jobId: 'job1', scopes: [{ title: 'Wall', bullets: ['Build'], price: 100, alternate: false }], generate: false };
  const hash = 'a'.repeat(64), calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(String(url), 'https://desk.example/.netlify/functions/jarvis-actions');
    const b = JSON.parse(init.body); calls.push(b);
    assert.equal(b.action, 'jose_write'); assert.equal(b.operation, 'save_proposal'); assert.equal(b.actor, 'operator1');
    return Response.json(b.dryRun ? { preview: { action: 'save_proposal', canConfirm: true, hash, total: 100 } } : { total: 100, documentStarted: false });
  };
  const call = async (name, args, overrides = {}) => {
    const r = await mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + env.MCP_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
      { env: { ...env, ...overrides }, fetchImpl });
    return (await r.json()).result;
  };
  const p = (await call('jose_desk_preview', { action: 'save_proposal', args })).structuredContent;
  assert.equal(p.ready, true); assert.equal(calls.length, 1); assert.equal(calls[0].dryRun, true);
  await call('jose_desk_confirm', { action: 'save_proposal', args, hash, idempotencyKey: p.idempotencyKey, userConfirmed: false });
  assert.equal(calls.length, 1);
  const result = await call('jose_desk_confirm', { action: 'save_proposal', args, hash, idempotencyKey: p.idempotencyKey, userConfirmed: true });
  assert.equal(result.structuredContent.result.documentStarted, false); assert.equal(calls.length, 2);
  await call('jose_desk_preview', { action: 'save_proposal', args }, { MCP_DESK_WRITE: 'off' });
  assert.equal(calls.length, 2);
});
