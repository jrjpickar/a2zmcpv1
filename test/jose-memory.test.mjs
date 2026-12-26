// Jose keeps a chat going, honors standing preferences everywhere, and keeps notes on the VM. All people and data are made up.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { joseChat } from '../netlify/functions/lib/jose-chat.mjs';
import { asksClear, asksPast, followsUp, pointsBack, readThread, saveTurn, THREAD_LIMITS, threadKey } from '../netlify/functions/lib/jose-thread.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { localKeyedStore } from '../netlify/functions/lib/local-store.mjs';
import { withMemoryOutbox } from '../netlify/functions/lib/memory-outbox.mjs';
import { addNote, readPrefs, savePrefs } from '../netlify/functions/lib/person-prefs.mjs';
import { createSharedMemory, personalTextFor, STANDING } from '../netlify/functions/lib/shared-memory.mjs';

const DANA = { id: 'u_aaaaaaaaaa', uid: 'u_aaaaaaaaaa', name: 'Dana Sample' }, EVE = { id: 'u_bbbbbbbbbb', uid: 'u_bbbbbbbbbb', name: 'Eve Sample' };
const quiet = async fn => { const { info, warn } = console; console.info = console.warn = () => {}; try { return await fn(); } finally { Object.assign(console, { info, warn }); } };
function rig(extra = {}) {
  const store = memoryAdapter(), asked = [], reads = [];
  const env = { DATA_MODE: 'sample', ESTIMATING_URL: 'https://desk.example', ESTIMATING_ACTION_KEY: 'desk-key-0123456789', ...extra };
  const fetchImpl = async (url, init) => { const body = init?.body ? JSON.parse(init.body) : {}; reads.push(body);
    return body.action === 'read_job' ? Response.json({ job: { id: 'j1', name: '123 Main St' }, facts: [{ label: 'Current Desk stage', value: 'Contacted', source: 'GHL' }], total: 1 }) : new Response('{}', { status: 404 }); };
  let reply = 'Twelve leads.';
  const ask = async (ctx, question, history, preset, hints) => { asked.push({ question, history, preset, personal: await ctx.personal, hints }); return { answer: reply, preset: 'today' }; };
  const say = (who, message, conversationId) => quiet(() => joseChat({ message, ...(conversationId && { conversationId }) }, { env, fetchImpl, openStore: async () => store, actor: 'op', caller: 'c' + Math.random(), ask, mailbox: false,
    memory: { open: async () => createSharedMemory({ store, env, who }), person: Boolean(who), team: false } }));
  return { store, env, asked, reads, say, reply: text => { reply = text; } };
}

test('a follow-up knows what was said, keeps the period, and works after a restart', async () => {
  const t = rig(), first = await t.say(DANA, 'how many leads today');
  assert.deepEqual(t.asked[0].history, []);
  await t.say(DANA, 'what about the web ones', first.conversationId);
  assert.deepEqual(t.asked[1].history, [{ role: 'user', content: 'how many leads today' }, { role: 'assistant', content: 'Twelve leads.' }]);
  assert.equal(t.asked[1].preset, 'today');
});

test('a new chat picks up the last one only when the words follow on; another person never sees it', async () => {
  const t = rig(); await t.say(DANA, 'how many leads today');
  await t.say(DANA, 'and what about the web ones'); assert.equal(t.asked[1].history.length, 2);
  await t.say(DANA, 'how is the sales funnel'); assert.deepEqual(t.asked[2].history, []);
  await t.say(EVE, 'and what about the web ones'); assert.deepEqual(t.asked[3].history, []);
  await t.say(null, 'and what about the web ones'); assert.deepEqual(t.asked[4].history, []);
});

test('"when is it due" stays on the job that was just read; other questions do not', async () => {
  const t = rig(), first = await t.say(DANA, "what's the status of 123 Main St"); assert.equal(first.jobId, 'j1');
  const next = await t.say(DANA, 'when is it due', first.conversationId);
  assert.equal(next.jobId, 'j1'); assert.equal(t.reads.at(-1).action, 'read_job');
  const count = t.reads.length; await t.say(DANA, 'how is the sales funnel', first.conversationId); assert.equal(t.reads.length, count);
});

test('"what did we talk about" and "forget our chats"', async () => {
  const t = rig(); await t.say(DANA, 'how many leads today');
  assert.match((await t.say(DANA, 'What did we talk about last time?')).reply, /how many leads today/);
  assert.match((await t.say(EVE, 'What did we talk about last time?')).reply, /no saved chat/);
  assert.match((await t.say(null, 'what did we talk about')).reply, /own key/);
  assert.match((await t.say(DANA, 'forget our chats')).reply, /forgot/);
  assert.deepEqual((await t.store.getWithMetadata(threadKey(DANA.id))).data.chats, []);
  assert.equal(t.asked.length, 1, 'no model was needed');
});

test('secrets and old chats are not kept, the record stays small, and "settings off" keeps nothing', async () => {
  const t = rig(), now = Date.now();
  assert.equal(await saveTurn(t.store, 'p', 'c', { question: 'the wifi password is hunter22', answer: 'ok' }), false);
  for (let i = 0; i < 20; i++) await saveTurn(t.store, 'p', 'c' + i, { question: 'q'.repeat(5000), answer: 'a'.repeat(5000) }, now);
  for (let i = 0; i < 20; i++) await saveTurn(t.store, 'p', 'c19', { question: 'q' + i, answer: 'a' }, now);
  const { chats } = (await t.store.getWithMetadata(threadKey('p'))).data;
  assert.equal(chats.length, THREAD_LIMITS.chats); assert.equal(chats[0].turns.length, THREAD_LIMITS.turns); assert.equal(chats[1].turns[0].q.length, THREAD_LIMITS.text);
  assert.deepEqual((await readThread(t.store, 'p', 'c19', 'and', now + 31 * 86400000)).turns, []);
  await savePrefs(t.store, DANA.uid, { enabled: false }); await t.say(DANA, 'how many leads today');
  assert.equal(await t.store.getWithMetadata(threadKey(DANA.id)), null);
});

