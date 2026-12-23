// Saved routines: a question asked twice becomes a checked, read-only program. Everything is faked.
import assert from 'node:assert/strict';
import test from 'node:test';
import mcp from '../netlify/functions/mcp.mjs';
import { actions } from '../netlify/functions/lib/actions.mjs';
import { CATALOG, checkProgram, checkTemplate, periodDates, questionShape, render, routinesKey, shapeOf } from '../netlify/functions/lib/jose-routines.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { createKey, revokeKey } from '../netlify/functions/lib/user-keys.mjs';

test('the same question in other words has one shape; an unclear or different one does not', () => {
  const shape = text => questionShape(text)?.shape ?? null;
  assert.equal(shape('How many jobs did we win this month?'), shape('jose, can you tell me how many jobs have we won this month'));
  for (const [one, two] of [['who owes us money', 'who do we owe money'], ['what do customers owe us', 'what do we owe customers'], ['show my conversations', 'show all conversations'], ['emails I sent', 'emails sent me'],
    ['calls I missed', 'calls we missed'], ['jobs we won', 'jobs we have to win'], ['revenue we won today', 'revenue we won this month'], ['jobs we won', 'jobs we will win']]) assert.notEqual(shape(one), shape(two), one);
  assert.equal(questionShape('jobs won last month').period, 'last_month');
  assert.notEqual(shape('How many jobs did we win this month?'), shape('Show me the jobs we won this month'));
  assert.notEqual(shape('emails not answered'), shape('emails answered'));
  assert.notEqual(shape('calls from Art to Bo'), shape('calls from Bo to Art'));
  assert.notEqual(shape('bids from Smith'), shape('bids from Jones'));
  for (const text of ['why did sales drop this month', 'jobs won this month versus last month', 'what about that one', 'jobs won in January', 'top 5 bids', 'jobs due Friday', 'hi', 'show me it again']) assert.equal(shape(text), null, text);
});

test('periods are worked out on the day they are asked, in Pacific time', () => {
  const at = Date.parse('2026-12-23T05:00:00Z'); // still Tuesday 22 December in Los Angeles
  assert.equal(periodDates('today', at).date, '2026-12-22');
  assert.deepEqual(periodDates('this_week', at), { from: '2026-12-21', to: '2026-12-22', end: '2026-12-27', date: null, month: null });
  assert.deepEqual(periodDates('last_month', at), { from: '2026-11-01', to: '2026-11-30', end: '2026-11-30', date: null, month: '2026-11' });
  assert.equal(periodDates('this_month', at).end, '2026-12-31');
  for (const name of ['today', 'this_week', 'last_7_days']) assert.equal(periodDates(name, at).month, null, 'a day or week is never asked as a whole month');
  assert.equal(periodDates('this_month', Date.parse('2027-01-02T20:00:00Z')).from, '2027-01-01');
});

test('every tool a routine may use exists, is read only, and writes nothing', () => {
  for (const name of CATALOG) {
    const entry = actions.find(item => item.name === name);
    assert.ok(entry, name);
    assert.ok(entry.risk === 'read' && entry.annotations.readOnlyHint === true && !entry.ownerOnly && !entry.chatOnly, name);
  }
  for (const name of ['sms_send', 'slack_post', 'a2z_mail_create_draft', 'email_create_draft', 'jose_desk_confirm', 'dispatch_book_preview', 'contract_document_link', 'jose_chat', 'brain_snapshot']) assert.ok(!CATALOG.has(name), name);
});

test('a program with anything outside the rules is refused', () => {
  const usable = new Map(['a2z_operating_report', 'ops_conversations'].map(name => [name, actions.find(item => item.name === name)]));
  const check = (steps, over = {}) => checkProgram({ version: 1, steps }, { usable, question: 'jobs won', period: 'this_month', ...over });
  const good = { id: 'a', action: 'a2z_operating_report', args: { from: { period: 'from' }, to: { period: 'to' } } };
  assert.ok(check([good]));
  const refused = [[], [good, good], [{ ...good, action: 'sms_send' }], [{ ...good, action: 'ops_users' }], [{ ...good, args: { from: '2026-12-01', to: '2026-12-31' } }], [{ ...good, args: { preset: 'mtd' } }], [{ ...good, args: {} }],
    [{ ...good, args: { nope: true } }], [{ ...good, args: { __proto__x: 1 } }], [{ ...good, code: 'x' }], [{ ...good, args: { from: { period: 'constructor' } } }], [{ id: 'a', action: 'ops_conversations', args: { assignedTo: 'someone-else' } }]];
  for (const steps of refused) assert.throws(() => check(steps), RangeError, JSON.stringify(steps));
  assert.ok(check([{ id: 'a', action: 'ops_conversations', args: { assignedTo: 'me', limit: 5 } }], { period: null }));
});

