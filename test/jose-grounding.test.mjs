// Jose stays grounded: spoken picks, the job in focus, and no invented scope or price.
import test from 'node:test';
import assert from 'node:assert/strict';
import { choiceIn, isReferent, followUpIntent, joseDesk, changeEdit } from '../netlify/functions/lib/jose-desk.mjs';
import { deskRead, deskRequest } from '../netlify/functions/lib/jose-desk-read.mjs';

const wiring = { EDGE_URL: 'https://edge.test', EDGE_KEY: 'edge-key', ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key' };
const admin = { admin: true, mailbox: true };
const now = () => 1000;

function services() {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: String(url), body });
    if (String(url) === 'https://edge.test/v1/jobs/search') return Response.json({ jobs: [{ id: 'j1', name: '3310 W MacArthur Blvd', stage: 'Job Awarded', score: 3, pipeline: 'demo', pipelineName: 'Jobs' }] });
    if (String(url).endsWith('/jarvis-actions') && body.dryRun) {
      return Response.json({ preview: { action: body.action, jobId: body.args.jobId, jobName: '3310 W MacArthur Blvd', canConfirm: true, coName: 'Change Order #1 - 3310 W MacArthur Blvd', dueDate: '2026-12-20', hash: 'a'.repeat(64) } });
    }
    throw new Error('Unexpected fetch ' + url);
  };
  return { calls, fetchImpl };
}
const held = (description = 'TBD') => ({ action: 'draft_change_order', args: { jobId: 'j1', description }, hash: 'a'.repeat(64), idempotencyKey: 'k1', expires: 5e6 });

test('choiceIn reads typed and spoken picks, and nothing else', () => {
  for (const [text, n] of [['2', 2], ['Number one.', 1], ['number 3', 3], ['option 4', 4], ['the first one', 1], ['#5', 5], ['Second', 2],
    ["It's for Desk Record number one.", 1], ['desk record 2', 2], ['go with the third', 3]]) assert.equal(choiceIn(text), n, text);
  for (const text of ['3310 W MacArthur', 'Lacy Construction', 'number six', '12', 'one hundred', 'the one we were just talking about', '']) assert.equal(choiceIn(text), 0, text);
});

test('isReferent catches "the job in focus" phrases and leaves names alone', () => {
  for (const text of ['The one we were just talking about.', 'that job', 'the same one', 'it', 'the one from before', 'that one']) assert.equal(isReferent(text), true, text);
  for (const text of ['Lacy Construction', '3310 W MacArthur Blvd', 'the Irvine job', 'one more thing']) assert.equal(isReferent(text), false, text);
});

test('"Number one" picks from the list instead of searching for "Number one"', () => {
  const write = { view: 'status', query: '3310 W MacArthur', offset: 0, choices: ['a', 'b', 'c'], joseIntent: 'change', joseNeedsJob: true, joseAt: Date.now() };
  // Mid change order, the pick goes back to the write handler.
  assert.equal(followUpIntent('Number one.', write, Date.now()), 'change');
  assert.equal(followUpIntent("It's for Desk Record number one.", write, Date.now()), 'change');
  // In a plain Desk lookup, the pick opens that record.
  const read = { view: 'status', query: '3310 W MacArthur', offset: 0, choices: ['a', 'b', 'c'] };
  assert.deepEqual(deskRequest('Number one.', '', read), { view: 'status', jobId: 'a' });
  assert.deepEqual(deskRequest("It's for Desk Record number two.", '', read), { view: 'status', jobId: 'b' });
});

test('"the one we were just talking about" reuses the job in focus, never searches for it', () => {
  const state = { view: 'status', jobId: 'job9', offset: 0 };
  assert.deepEqual(deskRequest('The one we were just talking about.', 'did you generate the opportunity', state), { view: 'status', jobId: 'job9' });
  assert.deepEqual(deskRequest('Did you generate the opportunity?', '', state), { view: 'status', jobId: 'job9' });
});

test('with no job in focus, Jose says so instead of searching for the phrase', async () => {
  const request = deskRequest('The one we were just talking about.', '', { view: 'status', query: 'Lacey', offset: 0, missing: true });
  assert.equal(request.noFocus, true);
  assert.equal(request.query, undefined);
  const out = await deskRead(request, { env: wiring, fetchImpl: async () => assert.fail('no Desk call'), actor: 'u' });
  assert.match(out.answer, /don't have a job in focus/);
});

test('a real name is still searched, not mistaken for a pick or a reference', () => {
  assert.deepEqual(deskRequest('Lacy Construction', '', { view: 'status', offset: 0 }), { view: 'status', query: 'Lacy Construction' });
});

test('an empty change order asks about TBD, in text and by voice', async () => {
  const svc = services();
  const text = await joseDesk('create a change order for 3310 W MacArthur Blvd', null, { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin, now });
  assert.match(text.answer, /Want the scope TBD for now\?/);
  assert.match(text.answer, /save it as TBD/);
  assert.equal(svc.calls.find(c => c.body?.args).body.args.description, 'TBD');
  const voice = await joseDesk('create a change order for 3310 W MacArthur Blvd', null, { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin, now, voice: true });
  assert.match(voice.answer, /Want the scope TBD for now\?/);
});

test('"write the scope" with a draft held makes nothing up and keeps the draft', async () => {
  const svc = services();
  const pending = held();
  for (const text of ['Write the scope.', 'You write it', 'come up with the scope', 'Write a price']) {
    const out = await joseDesk(text, pending, { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin, now });
    assert.match(out.answer, /won't make up the scope or the price/, text);
    assert.match(out.answer, /TBD/, text);
    assert.equal(out.pending, pending, text);
  }
  assert.equal(svc.calls.length, 0);
});

test('a bare "as <change>" fills the held draft from the user\'s own words', async () => {
  assert.equal(changeEdit('as remove additional walls.'), 'remove additional walls');
  assert.equal(changeEdit('as soon as you can'), '');
  const svc = services();
  const out = await joseDesk('as remove additional walls.', held(), { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin, now });
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].body.args.description, 'remove additional walls');
  assert.match(out.answer, /The change is: remove additional walls\./);
});

test('with no draft held, an author request about a change order asks for the job and change', async () => {
  const svc = services();
  const out = await joseDesk('write up the scope', null, { env: wiring, fetchImpl: svc.fetchImpl, actor: 'u', access: admin, now, lastState: { joseIntent: 'change', joseAt: 900 } });
  assert.match(out.answer, /I don't have a change order open/);
  assert.match(out.answer, /TBD/);
  assert.equal(svc.calls.length, 0);
});

test('unrelated writing requests are not caught by the guard', async () => {
  const out = await joseDesk('write a description for my blog post', null, { env: wiring, fetchImpl: async () => assert.fail('no call'), actor: 'u', access: admin, now });
  assert.equal(out, null);
});
