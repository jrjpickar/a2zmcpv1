// Regression: "what's next on <job>" and "status of the <company> job" go through the Desk read path, not the mailbox.
// Fixtures only: fake job IDs, company names and Desk answers. No live Desk, HighLevel, Slack, Groq or mailbox calls.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { deskRequest, looksLikeJobId } from '../netlify/functions/lib/jose-desk-read.mjs';
import { routeIntent } from '../netlify/functions/lib/jarvis-routing.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache, signInAction } from '../netlify/functions/lib/users.mjs';
import { post } from './jarvis-helpers.mjs';

const JOB_ID = 'aB3dE5fG7hI9jK1lM2nO';
const env = { GHL_SESSION_SECRET: 's'.repeat(32), GHL_APP_SHARED_SECRET: 'local-fixture', GHL_MARKETPLACE_COMPANY_ID: 'company',
  GHL_LOCATION_ID: 'loc', GHL_MARKETPLACE_ALLOWED_USERS: 'first,second', GHL_MARKETPLACE_ADMIN_USERS: 'first,second',
  DASHBOARD_KEY: 'a2z-dashboard-test-key', ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'local-fixture' };
const personal = userId => ({ 'x-a2z-session': createMarketplaceSession({ userId, companyId: 'company', activeLocation: 'loc' }, env).token });
const keyOnly = { 'x-a2z-key': env.DASHBOARD_KEY };
const sent = { label: 'Current Desk stage', value: 'Proposal Sent', source: 'Desk pipeline (HighLevel)' };
const record = (id, name) => ({ job: { id, name }, facts: [sent], links: [] });
const USERS = JSON.stringify([{ uid: 'u_aaaaaaaaaa', name: 'First Person', ghlUserId: 'first' }]);

function chat(respond, settings = {}) {
  clearUsersCache();
  const calls = [], store = memoryAdapter();
  const handler = createJarvisHandler({ env: { ...env, ...settings }, openStore: async () => store,
    classifier: async () => assert.fail('Desk reads skip model classification'),
    fetchImpl: async (url, init) => {
      assert.equal(String(url), env.ESTIMATING_URL + '/.netlify/functions/jarvis-actions', 'only the Desk may be called');
      const payload = JSON.parse(init.body);
      calls.push(payload);
      return respond(payload);
    } });
  const send = (prompt, { threadId, headers = personal('first'), stateless = false } = {}) => handler(post('/api/jarvis',
    { role: 'main', prompt, ...(stateless ? {} : threadId ? { threadId } : { newThread: true }) }, headers)).then(async r => ({ status: r.status, ...(await r.json()) }));
  return { calls, send };
}

test('routing: a full job ID, a company, an address and "status of the <company> job" are Desk reads', () => {
  assert.deepEqual(deskRequest("what's next on " + JOB_ID, '', null), { view: 'status', jobId: JOB_ID, next: true });
  assert.deepEqual(deskRequest("What's next on job ID " + JOB_ID + '?', '', null), { view: 'status', jobId: JOB_ID, next: true });
  assert.deepEqual(deskRequest("what's next on Lacy Construction?", '', null), { view: 'status', query: 'Lacy Construction', next: true });
  assert.deepEqual(deskRequest('what is next for the Lacy Construction job', '', null), { view: 'status', query: 'Lacy Construction', next: true });
  assert.deepEqual(deskRequest('status of the Lacy Construction job', '', null), { view: 'status', query: 'Lacy Construction' });
  assert.equal(deskRequest("what's next on 707 E Vermont Ave", '', null).query, '707 E Vermont Ave');
  assert.ok(looksLikeJobId(JOB_ID));
  assert.ok(!looksLikeJobId('Lacy Construction') && !looksLikeJobId('Construction') && !looksLikeJobId('1234567890123456'));
});

test('routing: explicit email, calendar and non-job questions are not taken by the Desk', () => {
  for (const text of ["what's next on the email from Lacy Construction", 'search my email for Lacy Construction', "what's next in my inbox",
    "what's next on my calendar", "what's next today", "what's next on the schedule"]) {
    assert.equal(deskRequest(text, '', null), null, text);
  }
  assert.equal(routeIntent('search my email for Lacy Construction'), 'email');
  // A company with "mail" in its name is still a job name.
  assert.equal(deskRequest("what's next on Mail Boxes Etc", '', null).query, 'Mail Boxes Etc');
});

test('chat: what is next on a full job ID returns the recorded stage and a next action', async () => {
  const { calls, send } = chat(() => Response.json(record(JOB_ID, 'Lacy Construction, 500 Fixture St')));
  const out = await send("what's next on " + JOB_ID);
  assert.equal(out.status, 200);
  // `next` stays in Jose; the Desk only gets the read.
  assert.deepEqual(calls[0].args, { view: 'status', jobId: JOB_ID });
  assert.match(out.answer, /Current Desk stage: Proposal Sent/);
  assert.match(out.answer, /out with the GC/);
  assert.deepEqual(out.trace, ['main', 'estimating']);
});

