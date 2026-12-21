// Default: credential-free local sample. --live uses an explicitly configured, read-only MCP endpoint.
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import mcp from '../netlify/functions/mcp.mjs';

const live = process.argv.includes('--live');
const token = live ? process.env.MCP_BENCHMARK_TOKEN : 'benchmark-' + randomBytes(16).toString('hex');
const url = new URL(live ? process.env.MCP_BENCHMARK_URL : 'https://sample.invalid/mcp');
if (!token || token.length < 16 || (live && url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname))) throw new Error('Configure MCP_BENCHMARK_URL and a read-only MCP_BENCHMARK_TOKEN.');
if (live && (url.username || url.password || url.hash || url.search || url.pathname !== '/mcp')) throw new Error('Use the /mcp endpoint and send the credential in the authorization header.');
const env = { MCP_KEY: token, DATA_MODE: 'sample', METRIC_HISTORY: 'off', MCP_TOOL_LOGS: 'off' };
const call = async (method, params) => {
  const request = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000) });
  const response = live ? await fetch(request, { redirect: 'error' }) : await mcp(request, { env });
  const data = await response.json();
  if (!response.ok || data.error || data.result?.isError) throw new Error('Tool request failed (HTTP ' + response.status + ').');
  return data.result;
};
const available = new Set((await call('tools/list', {})).tools.map(tool => tool.name));
const workload = [{ name: 'a2z_operating_report', arguments: { preset: 'mtd', summary: true } }];
if (available.has('core_jobs_search')) workload.push({ name: 'core_jobs_search', arguments: { limit: 5 } });
const rows = [];
for (const tool of workload) {
  for (const concurrency of [1, 2, 4]) {
    const timings = [];
    let failures = 0;
    for (let round = 0; round < 3; round++) {
      await Promise.all(Array.from({ length: concurrency }, async () => {
        const start = performance.now();
        try { await call('tools/call', tool); timings.push(performance.now() - start); } catch { failures++; }
      }));
    }
    timings.sort((a, b) => a - b);
    const percentile = p => timings.length ? Math.round(timings[Math.ceil(timings.length * p) - 1] * 10) / 10 : null;
    rows.push({ tool: tool.name, concurrency, success: timings.length, failures, p50Ms: percentile(.5), p95Ms: percentile(.95) });
  }
}
console.log(live ? 'Endpoint benchmark (read-only tool calls)' : 'Local sample benchmark (no network)');
console.table(rows);
if (rows.some(row => row.failures)) process.exitCode = 1;
