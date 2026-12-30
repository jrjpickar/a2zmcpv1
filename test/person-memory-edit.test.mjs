// Jose's own memory: notes and Donut facts a person can list, find, forget and change. Team items and other people's items never show or change. All people and text are made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { addNote, editNote, readPrefs } from '../netlify/functions/lib/person-prefs.mjs';
import { createSharedMemory } from '../netlify/functions/lib/shared-memory.mjs';

const DANA = 'u_aaaaaaaaaa', EVE = 'u_bbbbbbbbbb', ANN = 'u_cccccccccc';
const NO_PERSON = 'This key does not name a person, so it has no memory of its own. Use your own key.';
const REFUSED = 'I do not store passwords, keys, card or ID numbers. Nothing was saved.';
const LENGTH = 'Keep the text to 3 to 300 characters.';
const pause = () => new Promise(done => setTimeout(done, 3)); // keeps timestamps in order
const texts = rows => rows.map(row => row.text);
const memoryFor = (store, uid, rights = {}) => createSharedMemory({ store, env: {}, who: uid ? { id: uid, uid, name: 'Sample ' + uid } : null, rights });
const team = store => memoryFor(store, ANN, { team: true, owner: true });
// A store that fails the Nth write after it is armed. Reads and everything else pass through.
const flaky = store => {
  const f = { failAt: 0, writes: 0, getWithMetadata: (...args) => store.getWithMetadata(...args), delete: (...args) => store.delete(...args),
    async setJSON(key, data, condition) { if (f.failAt && ++f.writes === f.failAt) throw new Error('disk full'); return store.setJSON(key, data, condition); } };
  return f;
};

test('addNote: the same words are one note, also at the 30 note limit', async () => {
  const store = memoryAdapter();
  const first = await addNote(store, DANA, 'Gate code is blue.');
  const again = await addNote(store, DANA, '  gate   CODE is blue!!  ');
  assert.equal(again.id, first.id);
  assert.equal((await readPrefs(store, DANA)).notes.length, 1);
  for (let i = 1; i < 30; i++) await addNote(store, DANA, `Route ${i} goes past the yard`);
  assert.equal((await readPrefs(store, DANA)).notes.length, 30);
  const dup = await addNote(store, DANA, 'ROUTE 7 goes past the yard.');
  assert.equal(dup.text, 'Route 7 goes past the yard');
  assert.equal((await readPrefs(store, DANA)).notes.length, 30);
  await assert.rejects(addNote(store, DANA, 'Route 30 goes past the yard'), { agentStatus: 409 });
});

test('addNote: two different notes are both kept', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  await addNote(store, DANA, 'Gate code is green');
  assert.equal((await readPrefs(store, DANA)).notes.length, 2);
});

test('editNote: missing id is 404, blank text is 400, and an edit keeps the id and place', async () => {
  const store = memoryAdapter();
  const first = await addNote(store, DANA, 'Gate code is blue');
  await addNote(store, DANA, 'Parking is on Ash street');
  await assert.rejects(editNote(store, DANA, 'missing-id-123456', 'Gate code is green'), { agentStatus: 404 });
  await assert.rejects(editNote(store, DANA, first.id, '   '), { agentStatus: 400 });
  const edited = await editNote(store, DANA, first.id, 'Gate code is green');
  const notes = (await readPrefs(store, DANA)).notes;
  assert.equal(edited.id, first.id);
  assert.equal(notes[1].id, first.id);
  assert.equal(notes[1].text, 'Gate code is green');
});

test('list: a note and a Donut fact with the same words show once, newest first, with no secrets or team items', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  await pause();
  await memoryFor(store, DANA).add({ text: 'gate code is blue', scope: 'me', source: 'donut' });
  await pause();
  await addNote(store, DANA, 'Parking is on Ash street');
  await addNote(store, DANA, 'The wifi password is hunter22');
  await team(store).add({ text: 'Team gate code is red', scope: 'team' });
  const rows = await memoryFor(store, DANA).list();
  assert.deepEqual(texts(rows), ['Parking is on Ash street', 'gate code is blue']);
  assert.equal(rows[1].source, 'donut');
  assert.equal(rows[1].scope, 'me');
});

