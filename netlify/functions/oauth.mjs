// The sign-in pages and token endpoint behind /mcp/jose. The rules are in lib/oauth.mjs.
import { guessingBlocked, wrongKey } from './lib/auth-limit.mjs';
import { json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { keyAuth } from './lib/user-keys.mjs';
import { authorizeRequest, exchange, issueCode, OAuthError, oauthReady, redirectTo, register, resourceMetadata, serverMetadata } from './lib/oauth.mjs';

const escape = value => String(value).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];
const STYLE = ':root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:20px;background:#0b0e0c;color:#f3f0ea;font:16px/1.5 system-ui,sans-serif}' +
  'main{width:min(26rem,100%);padding:24px;border:1px solid #2b342c;border-radius:18px;background:#101411}h1{font-size:1.3rem;margin:0 0 8px}p{margin:0 0 16px;color:#c3cbc3}label{display:block;margin-bottom:6px;font-weight:600}' +
  'input{width:100%;min-height:48px;padding:0 12px;font:inherit;border:1px solid #445046;border-radius:10px;background:#0b0e0c;color:inherit}button{width:100%;min-height:48px;margin-top:14px;border:0;border-radius:10px;background:#7bd6a4;color:#07140d;font:inherit;font-weight:700}' +
  '.error{padding:10px 12px;border:1px solid #ff8585;border-radius:10px;color:#ffb3b3}small{display:block;margin-top:14px;color:#98a298}:focus-visible{outline:3px solid #fff;outline-offset:2px}';

function page(body, status = 200, target = '') {
  return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Jose</title><style>' + STYLE + '</style></head><body><main>' + body + '</main></body></html>', { status, headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" + (target ? ' ' + new URL(target).origin : '') } });
}
const problem = text => page('<h1>Jose could not connect</h1><p class="error" role="alert">' + escape(text) + '</p>', 400);
function form(params, request, error = '') {
  const host = new URL(request.redirect).hostname;
  const where = ['localhost', '127.0.0.1'].includes(host) ? 'a program on this computer' : /chatgpt/.test(host) ? 'ChatGPT' : 'Claude';
  return page('<h1>Connect Jose to ' + where + '</h1><p>' + where[0].toUpperCase() + where.slice(1) + ' will be able to use Jose as you, with your A2Z permissions. Continue only if you started this yourself.</p>' +
    (error ? '<p class="error" role="alert">' + escape(error) + '</p>' : '') + '<form method="post" action="/oauth/authorize">' +
    FIELDS.filter(name => params.get(name) !== null).map(name => '<input type="hidden" name="' + name + '" value="' + escape(params.get(name)) + '">').join('') +
    '<label for="key">Your A2Z key</label><input id="key" name="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus><button>Connect</button></form>' +
    '<small>An administrator makes your key in the dashboard under Admin, Keys. It is checked here and is never given to the chat app.</small>', error ? 401 : 200, request.redirect);
}

async function bodyText(request, limit = 12000) {
  if (Number(request.headers.get('content-length')) > limit) throw new OAuthError('invalid_request', 'Request too large.', 413);
  const text = await request.text();
  if (text.length > limit) throw new OAuthError('invalid_request', 'Request too large.', 413);
  return text;
}
const move = (redirect, values) => new Response(null, { status: 303, headers: { Location: redirectTo(redirect, values), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });

export default async (request, { env = process.env, openStore } = {}) => {
  const { pathname, origin, searchParams } = new URL(request.url);
  const store = openStore || (() => openJarvisStore(env));
  const only = method => json({ error: method + ' required' }, 405, { Allow: method });
  if (!oauthReady(env)) return json({ error: 'Not set up' }, 503);
  if (pathname.startsWith('/.well-known/')) {
    if (request.method !== 'GET') return only('GET');
    return json(pathname.includes('protected-resource') ? resourceMetadata(origin) : serverMetadata(origin), 200, { 'Access-Control-Allow-Origin': '*' });
  }
  try {
    if (pathname === '/oauth/authorize') {
      if (!['GET', 'POST'].includes(request.method)) return only('GET');
      const params = request.method === 'GET' ? searchParams : new URLSearchParams(await bodyText(request));
      let wanted;
      try { wanted = authorizeRequest(env, params, origin); }
      catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        return error.redirect ? move(error.redirect, { error: error.code, error_description: error.message, state: error.state, iss: origin }) : problem(error.message);
      }
      if (request.method === 'GET') return form(params, wanted);
      if (guessingBlocked(request)) return form(params, wanted, 'Too many wrong keys. Try again in a minute.');
      const key = (params.get('key') || '').trim();
      const headers = /^[\w-]{20,80}$/.test(key) ? { authorization: 'Bearer ' + key } : {};
      const auth = await keyAuth(new Request(origin, { headers }), { env, openStore: store });
      if (!auth) { wrongKey(request, key); return form(params, wanted, 'That key does not work. Use your own A2Z key, which starts with a2z_.'); }
      return move(wanted.redirect, { code: issueCode(env, wanted, auth.user.keyId, origin), state: wanted.state, iss: origin });
    }
    if (request.method !== 'POST') return only('POST');
    if (pathname === '/oauth/register') {
      let body;
      try { body = JSON.parse(await bodyText(request)); } catch (error) { if (error instanceof OAuthError) throw error; throw new OAuthError('invalid_client_metadata', 'Expected JSON.'); }
      return json(register(env, body), 201);
    }
    if (pathname === '/oauth/token') return json(await exchange(env, new URLSearchParams(await bodyText(request)), { openStore: store }), 200, { Pragma: 'no-cache' });
    return json({ error: 'Not found' }, 404);
  } catch (error) {
    if (error instanceof OAuthError) return json({ error: error.code, error_description: error.message }, error.status);
    console.error('OAuth request failed.');
    return json({ error: 'server_error' }, 500);
  }
};
// Netlify reads this without running the file, so the paths are written out in full. A test keeps them equal to RESOURCE_PATH.
export const config = { path: ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp/jose', '/.well-known/oauth-authorization-server',
  '/oauth/register', '/oauth/authorize', '/oauth/token'], rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
