// Admin: link, unlink and list per-person Slack user tokens (see lib/slack-user-tokens.mjs). Same admin rule as /api/keys.
// The token goes in once, encrypted at rest, and is never returned. The response says only { uid, linked }.
import { menuGuard, readBody } from './lib/jarvis-http.mjs';
import { loadDirectory, resolveActor, sharedKeyAllowed } from './lib/users.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { linkSlackToken, listSlackLinks, unlinkSlackToken } from './lib/slack-user-tokens.mjs';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env), fetchImpl = fetch } = {}) => {
  const { response, access } = await menuGuard(request, { env, openStore, methods: ['GET', 'POST'] });
  if (response) return response;
  try {
    const store = await openStore();
    if (request.method === 'GET') return json({ links: await listSlackLinks(store) });
    const directory = await loadDirectory({ env, openStore });
    const who = resolveActor(access, env, directory);
    if (who.denied) return json({ error: 'This A2Z user is deactivated.' }, 403);
    if (!directory.empty && !access.userId && !(access.donut && who.uid) && !sharedKeyAllowed(directory, env)) {
      return json({ error: 'Linking Slack needs an individual admin sign-in, not the shared dashboard key.' }, 403);
    }
    const by = who.uid || (access.userId ? 'ghl:' + access.userId : 'shared-key');
    const body = await readBody(request, 4000);
    if (body.action === 'link') return json(await linkSlackToken(store, env, body, { directory, by, fetchImpl }), 201);
    if (body.action === 'unlink') return json(await unlinkSlackToken(store, body.uid));
    return json({ error: 'action must be link or unlink.' }, 400);
  } catch (error) {
    return error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError
      ? json({ error: error.message }, 400)
      : json({ error: 'Slack links are unavailable.' }, error.status || error.agentStatus || 503);
  }
};
export const config = { path: '/api/slack-link' };
