// Jose's improvement loop: past bad calls replayed, masking, the review, and contacts he may remember.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice, { lookupCache } from '../netlify/functions/voice.mjs';
import review from '../netlify/functions/jose-review.mjs';
import { postReview } from '../netlify/functions/jose-review-scheduled.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { emailTurn, isCountQuestion, newEmailTask } from '../netlify/functions/lib/jose-task.mjs';
import { deskRequest } from '../netlify/functions/lib/jose-desk-read.mjs';
import { avoidRepeat, maskReply, maskText, recordCall, reviewCalls, reviewKey, reviewText } from '../netlify/functions/lib/jose-learning.mjs';

const base = 'http://127.0.0.1:8888';
function world(contacts = []) {
  const jarvis = memoryAdapter();
  const drafts = [], prompts = [];
  const env = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'g', DATA_MODE: 'sample',
    VOICE_SESSION_TURNS: '60', MCP_MAIL_DRAFT_TOKEN: 'draft-token', JOSE_EMAIL_CONTACTS: JSON.stringify(contacts) };
  const context = { env, store: memoryStore(), openStore: async () => jarvis, async fetchImpl(url, options = {}) {
    const body = JSON.parse(options.body);
    if (String(url).includes('groq.com')) { prompts.push(body); return Response.json({ choices: [{ message: { content: 'Three proposals were sent this month.' } }] }); }
    if (String(url).endsWith('/draft')) { drafts.push(body); return Response.json({ status: 'draft_saved', id: body.id }); }
    throw new Error('Unexpected fetch ' + url);
  } };
  const req = (action, data, headers = {}) => new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) });
  return { context, env, jarvis, drafts, prompts, async call() {
    const token = { 'x-a2z-voice': (await (await voice(req('start', {}, { 'x-a2z-key': env.DASHBOARD_KEY }), context)).json()).token };
    return { say: text => ask(req('turn', { id: randomUUID(), text, history: [] }, token), context).then(r => r.json()),
      act: (action, data = {}) => voice(req(action, data, token), context) };
  } };
}
const stored = async w => (await w.jarvis.getWithMetadata(reviewKey(new Date().toISOString().slice(0, 10))))?.data;

for (const past of JSON.parse(await readFile(new URL('./fixtures/jose-calls.json', import.meta.url), 'utf8'))) {
  test('past call: ' + past.name, async () => {
    lookupCache.invalidate('dashboard');
    const w = world(past.contacts);
    const { say } = await w.call();
    const seen = new Set();
    for (const turn of past.turns) {
      const { answer } = await say(turn.you);
      assert.match(answer, new RegExp(turn.jose), 'after "' + turn.you + '"');
      assert.ok(!seen.has(answer), 'never the same words twice: ' + answer);
      seen.add(answer);
    }
    lookupCache.invalidate('dashboard');
  });
}

test('company counts go to the operating report, one job still goes to the Desk', async () => {
  const w = world();
  const { say } = await w.call();
  const { answer } = await say('How many proposals were sent this month?');
  assert.equal(answer, 'Three proposals were sent this month.');
  assert.equal(w.prompts.at(-1).model, 'openai/gpt-oss-120b');
  assert.equal(deskRequest('How many proposals were sent this month?'), null);
  for (const text of ['How many leads did we get this week?', 'What is the number of bids sent in December?']) assert.ok(isCountQuestion(text), text);
  for (const text of ['How many change orders on this job?', 'When was the proposal sent for Harbor Plaza?', 'How many proposals for Lacy Construction?', 'How many estimates on 707 E Vermont Ave?']) assert.ok(!isCountQuestion(text), text);
});

test('a talked-over email request is not lost', async () => {
  const w = world();
  const { say } = await w.call();
  // The first turn is still reading contacts when the caller goes on, as on the 2026-12-21 call.
  const openStore = w.context.openStore;
  let slow = true;
  w.context.openStore = async () => { if (slow) { slow = false; await new Promise(done => setTimeout(done, 150)); } return openStore(); };
  lookupCache.invalidate('dashboard');
  const [first, second] = await Promise.all([say('Write an email for me.'), new Promise(done => setTimeout(done, 40)).then(() => say('for Art Junior at A to Z.'))]);
  assert.equal(first.error, 'Voice turn interrupted.');
  assert.match(second.answer, /email address for Art Junior/);
});