test('chat: a unique company name resolves and answers stage plus next action', async () => {
  const { calls, send } = chat(() => Response.json(record('job1', 'Lacy Construction, 500 Fixture St')));
  const next = await send("what's next on Lacy Construction");
  assert.equal(calls[0].args.query, 'Lacy Construction');
  assert.match(next.answer, /Proposal Sent/);
  assert.match(next.answer, /out with the GC/);
  const status = await send('status of the Lacy Construction job');
  assert.match(status.answer, /Current Desk stage: Proposal Sent/);
  assert.doesNotMatch(status.answer, /out with the GC/, 'plain status does not add a suggestion');
});

test('chat: several matches ask which one, and the number keeps the "what is next" question', async () => {
  const { calls, send } = chat(({ args }) => args.jobId
    ? Response.json(record(args.jobId, 'Lacy Construction, 2 Fixture Ave'))
    : Response.json({ matches: [{ id: 'jobA', name: 'Lacy Construction, 1 Fixture St' }, { id: 'jobB', name: 'Lacy Construction, 2 Fixture Ave' }], total: 2 }));
  const first = await send("what's next on Lacy Construction");
  assert.match(first.answer, /Which Desk record do you mean/);
  assert.match(first.answer, /1\. Lacy Construction, 1 Fixture St/);
  const second = await send('2', { threadId: first.threadId });
  assert.deepEqual(calls[1].args, { view: 'status', jobId: 'jobB' });
  assert.match(second.answer, /Proposal Sent/);
  assert.match(second.answer, /out with the GC/);
});

test('chat: no match, Desk upstream failure and an unknown stage are reported distinctly', async () => {
  const none = await chat(() => Response.json({ missing: true })).send("what's next on Nobody Corp");
  assert.match(none.answer, /found no matching record/);
  const down = await chat(() => Response.json({ code: 'highlevel_unavailable' }, { status: 503 })).send("what's next on Lacy Construction");
  assert.match(down.answer, /HighLevel returned an error/);
  assert.doesNotMatch(down.answer, /no matching record/);
  const odd = await chat(() => Response.json({ ...record('job1', 'Lacy'), facts: [{ label: 'Current Desk stage', value: 'Mystery Stage', source: 'Desk' }] })).send("what's next on Lacy");
  assert.match(odd.answer, /no suggested next step for Mystery Stage/);
});

test('identity: a shared-key session is refused with a sign-in action and never reaches the Desk', async () => {
  const { calls, send } = chat(() => Response.json(record('job1', 'Lacy')), { A2Z_USERS: USERS, A2Z_SIGNIN_URL: 'https://ops.a2z.test/?highlevel=1' });
  assert.equal((await send('status of the Lacy Construction job', { headers: keyOnly })).status, 403);
  const out = await send('status of the Lacy Construction job', { headers: keyOnly, stateless: true });
  assert.equal(out.status, 200);
  assert.match(out.answer, /shared dashboard key is not a person/);
  assert.equal(out.signIn.kind, 'personal');
  assert.equal(out.signIn.url, 'https://ops.a2z.test/?highlevel=1');
  assert.equal(calls.length, 0);
  const next = await send("what's next on " + JOB_ID, { headers: keyOnly, stateless: true });
  assert.equal(next.signIn.kind, 'personal');
  assert.equal(calls.length, 0);
});

test('identity: a personal sign-in is passed to the Desk as the actor; no sign-in URL leaks when unset or unsafe', async () => {
  const { calls, send } = chat(() => Response.json(record('job1', 'Lacy')), { A2Z_USERS: USERS });
  const out = await send("what's next on Lacy");
  assert.equal(out.signIn, undefined);
  assert.equal(calls[0].actor, 'first');
  const bare = await chat(() => Response.json({}), { A2Z_USERS: USERS }).send('status of the Lacy job', { headers: keyOnly, stateless: true });
  assert.equal(bare.signIn.kind, 'personal');
  assert.equal(bare.signIn.url, undefined);
  const shared = { shared: true, sharedAllowed: false };
  assert.equal(signInAction(shared, { A2Z_SIGNIN_URL: 'http://ops.a2z.test' }).url, undefined);
  assert.equal(signInAction(shared, { A2Z_SIGNIN_URL: 'https://user:pw@ops.a2z.test' }).url, undefined);
  assert.equal(signInAction({ shared: true, sharedAllowed: true }, {}), null);
  assert.equal(signInAction({ denied: 'revoked' }, {}), null);
});

test('identity: the legacy opt-in and an empty directory still let the shared key read, as before', async () => {
  const legacy = chat(() => Response.json(record('job1', 'Lacy')), { A2Z_USERS: USERS, A2Z_LEGACY_SHARED_KEY: '1', ESTIMATING_DASHBOARD_USER_ID: 'first' });
  assert.match((await legacy.send('status of the Lacy job', { headers: keyOnly, stateless: true })).answer, /Proposal Sent/);
  const empty = chat(() => Response.json(record('job1', 'Lacy')), { ESTIMATING_DASHBOARD_USER_ID: 'first' });
  assert.match((await empty.send('status of the Lacy job', { headers: keyOnly, stateless: true })).answer, /Proposal Sent/);
});
