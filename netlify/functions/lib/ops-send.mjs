// Write tools for the Donut Ops panels: slack_post, slack_reply, sms_send. Donut gates them too (one-time token, Confirm dock).
// Every rule here is enforced in the MCP, not left to the caller:
//   - off unless MCP_SEND=on (the tools are hidden and refuse); each tool needs its own write scope (sms: every role; slack: every role except viewer, and only usable once that person's Slack is linked)
//   - one recipient or channel per call: no arrays, lists, channel-wide mentions
//   - Slack: channel id or label must be on the A2Z_SLACK_CHANNELS allowlist; sent as the signed-in person (their own user token), never the bot
//   - SMS: full 10 digit US number, STOP / do-not-disturb check, quiet hours, per-user rate limit, idempotencyKey makes a retry a no-op
//   - the audit line never holds the body text, the number or a token (mcp.mjs writes it; this module only supplies a short hash prefix)
// SMS goes through GHL conversations (the number's contact, same GHL_PIT_TOKEN as ops_users). Slack goes through slack.mjs slackApi with the person's token.
// State (rate counters, idempotency records) lives in the JARVIS store. If the store fails, nothing is sent.
import { createHash } from 'node:crypto';
import { ExposedError, MissingConfiguration, readJson, required } from './http.mjs';
import { fail } from './ops-read.mjs';
import { resolveChannel, slackAllowlist } from './ops-comms.mjs';
import { slackApi } from './slack.mjs';
import { readSlackToken } from './slack-user-tokens.mjs';

export const sendEnabled = env => String(env.MCP_SEND ?? '').trim().toLowerCase() === 'on';
export const RATE = Object.freeze({ perMinute: 6, perHour: 40 });
const GHL = 'https://services.leadconnectorhq.com';
const KEY = /^[A-Za-z0-9._:-]{8,100}$/;
const BROADCAST = /<!(?:channel|here|everyone|subteam)\b[^>]*>|(?:^|[^\w])@(?:channel|here|everyone)\b/i;
const sha = value => createHash('sha256').update(value).digest('hex');

const guard = (env, args, keys) => {
  if (!sendEnabled(env)) throw new ExposedError('Sending is off. Set MCP_SEND=on to enable it.');
  for (const key of Object.keys(args)) if (!keys.includes(key)) throw new RangeError('Unknown argument: ' + key);
};
function cleanText(value, name, max) {
  if (typeof value !== 'string') throw new RangeError(name + ' must be a string');
  const out = value.trim();
  if (!out || out.length > max) throw new RangeError(name + ' must be 1 to ' + max + ' characters');
  return out;
}
const audited = (note, tool, ...parts) => note?.({ hash: sha([tool, ...parts].join('\u0000')).slice(0, 8) });

// ---------------- Slack ----------------
// Sent as the signed-in person with their own Slack user token (slack-user-tokens.mjs). Never the bot, never a fallback to it.
// Refused for MCP_KEY and DONUT_KEY (no person), for tokens without a directory person, and for a person whose Slack is not linked.
const SHARED_CALLERS = new Set(['admin-key', 'owner-key']);
async function slackSend(env, fetchImpl, payload, { user, openStore }) {
  if (!user?.id || SHARED_CALLERS.has(user.id)) throw new ExposedError('Slack needs a signed-in person. Shared keys cannot post.');
  const name = user.display || user.id;
  let token = null;
  try { token = openStore ? await readSlackToken(await openStore(), env, user) : null; } catch { token = null; }
  if (!token) throw new ExposedError('Slack is not linked for ' + name + '. Ask an admin to link it.');
  try {
    const data = await slackApi(token, 'chat.postMessage', { ...payload, link_names: false, unfurl_links: false, unfurl_media: false, parse: 'none' }, fetchImpl);
    return { ok: true, ts: typeof data.ts === 'string' ? data.ts : null };
  } catch (error) {
    const reason = error?.slack ? String(error.message).replace(/^Slack chat\.postMessage failed: /, '') : '';
    if (/^(invalid_auth|token_revoked|token_expired|account_inactive|not_authed)$/.test(reason)) throw new ExposedError('Slack is not linked for ' + name + '. The link was revoked. Ask an admin to link it again.');
    throw new ExposedError(error?.slack ? ('Slack refused the message: ' + reason).slice(0, 120) : 'Slack is unavailable.');
  }
}
function slackCheck(env, args, keys) {
  guard(env, args, keys);
  if (!slackAllowlist(env).length) throw new ExposedError('Slack is not configured (A2Z_SLACK_CHANNELS).');
  const channel = resolveChannel(env, args.channel);
  const body = cleanText(args.text, 'text', 3000);
  if (BROADCAST.test(body)) throw new RangeError('Channel-wide mentions (@channel, @here, @everyone) are not allowed');
  return { channel, body };
}
export async function slackPost(args, env, { fetchImpl = fetch, note, user, openStore } = {}) {
  const { channel, body } = slackCheck(env, args, ['channel', 'text']);
  audited(note, 'slack_post', channel.id, body);
  return slackSend(env, fetchImpl, { channel: channel.id, text: body }, { user, openStore });
}
export async function slackReply(args, env, { fetchImpl = fetch, note, user, openStore } = {}) {
  const { channel, body } = slackCheck(env, args, ['channel', 'thread_ts', 'text']);
  if (typeof args.thread_ts !== 'string' || !/^\d{10}\.\d{6}$/.test(args.thread_ts)) throw new RangeError('thread_ts must be a Slack message timestamp');
  audited(note, 'slack_reply', channel.id, args.thread_ts, body);
  return slackSend(env, fetchImpl, { channel: channel.id, text: body, thread_ts: args.thread_ts, reply_broadcast: false }, { user, openStore });
}

