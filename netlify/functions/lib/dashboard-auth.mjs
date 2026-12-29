import { canOpenApp, currentAccess, loadDirectory, slackAdmins, slackAllowed } from './users.mjs';
import { openJarvisStore } from './jarvis-store.mjs';
import { adminSessionIdentity } from './admin-session.mjs';
import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { authorized } from './http.mjs';
import { guessingBlocked, wrongKey } from './auth-limit.mjs';
import { hasPersonCookie, personAccess } from './person-session.mjs';
import { verifiedSlackSender } from './slack-request-capability.mjs';

const lifetimeSeconds = 900;
const list = value => (value || '').split(',').map(item => item.trim()).filter(Boolean);

// The owner: one HighLevel user named in A2Z_OWNER_GHL_USER_ID, signed in through the HighLevel page. Not set: nobody is the owner.
export const isOwner = (access, env) => {
  const owner = env?.A2Z_OWNER_GHL_USER_ID?.trim();
  return Boolean(owner && access?.userId === owner && access.admin === true);
};

export function marketplaceIdentity(user, env, directory) {
  if (!env.GHL_APP_SHARED_SECRET || !env.GHL_SESSION_SECRET || env.GHL_SESSION_SECRET.length < 32 ||
      !env.GHL_MARKETPLACE_COMPANY_ID || !env.GHL_LOCATION_ID || typeof user?.userId !== 'string' ||
      user.companyId !== env.GHL_MARKETPLACE_COMPANY_ID || user.activeLocation !== env.GHL_LOCATION_ID ||
      !user.userId) return null;
  const known = directory?.knownGhl(user.userId);
  if (known && !known.active) return null;
  // The env allowlist still counts for people an admin has not saved in the editor yet (accessManaged). After that the directory decides.
  const listed = list(env.GHL_MARKETPLACE_ALLOWED_USERS).includes(user.userId);
  if (directory?.managed ? !known || !(canOpenApp(known) || (listed && !known.accessManaged)) : !listed) return null;
  const person = known;
  return {
    userId: user.userId,
    companyId: user.companyId,
    activeLocation: user.activeLocation,
    mailbox: person?.accessManaged ? person.roles.includes('mailbox') : Boolean(person?.roles.includes('mailbox') || list(env.GHL_MARKETPLACE_MAIL_USERS).includes(user.userId)),
    admin: person?.accessManaged ? person.roles.includes('admin') : Boolean(person?.roles.includes('admin') || list(env.GHL_MARKETPLACE_ADMIN_USERS).includes(user.userId)),
  };
}

// HighLevel Custom Pages send the CryptoJS passphrase format (OpenSSL salted AES-256-CBC).
export function decryptHighLevelContext(encrypted, secret) {
  const bytes = Buffer.from(encrypted, 'base64');
  if (bytes.length < 32 || bytes.length % 16 || bytes.subarray(0, 8).toString() !== 'Salted__') {
    throw new Error('Invalid HighLevel context');
  }
  const salt = bytes.subarray(8, 16);
  const password = Buffer.from(secret, 'utf8');
  const blocks = [];
  for (let previous = Buffer.alloc(0); blocks.length < 3;) {
    previous = createHash('md5').update(previous).update(password).update(salt).digest();
    blocks.push(previous);
  }
  const decipher = createDecipheriv('aes-256-cbc', Buffer.concat(blocks.slice(0, 2)), blocks[2]);
  // CBC has no tamper check. An edited block turns its neighbour into random bytes, so refuse text that is not valid UTF-8.
  // This makes tampering hard, not impossible: use the context for userId only, and look everything else up on the server.
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()])));
}

function sign(payload, secret) {
  return createHmac('sha256', secret).update('a2z-ghl-session-v1.' + payload).digest();
}

