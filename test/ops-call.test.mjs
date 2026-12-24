// Calls and read marks. Twilio and HighLevel are fakes: no call is ever placed. Fixtures are sanitized.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';
import bridge from '../netlify/functions/call-bridge.mjs';
import { CALL_RATE, CALL_TTL, callKey, fromTwilio, personId } from '../netlify/functions/lib/ops-call.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const T = { dan: 'dispatcher-token-0123456789ab', cy: 'comms-token-0123456789abcdef', vera: 'viewer-token-0123456789abcd', eli: 'estimator-token-0123456789abc' }, KEY = 'main-mcp-key-at-least-sixteen', AUTH = 'sample-twilio-secret';
const tokens = [['dan', 'dispatcher'], ['cy', 'comms'], ['vera', 'viewer'], ['eli', 'estimator']].map(([id, role]) => ({ name: id, sha256: sha(T[id]), user: { id, display: id, role, ghlUserId: 'ghl-' + id } }));
const env = { MCP_KEY: KEY, MCP_TOKENS: JSON.stringify(tokens), DATA_MODE: 'sample', MCP_SEND: 'on', GHL_PIT_TOKEN: 'ghl-pit-sample-token-0123', URL: 'https://ops.example',
  TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: AUTH };
const NOON = Date.parse('2026-12-17T20:00:00Z');
const line = (phone_number, voice = true) => ({ phone_number, friendly_name: 'Office', capabilities: { voice } });

