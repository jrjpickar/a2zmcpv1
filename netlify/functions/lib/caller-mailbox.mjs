// Which mailbox an MCP caller may open through the shared Inbox tokens (MCP_MAIL_TOKEN, MCP_MAIL_DRAFT_TOKEN, EMAIL_MCP_API_KEY).
// Shared keys (MCP_KEY, DONUT_KEY) and service tokens with no person keep the default mailbox, as before.
// A person (admin-made a2z_ key, or an MCP_TOKENS entry that names a ghlUserId) gets only their own mailbox:
// the email of their GHL user. If it cannot be found the call is refused. It never falls back to the default mailbox.
// The dashboard, the agents and Call Jose use the same rule through signInMailbox() below.
import { createHash } from 'node:crypto';
import { ExposedError } from './http.mjs';
import { accountsFor } from './ops-read.mjs';

const SHARED = new Set(['admin-key', 'owner-key']);

export const isPersonCaller = ({ user, person, caller } = {}) =>
  !SHARED.has(user?.id) && Boolean(person || user?.ghlUserId || String(caller || '').startsWith('key:'));

const MISSING = {
  not_configured: 'Your mailbox cannot be looked up on this server (GHL_PIT_TOKEN is not set). Nothing was read.',
  not_found: 'Your HighLevel user has no email, so your mailbox cannot be found. Nothing was read.',
  denied: 'HighLevel refused the user lookup. Ask an admin to give the GHL_PIT_TOKEN private integration the users.readonly scope. Nothing was read.',
  unavailable: 'Your mailbox address could not be looked up right now. Try again shortly. Nothing was read.',
};

// null = the default mailbox (shared callers only). A string = the person's own mailbox address, lower case.
export async function callerMailbox(ctx, { lookup = accountsFor } = {}) {
  if (!isPersonCaller(ctx)) return null;
  if (!ctx.user?.ghlUserId) throw new ExposedError('Your sign-in is not linked to a HighLevel user, so your mailbox cannot be found. Nothing was read.');
  const email = (await lookup(ctx.user, ctx.env, { fetchImpl: ctx.fetchImpl }))?.email;
  const address = typeof email?.address === 'string' ? email.address.trim().toLowerCase() : '';
  // lookup 'ok' with no address: the GHL user exists but has no usable email.
  if (!address) throw new ExposedError(MISSING[email?.lookup === 'ok' ? 'not_found' : email?.lookup] || MISSING.unavailable);
  return address;
}

// The person behind a dashboard sign-in, or null for a service key (DASHBOARD_KEY, DONUT_KEY) that names no one.
// access comes from the verified session only. Nothing here reads the request, the prompt or a model reply.
function personOf(access, directory) {
  if (access?.userId) return { id: access.userId, ghlUserId: access.userId };
  if (!access?.slackUserId) return null;
  const ghlUserId = directory?.userBySlack(access.slackUserId)?.ghlUserId || null;
  return { id: ghlUserId || 'slack:' + access.slackUserId, ghlUserId };
}

// null = the shared mailbox (service keys only). A string = the signed-in person's own mailbox. Anything else throws ExposedError.
export async function signInMailbox(access, env, { directory, fetchImpl = fetch, lookup } = {}) {
  if (!access?.mailbox) throw new ExposedError('Mailbox access is not enabled for this sign-in.');
  const person = personOf(access, directory);
  if (!person) return null;
  // The address always comes from the HighLevel users API, by user ID. The page context also names an address, but it has no tamper check.
  return callerMailbox({ user: { id: person.id, ghlUserId: person.ghlUserId }, person: person.id, env, fetchImpl }, lookup ? { lookup } : {});
}

// Who saved mail text belongs to. person: a stable hash, or null for a service key. mailbox: may this sign-in see mail at all.
export function mailScope(access, directory) {
  const person = personOf(access, directory);
  return { person: person ? createHash('sha256').update('mail-person:' + person.id).digest('hex').slice(0, 32) : null, mailbox: Boolean(access?.mailbox) };
}

// The Inbox and the email app must say which mailbox answered. A reply for any other mailbox is refused.
export function assertMailbox(expected, answered) {
  if (expected && String(answered || '').trim().toLowerCase() !== expected) {
    throw new ExposedError('The mailbox service did not confirm your mailbox, so nothing is shown. Ask an admin to update the A2Z Email Inbox.');
  }
}