export function createMarketplaceSession(identity, env, now = Date.now()) {
  const expires = Math.floor(now / 1000) + lifetimeSeconds;
  const { userId, companyId, activeLocation } = identity;
  const payload = Buffer.from(JSON.stringify({ userId, companyId, activeLocation, expires, issuedAt: now })).toString('base64url');
  return { token: payload + '.' + sign(payload, env.GHL_SESSION_SECRET).toString('base64url'), expires };
}

// The page inside the HighLevel frame keeps its session in this cookie. Partitioned (CHIPS) ties it to the HighLevel site, so no other
// site's frame can use it. A cookie counts only when the page also sends "x-a2z-session: cookie": another site cannot add that header.
const sessionCookie = '__Host-a2z-ghl';
export const marketplaceCookie = (token, age = lifetimeSeconds) => sessionCookie + '=' + token + '; Max-Age=' + age + '; Path=/; Secure; HttpOnly; SameSite=None; Partitioned';
function sessionToken(request) {
  const header = request.headers.get('x-a2z-session');
  if (header !== 'cookie') return header;
  const found = (request.headers.get('cookie') || '').split(';').map(part => part.trim()).find(part => part.startsWith(sessionCookie + '='));
  return found ? found.slice(sessionCookie.length + 1) : null;
}

export function marketplaceSession(request, env = process.env, now = Date.now(), directory) {
  const token = sessionToken(request);
  if (!token || token.length > 2048 || !env.GHL_SESSION_SECRET || env.GHL_SESSION_SECRET.length < 32) return null;
  const match = /^([\w-]+)\.([\w-]{43})$/.exec(token);
  if (!match) return null;
  const [, payload, signature] = match;
  const supplied = Buffer.from(signature, 'base64url');
  if (!timingSafeEqual(supplied, sign(payload, env.GHL_SESSION_SECRET))) return null;
  try {
    const user = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(user.expires) || user.expires <= Math.floor(now / 1000)) return null;
    const person = directory?.userByGhl(user.userId);
    if (person?.accessRevokedAt && (!Number.isSafeInteger(user.issuedAt) || user.issuedAt < person.accessRevokedAt)) return null;
    return marketplaceIdentity(user, env, directory);
  } catch {
    return null;
  }
}

// DONUT_KEY: the owner's read and write key. 32 to 128 hex characters, set by the owner and never logged or stored by the app.
// It opens the full dashboard (admin view) and Call Jose, and acts as the configured Desk operator (ESTIMATING_DASHBOARD_USER_ID),
// so unlike the shared DASHBOARD_KEY it counts as a person. Not set or not valid hex: it does nothing.
export const donutKey = env => (/^[0-9a-f]{32,128}$/i.test(env?.DONUT_KEY || '') ? env.DONUT_KEY : null);

// Admin sessions for the owner are signed with this derived key, so a dashboard-key session can never pass as the owner and the reverse.
export const ownerSigningKey = env => (donutKey(env) ? 'donut-session:' + donutKey(env) : null);
// A dashboard key cannot sign a Slack identity. Slack sessions use a separate derived key.
export const slackSigningKey = env => env.SLACK_SIGNING_SECRET?.trim()
  ? createHmac('sha256', env.SLACK_SIGNING_SECRET.trim()).update('a2z-slack-admin-session-v1').digest('hex') : null;

// A Slack admin cookie is person-bound. It stops working once that person is no longer a Slack admin or was offboarded after it was issued.
const cookieRevoked = (identity, directory, env) => Boolean(identity?.slackUserId && directory &&
  (!slackAdmins(directory, env).includes(identity.slackUserId) || (directory.userBySlack(identity.slackUserId)?.accessRevokedAt || 0) > identity.issuedAt));

