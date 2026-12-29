import test from 'node:test';
import assert from 'node:assert/strict';
import { trainingReferences } from '../netlify/functions/lib/jose-training.mjs';
import { createLocalInference } from '../netlify/functions/lib/jose-execution/local-inference.mjs';

const messages = [{ role: 'user', content: 'Review the concrete takeoff quantities and pricing.' }];
test('references select relevant lessons and cite sources', () => {
  const note = trainingReferences(messages);
  assert.match(note, /quantities/);
  assert.match(note, /https:\/\/www.wbdg.org/);
  assert.equal(trainingReferences([{ role: 'user', content: 'Hello Jose' }]), null);
});
test('local inference includes references only when explicitly enabled', async () => {
  for (const training of [false, true]) {
    let sent;
    const fetchImpl = async (url, options) => {
      if (url.pathname === '/api/show') return Response.json({
        details: { format: 'gguf' }, model_info: { 'general.architecture': 'qwen2' }
      });
      sent = JSON.parse(options.body);
      return Response.json({ message: { content: 'Check the quantities.' } });
    };
    const infer = createLocalInference({ model: 'qwen2.5:7b', training, fetchImpl });
    await infer({ messages, maxTokens: 100 });
    assert.equal(sent.messages.length, training ? 2 : 1);
    assert.deepEqual(sent.messages.at(-1), messages[0]);
    if (training) assert.match(sent.messages[0].content, /Construction estimating reference notes/);
  }
});
