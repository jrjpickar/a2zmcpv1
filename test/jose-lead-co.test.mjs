import assert from 'node:assert/strict';
import test from 'node:test';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { deskRead, deskRequest, FLOW_TEXT, nextStep } from '../netlify/functions/lib/jose-desk-read.mjs';
import { detectIntent, followUpIntent, joseDesk, leadFields } from '../netlify/functions/lib/jose-desk.mjs';
import { post } from './jarvis-helpers.mjs';

// Regression: "Hey Jose, can you create a new lead ... for 234 Test St" was read as a status lookup
// ("I could not find a matching record"), and "I want you to create one" repeated the lookup.
const slackMessage = 'Hey Jose, can you create a new lead for me in the estimating desk for 234 Test St? Client is Art Vasquez';
const hash = 'd'.repeat(64);
const admin = { admin: true, mailbox: false };
const wiring = { ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key' };

function desk(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(String(url), 'https://desk.test/.netlify/functions/jarvis-actions');
    const body = JSON.parse(init.body);
    calls.push(body);
    return respond(body);
  };
  return { calls, ctx: { env: wiring, fetchImpl, actor: 'u1', access: admin, now: () => 1000 } };
}
const goodLead = body => body.dryRun
  ? Response.json({ preview: { outcome: 'new_opportunity', canConfirm: true, hash, stage: 'New Lead' } })
  : Response.json({ opportunityId: 'opp1' });

test('lead and greeting intents', () => {
  assert.equal(detectIntent(slackMessage), 'lead');
  assert.equal(detectIntent('Jose, create a lead for 234 Test St'), 'lead');
  assert.equal(detectIntent('add a new opportunity at 9 Elm Ave for Acme Builders'), 'lead');
  // Other write intents keep their own meaning.
  assert.equal(detectIntent('draft a change order on 123 Main for the back wall'), 'change');
  assert.equal(detectIntent('start the estimate on 9 Elm'), 'proposal');
  // Questions are never writes, with or without a greeting.
  assert.equal(detectIntent('how many leads did we create this week'), null);
  assert.equal(detectIntent('Hey Jose, how many leads did we create this week?'), null);
  assert.notEqual(detectIntent('Hey Jose, what is the status of the change order for 123 Main St?'), 'change');
  assert.equal(detectIntent('hi Jose, which change orders are open on 123 Main St'), null);
  assert.equal(detectIntent('Hey Jose, can you draft a change order for 234 Test St for extra drywall'), 'change');
});

test('lead fields come from the sentence and unknown words are left out', () => {
  assert.deepEqual(leadFields(slackMessage), { address: '234 Test St', firstName: 'Art', lastName: 'Vasquez' });
  assert.deepEqual(leadFields('the client is Acme Builders Inc, email bids@acme.test, phone (213) 555-0142'),
    { email: 'bids@acme.test', phone: '(213) 555-0142', companyName: 'Acme Builders Inc' });
  assert.deepEqual(leadFields('GC is Hensel Phelps at 9 Elm Ave, project is Elm Remodel, due 2026-12-15, rebid'),
    { address: '9 Elm Ave', companyName: 'Hensel Phelps', projectName: 'Elm Remodel', dueDate: '2026-12-15', rebid: true });
  assert.deepEqual(leadFields('nothing useful here'), {});
});

test('the read router no longer takes a greeted write for a lookup', () => {
  assert.equal(deskRequest(slackMessage, '', null), null);
  assert.deepEqual(deskRequest('Hey Jose, can you cancel the 123 Main St bid', '', null), { unsupported: true });
  // Reads still read.
  assert.equal(deskRequest('Hey Jose, what is the status of 234 Test St?', '', null).query, '234 Test St');
});

