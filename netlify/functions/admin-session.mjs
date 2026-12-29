import { authorized, json } from './lib/http.mjs';
import { readBody } from './lib/jarvis-http.mjs';
import { adminOrigin, clearAdminSession, newAdminSession, redeemAdminLink } from './lib/admin-session.mjs';
import { adminCookies, donutKey, marketplaceIdentity, ownerSigningKey, slackSigningKey, verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { clearPersonSession, hasPersonCookie, isPersonKey, signInWithKey } from './lib/person-session.mjs';
import { loadDirectory, slackAdmins } from './lib/users.mjs';
import { guessingBlocked, wrongKey } from './lib/auth-limit.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';

// One device holds one sign-in: a new one ends the other kind.
function withCookies(body, status, ...cookies) {
  const response = json(body, status);
  for (const cookie of cookies) response.headers.append('set-cookie', cookie);
  return response;
}

export function createAdminSessionHandler({ env = process.env, openStore = () => openJarvisStore(env) } = {}) {
  // The session in the cookie, if its person may still sign in. Throws when the user directory cannot be read.
  async function current(request) {
    const { adminCookie, ownerCookie } = adminCookies(request, env);
    const identity = adminCookie || ownerCookie;
    if (!identity) return null;
    if (identity.slackUserId) {
      const directory = await loadDirectory({ env, openStore, strict: true });
      if (!slackAdmins(directory, env).includes(identity.slackUserId) || (directory.userBySlack(identity.slackUserId)?.accessRevokedAt || 0) > identity.issuedAt) return null;
    }
    return { ...identity, owner: !adminCookie };
  }
  return async request => {
    const key = env.DASHBOARD_KEY;
    const origin = new URL(request.url).origin;
    const ownerKey = ownerSigningKey(env);
    if (request.method === 'GET') {
      try {
        const identity = await current(request);
        if (!identity && hasPersonCookie(request)) {
          const person = await verifiedDashboardAccess(request, env, openStore);
          if (person?.personal) return json({ active: true, remembered: true, personal: true });
        }
        return json({ active: Boolean(identity), remembered: identity?.remembered === true });
      }
      catch { return json({ active: false }, 503); }
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    if (request.headers.get('origin') !== origin) return json({ error: 'Origin rejected.' }, 403);
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return json({ error: 'Expected JSON.' }, 415);
    let body;
    try { body = await readBody(request, 1024); } catch { return json({ error: 'Invalid admin request.' }, 400); }
    if (body?.action === 'signout') return withCookies({ active: false }, 200, clearAdminSession(), clearPersonSession());
    // Your own a2z_ key works on every address this app is served from.
    if (body?.action === 'unlock' && isPersonKey(request.headers.get('x-a2z-key'))) {
      if (guessingBlocked(request)) return json({ error: 'Too many tries. Wait a minute, then try again.' }, 429, { 'Retry-After': '60' });
      const supplied = request.headers.get('x-a2z-key');
      const result = await signInWithKey(supplied, { env, openStore, remember: body.remember === true, identify: marketplaceIdentity });
      if (result.error) {
        if (result.status === 401) wrongKey(request, supplied);
        return json({ error: result.error }, result.status);
      }
      return withCookies({ active: true, personal: true }, 200, result.cookie, clearAdminSession());
    }
    if (origin !== adminOrigin(env)) return json({ error: 'Origin rejected.' }, 403);
    // "Stay signed in" for someone who is signed in now, for example from a Slack admin link.
    if (body?.action === 'remember') {
      try {
        const identity = await current(request);
        if (!identity) return json({ error: 'Sign in again first.' }, 401);
        return json({ active: true, remembered: true }, 200, { 'set-cookie': newAdminSession(identity.owner ? ownerKey : identity.slackUserId ? slackSigningKey(env) : key, identity.slackUserId, true) });
      } catch { return json({ error: 'Admin sign-in is temporarily unavailable.' }, 503); }
    }
    if (body?.action === 'unlock') {
      const remember = body.remember === true;
      if (guessingBlocked(request)) return json({ error: 'Too many wrong keys. Try again in a minute.' }, 429, { 'Retry-After': '60' });
      if (ownerKey && authorized(request, donutKey(env), 'x-a2z-key')) return withCookies({ active: true }, 200, newAdminSession(ownerKey, undefined, remember), clearPersonSession());
      if (!key || key.length < 24 || !authorized(request, key, 'x-a2z-key')) {
        wrongKey(request, request.headers.get('x-a2z-key'));
        return json({ error: 'Administrator key rejected.' }, 401);
      }
      return withCookies({ active: true }, 200, newAdminSession(key, undefined, remember), clearPersonSession());
    }
    if (body?.action !== 'redeem' || !key || key.length < 24) return json({ error: 'Invalid admin request.' }, 400);
    try {
      const directory = await loadDirectory({ env, openStore, strict: true });
      const admins = slackAdmins(directory, env);
      // A Slack admin link for the owner (the directory person whose HighLevel ID is the configured Desk operator) signs in as the owner,
      // so Call Jose works from that admin view. Everyone else keeps the dashboard-key session.
      const operator = env.ESTIMATING_DASHBOARD_USER_ID?.trim(), owner = env.A2Z_OWNER_GHL_USER_ID?.trim();
      const isOwner = slackId => Boolean(ownerKey && owner && owner === operator && directory.userBySlack(slackId)?.ghlUserId === owner);
      const slackKey = slackSigningKey(env);
      if (!slackKey) return json({ error: 'Slack sign-in is not configured.' }, 503);
      const session = await redeemAdminLink(await openStore(), key, body.token, admins, slackId => (isOwner(slackId) ? ownerKey : slackKey), directory);
      if (session) return withCookies({ active: true }, 200, session, clearPersonSession());
      return json({ error: 'This link expired or was already used. Ask JARVIS for a new admin link in Slack.' }, 403);
    } catch {
      return json({ error: 'Admin sign-in is temporarily unavailable.' }, 503);
    }
  };
}
export default createAdminSessionHandler();
export const config = { path: '/api/admin-session' };
