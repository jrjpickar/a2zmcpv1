import { guard, readBody } from './lib/jarvis-http.mjs';
import { loadDirectory, resolveActor, sharedKeyAllowed } from './lib/users.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { behaviorHistory, configKeys, saveBehavior } from './lib/behavior.mjs';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env) } = {}) => {
  const { response, access } = guard(request, { env, methods: ['GET', 'POST'] });
  if (response) return response;
  try {
    const store = await openStore();
    if (request.method === 'POST') {
      const { key, value, rollback } = await readBody(request, 15000);
      let by = null;
      if (key === 'users') {
        // Onboarding, permission changes and deactivation need a named admin. The shared key only bootstraps an empty directory.
        const directory = await loadDirectory({ env, openStore });
        const who = resolveActor(access, env, directory);
        if (who.denied) return json({ error: 'This A2Z user is deactivated.' }, 403);
        // The owner key (DONUT_KEY) counts when its operator is a named person in the directory, so the change is still recorded against them.
        if (!directory.empty && !access.userId && !(access.donut && who.uid) && !sharedKeyAllowed(directory, env)) {
          return json({ error: 'Changing users needs an individual admin sign-in, not the shared dashboard key.' }, 403);
        }
        by = who.uid || (access.userId ? 'ghl:' + access.userId : 'shared-key');
      }
      return json(await saveBehavior(store, key, value, rollback, env, by));
    }
    return json(Object.fromEntries(await Promise.all(configKeys.map(async key => [key, await behaviorHistory(store, key)]))));
  } catch (error) {
    return error instanceof RangeError || error instanceof SyntaxError
      ? json({ error: error.message }, 400)
      : json({ error: 'Configuration is unavailable.' }, error.status || error.agentStatus || 503);
  }
};
export const config = { path: '/api/behavior' };
