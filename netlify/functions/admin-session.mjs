import { authorized, json } from './lib/http.mjs';
import { readBody } from './lib/jarvis-http.mjs';
import { adminOrigin, adminSessionAuthorized, clearAdminSession, newAdminSession, redeemAdminLink } from './lib/admin-session.mjs';
import { loadDirectory, slackAdmins } from './lib/users.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';

export function createAdminSessionHandler({ env = process.env, openStore = () => openJarvisStore(env) } = {}) {
  return async request => {
    const key = env.DASHBOARD_KEY;
    const origin = new URL(request.url).origin;
    if (request.method === 'GET') return json({ active: Boolean(key?.length >= 24 && adminSessionAuthorized(request, key)) });
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    if (origin !== adminOrigin(env) || request.headers.get('origin') !== origin) return json({ error: 'Origin rejected.' }, 403);
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({ error: 'Expected JSON.' }, 415);
    let body;
    try { body = await readBody(request, 1024); } catch { return json({ error: 'Invalid admin request.' }, 400); }
    if (body?.action === 'signout') return json({ active: false }, 200, { 'set-cookie': clearAdminSession() });
    if (body?.action === 'unlock') {
      if (!key || key.length < 24 || !authorized(request, key, 'x-a2z-key')) return json({ error: 'Administrator key rejected.' }, 401);
      return json({ active: true }, 200, { 'set-cookie': newAdminSession(key) });
    }
    if (body?.action !== 'redeem' || !key || key.length < 24) return json({ error: 'Invalid admin request.' }, 400);
    try {
      const admins = slackAdmins(await loadDirectory({ env, openStore }), env);
      const session = await redeemAdminLink(await openStore(), key, body.token, admins);
      if (session) return json({ active: true }, 200, { 'set-cookie': session });
      return json({ error: 'This link expired or was already used. Ask JARVIS for a new admin link in Slack.' }, 403);
    } catch {
      return json({ error: 'Admin sign-in is temporarily unavailable.' }, 503);
    }
  };
}
export default createAdminSessionHandler();
export const config = { path: '/api/admin-session' };