test('storage trouble never costs an answer', async () => {
  const t = rig(); t.store.getWithMetadata = async () => { throw Error('down'); };
  assert.equal((await t.say(DANA, 'how many leads today')).reply, 'Twelve leads.');
});

test('a preference told to Donut shapes every Jose answer; a plain fact does not become an instruction', async () => {
  const t = rig(), memory = createSharedMemory({ store: t.store, env: t.env, who: DANA });
  await memory.add({ text: 'always answer in one sentence', scope: 'me', source: 'donut' });
  await memory.add({ text: 'Oak Street deliveries go to the back gate', scope: 'me', source: 'donut' });
  await addNote(t.store, DANA.uid, 'Call me Dee');
  await t.say(DANA, 'how many leads today');
  for (const text of [t.asked[0].personal, await personalTextFor({ openStore: async () => t.store, env: t.env, person: DANA })]) {
    assert.match(text, /always answer in one sentence/); assert.match(text, /Call me Dee/); assert.doesNotMatch(text, /back gate/);
  }
  await t.say(EVE, 'how many leads today'); assert.doesNotMatch(t.asked[1].personal, /one sentence|Dee/);
});

test('memory is found when the words have another ending, and each record is read once', async () => {
  const t = rig(), memory = () => createSharedMemory({ store: t.store, env: t.env, who: DANA });
  await memory().add({ text: 'Oak Street deliveries go to the back gate', scope: 'me' });
  assert.equal((await memory().recall('where does the Oak delivery go')).length, 1);
  assert.equal((await memory().recall('do you know anything about Oak')).length, 1);
  assert.equal((await memory().recall('how is the sales funnel')).length, 0);
  const keys = [], get = t.store.getWithMetadata.bind(t.store); t.store.getWithMetadata = (key, options) => { keys.push(key); return get(key, options); };
  const one = memory(); await Promise.all([one.recall('oak delivery'), one.personal(), one.enabled()]);
  assert.equal(new Set(keys).size, keys.length);
});

test('the VM can save and read a person\'s notes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2z-notes-'));
  try {
    const remote = memoryAdapter(), store = withMemoryOutbox({ ...remote, getWithMetadata: key => remote.getWithMetadata(key), setJSON: (key, data, condition) => remote.setJSON(key, data, condition), delete: key => remote.delete(key) }, localKeyedStore(dir));
    await quiet(async () => { await addNote(store, DANA.uid, 'Call me Dee'); assert.equal((await readPrefs(store, DANA.uid)).notes[0].text, 'Call me Dee'); });
    assert.equal(store.degraded, false);
    const files = localKeyedStore(dir); await files.setJSON('a/b', 1); await files.setJSON('a__b', 2);
    assert.equal((await files.getWithMetadata('a/b')).data, 1); assert.equal((await files.getWithMetadata('a__b')).data, 2);
    assert.ok(readdirSync(dir).every(name => /^[\w%.-]+$/.test(name)));
    await assert.rejects(files.setJSON('../x', 1), /Invalid key/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('which words follow on, point back, ask for the past, or clear it', () => {
  for (const s of ['and last month?', 'what about web', 'So how about dispatch', 'why?', 'tell me more']) assert.ok(followsUp(s), s);
  for (const s of ['how many leads today', 'why is the funnel low', 'show active jobs']) assert.equal(followsUp(s), false, s);
  assert.ok(pointsBack('when is it due')); assert.equal(pointsBack('how is the funnel'), false);
  assert.ok(asksPast('where did we leave off?')); assert.equal(asksPast('what did we say in the Oak St bid'), false);
  assert.ok(asksClear('please forget our chats')); assert.equal(asksClear('delete my chat with Pat about Oak'), false);
});

test('a named job that is not found, or another subject, ends the old job; "it" needs a word about a job', async () => {
  const t = rig(), first = await t.say(DANA, "what's the status of 123 Main St"), id = first.conversationId;
  await t.say(DANA, 'how is the sales funnel', id);
  assert.notEqual((await t.say(DANA, 'when is it due', id)).jobId, 'j1');
  await saveTurn(t.store, DANA.id, 'c', { question: 'a', answer: 'b', jobId: 'j1' }); await saveTurn(t.store, DANA.id, 'c', { question: 'status of 500 Elm St', answer: 'Not found.', jobId: null });
  assert.equal((await readThread(t.store, DANA.id, 'c', '')).jobId, null);
  for (const s of ['is it going to rain', 'how is it going']) assert.equal(pointsBack(s), false, s);
  assert.ok(pointsBack('what stage is it in')); assert.ok(pointsBack('who has that job'));
});

test('the old period is used only by words that follow on', async () => {
  const t = rig(), { conversationId } = await t.say(DANA, 'how many leads today');
  await t.say(DANA, 'how is the sales funnel', conversationId); assert.equal(t.asked[1].preset, 'mtd');
  await t.say(DANA, 'what about web', conversationId); assert.equal(t.asked[2].preset, 'today');
});

test('a command is not a standing preference', () => {
  for (const s of ['Going forward with the Oak Street bid, draft an email to Sam', 'call me an Uber', 'call me a cab', 'call me back', 'from now on the gate is locked']) assert.equal(STANDING.test(s), false, s);
  for (const s of ['from now on, answer in one sentence', 'going forward, please keep it short', 'call me Dee', 'always give me the number first', 'I prefer short answers']) assert.ok(STANDING.test(s), s);
});
