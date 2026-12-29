import assert from 'node:assert/strict';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';
import ready from '../netlify/functions/ready.mjs';
import { mcpTelemetry, recordTool, validateArguments } from '../netlify/functions/lib/mcp-runtime.mjs';

const origin = 'https://ops.example';
const key = 'telemetry-fixture-key-24chars';
const call = (env, name, args) => mcp(new Request(origin + '/mcp', {
  method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
}), { env }).then(response => response.json());

test('compact report tools return one KPI group or a summary that is smaller than the full report', async () => {
  const env = { MCP_KEY: key, DATA_MODE: 'sample', MCP_TOOL_LOGS: 'off' };
  const full = (await call(env, 'a2z_operating_report', {})).result;
  const summary = (await call(env, 'a2z_operating_report', { summary: true })).result;
  const funnel = (await call(env, 'a2z_operating_report', { section: 'funnel' })).result;
  const system = (await call(env, 'a2z_operating_report', { section: 'system' })).result;
  for (const result of [full, summary, funnel, system]) assert.notEqual(result.isError, true);
  assert.ok(summary.content[0].text.length < full.content[0].text.length);
  assert.ok(summary.structuredContent.sources);
  assert.deepEqual(funnel.structuredContent.funnel, full.structuredContent.kpis.funnel);
  assert.equal(funnel.structuredContent.labor, undefined);
  assert.deepEqual(system.structuredContent.system, full.structuredContent.system);
  const invalid = (await call(env, 'a2z_operating_report', { section: 'payroll' })).result;
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /section must be one of/);
  assert.equal((await call(env, 'a2z_operating_report', { summary: 'yes' })).result.isError, true);
});

test('tool telemetry counts outcomes and latency buckets and never logs arguments', async t => {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(String(line)));
  const on = { MCP_TOOL_LOGS: 'on' };
  recordTool('fixture_tool', 'ok', 5, on);
  recordTool('fixture_tool', 'error', 60, on);
  recordTool('fixture_tool', 'timeout', 6000, on);
  recordTool('fixture_quiet', 'ok', 1, {});
  const stats = mcpTelemetry().tools.fixture_tool;
  assert.deepEqual({ calls: stats.calls, errors: stats.errors, timeouts: stats.timeouts }, { calls: 3, errors: 2, timeouts: 1 });
  assert.deepEqual(stats.buckets, [1, 0, 1, 0, 0, 0, 1]);
  assert.equal(stats.averageMs, 2022);
  assert.equal(stats.maxMs, 6000);
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0]), { event: 'mcp_tool', tool: 'fixture_tool', outcome: 'ok', durationMs: 5 });

  lines.length = 0;
  const marker = 'private-client-name-7731';
  await call({ MCP_KEY: key, DATA_MODE: 'sample', MCP_TOOL_LOGS: 'on' }, 'a2z_operating_report', { section: 'funnel', from: marker });
  assert.ok(lines.some(line => line.includes('"event":"mcp_call"')));
  assert.ok(lines.some(line => line.includes('"event":"mcp_tool"')));
  assert.equal(lines.some(line => line.includes(marker) || line.includes(key)), false);
});

test('argument validation rejects unknown, mistyped, out-of-range and oversized values', () => {
  const schema = { type: 'object', required: ['id'], additionalProperties: false, properties: {
    id: { type: 'string', maxLength: 8, pattern: '^[a-z]+$' }, limit: { type: 'integer', minimum: 1, maximum: 25 }, flag: { type: 'boolean' } } };
  assert.doesNotThrow(() => validateArguments(schema, { id: 'abc', limit: 25, flag: false }));
  for (const args of [null, [], {}, { id: 'abc', extra: 1 }, { id: 3 }, { id: 'ABC' }, { id: 'abcdefghi' },
    { id: 'abc', limit: 0 }, { id: 'abc', limit: 2.5 }, { id: 'abc', flag: 'true' }]) {
    assert.throws(() => validateArguments(schema, args), RangeError, JSON.stringify(args));
  }
  // Core tools enforce their own bounds; only the envelope and required keys are checked here.
  assert.doesNotThrow(() => validateArguments(schema, { id: 3, extra: 1 }, true));
  for (const key of ['__proto__', 'constructor', 'toString']) {
    assert.throws(() => validateArguments(schema, JSON.parse('{"id":"abc","' + key + '":1}')), /Unknown argument/);
  }
  assert.doesNotThrow(() => validateArguments({ properties: { note: { type: 'string' } } }, { note: 'x'.repeat(16000) }));
  assert.throws(() => validateArguments({ properties: { note: { type: 'string' } } }, { note: 'x'.repeat(16001) }), RangeError);
});

test('readiness fails closed when a dependency is unavailable and rejects writes', async () => {
  const env = { MCP_KEY: key, DATA_MODE: 'live' };
  const openStore = async () => { throw new Error('store offline'); };
  const failed = await ready(new Request(origin + '/ready'), { env, openStore });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { status: 'unavailable' });
  assert.equal((await ready(new Request(origin + '/ready', { method: 'HEAD' }), { env, openStore })).status, 503);
  assert.equal((await ready(new Request(origin + '/ready', { method: 'POST' }), { env, openStore })).status, 405);
  assert.equal((await ready(new Request(origin + '/ready'), { env: { DATA_MODE: 'sample', MCP_KEY: 'short' } })).status, 503);
});


test('readiness rejects enabled voice with an unrecognized public origin', async () => {
  const env = { MCP_KEY: key, DATA_MODE: 'live', VOICE_ENABLED: '1', VOICE_ORIGIN: 'https://unrelated.example' };
  assert.equal((await ready(new Request(origin + '/ready'), { env })).status, 503);
});
