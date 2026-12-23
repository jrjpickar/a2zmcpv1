// Replays the call where Jose lost the lead twice, had no way to write a bid, and searched the Desk for "136 foot long wall".
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import ask from '../netlify/functions/ask.mjs';
import voice from '../netlify/functions/voice.mjs';
import { memoryStore } from '../netlify/functions/lib/voice/state.mjs';
import { createMarketplaceSession } from '../netlify/functions/lib/dashboard-auth.mjs';
import { applyBidTalk, bidArgs, bidPrice, isBidStart, isBidTalk, lineText, sizesIn } from '../netlify/functions/lib/jose-bid.mjs';
import { detectIntent, joseDesk, leadAnswer } from '../netlify/functions/lib/jose-desk.mjs';
import { deskRequest } from '../netlify/functions/lib/jose-desk-read.mjs';

const base = 'http://127.0.0.1:8888';
const address = '600 Town Center Dr, Costa Mesa, CA 92626';
function desk({ old = false } = {}) {
  const log = [], bids = new Map();
  const respond = body => {
    log.push(body);
    if (body.action === 'read_job') return Response.json({ job: { id: 'opp1', name: address }, facts: [{ label: 'Current Desk stage', value: 'New Lead', source: 'Desk' }], links: [] });
    const { args } = body;
    if (body.action === 'create_opportunity') {
      const missing = [...(args.companyName || args.email ? [] : ['companyName or email']), ...(args.phone || args.email ? [] : ['contactId, phone, or email'])];
      if (missing.length) return Response.json({ missing_fields: missing }, { status: 422 });
      return Response.json(body.dryRun ? { preview: { outcome: 'new_opportunity', canConfirm: true, hash: 'd'.repeat(64), stage: 'New Lead' } } : { opportunityId: 'opp1' });
    }
    assert.equal(body.operation || body.action, 'write_bid');
    if (old) return Response.json({ error: 'Unsupported Desk action.' }, { status: 400 });
    const lines = [...(bids.get(args.jobId) || []).filter(row => !(args.replaces || '').split('\n').includes(row))];
    for (const row of args.lines.split('\n')) if (row && !lines.includes(row)) lines.push(row);
    const price = args.price ? '$' + Number(args.price).toLocaleString('en-US') : '';
    if (body.dryRun) return Response.json({ preview: { action: 'write_bid', canConfirm: true, jobName: address, lines, price, missingPrice: !price, hash: 'b'.repeat(64) } });
    bids.set(args.jobId, lines);
    return Response.json({ jobId: args.jobId, jobName: address, title: 'Demolition', lines, price, missingPrice: !price });
  };
  return { log, bids, respond };
}
async function call(options) {
  const d = desk(options);
  const env = { VOICE_ENABLED: '1', VOICE_ORIGIN: base, DASHBOARD_KEY: 'test-dashboard-key', MCP_KEY: 'test-internal-mcp-key', VOICE_APPROVED_REASONING: 'groq', GROQ_API_KEY: 'k', DATA_MODE: 'sample',
    ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'desk-key', GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-user', GHL_MARKETPLACE_ADMIN_USERS: 'ghl-user',
    GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345' };
  const context = { env, store: memoryStore(), async fetchImpl(url, init) {
    if (String(url) === 'https://desk.test/.netlify/functions/jarvis-actions') return d.respond(JSON.parse(init.body));
    if (String(url).includes('groq.com')) return Response.json({ choices: [{ message: { content: '{"job":"","change":"","contact":""}' } }] });
    throw new Error('Unexpected fetch ' + url);
  } };
  const send = (fn, path, body, headers) => fn(new Request(base + path, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), context).then(r => r.json());
  const { token } = await send(voice, '/api/voice', { action: 'start' }, { 'x-a2z-session': createMarketplaceSession({ userId: 'ghl-user', companyId: 'company', activeLocation: 'location' }, env).token });
  assert.ok(token);
  const say = text => send(ask, '/api/ask', { action: 'turn', id: randomUUID(), text, history: [] }, { 'x-a2z-voice': token }).then(r => r.answer);
  return { ...d, say, writes: () => d.log.filter(body => body.dryRun === false) };
}

test('the reported call, start to finish: one lead, one bid, no Desk searches for wall sizes', async () => {
  const { say, log, writes, bids } = await call();
  assert.match(await say('Hey Jose, I need you to create an opportunity in the demo pipeline for 600 Town Center Dr, Costa Mesa, CA 92626 with Brayden Stephanson as GC'), /I still need the GC's company or email/);
  assert.match(await say('Lacy Construction.'), /I still need a phone number or email/);
  assert.match(await say('(951) 454-5917'), /Brayden Stephanson, Lacy Construction, \(951\) 454-5917.*Say confirm/);
  assert.match(await say('Yes create it in the estimating desk'), /^Done\. I created the opportunity.*Just tell me the scope/);
  assert.match(await say('Nice, now can you write the bid for me?'), /What's in the scope\?/);
  assert.match(await say('In the bid, I want you to write demolish exterior wall'), /Demolish exterior wall\./);
  assert.match(await say('Eight feet tall, 100 feet tall.'), /I heard two heights\. .*8 ft high.*Is 100 ft the length\?/);
  assert.match(await say('In the demolition bin, I need you to write it as demolish'), /Demolish exterior wall, 8 ft high/);
  assert.match(await say('136 foot long wall.'), /Demolish exterior wall, 8 ft high x 136 ft long\. No price yet/);
  assert.match(await say('the price is twelve thousand dollars'), /Price \$12,000\. Say save it/);
  assert.equal(writes().length, 1, 'only the lead so far');
  assert.match(await say('save it'), /^Saved\..*\$12,000.*Generate PDF.*Nothing went to the GC/);
  assert.equal(writes().length, 2);
  assert.deepEqual(bids.get('opp1'), ['Demolish exterior wall, 8 ft high x 136 ft long']);
  assert.equal(log.filter(body => body.action === 'read_job').length, 0);
  // A later correction replaces the saved line.
  assert.match(await say('No, 10 feet high'), /10 ft high x 136 ft long/);
  await say('yes');
  assert.deepEqual(bids.get('opp1'), ['Demolish exterior wall, 10 ft high x 136 ft long']);
  assert.match(await say('save it'), /already saved/);
  assert.equal(writes().length, 3);
});

test('a bid in one sentence on a named job needs one yes', async () => {
  const { say, writes, bids } = await call();
  assert.match(await say('Write a bid for 600 Town Center Dr to demolish the exterior wall and haul off debris for $12,000'), /Demolish the exterior wall and haul off debris\. Price \$12,000/);
  assert.equal(writes().length, 0);
  assert.match(await say('looks good, save it'), /^Saved/);
  assert.equal(bids.get('opp1').length, 1);
});

test('cancel, another job read and an old Desk never save, and the words are not lost', async () => {
  const a = await call();
  await a.say('write the bid for 600 Town Center Dr');
  await a.say('demolish canopy');
  assert.match(await a.say('cancel'), /didn't save/);
  assert.doesNotMatch(await a.say('confirm'), /^Saved/);
  assert.equal(a.writes().length, 0);
  const b = await call({ old: true });
  await b.say('write the bid for 600 Town Center Dr');
  assert.match(await b.say('demolish canopy'), /needs its update first\. Nothing was saved\. I still have it: Demolish canopy/);
});

test('bid talk is only taken while a bid is open, and other requests go their own way', () => {
  const now = 5e6, open = { joseIntent: 'bid', joseAt: now, jobId: 'j', joseBid: { jobId: 'j', lines: [{ text: 'Demolish wall', dims: {} }] } };
  for (const text of ['what awarded jobs do we have', 'create a new lead for 9 Elm Ave', 'draft an email to Art', 'start the estimate', 'generate the proposal at 3k', 'what is the status of 9 Elm Ave', 'thanks', 'draft a change order on 9 Elm Ave']) assert.equal(isBidTalk(text, open, now), false, text);
  assert.equal(isBidTalk('136 foot long wall', null, now), false);
  assert.equal(isBidTalk('136 foot long wall', open, now + 31 * 60000), false);
  assert.equal(deskRequest('136 foot long wall.', '', { ...open, joseAt: Date.now() }), null);
  assert.equal(detectIntent('can you write the bid for me?'), 'bid');
  assert.equal(detectIntent('generate the bid for 9 Elm Ave'), 'generate');
  assert.equal(detectIntent('start the estimate on 9 Elm Ave'), 'proposal');
  for (const text of ['how do I write a bid', 'write the change order proposal', 'can you draft an email about the bid']) assert.equal(isBidStart(text), false, text);
});

test('sizes, prices and edits', () => {
  assert.equal(sizesIn('6 inch concrete slab', 'Demolish wall'), null);
  assert.equal(sizesIn('one hundred thirty six feet long').dims.length.n, 136);
  assert.equal(bidPrice('twelve thousand dollars').amount, 12000);
  assert.equal(bidPrice('$4,500.50').amount, 4500.5);
  assert.equal(bidPrice('136 foot long wall'), null);
  let bid = { jobId: 'j', lines: [] };
  const say = text => { bid = applyBidTalk(text, bid).bid; return bid.lines.map(lineText); };
  assert.deepEqual(say('Demolish canopy. Sawcut slab. Haul debris'), ['Demolish canopy', 'Sawcut slab', 'Haul debris']);
  assert.deepEqual(say('delete line 2'), ['Demolish canopy', 'Haul debris']);
  assert.deepEqual(say('scratch that last one'), ['Demolish canopy']);
  assert.deepEqual(say('change line 1 to Remove block wall'), ['Remove block wall']);
  assert.deepEqual(say('Remove the last column'), ['Remove block wall', 'Remove the last column']);
  assert.deepEqual(bidArgs({ ...bid, saved: ['Old line'] }).replaces, 'Old line');
});

test('a bare company name answers the lead question only while a lead is open', () => {
  const state = { joseIntent: 'lead', joseAt: 1, joseNeeds: 'company', joseLead: { address: '9 Elm Ave', firstName: 'Art', lastName: 'Vasquez' } };
  assert.deepEqual(leadAnswer('Lacy Construction (951) 454-5917', state), { phone: '(951) 454-5917', companyName: 'Lacy Construction' });
  assert.equal(leadAnswer('Hensel Phelps', state).companyName, 'Hensel Phelps');
  for (const text of ['Art Vasquez', 'Thank you', 'awarded jobs for Lacy Construction', 'What Company?']) assert.equal(leadAnswer(text, state).companyName, undefined, text);
  assert.equal(leadAnswer('Lacy Construction', null).companyName, undefined);
});

test('a non-admin cannot write a bid', async () => {
  const state = { joseIntent: 'bid', joseAt: 1000, jobId: 'j', joseBid: { jobId: 'j', lines: [] } };
  const out = await joseDesk('demolish wall', null, { env: {}, fetchImpl: () => assert.fail('no Desk call'), access: { admin: false }, now: () => 1000, lastState: state });
  assert.match(out.answer, /only write bids for admins/);
});
