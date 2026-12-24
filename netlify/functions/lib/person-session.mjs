// Sign in to the dashboard and Call Jose with your own a2z_ key (the one from Admin > Keys).
// The key is sent once. The device keeps only this HttpOnly cookie, which names the key by its ID and never holds the key.
// Every request looks the key and the person up again, so revoking the key, its expiry, or turning the person off signs the device out,
// and a change in Admin > People counts at once. The session never gives more than the key: no admin role on the key, no admin here.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { loadDirectory } from './users.mjs';

const name = '__Host-a2z-person';
const SHORT = 8 * 3600, LONG = 30 * 86400;
const lifetime = kind => (kind === 'r' ? LONG : SHORT);
const secretOf = env => ((env.GHL_SESSION_SECRET || '').length >= 32 ? env.GHL_SESSION_SECRET : null);
const sign = (body, secret) => createHmac('sha256', secret).update('a2z-person-session-v1:' + body).digest();
// Lax, so a link from Slack or the home screen icon opens signed in. Changes need a same-origin request (personAccess below).
const cookie = (value, age) => name + '=' + value + '; Max-Age=' + age + '; Path=/; Secure; HttpOnly; SameSite=Lax';
export const clearPersonSession = () => cookie('', 0);

function readCookie(request) {
  return (request.headers.get('cookie') || '').split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1) || null;
}
export const hasPersonCookie = request => Boolean(readCookie(request));

// What people paste often brings spaces, a line break or quotes with it.
export const cleanKey = value => String(value ?? '').replace(/^\s*Bearer\s+/i, '').replace(/[\s"'`“”‘’]/g, '');
export const isPersonKey = value => cleanKey(value).startsWith('a2z_');

const REFUSED = 'That key did not work. Copy the whole key and try again. If it still fails, it may be expired or turned off: ask your admin for a new one.';

// identify(user, env, directory) is marketplaceIdentity from dashboard-auth.mjs, so a person has the same access here as in HighLevel.
async function identityOf(access, { env, openStore, now, identify }) {
  const { user } = access;
  if (!user.ghlUserId) return null;
  const directory = await loadDirectory({ env, openStore, now, strict: true });
  const identity = identify({ userId: user.ghlUserId, companyId: env.GHL_MARKETPLACE_COMPANY_ID, activeLocation: env.GHL_LOCATION_ID }, env, directory);
  if (!identity) return null;
  const admin = Boolean(identity.admin && user.roles.includes('admin'));
  return { ...identity, admin, ...(!admin && { limited: true }), personal: true };
}

// { cookie, name } or { error, status }.
export async function signInWithKey(value, { env, openStore, remember = true, now = Date.now(), identify }) {
  const key = cleanKey(value), secret = secretOf(env);
  if (!secret) return { status: 503, error: 'Personal sign-in is not set up on this server.' };
  if (!/^a2z_[\w-]{16,76}$/.test(key)) return { status: 401, error: REFUSED };
  const { keyAuth } = await import('./user-keys.mjs');
  const access = await keyAuth(new Request('http://localhost/', { headers: { authorization: 'Bearer ' + key } }), { env, openStore, now });
  if (!access) return { status: 401, error: REFUSED };
  if (!access.user.ghlUserId) return { status: 403, error: 'Your key is right, but your account is not linked to HighLevel yet. Ask your admin to link it in Admin > People.' };
  let identity;
  try { identity = await identityOf(access, { env, openStore, now, identify }); }
  catch { return { status: 503, error: 'Sign-in is not available right now. Try again in a minute.' }; }
  if (!identity) return { status: 403, error: 'Your key is right, but the app is not turned on for you. Ask your admin to turn on "Company numbers" in Admin > People.' };
  const body = [now, remember ? 'r' : 's', access.user.keyId].join('.');
  return { name: access.user.display, cookie: cookie(body + '.' + sign(body, secret).toString('base64url'), lifetime(remember ? 'r' : 's')) };
}

async function sessionKey(request, { env, openStore, now }) {
  const secret = secretOf(env);
  const match = /^((\d{13})\.([rs])\.(k_[a-z2-7]{8}))\.([\w-]{43})$/.exec(readCookie(request) || '');
  if (!secret || !openStore || !match) return null;
  const [, body, issuedAt, kind, keyId, signature] = match;
  if (!timingSafeEqual(Buffer.from(signature, 'base64url'), sign(body, secret))) return null;
  if (Number(issuedAt) > now + 60000 || Number(issuedAt) + lifetime(kind) * 1000 <= now) return null;
  const { accessByKeyId } = await import('./user-keys.mjs');
  return accessByKeyId(keyId, { env, openStore, now });
}

// The same shape as a HighLevel sign-in, or null.
export async function personAccess(request, { env, openStore, now = Date.now(), identify }) {
  if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('origin') !== new URL(request.url).origin) return null;
  try {
    const access = await sessionKey(request, { env, openStore, now });
    return access && await identityOf(access, { env, openStore, now, identify });
  } catch { return null; } // storage trouble never opens a door
}
