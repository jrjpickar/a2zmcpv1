import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ttl = 30 * 60;
// "Stay signed in". The version is part of the signed text, so a short session cannot be changed into a long one.
const rememberTtl = 30 * 86400;
const lifetime = version => (version === 'v3' ? rememberTtl : ttl);
const name = '__Host-a2z-admin';
const sign = (body, key) => createHmac('sha256', key).update('a2z-admin-session:' + body).digest('base64url');
const equal = (a, b) => a?.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const hash = token => createHash('sha256').update(token).digest('hex');
const cookie = (value, age) => name + '=' + value + '; Max-Age=' + age + '; Path=/; Secure; HttpOnly; SameSite=Strict';

export function adminOrigin(env) {
  try {
    const configured = (env.A2Z_ADMIN_ORIGIN || env.VOICE_ORIGIN)?.trim();
    const url = new URL(configured);
    if (url.protocol === 'https:' && url.origin === configured.replace(/\/$/, '')) return url.origin;
  } catch { /* configuration missing */ }
  return null;
}

export async function issueAdminLink(store, env, user) {
  const origin = adminOrigin(env);
  if (!origin) return { error: 'Set A2Z_ADMIN_ORIGIN to the published dashboard HTTPS origin on the Slack worker (for example https://your-site.netlify.app).' };
  if (!env.DASHBOARD_KEY || env.DASHBOARD_KEY.length < 24) return { error: 'Set DASHBOARD_KEY on the Slack worker to the same dashboard key used by the dashboard (at least 24 characters).' };
  const token = user + '.' + randomBytes(32).toString('base64url');
  await store.setJSON('admin-link/' + user, { digest: hash(token), expiresAt: Date.now() + 300000, issuedAt: Date.now() });
  return { link: origin + '/admin-link.html#ticket=' + token };
}

// signingKey(user) lets the caller sign the owner's session with the owner signing key instead of the dashboard key.
// A link issued before the person was offboarded is refused.
export async function redeemAdminLink(store, key, token, allowed, signingKey = () => key, directory) {
  const [, user] = /^([UW][A-Z0-9]{2,20})\.[A-Za-z0-9_-]{43}$/.exec(String(token || '')) || [];
  if (!allowed.includes(user)) return null;
  const name = 'admin-link/' + user;
  const entry = await store.getWithMetadata(name, { type: 'json' });
  const revoked = directory?.userBySlack(user)?.accessRevokedAt || 0;
  if (revoked && (!entry?.data?.issuedAt || entry.data.issuedAt < revoked)) return null;
  if (!entry?.data?.digest || entry.data.expiresAt < Date.now() || !equal(entry.data.digest, hash(token))) return null;
  const result = await store.setJSON(name, {}, { onlyIfMatch: entry.etag });
  if (result?.modified !== true) return null;
  return newAdminSession(signingKey(user), user);
}

export function newAdminSession(key, slackUserId, remember = false) {
  const issuedAt = Date.now(), version = remember ? 'v3' : 'v2';
  const body = version + '.' + issuedAt + '.' + randomBytes(16).toString('base64url') + '.' + (slackUserId || 'key');
  return cookie(body + '.' + sign(body, key), lifetime(version));
}

export const clearAdminSession = () => cookie('', 0);

export function adminSessionIdentity(request, key) {
  const value = request.headers.get('cookie')?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  const match = /^(v[23])\.(\d{13})\.([A-Za-z0-9_-]{22})\.([UW][A-Z0-9]{2,20}|key)\.([A-Za-z0-9_-]{43})$/.exec(value || '');
  if (!match) return null;
  const [, version, issuedAt, nonce, who, signature] = match;
  if (Number(issuedAt) + lifetime(version) * 1000 <= Date.now()) return null;
  return equal(signature, sign([version, issuedAt, nonce, who].join('.'), key))
    ? { slackUserId: who === 'key' ? undefined : who, issuedAt: Number(issuedAt), remembered: version === 'v3' } : null;
}

export function slackAdminUsers(env) {
  const allowed = (env.SLACK_ALLOWED_USERS || '').split(/[\s,]+/);
  return (env.A2Z_SLACK_ADMIN_USERS || '').split(/[\s,]+/).filter(id => /^[UW][A-Z0-9]{2,20}$/.test(id) && allowed.includes(id));
}

export const adminSessionAuthorized = (request, key) => Boolean(adminSessionIdentity(request, key));
