import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('memory alerts after three threshold breaches and sends one recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'a2z-mem-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'pings');
  const meminfo = join(dir, 'meminfo');
  await writeFile(join(dir, 'curl'), '#!/bin/sh\ncase "$*" in *127.0.0.1*) printf 200 ;; *) echo "$*" >> "$A2Z_TEST_PINGS" ;; esac\n', { mode: 0o755 });
  await writeFile(join(dir, 'docker'), '#!/bin/sh\necho "a2z-mcp 410MiB"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: dir + ':' + process.env.PATH, A2Z_TEST_PINGS: log,
    MEMINFO_PATH: meminfo, MEM_ALERT_STATE_DIR: dir, HC_PING_URL: 'https://hc-ping.com/fixture' };
  const run = () => promisify(execFile)('bash', ['deploy/healthcheck-ping.sh'], { env });
  await writeFile(meminfo, 'MemTotal: 1000 kB\nMemAvailable: 150 kB\nSwapTotal: 200 kB\nSwapFree: 175 kB\n');
  await run();
  await run();
  assert.doesNotMatch(await readFile(log, 'utf8'), /\/fail/);
  await run();
  await run();
  assert.equal((await readFile(log, 'utf8')).match(/\/fail/g).length, 1);
  assert.match(await readFile(log, 'utf8'), /85%, swap used 25 KiB\na2z-mcp 410MiB/);
  await writeFile(meminfo, 'MemTotal: 1000 kB\nMemAvailable: 350 kB\n');
  await run();
  await run();
  assert.equal((await readFile(log, 'utf8')).match(/recovered to 65%/g).length, 1);
});
