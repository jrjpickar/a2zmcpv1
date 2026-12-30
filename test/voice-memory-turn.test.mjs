// Jose's memory by voice: list, save, change and forget, including facts saved in Donut. All people and text are made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { createSharedMemory } from '../netlify/functions/lib/shared-memory.mjs';
import { memoryRequest, memoryTurn } from '../netlify/functions/lib/voice/person-memory.mjs';

const DANA = { uid: 'u_aaaaaaaaaa', name: 'Dana Sample' }, EVE = { uid: 'u_bbbbbbbbbb', name: 'Eve Sample' };
const rig = () => {
  const store = memoryAdapter();
  const ctx = (person = DANA) => ({ openStore: async () => store, env: {}, person, directory: null, admin: false });
  return { store, ctx };
};
// A fact saved in Donut, as Donut's memory tool writes it.
const donut = (store, person, text) => createSharedMemory({ store, env: {}, who: { id: person.uid, uid: person.uid, name: person.name }, writer: 'donut', rights: {} }).add({ text, scope: 'me', source: 'donut' });
const say = (text, ctx, lastNote = null) => memoryTurn(memoryRequest(text, lastNote), ctx);
const pause = () => new Promise(resolve => setTimeout(resolve, 5));

test('a Donut fact is listed, changed and forgotten by voice', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'Anaheim deliveries go to the side gate');
  assert.match((await say('what do you remember about me', ctx())).answer, /Anaheim deliveries go to the side gate/);
  assert.equal((await say('change my note about Anaheim deliveries to say they go to the front gate', ctx())).answer, 'Changed "Anaheim deliveries go to the side gate" to "they go to the front gate".');
  assert.match((await say('what do you remember about me', ctx())).answer, /^Here is what you asked me to remember: they go to the front gate\.$/);
  assert.equal((await say('forget my note about front gate', ctx())).answer, 'Okay, I forgot: they go to the front gate.');
  assert.deepEqual(await createSharedMemory({ store, env: {}, who: { id: DANA.uid, uid: DANA.uid, name: DANA.name }, writer: 'x', rights: {} }).list(), []);
});

test('no match removes nothing and says so', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'Anaheim deliveries go to the side gate');
  assert.equal((await say('forget my note about Lacy', ctx())).answer, "I don't have anything about Lacy saved, so nothing was removed.");
  assert.equal((await say('change my note about Lacy to say won', ctx())).answer, "I don't have anything about Lacy saved, so nothing changed.");
  assert.match((await say('what do you remember about me', ctx())).answer, /side gate/);
});

test('several matches remove nothing and ask which one', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'Anaheim deliveries go to the side gate');
  await donut(store, DANA, 'Anaheim deliveries need a permit');
  const answer = (await say('forget my note about Anaheim', ctx())).answer;
  assert.match(answer, /^I found 2 saved items about that: .*Nothing was removed\. Say "forget that" and then the full item\.$/);
  assert.match(answer, /side gate/);
  assert.match(answer, /permit/);
  const listed = (await say('what do you remember about me', ctx())).answer;
  assert.match(listed, /side gate/);
  assert.match(listed, /permit/);
  const changing = (await say('change my note about Anaheim to say closed', ctx())).answer;
  assert.match(changing, /^I found 2 saved items about that: .*Nothing changed\. Say more of the one you mean\.$/);
  assert.equal(changing.includes('Anaheim deliveries go to the side gate') && changing.includes('Anaheim deliveries need a permit'), true);
});

test('a duplicate save adds nothing, including a fact Donut already holds', async () => {
  const { store, ctx } = rig();
  const first = await memoryTurn(memoryRequest('remember that I handle Anaheim'), ctx());
  assert.match(first.answer, /just for you: I handle Anaheim/);
  assert.equal(first.note.startsWith('note:'), false);
  assert.equal((await memoryTurn(memoryRequest('remember I handle Anaheim.'), ctx())).answer, 'That is already saved: I handle Anaheim.');
  await pause(); // the list is newest first, so the two items need different times
  await donut(store, DANA, 'Lacy job is on hold');
  assert.equal((await say('remember that lacy job is on hold', ctx())).answer, 'That is already saved: Lacy job is on hold.');
  assert.equal((await say('what do you remember about me', ctx())).answer, 'Here is what you asked me to remember: Lacy job is on hold. I handle Anaheim.');
});

test('undo right after a save, with the id as saved or without its note: prefix', async () => {
  const { ctx } = rig();
  const saved = await memoryTurn(memoryRequest('remember that I handle Anaheim'), ctx());
  assert.equal((await say('forget that', ctx(), 'note:' + saved.note)).answer, 'Okay, I forgot that.');
  assert.equal((await say('what do you remember about me', ctx())).answer, "You haven't asked me to remember anything yet. Just say remember, and then what.");
  const again = await memoryTurn(memoryRequest('remember that I handle Anaheim'), ctx());
  assert.equal((await memoryTurn(memoryRequest('forget that', again.note), ctx())).answer, 'Okay, I forgot that.');
  assert.equal((await memoryTurn({ undo: again.note }, ctx())).answer, 'That is already forgotten.');
});

