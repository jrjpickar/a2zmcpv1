// Per-person Slack user tokens (xoxp-, chat:write user scope). Lets slack_post and slack_reply send as the signed-in person.
// Stored encrypted (AES-256-GCM) in the JARVIS store under config:slack-user-tokens, one record per uid.
// The key is A2Z_SLACK_TOKEN_KEY (32 bytes: 64 hex characters or base64). Without it nothing can be linked or read.
// The associated data is uid + Slack user id, so a record copied to another person, or kept after the directory's Slack id
// changed, does not decrypt. The token is never returned, logged or put in an error. Only this module and ops-send.mjs read it.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { update } from './jarvis-memory.mjs';
import { slackApi } from './slack.mjs';
import { UID_PATTERN } from './users.mjs';

const STORE_KEY = 'config:slack-user-tokens';
const TOKEN = /^xoxp-[A-Za-z0-9-]{10,200}$/;
const fresh = () => ({ users: {} });

export function tokenKey(env) {
  const text = String(env?.A2Z_SLACK_TOKEN_KEY ?? '').trim();
  if (/^[a-f0-9]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) { const bytes = Buffer.from(text, 'base64'); if (bytes.length === 32) return bytes; }
  return null;
}
const aad = (uid, slackUserId) => Buffer.from(uid + '\u0000' + slackUserId);
function seal(key, token, uid, slackUserId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(uid, slackUserId));
  const ct = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}
function open(key, record, uid, slackUserId) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'));
  decipher.setAAD(aad(uid, slackUserId));
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  const text = Buffer.concat([decipher.update(Buffer.from(record.ct, 'base64')), decipher.final()]).toString('utf8');
  return TOKEN.test(text) ? text : null;
}
const isPerson = user => typeof user?.id === 'string' && UID_PATTERN.test(user.id) && typeof user.slackUserId === 'string' && user.slackUserId !== '';

// The person's token, or null: not a directory person, no key configured, no record, or it does not decrypt. Never throws on bad data.
export async function readSlackToken(store, env, user) {
  if (!isPerson(user)) return null;
  const key = tokenKey(env);
  if (!key) return null;
  try {
    const record = (await store.getWithMetadata(STORE_KEY, { type: 'json' }))?.data?.users?.[user.id];
    return record ? open(key, record, user.id, user.slackUserId) : null;
  } catch { return null; }
}
// whoami: true only when a usable token exists. A store or key problem is false, never an error.
export async function slackLinkedFor(user, { env, openStore }) {
  if (!isPerson(user) || !tokenKey(env) || !openStore) return false;
  try { return (await readSlackToken(await openStore(), env, user)) !== null; } catch { return false; }
}

// Admin: link a person's token. The token must belong to that person's own Slack id (auth.test), so a token cannot be linked to the wrong person.
export async function linkSlackToken(store, env, { uid, token }, { directory, by = null, fetchImpl = fetch, now = Date.now() }) {
  const key = tokenKey(env);
  if (!key) throw new RangeError('Slack linking is not configured (A2Z_SLACK_TOKEN_KEY).');
  const person = typeof uid === 'string' ? directory.userByUid(uid) : null;
  if (!person) throw new RangeError('That person is not an active user.');
  if (!person.slackUserId) throw new RangeError('That person has no Slack user id in the users list.');
  if (typeof token !== 'string' || !TOKEN.test(token.trim())) throw new RangeError('token must be a Slack user token (xoxp-...).');
  const clean = token.trim();
  let owner;
  try { owner = (await slackApi(clean, 'auth.test', {}, fetchImpl)).user_id; }
  catch { throw new RangeError('Slack did not accept that token.'); }
  if (owner !== person.slackUserId) throw new RangeError('That token belongs to a different Slack user than ' + person.name + '.');
  const record = { ...seal(key, clean, person.uid, person.slackUserId), slackUserId: person.slackUserId, linkedAt: new Date(now).toISOString(), linkedBy: by };
  await update(store, STORE_KEY, fresh, state => { state.users[person.uid] = record; });
  return { uid: person.uid, linked: true, slackUserId: person.slackUserId, linkedAt: record.linkedAt };
}
export async function unlinkSlackToken(store, uid) {
  if (typeof uid !== 'string' || !UID_PATTERN.test(uid)) throw new RangeError('Unknown person.');
  let had = false;
  await update(store, STORE_KEY, fresh, state => { had = Object.hasOwn(state.users, uid); if (!had) return false; delete state.users[uid]; });
  return { uid, linked: false, removed: had };
}
// Admin list: who is linked and when. Never the token or the ciphertext.
export async function listSlackLinks(store) {
  const users = (await store.getWithMetadata(STORE_KEY, { type: 'json' }))?.data?.users ?? {};
  return Object.entries(users).map(([uid, record]) => ({ uid, slackUserId: record.slackUserId ?? null, linkedAt: record.linkedAt ?? null, linkedBy: record.linkedBy ?? null }));
}
