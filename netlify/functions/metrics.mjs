import { accessDirectory, isOwner, opensAdminMenu, verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { signInMailbox } from './lib/caller-mailbox.mjs';
import { ExposedError, json } from './lib/http.mjs';
import { report } from './lib/report.mjs';
import { evaluate, loadSettings } from './lib/alerts.mjs';
import { emailMetrics } from './lib/email-mcp.mjs';

export default async (request, { env = process.env, openStore, alertSettingsStore, fetchImpl = fetch } = {}) => {
  if (request.method !== 'GET') return json({ error: 'GET required' }, 405, { Allow: 'GET' });
  const access = (await verifiedDashboardAccess(request, env, openStore));
  if (!access && env.DATA_MODE !== 'sample') {
    return json({ error: 'Dashboard key required' }, 401);
  }
  try {
    const result = await report(Object.fromEntries(new URL(request.url).searchParams), env);
    // Triggered alerts ride along so the page needs one request per refresh. Sources are already cached, so this adds no upstream reads.
    // Email KPIs from the A2Z Email app for the same range, for this person's own mailbox. null when unavailable or not allowed.
    let emailNote = null;
    const ownEmail = async () => {
      if (!access?.mailbox || !env.EMAIL_MCP_API_KEY?.trim()) return null;
      const mailbox = await signInMailbox(access, env, { directory: access.slackUserId ? await accessDirectory(env, openStore) : null, fetchImpl });
      return emailMetrics(result.range || null, { env, mailbox, fetchImpl });
    };
    const [alerts, email] = await Promise.all([
      loadSettings(alertSettingsStore).then(settings => evaluate(settings, { env })).then(r => r.alerts).catch(() => null),
      ownEmail().catch(error => { if (error instanceof ExposedError || error.mailError) emailNote = error.message; return null; }),
    ]);
    return json({ ...result, email, ...(emailNote ? { emailNote } : {}), access: { mailbox: access?.mailbox ?? true, admin: access?.admin ?? false, owner: isOwner(access, env),
      // menu: may open the admin menu. menuPrivate: an owner is set, so nobody else can.
      menu: access ? await opensAdminMenu(request, access, env, openStore) : true, menuPrivate: Boolean(env.A2Z_OWNER_GHL_USER_ID?.trim()) }, alerts: alerts && alerts.map(({ id, metric, district, message, severity }) => ({ id, metric, district, message, severity })) });
  } catch (error) {
    return error instanceof RangeError ? json({ error: error.message }, 400) : json({ error: 'Report unavailable' }, 500);
  }
};
export const config = { path: '/api/metrics' };