// ---------------- SMS ----------------
// Full 10 digit US number only. "+1 (555) 234-5678", "15552345678" and "5552345678" all become 5552345678. Anything else is refused.
export function tenDigits(value) {
  if (typeof value !== 'string') throw new RangeError('to must be one phone number');
  if (/[,;|\n]/.test(value) || /[A-Za-z]/.test(value)) throw new RangeError('to must be one phone number');
  let digits = value.replace(/[\s().+-]/g, '');
  if (!/^\d+$/.test(digits)) throw new RangeError('to must be one phone number');
  if (digits.length === 11 && digits[0] === '1') digits = digits.slice(1);
  if (digits.length !== 10 || !/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) throw new RangeError('to must be a full 10 digit US phone number');
  return digits;
}

// Quiet hours, Pacific. Default 21:00 to 07:00. A2Z_SMS_QUIET="HH:MM-HH:MM" overrides; "off" turns it off.
const pacificMinutes = now => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  return Number(parts.find(p => p.type === 'hour').value) * 60 + Number(parts.find(p => p.type === 'minute').value);
};
export function inQuietHours(env, now) {
  const setting = String(env.A2Z_SMS_QUIET ?? '21:00-07:00').trim().toLowerCase();
  if (setting === 'off') return false;
  const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(setting);
  if (!match || Number(match[1]) > 23 || Number(match[3]) > 23 || Number(match[2]) > 59 || Number(match[4]) > 59) throw new ExposedError('A2Z_SMS_QUIET is invalid. Nothing was sent.'); // fail closed
  const start = Number(match[1]) * 60 + Number(match[2]), end = Number(match[3]) * 60 + Number(match[4]);
  const at = pacificMinutes(now);
  if (start === end) return false;
  return start < end ? at >= start && at < end : at >= start || at < end;
}

// Fixed-window counters in the store. Compare-and-set, so two callers cannot both take the last slot.
export async function take(store, key, max) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const current = await store.getWithMetadata(key);
    if (!current) { const made = await store.setJSON(key, { n: 1 }, { onlyIfNew: true }); if (made?.modified) return true; continue; }
    if ((current.data?.n ?? 0) >= max) return false;
    const next = await store.setJSON(key, { n: (current.data?.n ?? 0) + 1 }, { onlyIfMatch: current.etag });
    if (next?.modified) return true;
  }
  throw new Error('rate counter contention');
}

const stopList = env => new Set(String(env.A2Z_SMS_STOP || '').split(/[,;\n]+/).map(x => x.replace(/\D/g, '').slice(-10)).filter(x => x.length === 10));
export const hash = sha;
export const contactPhone = contact => String(contact?.phone || '').replace(/\D/g, '').slice(-10);
const dnd = contact => contact?.dnd === true || String(contact?.dndSettings?.SMS?.status || '').toLowerCase() === 'active';