test('list: nothing with no signed-in person', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  assert.deepEqual(await memoryFor(store, null).list(), []);
});

test('match: an exact text wins alone, otherwise every content word must be there', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  await addNote(store, DANA, 'Gate code is blue plus the side door');
  await addNote(store, DANA, 'Gate is open');
  await memoryFor(store, DANA).add({ text: 'Parking is on Ash street', scope: 'me', source: 'donut' });
  const mem = memoryFor(store, DANA);
  assert.deepEqual(texts(await mem.match('gate code is blue')), ['Gate code is blue']);
  assert.deepEqual(texts(await mem.match('gate code')).sort(), ['Gate code is blue', 'Gate code is blue plus the side door'].sort());
  assert.deepEqual(texts(await mem.match('ash street parking')), ['Parking is on Ash street']);
  assert.deepEqual(await mem.match('gate door blue zebra'), []);
});

test('match: a topic with no content words finds nothing', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  const mem = memoryFor(store, DANA);
  assert.deepEqual(await mem.match(''), []);
  assert.deepEqual(await mem.match('   '), []);
  assert.deepEqual(await mem.match('...'), []);
});

test('forget: removes the note and the Donut fact that hold the same words', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  await pause();
  const mem = memoryFor(store, DANA);
  await mem.add({ text: 'gate code is blue', scope: 'me', source: 'donut' });
  const [row] = await mem.list();
  assert.deepEqual(await mem.forget({ id: row.id }), { removed: true, text: 'gate code is blue' });
  assert.deepEqual(await mem.list(), []);
  assert.deepEqual((await readPrefs(store, DANA)).notes, []);
  assert.deepEqual(await memoryFor(store, DANA).match('gate code'), []);
});

test('forget: an unknown or malformed id is refused', async () => {
  const store = memoryAdapter();
  const mem = memoryFor(store, DANA);
  await assert.rejects(mem.forget({ id: 'note:00000000-0000-4000-8000-000000000000' }), { message: 'Memory item not found.' });
  await assert.rejects(mem.forget({ id: 'x' }), RangeError);
});

test('replace: changes the text, and a duplicate copy of the old text goes too', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  await pause();
  const mem = memoryFor(store, DANA);
  await mem.add({ text: 'Gate code is blue', scope: 'me', source: 'donut' });
  const [row] = await mem.list();
  const shown = await mem.replace({ id: row.id, text: 'Gate code is green' });
  assert.equal(shown.text, 'Gate code is green');
  assert.deepEqual(texts(await mem.list()), ['Gate code is green']);
  assert.deepEqual(texts(await mem.match('gate code is blue')), []);
});

test('replace: a secret, text too long, or text too short is refused and the old text is kept', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  const mem = memoryFor(store, DANA);
  const [row] = await mem.list();
  await assert.rejects(mem.replace({ id: row.id, text: 'The wifi password is hunter22' }), { message: REFUSED });
  await assert.rejects(mem.replace({ id: row.id, text: 'x'.repeat(301) }), { message: LENGTH });
  await assert.rejects(mem.replace({ id: row.id, text: 'ab' }), { message: LENGTH });
  assert.deepEqual(texts(await mem.list()), ['Gate code is blue']);
  assert.equal((await mem.replace({ id: row.id, text: 'a'.repeat(300) })).text.length, 300);
});

