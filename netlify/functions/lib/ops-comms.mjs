// Read adapters for the Donut Ops Slack and conversation panels. Read only. Shapes: { asOf, source, stale, fetchedAt, ...data }.
// asOf is the time of this live read (the answer came straight from the vendor), so stale is false. A failed upstream throws
// ExposedError, never an empty list. Unknown values are null, never 0 or "".
//
// SMS: A2Z texts and calls through GoHighLevel conversations (the Twilio numbers are provisioned inside GHL, Settings > Phone Numbers).
// The Jose edge worker reads the same GHL conversations API. So these tools use GHL_PIT_TOKEN, the same token as ops_users.
// Not Twilio: the only Twilio use in this repo is the account balance report.
//
// Field map (source field -> Donut field). "none" = no such source field, always null.
//   ops_slack_feed   source: Slack Web API conversations.history, SLACK_BOT_TOKEN, only channels in A2Z_SLACK_CHANNELS
//     id       channel id + ':' + ts          channel   the allowlist label, else the channel id
//     kind     mention when the text holds <@slackUserId> of the signed-in person, else msg. todo and alert: none (never produced)
//     by       users.info display/real name, else the bot name, else the raw Slack user id   ts   message ts as ISO, null if unreadable
//     text     message text, 2000 chars max   unread  none (null). The bot's read marker is not the person's.
//   ops_conversations   source: GHL conversations search + messages (Version 2021-04-15). SMS and call messages only.
//     id       conversation id   name  fullName | contactName, null when absent (a phone number is not a name)   phone  phone | null
//     unread   unreadCount > 0 -> true, 0 -> false, missing -> null
//     events   kind call|msg from message type (TYPE_CALL / TYPE_SMS), dir inbound|outbound, status message status or meta.call.status,
//              body only for msg, ts dateAdded, line = business number: from when outbound, to when inbound, only when the message has it
//              (not verified against live GHL: no live calls are allowed in this workspace), else null
//     assignedTo  assignedTo (GHL user id) -> { id, display }, display from the GHL users API or null when that is unavailable.
//              null = GHL says nobody is assigned, or the list was asked for unassigned only. No assignedTo field from GHL: left out (unknown).
//              Filter: the search parameter assignedTo (a user id, or "unassigned"), as documented by HighLevel. "me" = the signed-in person.
//              Scopes: conversations.readonly (search), conversations/message.readonly (messages), users.readonly (names only)
//   ops_slack_channels   source: A2Z_SLACK_CHANNELS config (no Slack call).  channels[{ id, label|null }]
//   ops_conversation_lines   source: GHL phone-system numbers (Version 2021-07-28, PIT scope phonenumbers.read)
//     name  friendlyName | name | null   number  phoneNumber
import { ExposedError, readJson, required } from './http.mjs';
import { fail, fetchGhlUsers } from './ops-read.mjs';

