import { authorized, json } from './lib/http.mjs';
import { readBody } from './lib/jarvis-http.mjs';
import { adminOrigin, adminSessionAuthorized, clearAdminSession, newAdminSession, redeemAdminLink } from './lib/admin-session.mjs';
import { donutKey, ownerSigningKey } from './lib/dashboard-auth.mjs';
import { loadDirectory, slackAdmins } from './lib/users.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';

export function createAdminSessionHandler({ env = process.env, openStore = () => openJarvisStore(env) } = {}) {
  return async request => {
    const key = env.DASHBOARD_KEY;
    const origin = new URL(request.url).origin;
    const ownerKey = ownerSigningKey(env);
    if (request.method === 'GET') return json({ active: Boolean((key?.length >= 24 && adminSessionAuthorized(request, key)) || (ownerKey && adminSessionAuthorized(request, ownerKey))) });
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    if (origin !== adminOrigin(env) || request.headers.get('origin') !== origin) return json({ error: 'Origin rejected.' }, 403);
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({ error: 'Expected JSON.' }, 415);
    let body;
    try { body = await readBody(request, 1024); } catch { return json({ error: 'Invalid admin request.' }, 400); }
    if (body?.action === 'signout') return json({ active: false }, 200, { 'set-cookie': clearAdminSession() });
    if (body?.action === 'unlock') {
      if (ownerKey && authorized(request, donutKey(env), 'x-a2z-key')) return json({ active: true }, 200, { 'set-cookie': newAdminSession(ownerKey) });
      if (!key || key.length < 24 || !authorized(request, key, 'x-a2z-key')) return json({ error: 'Administrator key rejected.' }, 401);
      return json({ active: true }, 200, { 'set-cookie': newAdminSession(key) });
    }
    if (body?.action !== 'redeem' || !key || key.length < 24) return json({ error: 'Invalid admin request.' }, 400);
    try {
      const directory = await loadDirectory({ env, openStore });
      const admins = slackAdmins(directory, env);
      // A Slack admin link for the owner (the directory person whose HighLevel ID is the configured Desk operator) signs in as the owner,
      // so Call Jose works from that admin view. Everyone else keeps the dashboard-key session.
      const operator = env.ESTIMATING_DASHBOARD_USER_ID?.trim();
      const isOwner = slackId => Boolean(ownerKey && operator && directory.userBySlack(slackId)?.ghlUserId === operator);
      const session = await redeemAdminLink(await openStore(), key, body.token, admins, slackId => (isOwner(slackId) ? ownerKey : key));
      if (session) return json({ active: true }, 200, { 'set-cookie': session });
      return json({ error: 'This link expired or was already used. Ask JARVIS for a new admin link in Slack.' }, 403);
    } catch {
      return json({ error: 'Admin sign-in is temporarily unavailable.' }, 503);
    }
  };
}
export default createAdminSessionHandler();
export const config = { path: '/api/admin-session' };
