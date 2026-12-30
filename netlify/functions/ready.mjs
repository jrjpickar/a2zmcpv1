import { json } from './lib/http.mjs';
import { sharedStoreRequired, sharedStoreConfigured } from './lib/jarvis-store.mjs';
import { accessDirectory } from './lib/dashboard-auth.mjs';
import { coreEnabled, coreSql, readOnly } from './lib/core-store.mjs';
import { reportReadiness } from './lib/report.mjs';
import { origin } from './lib/voice/state.mjs';
import { reasoningProviders } from './lib/voice/providers.mjs';

const probes = new WeakMap();
const PROBE_MAX_MS = 10000;

function probeState(env, openStore) {
  let stores = probes.get(env);
  if (!stores) { stores = new Map(); probes.set(env, stores); }
  let state = stores.get(openStore);
  if (!state) { state = { last: null, pending: null, started: 0, outstanding: 0 }; stores.set(openStore, state); }
  return state;
}

async function dependencies(env, openStore) {
  if (sharedStoreRequired(env) && !sharedStoreConfigured(env)) return false;
  if (env.VOICE_ENABLED === '1') {
    try { if (!origin(env).startsWith('https:') || !reasoningProviders(env).length) return false; }
    catch { return false; }
  }
  // Together, not one after the other: the first check after a quiet spell opens new connections.
  await Promise.all([accessDirectory(env, openStore), coreEnabled(env) && coreSql(env).then(sql => readOnly(sql, tx => tx`select 1`))]);
  return true;
}

// Readiness polls use cached probes so a monitoring burst cannot overload upstream providers.
export function readiness(env = process.env, openStore) {
  if (env.DATA_MODE === 'sample') return { ready: Boolean(env.MCP_KEY?.length >= 16), report: { ready: true, ageMs: 0 }, dependencies: true };
  const state = probeState(env, openStore);
  const now = Date.now();
  if (state.pending && now - state.started >= PROBE_MAX_MS) {
    state.pending = null;
    state.last = null;
  }
  if (!state.pending && state.outstanding < 2 && (!state.last || now - state.last.at >= 10000)) {
    state.started = now;
    state.outstanding++;
    const finish = ready => {
      if (state.pending === pending) state.last = Date.now() - now < PROBE_MAX_MS ? { ready, at: Date.now() } : null;
    };
    const pending = dependencies(env, openStore).then(finish, () => finish(false)).finally(() => {
      state.outstanding--;
      if (state.pending === pending) state.pending = null;
    });
    state.pending = pending;
  }
  const report = env.A2Z_STORE_DIR ? reportReadiness(env) : { ready: true, ageMs: null };
  const connected = state.last?.ready && Date.now() - state.last.at < 30000;
  return { ready: Boolean(env.MCP_KEY?.length >= 16 && connected && report.ready), report, dependencies: Boolean(connected), checking: Boolean(state.pending) };
}

export async function checkedReadiness(env = process.env, openStore) {
  let state = readiness(env, openStore);
  if (state.checking && !state.ready) {
    // A stalled dependency must not hold the readiness endpoint open indefinitely.
    const configured = Number(env.READINESS_WAIT_MS);
    const waitMs = Number.isInteger(configured) && configured > 0 ? Math.min(configured, 10000) : 8000; // a cold check can take over 3 seconds
    let timer;
    try {
      await Promise.race([probeState(env, openStore).pending, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
    } finally { clearTimeout(timer); }
    state = readiness(env, openStore);
  }
  return state;
}

export default async (request, { env = process.env, openStore } = {}) => {
  if (!['GET', 'HEAD'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, HEAD' });
  const state = await checkedReadiness(env, openStore);
  const { ready } = state;
  const status = ready ? 200 : 503;
  return request.method === 'HEAD' ? new Response(null, { status }) : json({ status: ready ? 'ready' : 'unavailable' }, status);
};
export const config = { path: '/ready' };
