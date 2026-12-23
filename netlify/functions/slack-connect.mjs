// Connect Slack: one page each person opens once, so slack_post and slack_reply can send as them.
// Public on purpose: Slack signs the person in, and the server links only the active directory person who owns that Slack user id,
// in the same workspace as SLACK_BOT_TOKEN. Nothing in the address can name a person. The token is never shown, returned or logged.
// Settings: SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_BOT_TOKEN, A2Z_SLACK_TOKEN_KEY. The Slack app must list <site>/connect-slack as a redirect URL.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { slackApi } from './lib/slack.mjs';
import { linkSlackToken, tokenKey } from './lib/slack-user-tokens.mjs';
import { publicUrl } from './lib/ops-call.mjs';
import { loadDirectory } from './lib/users.mjs';

const COOKIE = '__Host-a2z-slack-state';
const SLACK_ID = /^[UW][A-Z0-9]{2,20}$/;
const escape = text => String(text).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const cookie = (value, age) => `${COOKIE}=${value}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Lax`;

function page(status, state, title, text, { button, headers = {} } = {}) {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Connect Slack</title><link rel="stylesheet" href="/admin-link.css"></head>
<body><main class="gate"><div class="brand"><span class="mark">A<span>2</span>Z</span><span class="brand-name">A2Z Operations</span></div>
<section class="card" data-state="${state}"><h1>${escape(title)}</h1><p>${escape(text)}</p>${
  button ? `<div class="actions"><a class="button" href="/connect-slack?start=1">${escape(button)}</a></div>` : ''}</section>
<p class="foot">You can disconnect at any time: ask an administrator, or remove the app in Slack.</p></main></body></html>`, { status, headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", ...headers } });
}

function settings(env) {
  const id = env.SLACK_CLIENT_ID?.trim(), secret = env.SLACK_CLIENT_SECRET?.trim(), bot = env.SLACK_BOT_TOKEN?.trim();
  return /^\d+\.\d+$/.test(id || '') && secret && bot && tokenKey(env) ? { id, secret, bot } : null;
}

function sameState(request, given) {
  const saved = (request.headers.get('cookie') || '').split(/;\s*/).find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1) || '';
  const a = Buffer.from(saved), b = Buffer.from(given || '');
  return /^[\w-]{43}$/.test(saved) && a.length === b.length && timingSafeEqual(a, b);
}

export default async (request, { env = process.env, openStore = () => openJarvisStore(env), fetchImpl = fetch } = {}) => {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
  const config = settings(env);
  if (!config) return page(503, 'unavailable', 'Slack connect is not set up', 'Ask an administrator to finish the Slack settings.');
  // Slack accepts only the address on the app's list, so a visit through another address (the VM, a preview, an old link) moves to that one first.
  const url = new URL(request.url), site = publicUrl(env) || url.origin, redirect = site + '/connect-slack', query = url.searchParams;
  if (site !== url.origin && !query.has('code') && !query.has('error')) return new Response(null, { status: 302, headers: { location: redirect, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });

  if (query.get('start') === '1') {
    const state = randomBytes(32).toString('base64url');
    const target = new URL('https://slack.com/oauth/v2/authorize');
    // Name the A2Z workspace. Without it Slack uses the workspace the browser was in last, and refuses a person who is signed in to another one.
    const team = await slackApi(config.bot, 'auth.test', {}, fetchImpl).then(home => home.team_id, () => null);
    target.search = new URLSearchParams({ client_id: config.id, user_scope: 'chat:write', redirect_uri: redirect, state, ...(/^T[A-Z0-9]{2,20}$/.test(team || '') && { team }) });
    return new Response(null, { status: 302, headers: { location: target.href, 'set-cookie': cookie(state, 600), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }
  if (!query.has('code') && !query.has('error')) {
    return page(200, 'missing', 'Connect your Slack', 'This lets Donut post in Slack as you. It asks for permission to post only, not to read your messages.', { button: 'Connect Slack' });
  }

  const done = (status, state, title, text, button) => page(status, state, title, text, { button, headers: { 'set-cookie': cookie('', 0) } });
  if (!sameState(request, query.get('state'))) return done(400, 'expired', 'This page expired', 'Nothing was connected. Start again in this browser.', 'Start again');
  if (query.has('error')) {
    const reason = /^[a-z_]{1,60}$/.exec(query.get('error'))?.[0] || 'unknown';
    if (reason !== 'access_denied') console.error('Slack connect: Slack refused', reason);
    return done(200, 'expired', 'Slack was not connected', reason === 'access_denied' ? 'You pressed Cancel, or Slack needs an administrator to approve the app first.' : 'Slack refused the sign-in. Tell an administrator this code: ' + reason, 'Try again');
  }
  const code = query.get('code');
  if (!code || code.length > 500) return done(400, 'error', 'Slack was not connected', 'Slack sent an answer that cannot be used.', 'Try again');

  try {
    const response = await fetchImpl('https://slack.com/api/oauth.v2.access', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Basic ' + Buffer.from(config.id + ':' + config.secret).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, redirect_uri: redirect }) });
    const answer = await response.json().catch(() => ({}));
    const person = answer.authed_user;
    if (!answer.ok || !person?.access_token || !SLACK_ID.test(person.id || '')) {
      console.error('Slack connect: code exchange refused', /^[a-z_]{1,60}$/.exec(answer.error || '')?.[0] || response.status);
      return done(502, 'error', 'Slack was not connected', 'Slack did not accept the request. Try again. If it repeats, tell an administrator this code: ' + (/^[a-z_]{1,60}$/.exec(answer.error || '')?.[0] || response.status), 'Try again');
    }
    if (!(person.scope || '').split(',').includes('chat:write')) return done(400, 'error', 'Slack was not connected', 'Slack did not give permission to post as you.', 'Try again');
    // User ids belong to a workspace, so the workspace must be the one the A2Z bot is in.
    const home = (await slackApi(config.bot, 'auth.test', {}, fetchImpl)).team_id;
    if (!home || answer.team?.id !== home) return done(403, 'error', 'Wrong Slack workspace', 'Choose the A2Z workspace at the top right of the Slack page.', 'Try again');
    const directory = await loadDirectory({ env, openStore, strict: true });
    const user = directory.userBySlack(person.id);
    if (!user) return done(403, 'error', 'You are not on the A2Z user list', 'Give this Slack member ID to an administrator, then try again: ' + person.id, 'Try again');
    await linkSlackToken(await openStore(), env, { uid: user.uid, token: person.access_token }, { directory, by: user.uid, fetchImpl });
    return done(200, 'success', 'Slack is connected', user.name + ', Donut can now post in Slack as you. You can close this page.');
  } catch (error) {
    // RangeError text is written for people by linkSlackToken and never holds the token.
    if (!(error instanceof RangeError)) console.error('Slack connect failed:', error.slack ? error.message : error.name);
    return done(error instanceof RangeError ? 400 : 503, 'error', 'Slack was not connected', error instanceof RangeError ? error.message : 'Something is not available right now. Try again in a minute.', 'Try again');
  }
};
export const config = { path: '/connect-slack', rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