const GHL = 'https://services.leadconnectorhq.com';
const text = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const iso = value => { const t = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const live = (source, data, now) => ({ asOf: new Date(now).toISOString(), source, stale: false, fetchedAt: new Date(now).toISOString(), ...data });
const phoneLike = value => (typeof value === 'string' && /^\+?[\d\s().-]{7,20}$/.test(value.trim()) ? value.trim() : null);

// ---------------- Slack allowlist ----------------
// A2Z_SLACK_CHANNELS: comma list of channel IDs, each optionally labelled: "C0123ABCD:ops,C0456EFGH:dispatch". IDs only, never names alone.
export function slackAllowlist(env) {
  const out = [];
  for (const part of String(env.A2Z_SLACK_CHANNELS || '').split(',')) {
    const [id, label] = part.trim().split(':').map(x => x.trim());
    if (/^[CG][A-Z0-9]{8,20}$/.test(id || '')) out.push({ id, label: label && /^[\w.-]{1,40}$/.test(label) ? label.toLowerCase() : null });
  }
  return out;
}
// A channel argument is an allowlisted id or label. Anything else is refused.
export function resolveChannel(env, value) {
  if (typeof value !== 'string') throw new RangeError('channel must be one channel id');
  if (/[\s,;|]/.test(value.trim()) || value.trim() !== value) throw new RangeError('channel must be one channel id');
  const hit = slackAllowlist(env).find(entry => entry.id === value || (entry.label && entry.label === value.toLowerCase()));
  if (!hit) throw new RangeError('channel is not on the allowlist');
  return hit;
}

async function slackGet(env, method, params, fetchImpl, signal) {
  const token = required(env, 'SLACK_BOT_TOKEN');
  let data;
  try {
    const response = await fetchImpl('https://slack.com/api/' + method + '?' + new URLSearchParams(params), {
      headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal });
    if (!response.ok) throw new Error('Upstream HTTP ' + response.status);
    data = await response.json();
  } catch (error) { throw fail('Slack', error); }
  if (!data?.ok) throw new ExposedError('Slack ' + method + ' failed: ' + (/^[a-z_]{2,40}$/.test(data?.error || '') ? data.error : 'invalid response') + '.');
  return data;
}

export async function opsSlackFeed(args, env, { fetchImpl = fetch, now = Date.now(), user } = {}) {
  const allow = slackAllowlist(env);
  if (!allow.length) throw new ExposedError('Slack feed is not configured (A2Z_SLACK_CHANNELS).');
  const limit = args.limit === undefined ? 20 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError('limit must be a whole number from 1 to 50');
  if (args.channels !== undefined && (!Array.isArray(args.channels) || !args.channels.length || args.channels.length > 10)) throw new RangeError('channels must be a short list of allowlisted channels');
  const wanted = args.channels === undefined ? allow : args.channels.map(value => resolveChannel(env, value));
  const me = typeof user?.slackUserId === 'string' && /^[UW][A-Z0-9]{2,20}$/.test(user.slackUserId) ? user.slackUserId : null;
  const names = new Map();
  const nameOf = async (message, signal) => {
    if (message.bot_profile?.name || message.username) return text(message.bot_profile?.name) || text(message.username);
    const id = text(message.user);
    if (!id) return null;
    if (!names.has(id)) {
      names.set(id, slackGet(env, 'users.info', { user: id }, fetchImpl, signal)
        .then(data => text(data.user?.profile?.display_name) || text(data.user?.real_name) || text(data.user?.name) || id, () => id));
    }
    return names.get(id);
  };
  const signal = AbortSignal.timeout(12000);
  const lists = await Promise.all(wanted.map(async entry => {
    const data = await slackGet(env, 'conversations.history', { channel: entry.id, limit: String(limit) }, fetchImpl, signal);
    if (!Array.isArray(data.messages)) throw new ExposedError('Slack conversations.history failed: invalid response.');
    return Promise.all(data.messages.filter(m => m && typeof m.ts === 'string' && !m.subtype?.startsWith?.('channel_')).map(async message => ({
      id: entry.id + ':' + message.ts, kind: me && String(message.text || '').includes('<@' + me + '>') ? 'mention' : 'msg',
      channel: entry.label || entry.id, channelId: entry.id, threadTs: text(message.thread_ts) || null, replyCount: Number.isInteger(message.reply_count) ? message.reply_count : null,
      authorId: text(message.user) || text(message.bot_id) || null, bot: Boolean(message.bot_id || message.bot_profile),
      by: await nameOf(message, signal), ts: iso(Number(message.ts) * 1000), text: String(message.text || '').slice(0, 2000), unread: null,
    })));
  }));
  const items = lists.flat().sort((a, b) => (a.ts === null) - (b.ts === null) || String(b.ts).localeCompare(String(a.ts))).slice(0, limit);
  return live('slack-api', { items, mentionsResolved: Boolean(me) }, now);
}

// ---------------- GHL conversations ----------------
const ghl = (env, path, version, fetchImpl, signal) => readJson(GHL + path,
  { headers: { Authorization: 'Bearer ' + required(env, 'GHL_PIT_TOKEN'), Version: version, Accept: 'application/json' }, signal }, { fetchImpl });
const location = env => env.GHL_LOCATION_ID?.trim() || 'QUcu2PEAxPV1sQm1GQCq';

export function mapEvent(message) {
  const type = String(message?.messageType || message?.type || '');
  const kind = /call/i.test(type) ? 'call' : /sms/i.test(type) ? 'msg' : null;
  if (!kind) return null;
  const dir = message.direction === 'outbound' ? 'out' : message.direction === 'inbound' ? 'in' : null;
  const status = text(message.status) || text(message.meta?.call?.status);
  const seconds = Number(message.meta?.call?.duration);
  return { id: text(message.id), kind, dir, status, outcome: kind === 'call' ? callOutcome(status, dir) : null,
    durationSec: kind === 'call' && message.meta?.call?.duration != null && Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
    body: kind === 'msg' ? text(message.body)?.slice(0, 600) ?? null : null, ts: iso(message.dateAdded),
    line: phoneLike(dir === 'out' ? message.from : message.to) };
}
// Call outcome from the GHL call status. null = the status text is not one we know (never guessed).
//   voicemail: a message was left   missed: inbound and nobody answered   answered: completed   no_answer: outbound and nobody picked up
export function callOutcome(status, dir) {
  const s = String(status || '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!s) return null;
  if (s === 'voicemail') return 'voicemail';
  if (s === 'completed' || s === 'answered' || s === 'inprogress') return 'answered';
  if (['noanswer', 'missed', 'busy', 'canceled', 'cancelled', 'failed'].includes(s)) return dir === 'in' ? 'missed' : 'no_answer';
  return null;
}

// undefined = no filter. "me" needs a linked person; it never falls back to everyone's threads.
function assigneeFilter(value, user) {
  if (value === undefined) return undefined;
  const wanted = String(value).trim();
  if (/^me$/i.test(wanted)) {
    if (!user?.ghlUserId) throw new ExposedError('This sign-in is not linked to a GHL user, so "me" cannot be resolved.');
    return user.ghlUserId;
  }
  if (/^unassigned$/i.test(wanted)) return 'unassigned';
  if (!/^[\w-]{6,100}$/.test(wanted)) throw new RangeError('assignedTo must be a GHL user id, me or unassigned');
  return wanted;
}
// The assigned user id, null when nobody is assigned, undefined when GHL did not say.
function assigneeOf(conversation, wanted) {
  if (conversation.assignedTo === undefined) return wanted === 'unassigned' ? null : wanted;
  return text(conversation.assignedTo);
}

export async function opsConversations(args, env, { fetchImpl = fetch, now = Date.now(), user } = {}) {
  const limit = args.limit === undefined ? 10 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 15) throw new RangeError('limit must be a whole number from 1 to 15');
  const wanted = assigneeFilter(args.assignedTo, user);
  const signal = AbortSignal.timeout(14000);
  let scope = 'conversations.readonly'; // the scope the failing call needs, for the error text
  try {
    const found = await ghl(env, '/conversations/search?' + new URLSearchParams({ locationId: location(env), limit: String(limit), sort: 'desc', sortBy: 'last_message_date', ...(wanted && { assignedTo: wanted }) }), '2021-04-15', fetchImpl, signal);
    if (!Array.isArray(found?.conversations)) throw new Error('Invalid conversations');
    // A row that names someone else means the filter was not applied. Drop it rather than show another person's thread as a match.
    const rows = found.conversations.slice(0, limit).filter(row => !wanted || (assigneeOf(row ?? {}, wanted) ?? 'unassigned') === wanted);
    const ids = rows.map(row => assigneeOf(row ?? {}, wanted));
    // Names are a nicety: without users.readonly the threads still come back, with display null and assigneesResolved false.
    const people = ids.some(Boolean) ? fetchGhlUsers(env, fetchImpl, AbortSignal.any([signal, AbortSignal.timeout(5000)])).then(users => new Map(users.map(row => [row.id, row.display])), () => null) : null;
    scope = 'conversations/message.readonly';
    const threads = await Promise.all(rows.map(async (conversation, index) => {
      const id = text(conversation?.id);
      if (!id) throw new Error('Invalid conversation');
      const data = await ghl(env, '/conversations/' + encodeURIComponent(id) + '/messages?limit=20', '2021-04-15', fetchImpl, signal);
      const list = Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.messages?.messages) ? data.messages.messages : null;
      if (!list) throw new Error('Invalid messages');
      const unread = Number.isFinite(Number(conversation.unreadCount)) && conversation.unreadCount !== null && conversation.unreadCount !== '' ? Number(conversation.unreadCount) > 0 : null;
      const assignee = ids[index];
      return { id, ...(assignee !== undefined && { assignedTo: assignee && { id: assignee, display: (await people)?.get(assignee) ?? null } }), name: text(conversation.fullName) || text(conversation.contactName), phone: phoneLike(conversation.phone), unread,
        events: list.map(mapEvent).filter(Boolean) };
    }));
    return live('ghl-conversations', { threads, assigneesResolved: people ? Boolean(await people) : true }, now);
  } catch (error) { throw fail('Conversations', error, scope); }
}

