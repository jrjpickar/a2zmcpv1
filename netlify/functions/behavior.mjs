import { guard, readBody } from './lib/jarvis-http.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { behaviorHistory, configKeys, saveBehavior } from './lib/behavior.mjs';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env) } = {}) => {
  const { response } = guard(request, { env, methods: ['GET', 'POST'] });
  if (response) return response;
  try {
    const store = await openStore();
    if (request.method === 'POST') {
      const { key, value, rollback } = await readBody(request, 15000);
      return json(await saveBehavior(store, key, value, rollback, env));
    }
    return json(Object.fromEntries(await Promise.all(configKeys.map(async key => [key, await behaviorHistory(store, key)]))));
  } catch (error) {
    return error instanceof RangeError || error instanceof SyntaxError
      ? json({ error: error.message }, 400)
      : json({ error: 'Configuration is unavailable.' }, error.status || error.agentStatus || 503);
  }
};
export const config = { path: '/api/behavior' };
