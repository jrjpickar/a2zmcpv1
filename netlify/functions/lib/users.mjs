// One universal user ID (uid) per person for every A2Z MCP surface except email.
// HighLevel and Slack IDs map to the uid. Chat history, memory scope, pending Desk previews and logs use the uid.
// Email is out of scope: no email field, no email lookup, and no email module imports this file.
// Sources: config:users in a2z_jarvis_kv (versioned, edited in the dashboard "Jarvis behavior" panel),
// then A2Z_USERS (JSON array or object keyed by uid) as a fallback. Cached for 60 s.
import { isLocked } from './data-seal.mjs';
import { createHash, randomBytes } from 'node:crypto';

export const UID_PATTERN = /^u_[a-z2-7]{10}$/;
export const UNLINKED_SLACK = 'Your Slack account is not linked to an A2Z user. Ask an admin to add you.';
export const SHARED_KEY_DENIED = 'The shared dashboard key is not a person. Sign in as yourself (HighLevel or your Slack link) to do this.';
export const REVOKED = 'This A2Z user is deactivated. Ask an admin if you need access back.';
const SLACK_ID = /^[UW][A-Z0-9]{2,20}$/;
const GHL_ID = /^[\w-]{1,100}$/;
const ROLE = /^[a-z][a-z0-9-]{0,30}$/;
const FIELDS = new Set(['uid', 'name', 'ghlUserId', 'slackUserId', 'deskAdmin', 'roles', 'active', 'accessManaged', 'accessRevokedAt', 'deactivatedAt']);
const TTL = 5000;
const DIRECTORY_PENDING_MS = 10000;
const directoryLoads = new WeakMap();
async function waitForDirectory(entry, now) {
  let timer;
  try {
    return await Promise.race([entry.pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('User directory lookup timed out.')), Math.max(1, DIRECTORY_PENDING_MS - (now - entry.started)));
    })]);
  } finally { clearTimeout(timer); }
}
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

// May this person open the app and see company numbers? An admin has to grant it: the 'dashboard' role ("Can open the app"), or a
// permission that needs the app (admin, mailbox, Desk write). Being listed is not enough: a HighLevel import adds people with none of these.
export const canOpenApp = person => Boolean(person?.active && (person.deskAdmin || ['dashboard', 'admin', 'mailbox'].some(role => person.roles.includes(role))));

// Slack Jose can be turned off for one person while the Slack ID stays mapped (they can still connect Slack to post as themselves).
// It is a role, not a new field, so a server that still runs the previous version can read the same directory.
export const SLACK_OFF = 'slack-off';
export const slackOn = user => Boolean(user?.active && user.slackUserId && !user.roles.includes(SLACK_OFF));

// Company numbers for a Slack sender: the same grant as opening the app. People an admin has not saved in the editor yet keep what they had.
export const seesNumbers = person => !person || !person.accessManaged || canOpenApp(person);

// brain_snapshot for one person (read only). An admin turns it on in People. Also a role, for the same reason as slack-off.
export const BRAIN = 'brain';

// What the directory lets a person do right now. Same rule as the dashboard sign-in: the env lists count until an admin saves the person.
const listed = (value, id) => Boolean(id) && String(value || '').split(',').map(item => item.trim()).includes(id);
export const currentAccess = (person, env) => Object.fromEntries([['admin', env.GHL_MARKETPLACE_ADMIN_USERS], ['mailbox', env.GHL_MARKETPLACE_MAIL_USERS]]
  .map(([role, value]) => [role, person.roles.includes(role) || (!person.accessManaged && listed(value, person.ghlUserId))]));

export function newUid(bytes = randomBytes(10)) {
  return 'u_' + [...bytes.subarray(0, 10)].map(byte => BASE32[byte & 31]).join('');
}