test('templates hold no code and no typed figures; missing is never zero; data cannot act as a template', () => {
  const steps = [{ id: 'a' }];
  for (const text of ['', 'Won 5 jobs', '{{a.count}} of 12', 'no data', '{{b.x}}', '{{a.x|run}}', '{{a.__proto__ .x}}', '{{#each a.jobs}}none{{/each}}', '{{a.x}} {{', '${a.x} {{a}}']) assert.throws(() => checkTemplate(text, steps), RangeError, text);
  const template = 'Won: {{a.count|number}}, {{a.value|money}}.\n{{#each a.jobs}}- {{name}}: {{value|money}}{{/each}}';
  checkTemplate(template, steps);
  assert.throws(() => checkTemplate('Count: {{a.jobs|count}}', steps, new Set(['a'])), /capped/);
  assert.equal(render(template, { a: { count: 2, value: null, jobs: [{ name: '{{a.count}} \u00000\u0000', value: 1500 }, { name: 'B' }] } }).replace(/\u0000/g, ''), 'Won: 2, not available.\n- {{a.count}} 0: $1,500\n- B: not available');
  assert.throws(() => render(template, { a: { jobs: [] } }), /changed shape/);
  assert.match(render('{{#each a.jobs}}{{name}}{{/each}}', { a: { jobs: Array.from({ length: 13 }, (_, i) => ({ name: 'J' + i })) } }), /and 3 more$/);
  const shape = shapeOf({ total: 9, jobs: [{ name: 'Secret Customer', value: 77123 }] }, 'a').join('\n');
  assert.match(shape, /a\.jobs\[\] field name: string/); assert.doesNotMatch(shape, /Secret|77123/);
});

// ---------- through jose_chat ----------
const person = (uid, ghl, roles) => ({ uid, name: ghl + ' (sample)', ghlUserId: ghl, slackUserId: null, deskAdmin: false, roles, active: true });
async function rig() {
  const store = memoryAdapter(), models = [];
  const world = { dana: ['mailbox'], unanswered: 3, broken: false };
  const env = () => { clearUsersCache(); return { DATA_MODE: 'sample', MCP_KEY: 'main-mcp-key-at-least-sixteen', GROQ_API_KEY: 'gsk_fixture', VOICE_APPROVED_REASONING: 'groq', ESTIMATING_URL: 'https://desk.example', ESTIMATING_ACTION_KEY: 'desk-key-0123456789',
    MCP_RATE_PER_MINUTE: '9999', EMAIL_MCP_API_KEY: 'email-key', GHL_PIT_TOKEN: 'pit', GHL_LOCATION_ID: 'loc-' + Math.random(), A2Z_USERS: JSON.stringify([person('u_aaaaaaaaaa', 'g-dana', world.dana), person('u_bbbbbbbbbb', 'g-eve', ['mailbox'])]) }; };
  const plan = { supported: true, steps: [{ id: 'a', action: 'email_get_unanswered', args: { dateFrom: { period: 'from' }, dateTo: { period: 'end' } } }] };
  const tools = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input)), mailbox = new Headers(init.headers).get('x-a2z-mailbox');
    if (url.hostname === 'services.leadconnectorhq.com') return Response.json({ users: [{ id: 'g-dana', email: 'dana@example.test' }, { id: 'g-eve', email: 'eve@example.test' }] });
    if (url.hostname === 'api.groq.com') {
      const body = JSON.parse(init.body), system = body.messages[0].content;
      const kind = /You choose read-only tools/.test(system) ? 'plan' : /answer template/.test(system) ? 'template' : 'answer';
      models.push(kind);
      const content = kind === 'plan' ? JSON.stringify(world.plan || plan) : kind === 'template' ? JSON.stringify({ supported: true, template: 'Unanswered emails: {{a.total|number}}.\n{{#each a.items}}- {{subject}}{{/each}}' }) : 'A normal answer.';
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    }
    if (url.pathname === '/mcp') {
      const { params } = JSON.parse(init.body);
      tools.push([params.name, mailbox, params.arguments]);
      if (world.broken) return new Response('x', { status: 503 });
      const result = { total: world.unanswered, items: [{ subject: 'Private subject of ' + mailbox }], _meta: { mailbox } };
      return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: result } });
    }
    return new Response('{}', { status: 404 });
  };
  const directory = { userByUid: uid => ({ uid, active: true }), byUid: uid => ({ uid, active: true }) };
  const dana = await createKey(store, { uid: 'u_aaaaaaaaaa', roles: ['estimator'] }, { directory }), eve = await createKey(store, { uid: 'u_bbbbbbbbbb', roles: ['estimator'] }, { directory });
  const raw = (key, message) => mcp(new Request('https://ops.test/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'jose_chat', arguments: { message } } }) }),
    { env: env(), fetchImpl, openStore: async () => store, audit() {} });
  const say = async (key, message) => { const { result, error } = await (await raw(key, message)).json(); return result?.structuredContent ?? { failed: result?.content?.[0]?.text ?? error.message }; };
  return { store, world, models, tools, dana, eve, raw, say };
}
const Q = 'How many emails are unanswered this week?';

