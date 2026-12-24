// "Have the AI write the bid": start, "is it ready", "use it". By voice end to end, and as MCP tools.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import mcp from '../netlify/functions/mcp.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { aiNotes, isAiAsk, isAiCheck, splitLead } from '../netlify/functions/lib/jose-ai.mjs';
import { detectIntent } from '../netlify/functions/lib/jose-desk.mjs';
import { deskRequest } from '../netlify/functions/lib/jose-desk-read.mjs';

const base = 'http://127.0.0.1:8888', address = '600 Town Center Dr, Costa Mesa, CA 92626';
const RUN = '2469fce3-ae54-4d08-bd4c-618f4828ea13';
const ready = { status: 'ready', runId: RUN, bid: 18631, cost: 8100, scopes: [{ title: 'INTERIOR DEMOLITION', lines: ['Remove carpet', 'Haul debris'], price: '$14,950' }, { title: 'GRADING', lines: ['Grade the lot'], price: '$3,681' }],
  questions: ['Is there an elevator?'], warnings: [], lessons: [] };
function desk({ old = false, blocked = '' } = {}) {
  const log = [], state = { bid: 'none', sheet: { sent: true, verified: true, updatedCells: 58 } };
  const respond = body => {
    log.push(body);
    const op = body.operation || body.action, { args } = body;
    if (op === 'read_job') return Response.json({ job: { id: 'opp1', name: address }, facts: [{ label: 'Current Desk stage', value: 'New Lead', source: 'Desk' }], links: [] });
    if (op === 'create_opportunity') {
      const missing = args.companyName || args.email ? [] : ['companyName or email'];
      if (missing.length) return Response.json({ missing_fields: missing }, { status: 422 });
      return Response.json(body.dryRun ? { preview: { outcome: 'new_opportunity', canConfirm: true, hash: 'd'.repeat(64), stage: 'New Lead' } } : { opportunityId: 'opp1' });
    }
    if (old) return Response.json({ error: 'Unsupported Desk action.' }, { status: 400 });
    if (op === 'ask_ai_start') {
      if (blocked) return Response.json({ error: blocked }, { status: 409 });
      if (!args.notes) return Response.json({ missing_fields: ['notes'] }, { status: 422 });
      state.bid = 'running';
      return Response.json({ status: 'running', runId: RUN, jobName: address });
    }
    if (op === 'ask_ai_read') return Response.json(state.bid === 'ready' ? ready : state.bid === 'failed' ? { status: 'failed', error: 'Gemini took too long. Try again.' } : { status: state.bid });
    if (op === 'write_bid') return Response.json(body.dryRun ? { preview: { action: op, canConfirm: true, jobName: address, lines: args.lines.split('\n'), price: '', missingPrice: true, hash: 'b'.repeat(64) } } : {});
    assert.equal(op, 'use_ai_bid');
    if (body.dryRun) return Response.json({ preview: { action: op, canConfirm: true, jobName: address, replaces: 1, fillsCostSheet: true, hash: 'c'.repeat(64) } });
    return Response.json({ jobId: 'opp1', jobName: address, bid: 18631, costSheet: state.sheet, hasCostSheet: true });
  };
  return { log, state, respond, ops: name => log.filter(b => (b.operation || b.action) === name) };
}
async function call(options) {
  const d = desk(options);
  const env = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'k', DATA_MODE: 'sample',
    ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-user', GHL_MARKETPLACE_ADMIN_USERS: 'ghl-user',
    GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345' };
  const context = { env, store: memoryStore(), async fetchImpl(url, init) {
    if (String(url) === 'https://desk.test/.netlify/functions/jarvis-actions') return d.respond(JSON.parse(init.body));
    if (String(url).includes('groq.com')) return Response.json({ choices: [{ message: { content: '{"job":"","change":"","contact":""}' } }] });
    throw new Error('Unexpected fetch ' + url);
  } };
  const send = (fn, path, body, headers) => fn(new Request(base + path, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), context).then(r => r.json());
  const { token } = await send(voice, '/api/voice', { action: 'start' }, { 'x-a2z-session': createMarketplaceSession({ userId: 'ghl-user', companyId: 'company', activeLocation: 'location' }, env).token });
  return { ...d, say: text => send(ask, '/api/ask', { action: 'turn', id: randomUUID(), text, history: [] }, { 'x-a2z-voice': token }).then(r => r.answer) };
}

