import { createHash, timingSafeEqual } from 'node:crypto';
import { authorized, json } from './lib/http.mjs';
import { donutKey } from './lib/dashboard-auth.mjs';
import { actions, allowed, mcpTool, SCOPES } from './lib/actions.mjs';
import { readResource, resources } from './lib/dashboard-widget.mjs';
import { brainResources, readBrainResource } from './lib/brain-widget.mjs';
import { INSTRUCTIONS } from './lib/jose-mcp.mjs';
import { DONUT_INSTRUCTIONS } from './lib/donut-mcp.mjs';
import { ExposedError } from './lib/http.mjs';

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];

// Who is calling. MCP_KEY (MCP_AUTH_TOKEN on the VM) keeps full access, as before.
// Optional MCP_TOKENS adds scoped tokens: [{ "name": "reports", "sha256": "<hex of the token>", "scopes": ["report:read"] }].
// Only token hashes are stored. A broken MCP_TOKENS value is ignored, so the main key always works.
export function scopesFor(request, env) {
  if (authorized(request, env.MCP_KEY, 'authorization')) return Object.assign(new Set(['*']), { caller: 'key' });
  // DONUT_KEY (owner key, 32+ hex) as the bearer: every tool, and the Jose Desk tools act as ESTIMATING_DASHBOARD_USER_ID,
  // so a directory person (and deskAdmin for writes) still applies. Same revocation checks as a named token.
  const owner = donutKey(env);
  if (owner && authorized(request, owner, 'authorization')) {
    const all = new Set(['*']);
    all.caller = 'owner';
    all.owner = true; // owner-only tools (donut_*, brain_snapshot) check this flag; MCP_KEY and named tokens never have it
    const operator = env.ESTIMATING_DASHBOARD_USER_ID?.trim();
    if (/^[\w-]{1,100}$/.test(operator || '')) all.person = operator;
    return all;
  }
  const supplied = /^Bearer (.+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '';
  if (supplied.length < 16 || !env.MCP_TOKENS) return null;
  let entries;
  try { entries = JSON.parse(env.MCP_TOKENS); } catch { return null; }
  if (!Array.isArray(entries)) return null;
  const digest = createHash('sha256').update(supplied).digest();
  for (const entry of entries) {
    if (typeof entry?.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256) || !Array.isArray(entry.scopes)) continue;
    if (timingSafeEqual(digest, Buffer.from(entry.sha256, 'hex'))) {
      const scopes = new Set(entry.scopes.filter(scope => SCOPES.includes(scope)));
      scopes.caller = entry.sha256.slice(0, 16).toLowerCase(); // per token id for rate limits; the hash is not the secret
      // Optional: the HighLevel user ID of the person this token belongs to. Jose Desk tools act as that person.
      if (typeof entry.ghlUserId === 'string' && /^[\w-]{1,100}$/.test(entry.ghlUserId)) scopes.person = entry.ghlUserId;
      return scopes;
    }
  }
  return null;
}

export default async (request, { env = process.env, fetchImpl = fetch, openStore } = {}) => {
  const scopes = scopesFor(request, env);
  if (!scopes) {
    return json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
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
      if (!entry) return fail(-32602, 'Unknown tool');
      const args = msg.params.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) return fail(-32602, 'Invalid arguments');
      try {
        const data = await entry.run(args, { env, fetchImpl, openStore, person: scopes.person, owner: scopes.owner === true, caller: scopes.caller });
        return respond({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
      } catch (error) {
        const message = (error instanceof ExposedError || (entry.chatOnly && error instanceof RangeError)) ? error.message
          : entry.chatOnly ? 'That request failed. Nothing was written.'
          : entry.name === 'a2z_operating_report'
          ? (error instanceof RangeError ? error.message : 'Report unavailable')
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
