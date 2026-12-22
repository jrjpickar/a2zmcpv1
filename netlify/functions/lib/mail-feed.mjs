import { assertMailbox } from './caller-mailbox.mjs';
import { readJson } from './http.mjs';

export const commandCenterUrl = 'https://a2zemails.netlify.app/api/mcp/command-center';

const base = new URL('/api/mcp/mail/', commandCenterUrl);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// The Inbox will not open this person's mailbox. Said in plain words. The shared mailbox is never tried instead.
const refusal = status => Object.assign(new Error(status === 409
  ? 'Your mailbox password is not saved in the Inbox Team access. Ask an admin to save it. Nothing was read.'
  : 'Your mailbox is not active in the Inbox Team access. Ask an admin to activate it. Nothing was read.'), { mailError: true });

// Unread and queue counts for one mailbox (null = the shared mailbox).
export async function mailCounts({ token, url = commandCenterUrl, mailbox = null, fetchImpl = fetch, timeoutMs = 9000 }) {
  try {
    return await readJson(url, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', ...(mailbox ? { 'X-A2Z-Mailbox': mailbox } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    }, { fetchImpl, check: response => assertMailbox(mailbox, response.headers.get('x-a2z-mailbox')) });
  } catch (error) {
    const status = mailbox && /^Upstream HTTP (403|409)$/.exec(error.message)?.[1];
    throw status ? refusal(Number(status)) : error;
  }
}

// mailbox (optional): the signed-in person's own address. The Inbox opens that mailbox only, and echoes it in X-A2Z-Mailbox.
export async function mailFeed(action, { token, query, draft, mailbox = null, fetchImpl = fetch }) {
  const url = new URL(action, base);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value != null) url.searchParams.set(key, value);
  }
  const response = await fetchImpl(url, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json',
      ...(draft ? { 'Content-Type': 'application/json' } : {}), ...(mailbox ? { 'X-A2Z-Mailbox': mailbox } : {}) },
    method: draft ? 'POST' : 'GET',
    body: draft ? JSON.stringify(draft) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(9000),
  });
  if (response.status === 429) {
    const delay = Number(response.headers.get('retry-after')) || 60;
    throw Object.assign(new Error('Mailbox rate limit'), { retryAfter: Math.min(120, Math.max(5, delay)) });
  }
  if (!response.ok) {
    if (mailbox && (response.status === 403 || response.status === 409)) {
      let code = null;
      try { code = (await response.json())?.code; } catch { /* not JSON */ }
      if (code === 'mailbox_switch') {
        throw refusal(response.status);
      }
    }
    const safeMessages = {
      400: 'The mailbox rejected the request. Check the fields or the saved draft limit.',
      404: 'The message or folder is no longer available.',
      409: 'The mailbox or draft changed. Refresh before retrying.',
    };
    throw Object.assign(new Error(safeMessages[response.status] || 'The mailbox feed is unavailable.'), { mailError: true });
  }
  assertMailbox(mailbox, response.headers.get('x-a2z-mailbox'));
  return response.json();
}

export async function inboxPage({ token, cursor, fetchImpl, mailbox = null, includeHeaders = false }) {
  let query = {};
  if (cursor != null) {
    const match = /^(\d{1,20}):([1-9]\d{0,9})$/.exec(cursor);
    if (!match || Number(match[2]) > 4294967296) throw new Error('Invalid mailbox cursor');
    query = { uidValidity: match[1], before: match[2] };
  }
  const page = await mailFeed('messages', {
    token, fetchImpl, mailbox, query: { ...query, folder: 'INBOX', view: 'full', limit: 5 },
  });
  if (!Array.isArray(page.messages) || page.messages.length > 5) throw new Error('Invalid mailbox page');
  const nextCursor = page.hasMore ? page.uidValidity + ':' + page.next : null;
  if (nextCursor && (nextCursor === cursor || !/^\d{1,20}:[1-9]\d{0,9}$/.test(nextCursor))) {
    throw new Error('Invalid mailbox cursor');
  }
  const messages = await Promise.all(page.messages.map(async ({ id }) => {
    const { subject, body, date, from, headers } = await mailFeed('message', { token, fetchImpl, mailbox, query: { id, ...(includeHeaders ? { headers: 1 } : {}) } });
    if (typeof id !== 'string' || typeof subject !== 'string' || typeof body !== 'string') {
      throw new Error('Invalid mailbox message');
    }
    return { id, subject, text: body, receivedAt: date, from, headers };
  }));
  return { messages, nextCursor };
}

export function draftInput(args) {
  const limits = { to: 2048, cc: 2048, bcc: 2048, subject: 500, body: 10000 };
  const draft = {};
  for (const [key, limit] of Object.entries(limits)) {
    const value = args[key] ?? '';
    if (typeof value !== 'string' || value.length > limit || (key !== 'body' && /[\r\n\x00]/.test(value))) {
      throw new TypeError('Invalid draft ' + key + '.');
    }
    draft[key] = value;
  }
  if (!uuid.test(args.id ?? '')) throw new TypeError('Provide a UUID for the draft ID.');
  if (!draft.body.trim()) throw new TypeError('Provide the draft body.');
  return { ...draft, id: args.id.toLowerCase() };
}
