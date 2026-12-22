// A person key reads and drafts only in that person's own mailbox. Shared keys keep the default mailbox.
// brain_snapshot opens to people named in BRAIN_SNAPSHOT_USERS, and to no one else but the owner key.
import assert from 'node:assert/strict';
import test from 'node:test';
import keys from '../netlify/functions/keys.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { isPersonCaller } from '../netlify/functions/lib/caller-mailbox.mjs';

const base = 'http://127.0.0.1:8888';
const DASH = 'test-dashboard-key-0123456789';
const MCP_KEY = 'main-mcp-key-at-least-sixteen';
const person = (uid, name, ghl, extra = {}) => ({ uid, name, ghlUserId: ghl, slackUserId: null, deskAdmin: false, roles: [], active: true, ...extra });
const USERS = [person('u_aaaaaaaaaa', 'Admin (sample)', 'g-admin', { roles: ['admin', 'mailbox'] }), person('u_bbbbbbbbbb', 'Rider (sample)', 'g-rider', { roles: ['admin', 'mailbox'] }),
  person('u_cccccccccc', 'Nomail (sample)', 'g-nomail', { roles: ['admin', 'mailbox'] })];
// GHL users: the sample admins' emails. g-nomail has none.
const GHL = [{ id: 'g-admin', name: 'Admin', email: 'Admin@Example.test' }, { id: 'g-rider', name: 'Rider', email: 'rider@example.test' }, { id: 'g-nomail', name: 'Nomail' }];
const env = (extra = {}) => ({ DASHBOARD_KEY: DASH, A2Z_LEGACY_SHARED_KEY: '1', MCP_KEY, DATA_MODE: 'sample', A2Z_USERS: JSON.stringify(USERS),
  GHL_PIT_TOKEN: 'ghl-test-token', GHL_LOCATION_ID: 'loc-' + Math.random().toString(36).slice(2), // fresh email cache per test
  MCP_MAIL_TOKEN: 'read-only-token', MCP_MAIL_DRAFT_TOKEN: 'draft-only-token', EMAIL_MCP_API_KEY: 'email-read-key', ...extra });

// A fake Inbox. echo=true is the fixed Inbox; echo=false is an older one that ignores X-A2Z-Mailbox and answers from the default mailbox.
function services({ echo = true, emailMailbox = null } = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (url.hostname === 'services.leadconnectorhq.com') return Response.json({ users: GHL });
    const mailbox = headers.get('x-a2z-mailbox');
    calls.push({ path: url.pathname, mailbox, auth: headers.get('authorization') });
    if (url.pathname === '/mcp') {
      const answered = emailMailbox ?? mailbox ?? 'owner@example.test';
      const result = { items: [], _meta: { mailbox: answered } };
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } });
    }
    const body = url.pathname.endsWith('/draft') ? { status: 'draft_saved', id: JSON.parse(init.body).id } : { folders: [{ path: 'INBOX' }] };
    return Response.json(body, { headers: echo && mailbox ? { 'x-a2z-mailbox': mailbox } : {} });
  };
  return { calls, fetchImpl };
}

const setup = () => { clearUsersCache(); const store = memoryAdapter(); return { openStore: async () => store }; };
const makeKey = async (e, openStore, uid) => (await (await keys(new Request(base + '/api/keys', { method: 'POST',
  headers: { origin: base, 'content-type': 'application/json', 'x-a2z-key': DASH }, body: JSON.stringify({ action: 'create', uid, roles: ['admin'] }) }), { env: e, openStore })).json()).key;
const rpc = async (e, openStore, token, method, params, fetchImpl) => (await mcp(new Request(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env: e, openStore, fetchImpl, audit: () => {} })).json();
const call = (e, openStore, token, name, args, fetchImpl) => rpc(e, openStore, token, 'tools/call', { name, arguments: args ?? {} }, fetchImpl);
const text = reply => reply.result?.content?.[0]?.text;

test('a person key reads only its own mailbox; the shared key keeps the default mailbox', async () => {
  const { openStore } = setup(); const e = env();
  const rider = await makeKey(e, openStore, 'u_bbbbbbbbbb');
  const { calls, fetchImpl } = services();
  const mine = await call(e, openStore, rider, 'a2z_mail_folders', {}, fetchImpl);
  assert.equal(mine.result.isError, undefined, text(mine));
  assert.deepEqual(calls.map(c => [c.path, c.mailbox]), [['/api/mcp/mail/folders', 'rider@example.test']]);
  // Every mail tool, including drafts and the email app, carries the person's own mailbox.
  await call(e, openStore, rider, 'a2z_mail_list', {}, fetchImpl);
  await call(e, openStore, rider, 'a2z_mail_read', { id: 'INBOX:1:2' }, fetchImpl);
  await call(e, openStore, rider, 'a2z_mail_create_draft', { id: '2469fce3-ae54-4d08-bd4c-618f4828ea13', body: 'Hi' }, fetchImpl);
  const search = await call(e, openStore, rider, 'email_search', { query: 'bid' }, fetchImpl);
  assert.equal(search.result.isError, undefined, text(search));
  assert.ok(calls.every(c => c.mailbox === 'rider@example.test'), JSON.stringify(calls));
  // The shared MCP_KEY sends no mailbox: the default mailbox, as before.
  calls.length = 0;
  await call(e, openStore, MCP_KEY, 'a2z_mail_folders', {}, fetchImpl);
  await call(e, openStore, MCP_KEY, 'email_search', { query: 'bid' }, fetchImpl);
  assert.deepEqual(calls.map(c => c.mailbox), [null, null]);
});

