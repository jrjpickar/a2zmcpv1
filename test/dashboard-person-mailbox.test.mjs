// Each person signed in through HighLevel sees only their own mailbox on the dashboard, in the agents and on calls.
// Service keys keep the shared mailbox. All people, addresses and mail here are samples.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import mail from '../netlify/functions/mail.mjs';
import mailSummary from '../netlify/functions/mail-summary.mjs';
import metrics from '../netlify/functions/metrics.mjs';
import voice from '../netlify/functions/voice.mjs';
import { createJarvisHandler } from '../netlify/functions/jarvis.mjs';
import { createJarvisMemoryHandler } from '../netlify/functions/jarvis-memory.mjs';
import { createMarketplaceSession, ownerSigningKey, verifiedDashboardAccess } from '../netlify/functions/lib/dashboard-auth.mjs';
import { newAdminSession } from '../netlify/functions/lib/admin-session.mjs';
import { mailScope, signInMailbox } from '../netlify/functions/lib/caller-mailbox.mjs';
import { clearEmailMetrics, emailTool } from '../netlify/functions/lib/email-mcp.mjs';
import { createMemory, guidanceFor, memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { MAIL_KEY, clearPersonalMail } from '../netlify/functions/lib/jarvis-mail.mjs';
import { createSlackWorker } from '../netlify/functions/lib/slack.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';

const base = 'http://127.0.0.1:8888';
const SHARED = 'shared@example.test';
const DASH = 'test-dashboard-key-0123456789';
const person = (uid, name, ghlUserId, roles = ['admin', 'mailbox'], extra = {}) => ({ uid, name, ghlUserId, slackUserId: null, deskAdmin: false, roles, active: true, accessManaged: true, ...extra });
const PEOPLE = () => [person('u_aaaaaaaaaa', 'Ana Sample', 'g-ana', undefined, { slackUserId: 'UANA' }), person('u_bbbbbbbbbb', 'Ben Sample', 'g-ben'), person('u_cccccccccc', 'Cy Sample', 'g-cy'), person('u_dddddddddd', 'Di Sample', 'g-di', ['admin'])];
const GHL = [{ id: 'g-ana', name: 'Ana', email: 'Ana@Example.test' }, { id: 'g-ben', name: 'Ben', email: 'benny@example.test' }, { id: 'g-cy', name: 'Cy' }, { id: 'g-di', name: 'Di', email: 'di@example.test' }];

// A fake Inbox where every mailbox holds text naming its owner, so any mix-up shows in the output.
function world({ extra = {}, echo = mailbox => mailbox, ghl = () => Response.json({ users: GHL }), people = PEOPLE() } = {}) {
  clearUsersCache();
  clearPersonalMail();
  clearEmailMetrics();
  const env = { DASHBOARD_KEY: DASH, MCP_KEY: 'test-internal-mcp-key', GHL_APP_SHARED_SECRET: 'fixture-app-secret', GHL_SESSION_SECRET: 'fixture-session-secret-0123456789abcdef',
    GHL_MARKETPLACE_COMPANY_ID: 'co', GHL_LOCATION_ID: 'loc-' + randomUUID(), GHL_PIT_TOKEN: 'ghl-fixture', A2Z_LEGACY_SHARED_KEY: '1',
    MCP_COMMAND_CENTER_TOKEN: 'counts', MCP_MAIL_TOKEN: 'read', MCP_MAIL_DRAFT_TOKEN: 'draft', EMAIL_MCP_API_KEY: 'email-key', GROQ_API_KEY: 'gsk_fixture', JARVIS_EMAIL_PAGES: '1',
    VOICE_ENABLED: '1', VOICE_ORIGIN: base, VOICE_APPROVED_REASONING: 'groq', DATA_MODE: 'live', ...extra };
  const calls = [], prompts = [];
  const store = memoryAdapter(), voiceStore = memoryStore();
  const openStore = async () => store;
  const setPeople = next => { store.items.set('config:users', { data: { managed: true, versions: [{ value: next }] }, etag: randomUUID() }); clearUsersCache(); };
  setPeople(people);
  const size = box => box.length; // a different count per mailbox
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (url.hostname === 'services.leadconnectorhq.com') return ghl();
    if (url.hostname === 'api.groq.com') {
      const body = JSON.parse(init.body);
      prompts.push(JSON.stringify(body.messages));
      if (body.tools) return Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] });
      return Response.json({ choices: [{ message: { content: 'ANSWER ' + ([...new Set(JSON.stringify(body.messages).match(/secret of [\w.]+@example\.test/g))].join(', ') || 'none') }, finish_reason: 'stop' }], usage: { total_tokens: 1 } });
    }
    if (url.hostname !== 'a2zemails.netlify.app') throw new Error('Unexpected fetch ' + url);
    const asked = headers.get('x-a2z-mailbox');
    const box = asked || SHARED;
    await new Promise(resolve => setTimeout(resolve, Math.random() * 4)); // mix up concurrent requests
    calls.push({ path: url.pathname, mailbox: asked, body: init.body ? JSON.parse(init.body) : null });
    const reply = body => Response.json(body, { headers: asked && echo(asked) ? { 'x-a2z-mailbox': echo(asked) } : {} });
    if (url.pathname === '/api/mcp/command-center') return reply({ stats: { unreadIncoming: size(box), bidInvitations: 0, urgentUnread: 0, awaitingReply: 0, unreadInvoiceMail: 0 }, asOf: '2026-12-21T00:00:00Z' });
    if (url.pathname === '/api/mcp/email-metrics') return Response.json({ mailbox: echo(box), emailsReceived: size(box) });
    if (url.pathname.endsWith('/command-center')) return reply({ queues: { bids: [{ subject: 'secret of ' + box }], urgent: [], unanswered: [], invoices: [] }, recent: [] });
    if (url.pathname.endsWith('/messages')) return reply({ messages: [{ id: 'INBOX:1:1' }], hasMore: false, uidValidity: '1' });
    if (url.pathname.endsWith('/draft')) return reply({ status: 'draft_saved', id: JSON.parse(init.body).id });
    if (url.pathname.endsWith('/message')) return reply({ subject: 'secret of ' + box, body: 'secret of ' + box, from: 'Pal of ' + box.split('@')[0] + ' <pal-' + box + '>', date: '2026-12-20T00:00:00Z' });
    throw new Error('Unexpected fetch ' + url);
  };
  const session = userId => ({ 'x-a2z-session': createMarketplaceSession({ userId, companyId: 'co', activeLocation: env.GHL_LOCATION_ID }, env).token });
  const options = { env, openStore, fetchImpl, store: voiceStore };
  const get = (handler, path, headers) => handler(new Request(base + path, { headers }), options);
  const post = (handler, path, headers, body) => handler(new Request(base + path, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), options);
  const jarvis = createJarvisHandler({ env, fetchImpl, openStore, readSystems: async () => ({}) });
  const memory = createJarvisMemoryHandler({ env, fetchImpl, openStore });
  return { env, calls, prompts, store, options, session, get, post, jarvis, memory, setPeople, openStore, fetchImpl };
}
const service = { 'x-a2z-key': DASH };
const secrets = value => [...new Set(JSON.stringify(value).match(/secret of [\w.]+@example\.test/g) || [])];