test('lead: preview, then confirm replays the hash and idempotency key, and a repeat confirm does nothing', async () => {
  const { calls, ctx } = desk(goodLead);
  const first = await joseDesk(slackMessage, null, ctx);
  assert.match(first.answer, /^Got it\. I'll create a new opportunity for 234 Test St \(Art Vasquez\) at New Lead\. Nothing goes to the GC\. Say confirm/);
  assert.deepEqual(calls[0], { dryRun: true, args: { address: '234 Test St', firstName: 'Art', lastName: 'Vasquez' }, actor: 'u1', action: 'create_opportunity' });
  assert.equal(calls.length, 1);
  const done = await joseDesk('confirm', first.pending, ctx);
  assert.match(done.answer, /^Done\. I created the opportunity for 234 Test St/);
  assert.equal(done.pending, null);
  assert.deepEqual(calls[1], { dryRun: false, args: calls[0].args, hash, idempotencyKey: first.pending.idempotencyKey, actor: 'u1', action: 'create_opportunity' });
  assert.equal(await joseDesk('confirm', null, ctx), null);
  assert.equal(calls.length, 2);
});

test('lead: missing address, missing Desk fields and "create one" keep what was heard', async () => {
  const { calls, ctx } = desk(body => body.args.email
    ? goodLead(body)
    : Response.json({ missing_fields: ['companyName or email', 'contactId, phone, or email'] }, { status: 422 }));
  const asked = await joseDesk('Jose, create a new lead', null, ctx);
  assert.equal(asked.answer, "Sure, what's the job address for the new lead?");
  assert.equal(calls.length, 0);
  const second = await joseDesk('234 Test St, client is Art Vasquez', null, { ...ctx, lastState: asked.state });
  assert.match(second.answer, /I still need the GC's company or email and a phone number or email for the contact\. .*haven't created anything/);
  assert.equal(second.pending, null);
  // A bare answer keeps the lead going. So does "I want you to create one".
  assert.equal(followUpIntent('art@vasquez.test', second.state, 1000), 'lead');
  assert.equal(followUpIntent('I want you to create one', second.state, 1000), 'lead');
  assert.equal(followUpIntent('what is the weather', second.state, 1000), null);
  assert.equal(followUpIntent('art@vasquez.test', second.state, 1000 + 11 * 60000), null);
  const third = await joseDesk('email is art@vasquez.test', null, { ...ctx, lastState: second.state });
  assert.deepEqual(calls.at(-1).args, { address: '234 Test St', firstName: 'Art', lastName: 'Vasquez', email: 'art@vasquez.test' });
  assert.match(third.answer, /^Got it\. I'll create a new opportunity for 234 Test St \(Art Vasquez, art@vasquez\.test\)/);
  assert.ok(third.pending);
});

test('lead: duplicates, rebids, Desk errors and non-admins never create', async () => {
  const dup = desk(() => Response.json({ preview: { outcome: 'duplicate', canConfirm: false, existing: { id: 'x', name: '234 Test St', stage: 'Proposal Sent' } } }));
  const duplicate = await joseDesk(slackMessage, null, dup.ctx);
  assert.match(duplicate.answer, /already has this one: 234 Test St, Proposal Sent\. I didn't create anything\./);
  assert.equal(duplicate.pending, null);

  const rebid = desk(body => body.args.rebid
    ? goodLead(body)
    : Response.json({ preview: { outcome: 'rebid_warning', canConfirm: false, rebidRequired: true, closedMatches: [{ name: '234 Test St', status: 'lost' }] } }, { status: 409 }));
  const warned = await joseDesk(slackMessage, null, rebid.ctx);
  assert.match(warned.answer, /closed opportunity at 234 Test St: 234 Test St, lost\. If this is a rebid, just say rebid/);
  assert.equal(warned.pending, null);
  const again = await joseDesk('it is a rebid', null, { ...rebid.ctx, lastState: warned.state });
  assert.match(again.answer, /marked as a rebid/);
  assert.ok(again.pending);

  const down = desk(() => new Response('nope', { status: 500 }));
  const failed = await joseDesk(slackMessage, null, down.ctx);
  assert.match(failed.answer, /did not return a booking result\. I didn't create anything\./);
  assert.equal(failed.pending, null);

  const blocked = desk(goodLead);
  const noAccess = await joseDesk(slackMessage, null, { ...blocked.ctx, access: { admin: false } });
  assert.match(noAccess.answer, /only do leads, change orders, estimates and proposals for admins/);
  assert.equal(blocked.calls.length, 0);

  // A confirm that finds the Desk changed returns a new preview, not a write.
  const moved = desk(body => body.dryRun ? goodLead(body) : Response.json({ preview: { outcome: 'new_opportunity', canConfirm: true, hash: 'e'.repeat(64) } }, { status: 409 }));
  const preview = await joseDesk(slackMessage, null, moved.ctx);
  const changed = await joseDesk('confirm', preview.pending, moved.ctx);
  assert.match(changed.answer, /^Heads up, the Desk changed since the preview\. Got it\. I'll create/);
  assert.equal(changed.pending.hash, 'e'.repeat(64));
  assert.notEqual(changed.pending.idempotencyKey, preview.pending.idempotencyKey);
});

test('change order: a missing job is asked for once, and the address alone finishes the request', async () => {
  const job = { id: 'job1', name: '234 Test St', stage: 'Job Awarded', score: 3, pipeline: 'demo', pipelineName: 'Jobs' };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (String(url) === 'https://edge.test/v1/jobs/search') { calls.push({ search: body }); return Response.json({ jobs: [job] }); }
    calls.push(body);
    return Response.json({ preview: { action: 'draft_change_order', jobId: 'job1', jobName: job.name, canConfirm: true, coName: 'Change Order #1 - 234 Test St', dueDate: '2026-12-10', hash } });
  };
  const ctx = { env: { ...wiring, EDGE_URL: 'https://edge.test', EDGE_KEY: 'k' }, fetchImpl, actor: 'u1', access: admin, now: () => 1000,
    extract: async text => (/Test St/.test(text) ? { job: '234 Test St', change: '' } : { job: '', change: 'the extra back wall' }) };
  const asked = await joseDesk('Hey Jose, can you draft a change order for the extra back wall', null, ctx);
  assert.match(asked.answer, /^Sure\. Which job is the change order for\?/);
  assert.equal(asked.state.joseNeedsJob, true);
  assert.equal(asked.state.joseChange, 'the extra back wall');
  assert.equal(followUpIntent('234 Test St', asked.state, 1000), 'change');
  assert.equal(followUpIntent('thanks', asked.state, 1000), null);
  const done = await joseDesk('234 Test St', null, { ...ctx, lastState: asked.state });
  assert.match(done.answer, /^Okay, I'll draft Change Order #1 - 234 Test St, due .*The change is: the extra back wall\./);
  assert.equal(calls.find(c => c.args)?.args.description, 'the extra back wall');
  assert.equal(done.state.joseNeedsJob, undefined);
});

// The same requests through the chat handler, as Slack and the dashboard send them.
const env = { GHL_SESSION_SECRET: 's'.repeat(32), GHL_APP_SHARED_SECRET: 'local-fixture', GHL_MARKETPLACE_COMPANY_ID: 'company',
  GHL_LOCATION_ID: 'loc', GHL_MARKETPLACE_ALLOWED_USERS: 'first', GHL_MARKETPLACE_ADMIN_USERS: 'first',
  ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'local-fixture', GROQ_API_KEY: 'fixture' };
const signIn = createMarketplaceSession({ userId: 'first', companyId: 'company', activeLocation: 'loc' }, env).token;
function chat(respond, extracted = { job: '', change: '' }) {
  const calls = [], store = memoryAdapter();
  const handler = createJarvisHandler({ env, openStore: async () => store,
    classifier: async () => assert.fail('Desk requests must skip model classification'),
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).hostname === 'api.groq.com') return Response.json({ choices: [{ message: { content: JSON.stringify(extracted) } }] });
      assert.equal(String(url), 'https://desk.test/.netlify/functions/jarvis-actions');
      const body = JSON.parse(init.body);
      calls.push(body);
      return respond(body);
    } });
  const send = async (prompt, threadId) => (await handler(post('/api/jarvis',
    { role: 'main', prompt, ...(threadId ? { threadId } : { newThread: true }) }, { 'x-a2z-session': signIn }))).json();
  return { calls, send };
}

test('chat: the Slack lead request previews, "create one" follows up, and only an exact confirm writes', async () => {
  const { calls, send } = chat(body => body.action === 'create_opportunity'
    ? (body.dryRun && !body.args.email
      ? Response.json({ missing_fields: ['companyName or email'] }, { status: 422 })
      : goodLead(body))
    : assert.fail('No lookup for a lead: ' + body.action));
  const first = await send(slackMessage);
  assert.match(first.answer, /I still need the GC's company or email/);
  assert.equal(calls[0].args.address, '234 Test St');
  assert.equal(calls[0].actor, 'first');
  const second = await send('I want you to create one', first.threadId);
  assert.match(second.answer, /I still need the GC's company or email/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.address, '234 Test St');
  const third = await send('the email is art@vasquez.test', first.threadId);
  assert.match(third.answer, /Say confirm and I'll create it/);
  assert.equal(calls.filter(call => call.action === 'create_opportunity' && !call.dryRun).length, 0);
  const premature = await send('confirm the lead', first.threadId);
  assert.doesNotMatch(premature.answer, /I created/);
  assert.equal(calls.filter(call => call.action === 'create_opportunity' && call.dryRun === false).length, 0);
  const written = await send('confirm', first.threadId);
  assert.match(written.answer, /^Done\. I created the opportunity for 234 Test St/);
  const write = calls.at(-1);
  assert.equal(write.dryRun, false);
  assert.equal(write.hash, hash);
  assert.equal(write.args.email, 'art@vasquez.test');
});

test('chat: a greeted change order request reaches the Desk preview', async () => {
  const address = '234 Test St';
  const { calls, send } = chat(body => {
    if (body.action === 'read_job') return Response.json({ job: { id: 'job1', name: address }, facts: [], links: [] });
    return Response.json({ preview: { action: 'draft_change_order', jobId: 'job1', jobName: address, canConfirm: true, coName: 'Change Order #1 - ' + address, dueDate: '2026-12-10', hash } });
  }, { job: address, change: 'extra drywall demo' });
  const reply = await send('Hey Jose, can you draft a change order for ' + address + ' for extra drywall demo');
  assert.match(reply.answer, /^Okay, I'll draft Change Order #1 - 234 Test St, due .*The change is: extra drywall demo\./);
  const preview = calls.at(-1);
  assert.equal(preview.operation, 'draft_change_order');
  assert.equal(preview.dryRun, true);
  assert.equal(preview.args.jobId, 'job1');
  assert.equal(calls.filter(call => call.action === 'jose_write' && !call.dryRun).length, 0);
});

test('a new lead with an address wins over a change order in progress, a bare "create the opportunity" does not', async () => {
  const { calls, ctx } = desk(goodLead);
  const state = { joseIntent: 'change', joseAt: 1000, jobId: 'job1' };
  const lead = await joseDesk('create a new lead for 234 Test St', null, { ...ctx, lastState: state });
  assert.match(lead.answer, /^Got it\. I'll create a new opportunity for 234 Test St/);
  assert.equal(calls[0].action, 'create_opportunity');
  const stays = await joseDesk("Just create the opportunity don't write it yet", null, { ...ctx, lastState: state, resolveJob: async () => ({ verified: false, answer: 'resolver reached' }) });
  assert.equal(stays.answer, 'resolver reached');
  assert.equal(calls.length, 1);
});

// Latency. Each model call and each Desk call on the way to a spoken answer is time the caller waits in silence.
test('latency: estimate, cost sheet, proposal and stage requests never wait on the model', async () => {
  for (const text of ['start the estimate on 234 Test St', 'fill the cost sheet for 234 Test St', 'generate the proposal for 234 Test St', 'move 234 Test St to contacted']) {
    const calls = [];
    const { ctx } = desk(() => Response.json({ preview: { action: 'x', jobName: '234 Test St', canConfirm: true, hash } }));
    const out = await joseDesk(text, null, { ...ctx, scoped: true,
      extract: async () => { calls.push('model'); return { job: '', change: '' }; },
      resolveJob: async () => ({ verified: true, answer: '', state: { view: 'status', jobId: 'job1' } }) });
    assert.deepEqual(calls, [], text);
    assert.ok(out.pending, text);
  }
});

test('latency: a change order with an address looks the job up while the model extracts the change', async () => {
  const order = [];
  let releaseModel;
  const modelGate = new Promise(resolve => { releaseModel = resolve; });
  const { ctx } = desk(() => Response.json({ preview: { action: 'draft_change_order', jobName: '234 Test St', canConfirm: true, coName: 'Change Order #1', dueDate: '2026-12-10', hash } }));
  const running = joseDesk('Jose, draft a change order on 234 Test St for the extra back wall', null, { ...ctx, scoped: true,
    extract: async () => { order.push('model started'); await modelGate; order.push('model done'); return { job: '234 Test St', change: 'the extra back wall' }; },
    resolveJob: async () => { order.push('lookup'); return { verified: true, answer: '', state: { view: 'status', jobId: 'job1' } }; } });
  await new Promise(resolve => setTimeout(resolve, 20));
  // The lookup went out first and has finished while the model is still thinking.
  assert.deepEqual(order, ['lookup', 'model started']);
  releaseModel();
  const out = await running;
  assert.match(out.answer, /The change is: the extra back wall\./);
});

test('latency: a slow extraction provider on a voice call falls back to pattern matching within its budget', async () => {
  const { randomUUID } = await import('node:crypto');
  const { default: voice } = await import('../netlify/functions/voice.mjs');
  const { default: ask } = await import('../netlify/functions/ask.mjs');
  const { memoryStore } = await import('../netlify/functions/lib/voice/state.mjs');
  const base = 'http://127.0.0.1:8888';
  const voiceEnv = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq',
    GROQ_API_KEY: 'test-groq', DATA_MODE: 'sample', VOICE_EXTRACT_TIMEOUT_MS: '300', EDGE_URL: 'https://edge.test', EDGE_KEY: 'k', ...wiring };
  const job = { id: 'job1', name: '234 Test St', stage: 'Job Awarded', score: 3, pipeline: 'demo', pipelineName: 'Jobs' };
  const context = { env: voiceEnv, store: memoryStore(), async fetchImpl(url, options) {
    if (String(url).includes('groq.com')) {
      // A provider that never answers until it is told to stop.
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
    }
    if (String(url) === 'https://edge.test/v1/jobs/search') return Response.json({ jobs: [job] });
    const body = JSON.parse(options.body);
    return Response.json({ preview: { action: body.action, jobName: '234 Test St', canConfirm: true, coName: 'Change Order #1', dueDate: '2026-12-10', hash } });
  } };
  const req = (action, data, headers = {}) => new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) });
  const started = await voice(req('start', {}, { 'x-a2z-key': voiceEnv.DASHBOARD_KEY }), context);
  const token = { 'x-a2z-voice': (await started.json()).token };
  const began = performance.now();
  // AbortSignal.timeout() timers are unref'd, and the mocked fetch holds no socket. Without a ref'd handle the
  // event loop drains before the 300ms budget fires and the test runner cancels this and every later test.
  const keepAlive = setInterval(() => {}, 50);
  let reply;
  try {
    reply = await (await ask(req('turn', { id: randomUUID(), text: 'Jose, draft a change order on 234 Test St for the extra back wall', history: [] }, token), context)).json();
  } finally { clearInterval(keepAlive); }
  assert.equal(reply.provider, 'jose');
  assert.match(reply.answer, /^I'll draft Change Order #1\. The change is: the extra back wall\. Say confirm/);
  assert.ok(performance.now() - began < 3000, 'waited ' + Math.round(performance.now() - began) + 'ms');
  assert.equal(typeof reply.timings.deskMs, 'number');
});

// The proposal flow as the Desk runs it: confirm writes the fields and moves the job to Generate Proposal,
// the Desk posts the Make webhook, and Make builds the document and posts it in Slack.
const proposalPreview = (extra = {}) => ({ action: 'generate_proposal', jobId: 'job1', jobName: '234 Test St', stage: 'Proposal In Progress', canConfirm: true,
  source: 'auto estimate', total: 18228, estimateNumber: 'E-1042', missing: [], revision: false, target: 'Generate Proposal', hash, ...extra });
const proposalCtx = (respond) => {
  const { calls, ctx } = desk(respond);
  return { calls, ctx: { ...ctx, scoped: true, resolveJob: async () => ({ verified: true, answer: '', state: { view: 'status', jobId: 'job1' } }) } };
};

test('generate proposal: the read-back says where it goes, and the done message says to look for it in Slack', async () => {
  const { calls, ctx } = proposalCtx(body => body.dryRun
    ? Response.json({ preview: proposalPreview() })
    : Response.json({ jobId: 'job1', jobName: '234 Test St', total: 18228, documentStarted: true, unresolvedFields: [] }));
  const first = await joseDesk('Jose, generate the proposal for 234 Test St', null, ctx);
  assert.equal(first.answer, "I'm ready to generate the proposal for 234 Test St (Proposal In Progress), $18,228 from the Auto Estimate, estimate E-1042. " +
    "It'll move to Generate Proposal, then Make builds the document and posts it in Slack for review. I won't send anything to the GC. Say confirm, or cancel.");
  assert.equal(calls[0].operation, 'generate_proposal');
  const done = await joseDesk('confirm', first.pending, ctx);
  assert.equal(done.answer, "On it. I'm generating the proposal for 234 Test St, $18,228. Make is building it now and it'll show up in Slack for review. " +
    "I haven't sent anything to the GC. Once you've reviewed it, send it from the Desk.");
});

test('generate proposal: revisions, blanks, a Make hand-off that did not start and unmatched GHL fields are said plainly', async () => {
  const { ctx } = proposalCtx(body => body.dryRun
    ? Response.json({ preview: proposalPreview({ source: 'draft', stage: 'Proposal Sent', revision: true, missing: ['estimate_number', 'scope_name'], estimateNumber: '' }) })
    : Response.json({ jobId: 'job1', jobName: '234 Test St', total: 18228, documentStarted: false, unresolvedFields: ['scope_total3'] }));
  const first = await joseDesk('generate the proposal for 234 Test St', null, ctx);
  assert.match(first.answer, /from the saved proposal draft\. It'll move to Generate Proposal, then Make builds the document and posts it in Slack for review\. It's already been generated, so this makes a fresh revision\. Heads up, it's missing estimate number and scope name, so those will be blank in the document\./);
  const done = await joseDesk('confirm', first.pending, ctx);
  assert.equal(done.answer, "I saved the proposal fields for 234 Test St, but Make didn't start the document. Say regenerate and I'll try again, or use Edit Bid in the Desk. " +
    "GHL has no field for: scope_total3. I haven't sent anything to the GC.");
});

test('generate proposal: Desk refusals are passed on and nothing is created', async () => {
  for (const error of ['The job is at Job Awarded. Proposals generate from New Lead through Pending Decision.', 'The proposal has no total. Fill the scope totals in the Desk first.',
    'Auto Estimate has 2 open questions. Answer them in the Desk first.']) {
    const { ctx } = proposalCtx(() => Response.json({ preview: proposalPreview({ canConfirm: false, error }) }));
    const out = await joseDesk('generate the proposal for 234 Test St', null, ctx);
    assert.equal(out.answer, error + " I didn't create anything.");
    assert.equal(out.pending, null);
  }
});

test('flow: how it works is answered without a job, and a question about metrics is not taken for it', () => {
  for (const text of ['how does generating a proposal work?', 'Hey Jose, walk me through the proposal process', 'what happens after you generate the proposal', 'how do I send a proposal']) {
    assert.deepEqual(deskRequest(text, '', null), { flow: true }, text);
  }
  for (const text of ['how many proposals did we send this month', 'how much did we make on proposals', 'what is our win rate on bids', 'how does generating a proposal work for 234 Test St']) {
    assert.notDeepEqual(deskRequest(text, '', null), { flow: true }, text);
  }
  assert.match(FLOW_TEXT, /Generate Proposal and Make builds the document and posts it in Slack for review\. I never send it to the GC\./);
});

test('flow: "what\'s next" on a job adds the next step for its stage, and only that', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    return Response.json({ job: { id: 'job1', name: '234 Test St' }, facts: [{ label: 'Current Desk stage', value: 'Generate Proposal', source: 'Desk pipeline (HighLevel)' }], links: [] });
  };
  const request = deskRequest("what's next on 234 Test St?", '', null);
  assert.equal(request.next, true);
  const next = await deskRead(request, { env: wiring, fetchImpl, actor: 'u1' });
  assert.match(next.answer, /Current Desk stage: Generate Proposal/);
  assert.match(next.answer, /The proposal is with Make, and it should be posted in Slack for review\./);
  assert.equal('next' in sent[0].args, false, 'internal flags are never sent to the Desk');
  const plain = await deskRead(deskRequest('what is the status of 234 Test St?', '', null), { env: wiring, fetchImpl, actor: 'u1' });
  assert.doesNotMatch(plain.answer, /Make/);
  assert.equal(nextStep('Something New'), '');
  for (const stage of ['New Lead', 'Contacted', 'Proposal In Progress', 'Proposal Sent', 'Job Awarded', 'Customer Requested', 'CO in Progress', 'Generate CO', 'CO Sent']) {
    assert.notEqual(nextStep(stage), '', stage);
  }
});

test('lead: the Desk 422 for a contact with no company is turned into a plain question, and "he is with" answers it', async () => {
  const { calls, ctx } = desk(body => body.args.companyName || body.args.email ? goodLead(body)
    : Response.json({ missing_fields: ['companyName or email', 'contactId, phone, or email'] }, { status: 422 }));
  const first = await joseDesk(slackMessage, null, ctx);
  assert.match(first.answer, /^Almost there\. I still need the GC's company or email and a phone number or email for the contact\./);
  assert.equal(first.pending, null);
  assert.deepEqual(leadFields("he's with Hensel Phelps, phone 213-555-0142"), { phone: '213-555-0142', companyName: 'Hensel Phelps' });
  const second = await joseDesk("he's with Hensel Phelps, phone 213-555-0142", null, { ...ctx, lastState: first.state });
  assert.deepEqual(calls.at(-1).args, { address: '234 Test St', firstName: 'Art', lastName: 'Vasquez', companyName: 'Hensel Phelps', phone: '213-555-0142' });
  assert.ok(second.pending);
});

// Jose should not need the Desk's word. Any natural way to ask for the document means generate it.
test('vocabulary: make, build, put together and write up all mean generate, for proposals and change orders', () => {
  for (const text of [
    'hey make this change order for me', 'Hey Jose, can you make the change order for 234 Test St', 'generate CO', 'put together the CO for 234 Test St',
    'write up this change order', 'finish the change order', 'build me the change order on 234 Test St', 'do the CO for 234 Test St',
    'make the proposal for 234 Test St', 'make me a proposal for 9 Elm Ave', 'put together a proposal on 9 Elm Ave', 'write up the bid for 234 Test St',
    'whip up the proposal', 'build a quote for 9 Elm Ave', 'regenerate the proposal', 'can you send me the proposal for 234 Test St', 'send the CO to Slack',
  ]) assert.equal(detectIntent(text), 'generate', text);
  // Drafting a new change order is still its own thing: a/new/another, or the change itself.
  for (const text of [
    'create a change order for 234 Test St', 'make a change order on 234 Test St for the extra back wall', 'draft the change order for 234 Test St',
    'open a new change order on 234 Test St', 'add another change order on 234 Test St', 'make this change order for 234 Test St because of extra drywall',
  ]) assert.equal(detectIntent(text), 'change', text);
  // Starting the estimate, in other words.
  for (const text of ['start the estimate on 234 Test St', 'estimate this job', 'price this one', 'estimate the job at 9 Elm Ave']) assert.equal(detectIntent(text), 'proposal', text);
  // Sending to the GC is still refused. Sending to Jesse or Slack is not sending.
  assert.equal(detectIntent('send the proposal to the GC for 234 Test St'), 'send');
  assert.equal(detectIntent('submit the CO'), 'send');
  // Talk about proposals is not a command.
  for (const text of ['how do we make proposals faster', 'what is our proposal win rate', 'how many change orders did we make this month']) assert.equal(detectIntent(text), null, text);
});

test('vocabulary: "make this change order for me" generates the CO in context, and "ok now make it" follows a draft', async () => {
  const { calls, ctx } = proposalCtx(body => body.dryRun
    ? Response.json({ preview: proposalPreview({ isChangeOrder: true, target: 'CO Generate', stage: 'CO in Progress' }) })
    : Response.json({ jobId: 'co9', jobName: '234 Test St', isChangeOrder: true, total: 2400, documentStarted: true }));
  const made = await joseDesk('hey make this change order for me', null, { ...ctx, lastState: { view: 'status', jobId: 'co9', joseAt: 1000 },
    resolveJob: async () => ({ verified: true, answer: '', state: { view: 'status', jobId: 'co9' } }) });
  assert.match(made.answer, /^I'm ready to generate the CO document for 234 Test St/);
  assert.equal(calls[0].operation, 'generate_proposal');
  assert.equal(calls[0].args.jobId, 'co9');

  // Draft a change order, confirm it, then "ok now make it" generates that new CO. It does not draft a second one.
  const drafting = proposalCtx(body => body.operation === 'draft_change_order'
    ? (body.dryRun ? Response.json({ preview: { action: 'draft_change_order', canConfirm: true, coName: 'Change Order #3', dueDate: '2026-12-10', hash } })
      : Response.json({ changeOrderId: 'co77', changeOrderName: 'Change Order #3 - 234 Test St', dueDate: '2026-12-10', dueDateSaved: true }))
    : body.dryRun ? Response.json({ preview: proposalPreview({ jobId: 'co77', isChangeOrder: true, target: 'CO Generate' }) }) : Response.json({ ok: true }));
  const draftCtx = { ...drafting.ctx, resolveJob: async () => ({ verified: true, answer: '', state: { view: 'status', jobId: 'job1' } }) };
  const draft = await joseDesk('draft a change order on 234 Test St for the extra back wall', null, draftCtx);
  const done = await joseDesk('confirm', draft.pending, draftCtx);
  assert.equal(done.state.jobId, 'co77');
  assert.equal(done.state.joseIntent, 'generate');
  const next = await joseDesk('ok now make it', null, { ...draftCtx, lastState: done.state, resolveJob: async (text) => ({ verified: true, answer: '', state: { view: 'status', jobId: done.state.jobId } }) });
  assert.match(next.answer, /^I'm ready to generate the CO document/);
  assert.equal(drafting.calls.filter(c => c.operation === 'draft_change_order' && c.dryRun).length, 1);
});

test('vocabulary: "no proposal yet" from the Desk points at starting the estimate', async () => {
  const { ctx } = proposalCtx(() => Response.json({ preview: proposalPreview({ canConfirm: false, error: 'No proposal yet. Run Auto Estimate or fill the proposal in the Desk first.' }) }));
  const out = await joseDesk('make the proposal for 234 Test St', null, ctx);
  assert.equal(out.answer, "No proposal yet. Run Auto Estimate or fill the proposal in the Desk first. I can start the estimate for you, just say so. I didn't create anything. Or tell me the scope and I'll write the bid.");
});
