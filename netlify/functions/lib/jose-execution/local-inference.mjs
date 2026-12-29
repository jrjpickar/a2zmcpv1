// Local Ollama adapter. Verify a local GGUF model before sending any messages.
import { assertNoSecret } from './secretguard.mjs';
import { trainingReferences } from '../jose-training.mjs';
const fail = (status, message) => Object.assign(new Error(message), { status });
export function createLocalInference({ model, origin, fetchImpl = fetch, training = false } = {}) {
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(model) ||
      /cloud/i.test(model)) throw fail(400, 'A local model is required.');
  const url = new URL(origin || 'http://127.0.0.1:11434');
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw fail(400, 'Local inference must use a loopback origin.');
  async function readLocalJson(response, limit) {
    if (!response.ok || !response.body) throw fail(503, 'Local inference is unavailable.');
    const reader = response.body.getReader();
    let size = 0, chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel(); throw fail(502, 'Local response is too large.'); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  return async ({ messages, maxTokens, signal }) => {
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096 || !Array.isArray(messages) || messages.length > 64 || messages.some(m =>
      !m || !['user', 'assistant', 'system'].includes(m.role) || typeof m.content !== 'string') ||
      JSON.stringify(messages).length > 65536) throw fail(400, 'Invalid local inference input.');
    assertNoSecret(JSON.stringify(messages));
    const reference = training ? trainingReferences(messages) : null;
    const localMessages = reference ? [{ role: 'system', content: reference }, ...messages] : messages;
    // Refuse cloud-backed or unverified model entries before sending messages.
    const modelInfo = await readLocalJson(await fetchImpl(new URL('/api/show', url), {
      method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: model })
    }), 1048576);
    if (modelInfo.remote_model || modelInfo.remote_host || modelInfo.details?.format !== 'gguf' ||
        typeof modelInfo.model_info?.['general.architecture'] !== 'string')
      throw fail(503, 'Local model could not be verified.');
    const response = await fetchImpl(new URL('/api/chat', url), { method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        model: model, messages: localMessages, stream: false, options: { num_predict: maxTokens }
      }) });
    const data = await readLocalJson(response, 131072);
    if (typeof data.message?.content !== 'string') throw fail(502, 'Invalid local response.');
    return { text: data.message.content };
  };
}
