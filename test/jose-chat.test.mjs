import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import mcp from '../netlify/functions/mcp.mjs';
import { joseActions } from '../netlify/functions/lib/jose-mcp.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';

const key = 'mcp-client-key-at-least-sixteen';
const desk = { ESTIMATING_URL: 'https://desk.example', ESTIMATING_ACTION_KEY: 'desk-key-0123456789', ESTIMATING_DASHBOARD_USER_ID: 'ghlUser123' };
const base = { MCP_KEY: key, DATA_MODE: 'sample', ...desk };
const calls = [];
const fetchImpl = async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : {};
  calls.push({ url: String(url), method: init?.method, body });
  if (String(url).includes('jarvis-actions') && body.action === 'read_job') {
    return Response.json({ job: { id: 'j1', name: '123 Main St' }, facts: [{ label: 'Current Desk stage', value: 'Contacted', source: 'GHL' }], total: 1 });
  }
  throw new Error('unexpected ' + url);
};
const rpc = (method, params, env = base, token = key) => mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env, fetchImpl }).then(r => r.json());
const chat = (args, env, token) => rpc('tools/call', { name: 'jose_chat', arguments: args }, env, token);
const text = out => out.result.content[0].text;
const entry = joseActions.find(action => action.name === 'jose_chat');
const run = (args, extra = {}) => entry.run(args, { env: base, fetchImpl, caller: 'c' + Math.random(), ...(extra.caller ? { caller: extra.caller } : {}), chatTest: { ask: extra.ask, timeoutMs: extra.timeoutMs } });
const quiet = fn => { const original = console.info; console.info = () => {}; return fn().finally(() => { console.info = original; }); };

test('answers a Desk question with the verified read and returns a conversationId', async () => {
  const out = (await chat({ message: "what's the status of 123 Main St", conversationId: 'abc-123' })).result.structuredContent;
  assert.match(out.reply, /Contacted/);
  assert.equal(out.verified, true);
  assert.equal(out.jobId, 'j1');
  assert.equal(out.conversationId, 'abc-123');
  assert.equal(out.pending, false);
  assert.match((await run({ message: 'what can you do?' })).conversationId, /^[\da-f-]{36}$/);
  assert.match((await run({ message: 'what can you do?' })).reply, /I never send email/);
});

test('free-form questions go to the existing reasoning path with no tools; the reply is capped at 8000 chars', async () => {
  const seen = [];
  const ask = async (ctx, question, history, preset, hints) => { seen.push({ question, history }); return { answer: 'x'.repeat(20000) }; };
  const out = await run({ message: 'how is the funnel doing?' }, { ask });
  assert.equal(out.reply.length, 8000);
  assert.equal(out.truncated, true);
  assert.deepEqual(seen, [{ question: 'how is the funnel doing?', history: [] }]);
  await assert.rejects(run({ message: 'how is the funnel doing?' }), /not set up/);
});

test('input is bounded: empty, oversize, bad ids, and the schema takes no other free text', async () => {
  for (const args of [{}, { message: '' }, { message: '   ' }, { message: 5 }, { message: 'x'.repeat(2001) }, { message: 'hi', conversationId: 'a b' }, { message: 'hi', jobId: 'x'.repeat(65) }]) {
    assert.equal((await chat(args)).result.isError, true, JSON.stringify(args).slice(0, 40));
  }
  assert.equal(entry.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(entry.inputSchema.properties), ['message', 'conversationId', 'jobId']);
  assert.deepEqual(entry.inputSchema.required, ['message']);
  assert.equal(entry.inputSchema.properties.message.maxLength, 2000);
});

