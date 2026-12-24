// Owner only: add, list and remove backup Groq keys. The owner is one HighLevel user (A2Z_OWNER_GHL_USER_ID), signed in through the
// HighLevel page. Other admins, the shared dashboard key, the owner key, Slack links and MCP keys are all refused.
// A saved key is never sent back. GET shows its name and last four characters.
import { isOwner, verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { groqModelName } from './lib/groq.mjs';
import { json } from './lib/http.mjs';
import { readBody } from './lib/jarvis-http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { MAX_KEYS, addBackupKey, checkInput, listBackupKeys, removeBackupKey, vaultReady } from './lib/groq-vault.mjs';

// Ask Groq whether the key works for our model. Reading the model list is free and sends no data.
async function verify(key, env, fetchImpl) {
  const model = groqModelName(env.GROQ_MODEL);
  let response;
  try {
    // Groq reads the slash in "openai/gpt-oss-120b" as part of the path. An encoded slash (%2F) is answered with 404 for every key.
    response = await fetchImpl('https://api.groq.com/openai/v1/models/' + model.split('/').map(encodeURIComponent).join('/'),
      { headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(8000) });
  } catch { return 'Groq could not be reached, so the key was not saved. Try again.'; }
  void response.body?.cancel().catch(() => {});
  if (response.ok) return null;
  if (response.status === 401 || response.status === 403) return 'Groq rejected that key. It was not saved.';
  if (response.status === 404) return 'That key cannot use ' + model + '. It was not saved.';
  return 'Groq could not check the key (HTTP ' + response.status + '), so it was not saved. Try again.';
}

export default async (request, { env = process.env, openStore = () => openJarvisStore(env), fetchImpl = fetch } = {}) => {
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, POST' });
  const access = await verifiedDashboardAccess(request, env, openStore);
  if (!access) return json({ error: 'Sign in through HighLevel.' }, 401);
  if (!isOwner(access, env)) return json({ error: 'Only the owner can open this.' }, 403);
  if (request.method === 'POST') {
    if (request.headers.get('origin') !== new URL(request.url).origin) return json({ error: 'Origin rejected.' }, 403);
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return json({ error: 'Expected JSON.' }, 415);
  }
  if (!vaultReady(env)) return json({ error: 'Set A2Z_VAULT_KEY in Netlify first (64 hex characters). Nothing was saved.' }, 503);
  try {
    const store = await openStore();
    if (request.method === 'POST') {
      const body = await readBody(request, 1000);
      if (body.action === 'add') {
        const input = checkInput(body);
        const problem = await verify(input.key, env, fetchImpl);
        if (problem) return json({ error: problem }, 400);
        await addBackupKey(store, env, input);
      } else if (body.action === 'remove') await removeBackupKey(store, env, body.id);
      else return json({ error: 'action must be add or remove.' }, 400);
      console.info(JSON.stringify({ event: 'groq_backup_key', action: body.action, by: 'owner' }));
    }
    return json({ keys: await listBackupKeys(store, env), max: MAX_KEYS, main: Boolean(env.GROQ_API_KEY?.trim()), model: groqModelName(env.GROQ_MODEL) });
  } catch (error) {
    // Fixed messages only: a JSON parse error can quote what was sent.
    if (error instanceof RangeError) return json({ error: error.message }, 400);
    if (error instanceof SyntaxError || error instanceof TypeError) return json({ error: 'Invalid request.' }, 400);
    return json({ error: 'Backup keys are unavailable.' }, error.status === 413 ? 413 : 503);
  }
};
export const config = { path: '/api/groq-keys', rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
