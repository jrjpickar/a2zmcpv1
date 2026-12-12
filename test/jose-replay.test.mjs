// Replays the supplied failing calls against fake Desk, job search and mailbox services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { createLookupCache, cacheKey, FRESH_MS } from '../netlify/functions/lib/lookup-cache.mjs';

const base = 'http://127.0.0.1:8888';
const wiring = { EDGE_URL: 'https://edge.test', EDGE_KEY: 'edge-key', ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key' };
const lacyOld = { id: 'j1', name: '100 Main St, Irvine, CA 92618', stage: 'Job Awarded', status: 'won', pipeline: 'demo', pipelineName: 'Jobs', companyName: 'Lacy Construction', contactName: 'Sam Lee', updatedAt: '2026-09-01T00:00:00Z', score: 1 };
const lacyNew = { id: 'j2', name: '707 E VERMONT AVE, ANAHEIM, CA 92805', stage: 'Job Awarded', status: 'won', pipeline: 'demo', pipelineName: 'Jobs', companyName: 'Lacy Construction', contactName: 'Sam Lee', updatedAt: '2026-11-20T00:00:00Z', score: 1 };
const other = { id: 'j3', name: '9 Elm St', stage: 'Work In Progress', status: 'won', pipeline: 'demo', pipelineName: 'Jobs', companyName: 'Acme', contactName: 'Pat', updatedAt: '2026-10-01T00:00:00Z', score: 1 };

function world({ jobs = [lacyOld, lacyNew, other], extra = {} } = {}) {
  const log = { edge: [], desk: [], mail: [], drafts: [] };
  const env = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'test-groq',
    DATA_MODE: 'sample', MCP_MAIL_TOKEN: 'mail-token', MCP_MAIL_DRAFT_TOKEN: 'draft-token', JOSE_EMAIL_CONTACTS: JSON.stringify([{ name: 'Art Jr.', email: 'artjr@example.test' }, { name: 'Art Sr.', email: 'artsr@example.test' }]), ...wiring, ...extra };
  const context = { env, store: memoryStore(), async fetchImpl(url, options = {}) {
    const u = String(url);
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : null;
    if (u.includes('groq.com')) {
      // The model only pulls a job out of a sentence. It hears an address when there is one and nothing otherwise.
      const said = body.messages?.at(-1)?.content || '';
      const job = /vermont/i.test(said) ? '707 E VERMONT AVE, ANAHEIM, CA 92805' : '';
      return Response.json({ choices: [{ message: { content: JSON.stringify({ job, change: '', contact: '' }) } }] });
    }
    if (u === 'https://edge.test/v1/jobs/search') {
      log.edge.push(body);
      const rows = body.list ? jobs.filter(j => j.status === 'won') : jobs.filter(j => (j.name + ' ' + j.companyName).toLowerCase().includes(body.query.toLowerCase().split(' ')[0]));
      return Response.json({ jobs: rows });
    }
    if (u === 'https://desk.test/.netlify/functions/jarvis-actions') {
      log.desk.push(body);
      if (body.dryRun) return Response.json({ preview: { action: body.action, jobId: body.args.jobId, jobName: jobs.find(j => j.id === body.args.jobId)?.name, canConfirm: true, coNumber: 1, coName: 'Change Order #1', dueDate: '2026-12-20', hash: 'a'.repeat(64) } });
      return Response.json({ changeOrderId: 'co1', changeOrderName: 'Change Order #1', coNumber: 1, dueDate: '2026-12-20', dueDateSaved: true });
    }
    if (u.startsWith('https://a2zemails.netlify.app/api/mcp/mail/')) {
      log.mail.push(u);
      if (u.endsWith('/draft')) { log.drafts.push(body); return Response.json({ status: 'draft_saved', id: body.id }); }
      return Response.json({ messages: [], hasMore: false });
    }
    throw new Error('Unexpected fetch ' + u);
  } };
  const req = (action, data, headers = {}) => new Request(base + (action === 'turn' ? '/api/ask' : '/api/voice'), {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...data }) });
  return { env, context, log, req };
}
async function call(w) {
  const started = await voice(w.req('start', {}, { 'x-a2z-key': w.env.DASHBOARD_KEY }), w.context);
  const token = { 'x-a2z-voice': (await started.json()).token };
  const say = (text, extra = {}) => ask(w.req('turn', { id: randomUUID(), text, history: [], ...extra }, token), w.context).then(r => r.json());
  return { say, token };
}
const writes = w => w.log.desk.filter(c => !c.dryRun);