// Accepts an array of entries or an object keyed by uid. Returns a clean array. Throws RangeError when invalid.
export function parseUsers(input) {
  const raw = Array.isArray(input) ? input
    : input && typeof input === 'object' ? Object.entries(input).map(([uid, entry]) => ({ ...entry, uid: entry?.uid ?? uid }))
    : null;
  if (!raw) throw new RangeError('Users must be a JSON array or an object keyed by uid.');
  if (raw.length > 200) throw new RangeError('At most 200 users.');
  const seen = { uid: new Set(), ghlUserId: new Set(), slackUserId: new Set() };
  return raw.map((entry, index) => {
    const where = 'User ' + (index + 1) + ': ';
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new RangeError(where + 'expected an object.');
    for (const field of Object.keys(entry)) if (!FIELDS.has(field)) throw new RangeError(where + 'unknown field ' + field + '.');
    const { uid, name, ghlUserId = null, slackUserId = null, deskAdmin = false, roles = [], active = true, accessManaged, accessRevokedAt, deactivatedAt } = entry;
    if (typeof uid !== 'string' || !UID_PATTERN.test(uid)) throw new RangeError(where + 'uid must be u_ plus 10 lowercase base32 characters.');
    if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new RangeError(where + 'name is required (80 characters max).');
    if (ghlUserId !== null && (typeof ghlUserId !== 'string' || !GHL_ID.test(ghlUserId))) throw new RangeError(where + 'invalid ghlUserId.');
    if (slackUserId !== null && (typeof slackUserId !== 'string' || !SLACK_ID.test(slackUserId))) throw new RangeError(where + 'invalid slackUserId.');
    if (typeof deskAdmin !== 'boolean' || typeof active !== 'boolean') throw new RangeError(where + 'deskAdmin and active must be true or false.');
    if (!Array.isArray(roles) || roles.length > 10 || !roles.every(role => typeof role === 'string' && ROLE.test(role))) throw new RangeError(where + 'roles must be a list of short lowercase names.');
    if (accessManaged !== undefined && typeof accessManaged !== 'boolean' || accessRevokedAt !== undefined && (!Number.isSafeInteger(accessRevokedAt) || accessRevokedAt < 0) ||
        deactivatedAt !== undefined && (!Number.isSafeInteger(deactivatedAt) || deactivatedAt < 0)) throw new RangeError(where + 'invalid access metadata.');
    const user = { uid, name: name.trim(), ghlUserId, slackUserId, deskAdmin, roles: [...new Set(roles)], active, ...(accessManaged !== undefined && { accessManaged }), ...(accessRevokedAt !== undefined && { accessRevokedAt }), ...(deactivatedAt !== undefined && { deactivatedAt }) };
    for (const field of Object.keys(seen)) {
      if (user[field] === null) continue;
      if (seen[field].has(user[field])) throw new RangeError(where + 'duplicate ' + field + '.');
      seen[field].add(user[field]);
    }
    return user;
  });
}

export function createDirectory(users = [], configured = users.length > 0, managed = false) {
  const index = field => new Map(users.filter(user => user[field]).map(user => [user[field], user]));
  const byUid = index('uid'), bySlack = index('slackUserId'), byGhl = index('ghlUserId');
  const live = user => (user?.active ? user : null);
  return {
    // Deactivated people stay in the directory so a revoked ID is never mistaken for an unknown one.
    revokedGhl: id => byGhl.get(id)?.active === false,
    revokedSlack: id => bySlack.get(id)?.active === false,
    activeAdmins: () => users.filter(user => user.active && user.roles.includes('admin')),
    users,
    empty: users.length === 0, configured, managed,
    knownSlack: id => bySlack.get(id) || null,
    knownGhl: id => byGhl.get(id) || null,
    userByUid: id => live(byUid.get(id)),
    userBySlack: id => live(bySlack.get(id)),
    userByGhl: id => live(byGhl.get(id)),
    slackUsers: () => users.filter(slackOn).map(user => user.slackUserId),
    slackAdmins: () => users.filter(user => slackOn(user) && user.roles.includes('admin')).map(user => user.slackUserId),
  };
}

let caches = new WeakMap();
export const clearUsersCache = () => { caches = new WeakMap(); };

export function usersFromEnv(env) {
  const text = env.A2Z_USERS?.trim();
  if (!text) return [];
  try { return parseUsers(JSON.parse(text)); }
  catch { console.error('A2Z_USERS is invalid. Using no env users.'); return []; }
}

// Initial admin editor migration: preserve legacy individual access before the directory becomes authoritative.
export function initialUsers(env, existing = usersFromEnv(env)) {
  const split = value => String(value || '').split(/[\s,]+/).filter(Boolean);
  const ghl = split(env.GHL_MARKETPLACE_ALLOWED_USERS).filter(id => GHL_ID.test(id));
  const slack = split(env.SLACK_ALLOWED_USERS).filter(id => SLACK_ID.test(id));
  const admin = new Set(split(env.GHL_MARKETPLACE_ADMIN_USERS));
  const mail = new Set(split(env.GHL_MARKETPLACE_MAIL_USERS));
  const slackAdmin = new Set(split(env.A2Z_SLACK_ADMIN_USERS));
  let links = {};
  try { links = JSON.parse(env.VOICE_SLACK_LINKS || '{}') || {}; } catch { /* unmapped accounts can be linked manually */ }
  const id = value => newUid(createHash('sha256').update(value).digest());
  const people = existing.map(user => ({ ...user }));
  for (const ghlUserId of ghl) {
    if (people.some(user => user.ghlUserId === ghlUserId)) continue;
    const slackUserId = slack.find(user => Object.entries(links).some(([key, value]) => key.split(':')[1] === user && value === ghlUserId)) || null;
    const linked = slackUserId && people.find(user => user.slackUserId === slackUserId);
    const roles = [...(admin.has(ghlUserId) || slackAdmin.has(slackUserId) ? ['admin'] : []), ...(mail.has(ghlUserId) ? ['mailbox'] : [])];
    if (linked && !linked.ghlUserId) {
      linked.ghlUserId = ghlUserId;
      if (!linked.accessManaged) {
        linked.roles = [...new Set([...(linked.roles || []), ...roles])];
        linked.deskAdmin ||= admin.has(ghlUserId);
      }
    } else people.push({ uid: id('ghl:' + ghlUserId), name: ghlUserId, ghlUserId, slackUserId: linked ? null : slackUserId,
      active: true, deskAdmin: admin.has(ghlUserId), roles });
  }
  for (const slackUserId of slack) if (!people.some(user => user.slackUserId === slackUserId)) people.push({ uid: id('slack:' + slackUserId), name: slackUserId, slackUserId, active: true, roles: slackAdmin.has(slackUserId) ? ['admin'] : [] });
  return parseUsers(people);
}

