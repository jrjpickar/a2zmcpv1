import assert from 'node:assert/strict';
import test from 'node:test';
import { projectIn, deskRequest } from '../netlify/functions/lib/jose-desk-read.mjs';
import { addressIn, changeEdit, detectIntent, joseDesk, priceIn } from '../netlify/functions/lib/jose-desk.mjs';

// Regression from a Slack DM: "Can you create a change order for me?" looked up a job named "me",
// "Change Order #1 for 12681 harbor blvd" read the address as "1 for 12681 harbor blvd",
// "Write it as ..." fell through to the model, which made up a client and a price.
const hash = 'e'.repeat(64);
const admin = { admin: true, mailbox: false };
const wiring = { ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key' };
function desk() {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.dryRun) return Response.json({ preview: { action: body.operation || body.action, canConfirm: true, hash, coName: 'Change Order #1', dueDate: '2026-12-12', jobName: '12681 Harbor Blvd' } });
    return Response.json({ changeOrderName: 'Change Order #1', dueDate: '2026-12-12' });
  };
  return { calls, ctx: { env: wiring, fetchImpl, actor: 'u1', access: admin, scoped: true, now: () => 1000 } };
}

test('address skips "#1" and a bare number before the street', () => {
  assert.equal(addressIn('draft Change Order #1 for 12681 harbor blvd, garden grove, due Saturday, Dec 12'), '12681 harbor blvd, garden grove');
  assert.equal(addressIn('co 1 for 12681 harbor blvd'), '12681 harbor blvd');
  assert.equal(addressIn('start the estimate on 9 Elm Ave'), '9 Elm Ave');
});

test('"for me" and amounts are not job names', () => {
  assert.equal(projectIn('Can you create a change order for me?'), '');
  assert.equal(projectIn('Yeah generate the proposal at 3k'), '');
  assert.equal(deskRequest('Can you create a change order for me?', '', null), null);
  assert.equal(detectIntent('I mean a change order'), 'change');
});

test('change wording and price are read from short follow-ups', () => {
  assert.equal(changeEdit('Write it as “Remove additional walls”'), 'Remove additional walls');
  assert.equal(changeEdit('the change is the extra back wall.'), 'the extra back wall');
  assert.equal(changeEdit('what is the change on 9 Elm'), '');
  assert.equal(changeEdit('write it as walls at 12681 harbor blvd'), '');
  assert.equal(priceIn('Yeah generate the proposal at 3k'), 3000);
  assert.equal(priceIn('make it $2,400'), 2400);
  assert.equal(priceIn('4 walls'), 0);
});

test('a held change order draft takes new wording, refuses generate, and "yeah" confirms it', async () => {
  const { calls, ctx } = desk();
  const pending = { action: 'draft_change_order', args: { jobId: 'j1', description: 'TBD', requestedBy: 'Jose chat' }, hash, idempotencyKey: 'k1', expires: 5e6 };
  const edited = await joseDesk('Write it as "Remove additional walls"', pending, ctx);
  assert.match(edited.answer, /The change is: Remove additional walls/);
  assert.equal(edited.pending.args.description, 'Remove additional walls');
  assert.equal(edited.pending.args.jobId, 'j1');
  assert.equal(calls.length, 1);
  const held = await joseDesk('Yeah generate the proposal at 3k', edited.pending, ctx);
  assert.match(held.answer, /isn't created yet/);
  assert.match(held.answer, /\$3,000/);
  assert.deepEqual(held.pending, { ...edited.pending, price: 3000 });
  assert.equal(calls.length, 1, 'no Desk call, nothing made up');
  const done = await joseDesk('Yeah', held.pending, ctx);
  assert.match(done.answer, /^Done\. I created Change Order #1/);
  assert.equal(calls[1].dryRun, false);
  assert.equal(calls[1].args.description, 'Remove additional walls');
});

test('a held draft is not edited by a non-admin or a question', async () => {
  const { ctx } = desk();
  const pending = { action: 'draft_change_order', args: { jobId: 'j1', description: 'TBD' }, hash, idempotencyKey: 'k1', expires: 5e6 };
  assert.equal(await joseDesk('what is the change?', pending, ctx), null);
  assert.equal(await joseDesk('hello there', pending, ctx), null);
});

test('a price heard on the held draft is used when the change order is generated', async () => {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const action = body.operation || body.action;
    if (action === 'draft_change_order') return Response.json(body.dryRun
      ? { preview: { action, canConfirm: true, hash, coName: 'Change Order #1', dueDate: '2026-12-12' } }
      : { changeOrderName: 'Change Order #1', changeOrderId: 'co1', dueDate: '2026-12-12' });
    return Response.json({ preview: { action, canConfirm: true, hash, jobName: 'Change Order #1', stage: 'CO in Progress', total: 3000, priceSet: true, previousTotal: 0,
      isChangeOrder: true, source: 'price from chat', target: 'CO Generate', missing: [] } });
  };
  const ctx = { env: wiring, fetchImpl, actor: 'u1', access: admin, scoped: true, now: () => 1000 };
  const pending = { action: 'draft_change_order', args: { jobId: 'j1', description: 'Remove additional walls' }, hash, idempotencyKey: 'k1', expires: 5e6 };
  const held = await joseDesk('Yeah generate the proposal at 3k', pending, ctx);
  assert.equal(held.pending.price, 3000);
  const done = await joseDesk('yeah', held.pending, ctx);
  assert.match(done.answer, /Say generate it and I will use \$3,000/);
  assert.equal(done.state.josePrice, 3000);
  const resolveJob = async () => ({ verified: true, state: { view: 'status', offset: 0, jobId: 'co1' } });
  const preview = await joseDesk('generate it', null, { ...ctx, lastState: done.state, resolveJob });
  assert.deepEqual(calls.at(-1).args, { jobId: 'co1', total: '3000' });
  assert.match(preview.answer, /\$3,000 \(your price\)/);
  const direct = await joseDesk('generate the CO for 12681 harbor blvd at $2,500', null, { ...ctx, resolveJob });
  assert.equal(calls.at(-1).args.total, '2500');
  assert.ok(direct.pending);
});
