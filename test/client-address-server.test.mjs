import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('login rate limits use validated client addresses only for trusted peers', { timeout: 30000 }, async t => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), 'a2z-client-address-'));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], {
    env: { PATH: process.env.PATH, DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', DATA_MODE: 'sample',
      SCHEDULER: 'off', MCP_AUTH_TOKEN: 'fixture-mcp-token-0123456789', DASHBOARD_KEY: 'fixture-dashboard-key-0123456789',
      A2Z_TRUSTED_PROXY_IPS: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill('SIGTERM'); await exited; rmSync(dir, { recursive: true, force: true }); });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  for (let i = 0; i < 150 && !output.includes('A2Z MCP server on port') && child.exitCode === null; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.match(output, /A2Z MCP server on port/);
  const base = 'http://127.0.0.1:' + port;
  const login = ip => fetch(base + '/login', {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ key: 'incorrect' }),
    headers: { 'x-forwarded-proto': 'https', origin: base.replace('http:', 'https:'), 'cf-connecting-ip': ip },
  });
  for (let i = 0; i < 20; i++) assert.equal((await login('203.0.113.1')).status, 401);
  assert.equal((await login('203.0.113.1')).status, 429);
  assert.equal((await login('203.0.113.2')).status, 401);
  assert.equal((await login('203.0.113.2, 203.0.113.3')).status, 401);
});