test('first ask is normal, the second builds a routine, later asks use fresh data and no model', async () => {
  const t = await rig(), key = t.dana.key;
  const first = await t.say(key, Q);
  assert.equal(first.reply, 'A normal answer.', JSON.stringify(first));
  const saved = JSON.stringify(t.store.items.get(routinesKey('u_aaaaaaaaaa')).data);
  assert.doesNotMatch(saved, /unanswered/i, 'a question asked once is kept as a hash only');
  const second = await t.say(key, 'Jose, can you tell me how many emails are unanswered this week');
  assert.deepEqual(second.routine, { id: 1, built: true }); assert.match(second.reply, /Unanswered emails: 3\.[\s\S]*saved it as routine 1/);
  assert.doesNotMatch(JSON.stringify(t.store.items.get(routinesKey('u_aaaaaaaaaa')).data), /Private subject/, 'no answer is kept');
  const count = t.models.length;
  t.world.unanswered = 8;
  const third = await t.say(key, 'how many emails are unanswered this week?');
  assert.match(third.reply, /Unanswered emails: 8\./); assert.match(third.reply, /Routine 1 \("Jose, can you[\s\S]*this week/);
  assert.equal(t.models.length, count, 'no model call');
  const [name, mailbox, args] = t.tools.at(-1);
  assert.deepEqual([name, mailbox], ['email_get_unanswered', 'dana@example.test']);
  assert.ok(args.dateFrom < args.dateTo);
});

test('a routine belongs to one person, follows their access, and ends with the key', async () => {
  const t = await rig(), key = t.dana.key;
  await t.say(key, Q); await t.say(key, Q);
  assert.equal((await t.say(t.eve.key, Q)).reply, 'A normal answer.');
  assert.match((await t.say(t.eve.key, 'list my routines')).reply, /no saved routines/);
  assert.match((await t.say(t.eve.key, 'forget routine 1')).reply, /no routine 1/);
  t.world.dana = []; // Mailbox off
  const calls = t.tools.length, off = await t.say(key, Q);
  assert.equal(off.routine, undefined); assert.equal(t.tools.length, calls, 'the mail tool is not called');
  t.world.dana = ['mailbox'];
  assert.equal((await t.say(key, Q)).routine.id, 1);
  await revokeKey(t.store, t.dana.id);
  assert.equal((await t.raw(key, Q)).status, 401);
  assert.match((await t.say('main-mcp-key-at-least-sixteen', 'list my routines')).failed || (await t.say('main-mcp-key-at-least-sixteen', 'list my routines')).reply, /own key|not linked/i);
});

test('failure goes the normal way, and a broken routine is dropped after three tries', async () => {
  const t = await rig(), key = t.dana.key;
  await t.say(key, Q); await t.say(key, Q);
  t.world.broken = true;
  for (let i = 0; i < 3; i++) assert.equal((await t.say(key, Q)).reply, 'A normal answer.');
  assert.match((await t.say(key, 'list my routines')).reply, /no saved routines/);
});

test('a plan that tries to write or to use a tool the person lacks is never saved, and building stops after two tries', async () => {
  for (const action of ['sms_send', 'ops_conversations', 'jose_desk_confirm']) {
    const t = await rig(), key = t.dana.key;
    t.world.plan = { supported: true, steps: [{ id: 'a', action, args: {} }] };
    for (let i = 0; i < 5; i++) assert.equal((await t.say(key, Q)).reply, 'A normal answer.', action);
    assert.equal(t.models.filter(kind => kind === 'plan').length, 2);
    assert.equal(t.tools.length, 0);
  }
});

test('the person can list and forget routines', async () => {
  const t = await rig(), key = t.dana.key;
  await t.say(key, Q); await t.say(key, Q);
  assert.match((await t.say(key, 'show my routines')).reply, /1\. How many emails are unanswered this week\? \(reads email_get_unanswered\)/);
  assert.match((await t.say(key, 'forget routine 1')).reply, /forgot routine 1/);
  assert.match((await t.say(key, 'forget all my routines')).reply, /no saved routines/);
  assert.equal((await t.say(key, Q)).reply, 'A normal answer.');
});
