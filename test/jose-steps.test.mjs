// Jose pre-send steps on Demo jobs and change orders: TBD COs, describe, fill cost sheet, generate, stage moves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectIntent, joseDesk, followUpIntent, FOLLOW_MS } from '../netlify/functions/lib/jose-desk.mjs';
import { deskRequest } from '../netlify/functions/lib/jose-desk-read.mjs';
import { routeIntent } from '../netlify/functions/lib/jarvis-routing.mjs';

const wiring = { EDGE_URL: 'https://edge.test', EDGE_KEY: 'edge-key', ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key' };
const admin = { admin: true, mailbox: true };
const won = { id: 'job1', name: '9210 Irvine Center Dr', stage: 'Job Awarded', score: 3, pipeline: 'demo', pipelineName: 'Jobs' };
const co = { id: 'co1', name: 'Change Order #1 - 9210 Irvine Center Dr', stage: 'CO in Progress', score: 5, pipeline: 'change_orders', pipelineName: 'Change Orders' };

function services({ jobs = [won], preview = {}, result = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: u, body });
    if (u === 'https://edge.test/v1/jobs/search') return Response.json({ jobs });
    if (u === 'https://desk.test/.netlify/functions/jarvis-actions') {
      if (body.dryRun) return Response.json({ preview: { action: body.operation || body.action, jobId: body.args.jobId, jobName: 'X', canConfirm: true, hash: 'a'.repeat(64), ...preview } });
      return Response.json({ jobId: body.args.jobId, jobName: 'X', ...result });
    }
    throw new Error('Unexpected fetch ' + u);
  };
  return { calls, fetchImpl, desk: () => calls.filter(c => c.url.endsWith('/jarvis-actions')) };
}

test('new intents are detected and do not take over email, dashboard or question prompts', () => {
  assert.equal(detectIntent('generate the proposal for 9210 Irvine'), 'generate');
  assert.equal(detectIntent('regenerate the CO for 9210 Irvine'), 'generate');
  assert.equal(detectIntent('fill the cost sheet for 9210 Irvine'), 'fill');
  assert.equal(detectIntent('send the proposal on 9210 Irvine'), 'send');
  assert.equal(detectIntent('move 9210 Irvine to contacted'), 'stage');
  assert.equal(detectIntent('the change on change order 1 for 9210 Irvine is the extra back wall'), 'describe');
  assert.equal(detectIntent('Hey Jose, can you create a change order for this job? 9210 Irvine Center Dr, Irvine, CA'), 'change');
  assert.equal(detectIntent('draft an email to the GC about the bid'), null);
  assert.equal(detectIntent('build a view of estimates by month'), null);
  assert.equal(detectIntent('how many proposals did we send'), null);
  assert.equal(detectIntent('mark the job work in progress'), null);
});

test('a change order with no change goes straight to a TBD preview', async () => {
  const svc = services({ preview: { coName: 'Change Order #2 - 9210 Irvine Center Dr', dueDate: '2026-12-04' } });
  const out = await joseDesk('Hey Jose, can you create a change order for this job? 9210 Irvine Center Dr, Irvine, CA', null, { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin });
  assert.match(out.answer, /save it as TBD/);
  assert.equal(svc.desk()[0].body.args.description, 'TBD');
  assert.equal(out.state.joseIntent, 'change');
});

test('a short follow-up keeps the last write intent for 10 minutes only', () => {
  const state = { jobId: 'job1', joseIntent: 'change', joseAt: 1000 };
  assert.equal(followUpIntent("Just create the opportunity don't write it yet", state, 2000), 'change');
  assert.equal(followUpIntent("Just create the opportunity don't write it yet", state, 1000 + FOLLOW_MS + 1), null);
  assert.equal(followUpIntent('what is the runway', state, 2000), null);
  assert.equal(followUpIntent('go ahead', { ...state, joseIntent: 'send' }, 2000), null);
  assert.equal(deskRequest("Just create the opportunity don't write it yet", 'create a change order', { ...state, joseAt: Date.now() }), null);
  assert.equal(routeIntent("Just create the opportunity don't write it yet"), null);
  assert.equal(routeIntent('Build a view of wins by pipeline'), 'build');
});

