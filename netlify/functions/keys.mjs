// Admin: make, list and revoke per-person MCP keys. Same admin rule as editing users: once the directory has people,
// a named admin is needed (the shared dashboard key is not a person). The new key is returned once and never stored in clear.
import { menuGuard, readBody } from './lib/jarvis-http.mjs';
import { loadDirectory, resolveActor, sharedKeyAllowed } from './lib/users.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { createKey, listKeys, revokeKey, roleNames } from './lib/user-keys.mjs';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env) } = {}) => {
  const { response, access } = await menuGuard(request, { env, openStore, methods: ['GET', 'POST'] });
  if (response) return response;
  try {
    const store = await openStore();
    if (request.method === 'GET') return json({ keys: await listKeys(store), roles: roleNames });
    const directory = await loadDirectory({ env, openStore });
    const who = resolveActor(access, env, directory);
    if (who.denied) return json({ error: 'This A2Z user is deactivated.' }, 403);
    if (!directory.empty && !access.userId && !(access.donut && who.uid) && !sharedKeyAllowed(directory, env)) {
      return json({ error: 'Making keys needs an individual admin sign-in, not the shared dashboard key.' }, 403);
    }
    const by = who.uid || (access.userId ? 'ghl:' + access.userId : 'shared-key');
    const body = await readBody(request, 4000);
    if (body.action === 'create') return json(await createKey(store, body, { directory, by, env }), 201);
    if (body.action === 'revoke') return json(await revokeKey(store, body.id, { by }));
    return json({ error: 'action must be create or revoke.' }, 400);
  } catch (error) {
    return error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError
      ? json({ error: error.message }, 400)
      : json({ error: 'Keys are unavailable.' }, error.status || error.agentStatus || 503);
  }
};
export const config = { path: '/api/keys' };
