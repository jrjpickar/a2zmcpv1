// Local-only benchmark. The SQL adapter returns synthetic rows and never opens a connection.
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { syncHealth } from '../netlify/functions/lib/core-store.mjs';

export const fixtureNow = new Date('2026-12-28T12:00:00Z');
const sources = ['ghl', 'dispatch', 'twilio', 'ledger'];
const minute = 60_000;

export function syncFixtures() {
  const row = (source, ageMinutes, status = 'ok', failures = 0) => ({
    source, last_run_at: fixtureNow.toISOString(),
    last_success_at: new Date(fixtureNow.getTime() - ageMinutes * minute).toISOString(),
    last_status: status, last_error: null, consecutive_failures: failures, last_counts: {},
  });
  const healthy = sources.map(source => row(source, 30));
  return {
    healthy,
    stale: healthy.map(r => r.source === 'dispatch' ? row(r.source, 91) : { ...r }),
    failed: healthy.map(r => r.source === 'ghl' ? row(r.source, 30, 'error', 1) : { ...r }),
    missing: healthy.filter(r => r.source !== 'ledger').map(r => ({ ...r })),
    future: healthy.map(r => r.source === 'twilio' ? row(r.source, -1) : { ...r }),
  };
}

// Match the read-only transaction interface used by core-store without a database.
export function fixtureSql(rows) {
  const tx = (strings, ...values) => {
    const query = strings.join('$');
    if (/^\s*set local statement_timeout\s*=\s*8000\s*$/i.test(query)) return Promise.resolve([]);
    if (!values.length && /^\s*select\b[\s\S]*\bfrom core_api\.sync_health\b[\s\S]*\blimit 50\s*$/i.test(query)) {
      return Promise.resolve(rows.map(row => ({ ...row })));
    }
    throw new Error('Unexpected fixture query');
  };
  return { async begin(mode, fn) {
    if (mode !== 'read only') throw new Error('Fixture requires a read-only transaction');
    return fn(tx);
  } };
}

export async function runBenchmark(iterations = 1000) {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10000) {
    throw new RangeError('Iterations must be an integer from 1 to 10000');
  }
  const fixtures = syncFixtures();
  const checks = {};
  for (const [name, rows] of Object.entries(fixtures)) {
    const result = await syncHealth(fixtureSql(rows), {}, fixtureNow);
    checks[name] = { healthy: result.healthy, missingSources: result.missingSources, staleSources: result.staleSources };
  }
  const sql = fixtureSql(fixtures.healthy);
  // Warm up the same path before collecting measurements.
  for (let i = 0; i < 50; i++) await syncHealth(sql, {}, fixtureNow);
  const cpuStart = process.cpuUsage();
  const memoryStart = process.memoryUsage();
  const start = performance.now();
  const timings = [];
  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    const result = await syncHealth(sql, {}, fixtureNow);
    if (!result.healthy) throw new Error('Unexpected fixture health result');
    timings.push(performance.now() - t);
  }
  const elapsedMs = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  const memoryEnd = process.memoryUsage();
  timings.sort((a, b) => a - b);
  const round = value => Math.round(value * 1000) / 1000;
  const percentile = p => round(timings[Math.ceil(timings.length * p) - 1]);
  return {
    mode: 'synthetic local SQL adapter',
    fixtureTime: fixtureNow.toISOString(),
    checks,
    measurements: {
      iterations, warmupIterations: 50, elapsedMs: round(elapsedMs),
      p50Ms: percentile(.5), p95Ms: percentile(.95),
      cpuUserMs: round(cpu.user / 1000), cpuSystemMs: round(cpu.system / 1000),
      rssStartBytes: memoryStart.rss, rssEndBytes: memoryEnd.rss,
      heapUsedStartBytes: memoryStart.heapUsed, heapUsedEndBytes: memoryEnd.heapUsed,
      processMaxRssKiB: process.resourceUsage().maxRSS,
    },
    limitations: 'Measures local JavaScript and fixture adapter overhead only. No database, network, host resources, or actual sync freshness are measured. Timing and memory vary by runtime and host.',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !/^\d+$/.test(args[0]))) throw new Error('Usage: node scripts/benchmark-sync-fixtures.mjs [iterations]');
  console.log(JSON.stringify(await runBenchmark(args.length ? Number(args[0]) : 1000), null, 2));
}
