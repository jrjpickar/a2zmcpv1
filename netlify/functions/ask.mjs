import { withBackupKeys } from './lib/groq-vault.mjs';
import { voice } from './voice.mjs';
import { verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { json } from './lib/http.mjs';
import { report } from './lib/report.mjs';
import { ask } from './lib/groq.mjs';
import { evaluate, loadSettings } from './lib/alerts.mjs';
import { modelLogger } from './lib/model-log.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';

// POST /api/ask { question?, preset? }. No question returns the HQ overview. Needs the dashboard key: every call can spend Groq tokens.
export default async (request, context = {}) => {
  if (request.headers.has('x-a2z-voice')) return voice(request, context, true);
  const { env = process.env, fetchImpl = fetch, store, alertSettingsStore = store } = context;
  if (request.method !== 'POST') return json({ error: 'POST required' }, 405, { Allow: 'POST' });
  const access = (await verifiedDashboardAccess(request, env, context.openStore));
  if (!access) return json({ error: 'Dashboard key required' }, 401);
  // A browser names the page that sent a write. Another site's page is refused. A script sends no Origin and needs the key.
  const origin = request.headers.get('origin');
  if (request.method !== 'GET' && origin && origin !== new URL(request.url).origin) return json({ error: 'Origin rejected.' }, 403);
  try {
    const text = await request.text();
    if (text.length > 4000) return json({ error: 'Payload too large' }, 413);
    const body = JSON.parse(text || '{}');
    const result = await report({ preset: body.preset || 'mtd' }, env);
    const alerts = await loadSettings(alertSettingsStore).then(s => evaluate(s, { env })).then(r => r.alerts).catch(() => []);
    const log = modelLogger({ openStore: context.openStore || (() => openJarvisStore(env)) });
    const ai = await ask({ question: body.question, result, alerts, env, fetchImpl: log.wrap(withBackupKeys(fetchImpl, { env, openStore: context.openStore })) });
    const flushed = log.flush(5000);
    if (typeof context.waitUntil === 'function') context.waitUntil(flushed);
    if (!ai.configured) return json({ configured: false, answer: null, signals: result.signals, note: 'GROQ_API_KEY is not set. Showing rule-based signals.' });
    return json({ ...ai, signals: result.signals });
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return json({ error: error.message }, 400);
    return json({ error: error.status ? error.message : 'Ask unavailable' }, error.status || 500);
  }
};
export const config = { path: '/api/ask' };
