// Local fixture benchmark. Never opens a network connection or reads user records.
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as current from '../netlify/functions/lib/jarvis-memory.mjs';

export async function benchmarkMemory(module, iterations = 500) {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10000) throw new RangeError('Use 1 to 10000 iterations.');
  const raw = module.memoryAdapter();
  let reads = 0, writes = 0;
  const store = { ...raw,
    getWithMetadata(...args) { reads++; return raw.getWithMetadata(...args); },
    setJSON(...args) { writes++; return raw.setJSON(...args); },
  };
  const memory = module.createMemory(store, 'benchmark-user');
  const cpu = process.cpuUsage(), start = performance.now(), rssStart = process.memoryUsage().rss;
  for (let i = 0; i < iterations; i++) {
    await memory.getMemory('main');
    await memory.getBots();
    await memory.listThreads('main');
  }
  const usage = process.cpuUsage(cpu);
  return { iterations, reads, writes, elapsedMs: Math.round(performance.now() - start),
    cpuMs: Math.round((usage.user + usage.system) / 1000), rssStartBytes: rssStart, rssEndBytes: process.memoryUsage().rss };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [count = '500', baseline] = process.argv.slice(2);
  const results = {};
  if (baseline) results.baseline = await benchmarkMemory(await import(pathToFileURL(resolve(baseline)).href), Number(count));
  results.current = await benchmarkMemory(current, Number(count));
  console.log(JSON.stringify({ results, scope: 'In-memory fixture only. No network or production measurements.' }, null, 2));
}
