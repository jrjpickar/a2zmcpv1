// Slack as the signed-in person: per-person user tokens, link and unlink, and slack_post / slack_reply behavior.
// Fake Slack (fetchImpl) and fake store only. No real token, message or number. Tokens below are made-up strings.
import assert from 'node:assert/strict';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';
import slackConnect from '../netlify/functions/slack-connect.mjs';
import slackLink from '../netlify/functions/slack-link.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache, createDirectory, parseUsers } from '../netlify/functions/lib/users.mjs';
import { createKey } from '../netlify/functions/lib/user-keys.mjs';
import { linkSlackToken, listSlackLinks, readSlackToken, unlinkSlackToken } from '../netlify/functions/lib/slack-user-tokens.mjs';

const base = 'http://127.0.0.1:8888';
const DASH = 'test-dashboard-key-0123456789';
const BOT = 'xoxb-bot-token-sample-0001';
const TOK = { dana: 'xoxp-dana-user-token-sample-1', eli: 'xoxp-eli-user-token-sample-22' };
const person = (uid, name, slack, roles = []) => ({ uid, name, ghlUserId: 'g-' + uid, slackUserId: slack, deskAdmin: false, roles, active: true });
const USERS = [person('u_aaaaaaaaaa', 'Admin (sample)', 'U0ADMIN', ['admin']), person('u_bbbbbbbbbb', 'Dana (sample)', 'U0DANA'),
  person('u_cccccccccc', 'Eli (sample)', 'U0ELI'), person('u_dddddddddd', 'Noslack (sample)', null), person('u_eeeeeeeeee', 'Vik (sample)', 'U0VIK')];
