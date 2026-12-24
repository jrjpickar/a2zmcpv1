// Sign-in for chat apps that cannot send an A2Z key (ChatGPT) or prefer a sign-in page (Claude). OAuth 2.1 with PKCE, for /mcp/jose only.
//
// The person proves who they are with their own A2Z key (user-keys.mjs) on our page. The chat app never sees that key. It gets a
// one hour access token and a rotating refresh token, both tied to that key: when the key is revoked or expires, or the person is
// deactivated or loses a role, the connection follows at once, because every call looks the key up again.
// Client IDs, codes and tokens are signed with a key derived from MCP_KEY, so changing MCP_KEY ends every connection.
// One record per connection (oauth/grant/<id>) makes a code single use and rotates the refresh token. It holds no secret.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { accessByKeyId } from './user-keys.mjs';

export const RESOURCE_PATH = '/mcp/jose';
export const ACCESS_PREFIX = 'a2zo_';
export const SCOPES_SUPPORTED = ['a2z', 'offline_access'];
export const CODE_MS = 120000, ACCESS_MS = 3600000, REFRESH_MS = 60 * 86400000, GRACE_MS = 60000;
const LOOPBACK = new Set(['localhost', '127.0.0.1']);

export class OAuthError extends Error {
  constructor(code, description, status = 400) { super(description); this.code = code; this.status = status; }
}

export const oauthReady = env => (env.MCP_KEY || '').length >= 16;
const secret = env => Buffer.from(hkdfSync('sha256', env.MCP_KEY, 'a2z-oauth', 'signing v1', 32));
const mac = (env, kind, body) => createHmac('sha256', secret(env)).update('a2z-oauth-v1.' + kind + '.' + body).digest();
const hash = value => createHash('sha256').update(value).digest('base64url');
const id = () => randomBytes(18).toString('base64url');

function sign(env, kind, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return body + '.' + mac(env, kind, body).toString('base64url');
}
function open(env, kind, token) {
  const match = typeof token === 'string' && token.length <= 4096 && /^([\w-]+)\.([\w-]{43})$/.exec(token);
  if (!match || !oauthReady(env)) return null;
  const given = Buffer.from(match[2], 'base64url'), want = mac(env, kind, match[1]);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  try { return JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')); } catch { return null; }
}

// Registration is open, as ChatGPT and Claude need, so the only places a code may go are theirs or a program on the person's own computer.
export function redirectAllowed(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.href.length > 500 || url.username || url.password || url.hash) return false;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' || url.port || url.search) return false;
  if (['claude.ai', 'claude.com'].includes(url.hostname)) return url.pathname === '/api/mcp/auth_callback';
  return url.hostname === 'chatgpt.com' && (url.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[\w-]{1,200}$/.test(url.pathname));
}

export const resourceMetadata = origin => ({ resource: origin + RESOURCE_PATH, authorization_servers: [origin], scopes_supported: SCOPES_SUPPORTED,
  bearer_methods_supported: ['header'], resource_name: 'A2Z Jose' });
export const serverMetadata = origin => ({ issuer: origin, authorization_endpoint: origin + '/oauth/authorize', token_endpoint: origin + '/oauth/token',
  registration_endpoint: origin + '/oauth/register', response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: SCOPES_SUPPORTED,
  authorization_response_iss_parameter_supported: true });
export const challenge = origin => 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource' + RESOURCE_PATH + '", scope="a2z"';

export function register(env, body) {
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(uri => typeof uri === 'string' && redirectAllowed(uri))) {
    throw new OAuthError('invalid_redirect_uri', 'Only ChatGPT, Claude and programs on your own computer can connect.');
  }
  const name = typeof body.client_name === 'string' ? body.client_name.replace(/[^\w .()-]/g, '').trim().slice(0, 60) : '';
  return { client_id: sign(env, 'client', { r: uris, n: name }), client_name: name || 'Chat app', redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
}

// Checks an authorization request. A bad client or redirect must never be redirected to, so redirect is false for those.
export function authorizeRequest(env, params, origin) {
  const client = open(env, 'client', params.get('client_id'));
  const redirect = params.get('redirect_uri') || (client?.r.length === 1 ? client.r[0] : '');
  if (!client || !client.r.includes(redirect) || !redirectAllowed(redirect)) throw Object.assign(new OAuthError('invalid_client', 'This connection request is not valid. Start again from Claude or ChatGPT.'), { redirect: null });
  const refuse = (code, text) => { throw Object.assign(new OAuthError(code, text), { redirect, state: params.get('state') }); };
  if (params.get('response_type') !== 'code') refuse('unsupported_response_type', 'Only the code flow is supported.');
  if (params.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(params.get('code_challenge') || '')) refuse('invalid_request', 'PKCE with S256 is required.');
  if ((params.get('state') || '').length > 2000) refuse('invalid_request', 'State is too long.');
  if (params.get('resource') && params.get('resource') !== origin + RESOURCE_PATH) refuse('invalid_target', 'Unknown resource.');
  return { client, clientId: params.get('client_id'), redirect, state: params.get('state'), codeChallenge: params.get('code_challenge') };
}

