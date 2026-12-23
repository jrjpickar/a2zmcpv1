import { json } from './lib/http.mjs';
import { accessDirectory } from './lib/dashboard-auth.mjs';
import { coreEnabled, coreSql, readOnly } from './lib/core-store.mjs';
import { reportReadiness } from './lib/report.mjs';
import { origin } from './lib/voice/state.mjs';
import { reasoningProviders } from './lib/voice/providers.mjs';

let probe = null;
let last = null;

async function dependencies(env, openStore) {
  if (env.REQUIRE_SHARED_MEMORY === '1' && !(env.SUPABASE_URL && (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY))) return false;
  if (env.VOICE_ENABLED === '1') {
    try { if (!origin(env).startsWith('https:') || !reasoningProviders(env).length) return false; }
    catch { return false; }
  }
  await accessDirectory(env, openStore);
  if (coreEnabled(env)) await readOnly(await coreSql(env), tx => tx`select 1`);
  return true;
}

// Readiness polls use cached probes so a monitoring burst cannot overload upstream providers.
export function readiness(env = process.env, openStore) {
  if (env.DATA_MODE === 'sample') return { ready: Boolean(env.MCP_KEY?.length >= 16), report: { ready: true, ageMs: 0 }, dependencies: true };
  if (!probe && (!last || last.env !== env || Date.now() - last.at >= 10000)) {
    probe = dependencies(env, openStore).then(ready => { last = { env, ready, at: Date.now() }; }, () => { last = { env, ready: false, at: Date.now() }; }).finally(() => { probe = null; });
  }
  const report = env.A2Z_STORE_DIR ? reportReadiness(env) : { ready: true, ageMs: null };
  const connected = last?.env === env && last.ready && Date.now() - last.at < 30000;
  return { ready: Boolean(env.MCP_KEY?.length >= 16 && connected && report.ready), report, dependencies: Boolean(connected), checking: Boolean(probe) };
}

export default async (request, { env = process.env, openStore } = {}) => {
  if (!['GET', 'HEAD'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, HEAD' });
  let state = readiness(env, openStore);
  if (probe && !state.ready) { await probe; state = readiness(env, openStore); }
  const { ready } = state;
  const status = ready ? 200 : 503;
  return request.method === 'HEAD' ? new Response(null, { status }) : json({ status: ready ? 'ready' : 'unavailable' }, status);
};
export const config = { path: '/ready' };