test('sending is refused without calling the Desk', async () => {
  const svc = services();
  const out = await joseDesk('send the proposal on 9210 Irvine', null, { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin });
  assert.match(out.answer, /I won't send anything myself\. .*Nothing was sent/);
  assert.equal(svc.calls.length, 0);
});

test('generate on a change order searches Demo and Change Orders, reads back, and confirms', async () => {
  const svc = services({ jobs: [co], preview: { isChangeOrder: true, stage: 'CO in Progress', total: 2400, source: 'draft', target: 'CO Generate', missing: [] },
    result: { isChangeOrder: true, total: 2400, documentStarted: true } });
  const ctx = { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin };
  const first = await joseDesk('generate the change order for 9210 Irvine', null, ctx);
  assert.deepEqual(svc.calls[0].body.pipelines, ['demo', 'change_orders']);
  assert.match(first.answer, /^I'm ready to generate the CO document for X \(CO in Progress\), \$2,400 from the saved proposal draft\. It'll move to CO Generate, then Make builds the document and posts it in Slack for review\. I won't send anything to the GC/);
  const done = await joseDesk('confirm', first.pending, ctx);
  assert.match(done.answer, /^On it\. I'm generating the CO document for X, \$2,400\. .*show up in Slack for review\. .*send it from the Desk/);
  assert.equal(svc.desk()[1].body.action, 'generate_proposal');
});

test('fill cost sheet, describe and stage moves send the right Desk actions', async () => {
  const svc = services({ jobs: [co], preview: { lines: 4, bid: 18228 }, result: { updatedCells: 33, bid: 18228, notes: [] } });
  const ctx = { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin };
  const fill = await joseDesk('fill the cost sheet for 9210 Irvine', null, ctx);
  assert.match(fill.answer, /4 lines, bid \$18,228/);
  assert.match((await joseDesk('confirm', fill.pending, ctx)).answer, /^Done\. I filled the cost sheet for X \(33 cells/);
  const unverified = services({ jobs: [co], preview: { lines: 4, bid: 18228 }, result: { updatedCells: null, verified: false, bid: 18228, notes: [] } });
  const u = { ...ctx, fetchImpl: unverified.fetchImpl };
  assert.match((await joseDesk('confirm', (await joseDesk('fill the cost sheet for 9210 Irvine', null, u)).pending, u)).answer, /^I sent the Auto Estimate rows for X to Make/);
  await joseDesk('the change on change order 1 for 9210 Irvine is the extra back wall', null, ctx);
  await joseDesk('move change order 1 at 9210 Irvine to in progress', null, ctx);
  const previews = svc.desk().filter(c => c.body.dryRun).map(c => [c.body.action, c.body.args]);
  assert.deepEqual(previews, [
    ['fill_cost_sheet', { jobId: 'co1' }],
    ['describe_change_order', { jobId: 'co1', description: 'the extra back wall' }],
    ['move_stage', { jobId: 'co1', stage: 'in_progress' }],
  ]);
});

test('signed-in path: TBD change order, then the follow-up reuses the job and intent', async () => {
  const svc = services({ preview: { coName: 'Change Order #2 - 9210 Irvine Center Dr', dueDate: '2026-12-04' } });
  const resolveJob = async (text, job) => ({ verified: true, answer: '9210 Irvine Center Dr', state: { view: 'status', jobId: 'job1', query: job || '' } });
  const ctx = { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin, scoped: true, resolveJob, now: () => 5000 };
  const first = await joseDesk('Hey Jose, can you create a change order for this job? 9210 Irvine Center Dr, Irvine, CA', null, ctx);
  assert.match(first.answer, /save it as TBD/);
  assert.deepEqual([first.state.jobId, first.state.joseIntent], ['job1', 'change']);
  const again = await joseDesk("Just create the opportunity don't write it yet", null, { ...ctx, lastState: first.state });
  assert.match(again.answer, /^Okay, I'll draft Change Order #2/);
  assert.equal(svc.desk().filter(c => c.body.dryRun).every(c => c.body.args.description === 'TBD'), true);
});
