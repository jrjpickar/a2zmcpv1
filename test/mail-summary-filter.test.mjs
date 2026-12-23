import test from 'node:test';
import assert from 'node:assert/strict';
import { filterMailbox } from '../netlify/functions/lib/mail.mjs';
import { triage, triageBriefing } from '../netlify/functions/lib/mail-triage.mjs';
import { fetchMailbox } from '../netlify/functions/lib/jarvis-mail.mjs';

test('mail filtering uses raw headers and sender rules, and allowlist wins', () => {
  const messages = [
    { subject: 'Updates', from: 'List <marketing@agency.example>', headers: 'List-Unsubscribe: <mailto:list@example.com>' },
    { subject: 'Receipt', from: 'No Reply <noreply@vendor.example>', headers: 'Auto-Submitted: auto-generated' },
    { subject: 'Project update', from: 'client@example.com', headers: 'Auto-Submitted: no' },
    { subject: 'Offer', from: 'blocked@example.com', headers: '' },
  ];
  const result = filterMailbox(messages, { MAIL_SUMMARY_ALLOWLIST: '@vendor.example', MAIL_SUMMARY_BLOCKLIST: 'blocked@example.com, @vendor.example' });
  assert.deepEqual(result.included, messages.slice(1, 3));
  assert.deepEqual(result.filtered.map(message => message.reason), ['Mailing list', 'Blocked sender']);
});

test('the summary model receives only allowed messages and returns a reviewable filtered count', async () => {
  const { summarizePage } = await import('../netlify/functions/lib/mail.mjs');
  let modelCalls = 0;
  const page = await summarizePage({
    token: 'filter-test-token', apiKey: 'filter-test-key', filters: { allowlist: [], blocklist: [] },
    fetchImpl: async (target, options) => {
      const url = new URL(target);
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: 'keep' }, { id: 'junk' }] });
      if (url.pathname.endsWith('/message')) {
        assert.equal(url.searchParams.get('headers'), '1');
        return url.searchParams.get('id') === 'keep'
          ? Response.json({ subject: 'Site meeting', body: 'Meet at the gate.', from: 'gc@example.com' })
          : Response.json({ subject: 'Newsletter', body: 'Do not pass this text to the model.', headers: 'List-Unsubscribe: <mailto:list@example.com>' });
      }
      modelCalls++;
      const input = JSON.parse(options.body).messages.at(-1).content;
      assert.match(input, /Site meeting/);
      assert.doesNotMatch(input, /Newsletter|Do not pass/);
      return Response.json({ choices: [{ message: { content: 'Confirm the site meeting.' } }] });
    },
  });
  assert.equal(modelCalls, 1);
  assert.equal(page.summarized, 1);
  assert.equal(page.filtered.length, 1);
  assert.equal(page.filtered[0].reason, 'Mailing list');
});

const mail = (subject, from, text = '', extra = {}) => ({ id: subject, subject, from, text, headers: '', ...extra });

test('an automated notice about a bid, a deadline or money stays in; a newsletter that only talks about one does not', () => {
  const list = { headers: 'List-Unsubscribe: <mailto:x@example.com>' };
  const { included, filtered } = filterMailbox([
    mail('Invitation to bid: Harbor Plaza', 'noreply@bids.example', 'See the plans.', list),
    mail('Your account', 'no-reply@billing.example', 'Your payment is past due. Pay by Friday.'),
    mail('Weekly tips', 'news@agency.example', 'Deadline to register for our webinar is Friday.', list),
    mail('Overdue payment', 'x@scam.example', 'Pay now', { headers: 'X-Spam-Flag: YES' }),
  ], {});
  assert.deepEqual(included.map(item => item.subject), ['Invitation to bid: Harbor Plaza', 'Your account']);
  assert.deepEqual(filtered.map(item => [item.subject, item.reason, item.mayMatter || false]), [['Weekly tips', 'Mailing list', false], ['Overdue payment', 'Spam', true]]);
});