// Mark one HighLevel conversation read or unread. HighLevel keeps one unread count per conversation, so everyone who shares the inbox sees the change.
export async function opsConversationMark(args, env, { fetchImpl = fetch, now = Date.now(), note } = {}) {
  for (const key of Object.keys(args)) if (!['id', 'read'].includes(key)) throw new RangeError('Unknown argument: ' + key);
  if (typeof args.id !== 'string' || !/^[\w-]{6,100}$/.test(args.id)) throw new RangeError('id must be a conversation id from ops_conversations');
  if (typeof args.read !== 'boolean') throw new RangeError('read must be true or false');
  note?.({ hash: null });
  try {
    await readJson(GHL + '/conversations/' + encodeURIComponent(args.id), { method: 'PUT', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + required(env, 'GHL_PIT_TOKEN'), Version: '2021-07-28', Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ locationId: location(env), unreadCount: args.read ? 0 : 1 }) }, { fetchImpl });
    return live('ghl-conversations', { id: args.id, unread: !args.read }, now);
  } catch (error) { throw fail('Mark ' + (args.read ? 'read' : 'unread'), error, 'conversations.write'); }
}

export async function opsConversationLines(args, env, { fetchImpl = fetch, now = Date.now() } = {}) {
  try {
    const data = await ghl(env, '/phone-system/numbers/location/' + encodeURIComponent(location(env)) + '?pageSize=1000&skipNumberPool=true', '2021-07-28', fetchImpl, AbortSignal.timeout(10000));
    const list = data?.numbers || data?.data?.numbers || data?.phoneNumbers;
    if (!Array.isArray(list)) throw new Error('Invalid numbers');
    return live('ghl-phone-numbers', { lines: list.filter(row => text(row?.phoneNumber)).map(row => ({ name: text(row.friendlyName) || text(row.name), number: row.phoneNumber.trim() })) }, now);
  } catch (error) { throw fail('Phone numbers', error, 'phonenumbers.read'); }
}

// ops_slack_channels: the allowlist itself, from config. No network call, so it cannot be stale or fail on Slack.
export function opsSlackChannels(env, { now = Date.now() } = {}) {
  const channels = slackAllowlist(env).map(entry => ({ id: entry.id, label: entry.label }));
  if (!channels.length) throw new ExposedError('Slack feed is not configured (A2Z_SLACK_CHANNELS).');
  return live('config', { channels }, now);
}