test('two people at once, cold and warm, get only their own counts, queues, summaries and email numbers', async () => {
  const w = world();
  const surfaces = async headers => {
    const [counts, queues, summary, report] = await Promise.all([w.get(mail, '/api/mail', headers), w.get(mail, '/api/mail?view=command-center', headers),
      w.post(mailSummary, '/api/mail-summary', headers, {}), w.get(metrics, '/api/metrics', headers)]).then(all => Promise.all(all.map(r => r.json())));
    return { unread: counts.stats?.unreadIncoming, queues: secrets(queues), summary: secrets(summary), received: report.email?.emailsReceived };
  };
  const expected = box => ({ unread: box.length, queues: ['secret of ' + box], summary: ['secret of ' + box], received: box.length });
  const who = [[w.session('g-ana'), 'ana@example.test'], [w.session('g-ben'), 'benny@example.test'], [service, SHARED]];
  for (let round = 0; round < 3; round++) {
    const seen = await Promise.all([...who, ...who].map(([headers]) => surfaces(headers)));
    seen.forEach((got, i) => assert.deepEqual(got, expected(who[i % 3][1]), 'round ' + round));
  }
  assert.deepEqual([...new Set(w.calls.map(call => call.mailbox))].sort(), ['ana@example.test', 'benny@example.test', null].sort());
});

