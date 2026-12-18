import { createHash, timingSafeEqual } from 'node:crypto';
import { authorized, json } from './lib/http.mjs';
import { donutKey } from './lib/dashboard-auth.mjs';
import { keyAuth } from './lib/user-keys.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { actions, allowed, mcpTool, ROLES, SCOPES } from './lib/actions.mjs';
import { readResource, resources } from './lib/dashboard-widget.mjs';
import { brainResources, readBrainResource } from './lib/brain-widget.mjs';
import { INSTRUCTIONS } from './lib/jose-mcp.mjs';
import { DONUT_INSTRUCTIONS } from './lib/donut-mcp.mjs';
import { ExposedError } from './lib/http.mjs';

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

// One line per tools/call: when, who, which tool, whether it worked. No arguments, results, tokens or keys.
const auditLine = line => console.log(JSON.stringify(line));

export default async (request, { env = process.env, fetchImpl = fetch, openStore, audit = auditLine, now = Date.now } = {}) => {
  // Env keys and tokens first (no storage). Then an admin-made per-person key (a2z_...), which lives in the store and follows the user directory.
  const auth = scopesFor(request, env) || await keyAuth(request, { env, openStore: openStore || (() => openJarvisStore(env)) });
  if (!auth) {
    return json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  const { scopes, user } = auth;
  if (request.method !== 'POST') return json({ error: 'POST required' }, 405, { Allow: 'POST' });
  let msg;
  try {
    const body = await request.text();
    if (body.length > 16000) return json({ error: 'Payload too large' }, 413);
    msg = JSON.parse(body);
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  const id = msg?.id ?? null;
  const respond = result => json({ jsonrpc: '2.0', id, result });
  const fail = (code, message, status = 200) => json({ jsonrpc: '2.0', id, error: { code, message } }, status);
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request', 400);
  if (msg.id === undefined) return new Response(null, { status: 202 });
  const tools = actions.filter(entry => entry.mcp && entry.enabled(env) && allowed(entry, scopes) && (!entry.ownerOnly || scopes.owner === true));
  const version = msg.params?.protocolVersion;
  switch (msg.method) {
    case 'initialize': return respond({ protocolVersion: protocols.includes(version) ? version : protocols[0],
      capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'a2z-mcp', version: '1.0.0' },
      ...((tools.some(tool => tool.name.startsWith('jose_')) || scopes.owner) && { instructions: [tools.some(tool => tool.name.startsWith('jose_')) && INSTRUCTIONS, scopes.owner && DONUT_INSTRUCTIONS].filter(Boolean).join(' ') }) });
    case 'ping': return respond({});
    case 'tools/list': return respond({ tools: tools.map(mcpTool) });
    // The dashboard widget. Open to any caller that passed authentication; it holds no data of its own.
    case 'resources/list': return respond({ resources: [...resources(env), ...(scopes.owner ? brainResources : [])] });
    case 'resources/templates/list': return respond({ resourceTemplates: [] });
    case 'resources/read': {
      const content = typeof msg.params?.uri === 'string' ? (readResource(msg.params.uri, env) || (scopes.owner ? readBrainResource(msg.params.uri) : null)) : null;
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
      const args = msg.params.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) { record(false); return fail(-32602, 'Invalid arguments'); }
      try {
        const data = await entry.run(args, { env, fetchImpl, openStore, now: now(), note, person: scopes.person, owner: scopes.owner === true, caller: scopes.caller,
          user, scopes: scopes.has('*') ? ['*'] : [...scopes] });
        record(true);
        return respond({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
      } catch (error) {
        record(false);
        const message = (error instanceof ExposedError || (entry.chatOnly && error instanceof RangeError)) ? error.message
          : entry.chatOnly ? 'That request failed. Nothing was written.'
          : entry.scope?.startsWith('ops:') ? (error instanceof RangeError ? error.message : entry.risk === 'write' ? 'Send failed. Nothing was sent.' : 'Ops data unavailable')
          : entry.name === 'a2z_operating_report' ? (error instanceof RangeError ? error.message : 'Report unavailable')
          : entry.name === 'metric_history' ? (error instanceof RangeError ? error.message : 'Metric history unavailable')
          : entry.scope === 'core:read' ? (error instanceof RangeError ? error.message : 'Core storage unavailable')
          : (error.mailError ? error.message : error.retryAfter ? 'The mailbox rate limit was reached. Try again shortly.' : 'Mailbox request failed. Check the arguments and try again.');
        return respond({ content: [{ type: 'text', text: message }], isError: true });
      }
    }
    default: return fail(-32601, 'Method not found');
  }
};
export const config = { path: '/mcp' };
