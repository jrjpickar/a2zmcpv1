// Admin: what went wrong on Jose's calls this week. GET returns counts and masked examples. POST { action: 'dismiss', id } removes one.
import { guard, readBody } from './lib/jarvis-http.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { dismissMiss, reviewCalls } from './lib/jose-learning.mjs';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env) } = {}) => {
  const { response } = await guard(request, { env, openStore, methods: ['GET', 'POST'] });
  if (response) return response;
  try {
    if (request.method === 'GET') return json(await reviewCalls({ env, openStore }));
    const body = await readBody(request, 1000);
    if (body?.action !== 'dismiss' || !/^[a-f\d-]{36}$/.test(body.id || '')) return json({ error: 'Invalid request.' }, 400);
    return await dismissMiss({ env, openStore }, body.id) ? json({ ok: true }) : json({ error: 'That call was already removed.' }, 404);
  } catch (error) {
    return error instanceof SyntaxError || error instanceof TypeError ? json({ error: 'Invalid request.' }, 400) : json({ error: 'Call review storage is unavailable.' }, 503);
  }
};
export const config = { path: '/api/jose-review' };
