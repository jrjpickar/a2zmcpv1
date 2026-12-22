import { accessDirectory, createMarketplaceSession, decryptHighLevelContext, marketplaceCookie, marketplaceIdentity, verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { json } from './lib/http.mjs';

export default async (request, { env = process.env, openStore } = {}) => {
  // The page asks once whether the browser kept the session cookie inside the frame.
  if (request.method === 'GET') {
    const access = request.headers.get('x-a2z-session') === 'cookie' ? await verifiedDashboardAccess(request, env, openStore) : null;
    return access ? json({ ok: true }) : json({ error: 'No HighLevel session cookie.' }, 401);
  }
  if (request.method !== 'POST') return json({ error: 'GET or POST required' }, 405, { Allow: 'GET, POST' });
  if (!env.GHL_APP_SHARED_SECRET || (env.GHL_SESSION_SECRET?.length || 0) < 32 ||
      !env.GHL_MARKETPLACE_COMPANY_ID || !env.GHL_LOCATION_ID) {
    return json({ error: 'HighLevel Marketplace sign-in is not configured.' }, 503);
  }
  if (request.headers.get('origin') !== new URL(request.url).origin) return json({ error: 'HighLevel access denied.' }, 403);
  try {
    const body = await request.text();
    if (body.length > 14000) return json({ error: 'HighLevel access denied.' }, 403);
    const { encryptedData } = JSON.parse(body);
    if (typeof encryptedData !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encryptedData)) throw new Error();
    const context = decryptHighLevelContext(encryptedData, env.GHL_APP_SHARED_SECRET);
    const identity = marketplaceIdentity(context, env, await accessDirectory(env, openStore));
    if (!identity) throw new Error();
    const session = createMarketplaceSession(identity, env);
    return json(session, 200, { 'Set-Cookie': marketplaceCookie(session.token) });
  } catch {
    return json({ error: 'HighLevel access denied.' }, 403);
  }
};

export const config = { path: '/api/highlevel/session', rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
