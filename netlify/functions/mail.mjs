import { accessDirectory, verifiedDashboardAccess } from './lib/dashboard-auth.mjs';
import { ExposedError, json } from './lib/http.mjs';
import { signInMailbox } from './lib/caller-mailbox.mjs';
import { mailCounts, mailFeed } from './lib/mail-feed.mjs';

const counters = ['unreadIncoming', 'bidInvitations', 'urgentUnread', 'awaitingReply', 'unreadInvoiceMail'];
const sample = { unreadIncoming: 6, bidInvitations: 2, urgentUnread: 1, awaitingReply: 5, unreadInvoiceMail: 2 };

// A message that is safe to show: no mailbox for this person, or the Inbox refused it.
const plain = error => (error instanceof ExposedError || error.mailError ? error.message : null);

export default async (request, { env = process.env, openStore, fetchImpl = fetch } = {}) => {
  if (request.method !== 'GET') return json({ error: 'GET required' }, 405, { Allow: 'GET' });
  const queues = new URL(request.url).searchParams.get('view') === 'command-center';
  if (env.DATA_MODE === 'sample') {
    if (queues) return json({ status: 'ok', queues: {
      bids: [{ subject: 'Bid invitation: Harbor Plaza', from: 'Estimating', due: '2026-11-20' }],
      urgent: [], unanswered: [], invoices: [],
    }, recent: [] });
    return json({ status: 'ok', stats: sample, asOf: new Date().toISOString() });
  }
  const access = (await verifiedDashboardAccess(request, env, openStore));
  if (!access) {
    return json({ error: 'Dashboard key required' }, 401);
  }

  if (!access.mailbox) return json({ error: 'Mailbox access denied' }, 403);
  const directoryFor = who => (who.slackUserId ? accessDirectory(env, openStore) : null);
  if (queues) {
    const token = env.MCP_MAIL_TOKEN?.trim();
    if (!token) return json({ error: 'Set MCP_MAIL_TOKEN in Netlify Functions to load Command Center queues.' }, 503);
    try {
      const mailbox = await signInMailbox(access, env, { directory: await directoryFor(access), fetchImpl });
      return json({ status: 'ok', ...await mailFeed('command-center', { token, mailbox, fetchImpl }) });
    } catch (error) { return json({ error: plain(error) || 'Command Center queues are unavailable.' }, 502); }
  }
  const token = env.MCP_COMMAND_CENTER_TOKEN?.trim();
  if (!token) return json({ status: 'setup' });
  try {
    const mailbox = await signInMailbox(access, env, { directory: await directoryFor(access), fetchImpl });
    const { stats, asOf, arrivalSequence } = await mailCounts({ token, mailbox, fetchImpl });
    if (!counters.every(field => Number.isSafeInteger(stats?.[field]) && stats[field] >= 0) ||
        typeof asOf !== 'string' || !Number.isFinite(Date.parse(asOf))) {
      return json({ status: 'unavailable' }, 502);
    }
    return json({ status: 'ok', stats: Object.fromEntries(counters.map(field => [field, stats[field]])), asOf,
      arrivalSequence: Number.isSafeInteger(arrivalSequence) && arrivalSequence >= 0 ? arrivalSequence : null });
  } catch (error) {
    const message = plain(error);
    // blocked: this person has no mailbox to show. The page drops any counts it held and shows the reason.
    if (message) return json({ status: 'blocked', error: message });
    return json({ status: 'unavailable' }, 502);
  }
};
export const config = { path: '/api/mail' };