test('a person never falls back to the default mailbox', async () => {
  const { openStore } = setup(); const e = env();
  const rider = await makeKey(e, openStore, 'u_bbbbbbbbbb');
  // An older Inbox that ignores the header (answers without the echo) is refused, so the default mailbox is never shown.
  const old = services({ echo: false });
  const refused = await call(e, openStore, rider, 'a2z_mail_list', {}, old.fetchImpl);
  assert.equal(refused.result.isError, true);
  assert.match(text(refused), /did not confirm your mailbox/);
  // The email app answering for another mailbox is refused too.
  const wrong = services({ emailMailbox: 'owner@example.test' });
  const other = await call(e, openStore, rider, 'email_search', { query: 'bid' }, wrong.fetchImpl);
  assert.equal(other.result.isError, true);
  assert.match(text(other), /did not confirm your mailbox/);
  // No email on the person's GHL user: refused before any mailbox call.
  const nomail = await makeKey(e, openStore, 'u_cccccccccc');
  const none = services();
  const missing = await call(e, openStore, nomail, 'a2z_mail_folders', {}, none.fetchImpl);
  assert.equal(missing.result.isError, true);
  assert.match(text(missing), /no email/);
  assert.equal(none.calls.length, 0);
  // GHL lookup not configured: refused, no mailbox call.
  const off = env({ GHL_PIT_TOKEN: '' });
  const unset = await call(off, openStore, rider, 'a2z_mail_folders', {}, none.fetchImpl);
  assert.match(text(unset), /cannot be looked up/);
  assert.equal(none.calls.length, 0);
});

test('Inbox refusals for a person are explained, not shown as the default mailbox', async () => {
  const { openStore } = setup(); const e = env();
  const rider = await makeKey(e, openStore, 'u_bbbbbbbbbb');
  for (const [status, pattern] of [[409, /password is not saved/], [403, /not active in the Inbox/]]) {
    const fetchImpl = async input => new URL(String(input)).hostname === 'services.leadconnectorhq.com'
      ? Response.json({ users: GHL }) : Response.json({ error: 'x', code: 'mailbox_switch' }, { status });
    const reply = await call(e, openStore, rider, 'a2z_mail_folders', {}, fetchImpl);
    assert.match(text(reply), pattern);
  }
});

test('person callers are told apart from shared keys', () => {
  assert.equal(isPersonCaller({ user: { id: 'admin-key' } }), false);
  assert.equal(isPersonCaller({ user: { id: 'owner-key', ghlUserId: 'g-owner' }, person: 'g-owner' }), false);
  assert.equal(isPersonCaller({ user: { id: 'reports' }, caller: 'abcd' }), false, 'service token with no person');
  assert.equal(isPersonCaller({ user: { id: 'u_x', ghlUserId: 'g-x' }, caller: 'key:1' }), true);
  assert.equal(isPersonCaller({ user: { id: 'u_x' }, caller: 'key:1' }), true, 'person key with no GHL link is still a person');
  assert.equal(isPersonCaller({ user: { id: 'dana', ghlUserId: 'g-d' }, person: 'g-d', caller: 'abcd' }), true, 'MCP_TOKENS entry naming a person');
});

test('brain_snapshot and its view open only to people in BRAIN_SNAPSHOT_USERS', async () => {
  const { openStore } = setup(); const e = env({ BRAIN_SNAPSHOT_USERS: 'u_bbbbbbbbbb' });
  const rider = await makeKey(e, openStore, 'u_bbbbbbbbbb');
  const admin = await makeKey(e, openStore, 'u_aaaaaaaaaa');
  const names = async token => (await rpc(e, openStore, token, 'tools/list')).result.tools.map(tool => tool.name);
  const riderTools = await names(rider);
  assert.ok(riderTools.includes('brain_snapshot'));
  assert.deepEqual(riderTools.filter(name => name.startsWith('donut_')), ['donut_update_check'], 'only brain_snapshot and the update check, not the admin view');
  const listed = (await rpc(e, openStore, rider, 'tools/list')).result.tools.find(tool => tool.name === 'brain_snapshot');
  assert.equal(listed.annotations.readOnlyHint, true);
  assert.ok(listed._meta?.ui?.resourceUri || listed._meta?.['ui/resourceUri'], 'the tool points at its view');
  assert.ok(!(await names(admin)).includes('brain_snapshot'), 'another person is not enabled');
  assert.ok(!(await names(MCP_KEY)).includes('brain_snapshot'), 'the shared key is not enabled');
  // The view resource follows the tool.
  const resources = async token => (await rpc(e, openStore, token, 'resources/list')).result.resources.map(r => r.uri);
  assert.ok((await resources(rider)).includes('ui://a2z/brain.html'));
  assert.ok(!(await resources(admin)).includes('ui://a2z/brain.html'));
  assert.ok((await rpc(e, openStore, rider, 'resources/read', { uri: 'ui://a2z/brain.html' })).result.contents.length === 1);
  assert.equal((await rpc(e, openStore, admin, 'resources/read', { uri: 'ui://a2z/brain.html' })).error.code, -32002);
  // Calling it: the enabled person gets the snapshot (sections report their own status); others get Unknown tool.
  const snap = await call(e, openStore, rider, 'brain_snapshot', {});
  assert.ok(snap.result && !snap.result.isError, JSON.stringify(snap).slice(0, 300));
  assert.ok(['operating', 'joseMemory', 'callBrain'].every(key => key in snap.result.structuredContent));
  assert.equal((await call(e, openStore, admin, 'brain_snapshot', {})).error.message, 'Unknown tool');
  // Unset list: owner only, as before.
  assert.ok(!(await rpc(env(), openStore, rider, 'tools/list')).result.tools.some(tool => tool.name === 'brain_snapshot'));
});