const DONUT = 'ab'.repeat(20);
const env = (extra = {}) => ({ DASHBOARD_KEY: DASH, A2Z_LEGACY_SHARED_KEY: '1', MCP_KEY: 'main-mcp-key-at-least-sixteen', DONUT_KEY: DONUT, DATA_MODE: 'sample',
  A2Z_USERS: JSON.stringify(USERS), A2Z_SLACK_TOKEN_KEY: 'c3'.repeat(32), MCP_SEND: 'on', SLACK_BOT_TOKEN: BOT, A2Z_SLACK_CHANNELS: 'C0AAAAAAAA:ops,C0BBBBBBBB:dispatch', GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123', ...extra });
const directory = createDirectory(parseUsers(USERS));
// Fake Slack: auth.test answers with the owner of the token it is given; chat.postMessage records who it was called as.
const OWNERS = { [TOK.dana]: 'U0DANA', [TOK.eli]: 'U0ELI', [BOT]: 'B0BOT' };
const fakeSlack = (sent = [], { revoked = false } = {}) => async (url, init) => {
  const method = new URL(url).pathname.split('/').pop();
  const token = /^Bearer (.+)$/.exec(init.headers.authorization)[1];
  if (method === 'auth.test') return Response.json(OWNERS[token] ? { ok: true, user_id: OWNERS[token] } : { ok: false, error: 'invalid_auth' });
  if (method === 'chat.postMessage') {
    sent.push({ token, body: JSON.parse(init.body) });
    return Response.json(revoked ? { ok: false, error: 'token_revoked' } : { ok: true, ts: '1797537700.000100' });
  }
  throw new Error('unexpected ' + method);
};
async function world({ link = ['u_bbbbbbbbbb'] } = {}) {
  clearUsersCache();
  const store = memoryAdapter();
  const e = env();
  const keys = {};
  for (const [name, uid, roles] of [['admin', 'u_aaaaaaaaaa', ['admin']], ['dana', 'u_bbbbbbbbbb', ['dispatcher']], ['eli', 'u_cccccccccc', ['estimator']], ['view', 'u_eeeeeeeeee', ['viewer']], ['noslack', 'u_dddddddddd', ['comms']]]) {
    keys[name] = (await createKey(store, { uid, roles }, { directory })).key;
  }
  for (const uid of link) await linkSlackToken(store, e, { uid, token: uid === 'u_bbbbbbbbbb' ? TOK.dana : TOK.eli }, { directory, fetchImpl: fakeSlack() });
  return { store, e, keys, openStore: async () => store };
}
const rpc = (w, token, method, params, { fetchImpl = fakeSlack(), audit = () => {}, e = w.e } = {}) =>
  mcp(new Request(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }),
    { env: e, openStore: w.openStore, fetchImpl, audit, now: () => Date.parse('2026-12-17T20:00:00Z') }).then(r => r.json());
const call = (w, token, name, args, opts) => rpc(w, token, 'tools/call', { name, arguments: args }, opts);
const text = body => body.result.content[0].text;

test('link: token is encrypted at rest, never returned, and only its owner can use it', async () => {
  const w = await world({ link: [] });
  const made = await linkSlackToken(w.store, w.e, { uid: 'u_bbbbbbbbbb', token: TOK.dana }, { directory, by: 'u_aaaaaaaaaa', fetchImpl: fakeSlack() });
  assert.deepEqual([made.uid, made.linked, made.slackUserId], ['u_bbbbbbbbbb', true, 'U0DANA']);
  assert.ok(!JSON.stringify(made).includes('xoxp'));
  const raw = JSON.stringify([...w.store.items.values()]);
  assert.ok(!raw.includes('xoxp') && !raw.includes('dana-user-token'), 'no plaintext in the store');
  const dana = { id: 'u_bbbbbbbbbb', slackUserId: 'U0DANA' };
  assert.equal(await readSlackToken(w.store, w.e, dana), TOK.dana);
  assert.equal(await readSlackToken(w.store, w.e, { id: 'u_cccccccccc', slackUserId: 'U0ELI' }), null, 'another person has no token');
  assert.equal(await readSlackToken(w.store, w.e, { id: 'u_bbbbbbbbbb', slackUserId: 'U0ELI' }), null, 'a changed Slack id does not decrypt');
  assert.equal(await readSlackToken(w.store, { ...w.e, A2Z_SLACK_TOKEN_KEY: 'd4'.repeat(32) }, dana), null, 'wrong key');
  assert.equal(await readSlackToken(w.store, { ...w.e, A2Z_SLACK_TOKEN_KEY: undefined }, dana), null, 'no key');
  assert.equal(await readSlackToken(w.store, w.e, { id: 'admin-key', slackUserId: 'U0DANA' }), null, 'shared keys never read a token');
  // a record copied to another person does not decrypt for them (bound to uid and Slack id)
  const state = w.store.items.get('config:slack-user-tokens').data;
  state.users.u_cccccccccc = state.users.u_bbbbbbbbbb;
  assert.equal(await readSlackToken(w.store, w.e, { id: 'u_cccccccccc', slackUserId: 'U0ELI' }), null);
  assert.deepEqual((await listSlackLinks(w.store)).map(l => l.uid).sort(), ['u_bbbbbbbbbb', 'u_cccccccccc']);
  assert.ok(!JSON.stringify(await listSlackLinks(w.store)).includes('ct'.repeat(1) + '":"'), 'list holds no ciphertext fields');
  const gone = await unlinkSlackToken(w.store, 'u_bbbbbbbbbb');
  assert.deepEqual(gone, { uid: 'u_bbbbbbbbbb', linked: false, removed: true });
  assert.equal(await readSlackToken(w.store, w.e, dana), null);
  assert.equal((await unlinkSlackToken(w.store, 'u_bbbbbbbbbb')).removed, false);
});

test('link rules: wrong owner, junk token, no Slack id, no key, unknown person', async () => {
  const w = await world({ link: [] });
  const link = (uid, token, e = w.e) => linkSlackToken(w.store, e, { uid, token }, { directory, fetchImpl: fakeSlack() });
  await assert.rejects(link('u_bbbbbbbbbb', TOK.eli), /different Slack user/);
  await assert.rejects(link('u_bbbbbbbbbb', 'xoxb-not-a-user-token-0001'), /xoxp/);
  await assert.rejects(link('u_bbbbbbbbbb', 'xoxp-unknown-to-slack-0001'), /did not accept/);
  await assert.rejects(link('u_dddddddddd', TOK.dana), /no Slack user id/);
  await assert.rejects(link('u_zzzzzzzzzz', TOK.dana), /not an active user/);
  await assert.rejects(link('u_bbbbbbbbbb', TOK.dana, { ...w.e, A2Z_SLACK_TOKEN_KEY: 'short' }), /not configured/);
  assert.ok(!w.store.items.has('config:slack-user-tokens'), 'nothing stored on a refusal');
});

const adminCall = (w, body, method = 'POST', fetchImpl = fakeSlack()) => slackLink(new Request(base + '/api/slack-link', { method, headers: { origin: base, 'content-type': 'application/json', 'x-a2z-key': DASH },
  ...(method === 'POST' && { body: JSON.stringify(body) }) }), { env: w.e, openStore: w.openStore, fetchImpl });

test('/api/slack-link: admin links and unlinks; response and list never hold the token; others are refused', async () => {
  const w = await world({ link: [] });
  const made = await adminCall(w, { action: 'link', uid: 'u_bbbbbbbbbb', token: TOK.dana });
  assert.equal(made.status, 201);
  const out = await made.text();
  assert.ok(!out.includes('xoxp') && !out.includes('dana-user'));
  assert.equal(JSON.parse(out).linked, true);
  const listed = await (await adminCall(w, null, 'GET')).text();
  assert.ok(!listed.includes('xoxp') && JSON.parse(listed).links.length === 1);
  assert.equal((await adminCall(w, { action: 'link', uid: 'u_bbbbbbbbbb', token: TOK.eli })).status, 400);
  const bad = await adminCall(w, { action: 'link', uid: 'u_bbbbbbbbbb', token: 'xoxp-unknown-to-slack-0001' });
  assert.ok(!(await bad.text()).includes('xoxp'));
  assert.equal((await (await adminCall(w, { action: 'unlink', uid: 'u_bbbbbbbbbb' })).json()).removed, true);
  assert.equal((await (await adminCall(w, null, 'GET')).json()).links.length, 0);
  const noAuth = await slackLink(new Request(base + '/api/slack-link', { method: 'GET' }), { env: w.e, openStore: w.openStore });
  assert.equal(noAuth.status, 401);
  assert.equal((await adminCall(w, { action: 'nope' })).status, 400);
});

test('whoami: slackLinked true only for a linked person; false for unlinked, shared keys and no-Slack people', async () => {
  const w = await world();
  const who = async token => (await call(w, token, 'whoami', {})).result.structuredContent;
  assert.equal((await who(w.keys.dana)).slackLinked, true);
  for (const name of ['eli', 'noslack', 'view', 'admin']) assert.equal((await who(w.keys[name])).slackLinked, false, name);
  assert.equal((await who('main-mcp-key-at-least-sixteen')).slackLinked, false);
  assert.equal((await who(DONUT)).slackLinked, false);
  const keyMissing = (await call(w, w.keys.dana, 'whoami', {}, { e: { ...w.e, A2Z_SLACK_TOKEN_KEY: undefined } })).result.structuredContent;
  assert.equal(keyMissing.slackLinked, false);
  assert.ok(!JSON.stringify(await who(w.keys.dana)).includes('xoxp'));
});

test('slack_post and slack_reply: a linked person sends as themselves, with their token, never the bot', async () => {
  const w = await world();
  const sent = [];
  const post = await call(w, w.keys.dana, 'slack_post', { channel: 'C0AAAAAAAA', text: 'Crew ready at 7' }, { fetchImpl: fakeSlack(sent) });
  assert.equal(post.result.structuredContent.ok, true);
  const reply = await call(w, w.keys.dana, 'slack_reply', { channel: 'dispatch', thread_ts: '1797537600.000100', text: 'On it' }, { fetchImpl: fakeSlack(sent) });
  assert.equal(reply.result.structuredContent.ok, true);
  assert.equal(sent.length, 2);
  assert.ok(sent.every(item => item.token === TOK.dana && item.token !== BOT), 'the person token went to Slack, not the bot token');
  assert.deepEqual([sent[0].body.channel, sent[0].body.link_names], ['C0AAAAAAAA', false]);
  assert.deepEqual([sent[1].body.channel, sent[1].body.thread_ts, sent[1].body.reply_broadcast], ['C0BBBBBBBB', '1797537600.000100', false]);
  assert.ok(sent.every(item => !('as_user' in item.body) && !('username' in item.body) && !('user' in item.body)), 'no argument can name another person');
  assert.ok(!JSON.stringify(post).includes('xoxp') && !JSON.stringify(reply).includes('xoxp'));
});

test('slack_post: an unlinked person is refused and the bot is never used', async () => {
  const w = await world();
  const sent = [];
  for (const name of ['eli', 'noslack']) {
    const body = await call(w, w.keys[name], 'slack_post', { channel: 'ops', text: 'hello' }, { fetchImpl: fakeSlack(sent) });
    assert.equal(body.result.isError, true);
    assert.match(text(body), /^Slack is not linked for .*\(sample\)/);
  }
  const reply = await call(w, w.keys.eli, 'slack_reply', { channel: 'ops', thread_ts: '1797537600.000100', text: 'hello' }, { fetchImpl: fakeSlack(sent) });
  assert.match(text(reply), /Slack is not linked for Eli \(sample\)/);
  assert.equal(sent.length, 0, 'nothing reached Slack, with the bot token or any other');
  // the key is missing: same refusal, still no bot
  const noKey = await call(w, w.keys.dana, 'slack_post', { channel: 'ops', text: 'hello' }, { fetchImpl: fakeSlack(sent), e: { ...w.e, A2Z_SLACK_TOKEN_KEY: undefined } });
  assert.match(text(noKey), /Slack is not linked/);
  assert.equal(sent.length, 0);
  // admin role is not linked either, and has no bypass
  assert.match(text(await call(w, w.keys.admin, 'slack_post', { channel: 'ops', text: 'hello' }, { fetchImpl: fakeSlack(sent) })), /Slack is not linked for Admin/);
  assert.equal(sent.length, 0);
});

test('slack_post: MCP_KEY and DONUT_KEY have no person and are refused; a token entry without a directory person is refused', async () => {
  const w = await world();
  const sent = [];
  for (const token of ['main-mcp-key-at-least-sixteen', DONUT]) {
    for (const [name, args] of [['slack_post', { channel: 'ops', text: 'x' }], ['slack_reply', { channel: 'ops', thread_ts: '1797537600.000100', text: 'x' }]]) {
      const body = await call(w, token, name, args, { fetchImpl: fakeSlack(sent) });
      assert.equal(body.result.isError, true);
      assert.match(text(body), /needs a signed-in person/);
    }
  }
  const { createHash } = await import('node:crypto');
  const raw = 'service-token-0123456789abcdef';
  const tokenEnv = { ...w.e, MCP_TOKENS: JSON.stringify([{ name: 'svc', sha256: createHash('sha256').update(raw).digest('hex'), user: { id: 'u_bbbbbbbbbb', display: 'Svc', role: 'admin' } }]) };
  const body = await call(w, raw, 'slack_post', { channel: 'ops', text: 'x' }, { fetchImpl: fakeSlack(sent), e: tokenEnv });
  assert.match(text(body), /Slack is not linked for Svc/, 'an MCP_TOKENS person has no Slack identity, even with a uid-shaped id');
  assert.equal(sent.length, 0);
});

test('slack_post: allowlist, one channel, no broadcast, MCP_SEND off; a viewer cannot see the tool', async () => {
  const w = await world();
  const sent = [];
  const post = args => call(w, w.keys.dana, 'slack_post', args, { fetchImpl: fakeSlack(sent) });
  for (const bad of [{ channel: 'C0ZZZZZZZZ', text: 'x' }, { channel: '#ops', text: 'x' }, { channel: ['C0AAAAAAAA'], text: 'x' }, { channel: 'C0AAAAAAAA,C0BBBBBBBB', text: 'x' },
    { channel: 'C0AAAAAAAA', text: 'hello @channel' }, { channel: 'C0AAAAAAAA', text: 'hi <!here>' }, { channel: 'C0AAAAAAAA', text: '<!everyone|everyone> now' },
    { channel: 'C0AAAAAAAA', text: 'x', as: 'U0ELI' }, { channel: 'C0AAAAAAAA', text: 'x', user: 'U0ELI' }, { channel: 'C0AAAAAAAA', text: '' }]) {
    assert.equal((await post(bad)).result.isError, true, JSON.stringify(bad));
  }
  assert.equal(sent.length, 0);
  const off = await call(w, w.keys.dana, 'slack_post', { channel: 'ops', text: 'x' }, { fetchImpl: fakeSlack(sent), e: { ...w.e, MCP_SEND: undefined } });
  assert.equal(off.error.message, 'Unknown tool');
  const names = (await rpc(w, w.keys.view, 'tools/list', {})).result.tools.map(t => t.name);
  assert.ok(names.includes('sms_send') && !names.includes('slack_post') && !names.includes('slack_reply'));
  assert.equal((await call(w, w.keys.view, 'slack_post', { channel: 'ops', text: 'x' })).error.message, 'Unknown tool');
  assert.equal(sent.length, 0);
});

test('slack_post: a revoked Slack token says the link is gone; no token in any error', async () => {
  const w = await world();
  const body = await call(w, w.keys.dana, 'slack_post', { channel: 'ops', text: 'x' }, { fetchImpl: fakeSlack([], { revoked: true }) });
  assert.equal(body.result.isError, true);
  assert.match(text(body), /Slack is not linked for Dana/);
  const down = await call(w, w.keys.dana, 'slack_post', { channel: 'ops', text: 'x' }, { fetchImpl: async () => { throw new Error('boom ' + TOK.dana); } });
  assert.equal(text(down), 'Slack is unavailable.');
  for (const out of [body, down]) assert.ok(!JSON.stringify(out).includes('xoxp'));
});

test('audit: no message text, no token, no bot token; unlinked refusals are audited too', async () => {
  const w = await world();
  const lines = [];
  const audit = line => lines.push(JSON.stringify(line));
  await call(w, w.keys.dana, 'slack_post', { channel: 'C0AAAAAAAA', text: 'Secret slack note 7720' }, { audit });
  await call(w, w.keys.dana, 'slack_reply', { channel: 'ops', thread_ts: '1797537600.000100', text: 'Secret slack note 7720' }, { audit });
  await call(w, w.keys.eli, 'slack_post', { channel: 'C0AAAAAAAA', text: 'Secret slack note 7720' }, { audit });
  await call(w, DONUT, 'slack_post', { channel: 'C0AAAAAAAA', text: 'Secret slack note 7720' }, { audit });
  await call(w, w.keys.dana, 'whoami', {}, { audit });
  assert.deepEqual(lines.map(l => [JSON.parse(l).tool, JSON.parse(l).ok]), [['slack_post', true], ['slack_reply', true], ['slack_post', false], ['slack_post', false], ['whoami', true]]);
  for (const line of lines.slice(0, 4)) { const parsed = JSON.parse(line); assert.deepEqual(Object.keys(parsed).sort(), ['event', 'hash', 'ok', 'tool', 'ts', 'user']); }
  const all = lines.join('\n');
  for (const secret of ['Secret slack note', 'xoxp', 'xoxb', 'dana-user-token', BOT, 'C0AAAAAAAA']) assert.ok(!all.includes(secret), 'audit leaked ' + secret);
});

test('sms_send: a viewer key works and the rate limit and idempotency are per person', async () => {
  const w = await world();
  const sent = [];
  const ghl = async (url, init = {}) => {
    const target = new URL(url);
    if (target.pathname === '/contacts/') return Response.json({ contacts: [{ id: 'ct1', phone: '+15552345678' }] });
    sent.push(JSON.parse(init.body));
    return Response.json({ messageId: 'msg-' + sent.length });
  };
  const send = (token, key) => call(w, token, 'sms_send', { to: '(555) 234-5678', body: 'Crew arrives at 7.', idempotencyKey: key }, { fetchImpl: ghl });
  for (let i = 0; i < 6; i++) assert.equal((await send(w.keys.view, 'view-key-000' + i)).result.structuredContent.sent, true);
  assert.match(text(await send(w.keys.view, 'view-key-0006')), /Rate limit/);
  assert.equal((await send(w.keys.dana, 'view-key-0000')).result.structuredContent.duplicate, false, 'the same key from another person is not a retry');
  assert.equal((await send(w.keys.view, 'view-key-0000')).result.structuredContent.duplicate, true, 'the same person retrying is a no-op');
  assert.equal(sent.length, 7);
  // shared keys still send, as before
  assert.equal((await send('main-mcp-key-at-least-sixteen', 'admin-key-0001')).result.structuredContent.sent, true);
  assert.equal((await send(DONUT, 'owner-key-0001')).result.structuredContent.sent, true);
});

// Connect Slack page: a fake Slack answers the code exchange. The person comes only from Slack's answer.
const connectEnv = extra => ({ ...env(), SLACK_CLIENT_ID: '111.222', SLACK_CLIENT_SECRET: 'client-secret-sample', ...extra });
const STATE = 's'.repeat(43), stateCookie = '__Host-a2z-slack-state=' + STATE;
const oauthSlack = ({ who = 'U0DANA', token = TOK.dana, team = 'T0A2Z', scope = 'chat:write', ok = true, seen = [] } = {}) => async (url, init) => {
  if (String(url).endsWith('/oauth.v2.access')) { seen.push(init); return Response.json(ok ? { ok, team: { id: team }, authed_user: { id: who, scope, access_token: token, token_type: 'user' } } : { ok, error: 'invalid_code' }); }
  if (init.headers.authorization === 'Bearer ' + BOT) return Response.json({ ok: true, user_id: 'B0BOT', team_id: 'T0A2Z' });
  return fakeSlack()(url, init);
};
const connect = (w, query = '', { e = connectEnv(), cookie = stateCookie, slack = oauthSlack(), method = 'GET' } = {}) =>
  slackConnect(new Request(base + '/connect-slack' + query, { method, headers: cookie ? { cookie } : {} }), { env: e, openStore: w.openStore, fetchImpl: slack });

test('/connect-slack: start asks Slack for chat:write only, with a fresh state in a locked-down cookie', async () => {
  const w = await world({ link: [] });
  const first = await connect(w);
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const [a, b] = [await connect(w, '?start=1'), await connect(w, '?start=1')];
  const to = new URL(a.headers.get('location'));
  assert.equal(to.origin + to.pathname, 'https://slack.com/oauth/v2/authorize');
  assert.deepEqual([to.searchParams.get('user_scope'), to.searchParams.get('scope'), to.searchParams.get('redirect_uri')], ['chat:write', null, base + '/connect-slack']);
  assert.equal(to.searchParams.get('team'), 'T0A2Z', 'a person signed in to another workspace still lands in A2Z');
  const down = await connect(w, '?start=1', { slack: async () => { throw new Error('offline'); } });
  assert.equal(down.status, 302, 'no workspace hint is better than no sign-in');
  const elsewhere = await connect(w, '?start=1', { e: connectEnv({ URL: 'https://site.example' }) });
  assert.deepEqual([elsewhere.status, elsewhere.headers.get('location'), elsewhere.headers.get('set-cookie')], [302, 'https://site.example/connect-slack', null], 'another address moves to the one Slack knows');
  const refused = await (await connect(w, '?error=invalid_team_for_non_distributed_app&state=' + STATE)).text();
  assert.match(refused, /this code: invalid_team_for_non_distributed_app/);
  const set = a.headers.get('set-cookie');
  assert.ok(set.startsWith('__Host-a2z-slack-state=' + to.searchParams.get('state') + ';') && /Secure; HttpOnly; SameSite=Lax/.test(set));
  assert.notEqual(set, b.headers.get('set-cookie'));
  assert.equal((await connect(w, '', { method: 'POST' })).status, 405);
  for (const name of ['SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_BOT_TOKEN', 'A2Z_SLACK_TOKEN_KEY']) assert.equal((await connect(w, '?start=1', { e: connectEnv({ [name]: '' }) })).status, 503, name);
});

test('/connect-slack: links the person Slack names, never shows the token, and the person can then post', async () => {
  const w = await world({ link: [] }), seen = [], sent = [];
  const done = await connect(w, '?code=sample-code&uid=u_cccccccccc&state=' + STATE, { slack: oauthSlack({ seen }) });
  const html = await done.text();
  assert.equal(done.status, 200);
  assert.match(html, /Slack is connected/); assert.match(html, /Dana/);
  assert.ok(!/xoxp|client-secret/.test(html + JSON.stringify([...done.headers])));
  assert.match(done.headers.get('set-cookie'), /Max-Age=0/);
  assert.deepEqual([seen[0].body.get('code'), seen[0].body.get('redirect_uri')], ['sample-code', base + '/connect-slack']);
  assert.deepEqual((await listSlackLinks(w.store)).map(l => [l.uid, l.linkedBy]), [['u_bbbbbbbbbb', 'u_bbbbbbbbbb']]);
  assert.equal(await readSlackToken(w.store, w.e, { id: 'u_bbbbbbbbbb', slackUserId: 'U0DANA' }), TOK.dana);
});

test('/connect-slack: forged state, cancel, other workspace, unknown or inactive person, missing scope and bad codes store nothing', async () => {
  const w = await world({ link: [] });
  const go = '?code=sample-code&state=' + STATE;
  const inactive = JSON.stringify(USERS.map(u => (u.uid === 'u_bbbbbbbbbb' ? { ...u, active: false } : u)));
  for (const [name, query, options, status] of [
    ['no cookie', go, { cookie: '' }, 400], ['other state', '?code=sample-code&state=' + 'x'.repeat(43), {}, 400], ['no state', '?code=sample-code', {}, 400], ['empty both', '?code=c&state=', { cookie: '__Host-a2z-slack-state=' }, 400],
    ['cancel', '?error=access_denied&state=' + STATE, {}, 200], ['bad code', go, { slack: oauthSlack({ ok: false }) }, 502], ['workspace', go, { slack: oauthSlack({ team: 'T0OTHER' }) }, 403],
    ['stranger', go, { slack: oauthSlack({ who: 'U0STRANGER' }) }, 403], ['inactive', go, { e: connectEnv({ A2Z_USERS: inactive }) }, 403], ['scope', go, { slack: oauthSlack({ scope: 'identify' }) }, 400],
    ['token of another person', go, { slack: oauthSlack({ token: TOK.eli }) }, 400], ['rotating token', go, { slack: oauthSlack({ token: 'xoxe.xoxp-1-sample-rotating' }) }, 400]]) {
    clearUsersCache();
    const response = await connect(w, query, options);
    assert.equal(response.status, status, name);
    assert.ok(!/xoxp-|xoxe/.test((await response.text()).replace('(xoxp-...)', '')), name);
    assert.ok(!w.store.items.has('config:slack-user-tokens'), name + ' stored nothing');
  }
  clearUsersCache();
});
