// Synthetic transport benchmark. Does not call speech providers or the network.
import { performance } from 'node:perf_hooks';
import { createPrivateVoiceFailover } from '../netlify/functions/lib/voice/private-failover.mjs';

const rounds = 50, secret = 'synthetic-benchmark-credential-only';
let now = 1000, primaryReady = false, primary = 0, backup = 0;
const wav = Buffer.alloc(44);
wav.write('RIFF'); wav.write('WAVE', 8);
const fetchImpl = async (url, init) => {
  const u = new URL(url), first = u.port === '1111';
  if (u.pathname === '/v1/health') return Response.json({ ready: !first || primaryReady });
  if (first) primary++; else backup++;
  return u.pathname === '/v1/stt' ? Response.json({ text: 'Synthetic sample' }) :
    new Response(wav, { headers: { 'content-type': 'audio/wav' } });
};
const controller = createPrivateVoiceFailover({ enabled: true, now: () => now, cooldownMs: 100,
  workers: [1111, 2222].map(port => ({ id: 'worker-' + port, origin: 'http://127.0.0.1:' + port, secret, fetchImpl })),
  authorize: m => ({ allowed: true, orgId: m.orgId, deviceId: m.deviceId, dataClass: 'a2z' }) });
const latency = { failover: [], failback: [] }, cpu = process.cpuUsage(), memoryBefore = process.memoryUsage().rss;
for (let n = 0; n < rounds; n++) {
  for (const [kind, ready] of [['failover', false], ['failback', true]]) {
    primaryReady = ready; now += 101;
    const t = performance.now();
    await controller.transcribe({ id: 'sample-' + n + '-' + kind, orgId: 'a2z', deviceId: 'test-device', dataClass: 'a2z', wav });
    latency[kind].push(performance.now() - t);
  }
}
const stats = xs => {
  xs.sort((a, b) => a - b);
  return { p50Ms: +xs[Math.floor(xs.length * .5)].toFixed(3), p95Ms: +xs[Math.floor(xs.length * .95)].toFixed(3) };
};
const used = process.cpuUsage(cpu);
console.log(JSON.stringify({ kind: 'synthetic-in-memory-transport', rounds, primary, backup,
  failover: stats(latency.failover), failback: stats(latency.failback), cpuMs: (used.user + used.system) / 1000,
  rssBeforeBytes: memoryBefore, rssAfterBytes: process.memoryUsage().rss, externalInferenceCalls: 0 }, null, 2));
if (primary !== rounds || backup !== rounds) process.exitCode = 1;
