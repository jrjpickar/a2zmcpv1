import test from 'node:test';
import assert from 'node:assert/strict';
import { addressQueries, capabilities, classifyFailure, emailTurn, externalMessageClaim, guardCheck, guardRecord, isDispatchQuestion, isNewRequest,
  matchContacts, normalizeAddress, parseLookup, pickMostRecent, sameAddress, sourceFor } from '../netlify/functions/lib/jose-task.mjs';

const contacts = [{ name: 'Art Jr.', email: 'artjr@example.test' }, { name: 'Art Sr.', email: 'artsr@example.test' }, { name: 'Braden Stephenson', email: 'braden@example.test' }, { name: 'Lacy Lee', email: 'lacy@example.test' }];
const run = (turns, opts = {}) => {
  let task = null, last;
  for (const text of turns) {
    last = emailTurn(text, task || { action: 'draft_email', recipient: '', address: '', body: '', awaiting: null }, { contacts, userKey: 'u1', now: 1000, ...opts });
    task = last.task;
  }
  return last;
};

test('email: "draft an email" then "to Art Jr." keeps the task and takes Art Jr. as the recipient', () => {
  const a = emailTurn('I need you to draft an email', { action: 'draft_email', recipient: '', address: '', body: '' }, { contacts, userKey: 'u1' });
  assert.equal(a.answer, 'Who is the email to?');
  assert.equal(a.task.awaiting, 'recipient');
  const b = emailTurn('to Art Jr.', a.task, { contacts, userKey: 'u1' });
  assert.equal(b.task.recipient, 'Art Jr.');
  assert.equal(b.task.address, 'artjr@example.test');
  assert.equal(b.answer, 'What should it say?');
});
test('email: a misheard name is corrected by "Art Junior" and the saved fields follow', () => {
  const heard = run(['draft an email to Bard Jr.']);
  assert.match(heard.answer, /Did you mean Art Jr\.\?/, 'near match is asked, never used silently');
  const fixed = emailTurn('Art Junior.', heard.task, { contacts, userKey: 'u1' });
  assert.equal(fixed.task.recipient, 'Art Jr.');
  assert.equal(fixed.task.address, 'artjr@example.test');
});
test('email: "Art" alone is ambiguous between Jr. and Sr. and asks a specific question', () => {
  const r = run(['draft an email', 'to Art']);
  assert.match(r.answer, /Art Jr\. and Art Sr\.\. Which one\?|Which one/);
  const picked = emailTurn('Art Sr.', r.task, { contacts, userKey: 'u1' });
  assert.equal(picked.task.address, 'artsr@example.test');
});
test('email: no known address asks for one, an unknown name is not invented', () => {
  const r = run(['draft an email to Nobody Known']);
  assert.match(r.answer, /don't have an email address for Nobody Known/);
  const typed = emailTurn('nobody@example.test', r.task, { contacts, userKey: 'u1' });
  assert.equal(typed.task.address, 'nobody@example.test');
});
test('email: full flow ends in a preview bound to the user, and only an exact confirm releases it', () => {
  const r = run(['draft an email to Braden Stephenson about the permit', 'confirm'], {});
  // first turn already had recipient and body, so the preview exists after turn one
  const first = run(['draft an email to Braden Stephenson about the permit']);
  assert.match(first.answer, /save a draft to Braden Stephenson \(braden@example\.test\): the permit\. .*won't send/);
  assert.ok(first.save.id && first.save.hash);
  const confirmed = emailTurn('confirm', first.task, { contacts, userKey: 'u1', now: 1000 });
  assert.equal(confirmed.confirmed.id, first.save.id);
  assert.equal(r.confirmed.draft.to, 'braden@example.test');
  const other = emailTurn('confirm', first.task, { contacts, userKey: 'u2', now: 1000 });
  assert.match(other.answer, /another sign-in/);
  assert.equal(other.confirmed, undefined);
  const stale = emailTurn('confirm', first.task, { contacts, userKey: 'u1', now: 1000 + 6 * 60000 });
  assert.match(stale.answer, /timed out/);
  assert.equal(stale.confirmed, undefined);
});
test('email: editing the held draft invalidates the old preview', () => {
  const first = run(['draft an email to Braden Stephenson about the permit']);
  const edited = emailTurn('tell him the permit is approved', first.task, { contacts, userKey: 'u1', now: 1000 });
  assert.match(edited.answer, /the permit is approved/);
  assert.notEqual(edited.save.hash, first.save.hash);
});
test('email: cancel drops the task and nothing is saved', () => {
  const r = emailTurn('cancel', run(['draft an email to Braden Stephenson about the permit']).task, { contacts, userKey: 'u1' });
  assert.equal(r.task, null);
  assert.equal(r.confirmed, undefined);
});
test('email: drafting disabled says so instead of pretending', () => {
  const r = run(['draft an email to Braden Stephenson about the permit'], { canDraft: false });
  assert.match(r.answer, /can't save email drafts/);
});

test('contacts: exact, near, and suffix mismatch', () => {
  assert.deepEqual(matchContacts('Art Junior', contacts).exact.map(c => c.name), ['Art Jr.']);
  assert.deepEqual(matchContacts('Bard Jr.', contacts).near.map(c => c.name), ['Art Jr.']);
  assert.deepEqual(matchContacts('Bard Sr', contacts).near.map(c => c.name), ['Art Sr.']);
  assert.equal(matchContacts('Zed Quill', contacts).exact.length + matchContacts('Zed Quill', contacts).near.length, 0);
});

test('addresses: spoken and system forms match and produce at most two bounded queries', () => {
  const spoken = '707 East Vermont Avenue';
  const system = '707 E VERMONT AVE, ANAHEIM, CA 92805';
  assert.equal(normalizeAddress(spoken).key, '707 e vermont ave');
  assert.equal(normalizeAddress(system).key, '707 e vermont ave');
  assert.equal(normalizeAddress(system).zip, '92805');
  assert.ok(sameAddress(spoken, system));
  assert.ok(sameAddress('707 Vermont', system), 'partial address still matches');
  assert.ok(!sameAddress('717 East Vermont Avenue', system));
  assert.ok(!sameAddress('707 West Vermont Avenue', system));
  assert.deepEqual(addressQueries(system), ['707 E Vermont Ave', '707 vermont']);
  assert.equal(addressQueries('no number here').length, 0);
});

test('lookups: the supplied phrases parse to contractor, person, list and source', () => {
  assert.deepEqual(parseLookup('The most recent one from Lacy Construction.'), { recency: 'latest', contractor: 'Lacy Construction' });
  assert.equal(parseLookup('For the job for Braden Stephenson').person, 'Braden Stephenson');
  assert.equal(parseLookup('Can you pull all active jobs?').list, 'active');
  assert.equal(parseLookup('What awarded jobs do we have right now?').list, 'awarded');
  assert.equal(sourceFor('Look on the dispatch board.'), 'dispatch');
  assert.equal(sourceFor('What awarded jobs do we have right now?'), 'awarded');
  assert.equal(sourceFor('Create a change order.'), 'estimating');
  assert.equal(sourceFor('read my texts'), 'texts');
  assert.equal(isDispatchQuestion('who is working today'), true);
});
test('new request vs answer', () => {
  for (const text of ['Can you pull all active jobs?', 'What awarded jobs do we have right now?', 'Look on the dispatch board.', 'Draft an email to Art']) assert.ok(isNewRequest(text), text);
  for (const text of ['The most recent one from Lacy Construction.', '707 East Vermont Avenue', 'to Art Jr.', 'confirm']) assert.ok(!isNewRequest(text), text);
});
test('most recent says which date it used and does not guess', () => {
  const rows = [{ name: 'a', createdAt: '2026-10-01T00:00:00Z' }, { name: 'b', createdAt: '2026-11-20T00:00:00Z' }, { name: 'c' }];
  assert.equal(pickMostRecent(rows, 'change_orders').row.name, 'b');
  assert.equal(pickMostRecent(rows, 'change_orders').label, 'created date');
  assert.equal(pickMostRecent([{ name: 'x' }], 'jobs').none, true);
  assert.equal(pickMostRecent([{ name: 'x', updatedAt: '2026-11-20T00:00:00Z' }, { name: 'y', updatedAt: '2026-11-20T00:00:00Z' }], 'jobs').tie.length, 2);
});

test('failures are told apart', () => {
  assert.equal(classifyFailure({ status: 403 }), 'denied');
  assert.equal(classifyFailure({ code: 'access_store' }), 'denied');
  assert.equal(classifyFailure({ code: 'bridge_version' }), 'unsupported');
  assert.equal(classifyFailure({ status: 404 }), 'unsupported');
  assert.equal(classifyFailure({ code: 'no_match' }), 'no_results');
  assert.equal(classifyFailure({ status: 502 }), 'upstream');
  assert.equal(classifyFailure({ code: 'lookup_timeout' }), 'upstream');
  assert.equal(classifyFailure({}), 'none');
});
test('repeat guard: an empty query is not sent twice, an upstream failure gets one retry', () => {
  let task = {};
  assert.equal(guardCheck(task, 'estimating', 'Lacy Construction', 0).repeat, false);
  task = guardRecord(task, 'estimating', 'Lacy Construction', 'no_results', 0);
  assert.equal(guardCheck(task, 'estimating', ' lacy  construction ', 1000).repeat, true, 'same query, different spacing and case');
  assert.equal(guardCheck(task, 'estimating', 'Lacy Construction', 6 * 60000).repeat, false, 'expires');
  assert.equal(guardCheck(task, 'awarded', 'Lacy Construction', 1000).repeat, false, 'another source is a different question');
  task = guardRecord({}, 'estimating', 'x', 'upstream', 0);
  assert.equal(guardCheck(task, 'estimating', 'x', 1).repeat, false);
  task = guardRecord(task, 'estimating', 'x', 'upstream', 2);
  assert.equal(guardCheck(task, 'estimating', 'x', 3).repeat, true);
});

test('capabilities follow the configured tools and permissions', () => {
  const none = capabilities({}, { admin: true, mailbox: true });
  assert.deepEqual(none.list, []);
  const env = { ESTIMATING_URL: 'https://d.test', ESTIMATING_ACTION_KEY: 'k', EDGE_URL: 'https://e.test', EDGE_KEY: 'k', MCP_MAIL_DRAFT_TOKEN: 't', MCP_KEY: 'k'.repeat(16) };
  assert.ok(capabilities(env, { admin: true, mailbox: true }).can.emailDraft);
  assert.ok(!capabilities(env, { admin: false, mailbox: false }).can.deskWrite);
  assert.ok(!capabilities(env, { admin: true, mailbox: false }).can.emailDraft);
  assert.ok(!capabilities(env, { admin: true, mailbox: true }).can.emailSend);
});
test('typed text is not an external message', () => {
  assert.equal(externalMessageClaim('Did you get my text?'), 'texts');
  assert.equal(externalMessageClaim('did you get my Slack message'), 'slack');
  assert.equal(externalMessageClaim('I just emailed him, did you see it'), 'email');
  assert.equal(externalMessageClaim('can you hear me'), null);
  assert.equal(externalMessageClaim('Did you get what I typed'), null);
});
