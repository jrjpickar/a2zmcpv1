// Local, no network. Runs the real MCP report call (what askVoice() times as mcpMs) against stubbed sources with the
// cold timings seen on the VM, on a fake clock. Usage: node scripts/report-latency-sim.mjs [--no-warmer]
// mcpMs = real CPU time of the call + fake time spent waiting on sources.
import { mock } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { makeWorld } from '../test/support/report-world.mjs';

const dir = await mkdtemp(join(tmpdir(), 'a2z-sim-'));
const noWarmer = process.argv.includes('--no-warmer');
const world = makeWorld('sim', { MCP_KEY: 'sim-key-sim-key-sim-key', MCP_TOOL_LOGS: 'off', A2Z_STORE_DIR: dir, DATA_DIR: dir });
const { env } = world;
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-16T12:00:00Z') });
globalThis.fetch = world.fetchStub;
const { default: mcp } = await import('../netlify/functions/mcp.mjs');
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };
const advance = async ms => { for (let d = 0; d < ms; d += 1000) { mock.timers.tick(Math.min(1000, ms - d)); await flush(); } };

let warmer = () => {};
if (!noWarmer && existsSync(new URL('../netlify/functions/lib/report-warmer.mjs', import.meta.url))) {
  const { startReportWarmer } = await import('../netlify/functions/lib/report-warmer.mjs');
  warmer = startReportWarmer(env);
} else if (!noWarmer) console.log('(no warmer in this tree)');

async function turn() {
  const started = performance.now(), fake = Date.now();
  let done = false;
  const request = new Request('http://a2z.internal/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + env.MCP_KEY },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a2z_operating_report', arguments: { preset: 'mtd' } } }) });
  const call = mcp(request, { env }).then(r => r.json()).finally(() => { done = true; });
  await flush();
  while (!done) { mock.timers.tick(100); await flush(); } // a blocked call only finishes as fake time passes
  const result = (await call).result?.structuredContent;
  if (!result) throw new Error('no report');
  // The flush loop itself costs a few ms of real time; it is part of the figure, so the number is an upper bound.
  return Math.round(performance.now() - started + (Date.now() - fake));
}
const row = (label, ms) => console.log(label.padEnd(26), String(ms).padStart(6) + ' ms', ms < 500 ? 'ok' : 'OVER 500');

await advance(10_000); // boot: first warm read
const first = await turn();
if (noWarmer) row('first turn (cold)', first);
for (const [label, gap] of [['30 s', 30e3], ['2 min', 120e3], ['5 min', 300e3], ['11 min', 660e3], ['30 min', 1800e3]]) {
  await advance(gap);
  row('gap ' + label, await turn());
}
mock.timers.setTime(Date.parse('2026-11-16T07:59:00Z'));
await advance(125_000); // crosses 00:00 Pacific, now 00:01:05
row('across Pacific midnight', await turn());
const samples = [];
for (let i = 0; i < 20; i++) samples.push(await turn());
samples.sort((a, b) => a - b);
console.log('cached call p50 ' + samples[10] + ' ms, max ' + samples.at(-1) + ' ms (20 calls, same read)');
warmer();
process.exit(0);