export const issueCode = (env, request, keyId, origin, now = Date.now()) => sign(env, 'code', { k: keyId, c: hash(request.clientId), r: request.redirect,
  h: request.codeChallenge, a: origin + RESOURCE_PATH, g: id(), x: now + CODE_MS });

export function redirectTo(redirect, values) {
  const url = new URL(redirect);
  for (const [name, value] of Object.entries(values)) if (value !== null && value !== undefined) url.searchParams.set(name, value);
  return url.href;
}

const tokens = (env, { k, g, c, a, n }, now) => ({
  access_token: ACCESS_PREFIX + sign(env, 'access', { k, a, x: now + ACCESS_MS }), token_type: 'Bearer', expires_in: ACCESS_MS / 1000, scope: SCOPES_SUPPORTED.join(' '),
  refresh_token: sign(env, 'refresh', { k, g, c, a, n, x: now + REFRESH_MS }),
});
const grantKey = grant => 'oauth/grant/' + grant;
const invalidGrant = () => new OAuthError('invalid_grant', 'This sign-in is no longer valid. Connect again.');

export async function exchange(env, params, { openStore, now = Date.now() }) {
  const clientId = params.get('client_id') || '';
  if (!open(env, 'client', clientId)) throw new OAuthError('invalid_client', 'Unknown client.', 401);
  const type = params.get('grant_type');
  if (!['authorization_code', 'refresh_token'].includes(type)) throw new OAuthError('unsupported_grant_type', 'Unsupported grant type.');
  const code = type === 'authorization_code';
  const grant = open(env, code ? 'code' : 'refresh', params.get(code ? 'code' : 'refresh_token'));
  if (!grant || !(grant.x > now) || grant.c !== hash(clientId)) throw invalidGrant();
  if (params.get('resource') && params.get('resource') !== grant.a) throw new OAuthError('invalid_target', 'Unknown resource.');
  if (code && (params.get('redirect_uri') !== grant.r || !/^[\w.~-]{43,128}$/.test(params.get('code_verifier') || '') || hash(params.get('code_verifier')) !== grant.h)) throw invalidGrant();
  if (!await accessByKeyId(grant.k, { env, openStore, now })) throw invalidGrant();
  const store = await openStore(), key = grantKey(grant.g);
  if (code) {
    const saved = await store.setJSON(key, { n: 1, at: now }, { onlyIfNew: true });
    // A code that comes back a second time may have been stolen, so what it opened is closed too.
    if (!saved.modified) { await store.delete(key); await store.setJSON(key, { n: 0, at: now, ended: true }, { onlyIfNew: true }); throw invalidGrant(); }
    return tokens(env, { ...grant, n: 1 }, now);
  }
  const record = await store.getWithMetadata(key, { type: 'json' });
  if (!record || record.data.ended) throw invalidGrant();
  // The app may not have received the last answer. For a minute the token before it still works; after that, reuse ends the connection.
  if (grant.n === record.data.n - 1 && now - record.data.at < GRACE_MS) return tokens(env, { ...grant, n: record.data.n }, now);
  if (grant.n !== record.data.n) {
    await store.setJSON(key, { ...record.data, ended: true }, { onlyIfMatch: record.etag });
    throw invalidGrant();
  }
  const saved = await store.setJSON(key, { n: grant.n + 1, at: now }, { onlyIfMatch: record.etag });
  if (!saved.modified) throw new OAuthError('temporarily_unavailable', 'Try again.', 503);
  return tokens(env, { ...grant, n: grant.n + 1 }, now);
}

// MCP side: the same answer a person key gives, or null (401).
export async function oauthAuth(token, resource, { env, openStore, now = Date.now() }) {
  if (!token.startsWith(ACCESS_PREFIX)) return null;
  const grant = open(env, 'access', token.slice(ACCESS_PREFIX.length));
  return grant && grant.x > now && grant.a === resource ? accessByKeyId(grant.k, { env, openStore, now }) : null;
}