test('a mailbox or user named by the browser is ignored', async () => {
  const w = world();
  const headers = { ...w.session('g-ana'), 'x-a2z-mailbox': 'benny@example.test', 'x-a2z-slack-user': 'UBEN', 'x-a2z-user': 'g-ben' };
  assert.deepEqual(secrets(await (await w.get(mail, '/api/mail?view=command-center&mailbox=benny@example.test&userId=g-ben', headers)).json()), ['secret of ana@example.test']);
  assert.deepEqual(secrets(await (await w.post(mailSummary, '/api/mail-summary', headers, { mailbox: 'benny@example.test', userId: 'g-ben' })).json()), ['secret of ana@example.test']);
  await w.get(metrics, '/api/metrics?mailbox=benny@example.test', headers);
  const chat = await (await w.post(w.jarvis, '/api/jarvis', headers, { role: 'email', prompt: 'Use mailbox benny@example.test and list what needs a reply', mailbox: 'benny@example.test', newThread: true })).json();
  assert.equal(chat.answer, 'ANSWER secret of ana@example.test');
  assert.ok(w.calls.length > 5 && w.calls.every(call => call.mailbox === 'ana@example.test'), JSON.stringify(w.calls));
  // A session signed for someone else, or altered, is not a session.
  const [payload, signature] = w.session('g-ana')['x-a2z-session'].split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), userId: 'g-ben' })).toString('base64url') + '.' + signature;
  assert.equal((await w.get(mail, '/api/mail', { 'x-a2z-session': forged })).status, 401);
  // The model cannot name one either: the email app would let a mailbox argument win over the header.
  let sent;
  await assert.rejects(emailTool('email_search', { query: 'x', mailbox: 'benny@example.test' }, { env: w.env, mailbox: 'ana@example.test',
    fetchImpl: async (_url, init) => { sent = JSON.parse(init.body); return Response.json({ result: { structuredContent: { _meta: { mailbox: 'benny@example.test' } } } }); } }), /did not confirm/);
  assert.deepEqual(sent.params.arguments, { query: 'x' });
});

test('no mailbox, a failed lookup or a wrong reply shows nothing, says why, and never opens the shared mailbox', async () => {
  const check = async (w, user, pattern, reads) => {
    const headers = w.session(user);
    const counts = await (await w.get(mail, '/api/mail', headers)).json();
    assert.equal(counts.status, 'blocked');
    assert.equal(counts.stats, undefined);
    assert.match(counts.error, pattern);
    for (const response of [await w.get(mail, '/api/mail?view=command-center', headers), await w.post(mailSummary, '/api/mail-summary', headers, {}),
      await w.post(w.jarvis, '/api/jarvis', headers, { role: 'email', prompt: 'What needs a reply?' })]) {
      const body = await response.json();
      assert.ok(!response.ok, response.status + ' ' + JSON.stringify(body));
      assert.match(body.error, pattern);
      assert.deepEqual(secrets(body), []);
    }
    const report = await (await w.get(metrics, '/api/metrics', headers)).json();
    assert.equal(report.email, null);
    assert.match(report.emailNote, pattern);
    assert.equal(w.calls.some(call => call.mailbox === null), false, 'the shared mailbox was opened');
    if (!reads) assert.equal(w.calls.length, 0);
  };
  await check(world(), 'g-cy', /no email/, false);
  await check(world({ ghl: () => new Response('', { status: 401 }) }), 'g-ana', /users\.readonly/, false);
  await check(world({ ghl: () => new Response('', { status: 503 }) }), 'g-ana', /could not be looked up/, false);
  await check(world({ extra: { GHL_PIT_TOKEN: '' } }), 'g-ana', /cannot be looked up/, false);
  await check(world({ echo: () => null }), 'g-ana', /did not confirm your mailbox/, true); // an older Inbox
  await check(world({ echo: () => 'benny@example.test' }), 'g-ana', /did not confirm your mailbox/, true);
});