test('auth: no token is 401; a token without desk:read does not see the tool; one with it does', async () => {
  const sha = value => createHash('sha256').update(value).digest('hex');
  const readerToken = 'reader-token-0123456789abcdef', reportToken = 'report-token-0123456789abcdef';
  const env = { ...base, MCP_TOKENS: JSON.stringify([{ name: 'r', sha256: sha(readerToken), scopes: ['desk:read'] }, { name: 'p', sha256: sha(reportToken), scopes: ['report:read'] }]) };
  const noAuth = await mcp(new Request('https://ops.example/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), { env, fetchImpl });
  assert.equal(noAuth.status, 401);
  assert.equal((await chat({ message: 'hi' }, env, reportToken)).error.message, 'Unknown tool');
  assert.ok(!(await rpc('tools/list', {}, env, reportToken)).result.tools.some(tool => tool.name === 'jose_chat'));
  assert.match(text(await chat({ message: 'what can you do?' }, env, readerToken)), /Right now I can/);
});

test('a request to change something is refused with a read-back and never reaches the Desk', async () => {
  const env = { ...base, MCP_DESK_WRITE: 'on' };
  const mark = calls.length;
  for (const message of ['create a change order on 123 Main St for an extra wall', 'start the estimate on 123 Main St', 'generate the proposal for 123 Main St', 'move 123 Main St to Contacted']) {
    const out = (await chat({ message }, env)).result.structuredContent;
    assert.equal(out.writeRefused, true, message);
    assert.match(out.reply, /nothing was written/i);
    assert.match(out.reply, /jose_desk_preview/);
    assert.match(out.reply, /say confirm/);
    assert.equal(out.suggestedTool, 'jose_desk_preview');
  }
  const send = (await chat({ message: 'send the proposal to the GC' }, env)).result.structuredContent;
  assert.equal(send.writeRefused, true);
  assert.match(send.reply, /never send anything to a GC/);
  assert.equal((await chat({ message: 'confirm' }, env)).result.structuredContent.writeRefused, true);
  assert.equal((await chat({ message: 'draft an email to Sam about the bid' }, env)).result.structuredContent.writeRefused, true);
  assert.equal(calls.length, mark, 'no Desk call for any of these');
  const off = (await chat({ message: 'create a change order on 123 Main St' }, base)).result.structuredContent;
  assert.match(off.reply, /turned off/);
  assert.equal(off.suggestedTool, null);
});

test('everything jose_chat sends to the Desk is a read; the module never calls a write', async () => {
  await run({ message: "what's the status of 123 Main St" });
  await run({ message: 'show the cost sheet for 123 Main St' });
  const desk = calls.filter(call => call.url.includes('jarvis-actions'));
  assert.ok(desk.length >= 2);
  assert.ok(desk.every(call => call.body.action === 'read_job' && call.body.dryRun === undefined));
  const source = readFileSync(new URL('../netlify/functions/lib/jose-chat.mjs', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(source, /createOpportunity|deskAction|joseDesk\(|estimating-actions|jarvis-execute|userConfirmed/);
  assert.equal(entry.annotations.readOnlyHint, true);
  assert.equal(entry.risk, 'read');
});

test('a slow reply stops at the time bound and says so; no reply is invented', async () => {
  const ask = () => new Promise(() => {});
  const started = Date.now();
  await assert.rejects(quiet(() => run({ message: 'how is the funnel doing?' }, { ask, timeoutMs: 60 })), /did not answer within/);
  assert.ok(Date.now() - started < 2000);
});

test('rate limit per token and sanitized errors', async () => {
  const caller = 'limited-caller';
  const ask = async () => ({ answer: 'ok' });
  for (let i = 0; i < 20; i++) await run({ message: 'how is the funnel?' }, { ask, caller });
  await assert.rejects(run({ message: 'how is the funnel?' }, { ask, caller }), /Too many messages/);
  assert.equal((await run({ message: 'how is the funnel?' }, { ask, caller: 'someone-else' })).reply, 'ok');
  const boom = (await chat({ message: 'how is the funnel?' }, { ...base, GROQ_API_KEY: 'k', VOICE_APPROVED_REASONING: 'groq' })).result;
  assert.doesNotMatch(JSON.stringify(boom), /GROQ|stack|at \w+ \(/);
});

test('message text is not logged', async () => {
  const lines = [];
  const original = console.info;
  console.info = (...args) => lines.push(args.join(' '));
  try { await run({ message: "what's the status of 123 Main St secret-phrase" }); } finally { console.info = original; }
  const mine = lines.filter(line => line.includes('jose_chat'));
  assert.equal(mine.length, 1);
  assert.match(mine[0], /"status":"ok"/);
  assert.doesNotMatch(lines.join('\n'), /secret-phrase/);
});

test('identity: empty directory uses the operator; with users the token must name an active person', async () => {
  const noOperator = { ...base, ESTIMATING_DASHBOARD_USER_ID: '' };
  assert.match(text(await chat({ message: 'what can you do?' }, noOperator)), /No Desk operator/);
  const sha = value => createHash('sha256').update(value).digest('hex');
  const tokens = { ada: 'ada-token-0123456789abcdef', free: 'free-token-0123456789abcdefgh', gone: 'gone-token-0123456789abcdefgh' };
  const users = [{ uid: 'u_aaaaaaaaaa', name: 'Ada', ghlUserId: 'ghlAda', deskAdmin: false, roles: [], active: true },
    { uid: 'u_cccccccccc', name: 'Cy', ghlUserId: 'ghlCy', deskAdmin: true, roles: ['admin'], active: false }];
  const scopes = ['desk:read'];
  const env = { ...base, A2Z_USERS: JSON.stringify(users), MCP_TOKENS: JSON.stringify([{ name: 'ada', sha256: sha(tokens.ada), scopes, ghlUserId: 'ghlAda' },
    { name: 'free', sha256: sha(tokens.free), scopes }, { name: 'gone', sha256: sha(tokens.gone), scopes, ghlUserId: 'ghlCy' }]) };
  clearUsersCache();
  try {
    assert.match(text(await chat({ message: "what's the status of 123 Main St" }, env)), /not linked to a person/);
    assert.match(text(await chat({ message: "what's the status of 123 Main St" }, env, tokens.free)), /not linked to a person/);
    assert.match(text(await chat({ message: "what's the status of 123 Main St" }, env, tokens.gone)), /not active/);
    assert.equal((await chat({ message: "what's the status of 123 Main St" }, env, tokens.ada)).result.structuredContent.verified, true);
    assert.equal(calls.at(-1).body.actor, 'ghlAda');
  } finally { clearUsersCache(); }
});

test('tools/list and jose_capabilities show jose_chat', async () => {
  const tool = (await rpc('tools/list', {})).result.tools.find(item => item.name === 'jose_chat');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.match(tool.description, /plain words/);
  const caps = (await rpc('tools/call', { name: 'jose_capabilities', arguments: {} }, base)).result.structuredContent;
  assert.equal(caps.can.chat, true);
  assert.ok(caps.list.some(item => /jose_chat/.test(item)));
  assert.ok(!(await rpc('tools/list', {}, { MCP_KEY: key, DATA_MODE: 'sample' })).result.tools.some(item => item.name === 'jose_chat'));
});
