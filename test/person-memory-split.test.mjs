import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemory, guidanceFor, memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';

async function exchange(memory, role, text, agent = role) {
  const thread = await memory.createThread(role, text, 'other');
  const { reply } = await memory.appendExchange(role, thread.id, text, { content: 'Answer about ' + text, meta: { agent } });
  return { thread, reply };
}

test('personal chats, rules, feedback, and bots never inherit another user or legacy data', async () => {
  const store = memoryAdapter(), legacy = createMemory(store);
  await legacy.addLesson('main', 'Legacy private rule');
  const old = await exchange(legacy, 'main', 'legacy private text');
  const ana = createMemory(store, 'u_ana'), ben = createMemory(store, 'u_ben');
  assert.deepEqual((await ana.getMemory('main')).lessons, []);
  assert.equal(await ana.getThread('main', old.thread.id), null);
  const chat = await exchange(ana, 'main', 'bravo payroll question', 'build');
  await ana.feedback('main', chat.thread.id, chat.reply.id, 1, 'Talk to me in Spanish.');
  await ana.addLesson('build', 'Name the folder first.');
  await ana.recordFact('main', 'Our spare key is under the mat');
  assert.match(guidanceFor('build', await ana.getMemory('build'), 'bravo payroll'), /Spanish/);
  assert.equal((await ben.getMemory('build')).stats.up, 0);
  assert.deepEqual(await ben.listThreads('main'), []);
  assert.equal(await ben.getThread('main', chat.thread.id), null);
  await assert.rejects(ben.renameThread('main', chat.thread.id, 'Other'), /not found/i);
  await ana.saveBot({ name: 'Planner', instructions: 'Plan bids', provider: 'cloudflare', tasks: ['plan'] });
  assert.deepEqual(await ben.getBots(), []);
  await ben.saveBot({ name: 'Planner', instructions: 'Review work', provider: 'cloudflare', tasks: ['review'] });
  assert.equal((await ana.getBots())[0].instructions, 'Plan bids');
  await ana.addShared('Approved company rule');
  assert.equal((await ben.getShared())[0].text, 'Approved company rule');
  assert.equal((await legacy.getMemory('main')).lessons[0].text, 'Legacy private rule');
});