test('triage puts what needs a person first, joins repeats, and counts everything it hides', () => {
  const input = [
    mail('Photos from the site', 'crew@example.com', 'Here they are.'),
    mail('Harbor Plaza interior demo scope', 'gc@example.com', 'Can you send the price by Friday?', { receivedAt: '2026-12-01T10:00:00Z' }),
    mail('RE: Harbor Plaza interior demo scope', 'pm@example.com', 'Thanks.', { receivedAt: '2026-12-02T10:00:00Z' }),
    mail('Newsletter', 'news@example.com'),
    mail('Invoice', 'a@one.example', 'Invoice attached.'), mail('Invoice', 'b@two.example', 'Invoice attached.'),
  ];
  const { items, hidden } = triage(input, {});
  assert.equal(items[0].subject, 'RE: Harbor Plaza interior demo scope');
  assert.deepEqual(items[0].earlier.map(item => item.text), ['Can you send the price by Friday?'], 'the older message travels along');
  assert.ok(items[0].needs.includes('deadline'), 'its deadline still counts');
  assert.equal(items.at(-1).subject, 'Photos from the site');
  assert.equal(items.filter(item => item.subject === 'Invoice').length, 2, 'two senders are not one thread');
  assert.deepEqual(hidden, { total: 2, newsletters: 0, automated: 1, spam: 0, blocked: 0, repeats: 1, check: [] });
  assert.equal(items.length + hidden.total, input.length, 'nothing is unaccounted for');
});

test('the email briefing leads with a short list, each email once, and keeps the fields it had', () => {
  const row = (id, subject, extra = {}) => ({ id, subject, from: 'gc@example.com', fromName: 'GC', date: '2026-12-01', excerpt: '', ...extra });
  const bid = row('1', 'Bid due: Harbor Plaza', { due: '2026-12-03' });
  const source = { range: { from: '2026-12-01', to: '2026-12-01' }, received: 9, unread: 4, sent: 1, _meta: { mailbox: 'me@example.test' },
    mostImportant: [bid, row('2', 'Weekly newsletter', { from: 'newsletter@agency.example' }), row('3', 'Plan update', { from: 'noreply@bids.example', due: '2026-12-04' })],
    deadlinesNext7Days: [{ ...bid, status: 'upcoming', responded: false }], unanswered: [{ ...bid }], followups: [row('4', 'Our proposal')], risks: [], alerts: [{ type: 'x' }] };
  const out = triageBriefing(source);
  assert.deepEqual(out.needsYou.map(item => [item.id, item.why]), [['1', ['deadline', 'waiting for our reply', 'needs a look']], ['4', ['our proposal has no answer']]]);
  assert.deepEqual(out.mostImportant.map(item => item.id), ['1', '3'], 'a notice with a date the email app found stays');
  assert.equal(out.hidden.total, 1);
  for (const name of ['range', 'received', 'unread', 'sent', '_meta', 'deadlinesNext7Days', 'unanswered', 'followups', 'risks', 'alerts']) assert.deepEqual(out[name], source[name], name);
  assert.deepEqual(triageBriefing({ note: 'other shape' }), { note: 'other shape' });
});

test('the Email agent snapshot leaves notices out, counts them and names them', async () => {
  const messages = { a: { subject: 'Newsletter', body: 'x', from: 'news@example.com' }, b: { subject: 'Crew for Thursday', body: 'Please confirm six workers.', from: 'gc@example.com' } };
  const snapshot = await fetchMailbox({ env: { MCP_COMMAND_CENTER_TOKEN: 't', MCP_MAIL_TOKEN: 'm', JARVIS_EMAIL_PAGES: '1' }, fetchImpl: async target => {
    const url = new URL(target);
    if (url.pathname.endsWith('/command-center')) return Response.json({ stats: {} });
    return Response.json(url.pathname.endsWith('/messages') ? { messages: [{ id: 'a' }, { id: 'b' }] } : messages[url.searchParams.get('id')]);
  } });
  assert.deepEqual(snapshot.messages.map(item => item.subject), ['Crew for Thursday']);
  assert.equal(snapshot.hidden.total, 1);
  assert.deepEqual(snapshot.notShown.map(item => item.subject), ['Newsletter']);
});

test('the briefing never folds two customers into one, even with the same subject', () => {
  const row = (id, from, replied) => ({ id, from, subject: 'Re: Harbor Plaza demolition bid', excerpt: 'Any update on the bid?', replied });
  const out = triageBriefing({ mostImportant: [row('1', 'ann@gc-one.example', true), row('2', 'bob@gc-two.example', false)] });
  assert.deepEqual(out.mostImportant.map(item => item.id), ['1', '2']);
  assert.deepEqual(out.needsYou.map(item => item.id), ['2']);
});