// Both the dashboard-key and the owner-key admin cookie, verified. Used to decide whether the directory must be loaded.
export const adminCookies = (request, env) => {
  const dashboard = env.DASHBOARD_KEY?.length >= 24 ? adminSessionIdentity(request, env.DASHBOARD_KEY) : null;
  const slackKey = slackSigningKey(env);
  const slack = slackKey ? adminSessionIdentity(request, slackKey) : null;
  return {
  adminCookie: dashboard && !dashboard.slackUserId ? dashboard : slack?.slackUserId ? slack : null,
  ownerCookie: ownerSigningKey(env) ? adminSessionIdentity(request, ownerSigningKey(env)) : null,
  };
};

// May this Slack-linked admin use mail? With no known person the credential itself decides, and callerMailbox still needs a person's address.
export function slackMailbox(slackUserId, directory, env) {
  const person = slackUserId && directory?.userBySlack(slackUserId);
  return person ? person.roles.includes('mailbox') || (!person.accessManaged && list(env.GHL_MARKETPLACE_MAIL_USERS).includes(person.ghlUserId)) : true;
}

export function dashboardAccess(request, env = process.env, directory) {
  if (request.headers.has('x-a2z-session')) return marketplaceSession(request, env, Date.now(), directory);
  const { adminCookie, ownerCookie } = adminCookies(request, env);
  if (cookieRevoked(adminCookie, directory, env) || cookieRevoked(ownerCookie, directory, env)) return null;
  const keyed = authorized(request, env.DASHBOARD_KEY, 'x-a2z-key');
  const owner = donutKey(env);
  if (!adminCookie && !keyed && owner && authorized(request, owner, 'x-a2z-key')) return { admin: true, mailbox: true, donut: true };
  // An owner session opened from Slack is still that person: their own mailbox and their own mailbox permission.
  if (!adminCookie && !keyed && ownerCookie) {
    const ownerId = env.A2Z_OWNER_GHL_USER_ID?.trim();
    const ownerPerson = ownerCookie.slackUserId && directory?.userBySlack(ownerCookie.slackUserId);
    const ownerBound = !ownerCookie.slackUserId || Boolean(ownerPerson?.ghlUserId === ownerId && ownerId);
    if (!ownerBound) return null;
    return { admin: true, mailbox: slackMailbox(ownerCookie.slackUserId, directory, env), donut: true, ownerBound,
      ...(ownerCookie.slackUserId ? { slackUserId: ownerCookie.slackUserId } : {}) };
  }
  if (!adminCookie && !keyed) return null;
  // The Slack worker calls JARVIS with the dashboard key and names the sender. Only a keyed call may name one.
  const slackUserId = keyed && request.headers.get('x-a2z-slack-user');
  if (slackUserId && verifiedSlackSender(request) !== slackUserId) return null;
  if (slackUserId && directory && !slackAllowed(directory, env).includes(slackUserId)) {
    // Maintain legacy read-only behavior for unlinked worker requests, but deny explicitly inactive users.
    if (directory.managed || directory.knownSlack(slackUserId)) return null;
  }
  const verifiedSender = keyed && verifiedSlackSender(request);
  if (verifiedSender && verifiedSender === slackUserId && directory) {
    const person = directory.userBySlack(verifiedSender);
    if (!person) return null;
    const permissions = currentAccess(person, env);
    return { admin: slackAdmins(directory, env).includes(verifiedSender), mailbox: permissions.mailbox,
      slackUserId: verifiedSender };
  }
  const sender = adminCookie?.slackUserId || slackUserId;
  return { admin: true, mailbox: slackMailbox(sender, directory, env), ...(/^[UW][A-Z0-9]{2,20}$/.test(sender || '') ? { slackUserId: sender } : {}) };
}