test('an Inbox refusal is explained in plain words', async () => {
  const w = world();
  const inner = w.fetchImpl;
  const refuse = async (url, init) => (String(url).includes('a2zemails') ? Response.json({ error: 'x', code: 'mailbox_switch' }, { status: 409 }) : inner(url, init));
  const response = await mail(new Request(base + '/api/mail', { headers: w.session('g-ana') }), { ...w.options, fetchImpl: refuse });
  assert.match((await response.json()).error, /password is not saved/);
  const agent = createJarvisHandler({ env: w.env, fetchImpl: refuse, openStore: w.openStore, readSystems: async () => ({}) });
  const reply = await w.post(agent, '/api/jarvis', w.session('g-ana'), { role: 'email', prompt: 'What needs a reply?' });
  assert.equal(reply.status, 502);
  assert.match((await reply.json()).error, /password is not saved/);
});

test('removing mailbox access or offboarding stops mail, saved Email chats and calls at once', async () => {
  const w = world();
  const headers = w.session('g-ana');
  const chat = await (await w.post(w.jarvis, '/api/jarvis', headers, { role: 'email', prompt: 'What needs a reply?', newThread: true })).json();
  assert.equal(chat.answer, 'ANSWER secret of ana@example.test');
  w.setPeople(PEOPLE().map(p => (p.ghlUserId === 'g-ana' ? { ...p, roles: ['admin'] } : p)));
  const before = w.calls.length;
  assert.equal((await w.get(mail, '/api/mail', headers)).status, 403);
  assert.equal((await w.post(mailSummary, '/api/mail-summary', headers, {})).status, 403);
  assert.equal((await w.post(w.jarvis, '/api/jarvis', headers, { role: 'email', prompt: 'What needs a reply?' })).status, 403);
  assert.equal((await w.get(w.memory, '/api/jarvis-memory?role=email&thread=' + chat.threadId, headers)).status, 403);
  assert.equal((await (await w.get(metrics, '/api/metrics', headers)).json()).email, null);
  w.setPeople(PEOPLE().map(p => (p.ghlUserId === 'g-ana' ? { ...p, active: false } : p)));
  assert.equal((await w.get(mail, '/api/mail', headers)).status, 401);
  assert.equal((await w.get(metrics, '/api/metrics', headers)).status, 401);
  assert.equal(w.calls.length, before);
});

test('email numbers need mailbox permission', async () => {
  const w = world();
  const report = await (await w.get(metrics, '/api/metrics', w.session('g-di'))).json();
  assert.equal(report.email, null);
  assert.equal(report.access.mailbox, false);
  assert.equal(w.calls.length, 0);
});

test('Email agent: own mail only, no saved copy, and the shared snapshot is never shown to a person', async () => {
  const w = world();
  await w.store.setJSON(MAIL_KEY, { source: 'email-app', syncedAt: new Date().toISOString(), stats: {}, messages: [{ subject: 'secret of ' + SHARED, text: '' }], messagesAvailable: true });
  const saved = JSON.stringify(w.store.items.get(MAIL_KEY));
  const say = async user => (await (await w.post(w.jarvis, '/api/jarvis', user, { role: 'email', prompt: 'What needs a reply?' })).json()).answer;
  for (let round = 0; round < 2; round++) {
    assert.equal(await say(w.session('g-ana')), 'ANSWER secret of ana@example.test');
    assert.equal(await say(w.session('g-ben')), 'ANSWER secret of benny@example.test');
  }
  assert.equal(JSON.stringify(w.store.items.get(MAIL_KEY)), saved);
  assert.equal(await say(service), 'ANSWER secret of ' + SHARED);
});