test('email task: half addresses, names with a company, and dictated words', () => {
  const turn = (text, task = newEmailTask(1, 'draft an email'), contacts = []) => emailTurn(text, { ...task, awaiting: task.awaiting ?? 'recipient' }, { now: 2, contacts, userKey: 'u' });
  const wrong = turn('to Art Junior at a2zcs.net');
  assert.equal(wrong.task.address, '', 'junior@a2zcs.net would be somebody else');
  assert.match(wrong.answer, /What goes before the at sign for Art Junior/);
  assert.equal(turn('bob at a2zcs.net').task.address, 'bob@a2zcs.net');
  assert.equal(turn('my email is bob at a2zcs.net').task.address, 'bob@a2zcs.net');
  const known = turn('to Art Jr.', undefined, [{ name: 'Art Jr.', email: 'artjr@a2zcs.net' }]);
  assert.equal(turn('at a2zcs.net', known.task).task.address, 'artjr@a2zcs.net', 'the same company keeps the known address');
  const body = turn('saying hello', undefined);
  assert.equal(body.task.body, 'hello');
  assert.match(body.answer, /Who is the email to/);
  assert.equal(turn('cancel').task, null);
});

test('masking removes names, addresses, numbers and message text, with or without capitals', () => {
  for (const [text, secrets] of [
    ['Draft an email to Art Jr. at artjr@a2zcs.net', ['Art', 'artjr', 'a2zcs']],
    ['draft an email to braden stephenson about the late invoice', ['braden', 'stephenson', 'invoice']],
    ['Status of 707 East Vermont Avenue', ['707', 'Vermont']],
    ['call Miguel Torres at 714-555-0188', ['Miguel', 'Torres', '0188']],
    ['the bid was $48,500 for harbor plaza', ['48,500', 'harbor', 'plaza']],
    ["I'll save a draft to Art Jr (art@a2zcs.net): we lost the job. It stays in Drafts. I won't send it.", ['Art Jr', 'art@', 'lost']],
    ['I heard "lacy construction". Give me a job name', ['lacy']],
  ]) for (const secret of secrets) assert.ok(!maskText(text).includes(secret), secret + ' in: ' + maskText(text));
  assert.ok(!maskText('ask lacy about it', ['Lacy']).toLowerCase().includes('lacy'), 'known names go anywhere');
  assert.equal(maskReply('we are running late', 'body'), '[message]');
  assert.equal(maskReply('art junior', 'address'), '[name or address]');
  assert.equal(maskReply('cancel', 'address'), 'cancel');
  assert.match(maskText('How many proposals were sent this month?'), /^How many proposals were sent this month\?$/);
});

test('misses are kept masked, counted, reviewed and removed; good calls leave no text', async () => {
  const w = world();
  const good = await w.call();
  await good.say('How many proposals were sent this month?');
  assert.deepEqual(await stored(w), { version: 1, counts: { calls: 1 }, misses: [] });

  const bad = await w.call();
  await bad.say('Draft an email to Braden Stephenson');
  await bad.say('I do not know it sorry');
  await bad.act('feedback', { id: 't', kind: 'wrong_name', note: 'I meant Art at 714-555-0188' });
  await bad.act('end');
  const day = await stored(w);
  assert.equal(day.counts.tasksStarted, 1);
  assert.equal(day.counts.wrongAnswers, 1);
  assert.equal(day.counts.repeatQuestions, 1);
  assert.deepEqual(day.misses.map(miss => miss.kind), ['repeat_question', 'wrong_name', 'quit_mid_task']);
  assert.ok(!/braden|stephenson|(?<!\d)0188(?!\d)|5550188/i.test(JSON.stringify(day)), JSON.stringify(day.misses));

  const api = (method, body, key = w.env.DASHBOARD_KEY) => review(new Request(base + '/api/jose-review', { method, headers: { 'x-a2z-key': key, origin: base, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) }), w.context);
  assert.equal((await api('GET', null, 'wrong-key-wrong-key')).status, 401);
  const shown = await (await api('GET')).json();
  assert.equal(shown.thisWeek.calls, 2);
  assert.equal(shown.groups.length, 3);
  assert.equal((await api('POST', { action: 'dismiss', id: day.misses[0].id })).status, 200);
  assert.equal((await api('POST', { action: 'dismiss', id: day.misses[0].id })).status, 404);
  assert.equal((await api('POST', { action: 'dismiss', id: '../x' })).status, 400);
  assert.equal((await stored(w)).misses.length, 2);
});