// Private data requires an individually verified session. The shared dashboard
// key can sign ordinary admin cookies, so those cookies cannot identify a person.
export function personBoundAccess(request, access, env = process.env) {
  if (!access) return false;
  if (access.userId) return true; // Verified HighLevel or personal-key session.
  if (access.donut) {
    const owner = env.A2Z_OWNER_GHL_USER_ID?.trim(), operator = env.ESTIMATING_DASHBOARD_USER_ID?.trim();
    return Boolean(owner && owner === operator && access.ownerBound !== false &&
      (!access.slackUserId || access.ownerBound === true));
  }
  if (access.slackUserId && verifiedSlackSender(request) === access.slackUserId &&
      request.headers.get('x-a2z-slack-user') === access.slackUserId) return true;
  if (request.headers.has('x-a2z-slack-user') || request.headers.has('x-a2z-key') ||
      request.headers.has('x-a2z-session') || !access.slackUserId) return false;
  const { adminCookie, ownerCookie } = adminCookies(request, env);
  return Boolean((adminCookie?.slackUserId && adminCookie.slackUserId === access.slackUserId) ||
    (ownerCookie?.slackUserId && ownerCookie.slackUserId === access.slackUserId));
}

// A standalone dashboard credential represents one configured Desk operator.
// Keep this mapping server-side and separate from Marketplace identity.
export function deskActor(access, env) {
  if (access?.userId) return access.userId;
  const userId = env.ESTIMATING_DASHBOARD_USER_ID?.trim();
  return access?.admin && /^[\w-]{1,100}$/.test(userId || '') ? userId : null;
}

// Load the directory for person-bound credentials. The emergency dashboard key remains a service credential.
export async function accessDirectory(env, openStore) {
  const store = openStore || ((env.NETLIFY || env.SUPABASE_URL) ? () => openJarvisStore(env) : undefined);
  return loadDirectory({ env, openStore: store, strict: Boolean(store) });
}

export async function verifiedDashboardAccess(request, env = process.env, openStore) {
  const supplied = request.headers.get('x-a2z-key');
  if (supplied && guessingBlocked(request)) return null;
  const access = await checkedAccess(request, env, openStore);
  if (supplied && !access && !authorized(request, env.DASHBOARD_KEY, 'x-a2z-key') && !authorized(request, donutKey(env), 'x-a2z-key')) wrongKey(request, supplied);
  return access;
}

async function checkedAccess(request, env, openStore) {
  const { adminCookie, ownerCookie } = adminCookies(request, env);
  // Signed in with their own key. A key, an admin link or a HighLevel session in the same request goes first.
  if (!request.headers.has('x-a2z-session') && !request.headers.has('x-a2z-slack-user') && !request.headers.get('x-a2z-key') && !adminCookie && !ownerCookie && hasPersonCookie(request)) {
    return personAccess(request, { env, openStore: openStore || ((env.NETLIFY || env.SUPABASE_URL) ? () => openJarvisStore(env) : undefined), identify: marketplaceIdentity });
  }
  if (!request.headers.has('x-a2z-session') && !request.headers.has('x-a2z-slack-user') && !adminCookie?.slackUserId && !ownerCookie?.slackUserId) return dashboardAccess(request, env);
  try { return dashboardAccess(request, env, await accessDirectory(env, openStore)); } catch { return null; }
}

// Who may open the admin menu (users, keys, alerts, Jose configuration). With A2Z_OWNER_GHL_USER_ID set: only that person, through HighLevel,
// their own Slack admin link, or the owner key (DONUT_KEY). Other admins and the shared dashboard key are refused by the server, not just hidden.
// Not set: every admin, as before, so a missing setting cannot lock everyone out. The menu itself then says that it is not private yet.
export async function opensAdminMenu(request, access, env = process.env, openStore) {
  if (!access?.admin) return false;
  const owner = env.A2Z_OWNER_GHL_USER_ID?.trim();
  if (!owner || access.donut || isOwner(access, env)) return true;
  // A request header that names a Slack user is only a claim by whoever holds the dashboard key. Only a signed admin cookie counts here.
  if (!access.slackUserId || request.headers.has('x-a2z-slack-user') ||
      !personBoundAccess(request, access, env)) return false;
  try { return (await accessDirectory(env, openStore)).userBySlack(access.slackUserId)?.ghlUserId === owner; } catch { return false; }
}