test('more than five items: the first five are read, then how many more', async () => {
  const { store, ctx } = rig();
  for (let i = 1; i <= 7; i += 1) await donut(store, DANA, 'Site ' + i + ' needs a gate code check');
  const answer = (await say('what do you remember about me', ctx())).answer;
  assert.equal(answer.split('. ').filter(part => part.includes('gate code check')).length, 5);
  assert.match(answer, /And 2 more\.$/);
});

test('secrets are refused and nothing changes', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'Anaheim deliveries go to the side gate');
  const refused = 'I do not store passwords, keys, card or ID numbers. Nothing was saved.';
  assert.equal((await say('remember that my wifi password is hunter22', ctx())).answer, refused);
  assert.equal((await say('change my note about Anaheim to say the password is hunter22', ctx())).answer, refused);
  assert.match((await say('what do you remember about me', ctx())).answer, /^Here is what you asked me to remember: Anaheim deliveries go to the side gate\.$/);
});

test('another person sees, changes and forgets nothing of Dana', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'Anaheim deliveries go to the side gate');
  assert.equal((await say('what do you remember about me', ctx(EVE))).answer, "You haven't asked me to remember anything yet. Just say remember, and then what.");
  assert.equal((await say('forget my note about Anaheim', ctx(EVE))).answer, "I don't have anything about Anaheim saved, so nothing was removed.");
  assert.equal((await say('change my note about Anaheim to say closed', ctx(EVE))).answer, "I don't have anything about Anaheim saved, so nothing changed.");
  assert.equal((await say('remember that I handle Anaheim', ctx(EVE))).answer.startsWith('Got it.'), true);
  assert.match((await say('what do you remember about me', ctx())).answer, /^Here is what you asked me to remember: Anaheim deliveries go to the side gate\.$/);
});

test('broken storage gives a sentence and never throws', async () => {
  const broken = { openStore: async () => { throw new Error('down'); }, env: {}, person: DANA, directory: null, admin: false };
  for (const text of ['what do you remember about me', 'forget my note about Anaheim', 'change my note about Anaheim to say closed', 'remember that I handle Anaheim', 'forget that']) {
    const { answer } = await memoryTurn(memoryRequest(text, 'note:abcdef12-3456'), broken);
    assert.match(answer, /couldn't save or read that right now/, text);
  }
  assert.match((await memoryTurn({ list: true }, { ...broken, person: null })).answer, /signed in/);
});

test('after several matches, saying the full item forgets only that one', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'Anaheim deliveries');
  await donut(store, DANA, 'Anaheim deliveries need a permit');
  assert.match((await say('forget my note about Anaheim', ctx())).answer, /Nothing was removed/);
  assert.equal((await say('Forget that Anaheim deliveries.', ctx())).answer, 'Okay, I forgot: Anaheim deliveries.');
  assert.match((await say('what do you remember about me', ctx())).answer, /remember: Anaheim deliveries need a permit\.$/);
});

test('changing a word keeps the rest of the note', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'I handle the Anaheim jobs');
  assert.equal((await say('change my note about Anaheim to Riverside', ctx())).answer, 'Changed "I handle the Anaheim jobs" to "I handle the Riverside jobs".');
  assert.equal((await say('change my note about Riverside to say I handle estimates now', ctx())).answer, 'Changed "I handle the Riverside jobs" to "I handle estimates now".');
});

test('a changed word is a whole word, everywhere it occurs', async () => {
  const { store, ctx } = rig();
  await donut(store, DANA, 'Jobsite gate is open, the job starts at 7');
  await donut(store, DANA, 'Call Art about the permit and Art about the invoice');
  assert.match((await say('change my note about the job to the crew', ctx())).answer, /to "Jobsite gate is open, the crew starts at 7"/);
  assert.match((await say('change my note about Art to Ann', ctx())).answer, /to "Call Ann about the permit and Ann about the invoice"/);
});

test('a forget that fails half way says so, and asking again finishes it', async () => {
  const { store, ctx } = rig();
  await say('remember that the Anaheim side gate is open', ctx());
  await createSharedMemory({ store, env: {}, who: { id: DANA.uid, uid: DANA.uid, name: DANA.name }, rights: {} }).add({ text: 'the Anaheim side gate is open', scope: 'me', source: 'donut' });
  let writes = 0;
  const flaky = { ...store, setJSON: (...args) => { if (++writes > 1) throw new Error('down'); return store.setJSON(...args); } };
  assert.match((await say('forget my note about Anaheim', { ...ctx(), openStore: async () => flaky })).answer, /only partly done/);
  assert.match((await say('forget my note about Anaheim', ctx())).answer, /^Okay, I forgot/);
  assert.match((await say('what do you remember about me', ctx())).answer, /haven't asked/);
});
