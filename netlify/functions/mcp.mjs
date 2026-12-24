import { createHash, timingSafeEqual } from 'node:crypto';
import { guessingBlocked, wrongKey } from './lib/auth-limit.mjs';
import { authorized, json } from './lib/http.mjs';
import { donutKey } from './lib/dashboard-auth.mjs';
import { keyAuth } from './lib/user-keys.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { actions, allowed, mcpTool, ROLES, SCOPES } from './lib/actions.mjs';
import { readResource, resources } from './lib/dashboard-widget.mjs';
import { brainResources, readBrainResource } from './lib/brain-widget.mjs';
import { INSTRUCTIONS } from './lib/jose-mcp.mjs';
import { joseResources, readJoseResource } from './lib/jose-widget.mjs';
import { ACCESS_PREFIX, challenge, oauthAuth, oauthReady, RESOURCE_PATH } from './lib/oauth.mjs';
import { compact } from './lib/groq.mjs';
import { DONUT_INSTRUCTIONS } from './lib/donut-mcp.mjs';
import { ExposedError } from './lib/http.mjs';
import { admit, executionDeadline, recordTool, validateArguments, waitForTool } from './lib/mcp-runtime.mjs';

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];

// Who is calling. MCP_KEY (MCP_AUTH_TOKEN on the VM) keeps full access, as before.
// Optional MCP_TOKENS adds tokens: [{ "name": "reports", "sha256": "<hex of the token>", "scopes": ["report:read"] }].
// A named person: add "user": { "id", "display", "role", "ghlUserId" } and either "scopes" (they win) or a role
// (viewer, dispatcher, estimator, comms, admin; see ROLES). Optional "expires" (ISO date or time) and "revoked": true end a token (401).
// Only token hashes are stored. A broken MCP_TOKENS value is ignored, so the main key always works.
// Returns { scopes, user } or null. scopes is a Set (with caller, person, owner extras); user is { id, display, role, ghlUserId }.
const ID = /^[\w.@-]{1,100}$/;
const clean = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : null);
const expired = (expires, now) => {
  if (expires === undefined || expires === null) return false;
  const at = Date.parse(typeof expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(expires) ? expires + 'T23:59:59.999Z' : expires);
  return !Number.isFinite(at) || at < now; // an unreadable date fails closed
};
export const bearer = request => /^Bearer (.+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '';
export function scopesFor(request, env, now = Date.now()) {
  if (authorized(request, env.MCP_KEY, 'authorization')) return { scopes: Object.assign(new Set(['*']), { caller: 'key' }), user: { id: 'admin-key', display: null, role: null, ghlUserId: null } };
  // DONUT_KEY (owner key, 32+ hex) as the bearer: every tool, and the Jose Desk tools act as ESTIMATING_DASHBOARD_USER_ID,
  // so a directory person (and deskAdmin for writes) still applies. Same revocation checks as a named token.
  const owner = donutKey(env);
  if (owner && authorized(request, owner, 'authorization')) {
    const all = new Set(['*']);
    all.caller = 'owner';
    all.owner = true; // owner-only tools (donut_*, brain_snapshot) check this flag; MCP_KEY and named tokens never have it
    const operator = env.ESTIMATING_DASHBOARD_USER_ID?.trim();
    if (/^[\w-]{1,100}$/.test(operator || '')) all.person = operator;
    return { scopes: all, user: { id: 'owner-key', display: null, role: null, ghlUserId: all.person ?? null } };
  }
  const supplied = /^Bearer (.+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '';
  if (supplied.length < 16 || !env.MCP_TOKENS) return null;
  let entries;
  try { entries = JSON.parse(env.MCP_TOKENS); } catch { return null; }
  if (!Array.isArray(entries)) return null;
  const digest = createHash('sha256').update(supplied).digest();
  for (const entry of entries) {
    if (typeof entry?.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) continue;
    const person = entry.user && typeof entry.user === 'object' && !Array.isArray(entry.user) ? entry.user : {};
    const role = person.role ?? entry.role ?? null;
    const granted = Array.isArray(entry.scopes) ? entry.scopes : Object.hasOwn(ROLES, role) ? ROLES[role] : null;
    if (!granted) continue;
    if (!timingSafeEqual(digest, Buffer.from(entry.sha256, 'hex'))) continue;
    if (entry.revoked === true || expired(entry.expires, now)) return null;
    const scopes = new Set(granted.filter(scope => SCOPES.includes(scope)));
    scopes.caller = entry.sha256.slice(0, 16).toLowerCase(); // per token id for rate limits; the hash is not the secret
    // Optional: the HighLevel user ID of the person this token belongs to. Jose Desk tools act as that person.
    const ghlUserId = clean(person.ghlUserId, /^[\w-]{1,100}$/) ?? clean(entry.ghlUserId, /^[\w-]{1,100}$/);
    if (ghlUserId) scopes.person = ghlUserId;
    return { scopes, user: {
      id: clean(person.id, ID) ?? clean(entry.name, ID) ?? scopes.caller,
      display: typeof person.display === 'string' && person.display.trim() ? person.display.trim().slice(0, 80) : null,
      role: Object.hasOwn(ROLES, role) ? role : null, ghlUserId,
    } };
  }
  return null;
}

// Streamed body read with a hard size cap, so an oversized request is cut off before it is buffered.
async function readMessage(request) {
  const reader = request.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16000) { await reader.cancel(); throw Object.assign(new Error('Payload too large'), { status: 413 }); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// profile "jose" (/mcp/jose): the tools a chat needs to talk to Jose, act through him and share his memory. Same scopes and checks.
const JOSE_TOOLS = new Set(['a2z_operating_report', 'whoami', 'memory_search', 'memory_add', 'memory_remove', 'email_create_draft', 'a2z_mail_create_draft']);
const inProfile = (entry, profile) => profile !== 'jose' || entry.name.startsWith('jose_') || JOSE_TOOLS.has(entry.name);
// In that profile the model reads a short result. The full report still reaches the dashboard widget, in _meta, which the model does not see.
function shape(name, args, data, profile) {
  if (profile === 'jose' && name === 'a2z_operating_report' && !args.section && !args.summary && data?.kpis) {
    const brief = { ...compact(data), generatedAt: data.generatedAt };
    return { content: [{ type: 'text', text: JSON.stringify(brief) }], structuredContent: brief, _meta: { 'a2z/report': data } };
  }
  if (profile === 'jose' && name === 'jose_chat') {
    const { reply, truncated, pending, ...rest } = data;
    const extra = Object.fromEntries(Object.entries({ ...rest, ...(truncated && { truncated }) }).filter(([, value]) => value !== null && !(Array.isArray(value) && !value.length)));
    return { content: [{ type: 'text', text: reply + '\n\n' + JSON.stringify(extra) }], structuredContent: data };
  }
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

// One line per tools/call: when, who, which tool, whether it worked. No arguments, results, tokens or keys.
const auditLine = line => console.log(JSON.stringify(line));

export default async (request, { env = process.env, fetchImpl = fetch, openStore, audit = auditLine, now = Date.now, profile } = {}) => {
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin && !String(env.MCP_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).includes(origin)) return json({ error: 'Origin rejected' }, 403);
  const tooMany = () => json({ error: 'Too many wrong keys. Try again in a minute.' }, 429, { 'Retry-After': '60' });
  if (guessingBlocked(request)) return tooMany();
  // Env keys and tokens first (no storage). Then an admin-made per-person key (a2z_...), which lives in the store and follows the user directory.
  const stores = { env, openStore: openStore || (() => openJarvisStore(env)) };
  const signIn = profile === 'jose' && oauthReady(env), site = new URL(request.url).origin;
  const auth = scopesFor(request, env) || await keyAuth(request, stores) || (signIn ? await oauthAuth(bearer(request), site + RESOURCE_PATH, stores) : null);
  if (!auth) {
    // An expired chat app token is normal, and many people share that app's address, so it is not counted as a guess.
    if (!(signIn && bearer(request).startsWith(ACCESS_PREFIX))) wrongKey(request, bearer(request));
    return json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': signIn ? challenge(site) : 'Bearer' });
  }
  const { scopes, user } = auth;
  if (request.method !== 'POST') return json({ error: 'POST required' }, 405, { Allow: 'POST' });
  const protocol = request.headers.get('mcp-protocol-version');
  if (protocol && !protocols.includes(protocol)) return json({ error: 'Unsupported MCP protocol version' }, 400);
  const type = request.headers.get('content-type')?.split(';')[0].trim();
  if (type && !['application/json', 'text/plain'].includes(type)) return json({ error: 'Expected JSON' }, 415);
  // Per-client rate and concurrency, plus a per-instance ceiling. The client is a hash of the bearer token, never the token itself.
  const client = createHash('sha256').update(/^Bearer (.+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '').digest('hex');
  const release = admit(client, env);
  if (!release) return json({ error: 'MCP request limit reached' }, 429, { 'Retry-After': '5' });
  let releaseAfterWork = false;
  try {
    let msg;
    try { msg = await readMessage(request); }
    catch (error) { return error.status === 413 ? json({ error: 'Payload too large' }, 413) : json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const validId = msg?.id === undefined || msg.id === null || typeof msg.id === 'string' || Number.isFinite(msg.id);
    const id = validId ? msg?.id ?? null : null;
    const respond = result => json({ jsonrpc: '2.0', id, result });
    const fail = (code, message, status = 200) => json({ jsonrpc: '2.0', id, error: { code, message } }, status);
    if (!msg || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !validId ||
        (msg.params !== undefined && (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params)))) return fail(-32600, 'Invalid request', 400);
    if (msg.id === undefined) return new Response(null, { status: 202 });
    // Owner-only tools need the owner key. A tool with granted() also opens to the people it names (brain_snapshot: People or BRAIN_SNAPSHOT_USERS).
    const who = { user, person: scopes.person, caller: scopes.caller };
    const grantedTo = entry => typeof entry.granted === 'function' && entry.granted(env, who) === true;
    const permitted = entry => !entry.ownerOnly ? allowed(entry, scopes) : scopes.owner === true ? allowed(entry, scopes) : grantedTo(entry);
    const tools = actions.filter(entry => entry.mcp && inProfile(entry, profile) && entry.enabled(env) && permitted(entry));
    const joseView = tools.some(entry => entry.name === 'jose_open');
    const brainView = scopes.owner === true || tools.some(entry => entry.name === 'brain_snapshot');
    const version = msg.params?.protocolVersion;
    switch (msg.method) {
      case 'initialize': return respond({ protocolVersion: protocols.includes(version) ? version : protocols[0],
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'a2z-mcp', version: '1.0.0' },
        ...((tools.some(tool => tool.name.startsWith('jose_')) || scopes.owner) && { instructions: [tools.some(tool => tool.name.startsWith('jose_')) && INSTRUCTIONS, scopes.owner && DONUT_INSTRUCTIONS].filter(Boolean).join(' ') }) });
      case 'ping': return respond({});
      case 'tools/list': return respond({ tools: tools.map(mcpTool) });
      // The dashboard widget. Open to any caller that passed authentication; it holds no data of its own.
      case 'resources/list': return respond({ resources: [...resources(env), ...(joseView ? joseResources : []), ...(brainView ? brainResources : [])] });
      case 'resources/templates/list': return respond({ resourceTemplates: [] });
      case 'resources/read': {
        const content = typeof msg.params?.uri === 'string' ? (readResource(msg.params.uri, env) || (joseView ? readJoseResource(msg.params.uri) : null) || (brainView ? readBrainResource(msg.params.uri) : null)) : null;
        return content ? respond({ contents: [content] }) : fail(-32002, 'Resource not found');
      }
      case 'tools/call': {
        const name = msg.params?.name;
        const entry = tools.find(item => item.name === name);
        // Write tools may add a short hash prefix through note(). Nothing else reaches the audit line: no body text, number or token.
        const extra = {};
        const note = value => { if (typeof value?.hash === 'string' && /^[a-f0-9]{8}$/.test(value.hash)) extra.hash = value.hash; };
        const record = ok => { try { audit({ event: 'mcp_call', ts: new Date().toISOString(), user: user.id, tool: entry ? entry.name : 'unknown', ok, ...extra }); } catch { /* audit never blocks a call */ } };
        if (!entry) { record(false); return fail(-32602, 'Unknown tool'); }
        let args = msg.params.arguments ?? {};
        if (!args || typeof args !== 'object' || Array.isArray(args)) { record(false); return fail(-32602, 'Invalid arguments'); }
        if (entry.name === 'a2z_mail_list' && Number.isInteger(args.limit) && args.limit > 25) args = { ...args, limit: 25 };
        const started = performance.now();
        let outcome = 'error';
        const signal = executionDeadline(env, request.signal);
        const toolError = message => respond({ content: [{ type: 'text', text: message }], isError: true });
        try {
          validateArguments(entry.inputSchema || {}, args, entry.scope === 'core:read');
          const boundedFetch = (url, options = {}) => fetchImpl(url, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
          const work = Promise.resolve().then(() => entry.run(args, { env, fetchImpl: boundedFetch, signal, openStore, now: now(), note, person: scopes.person,
            owner: scopes.owner === true, caller: scopes.caller, user, scopes: scopes.has('*') ? ['*'] : [...scopes] }));
          // A timed-out operation still holds its admission slot until it stops executing.
          releaseAfterWork = true;
          work.then(release, release);
          const data = await waitForTool(work, signal);
          const text = JSON.stringify(data);
          if (Buffer.byteLength(text) > 1048576) { record(false); return toolError('Result exceeds the size limit. Narrow the query.'); }
          outcome = 'ok';
          record(true);
          return respond(profile ? shape(entry.name, args, data, profile) : { content: [{ type: 'text', text }], structuredContent: data });
        } catch (error) {
          record(false);
          if (signal.aborted) { outcome = 'timeout'; return toolError(entry.risk === 'write' ? 'The A2Z server took too long, so this may or may not have happened. Check before you try again.' : 'Tool deadline exceeded. Try a narrower request.'); }
          const message = (error instanceof ExposedError || error instanceof RangeError) ? error.message
            : entry.chatOnly ? 'That request failed. Nothing was written.'
            : entry.scope?.startsWith('ops:') ? (entry.risk === 'write' ? 'Send failed. Nothing was sent.' : 'Ops data unavailable')
            : entry.name === 'a2z_operating_report' ? 'Report unavailable'
            : entry.name === 'metric_history' ? 'Metric history unavailable'
            : entry.scope === 'core:read' ? 'Core storage unavailable'
            : (error.mailError ? error.message : error.retryAfter ? 'The mailbox rate limit was reached. Try again shortly.' : 'Mailbox request failed. Check the arguments and try again.');
          return toolError(message);
        } finally { recordTool(entry.name, outcome, performance.now() - started, env); }
      }
      default: return fail(-32601, 'Method not found');
    }
  } finally { if (!releaseAfterWork) release(); }
};
export const config = { path: '/mcp', rateLimit: { windowLimit: 240, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