function world({ lines = [line('+15035550100')], contacts = [{ id: 'c1', contactName: 'Gail Sample', phone: '+15035550123' }], phone = '+1 503 555 0177', twilio } = {}) {
  const store = memoryAdapter(), calls = [], puts = [], audits = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    if (url.includes('/IncomingPhoneNumbers.json')) return Response.json({ incoming_phone_numbers: lines });
    if (url.includes('/users/')) return Response.json({ users: ['dan', 'cy', 'eli'].map(id => ({ id: 'ghl-' + id, name: id, email: id + '@example.test', phone })) });
    if (url.includes('/contacts/')) return Response.json({ contacts });
    if (url.endsWith('/Calls.json')) { calls.push(Object.fromEntries(new URLSearchParams(String(init.body)))); return twilio ? twilio() : Response.json({ sid: 'CA' + 'b'.repeat(32) }, { status: 201 }); }
    if (url.includes('/conversations/') && init.method === 'PUT') { puts.push([url, JSON.parse(init.body)]); return Response.json({ success: true }); }
    throw new Error('unexpected ' + url);
  };
  const call = async (token, name, args, { e = env, now = NOON } = {}) => {
    const response = await mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }),
      { env: e, fetchImpl, openStore: async () => store, audit: row => audits.push(JSON.stringify(row)), now: () => now });
    const out = await response.json();
    return out.error || out.result.isError ? { error: out.error?.message || out.result.content[0].text } : out.result.structuredContent;
  };
  const ring = (token, form = {}, { sign = AUTH, now = NOON, e = env, who = 'dan' } = {}) => {
    const url = 'https://ops.example/api/calls/bridge?p=' + personId(who) + '&c=' + token, body = new URLSearchParams({ CallSid: 'CA1', ...form });
    const text = url + [...body.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(x => x.join('')).join('');
    return bridge(new Request(url, { method: 'POST', body: String(body), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': createHmac('sha1', sign).update(text).digest('base64') } }), { env: e, openStore: async () => store, now });
  };
  return { call, ring, calls, puts, audits, store };
}

test('a call: preview calls nobody, one yes rings the staff phone, and the client is reached only after 1', async () => {
  const w = world(), seen = await w.call(T.dan, 'ops_call_preview', { to: '(503) 555-0123' });
  assert.deepEqual([seen.ok, seen.name, seen.to, seen.from.number, seen.yourPhone, seen.warnings], [true, 'Gail Sample', '+15035550123', '+15035550100', '***-***-0177', []]);
  assert.equal(w.calls.length, 0);
  assert.equal((await w.ring(seen.confirmToken)).status, 200); // not started yet
  assert.doesNotMatch(await (await w.ring(seen.confirmToken, { Digits: '1' })).text(), /<Dial/, 'a preview alone never connects');
  const started = await w.call(T.dan, 'ops_call_start', { confirmToken: seen.confirmToken });
  assert.equal(started.status, 'ringing_you');
  assert.deepEqual([w.calls[0].To, w.calls[0].From, w.calls[0].Url], ['+15035550177', '+15035550100', 'https://ops.example/api/calls/bridge?p=' + personId('dan') + '&c=' + seen.confirmToken]);
  const ask = await (await w.ring(seen.confirmToken)).text();
  assert.match(ask, /<Gather/); assert.match(ask, /\?p=[a-f0-9]{32}&amp;c=/); assert.doesNotMatch(ask, /<Dial|5550123/, 'a voicemail hears no full number and connects nobody');
  assert.doesNotMatch(await (await w.ring(seen.confirmToken, { Digits: '5' })).text(), /<Dial/);
  const joined = await (await w.ring(seen.confirmToken, { Digits: '1' })).text();
  assert.match(joined, /<Dial callerId="\+15035550100"[^>]*><Number>\+15035550123<\/Number>/); assert.doesNotMatch(joined, /record/i);
  assert.doesNotMatch(await (await w.ring(seen.confirmToken, { Digits: '1' })).text(), /<Dial/, 'connects once');
  assert.doesNotMatch(JSON.stringify(await w.store.getWithMetadata(callKey(personId('dan')))), /5550123|5550177|5550100/, 'the numbers leave the store');
  assert.doesNotMatch(w.audits.join(''), /5550123|5550177/); assert.ok(!w.audits.join('').includes(seen.confirmToken));
});

test('every call needs its own fresh yes: a token works once, for its person, for two minutes, and two presses place one call', async () => {
  const w = world(), token = async () => (await w.call(T.dan, 'ops_call_preview', { to: '5035550123' })).confirmToken;
  const a = await token();
  assert.match((await w.call(T.eli, 'ops_call_start', { confirmToken: a })).error, /already started|too old/);
  assert.match((await w.call(T.dan, 'ops_call_start', { confirmToken: a }, { now: NOON + CALL_TTL + 1 })).error, /too old/);
  assert.equal(w.calls.length, 0);
  const both = await Promise.all([1, 2].map(() => w.call(T.dan, 'ops_call_start', { confirmToken: a })));
  assert.equal(both.filter(x => x.ok).length, 1); assert.equal(w.calls.length, 1);
  assert.match((await w.call(T.dan, 'ops_call_start', { confirmToken: 'x'.repeat(43) })).error, /already started/);
  assert.ok((await w.call(T.dan, 'ops_call_start', { confirmToken: await token(), to: '5035550199' })).error);
  assert.ok((await w.call(T.dan, 'ops_call_start', {})).error);
  assert.equal(w.calls.length, 1);
  for (let i = 1; i < CALL_RATE.perMinute; i++) await w.call(T.dan, 'ops_call_start', { confirmToken: await token() });
  assert.match((await w.call(T.dan, 'ops_call_start', { confirmToken: await token() })).error, /Rate limit/);
});

test('calls are refused for shared keys, viewers, strangers, opt-outs, a missing staff phone, and when sending is off', async () => {
  const w = world(), ask = (token, args = { to: '5035550123' }, options) => w.call(token, 'ops_call_preview', args, options);
  assert.match((await ask(KEY)).error, /signed-in person/);
  assert.ok((await ask(T.vera)).error);
  assert.match((await ask(T.dan, { to: '5035550999' })).error, /No HighLevel contact/);
  for (const to of ['911', '+442071234567', '9005550123', '8765550123', '4165550123', '5035550123,5035550124']) assert.ok((await ask(T.dan, { to })).error, to);
  for (const off of [{ MCP_SEND: '' }, { TWILIO_AUTH_TOKEN: '' }, { URL: '' }, { URL: 'http://ops.example' }]) assert.ok((await ask(T.dan, undefined, { e: { ...env, ...off } })).error, JSON.stringify(off));
  const one = async (setup, args) => world(setup).call(T.dan, 'ops_call_preview', { to: '5035550123', ...args });
  assert.match((await one({ contacts: [{ id: 'c1', phone: '5035550123', dndSettings: { Call: { status: 'active' } } }] })).error, /opted out/);
  assert.match((await one({ contacts: [{ id: 'c1', phone: '5035550123', dndSettings: { Call: { status: 'permanent' } } }] })).error, /opted out/);
  assert.match((await one({ contacts: [{ id: 'c1', phone: '+44 503 555 0123' }] })).error, /No HighLevel contact/, 'a foreign number with the same ending is another person');
  assert.match((await one({ phone: '+1 876 555 0177' })).error, /not a US number/);
  assert.match((await one({ phone: null })).error, /profile has no US phone/);
  assert.match((await one({ phone: '5035550123' })).error, /your own phone/);
  assert.match((await one({ phone: '5035550100' })).error, /A2Z number itself/);
  assert.match((await one({ lines: [line('+15035550100', false)] })).error, /no number that can call/);
  const pick = await one({ lines: [line('+15035550100'), line('+15035550101')] });
  assert.deepEqual([pick.ok, pick.needsFrom, pick.lines.length, pick.confirmToken], [false, true, 2, undefined]);
  assert.equal((await one({ lines: [line('+15035550100'), line('+15035550101')] }, { from: '5035550101' })).from.number, '+15035550101');
  assert.match((await one({}, { from: '5035550188' })).message, /not in the A2Z Twilio account/);
});

test('Twilio trouble is told as it is, and the token is not reused', async () => {
  for (const [twilio, words] of [[() => Response.json({ code: 21210 }, { status: 400 }), /refused the call \(code 21210\)/], [() => new Response('', { status: 503 }), /may or may not ring/], [() => { throw new Error('reset'); }, /may or may not ring/]]) {
    const w = world({ twilio }), { confirmToken } = await w.call(T.dan, 'ops_call_preview', { to: '5035550123' });
    assert.match((await w.call(T.dan, 'ops_call_start', { confirmToken })).error, words);
    assert.match((await w.call(T.dan, 'ops_call_start', { confirmToken })).error, /already started/);
    assert.equal(w.calls.length, 1);
  }
});

test('the bridge answers only Twilio, and only while the call is open', async () => {
  const w = world(), { confirmToken } = await w.call(T.dan, 'ops_call_preview', { to: '5035550123' });
  await w.call(T.dan, 'ops_call_start', { confirmToken });
  assert.equal((await w.ring(confirmToken, { Digits: '1' }, { sign: 'wrong-secret' })).status, 403);
  assert.equal((await w.ring('short')).status, 403);
  assert.equal((await w.ring(confirmToken, {}, { e: { ...env, URL: 'https://other.example' } })).status, 403);
  assert.match(await (await w.ring(confirmToken)).text(), /<Gather/);
  assert.doesNotMatch(await (await w.ring(confirmToken, { Digits: '1' }, { who: 'eli' })).text(), /<Dial/);
  assert.equal((await bridge(new Request('https://ops.example/api/calls/bridge?p=' + personId('dan') + '&c=' + confirmToken), { env })).status, 405);
  assert.doesNotMatch(await (await w.ring(confirmToken, { Digits: '1' }, { now: NOON + CALL_TTL + 1 })).text(), /<Dial/);
  assert.doesNotMatch(await (await w.ring(confirmToken, { Digits: '1' }, { e: { ...env, MCP_SEND: '' } })).text(), /<Dial/);
  // The worked example in Twilio's own documentation.
  assert.equal(fromTwilio({ TWILIO_AUTH_TOKEN: '12345' }, 'https://example.com/myapp.php?foo=1&bar=2', new URLSearchParams({ CallSid: 'CA1234567890ABCDE', Caller: '+14158675310', Digits: '1234', From: '+14158675310', To: '+18005551212' }), 'L/OH5YylLD5NRKLltdqwSvS0BnU='), true);
});

test('mark read and unread writes one count to one conversation', async () => {
  const w = world();
  assert.equal((await w.call(T.cy, 'ops_conversation_mark', { id: 'conv-sample-1', read: true })).unread, false);
  assert.equal((await w.call(T.cy, 'ops_conversation_mark', { id: 'conv-sample-1', read: false })).unread, true);
  assert.deepEqual(w.puts.map(([url, body]) => [new URL(url).pathname, body.unreadCount]), [['/conversations/conv-sample-1', 0], ['/conversations/conv-sample-1', 1]]);
  for (const args of [{ id: '../users', read: true }, { id: 'conv-sample-1' }, { id: 'conv-sample-1', read: 'yes' }]) assert.ok((await w.call(T.cy, 'ops_conversation_mark', args)).error);
  assert.ok((await w.call(T.dan, 'ops_conversation_mark', { id: 'conv-sample-1', read: true })).error, 'needs a role that reads the texts');
  assert.ok((await w.call(T.cy, 'ops_conversation_mark', { id: 'conv-sample-1', read: true }, { e: { ...env, MCP_SEND: '' } })).error);
  assert.equal(w.puts.length, 2);
});
