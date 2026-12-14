import { dashboardAccess } from './lib/dashboard-auth.mjs';
import { json } from './lib/http.mjs';
import { diagnostics } from './lib/report.mjs';
import { alertStore, lastRun, loadSettings, schedulerStatus } from './lib/alerts.mjs';

// GET /api/diagnostics[?fresh=1]. Needs the dashboard key. Shows status, timing and record counts, never secret values.
export default async (request, { env = process.env, store = alertStore(), fetchImpl = fetch, historyStore } = {}) => {
  if (request.method !== 'GET') return json({ error: 'GET required' }, 405, { Allow: 'GET' });
  const access = dashboardAccess(request, env);
  if (!access) return json({ error: 'Dashboard key required' }, 401);
  if (!access.admin) return json({ error: 'Administrator access required' }, 403);
  try {
    const fresh = new URL(request.url).searchParams.get('fresh') === '1';
    const result = await diagnostics({ env, fresh, fetchImpl, historyStore });
    const t0 = Date.now();
    let blobs, settings = null, run = null;
    try {
      settings = await loadSettings(store);
      run = await lastRun(store);
      blobs = { status: 'ok', detail: 'Settings store reachable', ms: Date.now() - t0 };
    } catch { blobs = { status: 'error', detail: 'Netlify Blobs unreachable', ms: Date.now() - t0 }; }
    const { rulesEnabled: rules, ...scheduler } = schedulerStatus({ settings, run });
    result.checks.push(
      { id: 'blobs', group: 'Services', label: 'Netlify Blobs (alert settings)', ...blobs, checkedAt: new Date().toISOString() },
      { id: 'alerts', group: 'Services', label: 'Alert scheduler (every 15 min)', ...scheduler, checkedAt: run?.at || null,
        records: { rulesEnabled: rules, webhook: settings?.webhookUrl ? new URL(settings.webhookUrl).host : null, cooldownMinutes: settings?.cooldownMinutes ?? null } },
    );
    return json(result);
  } catch (error) {
    console.error('Diagnostics failed', error);
    return json({ error: 'Diagnostics unavailable' }, 500);
  }
};
export const config = { path: '/api/diagnostics' };