test('one sentence starts it, "is it ready" reads it, "use it" saves it', async () => {
  const { say, state, ops } = await call();
  assert.match(await say('Jose, have the AI write the bid for 600 Town Center Dr: demo 2,400 square feet of carpet and T-bar ceiling'), /AI is writing the bid for 600 Town Center Dr.*about a minute/);
  assert.equal(ops('ask_ai_start')[0].args.notes, 'demo 2,400 square feet of carpet and T-bar ceiling');
  assert.match(await say('is it ready?'), /Not yet/);
  state.bid = 'ready';
  assert.match(await say('How about now, is the bid ready?'), /\$18,631\. interior demolition at \$14,950, grading at \$3,681\..*1 question.*elevator.*replaces the 1 scope.*fills the cost sheet.*Say use it/);
  assert.equal(ops('use_ai_bid').filter(b => !b.dryRun).length, 0, 'nothing saved before the yes');
  assert.match(await say('use it'), /^Saved\..*\$18,631.*cost sheet is filled.*Generate PDF.*Nothing went to the GC/);
  const [saved] = ops('use_ai_bid').filter(b => !b.dryRun);
  assert.deepEqual([saved.args.runId, saved.hash], [RUN, 'c'.repeat(64)]);
});

test('one request creates the opportunity, then the AI bid, with one confirm', async () => {
  const { say, ops } = await call();
  assert.match(await say('Create an opportunity for 600 Town Center Dr, Costa Mesa, CA 92626 and have the AI write the bid: demo 2,400 square feet of carpet'), /I still need the GC's company/);
  assert.match(await say('Lacy Construction (951) 454-5917'), /Say confirm.*Then I'll have the AI write the bid/);
  assert.equal(ops('ask_ai_start').length, 0);
  assert.match(await say('confirm'), /^Done\. I created the opportunity.*AI is writing the bid/);
  assert.deepEqual(ops('ask_ai_start')[0].args, { jobId: 'opp1', notes: 'demo 2,400 square feet of carpet' });
});

test('missing scope is asked for, changes start a new run, cancel leaves the proposal', async () => {
  const { say, state, ops } = await call();
  assert.match(await say('have AI write the bid for 600 Town Center Dr'), /What is the job\?/);
  assert.match(await say('Two story office, strip out all the drywall and flooring'), /AI is writing/);
  state.bid = 'ready';
  await say('is it done');
  assert.match(await say('add night work and a 6 man crew'), /AI is writing/);
  assert.equal(ops('ask_ai_start').at(-1).args.notes, 'Two story office, strip out all the drywall and flooring\nadd night work and a 6 man crew');
  state.bid = 'ready';
  await say('read me the bid');
  assert.match(await say('make it 20k'), /Say use it first/);
  assert.match(await say('cancel'), /left it/);
  assert.equal(ops('use_ai_bid').filter(b => !b.dryRun).length, 0);
});

test('scope told to Jose goes along when the AI takes over', async () => {
  const { say, ops } = await call();
  await say('write the bid for 600 Town Center Dr');
  await say('demolish exterior wall');
  assert.match(await say('have the AI price it'), /AI is writing/);
  assert.equal(ops('ask_ai_start')[0].args.notes, 'Demolish exterior wall');
});

test('failures and refusals are said plainly and save nothing', async () => {
  const a = await call();
  await a.say('have the AI write the bid for 600 Town Center Dr: demo carpet and base');
  a.state.bid = 'failed';
  assert.match(await a.say('is it ready'), /took too long.*try again/);
  assert.match(await a.say('try again'), /AI is writing/);
  const b = await call({ blocked: 'The job is at Proposal Sent, so the GC already has a proposal. Revise it in the Desk.' });
  assert.match(await b.say('have the AI write the bid for 600 Town Center Dr: demo carpet and base'), /GC already has a proposal.*No bid was started/);
  const c = await call({ old: true });
  assert.match(await c.say('have the AI write the bid for 600 Town Center Dr: demo carpet and base'), /needs its update first/);
  const d = await call();
  await d.say('have the AI write the bid for 600 Town Center Dr: demo carpet and base');
  d.state.bid = 'ready'; d.state.sheet = { sent: false, error: 'Make returned 500' };
  await d.say('is it ready');
  assert.match(await d.say('use it'), /^Saved.*cost sheet was not filled: Make returned 500/);
});

test('wording: AI requests are told apart from everything else', () => {
  for (const t of ['have the AI write the bid', 'ask AI for a bid on 9 Elm Ave', 'let Gemini price this job', 'make the proposal with AI', 'run the auto bid on 9 Elm Ave']) assert.equal(detectIntent(t), 'ai', t);
  for (const t of ['is the AI bid ready?', 'what did the AI bid?', 'read me the AI bid', 'show me the AI bid']) { assert.ok(isAiCheck(t), t); assert.equal(deskRequest(t), null, t); }
  for (const t of ['write the bid for 9 Elm Ave', 'draft an email about the AI bid', 'draft a change order on 9 Elm Ave with AI', 'how does the AI write bids?', 'what is the status of 9 Elm Ave']) assert.ok(!isAiAsk(t), t);
  assert.equal(aiNotes('ask AI for a bid on 9 Elm Ave', '9 Elm Ave'), '');
  assert.match(aiNotes('price the carpet demo with the AI'), /carpet demo/);
  assert.deepEqual(splitLead('create a lead for 9 Elm Ave with Acme Corp'), { lead: 'create a lead for 9 Elm Ave with Acme Corp', ai: '' });
});

test('MCP: jose_ai_bid starts and reads, then preview and confirm save it', async () => {
  const d = desk(), key = 'mcp-client-key-at-least-sixteen';
  const env = { MCP_KEY: key, DATA_MODE: 'sample', ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key', ESTIMATING_DASHBOARD_USER_ID: 'ghlUser123' };
  const rpc = (method, params, extra) => mcp(new Request('https://ops.example/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }),
    { env: { ...env, ...extra }, fetchImpl: async (_url, init) => d.respond(JSON.parse(init.body)) }).then(r => r.json());
  const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args }, { MCP_DESK_WRITE: 'on' })).result.structuredContent;
  assert.ok(!(await rpc('tools/list', {}, {})).result.tools.some(t => t.name === 'jose_ai_bid'), 'off unless Desk writes are on');
  assert.equal((await tool('jose_ai_bid', { action: 'start', jobId: 'opp1' })).status, 'needs_notes');
  assert.equal((await tool('jose_ai_bid', { action: 'start', jobId: 'opp1', notes: 'demo carpet' })).status, 'running');
  assert.equal(d.log.at(-1).action, 'jose_write');
  d.state.bid = 'ready';
  const bid = await tool('jose_ai_bid', { action: 'read', jobId: 'opp1' });
  assert.equal(bid.bid, 18631);
  const preview = await tool(bid.next.tool, bid.next.args);
  assert.ok(preview.ready);
  const done = await tool('jose_desk_confirm', { action: 'use_ai_bid', args: preview.args, hash: preview.hash, idempotencyKey: preview.idempotencyKey, userConfirmed: true });
  assert.equal(done.done, true);
  const chat = await tool('jose_chat', { message: 'have the AI write the bid for 600 Town Center Dr' });
  assert.deepEqual([chat.writeRefused, chat.suggestedTool], [true, 'jose_ai_bid']);
});