export async function smsSend(args, env, { fetchImpl = fetch, now = Date.now(), user, openStore, note } = {}) {
  guard(env, args, ['to', 'body', 'idempotencyKey']);
  const to = tenDigits(args.to);
  const body = cleanText(args.body, 'body', 640);
  if (typeof args.idempotencyKey !== 'string' || !KEY.test(args.idempotencyKey)) throw new RangeError('idempotencyKey must be 8 to 100 letters, digits or . _ : -');
  const who = user?.id;
  if (!who) throw new ExposedError('Sending needs a named user.');
  required(env, 'GHL_PIT_TOKEN');
  if (stopList(env).has(to)) throw new ExposedError('That number is on the STOP list. Nothing was sent.');
  if (inQuietHours(env, now)) throw new ExposedError('Quiet hours. Texts are held between the quiet-hours window (Pacific). Nothing was sent.');
  if (!openStore) throw new ExposedError('Sending is unavailable: no state store. Nothing was sent.');
  audited(note, 'sms_send', args.idempotencyKey, to, body);
  const store = await openStore();
  const idem = 'ops-send/idem/' + sha(who + '\u0000sms_send\u0000' + args.idempotencyKey).slice(0, 40);
  let reserved;
  try { reserved = await store.setJSON(idem, { state: 'pending', at: new Date(now).toISOString() }, { onlyIfNew: true }); }
  catch { throw new ExposedError('Sending is unavailable: state store error. Nothing was sent.'); }
  if (!reserved?.modified) {
    const prior = await store.getWithMetadata(idem).catch(() => null);
    return { ok: true, duplicate: true, sent: prior?.data?.state === 'sent', outcomeUnknown: prior?.data?.state !== 'sent' && prior?.data?.state !== 'failed', messageId: prior?.data?.messageId ?? null };
  }
  const release = () => store.delete(idem).catch(() => {});
  try {
    const minute = Math.floor(now / 60000), hour = Math.floor(now / 3600000);
    const base = 'ops-send/rate/' + sha(who).slice(0, 24);
    if (!(await take(store, base + '/m/' + minute, RATE.perMinute)) || !(await take(store, base + '/h/' + hour, RATE.perHour))) {
      await release();
      throw new ExposedError('Rate limit: at most ' + RATE.perMinute + ' texts a minute and ' + RATE.perHour + ' an hour per person. Nothing was sent.');
    }
  } catch (error) {
    if (error instanceof ExposedError) throw error;
    await release();
    throw new ExposedError('Sending is unavailable: state store error. Nothing was sent.');
  }
  const headers = { Authorization: 'Bearer ' + env.GHL_PIT_TOKEN.trim(), Version: '2021-04-15', Accept: 'application/json' };
  const locationId = env.GHL_LOCATION_ID?.trim() || 'QUcu2PEAxPV1sQm1GQCq';
  try {
    const found = await readJson(GHL + '/contacts/?' + new URLSearchParams({ locationId, query: to, limit: '10' }),
      { headers: { ...headers, Version: '2021-07-28' }, signal: AbortSignal.timeout(10000) }, { fetchImpl });
    const matches = (Array.isArray(found?.contacts) ? found.contacts : []).filter(contact => contact?.id && contactPhone(contact) === to);
    const ids = [...new Set(matches.map(contact => String(contact.id)))];
    if (ids.length !== 1) { await release(); throw new ExposedError(ids.length ? 'More than one GHL contact has that number. Nothing was sent.' : 'No GHL contact has that number. Nothing was sent.'); }
    if (dnd(matches[0])) { await release(); throw new ExposedError('That contact opted out of texts (STOP / do not disturb). Nothing was sent.'); }
    let data;
    try {
      data = await readJson(GHL + '/conversations/messages', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'SMS', contactId: ids[0], message: body, ...(env.A2Z_SMS_FROM && /^\+?\d{10,15}$/.test(env.A2Z_SMS_FROM.trim()) && { fromNumber: env.A2Z_SMS_FROM.trim() }) }),
        signal: AbortSignal.timeout(12000) }, { fetchImpl });
    } catch (error) {
      // Only a 4xx answer means GHL refused and nothing was sent, so a retry may go. A timeout, a broken connection, 408 or 5xx leaves the outcome
      // unknown (GHL may have sent it before the error), so the key stays used and a retry does not send again.
      const code = Number(/^Upstream HTTP (\d+)$/.exec(error?.message || '')?.[1]);
      if (!(code >= 400 && code < 500 && code !== 408)) {
        await store.setJSON(idem, { state: 'unknown', at: new Date(now).toISOString() }).catch(() => {});
        throw new ExposedError('GHL did not confirm the text, so it may or may not have been sent. Look at the conversation before you send it again.');
      }
      await store.setJSON(idem, { state: 'failed', at: new Date(now).toISOString() }).catch(() => {}).then(release);
      throw fail('SMS send', error);
    }
    const messageId = typeof data?.messageId === 'string' ? data.messageId : typeof data?.id === 'string' ? data.id : null;
    await store.setJSON(idem, { state: 'sent', messageId, at: new Date(now).toISOString() }).catch(() => {});
    return { ok: true, duplicate: false, sent: true, messageId, to: '***-***-' + to.slice(-4) };
  } catch (error) {
    if (error instanceof ExposedError || error instanceof MissingConfiguration) throw error;
    await release();
    throw fail('SMS send', error);
  }
}
