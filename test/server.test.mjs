import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const token = 'server-test-token-0123456789';
async function start(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'a2z-server-'));
  const port = 18000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], {
    env: { PATH: process.env.PATH, DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', DATA_MODE: 'sample', SCHEDULER: 'off', MCP_AUTH_TOKEN: token, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  for (let i = 0; i < 150 && !/A2Z MCP server on port/.test(output); i++) {
    if (child.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  return { base: 'http://127.0.0.1:' + port, child, exited, output: () => output, stop: () => { child.kill('SIGTERM'); rmSync(dir, { recursive: true, force: true }); } };
}
const rpc = (base, body, headers = {}, path = '/mcp') => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });

test('server refuses to start without a 16+ character MCP_AUTH_TOKEN', async () => {
  const server = await start({ MCP_AUTH_TOKEN: 'short' });
  assert.equal(await server.exited, 1);
  assert.match(server.output(), /MCP_AUTH_TOKEN/);
  server.stop();
});

test('server: /health, bearer auth on /mcp, Streamable HTTP JSON responses, no token in logs', async t => {
  const server = await start();
  t.after(server.stop);
  const health = await fetch(server.base + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');
  assert.equal((await rpc(server.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  assert.equal((await rpc(server.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: 'Bearer wrong-token-0123456789' })).status, 401);
  const auth = { authorization: 'Bearer ' + token };
  const init = await (await rpc(server.base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, auth)).json();
  assert.equal(init.result.serverInfo.name, 'a2z-mcp');
  assert.equal((await rpc(server.base, { jsonrpc: '2.0', method: 'notifications/initialized' }, auth)).status, 202);
  const list = await (await rpc(server.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, auth)).json();
  assert.deepEqual(list.result.tools.map(tool => tool.name), ['a2z_operating_report', 'metric_history', 'whoami', 'memory_search', 'memory_add', 'memory_remove', 'memory_list', 'person_settings_get', 'person_settings_save']);
  assert.equal((await rpc(server.base, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, {}, '/mcp/' + token)).status, 401, 'URL token is off by default');
  assert.equal((await fetch(server.base + '/')).status, 401);
  assert.ok(!server.output().includes(token));
});

test('server: optional URL token form when MCP_URL_TOKEN=on', async t => {
  const server = await start({ MCP_URL_TOKEN: 'on' });
  t.after(server.stop);
  const list = await rpc(server.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, {}, '/mcp/' + token);
  assert.equal(list.status, 200);
  assert.equal((await rpc(server.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, {}, '/mcp/wrong-token-0123456789')).status, 401);
  for (let i = 0; i < 30; i++) await rpc(server.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, {}, '/mcp/wrong-token-number-' + i);
  assert.equal((await rpc(server.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, {}, '/mcp/' + token)).status, 429, 'key guessing in the address is limited too');
  await new Promise(r => setTimeout(r, 100));
  assert.ok(!server.output().includes(token), 'token URLs are masked in logs');
  assert.match(server.output(), /\/mcp\/\*\*\*/);
});


test('dashboard login issues a secure session and protects the dashboard and API', async t => {
  const key = 'dashboard-test-key-0123456789';
  const server = await start({ DASHBOARD_KEY: key });
  t.after(server.stop);
  const proxy = { 'x-forwarded-proto': 'https' };
  const origin = server.base.replace('http:', 'https:');
  assert.equal((await fetch(server.base + '/api/metrics', { headers: proxy })).status, 401);
  const form = { method: 'POST', redirect: 'manual', body: new URLSearchParams({ key }) };
  const crossSite = await fetch(server.base + '/login', {
    ...form, headers: { ...proxy, origin: 'null', 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);
  const response = await fetch(server.base + '/login', {
    ...form, headers: { ...proxy, origin: 'null', 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /Path=\/; Secure; HttpOnly; SameSite=Lax/);
  assert.ok(!cookie.includes(key));
  const headers = { ...proxy, cookie: cookie.split(';')[0] };
  assert.equal((await fetch(server.base + '/', { headers })).status, 200);
  assert.equal((await fetch(server.base + '/api/metrics', { headers })).status, 200);
  assert.equal((await fetch(server.base + '/api/alerts', { method: 'POST', headers: { ...headers, origin: 'https://different.example' } })).status, 403);
});

test('private server: stay signed in lasts 30 days, sign out ends it, and the app files load without a sign-in', async t => {
  const key = 'dashboard-test-key-0123456789';
  const server = await start({ DASHBOARD_KEY: key });
  t.after(server.stop);
  const headers = { 'x-forwarded-proto': 'https', origin: server.base.replace('http:', 'https:') };
  const login = body => fetch(server.base + '/login', { method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(body) });
  assert.match((await login({ key })).headers.get('set-cookie'), /Max-Age=28800;/);
  assert.match((await login({ key, remember: '1' })).headers.get('set-cookie'), /Max-Age=2592000;/);
  assert.equal((await login({ key: 'wrong', remember: '1' })).status, 401);
  const out = await fetch(server.base + '/logout', { method: 'POST', headers });
  assert.equal(out.status, 204);
  assert.match(out.headers.get('set-cookie'), /^__Host-a2z-session=; Max-Age=0;/);
  assert.equal((await fetch(server.base + '/logout', { method: 'POST', headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  const manifest = await fetch(server.base + '/app.webmanifest', { headers });
  assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
  for (const icon of (await manifest.json()).icons) assert.equal((await fetch(server.base + icon.src, { headers })).headers.get('content-type'), 'image/png');
});

test('mail WebSocket requires a same-origin dashboard session and delivers a snapshot', async t => {
  const { WebSocket } = await import('ws');
  const key = 'dashboard-test-key-0123456789';
  const server = await start({ DASHBOARD_KEY: key });
  t.after(server.stop);
  const origin = server.base.replace('http:', 'https:');
  const url = server.base.replace('http:', 'ws:') + '/live';
  const headers = { 'x-forwarded-proto': 'https', origin };
  const anonymous = new WebSocket(url, { headers });
  await new Promise((resolve, reject) => {
    anonymous.once('error', error => {
      try { assert.match(error.message, /401/); resolve(); } catch (failure) { reject(failure); }
    });
    anonymous.once('open', () => { anonymous.close(); reject(new Error('Anonymous socket accepted')); });
  });
  const login = await fetch(server.base + '/login', {
    method: 'POST', redirect: 'manual', headers, body: new URLSearchParams({ key }),
  });
  const socket = new WebSocket(url, { headers: { ...headers, cookie: login.headers.get('set-cookie').split(';')[0] } });
  t.after(() => socket.terminate());
  const event = await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('message', data => resolve(JSON.parse(data)));
  });
  assert.equal(event.type, 'mail');
  assert.equal(event.mail.stats.unreadIncoming, 6);
});

test('VM voice starts on private Tailscale HTTPS and accepts audio-sized requests', async t => {
  const { request } = await import('node:http');
  const key = 'dashboard-test-key-0123456789';
  const server = await start({
    DASHBOARD_KEY: key, VOICE_ENABLED: '1', VOICE_ORIGIN: 'https://ops.example.ts.net', GROQ_API_KEY: 'test-only',
    VOICE_APPROVED_REASONING: 'groq', VOICE_GROQ_STT_APPROVED: '1',
  });
  t.after(server.stop);
  const host = 'ops.example.ts.net';
  async function post(path, data, headers = {}) {
    const body = JSON.stringify(data);
    return new Promise((resolve, reject) => {
      const req = request(server.base + path, { method: 'POST', headers: {
        host, origin: 'https://' + host, 'x-forwarded-proto': 'https',
        'x-a2z-key': key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers,
      } }, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const publicOrigin = { host: 'public.trycloudflare.com', origin: 'https://public.trycloudflare.com' };
  assert.equal((await post('/api/voice', { action: 'start' }, publicOrigin)).status, 403);
  const handoff = await post('/api/voice', { action: 'launch' }, publicOrigin);
  assert.equal(handoff.status, 200);
  const url = new URL(handoff.body.url);
  assert.equal(url.origin, 'https://' + host);
  const launch = new URLSearchParams(url.hash.slice(1)).get('launch');
  const session = await post('/api/voice', { action: 'start', launch }, { 'x-a2z-key': '' });
  assert.equal(session.status, 200);
  assert.deepEqual(session.body.stt, ['groq']);
  const result = await post('/api/ask', {
    action: 'turn', id: '105834cc-213b-49a3-ae8a-b071cb7b7728', history: [],
    audio: 'A'.repeat(100000),
  }, { 'x-a2z-voice': session.body.token });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /PCM audio/);
});

test('server serves every module the dashboard imports', async t => {
  const { readdir, readFile } = await import('node:fs/promises');
  const key = 'dashboard-key-0123456789abcdef';
  const server = await start({ DASHBOARD_KEY: key });
  t.after(() => server.stop());
  const names = new Set();
  for (const file of (await readdir('public')).filter(name => /\.m?js$/.test(name) && name !== 'city3d.js')) {
    for (const match of (await readFile('public/' + file, 'utf8')).matchAll(/from '\.\/([\w.-]+)'/g)) names.add(match[1]);
  }
  assert.ok(names.has('estimating-booking.mjs'));
  for (const name of names) assert.equal((await fetch(server.base + '/' + name, { headers: { 'x-a2z-key': key } })).status, 200, name);
  assert.equal((await fetch(server.base + '/../package.json', { headers: { 'x-a2z-key': key } })).status, 404);
});

test('admin sign-in page assets load without sign-in and carry no inline styles or tokens', async t => {
  const server = await start();
  t.after(server.stop);
  for (const file of ['/admin-link.html', '/admin-link.mjs', '/admin-link.css']) {
    assert.equal((await fetch(server.base + file)).status, 200, file);
  }
  const html = await (await fetch(server.base + '/admin-link.html')).text();
  assert.doesNotMatch(html, /\sstyle=|<style/i, 'the CSP only allows stylesheet files');
  assert.match(html, /<h1[^>]*>/);
  const script = await (await fetch(server.base + '/admin-link.mjs')).text();
  assert.doesNotMatch(script, /console\.|innerHTML|localStorage|sessionStorage/, 'the link token must not reach logs, markup or storage');
});

test('voice page assets load without sign-in while app files and the dashboard stay protected', async t => {
  const server = await start();
  t.after(server.stop);
  for (const file of ['/voice.html', '/voice.js', '/voice-launch.js', '/voice-browser.mjs', '/voice-chunks.mjs', '/voice-tailnet.mjs', '/voice-switch.mjs', '/voice-endpoint.mjs', '/voice-noise.mjs', '/call-page.mjs', '/kokoro-tts.mjs', '/kokoro-worker.mjs', '/voice.css', '/styles.css']) {
    const response = await fetch(server.base + file);
    assert.equal(response.status, 200, file);
    const isolated = ['/voice.html', '/kokoro-worker.mjs'].includes(file);
    assert.equal(response.headers.get('cross-origin-opener-policy'), isolated ? 'same-origin' : null, file);
    assert.equal(response.headers.get('cross-origin-embedder-policy'), isolated ? 'credentialless' : null, file);
    assert.equal(/script-src 'self' blob:/.test(response.headers.get('content-security-policy')), isolated, file);
  }
  for (const file of ['/app.js', '/intel.mjs', '/api/metrics']) {
    assert.equal((await fetch(server.base + file)).status, 401, file);
  }
});

test('VM readiness and managed MCP person keys follow the shared user admin route', async t => {
  const key = 'user-admin-fixture-key-0123456789';
  // A2Z_LEGACY_SHARED_KEY lets the fixture manage users with the dashboard key; production uses a named admin sign-in.
  const server = await start({ DASHBOARD_KEY: key, A2Z_LEGACY_SHARED_KEY: '1' });
  t.after(server.stop);
  assert.equal((await fetch(server.base + '/ready')).status, 200);
  const uid = 'u_abcdefghij';
  const user = { name: 'Fixture', slackUserId: 'U123', ghlUserId: 'ghl123', active: true, roles: [] };
  const admin = { u_adminadmin: { name: 'Admin', active: true, roles: ['admin'] } };
  const post = (path, body) => fetch(server.base + path, { method: 'POST', headers: {
    'x-a2z-key': key, 'content-type': 'application/json', origin: server.base }, body: JSON.stringify(body) });
  assert.equal((await post('/api/behavior', { key: 'users', expectedVersion: 0, value: { ...admin, [uid]: user } })).status, 200);
  const issued = await (await post('/api/keys', { action: 'create', uid, roles: ['viewer'] })).json();
  assert.match(issued.key, /^a2z_/);
  const auth = { authorization: 'Bearer ' + issued.key };
  const list = await rpc(server.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth);
  assert.equal(list.status, 200);
  assert.ok((await list.json()).result.tools.some(item => item.name === 'a2z_operating_report'));
  assert.equal((await post('/api/behavior', { key: 'users', expectedVersion: 1, value: { ...admin, [uid]: { ...user, active: false } } })).status, 200);
  assert.equal((await rpc(server.base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, auth)).status, 401);
  assert.ok(!server.output().includes(issued.key));
});

test('the HighLevel page shell loads without sign-in only when HighLevel sign-in is set up; data stays protected', async t => {
  const server = await start({ GHL_APP_SHARED_SECRET: 'fixture-shared-secret', GHL_SESSION_SECRET: 'fixture-session-secret-0123456789abcdef', DASHBOARD_KEY: 'dashboard-test-key-0123456789' });
  t.after(server.stop);
  const page = await fetch(server.base + '/?highlevel=1');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self' https:\/\/a2zmcpv1\.netlify\.app https:\/\/app\.gohighlevel\.com https:\/\/app\.leadconnectorhq\.com/);
  assert.equal((await fetch(server.base + '/app.js')).status, 200);
  for (const file of ['/', '/index.html', '/api/metrics', '/api/jose-review', '/server/index.mjs']) assert.equal((await fetch(server.base + file)).status, 401, file);
  assert.equal((await fetch(server.base + '/api/metrics', { headers: { 'x-a2z-session': 'cookie', cookie: '__Host-a2z-ghl=x.y' } })).status, 401);
});

test('server: the Donut release route checks its own bearer key, and never accepts one in the address', async t => {
  const owner = 'c0ffee00'.repeat(4);
  const server = await start({ DONUT_KEY: owner });
  t.after(server.stop);
  const path = '/api/donut/release';
  assert.equal((await fetch(server.base + path)).status, 401);
  assert.equal((await fetch(server.base + path + '?key=' + owner)).status, 401);
  assert.equal((await fetch(server.base + path, { headers: { authorization: 'Bearer ' + token } })).status, 401, 'the shared MCP key names no person');
  const listed = await fetch(server.base + path, { headers: { authorization: 'Bearer ' + owner } });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { releases: [] });
  const large = await fetch(server.base + path + '?sha256=' + 'a'.repeat(64) + '&part=0', { method: 'PUT', headers: { authorization: 'Bearer ' + owner }, body: Buffer.alloc(4_000_001) });
  assert.equal(large.status, 413);
  assert.doesNotMatch(server.output(), new RegExp(owner));
});

test('server: the Connect Slack page opens without a sign-in and says when it is not set up; linking by hand still needs one', async t => {
  const server = await start();
  t.after(server.stop);
  const page = await fetch(server.base + '/connect-slack');
  assert.equal(page.status, 503);
  assert.match(await page.text(), /not set up/);
  assert.equal((await fetch(server.base + '/admin-link.css')).status, 200);
  assert.equal((await fetch(server.base + '/api/slack-link')).status, 401);
});

test('private server: a wrong key gets a clear page, and the sign-in helper loads without a sign-in', async t => {
  const server = await start({ DASHBOARD_KEY: 'dashboard-test-key-0123456789' });
  t.after(server.stop);
  const headers = { 'x-forwarded-proto': 'https', origin: server.base.replace('http:', 'https:') };
  const bad = await fetch(server.base + '/login', { method: 'POST', redirect: 'manual', headers, body: new URLSearchParams({ key: 'wrong' }) });
  assert.equal(bad.status, 401);
  assert.match(await bad.text(), /role="alert">That key did not work/);
  assert.equal((await fetch(server.base + '/login.mjs', { headers })).status, 200);
  const page = await fetch(server.base + '/', { headers });
  assert.equal(page.status, 401);
  assert.match(await page.text(), /Your A2Z key/);
});