test('replay: "Create a change order" then the contractor, then an address, ends in one preview and one write', async () => {
  const w = world();
  const { say } = await call(w);
  const first = await say('Create a change order.');
  assert.match(first.answer, /Which job is the change order for\?/);
  const second = await say('The most recent one from Lacy Construction.');
  assert.doesNotMatch(second.answer, /no match|couldn't find|could not find/i);
  assert.match(second.answer, /Newest for Lacy Construction by last update is 707 E VERMONT AVE, ANAHEIM, CA 92805\./);
  assert.match(second.answer, /I'll draft Change Order #1/);
  assert.equal(w.log.desk.find(c => c.dryRun).args.jobId, 'j2', 'the newest job, by last update, not the oldest');
  assert.ok(w.log.edge.length <= 3, 'bounded job searches: ' + w.log.edge.length);
  assert.equal((await say('confirm')).answer.startsWith('Done. I created Change Order #1'), true);
  await say('confirm');
  assert.equal(writes(w).length, 1, 'a repeated confirm never writes twice');
});

test('replay: an explicit new request replaces the stuck task, and the repeat is served from cache', async () => {
  const w = world();
  const { say } = await call(w);
  await say('Create a change order.');
  const active = await say('Can you pull all active jobs?');
  assert.match(active.answer, /^Active jobs: /);
  assert.match(active.answer, /707 E VERMONT AVE/);
  const before = w.log.edge.length;
  const awarded = await say('What awarded jobs do we have right now?');
  assert.match(awarded.answer, /^Awarded jobs: /);
  assert.equal(w.log.edge.length, before, 'identical list by the same user is not fetched again');
  const refreshed = await say('refresh the awarded jobs');
  assert.match(refreshed.answer, /^Awarded jobs: /);
  assert.equal(w.log.edge.length, before + 1, 'an explicit refresh does fetch');
  assert.equal(w.log.edge[0].list, true);
  assert.equal(writes(w).length, 0);
});

test('replay: the dispatch board is not answered by the Estimating Desk, and no Desk call is made', async () => {
  const w = world();
  const { say } = await call(w);
  await say('Create a change order.');
  const out = await say('Look on the dispatch board.');
  assert.notEqual(out.provider, 'jose');
  const person = await say('For the job for Braden Stephenson');
  assert.notEqual(person.provider, 'jose');
  assert.equal(w.log.desk.length, 0);
});

test('replay: a name that finds nothing is reported once, then not searched again', async () => {
  const w = world({ jobs: [other] });
  const { say } = await call(w);
  await say('Create a change order.');
  const miss = await say('The most recent one from Zed Construction.');
  assert.match(miss.answer, /searched the Estimating Desk and found nothing/);
  const searches = w.log.edge.length;
  const again = await say('The most recent one from Zed Construction.');
  assert.match(again.answer, /already searched for Zed Construction/);
  assert.equal(w.log.edge.length, searches, 'no second upstream call for the same failed query');
});

test('replay: email by voice keeps the recipient across turns, accepts the correction, saves one draft, never sends', async () => {
  const w = world();
  const { say } = await call(w);
  assert.equal((await say('Hey Jose, I need you to draft an email')).answer, 'Who is the email to?');
  assert.match((await say('to Bard Jr.')).answer, /Did you mean Art Jr\.\?/);
  assert.equal((await say('Art Junior.')).answer, 'What should it say?');
  const preview = await say('tell him the permit is approved');
  assert.match(preview.answer, /save a draft to Art Jr\. \(artjr@example\.test\): the permit is approved\./);
  assert.equal(w.log.drafts.length, 0, 'nothing is written before confirm');
  const done = await say('confirm');
  assert.match(done.answer, /The draft is in your Drafts\. I did not send it\./);
  assert.equal(w.log.drafts.length, 1);
  assert.equal(w.log.drafts[0].to, 'artjr@example.test');
  await say('confirm');
  assert.equal(w.log.drafts.length, 1, 'a second confirm does not write a second draft');
  assert.ok(w.log.mail.every(u => !/send/.test(u)));
});

test('replay: a new request sets a held email draft aside, so a later "confirm" does not save it', async () => {
  const w = world();
  const { say } = await call(w);
  await say('draft an email to Art Jr. about the permit');
  await say('Can you pull all active jobs?');
  const out = await say('confirm');
  assert.equal(w.log.drafts.length, 0);
  assert.doesNotMatch(out.answer, /Drafts/);
});

test('replay: a text typed here is not an external message; texts are only claimed after they are read', async () => {
  const w = world();
  const { say } = await call(w);
  const slack = await say('Did you get my Slack message?');
  assert.match(slack.answer, /can't read Slack/);
  assert.doesNotMatch(slack.answer, /^Yes/);
});

test('replay: capability answers follow the configured tools and never claim sending', async () => {
  const w = world();
  const { say } = await call(w);
  const one = await say('What can you do?');
  const two = await say('what can you do');
  assert.equal(one.answer, two.answer);
  assert.match(one.answer, /save an email draft/);
  assert.match(one.answer, /never send email/);
  const bare = world({ extra: { MCP_MAIL_DRAFT_TOKEN: '', MCP_MAIL_TOKEN: '' } });
  const out = await (await call(bare)).say('what can you do');
  assert.doesNotMatch(out.answer, /email draft/);
});

test('replay: a late result from an older turn cannot overwrite the current turn', async () => {
  const w = world();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const original = w.context.fetchImpl;
  w.context.fetchImpl = async (url, options) => { if (String(url) === 'https://edge.test/v1/jobs/search') await gate; return original(url, options); };
  const { say, token } = await call(w);
  const slow = say('draft a change order on 707 East Vermont Avenue for extra wall');
  await new Promise(resolve => setTimeout(resolve, 20));
  const quick = await ask(w.req('turn', { id: randomUUID(), text: 'What can you do?', history: [] }, token), w.context).then(r => r.json());
  assert.match(quick.answer, /Right now I can/);
  release();
  const late = await slow;
  assert.match(late.error || '', /interrupted/i);
  assert.equal(writes(w).length, 0);
});

test('cache: keys never cross users, scopes or sources, and ttl is by data type', async () => {
  const k = (user, scope, source, query) => cacheKey({ user, scope, source, query });
  assert.notEqual(k('a', 'am', 'desk', 'x'), k('b', 'am', 'desk', 'x'));
  assert.notEqual(k('a', 'am', 'desk', 'x'), k('a', '--', 'desk', 'x'));
  assert.notEqual(k('a', 'am', 'desk', 'x'), k('a', 'am', 'jobs', 'x'));
  assert.equal(k('a', 'am', 'desk', ' X  y '), k('a', 'am', 'desk', 'x y'));
  let at = 0, loads = 0;
  const cache = createLookupCache({ now: () => at });
  const load = async () => { loads++; return { n: loads }; };
  const parts = { user: 'a', scope: 'am', source: 'jobs', query: 'q' };
  await Promise.all([cache.read(parts, 'job', load), cache.read(parts, 'job', load), cache.read(parts, 'job', load)]);
  assert.equal(loads, 1, 'concurrent identical requests share one upstream call');
  assert.equal((await cache.read(parts, 'job', load)).cache, 'hit');
  await cache.read({ ...parts, user: 'b' }, 'job', load);
  assert.equal(loads, 2, 'another user does not get the first user\'s result');
  at += FRESH_MS.job + 1;
  await cache.read(parts, 'job', load);
  assert.equal(loads, 3, 'expired entries reload');
  cache.invalidate('a');
  await cache.read(parts, 'job', load);
  assert.equal(loads, 4, 'a write by the user clears their entries');
  // Source down: an entry under five minutes old is returned and marked stale; a failure with no copy throws.
  at += FRESH_MS.job + 1;
  const down = async () => { throw Object.assign(new Error('x'), { status: 502 }); };
  assert.equal((await cache.read(parts, 'job', down)).cache, 'stale');
  at += 6 * 60000;
  await assert.rejects(cache.read(parts, 'job', down));
});