test('retention: a new day removes days past 14, and week over week counts are separate', async () => {
  const jarvis = memoryAdapter();
  const ctx = { env: {}, openStore: async () => jarvis };
  const day = 86400000, now = Date.parse('2026-12-21T12:00:00Z');
  await recordCall(ctx, { counts: { calls: 5 }, now: now - 20 * day });
  await recordCall(ctx, { counts: { calls: 3 }, now: now - 8 * day });
  await recordCall(ctx, { counts: { calls: 2, made_up: 9 }, miss: { kind: 'too_slow' }, now });
  assert.equal(await jarvis.getWithMetadata(reviewKey('2026-12-01')), null);
  const result = await reviewCalls(ctx, { now });
  assert.equal(result.thisWeek.calls, 2);
  assert.equal(result.lastWeek.calls, 3);
  assert.match(reviewText(result), /1\. Too slow: 1/);
});

test('a broken or slow store never breaks a call', async () => {
  const w = world();
  w.context.openStore = async () => { throw new Error('down'); };
  assert.equal(await recordCall(w.context, { counts: { calls: 1 } }), false);
  const started = Date.now();
  assert.equal(await recordCall({ openStore: () => new Promise(() => {}) }, { counts: { calls: 1 } }), false);
  assert.ok(Date.now() - started < 2500);
});

test('weekly Slack review is off without a channel, posts once, and holds no call text', async () => {
  const jarvis = memoryAdapter();
  const sent = [];
  const options = { openStore: async () => jarvis, now: Date.parse('2026-12-21T15:10:00Z'), fetchImpl: async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); } };
  assert.deepEqual(await postReview({ ...options, env: { SLACK_BOT_TOKEN: 'xoxb-test' } }), { skipped: true });
  const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_REVIEW_CHANNEL: 'C1' };
  await recordCall(options, { miss: { kind: 'other', turns: [{ you: 'secret words', jose: '' }] }, now: options.now });
  assert.deepEqual(await postReview({ ...options, env }), { posted: true });
  assert.deepEqual(await postReview({ ...options, env }), { skipped: true });
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].text.includes('secret words'));
});

test('an identical question outside email is reworded once, answers are left alone', () => {
  const ask1 = 'Which job? Give me the name or street address.';
  assert.equal(avoidRepeat(ask1, null, 'x').repeated, false);
  const again = avoidRepeat(ask1, ask1, 'the big one');
  assert.ok(again.repeated && again.answer !== ask1 && again.answer.includes('the big one'));
  assert.equal(avoidRepeat('Harbor Plaza is in Proposal Sent.', 'Harbor Plaza is in Proposal Sent.', 'status').repeated, false);
});

test('Groq: 120b first with 20b behind it, a pinned voice model wins, and one brief outage is retried', async () => {
  const { reason, reasoningProviders } = await import('../netlify/functions/lib/voice/providers.mjs');
  const env = { VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'g' };
  assert.equal(reasoningProviders(env)[0][2], 'openai/gpt-oss-120b');
  assert.equal(reasoningProviders({ ...env, GROQ_MODEL: 'other', VOICE_GROQ_MODEL: 'openai/gpt-oss-120b' })[0][2], 'openai/gpt-oss-120b');
  const run = async (first, headers = {}, extra = {}) => {
    let calls = 0;
    const ctx = { env: { ...env, ...extra }, signal: new AbortController().signal, fetchImpl: async () => (++calls === 1 ? new Response('', { status: first, headers }) : Response.json({ choices: [{ message: { content: 'ok' } }] })) };
    const result = await reason(ctx, []).catch(error => ({ error: error.status }));
    return { ...result, calls };
  };
  assert.equal((await run(503)).answer, 'ok');
  assert.equal((await run(429, { 'retry-after': '0.05' })).answer, 'ok');
  const covered = await run(429, { 'retry-after': '30' });
  assert.deepEqual([covered.answer, covered.model, covered.calls], ['ok', 'openai/gpt-oss-20b', 2], 'a long limit on 120b is answered by 20b in the same turn');
  const single = { VOICE_GROQ_BACKUP_MODEL: 'off' };
  assert.deepEqual(await run(429, { 'retry-after': '30' }, single), { error: 429, calls: 1 });
  assert.deepEqual(await run(401, {}, single), { error: 502, calls: 1 });
});
