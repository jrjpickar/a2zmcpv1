// What Jose learns from one person never reaches another. Company rules taught by an admin still reach everyone.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemory, guidanceFor, memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';

const exchange = async (memory, role, text, agent = role) => {
  const thread = await memory.createThread(role, text, 'other');
  const { reply } = await memory.appendExchange(role, thread.id, text, { content: 'Answer about ' + text, meta: { agent } });
  return { thread, reply };
};

test('Jose: chats, ratings and lessons stay with the person; taught rules carry over without old chat text', async () => {
  const store = memoryAdapter(), before = createMemory(store);
  await before.addLesson('main', 'Always give the job number.');
  const old = await exchange(before, 'main', 'alpha warehouse margin');
  await before.feedback('main', old.thread.id, old.reply.id, 1);
  const ana = createMemory(store, 'u_ana'), ben = createMemory(store, 'u_ben');
  assert.deepEqual((await ana.getMemory('main')).lessons.map(item => item.text), ['Always give the job number.']);
  assert.equal((await ana.getMemory('main')).exemplars.length, 0, 'nobody knows whose chat that was');
  const chat = await exchange(ana, 'main', 'bravo payroll question');
  await ana.feedback('main', chat.thread.id, chat.reply.id, 1, 'Talk to me in Spanish.');
  await ana.recordFact('main', 'Our spare key is under the mat');
  assert.match(guidanceFor('main', await ana.getMemory('main'), 'bravo payroll question'), /Spanish[\s\S]*bravo/);
  const bens = JSON.stringify([await ben.getMemory('main'), await ben.listThreads('main')]);
  assert.doesNotMatch(bens, /Spanish|bravo|mat/);
  assert.match(bens, /job number/);
  assert.equal(await ben.getThread('main', chat.thread.id), null);
  assert.equal((await before.getMemory('main')).exemplars.length, 1, 'the old copy is kept');
});

test('other agents: new chats and rated chat text are personal, taught rules are shared, older chats stay reachable', async () => {
  const store = memoryAdapter(), before = createMemory(store);
  const old = await exchange(before, 'build', 'old shared chat');
  const ana = createMemory(store, 'u_ana'), ben = createMemory(store, 'u_ben');
  const chat = await exchange(ana, 'build', 'charlie private chat');
  await ana.feedback('build', chat.thread.id, chat.reply.id, 1);
  await ana.addLesson('build', 'Name the folder first.');
  assert.equal(await ben.getThread('build', chat.thread.id), null);
  assert.deepEqual((await ben.listThreads('build')).map(item => [item.title, item.shared]), [['old shared chat', true]]);
  assert.deepEqual((await ana.listThreads('build')).map(item => item.title).sort(), ['charlie private chat', 'old shared chat']);
  const bens = await ben.getMemory('build');
  assert.equal(bens.exemplars.length, 0);
  assert.equal(bens.stats.up, 1, 'the rating still scores the shared playbook');
  assert.equal(bens.lessons[0].text, 'Name the folder first.');
  assert.equal((await ana.getMemory('build')).exemplars[0].prompt, 'charlie private chat');
  // A rating given from Jose's chat teaches the agent that answered, without sharing the chat.
  const routed = await exchange(ana, 'main', 'delta routed question', 'build');
  await ana.feedback('main', routed.thread.id, routed.reply.id, -1);
  assert.doesNotMatch(JSON.stringify(await ben.getMemory('build')), /delta/);
  await ana.renameThread('build', chat.thread.id, 'Renamed');
  await ana.pinThread('build', chat.thread.id, true);
  await assert.rejects(ben.renameThread('build', chat.thread.id, 'Mine now'), /not found/i);
  await ben.deleteThread('build', chat.thread.id);
  assert.equal((await ana.listThreads('build'))[0].title, 'Renamed');
  await ana.appendExchange('build', old.thread.id, 'more', { content: 'ok' });
  assert.equal((await ben.getThread('build', old.thread.id)).messages.length, 4);
});