// fresh: read the store now, not the copy of a few seconds ago. For checks that must see a person turned off at once.
export async function loadDirectory({ env = process.env, openStore, now = Date.now(), strict = false, fresh = false } = {}) {
  const signature = env.A2Z_USERS || '';
  const previous = caches.get(env);
  const matches = previous?.signature === signature && previous.hasStore === Boolean(openStore);
  if (matches && previous.until > now && previous.error && strict) throw previous.error;
  if (!fresh && matches && previous.until > now && previous.directory && (!strict || previous.verified)) return previous.directory;
  if (matches && previous.pending && now - previous.started < DIRECTORY_PENDING_MS && (!strict || previous.strict)) return waitForDirectory(previous, now);
  let loads = directoryLoads.get(env);
  if (!loads) { loads = new Set(); directoryLoads.set(env, loads); }
  if (loads.size >= 2) throw new Error('User directory is unavailable.');
  const entry = { signature, hasStore: Boolean(openStore), strict, verified: true, started: now };
  loads.add(entry);
  caches.set(env, entry);
  entry.pending = (async () => {
    let users = null, managed = false;
    if (openStore) {
      try {
        const state = (await (await openStore()).getWithMetadata('config:users'))?.data;
        const value = state?.versions?.[0]?.value;
        if (value !== undefined && value !== null) { users = parseUsers(value); managed = state.managed === true; }
      } catch (error) {
        entry.verified = false;
        if (strict || isLocked(error)) { entry.error = error; entry.until = now + 1000; throw error; }
        console.error(error instanceof RangeError ? 'config:users is invalid. Using A2Z_USERS.' : 'config:users is unavailable. Using A2Z_USERS.');
      }
    }
    if (caches.get(env) !== entry) throw new Error('User directory lookup expired.');
    entry.directory = createDirectory(users || usersFromEnv(env), users !== null || Boolean(signature), managed);
    entry.until = now + TTL;
    return entry.directory;
  })().finally(() => { entry.pending = null; loads.delete(entry); });
  return waitForDirectory(entry, now);
}

// Once the directory has users, the shared dashboard key no longer stands in for a person on Desk actions and voice.
// A2Z_LEGACY_SHARED_KEY=1 is the explicit, temporary opt-out. An empty directory (not yet rolled out) keeps the old behavior.
export const sharedKeyAllowed = (directory, env) => directory.empty || env.A2Z_LEGACY_SHARED_KEY === '1';

const envIds = value => (value || '').split(/[\s,]+/).filter(id => SLACK_ID.test(id));

// Slack users who may talk to JARVIS: directory users with a Slack ID, plus SLACK_ALLOWED_USERS (unlinked, read only).
export const slackAllowed = (directory, env) => directory.managed ? directory.slackUsers() : [...new Set([...directory.slackUsers(), ...envIds(env.SLACK_ALLOWED_USERS).filter(id => !directory.knownSlack(id) || slackOn(directory.knownSlack(id)))])];

// Slack users who may request an admin link. The directory decides once it has users; until then the env lists do.
export function slackAdmins(directory, env) {
  if (directory.managed || !directory.empty) return directory.slackAdmins();
  const allowed = envIds(env.SLACK_ALLOWED_USERS);
  return envIds(env.A2Z_SLACK_ADMIN_USERS).filter(id => allowed.includes(id));
}

