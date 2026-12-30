import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import mcp from '../netlify/functions/mcp.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';

const key = 'person-token-for-mail-flags';
const shared = 'shared-token-for-mail-flags';
const id = 'INBOX:42:10';
const env = () => ({
  MCP_KEY: shared, MCP_MAIL_TOKEN: 'private-read-token', MCP_MAIL_FLAGS_TOKEN: 'private-flags-token',
  GHL_PIT_TOKEN: 'private-ghl-token', GHL_LOCATION_ID: 'flags-test-' + Math.random(),
  MCP_TOKENS: JSON.stringify([{ name: 'person', sha256: createHash('sha256').update(key).digest('hex'),
    scopes: ['mail:flags'], user: { id: 'person', ghlUserId: 'g-person' } }]),
});

function world(mode = '') {
  const calls = [];
  let read = false;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (url.hostname === 'services.leadconnectorhq.com') {
      return Response.json({ users: [{ id: 'g-person', email: 'person@example.test' }] });
    }
    calls.push({ path: url.pathname, method: init.method || 'GET', headers, body: init.body });
    const echo = { 'x-a2z-mailbox': mode === 'wrong-mailbox' ? 'other@example.test' : 'person@example.test' };
    if (url.pathname.endsWith('/flags/capabilities')) {
      if (mode === 'denied') return Response.json({ error: 'private-flags-token' }, { status: 403 });
      return Response.json({ personId: mode === 'wrong-person' ? 'g-other' : 'g-person',
        capabilities: mode === 'no-scope' ? [] : ['mail:set-read'] }, { headers: echo });
    }
    if (url.pathname.endsWith('/message')) {
      return Response.json({ id: url.searchParams.get('id'), flags: read ? ['\\Seen'] : [] },
        { headers: mode === 'bad-read-mailbox' ? { 'x-a2z-mailbox': 'other@example.test' } : echo });
    }
    if (url.pathname.endsWith('/flags')) {
      if (mode === 'write-denied') return Response.json({ error: 'private-flags-token' }, { status: 403 });
      if (mode !== 'not-applied' && mode !== 'lost-not-applied') read = JSON.parse(init.body).read;
      if (mode.startsWith('lost')) throw new Error('private-flags-token');
      return Response.json({ ok: true }, { headers: mode === 'wrong-write-mailbox'
        ? { 'x-a2z-mailbox': 'other@example.test' } : echo });
    }
    throw new Error('Unexpected endpoint');
  };
  return { calls, fetchImpl };
}

async function rpc(e, token, method, params, fetchImpl, audit = () => {}) {
  const response = await mcp(new Request('https://ops.example/mcp', { method: 'POST',
    headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env: e, fetchImpl, audit });
  return response.json();
}
const call = (e, token, w, args = { id, read: true }, audit) =>
  rpc(e, token, 'tools/call', { name: 'a2z_mail_set_read', arguments: args }, w.fetchImpl, audit);

test('person changes one message and verifies state without exposing credentials', async () => {
  clearUsersCache();
  const e = env(), w = world(), audit = [];
  const reply = await call(e, key, w, undefined, line => audit.push(line));
  assert.deepEqual(reply.result.structuredContent, { id, read: true });
  assert.deepEqual(w.calls.map(c => [c.method, c.path]), [
    ['GET', '/api/mcp/mail/flags/capabilities'], ['GET', '/api/mcp/mail/message'],
    ['POST', '/api/mcp/mail/flags'], ['GET', '/api/mcp/mail/message'],
  ]);
  assert.ok(w.calls.every(c => c.headers.get('x-a2z-mailbox') === 'person@example.test'));
  assert.equal(w.calls[0].headers.get('x-a2z-person-id'), 'g-person');
  assert.equal(w.calls[2].headers.get('authorization'), 'Bearer private-flags-token');
  assert.deepEqual(JSON.parse(w.calls[2].body), { id, read: true });
  const serialized = JSON.stringify([reply, audit]);
  for (const secret of [key, e.MCP_MAIL_TOKEN, e.MCP_MAIL_FLAGS_TOKEN, e.GHL_PIT_TOKEN]) assert.ok(!serialized.includes(secret));
  w.calls.length = 0;
  const noop = await call(e, key, w);
  assert.deepEqual(noop.result.structuredContent, { id, read: true });
  assert.ok(!w.calls.some(c => c.method === 'POST'));
  const unread = await call(e, key, w, { id, read: false });
  assert.deepEqual(unread.result.structuredContent, { id, read: false });
});

test('denied and cross-person capabilities or mailbox replies prevent writes', async () => {
  for (const mode of ['denied', 'wrong-person', 'wrong-mailbox', 'no-scope', 'bad-read-mailbox']) {
    const w = world(mode);
    const reply = await call(env(), key, w);
    assert.equal(reply.result.isError, true, mode);
    assert.ok(!w.calls.some(c => c.method === 'POST'), mode);
    assert.ok(!JSON.stringify(reply).includes('private-flags-token'), mode);
  }
});

test('shared callers, missing write configuration and invalid arguments cannot write', async () => {
  const e = env(), w = world();
  const sharedReply = await call(e, shared, w);
  assert.equal(sharedReply.error.message, 'Unknown tool');
  assert.equal(w.calls.length, 0);
  for (const args of [{ id, read: 'true' }, { id, read: true, mailbox: 'other@example.test' },
    { id: 'bad', read: true }, { id: 'INBOX:42:4294967296', read: true }]) {
    const reply = await call(e, key, w, args);
    assert.equal(reply.result.isError, true);
    assert.equal(w.calls.length, 0);
  }
  const off = { ...e, MCP_MAIL_FLAGS_TOKEN: '' };
  const list = await rpc(off, key, 'tools/list', {}, w.fetchImpl);
  assert.ok(!list.result.tools.some(t => t.name === 'a2z_mail_set_read'));
  assert.equal((await call(off, key, w)).error.message, 'Unknown tool');
});

test('lost replies are read back without repeating a write', async () => {
  for (const mode of ['lost', 'lost-not-applied', 'not-applied', 'write-denied', 'wrong-write-mailbox']) {
    const w = world(mode);
    const reply = await call(env(), key, w);
    assert.equal(w.calls.filter(c => c.method === 'POST').length, 1, mode);
    if (mode === 'lost') assert.deepEqual(reply.result.structuredContent, { id, read: true });
    else assert.equal(reply.result.isError, true, mode);
    assert.ok(!JSON.stringify(reply).includes('private-flags-token'), mode);
  }
});
