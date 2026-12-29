import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';

const bot = { name: 'Safety Officer', instructions: 'Review reports.', context: 'none' };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test('failed cleanup keeps a retryable tombstone and the index', async () => {
  const store = memoryAdapter(), memory = createMemory(store);
  const original = await memory.saveBot(bot);
  const thread = await memory.createThread(original.id, 'First chat');
  const remove = store.delete.bind(store);
  let failOnce = true;
  store.delete = async key => {
    if (failOnce && key.includes('/' + thread.id)) {
      failOnce = false;
      throw new Error('storage outage');
    }
    return remove(key);
  };
  await assert.rejects(memory.deleteBot(original.id), /storage outage/);
  assert.equal((await memory.getBots())[0].deleting, true);
  assert.equal((await memory.listThreads(original.id))[0].id, thread.id);
  await assert.rejects(memory.saveBot(bot), { agentStatus: 409 });
  await assert.rejects(memory.saveBot(bot, original.id), { agentStatus: 409 });
  await memory.deleteBot(original.id);
  assert.deepEqual(await memory.getBots(), []);
  assert.deepEqual(await memory.listThreads(original.id), []);
  assert.notEqual((await memory.saveBot(bot)).id, original.id);
});

test('a delayed duplicate delete cannot remove a recreated bot’s data', async () => {
  const store = memoryAdapter(), memory = createMemory(store);
  const original = await memory.saveBot(bot);
  const thread = await memory.createThread(original.id, 'Old chat');
  const entered = deferred(), resume = deferred();
  const remove = store.delete.bind(store);
  let hold = true;
  store.delete = async key => {
    if (hold && key.includes('/' + thread.id)) {
      hold = false;
      entered.resolve();
      await resume.promise;
    }
    return remove(key);
  };
  const delayed = memory.deleteBot(original.id);
  await entered.promise;
  await memory.deleteBot(original.id);
  const recreated = await memory.saveBot(bot);
  assert.notEqual(recreated.id, original.id);
  const fresh = await memory.createThread(recreated.id, 'New chat');
  await memory.addLesson(recreated.id, 'New instruction');
  resume.resolve();
  await delayed;
  assert.equal((await memory.getThread(recreated.id, fresh.id)).title, 'New chat');
  assert.equal((await memory.getMemory(recreated.id)).lessons[0].text, 'New instruction');
  assert.equal((await memory.getBots())[0].id, recreated.id);
});
