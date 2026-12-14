import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ttl = 30 * 60;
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
  await store.setJSON('admin-link/' + user, { digest: hash(token), expiresAt: Date.now() + 300000 });
  return { link: origin + '/admin-link.html#ticket=' + token };
}

// signingKey(user) lets the caller sign the owner's session with the owner signing key instead of the dashboard key.
export async function redeemAdminLink(store, key, token, allowed, signingKey = () => key) {
  const [, user] = /^([UW][A-Z0-9]{2,20})\.[A-Za-z0-9_-]{43}$/.exec(String(token || '')) || [];
  if (!allowed.includes(user)) return null;
  const name = 'admin-link/' + user;
  const entry = await store.getWithMetadata(name, { type: 'json' });
  if (!entry?.data?.digest || entry.data.expiresAt < Date.now() || !equal(entry.data.digest, hash(token))) return null;
  const result = await store.setJSON(name, {}, { onlyIfMatch: entry.etag });
  if (result?.modified !== true) return null;
  return newAdminSession(signingKey(user));
}

export function newAdminSession(key) {
  const body = (Math.floor(Date.now() / 1000) + ttl) + '.' + randomBytes(16).toString('base64url');
  return cookie(body + '.' + sign(body, key), ttl);
}

export const clearAdminSession = () => cookie('', 0);

export function adminSessionAuthorized(request, key) {
  const value = request.headers.get('cookie')?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  const match = /^(\d{10})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(value || '');
  if (!match || Number(match[1]) <= Date.now() / 1000) return false;
  return equal(match[3], sign(match[1] + '.' + match[2], key));
}

export function slackAdminUsers(env) {
  const allowed = (env.SLACK_ALLOWED_USERS || '').split(/[\s,]+/);
  return (env.A2Z_SLACK_ADMIN_USERS || '').split(/[\s,]+/).filter(id => /^[UW][A-Z0-9]{2,20}$/.test(id) && allowed.includes(id));
}
