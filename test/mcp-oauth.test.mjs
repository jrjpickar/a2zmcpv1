// Chat app sign-in (oauth.mjs) and the Jose-only address /mcp/jose.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import oauth from '../netlify/functions/oauth.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import mcpJose from '../netlify/functions/mcp-jose.mjs';
import { clearWrongKeys } from '../netlify/functions/lib/auth-limit.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { exchange, redirectAllowed } from '../netlify/functions/lib/oauth.mjs';
import { clearUsersCache, loadDirectory } from '../netlify/functions/lib/users.mjs';
import { createKey, revokeKey } from '../netlify/functions/lib/user-keys.mjs';

const base = 'https://ops.example', GPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const USERS = [{ uid: 'u_bbbbbbbbbb', name: 'Dana Sample', ghlUserId: 'g-dana', slackUserId: 'U0DANA', deskAdmin: false, roles: [], active: true }];
const verifier = randomBytes(32).toString('base64url'), codeChallenge = createHash('sha256').update(verifier).digest('base64url');

async function setup(roles = ['estimator']) {
  clearUsersCache(); clearWrongKeys();
  const store = memoryAdapter(), openStore = async () => store;
  const env = { MCP_KEY: 'main-mcp-key-at-least-sixteen', DATA_MODE: 'sample', A2Z_USERS: JSON.stringify(USERS), EDGE_URL: 'https://edge.example', EDGE_KEY: 'edge-key' };
  const made = await createKey(store, { uid: 'u_bbbbbbbbbb', roles }, { directory: await loadDirectory({ env, openStore }), env });
  const call = (path, init) => oauth(new Request(base + path, init), { env, openStore });
  const post = (path, values) => call(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-nf-client-connection-ip': '10.0.0.9' }, body: new URLSearchParams(values) });
  const client = await (await call('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [GPT] }) })).json();
  const request = { response_type: 'code', client_id: client.client_id, redirect_uri: GPT, code_challenge: codeChallenge, code_challenge_method: 'S256', state: 's1', resource: base + '/mcp/jose', scope: 'a2z' };
  const code = async () => new URL((await post('/oauth/authorize', { ...request, key: made.key })).headers.get('location')).searchParams.get('code');
  const redeem = async (values = {}) => post('/oauth/token', { grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: GPT, code_verifier: verifier, code: await code(), ...values });
  const refresh = token => post('/oauth/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: token });
  const rpc = async (token, method, params, { handler = mcpJose, path = '/mcp/jose' } = {}) => {
    const response = await handler(new Request(base + path, { method: 'POST', headers: { ...(token && { authorization: 'Bearer ' + token }), 'x-nf-client-connection-ip': '10.0.0.9' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env, openStore, audit: () => {} });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return { store, openStore, env, made, call, post, client, request, code, redeem, refresh, rpc };
}

test('a chat app finds the sign-in from the 401, and the whole flow opens Jose as that person', async () => {
  const s = await setup();
  const denied = await s.rpc('', 'tools/list');
  assert.equal(denied.status, 401);
  const metadata = /resource_metadata="([^"]+)"/.exec(denied.headers.get('www-authenticate'))[1];
  const resource = await (await s.call(new URL(metadata).pathname)).json();
  assert.deepEqual([resource.resource, resource.authorization_servers], [base + '/mcp/jose', [base]]);
  const server = await (await s.call('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual([server.issuer, server.code_challenge_methods_supported, server.token_endpoint_auth_methods_supported], [base, ['S256'], ['none']]);
  const page = await s.call('/oauth/authorize?' + new URLSearchParams(s.request));
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'; form-action 'self' https:\/\/chatgpt\.com$/);
  assert.match(await page.text(), /Connect Jose to ChatGPT/);
  const back = await s.post('/oauth/authorize', { ...s.request, key: s.made.key });
  const location = new URL(back.headers.get('location'));
  assert.deepEqual([back.status, location.origin + location.pathname, location.searchParams.get('state'), location.searchParams.get('iss')], [303, GPT, 's1', base]);
  assert.ok(!location.href.includes(s.made.key));
  const out = await (await s.redeem()).json();
  assert.equal(out.token_type, 'Bearer');
  const who = (await s.rpc(out.access_token, 'tools/call', { name: 'whoami', arguments: {} })).body.result.structuredContent;
  assert.match(JSON.stringify(who), /Dana Sample/);
  assert.ok(!JSON.stringify([...s.store.items]).includes(out.refresh_token) && !JSON.stringify([...s.store.items]).includes(out.access_token), 'no token is stored');
});

test('codes: single use, bound to the client, the verifier, the redirect and the resource', async () => {
  const s = await setup();
  const bad = async values => { const r = await s.redeem(values); return [r.status, (await r.json()).error]; };
  assert.deepEqual(await bad({ code_verifier: 'x'.repeat(43) }), [400, 'invalid_grant']);
  assert.deepEqual(await bad({ redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }), [400, 'invalid_grant']);
  assert.deepEqual(await bad({ resource: base + '/mcp' }), [400, 'invalid_target']);
  assert.deepEqual(await bad({ client_id: 'made.up' }), [401, 'invalid_client']);
  const other = await (await s.call('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [GPT] }) })).json();
  assert.deepEqual(await bad({ client_id: other.client_id }), [400, 'invalid_grant']);
  const code = await s.code(), first = await (await s.redeem({ code })).json();
  assert.deepEqual(await bad({ code }), [400, 'invalid_grant']);
  assert.equal((await s.refresh(first.refresh_token)).status, 400, 'a replayed code closes the connection it opened');
  const late = new URLSearchParams({ grant_type: 'authorization_code', client_id: s.client.client_id, redirect_uri: GPT, code_verifier: verifier, code: await s.code() });
  await assert.rejects(exchange(s.env, late, { openStore: s.openStore, now: Date.now() + 121000 }), { code: 'invalid_grant' });
});

test('refresh tokens rotate; a lost answer can be asked for again, later reuse ends the connection', async () => {
  const s = await setup();
  const one = await (await s.redeem()).json();
  const two = await (await s.refresh(one.refresh_token)).json();
  assert.equal((await s.rpc(two.access_token, 'tools/list')).status, 200);
  assert.equal((await s.refresh(one.refresh_token)).status, 200, 'within a minute');
  const again = token => exchange(s.env, new URLSearchParams({ grant_type: 'refresh_token', client_id: s.client.client_id, refresh_token: token }), { openStore: s.openStore, now: Date.now() + 61000 });
  await assert.rejects(again(one.refresh_token), { code: 'invalid_grant' });
  await assert.rejects(again(two.refresh_token), { code: 'invalid_grant' }, 'the stolen-token rule ends the newer one too');
});

test('revoking the A2Z key or deactivating the person ends the connection at once', async () => {
  const s = await setup();
  const out = await (await s.redeem()).json();
  assert.equal((await s.rpc(out.access_token, 'tools/list')).status, 200);
  s.env.A2Z_USERS = JSON.stringify([{ ...USERS[0], active: false }]); clearUsersCache();
  assert.equal((await s.rpc(out.access_token, 'tools/list')).status, 401);
  s.env.A2Z_USERS = JSON.stringify(USERS); clearUsersCache();
  assert.equal((await s.rpc(out.access_token, 'tools/list')).status, 200);
  await revokeKey(s.store, s.made.id);
  assert.equal((await s.rpc(out.access_token, 'tools/list')).status, 401);
  assert.equal((await s.refresh(out.refresh_token)).status, 400);
});

test('a chat app token opens /mcp/jose only, and changed tokens or a new MCP_KEY do not work', async () => {
  const s = await setup();
  const { access_token: token, refresh_token: refresh } = await (await s.redeem()).json();
  assert.equal((await s.rpc(token, 'tools/list', {}, { handler: mcp, path: '/mcp' })).status, 401);
  assert.equal((await s.rpc(token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA'), 'tools/list')).status, 401);
  assert.equal((await s.rpc('a2zo_' + refresh, 'tools/list')).status, 401, 'a refresh token is not an access token');
  s.env.MCP_KEY = 'another-mcp-key-at-least-sixteen';
  assert.equal((await s.rpc(token, 'tools/list')).status, 401);
});

test('sign-in page: wrong and shared keys are refused, guessing is slowed, and codes only go to known places', async () => {
  const s = await setup();
  for (const key of ['', 'nope', s.env.MCP_KEY, 'a2z_' + 'x'.repeat(43)]) {
    const r = await s.post('/oauth/authorize', { ...s.request, key });
    assert.deepEqual([r.status, r.headers.get('location')], [401, null]);
  }
  const markup = await (await s.post('/oauth/authorize', { ...s.request, state: '"><script>x</script>', key: 'nope' })).text();
  assert.ok(!markup.includes('<script>'));
  for (let i = 0; i < 30; i++) await s.post('/oauth/authorize', { ...s.request, key: 'a2z_' + String(i).padStart(43, 'y') });
  assert.match(await (await s.post('/oauth/authorize', { ...s.request, key: s.made.key })).text(), /Too many wrong keys/);
  const evil = await s.call('/oauth/authorize?' + new URLSearchParams({ ...s.request, redirect_uri: 'https://evil.example/cb' }));
  assert.deepEqual([evil.status, evil.headers.get('location')], [400, null]);
  const plain = await s.call('/oauth/authorize?' + new URLSearchParams({ ...s.request, code_challenge_method: 'plain' }));
  assert.equal(new URL(plain.headers.get('location')).searchParams.get('error'), 'invalid_request');
  assert.equal((await s.call('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) })).status, 400);
  const allowed = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback', GPT, 'https://chatgpt.com/connector/oauth/abc_123', 'http://localhost:3118/callback', 'http://127.0.0.1:9/cb'];
  const refused = ['https://chatgpt.com/share/x', 'https://chatgpt.com.evil.example/connector/oauth/a', 'https://claude.ai/other', 'http://claude.ai/api/mcp/auth_callback', 'https://user@chatgpt.com/connector_platform_oauth_redirect', 'javascript:alert(1)', 'http://localhost.evil.example/', 'https://chatgpt.com/connector/oauth/../../x'];
  assert.deepEqual([allowed.filter(uri => !redirectAllowed(uri)), refused.filter(redirectAllowed)], [[], []]);
});

test('/mcp/jose lists only the Jose tools, a fraction of /mcp, and sends the model a short report', async () => {
  const s = await setup(), key = s.env.MCP_KEY;
  const small = (await s.rpc(key, 'tools/list')).body.result.tools, all = (await s.rpc(key, 'tools/list', {}, { handler: mcp, path: '/mcp' })).body.result.tools;
  assert.ok(small.some(tool => tool.name === 'jose_open') && small.every(tool => all.some(item => item.name === tool.name)) && small.length < all.length);
  assert.ok(!small.some(tool => tool.name === 'metric_history'));
  assert.match(JSON.stringify((await s.rpc(key, 'tools/call', { name: 'metric_history', arguments: {} })).body), /Unknown tool/);
  const report = { name: 'a2z_operating_report', arguments: { preset: 'mtd' } };
  const brief = (await s.rpc(key, 'tools/call', report)).body.result, full = (await s.rpc(key, 'tools/call', report, { handler: mcp, path: '/mcp' })).body.result;
  assert.ok(full.structuredContent.kpis && !full._meta, '/mcp is unchanged');
  assert.ok(brief._meta['a2z/report'].kpis, 'the dashboard widget still gets everything');
  assert.ok(brief.content[0].text.length * 3 < full.content[0].text.length);
  assert.deepEqual(brief.structuredContent.funnel, full.structuredContent.kpis.funnel);
});

test('Jose opens in Claude and ChatGPT: both tools point at a page that is self contained', async () => {
  const s = await setup(), key = s.made.key;
  const tools = (await s.rpc(key, 'tools/list')).body.result.tools;
  for (const name of ['jose_open', 'jose_chat']) assert.deepEqual([tools.find(t => t.name === name)._meta.ui.resourceUri, tools.find(t => t.name === name)._meta['openai/outputTemplate']], ['ui://a2z/jose.html', 'ui://widget/a2z-jose.html']);
  const listed = (await s.rpc(key, 'resources/list')).body.result.resources.filter(item => item.uri.includes('jose'));
  assert.deepEqual(listed.map(item => item.mimeType), ['text/html;profile=mcp-app', 'text/html+skybridge']);
  const { text } = (await s.rpc(key, 'resources/read', { uri: listed[0].uri })).body.result.contents[0];
  assert.doesNotMatch(text, /(?:src|href)=|fetch\(|innerHTML|jose_desk_confirm/);
  new Function(/<script>([\s\S]+)<\/script>/.exec(text)[1]); // it parses
  const opened = (await s.rpc(key, 'tools/call', { name: 'jose_open', arguments: {} })).body.result.structuredContent;
  assert.deepEqual(opened, { opened: true, reply: 'Hey Dana, this is Jose. What do you need?' });
  const chat = (await s.rpc(key, 'tools/call', { name: 'jose_chat', arguments: { message: 'hello' } })).body.result;
  assert.match(chat.content[0].text, /^Hey, this is Jose/);
  assert.equal(chat.structuredContent.pending, false);
});
