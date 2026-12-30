// Per-person MCP keys made by an admin. One key per person is the plan: the key proves who they are, and the user directory
// (lib/users.mjs) says which GHL and Slack IDs they act as. The app holds no GHL, Slack or Twilio credentials.
// Only a SHA-256 of each key is stored (config:keys in the Jarvis store). The key itself is shown once, when it is made.
// A key stops working at once when it is revoked, expires, or its person is deactivated in the directory.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { update } from './jarvis-memory.mjs';
import { ROLES } from './actions.mjs';
import { BRAIN, currentAccess, loadDirectory } from './users.mjs';

export const KEY_PREFIX = 'a2z_';
const STORE_KEY = 'config:keys';
const MAX_KEYS = 500, MAX_PER_USER = 5, DEFAULT_DAYS = 90, MAX_DAYS = 400, KEEP_DEAD_DAYS = 30, DAY = 86400000;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fresh = () => ({ keys: [] });
const MAIL_SCOPES = ['mail:read', 'mail:draft', 'mail:flags'];
export const roleNames = Object.keys(ROLES);

const readKeys = async store => (await store.getWithMetadata(STORE_KEY))?.data?.keys ?? [];
const dead = (entry, now) => Boolean(entry.revokedAt) || Date.parse(entry.expires) < now;

// What the admin sees. Never the hash and never the key.
export const publicKey = (entry, now = Date.now()) => ({ id: entry.id, uid: entry.uid, roles: entry.roles, label: entry.label ?? null,
  createdAt: entry.createdAt, createdBy: entry.createdBy ?? null, expires: entry.expires,
  status: entry.revokedAt ? 'revoked' : Date.parse(entry.expires) < now ? 'expired' : 'active', ...(entry.revokedAt && { revokedAt: entry.revokedAt, revokedBy: entry.revokedBy ?? null }) });

export async function listKeys(store, now = Date.now()) {
  return (await readKeys(store)).map(entry => publicKey(entry, now));
}

export async function createKey(store, { uid, roles, expires, label }, { directory, by = null, now = Date.now(), env = {} }) {
  if (directory.empty) throw new RangeError('Add people to the users list first. A key belongs to one person.');
  const person = directory.userByUid(uid);
  if (!person) throw new RangeError('That person is not an active user.');
  if (!Array.isArray(roles) || !roles.length || roles.length > roleNames.length || !roles.every(role => roleNames.includes(role))) {
    throw new RangeError('Choose one or more roles from: ' + roleNames.join(', ') + '.');
  }
  if (roles.includes('admin') && !currentAccess(person, env).admin) throw new RangeError('That person is not an administrator. Turn on Administrator for them first, or choose another role.');
  let end = now + DEFAULT_DAYS * DAY;
  if (expires !== undefined && expires !== null && expires !== '') {
    end = Date.parse(typeof expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expires) ? expires + 'T23:59:59.999Z' : expires);
    if (!Number.isFinite(end) || end <= now || end > now + MAX_DAYS * DAY) throw new RangeError('Expiry must be a date in the future, at most ' + MAX_DAYS + ' days away.');
  }
  if (label !== undefined && label !== null && (typeof label !== 'string' || label.length > 60)) throw new RangeError('Label is 60 characters at most.');
  const secret = KEY_PREFIX + randomBytes(32).toString('base64url');
  const id = 'k_' + [...randomBytes(8)].map(byte => BASE32[byte & 31]).join('');
  const entry = { id, uid, roles: [...new Set(roles)], sha256: sha256(secret), label: label?.trim() || null,
    createdAt: new Date(now).toISOString(), createdBy: by, expires: new Date(end).toISOString() };
  await update(store, STORE_KEY, fresh, state => {
    // Keep recently ended keys for the audit trail; drop old ones so the list stays small.
    state.keys = state.keys.filter(item => !dead(item, now - KEEP_DEAD_DAYS * DAY));
    if (state.keys.filter(item => item.uid === uid && !dead(item, now)).length >= MAX_PER_USER) throw new RangeError('That person already has ' + MAX_PER_USER + ' active keys. Revoke one first.');
    if (state.keys.length >= MAX_KEYS) throw new RangeError('Too many keys. Revoke unused keys first.');
    state.keys.push(entry);
  });
  return { key: secret, ...publicKey(entry, now) };
}

export async function revokeKey(store, id, { by = null, now = Date.now() } = {}) {
  if (typeof id !== 'string' || !/^k_[a-z2-7]{8}$/.test(id)) throw new RangeError('Unknown key.');
  let found = null;
  await update(store, STORE_KEY, fresh, state => {
    found = state.keys.find(item => item.id === id);
    if (!found) throw new RangeError('Unknown key.');
    if (found.revokedAt) return false;
    found.revokedAt = new Date(now).toISOString();
    found.revokedBy = by;
  });
  return publicKey(found, now);
}

// MCP side: a bearer that starts with a2z_ is looked up here. Returns { scopes, user } or null (401).
// scopes is the union of the roles' scopes, plus mail:read, mail:draft and mail:flags while the person has Mailbox on in the directory (whatever the
// roles are, so no key has to be made again). Which mailbox that opens is decided per call in caller-mailbox.mjs: only their own.
// user carries the directory person's GHL and Slack IDs; Jose Desk tools act as that GHL user.
export async function keyAuth(request, { env, openStore, now = Date.now() }) {
  const supplied = /^Bearer (.+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '';
  if (!supplied.startsWith(KEY_PREFIX) || supplied.length < 20 || supplied.length > 80 || !openStore) return null;
  const digest = createHash('sha256').update(supplied).digest();
  return accessOf(keys => {
    let entry = null;
    for (const item of keys) {
      if (typeof item?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) && timingSafeEqual(digest, Buffer.from(item.sha256, 'hex'))) entry = item;
    }
    return entry;
  }, { env, openStore, now });
}

// The same access for a key that is known by its ID: a chat app signed in through oauth.mjs. Every rule above applies.
export const accessByKeyId = (id, options) => accessOf(keys => keys.find(item => item.id === id) ?? null, { now: Date.now(), ...options });

async function accessOf(find, { env, openStore, now }) {
  try {
    const entry = find(await readKeys(await openStore()));
    if (!entry || dead(entry, now)) return null;
    const person = (await loadDirectory({ env, openStore, now, strict: true, fresh: true })).userByUid(entry.uid); // deactivated or removed person: null
    // Offboarding ends every key made before it, so reactivating a person does not bring old keys back. Other edits keep keys.
    if (!person || (person.deactivatedAt && !(Date.parse(entry.createdAt) > person.deactivatedAt))) return null;
    // The key never gives more than the person has now. The admin role needs a current administrator; mail follows the Mailbox switch, both ways.
    const allowed = currentAccess(person, env);
    const roles = entry.roles.filter(role => roleNames.includes(role) && (role !== 'admin' || allowed.admin));
    if (!roles.length) return null;
    const scopes = new Set(roles.flatMap(role => ROLES[role]).filter(scope => !scope.startsWith('mail:')));
    if (allowed.mailbox) for (const scope of MAIL_SCOPES) scopes.add(scope);
    scopes.caller = 'key:' + entry.id;
    if (person.ghlUserId) scopes.person = person.ghlUserId;
    return { scopes, user: { id: person.uid, display: person.name, role: roles[0], roles, ghlUserId: person.ghlUserId, slackUserId: person.slackUserId, keyId: entry.id, mailbox: allowed.mailbox, brain: person.roles.includes(BRAIN) } };
  } catch {
    return null; // storage trouble never opens a door
  }
}