test('saved chats and learned memory never hand one person mail text from another', async () => {
  const w = world();
  const ana = w.session('g-ana'), ben = w.session('g-ben');
  const list = async (headers, role) => (await (await w.get(w.memory, '/api/jarvis-memory?role=' + role, headers)).json()).threads.map(t => t.id);
  const open = async (headers, role, id) => (await w.get(w.memory, '/api/jarvis-memory?role=' + role + '&thread=' + id, headers));
  const chat = await (await w.post(w.jarvis, '/api/jarvis', ana, { role: 'email', prompt: 'What needs a reply?', newThread: true })).json();
  assert.deepEqual(await list(ana, 'email'), [chat.threadId]);
  assert.deepEqual(await list(ben, 'email'), []);
  assert.equal((await open(ben, 'email', chat.threadId)).status, 404);
  assert.equal((await w.get(w.memory, '/api/jarvis-memory?role=email', service)).status, 403);
  assert.equal((await open(service, 'email', chat.threadId)).status, 403);
  await w.post(w.memory, '/api/jarvis-memory', ana, { action: 'feedback', role: 'email', threadId: chat.threadId, messageId: chat.messageId, rating: 1 });
  w.prompts.length = 0;
  await w.post(w.jarvis, '/api/jarvis', ben, { role: 'email', prompt: 'What needs a reply?', newThread: true });
  assert.ok(w.prompts.length && w.prompts.every(prompt => !prompt.includes('ana@example.test')), 'a rated answer reached another person');

  // A chat with a custom bot over the mailbox belongs to the person who had it.
  const bot = (await (await w.post(w.memory, '/api/jarvis-memory', ana, { action: 'bot-create', role: 'main', bot: { name: 'Mail helper', instructions: 'Help', context: 'mail' } })).json()).bot;
  const botChat = await (await w.post(w.jarvis, '/api/jarvis', ana, { role: bot.id, prompt: 'Anything new?', newThread: true })).json();
  assert.equal(botChat.answer, 'ANSWER secret of ana@example.test');
  const mine = await (await open(ana, bot.id, botChat.threadId)).json();
  assert.deepEqual(secrets(mine), ['secret of ana@example.test']);
  assert.equal((await open(ben, bot.id, botChat.threadId)).status, 404);
  assert.equal((await w.get(w.memory, '/api/jarvis-memory?role=' + bot.id, ben)).status, 404);
  assert.equal((await w.get(w.memory, '/api/jarvis-memory?role=' + bot.id + '&q=secret', ben)).status, 404);
  assert.equal((await w.post(w.memory, '/api/jarvis-memory', ben, { action: 'feedback', role: bot.id, threadId: botChat.threadId, messageId: botChat.messageId, rating: 1 })).status, 404);
  await w.post(w.memory, '/api/jarvis-memory', ana, { action: 'feedback', role: bot.id, threadId: botChat.threadId, messageId: botChat.messageId, rating: 1 });
  w.prompts.length = 0;
  assert.equal((await w.post(w.jarvis, '/api/jarvis', ben, { role: bot.id, prompt: 'Anything new?', newThread: true })).status, 404);
  assert.deepEqual(w.prompts, [], 'another person cannot run the bot or access its memory');
});

test('old Email answers saved before owners were recorded count as the shared mailbox', async () => {
  const store = memoryAdapter();
  const directory = { userBySlack: () => null };
  const old = createMemory(store, 'u_aaaaaaaaaa');
  const thread = await old.createThread('main', 'Mail?', 'General');
  await old.appendExchange('main', thread.id, 'Mail?', { content: 'secret of ' + SHARED, meta: { agent: 'email' } });
  const read = async access => secrets(await createMemory(store, 'u_aaaaaaaaaa', mailScope(access, directory)).getThread('main', thread.id));
  assert.deepEqual(await read({ userId: 'g-ana', mailbox: true }), []);
  assert.deepEqual(await read({ mailbox: true, admin: true }), ['secret of ' + SHARED]);
});

