import { verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { json } from './lib/http.mjs';
import { origin, signDashboardLaunch, signFrameLaunch, digest, nonce } from './lib/voice/state.mjs';

export default async (request, { env = process.env, openStore } = {}) => {
  if (request.method !== 'POST') return json({ error: 'POST required' }, 405, { Allow: 'POST' });
  if (request.headers.get('origin') !== new URL(request.url).origin) return json({ error: 'Origin rejected.' }, 403);
  const identity = await verifiedDashboardAccess(request, env, openStore);
  if (!identity) return json({ error: 'Dashboard sign-in required.' }, 401);
  if (env.VOICE_ENABLED !== '1') return json({ error: 'Call Jose is disabled.' }, 503);
  try {
    const target = origin(env);
    if (target === new URL(request.url).origin) return json({ local: true });
    if (!target.startsWith('https:') || env.DASHBOARD_KEY?.length < 16 || !env.DASHBOARD_KEY) throw new Error('Voice configuration');
    const issuedAt = Date.now();
    const { userId, companyId, activeLocation, limited, slackUserId, donut } = identity;
    const who = userId ? { ghl: { userId, companyId, activeLocation, ...(limited && { limited }) } }
      : { dashboard: { slackUserId, donut: Boolean(donut) } };
    const payload = Buffer.from(JSON.stringify({ ...who, origin: target, issuedAt, expires: issuedAt + 120000, id: digest(nonce()) })).toString('base64url');
    const launch = payload + '.' + (userId ? signFrameLaunch(env, payload) : signDashboardLaunch(env, payload, Boolean(donut))).toString('base64url');
    return json({ url: target + '/voice.html#launch=' + launch });
  } catch {
    return json({ error: 'Call Jose needs the configured Tailscale HTTPS origin.' }, 503);
  }
};
export const config = { path: '/api/voice-link' };
