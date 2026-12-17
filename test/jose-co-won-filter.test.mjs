// Regression: "I need a change order for this address" listed the change order and the job, then lost the job and searched for the change wording.
// A change order is for a won job (status won, or an awarded stage). Records at the address are narrowed to those before Jose asks.
import assert from 'node:assert/strict';
import test from 'node:test';
import { deskRead, isAwarded } from '../netlify/functions/lib/jose-desk-read.mjs';
import { joseDesk } from '../netlify/functions/lib/jose-desk.mjs';

const hash = 'e'.repeat(64);
const ADDRESS = '1720 W 135th st, Gardena';
const rows = {
  co1: { id: 'co1', name: 'Change Order #1 - ' + ADDRESS, kind: 'Change order', company: 'Brady Construction' },
  jobA: { id: 'jobA', name: ADDRESS, kind: 'Job', company: 'Brady Construction' },
  jobB: { id: 'jobB', name: ADDRESS + ' (phase 2)', kind: 'Job', company: 'Brady Construction' },
};
const facts = (stage, status) => [{ label: 'Current Desk stage', value: stage, source: 'Desk pipeline (HighLevel)' }, { label: 'Opportunity status', value: status, source: 'HighLevel status' }];
// Fake Desk. `at` maps a record id to [stage, status]. `listed` is what the address search returns.
function fakeDesk({ listed, at }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.action === 'read_job') {
      if (body.args.jobId) return Response.json({ job: { id: body.args.jobId, name: rows[body.args.jobId].name }, facts: facts(...at[body.args.jobId]), links: [], total: 1 });
      return listed.length === 1 ? Response.json({ job: { id: listed[0], name: rows[listed[0]].name }, facts: facts(...at[listed[0]]), total: 1 })
        : Response.json({ matches: listed.map(id => rows[id]), total: listed.length });
    }
    if (body.dryRun) return Response.json({ preview: { action: 'draft_change_order', jobName: rows[body.args.jobId].name, canConfirm: true, coName: 'Change Order #2', dueDate: '2026-12-30', hash } });
    throw new Error('unexpected ' + body.action);
  };
  const env = { ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key' };
  const resolveJob = (text, job, options = {}) => deskRead({ view: 'status', query: job || ADDRESS, ...(options.eligible && { eligible: options.eligible }) }, { env, fetchImpl, actor: 'u1' });
  const ctx = { env, fetchImpl, actor: 'u1', access: { admin: true }, scoped: true, now: () => 1000, resolveJob,
    extract: async text => ({ job: /Gardena/.test(text) ? ADDRESS : '', change: /demolish/.test(text) ? 'demolish concrete wall to be flush with drywall' : '' }) };
  return { calls, ctx };
}

test('isAwarded: status won, or one of the awarded stages; not an open bid', () => {
  assert.equal(isAwarded(facts('Pending Decision', 'won')), true);
  assert.equal(isAwarded(facts('Accepted', 'open')), true);
  assert.equal(isAwarded(facts('Work In Progress', 'open')), true);
  assert.equal(isAwarded(facts('Proposal Sent', 'open')), false);
  assert.equal(isAwarded(facts(null, null)), false);
});

test('the change order and the job at one address: Jose picks the won job, no "which record" question', async () => {
  const { calls, ctx } = fakeDesk({ listed: ['co1', 'jobA'], at: { co1: ['Customer Requested', 'open'], jobA: ['Accepted', 'won'] } });
  const out = await joseDesk('Hey Jose, i need a change order for this address ' + ADDRESS, null, ctx);
  assert.doesNotMatch(out.answer, /Which Desk record/);
  assert.equal(out.pending.action, 'draft_change_order');
  assert.equal(out.pending.args.jobId, 'jobA');
  assert.ok(!calls.some(call => call.args?.jobId === 'co1'), 'the change order record is never read as a candidate');
  assert.ok(calls.every(call => !('eligible' in (call.args || {}))), 'the filter hint stays on our side');
});

test('two won jobs: only they are listed, the change order is not', async () => {
  const { ctx } = fakeDesk({ listed: ['co1', 'jobA', 'jobB'], at: { jobA: ['Job Awarded', 'won'], jobB: ['Work In Progress', 'won'] } });
  const out = await joseDesk('i need a change order for ' + ADDRESS, null, ctx);
  assert.match(out.answer, /^Which won job do you mean/);
  assert.match(out.answer, /1\. 1720 W 135th st, Gardena/);
  assert.doesNotMatch(out.answer, /Change Order #1|Change order/);
  assert.deepEqual(out.state.choices, ['jobA', 'jobB']);
  assert.ok(!out.pending, "nothing is held until one job is chosen");
});

test('no won job at the address: Jose says so and creates nothing', async () => {
  const { calls, ctx } = fakeDesk({ listed: ['co1', 'jobA'], at: { jobA: ['Proposal Sent', 'open'] } });
  const out = await joseDesk('i need a change order for ' + ADDRESS, null, ctx);
  assert.match(out.answer, /none is a won job/);
  assert.ok(!out.pending);
  assert.ok(!calls.some(call => call.dryRun));
});

test('other intents still list every record (only change orders narrow to won)', async () => {
  const { ctx } = fakeDesk({ listed: ['co1', 'jobA'], at: { jobA: ['Proposal Sent', 'open'] } });
  const out = await deskRead({ view: 'status', query: ADDRESS }, ctx);
  assert.match(out.answer, /^Which Desk record do you mean/);
  assert.match(out.answer, /Change order/);
  assert.equal('choices' in out, false, 'no internal fields leak to callers');
});

test('a job in focus from a read is the job: the change wording is not searched as an address', async () => {
  const { calls, ctx } = fakeDesk({ listed: ['jobA'], at: { jobA: ['Accepted', 'won'] } });
  const out = await joseDesk('Yes write a change order for demolish concrete wall to be flush with drywall', null,
    { ...ctx, lastState: { view: 'status', offset: 0, jobId: 'jobA' } });
  assert.doesNotMatch(out.answer, /found no matching record/);
  assert.equal(out.pending.action, 'draft_change_order');
  assert.equal(out.pending.args.jobId, 'jobA');
  assert.equal(out.pending.args.description, 'demolish concrete wall to be flush with drywall');
  assert.ok(!calls.some(call => call.action === 'read_job' && call.args.query), 'no text search ran');
});

test('an address in the message beats the job in focus', async () => {
  const { calls, ctx } = fakeDesk({ listed: ['jobB'], at: { jobB: ['Accepted', 'won'] } });
  const out = await joseDesk('draft a change order for ' + ADDRESS + ' for the extra wall', null, { ...ctx, lastState: { view: 'status', offset: 0, jobId: 'jobA' } });
  assert.equal(out.pending.args.jobId, 'jobB');
  assert.ok(calls.some(call => call.args?.query));
});
