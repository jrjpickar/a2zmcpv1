import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { bidTriage } from '../netlify/functions/lib/bid-triage.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import { setCoreClientForTests } from '../netlify/functions/lib/core-store.mjs';

function fakeCore(rows) {
  const queries = [];
  const sql = { begin: async (mode, fn) => {
    assert.equal(mode, 'read only');
    return fn((strings, ...values) => {
      const text = strings.join('?');
      queries.push({ text, values });
      return /statement_timeout/.test(text) ? [] : rows;
    });
  } };
  return { sql, queries };
}

test('triage uses Pacific dates, reports incomplete intake and flags truncation', async () => {
  const { sql, queries } = fakeCore([
    { bid_id: 'b1', source: 'ghl', due_at: '2026-12-29T07:00:00Z', project_name: 'A', company_name: 'GC' },
    { bid_id: 'b2', due_at: '2026-12-29T18:00:00Z' },
  ]);
  const result = await bidTriage(sql, { days: 2, lookback: 1, limit: 1 }, new Date('2026-12-29T02:00:00Z'));
  assert.equal(result.from, '2026-12-27');
  assert.equal(result.to, '2026-12-29');
  assert.equal(result.bids[0].urgency, 'today');
  assert.deepEqual(result.bids[0].missing, ['contact email', 'site address', 'plan link']);
  assert.equal(result.truncated, true);
  assert.match(queries[1].text, /from core_api\.bids/);
  assert.match(queries[1].text, /order by due_at asc/);
  assert.deepEqual(queries[1].values, ['2026-12-27', '2026-12-29', 2]);
});

test('triage rejects invalid arguments before accessing storage', async () => {
  const { sql, queries } = fakeCore([]);
  for (const args of [{ days: 0 }, { lookback: -1 }, { limit: 51 }, { send: true }, { days: '7' }]) {
    await assert.rejects(bidTriage(sql, args), RangeError);
  }
  assert.equal(queries.length, 0);
});

test('MCP triage requires core scope and returns structured read-only results', async () => {
  const { sql } = fakeCore([]);
  const env = { MCP_KEY: 'test-main-key-for-local-tests', USE_CORE_STORAGE: 'true', CORE_READER_DB_URL: 'postgres://fake-triage' };
  setCoreClientForTests(sql, env.CORE_READER_DB_URL);
  try {
    const call = async args => (await mcp(new Request('https://example.test/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + env.MCP_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'core_bid_triage', arguments: args } }) }), { env })).json();
    assert.equal((await call({ days: 3 })).result.structuredContent.source, 'core_api.bids');
    assert.equal((await call({ days: 99 })).result.isError, true);
    const restricted = 'local-restricted-test-token';
    const scoped = { ...env, MCP_TOKENS: JSON.stringify([{ sha256: createHash('sha256').update(restricted).digest('hex'), scopes: ['report:read'] }]) };
    const denied = await (await mcp(new Request('https://example.test/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + restricted, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'core_bid_triage', arguments: {} } }) }), { env: scoped })).json();
    assert.equal(denied.error.code, -32602);
  } finally { setCoreClientForTests(null); }
});
