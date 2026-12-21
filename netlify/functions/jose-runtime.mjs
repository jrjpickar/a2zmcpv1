import { verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { enqueueRelay, readRelayStatus } from './lib/jose-relay.mjs';
import { json } from './lib/http.mjs';

export default async function handler(request, { env = process.env, openStore, fetchImpl = fetch } = {}) {
  if (!(await verifiedDashboardAccess(request, env, openStore))?.admin) return json({ error: 'Admin access required' }, 403);
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405);
  const origin = request.headers.get('origin');
  if (request.method === 'POST' && origin && origin !== new URL(request.url).origin) {
    return json({ error: 'Origin rejected' }, 403);
  }
  if (env.JOSE_RELAY === 'supabase' || (!env.JOSE_RELAY && !env.JOSE_RUNTIME_URL &&
    env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.JOSE_TOKEN)) {
    try {
      if (request.method === 'GET') {
        const status = await readRelayStatus(env, fetchImpl);
        return status ? json(status) : json({ error: 'Waiting for JOSE worker' }, 503);
      }
      const body = await request.text();
      if (Buffer.byteLength(body) > 16000) return json({ error: 'Payload too large' }, 413);
      let input;
      try { input = JSON.parse(body); }
      catch { return json({ error: 'Invalid JSON' }, 400); }
      const { code, id } = await enqueueRelay(input, env, fetchImpl);
      if (code === 202) return json({ accepted: true, id }, code);
      return json({ error: code === 409 ? 'A JOSE command is already pending' : 'Waiting for JOSE worker' }, code);
    } catch { return json({ error: 'JOSE relay unavailable' }, 502); }
  }
  if (!env.JOSE_RUNTIME_URL || (env.JOSE_TOKEN || '').length < 32) {
    return json({ error: 'JOSE runtime is not configured' }, 503);
  }
  try {
    const url = new URL(env.JOSE_RUNTIME_URL);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/jose' ||
      url.search || url.hash) return json({ error: 'Invalid JOSE runtime URL' }, 503);
    const headers = { authorization: 'Bearer ' + env.JOSE_TOKEN, 'content-type': 'application/json' };
    if (env.JOSE_ACCESS_CLIENT_ID && env.JOSE_ACCESS_CLIENT_SECRET) {
      headers['CF-Access-Client-Id'] = env.JOSE_ACCESS_CLIENT_ID;
      headers['CF-Access-Client-Secret'] = env.JOSE_ACCESS_CLIENT_SECRET;
    }
    const body = request.method === 'POST' ? await request.text() : undefined;
    if (body && Buffer.byteLength(body) > 16000) return json({ error: 'Payload too large' }, 413);
    const upstream = await fetchImpl(url, { method: request.method, headers, body,
      redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (upstream.status >= 500 || [401, 403].includes(upstream.status)) {
      await upstream.body?.cancel();
      return json({ error: 'JOSE runtime unavailable' }, 502);
    }
    return json(await upstream.json(), upstream.status);
  } catch { return json({ error: 'JOSE runtime unavailable' }, 502); }
}

export const config = { path: '/api/jose-runtime' };