for (const failAt of [1, 2]) {
  test(`replace: a storage failure at write ${failAt} (note target) keeps the old or the new text`, async () => {
    const base = memoryAdapter();
    const note = await addNote(base, DANA, 'Gate code is blue');
    await pause();
    await memoryFor(base, DANA).add({ text: 'Gate code is blue', scope: 'me', source: 'donut' });
    const store = flaky(base), mem = memoryFor(store, DANA);
    store.failAt = failAt; store.writes = 0;
    await assert.rejects(mem.replace({ id: 'note:' + note.id, text: 'Gate code is green' }), /disk full/);
    const left = texts(await memoryFor(base, DANA).list());
    assert.ok(left.includes('Gate code is blue') || left.includes('Gate code is green'), 'neither text is left: ' + left.join(' | '));
  });

  test(`replace: a storage failure at write ${failAt} (fact target) keeps the old or the new text`, async () => {
    const base = memoryAdapter();
    await addNote(base, DANA, 'Gate code is blue');
    await pause();
    const seeded = memoryFor(base, DANA);
    await seeded.add({ text: 'Gate code is blue', scope: 'me', source: 'donut' });
    const store = flaky(base), mem = memoryFor(store, DANA);
    const fact = (await mem.list())[0];
    store.failAt = failAt; store.writes = 0;
    await assert.rejects(mem.replace({ id: fact.id, text: 'Gate code is green' }), /disk full/);
    const left = texts(await memoryFor(base, DANA).list());
    assert.ok(left.includes('Gate code is blue') || left.includes('Gate code is green'), 'neither text is left: ' + left.join(' | '));
  });
}

test('replace: words another own note already holds are refused, both notes stay', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  await addNote(store, DANA, 'Parking is on Ash street');
  const mem = memoryFor(store, DANA);
  const gate = (await mem.match('gate code'))[0];
  await assert.rejects(mem.replace({ id: gate.id, text: 'Parking is on Ash street' }), { message: 'You already have that note.' });
  assert.deepEqual(texts(await mem.list()), ['Parking is on Ash street', 'Gate code is blue']);
});

test('replace: words a Donut fact already holds leave one row with the new text', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  await memoryFor(store, DANA).add({ text: 'Parking is on Ash street', scope: 'me', source: 'donut' });
  const mem = memoryFor(store, DANA);
  const gate = (await mem.match('gate code'))[0];
  await mem.replace({ id: gate.id, text: 'Parking is on Ash street' });
  assert.deepEqual(texts(await mem.list()), ['Parking is on Ash street']);
});

test('another person\'s item or a team item is not found by real id: no list, forget or replace', async () => {
  const store = memoryAdapter();
  const eve = await addNote(store, EVE, 'Eve gate code is blue');
  await pause();
  await memoryFor(store, EVE).add({ text: 'Eve parking is on Ash street', scope: 'me', source: 'donut' });
  const teamItem = (await team(store).add({ text: 'Team gate code is red', scope: 'team' })).item;
  const [eveFact] = await memoryFor(store, EVE).list();
  const dana = memoryFor(store, DANA);
  assert.deepEqual(await dana.list(), []);
  assert.deepEqual(await dana.match('gate code'), []);
  assert.deepEqual(await dana.match('ash street parking'), []);
  for (const id of ['note:' + eve.id, eveFact.id, teamItem.id]) {
    await assert.rejects(dana.forget({ id }), { message: 'Memory item not found.' });
    await assert.rejects(dana.replace({ id, text: 'Hijacked text here' }), { message: 'Memory item not found.' });
  }
  assert.deepEqual(texts(await memoryFor(store, EVE).list()), ['Eve parking is on Ash street', 'Eve gate code is blue']);
  assert.deepEqual(texts((await team(store).search({ query: 'team gate code' })).items), ['Team gate code is red']);
});

test('no signed-in person: nothing listed or matched, and no change is made', async () => {
  const store = memoryAdapter();
  await addNote(store, DANA, 'Gate code is blue');
  const none = memoryFor(store, null);
  assert.deepEqual(await none.list(), []);
  assert.deepEqual(await none.match('gate code'), []);
  await assert.rejects(none.forget({ id: 'note:' + 'a'.repeat(12) }), { message: NO_PERSON });
  await assert.rejects(none.replace({ id: 'note:' + 'a'.repeat(12), text: 'Gate code is green' }), { message: NO_PERSON });
  assert.deepEqual(texts(await memoryFor(store, DANA).list()), ['Gate code is blue']);
});
