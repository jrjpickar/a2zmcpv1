// Admin: import the user directory from HighLevel. POST { action: 'preview' } lists GHL users (new, linked, deactivated).
// POST { action: 'apply' } adds only the new people to config:users as a new version, with no role.
// Same rule as editing users: a named admin once the directory has people. The shared dashboard key does not count then.
import { menuGuard, readBody } from './lib/jarvis-http.mjs';
import { loadDirectory, resolveActor, sharedKeyAllowed } from './lib/users.mjs';
import { ExposedError, json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { applyImport, previewImport } from './lib/ghl-import.mjs';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env), fetchImpl = fetch } = {}) => {
  const { response, access } = await menuGuard(request, { env, openStore, methods: ['POST'] });
  if (response) return response;
  try {
    const body = await readBody(request, 1000);
    if (body.action !== 'preview' && body.action !== 'apply') return json({ error: 'action must be preview or apply.' }, 400);
    const directory = await loadDirectory({ env, openStore });
    const who = resolveActor(access, env, directory);
    if (who.denied) return json({ error: 'This A2Z user is deactivated.' }, 403);
    if (!directory.empty) {
      const person = who.uid && directory.userByUid(who.uid);
      if (!(access.userId || (access.donut && who.uid)) || !person) return json({ error: 'Importing users needs an individual admin sign-in, not the shared dashboard key.' }, 403);
      if (!person.roles.includes('admin')) return json({ error: 'Importing users needs the admin role.' }, 403);
    } else if (!sharedKeyAllowed(directory, env) && !access.userId) {
      return json({ error: 'Importing users needs an individual admin sign-in, not the shared dashboard key.' }, 403);
    }
    if (body.action === 'preview') {
      const result = await previewImport(env, directory, { fetchImpl });
      console.log('users-import preview ' + Object.entries(result.counts).map(([key, count]) => key + '=' + count).join(' '));
      return json(result);
    }
    if (directory.empty) return json({ error: 'Add an admin to the directory first. An import adds people with no role.' }, 409);
    return json(await applyImport({ env, openStore, store: await openStore(), by: who.uid, fetchImpl }));
  } catch (error) {
    if (error instanceof ExposedError) return json({ error: error.message }, error.status || 502);
    return error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError
      ? json({ error: error.message }, 400)
      : json({ error: 'The user import is unavailable.' }, error.status || error.agentStatus || 503);
  }
};
export const config = { path: '/api/users/import' };