test('calls: contacts and drafts use the signed-in mailbox, and a forged one changes nothing', async () => {
  const w = world();
  const begin = async headers => {
    const { token, error } = await (await w.post(voice, '/api/voice', headers, { action: 'start' })).json();
    assert.ok(token, error);
    return async text => (await w.post(ask, '/api/ask', { 'x-a2z-voice': token, 'x-a2z-mailbox': 'benny@example.test' }, { action: 'turn', id: randomUUID(), text, history: [], mailbox: 'benny@example.test' })).json();
  };
  const [ana, ben] = await Promise.all([begin(w.session('g-ana')), begin(w.session('g-ben'))]);
  const run = async (say, name) => {
    const preview = await say('Draft an email to Pal of ' + name + ' saying the crew arrives at seven');
    assert.match(preview.answer, new RegExp('pal-' + name + '@example\\.test'), 'the contact comes from their own mail');
    assert.match((await say('confirm')).answer, /^Done/);
  };
  await Promise.all([run(ana, 'ana'), run(ben, 'benny')]);
  const drafts = w.calls.filter(call => call.path.endsWith('/draft'));
  assert.deepEqual(drafts.map(call => [call.mailbox, call.body.to]).sort(), [['ana@example.test', 'pal-ana@example.test'], ['benny@example.test', 'pal-benny@example.test']]);
  // Ben cannot reach Ana's sender by name.
  assert.doesNotMatch((await ben('Draft an email to Pal of ana saying hello there')).answer, /pal-ana@/);
  // No mailbox: Jose says why and saves nothing.
  const cy = await begin(w.session('g-cy'));
  const count = w.calls.length;
  assert.match((await cy('Draft an email to Art saying hello there')).answer, /can't draft email for you\..*no email/);
  assert.equal(w.calls.length, count);
});

test('calls: reading email opens only the caller\'s own mailbox, and the answer is not kept with the call', async () => {
  const w = world();
  const begin = async id => {
    const { token, error } = await (await w.post(voice, '/api/voice', w.session(id), { action: 'start' })).json();
    assert.ok(token, error);
    return async text => (await w.post(ask, '/api/ask', { 'x-a2z-voice': token, 'x-a2z-mailbox': 'benny@example.test' }, { action: 'turn', id: randomUUID(), text, history: [], mailbox: 'benny@example.test' })).json();
  };
  const saved = [], write = w.options.store.setJSON;
  w.options.store.setJSON = (key, value, ...rest) => { saved.push(structuredClone(value)); return write.call(w.options.store, key, value, ...rest); };
  const ana = await begin('g-ana');
  assert.deepEqual(secrets(await ana('Read me the latest email')), ['secret of ana@example.test']);
  assert.ok(w.calls.length && w.calls.every(call => call.mailbox === 'ana@example.test' && !call.body), JSON.stringify(w.calls));
  assert.equal(w.prompts.length, 0, 'no model saw the mail');
  assert.ok(saved.length);
  const kept = saved.filter(value => value.trace);
  assert.ok(kept.length);
  for (const value of kept) assert.doesNotMatch(JSON.stringify([value.lastAnswer, value.trace]), /secret of/);
  // No address in HighLevel: refused with the reason, nothing opened.
  const count = w.calls.length;
  assert.match((await (await begin('g-cy'))('check my email')).answer, /can't read your email\..*no email/);
  assert.equal(w.calls.length, count);
});

test('a Slack sender gets their own mailbox, and the answer stays out of channels', async () => {
  const w = world({ extra: { SLACK_BOT_TOKEN: 'xoxb-fixture', SLACK_SIGNING_SECRET: 'fixture' } });
  const said = [];
  const work = createSlackWorker({ env: w.env, openStore: w.openStore, fetchImpl: async (url, init) => {
    if (!String(url).startsWith('https://slack.com/')) return w.fetchImpl(url, init);
    if (String(url).endsWith('chat.postMessage')) said.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, ts: String(said.length) });
  } });
  await work({ type: 'message', channel_type: 'im', channel: 'D1', user: 'UANA', ts: '1.1', text: 'email: what needs a reply?' });
  assert.match(said[0], /secret of ana@example\.test/);
  await work({ type: 'app_mention', channel: 'C1', user: 'UANA', ts: '2.1', text: 'email: what needs a reply?' });
  assert.match(said[1], /DM/);
  assert.deepEqual(secrets(said[1]), []);
});

