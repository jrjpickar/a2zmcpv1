import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureNow, fixtureSql, runBenchmark, syncFixtures } from '../scripts/benchmark-sync-fixtures.mjs';
import { syncHealth } from '../netlify/functions/lib/core-store.mjs';

test('synthetic sync freshness scenarios use read-only fixture queries', async () => {
  const fixtures = syncFixtures();
  const check = rows => syncHealth(fixtureSql(rows), {}, fixtureNow);
  assert.equal((await check(fixtures.healthy)).healthy, true);
  assert.deepEqual((await check(fixtures.stale)).staleSources, ['dispatch']);
  assert.equal((await check(fixtures.failed)).healthy, false);
  assert.deepEqual((await check(fixtures.missing)).missingSources, ['ledger']);
  assert.deepEqual((await check(fixtures.future)).staleSources, ['twilio']);
  await assert.rejects(fixtureSql([]).begin('read write', () => []), /read-only/);
});

test('benchmark reports bounded measurements and rejects invalid iteration counts', async () => {
  const result = await runBenchmark(5);
  assert.equal(result.measurements.iterations, 5);
  assert.ok(result.measurements.p95Ms >= result.measurements.p50Ms);
  assert.match(result.limitations, /No database, network/);
  for (const n of [0, -1, 1.5, 10001]) await assert.rejects(runBenchmark(n), RangeError);
});