// Resolves who is acting. Order: HighLevel sign-in, then the Slack sender, then ESTIMATING_DASHBOARD_USER_ID.
// Returns { uid, deskActor, chatIdentity, deskAccess, unlinked, logKey }.
// deskActor: the HighLevel user ID sent to the Desk. chatIdentity: the memory namespace.
// deskAccess: access with admin narrowed to deskAdmin for mapped users (Desk writes need it).
// When the directory has no match the result is exactly the legacy behavior, so existing setups keep working.
export function resolveActor(access, env, directory = createDirectory()) {
  const configured = env.ESTIMATING_DASHBOARD_USER_ID?.trim();
  const dashboardId = GHL_ID.test(configured || '') ? configured : null;
  const mapped = (user, deskActor) => ({ uid: user.uid, deskActor, chatIdentity: user.uid, unlinked: false, logKey: user.uid,
    deskAccess: { ...access, admin: Boolean(access?.admin && user.deskAdmin) } });
  const legacy = (deskActor, chatIdentity, shared = false) => ({ uid: null, deskActor, chatIdentity, deskAccess: access, unlinked: false,
    shared, sharedAllowed: sharedKeyAllowed(directory, env),
    logKey: chatIdentity ? (chatIdentity.startsWith('dashboard:') ? 'dashboard' : 'highlevel') : 'anonymous' });
  const revoked = () => ({ uid: null, deskActor: null, chatIdentity: null, unlinked: false, denied: 'revoked', logKey: 'revoked',
    deskAccess: { ...access, admin: false, mailbox: false } });

  // The owner key (DONUT_KEY) acts as the configured Desk operator. Not shared, so it is not refused like the dashboard key.
  // A revoked operator is still denied. With no operator configured there is no Desk identity, same as before.
  if (access?.donut) {
    if (dashboardId && directory.revokedGhl(dashboardId)) return revoked();
    const owner = dashboardId && directory.userByGhl(dashboardId);
    return owner ? mapped(owner, dashboardId) : legacy(dashboardId, dashboardId && 'dashboard:' + dashboardId);
  }
  if (access?.userId) {
    if (directory.revokedGhl(access.userId)) return revoked();
    const user = directory.userByGhl(access.userId);
    return user ? mapped(user, access.userId) : legacy(access.userId, access.userId);
  }
  if (access?.slackUserId && !directory.empty) {
    if (directory.revokedSlack(access.slackUserId)) return { ...revoked(), unlinked: true }; // still unlinked for existing callers
    const user = directory.userBySlack(access.slackUserId);
    if (user) return mapped(user, user.ghlUserId);
    return { uid: null, deskActor: null, chatIdentity: 'slack:' + access.slackUserId, unlinked: true, logKey: 'slack-unlinked',
      deskAccess: { ...access, admin: false } };
  }
  const deskActor = access?.admin && dashboardId ? dashboardId : null;
  if (deskActor && directory.revokedGhl(deskActor)) return revoked();
  const user = deskActor && directory.userByGhl(deskActor);
  return user ? { ...mapped(user, deskActor), shared: true, sharedAllowed: sharedKeyAllowed(directory, env) }
    : legacy(deskActor, deskActor && 'dashboard:' + deskActor, true);
}

// What this resolved person may do, in one place. Each flag is the existing per-system rule, not a new tier:
// report = the same operating report the dashboard shows any signed-in person; deskRead = Desk access list (any role);
// deskWrite = Jose admin AND the directory deskAdmin flag; mailbox = the sign-in's own mailbox flag.
// A role named senior-admin grants nothing here: Jose has no definition for it (see docs/MULTI-USER-ROLLOUT.md).
export function permissionsOf(who, access = {}) {
  const blocked = Boolean(who.denied || who.unlinked || (who.shared && !who.sharedAllowed));
  return {
    report: !who.denied && !who.unlinked && !(who.shared && !who.sharedAllowed),
    deskRead: !blocked && Boolean(who.deskActor),
    deskWrite: !blocked && Boolean(who.deskActor) && Boolean(who.deskAccess?.admin),
    mailbox: !who.denied && !who.unlinked && Boolean(access?.mailbox),
  };
}

// The sentence to show when an action is refused for identity reasons, or null when the person may proceed.
export const identityRefusal = who => who.denied ? REVOKED : who.unlinked ? UNLINKED_SLACK
  : who.shared && !who.sharedAllowed ? SHARED_KEY_DENIED : null;

// For a shared-key session refused for identity, the action the chat shows so the person can sign in as themselves.
// A2Z_SIGNIN_URL (optional, https only) is where that sign-in starts, for example the HighLevel Custom Page. Without it the text says where to go.
// Revoked or unlinked people get no action: an admin has to change their access first.
export function signInAction(who, env = {}) {
  if (!(who?.shared && !who.sharedAllowed)) return null;
  let url = null;
  try { const parsed = new URL(env.A2Z_SIGNIN_URL || ''); if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) url = parsed.href; } catch { /* no URL configured */ }
  return { kind: 'personal', label: 'Sign in as yourself', ...(url ? { url } : {}),
    text: 'This browser is using the shared dashboard key, so I cannot read your Desk jobs. Open A2Z Operations from its HighLevel Custom Page, or use your Slack link, then ask again.' };
}
