import { verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { json } from './lib/http.mjs';
import { report } from './lib/report.mjs';
import { evaluate, loadSettings } from './lib/alerts.mjs';
import { emailMetrics } from './lib/email-mcp.mjs';

export default async (request, { env = process.env, openStore, alertSettingsStore } = {}) => {
  if (request.method !== 'GET') return json({ error: 'GET required' }, 405, { Allow: 'GET' });
  const access = (await verifiedDashboardAccess(request, env, openStore));
  if (!access && env.DATA_MODE !== 'sample') {
    return json({ error: 'Dashboard key required' }, 401);
  }
  try {
    const result = await report(Object.fromEntries(new URL(request.url).searchParams), env);
    // Triggered alerts ride along so the page needs one request per refresh. Sources are already cached, so this adds no upstream reads.
    // Email KPIs from the A2Z Email app for the same range. null when unavailable.
    const [alerts, email] = await Promise.all([
      loadSettings(alertSettingsStore).then(settings => evaluate(settings, { env })).then(r => r.alerts).catch(() => null),
      emailMetrics(result.range || null, { env }).catch(() => null),
    ]);
    return json({ ...result, email, access: { mailbox: access?.mailbox ?? true, admin: access?.admin ?? false }, alerts: alerts && alerts.map(({ id, metric, district, message, severity }) => ({ id, metric, district, message, severity })) });
  } catch (error) {
    return error instanceof RangeError ? json({ error: error.message }, 400) : json({ error: 'Report unavailable' }, 500);
  }
};
export const config = { path: '/api/metrics' };