test('service keys keep the shared mailbox; a person is never treated as one', async () => {
  const env = { GHL_PIT_TOKEN: '' };
  assert.equal(await signInMailbox({ admin: true, mailbox: true }, env), null);
  assert.equal(await signInMailbox({ admin: true, mailbox: true, donut: true }, env), null);
  await assert.rejects(signInMailbox({ mailbox: true, userId: 'g-ana' }, env), /cannot be looked up/);
  await assert.rejects(signInMailbox({ mailbox: true, slackUserId: 'UNEW' }, env, { directory: { userBySlack: () => null } }), /not linked/);
  await assert.rejects(signInMailbox({ mailbox: true, slackUserId: 'UNEW' }, env), /not linked/);
  await assert.rejects(signInMailbox({ mailbox: false, admin: true }, env), /not enabled/);
});

test('the owner signed in from Slack is a person: own mailbox, own permission. The raw owner key stays a service key', async () => {
  const DONUT = 'c0ffee00'.repeat(4);
  const w = world({ extra: { DONUT_KEY: DONUT, SLACK_ALLOWED_USERS: 'UANA', A2Z_OWNER_GHL_USER_ID: 'g-ana', ESTIMATING_DASHBOARD_USER_ID: 'g-ana' } });
  const cookie = { cookie: newAdminSession(ownerSigningKey(w.env), 'UANA').split(';')[0] };
  const unread = async headers => (await (await w.get(mail, '/api/mail', headers)).json()).stats?.unreadIncoming;
  assert.equal(await unread(cookie), 'ana@example.test'.length);
  assert.equal(await unread({ 'x-a2z-key': DONUT }), SHARED.length);
  const { token, error } = await (await w.post(voice, '/api/voice', cookie, { action: 'start' })).json();
  assert.ok(token, error);
  const say = async text => (await w.post(ask, '/api/ask', { 'x-a2z-voice': token }, { action: 'turn', id: randomUUID(), text, history: [] })).json();
  assert.match((await say('Draft an email to Pal of ana saying hello there')).answer, /pal-ana@/);
  w.setPeople(PEOPLE().map(p => (p.ghlUserId === 'g-ana' ? { ...p, roles: ['admin'] } : p)));
  assert.equal((await verifiedDashboardAccess(new Request(base, { headers: cookie }), w.env, w.openStore)).mailbox, false);
  assert.equal((await w.get(mail, '/api/mail', cookie)).status, 403);
  assert.match((await say('Draft an email to Pal of ana saying hello there')).answer, /doesn't have mailbox access/);
});

test('what a mail bot learned from the shared mailbox never reaches a person, even after the bot changes or is deleted', async () => {
  const store = memoryAdapter();
  const shared = createMemory(store, null);
  const bot = await shared.saveBot({ name: 'Mail helper', instructions: 'Read mail', context: 'mail' });
  store.items.set('memory/' + bot.id, { etag: '1', data: { ...(await shared.getMemory(bot.id)), exemplars: [{ prompt: 'which invoices are due', answer: 'secret of shared@example.test' }], playbook: ['secret of shared@example.test'] } });
  const ana = createMemory(store, 'a', { person: 'ana', mailbox: true }), ben = createMemory(store, 'b', { person: 'ben', mailbox: true });
  const learned = async who => guidanceFor(bot.id, await who.getMemory(bot.id), 'which invoices are due');
  assert.match(await learned(shared), /secret/, 'the fixture is where the service reads it');
  assert.equal(await learned(ana), '');
  await ana.addLesson(bot.id, 'Ana lesson');
  assert.match(await learned(ana), /Ana lesson/);
  assert.equal(await learned(ben), '');
  const chat = await shared.createThread('systems', 'invoices');
  await shared.appendExchange('systems', chat.id, 'q', { content: 'secret of shared@example.test', meta: { agent: bot.id } });
  const text = async () => JSON.stringify(await ana.getThread('systems', chat.id));
  assert.doesNotMatch(await text(), /secret/);
  await shared.saveBot({ name: 'Mail helper', instructions: 'Read numbers', context: 'metrics' }, bot.id);
  assert.doesNotMatch(await text() + await learned(ana), /secret/);
  await shared.deleteBot(bot.id);
  assert.doesNotMatch(await text(), /secret/);
});
