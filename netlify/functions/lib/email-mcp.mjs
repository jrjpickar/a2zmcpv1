import { assertMailbox } from './caller-mailbox.mjs';

// Client for the A2Z Email app's MCP server (Streamable HTTP, JSON responses).
// EMAIL_MCP_URL defaults to https://a2zemails.netlify.app/mcp. EMAIL_MCP_API_KEY reads; EMAIL_MCP_WRITE_API_KEY saves drafts.
// The email app runs its tools in code (no AI), so the orchestrator does the reasoning.

export const defaultEmailMcpUrl = 'https://a2zemails.netlify.app/mcp';
export const emailMetricsPath = '/api/mcp/email-metrics';

export function emailMcpUrl(env) {
  try {
    const url = new URL(env.EMAIL_MCP_URL?.trim() || defaultEmailMcpUrl);
    return url.protocol === 'https:' || url.hostname === 'localhost' ? url : null;
  } catch { return null; }
}

let counter = 0;
// mailbox (optional): the signed-in person's own address. The email app opens that mailbox only and names it in _meta.mailbox.
export async function emailTool(name, args, { env, fetchImpl = fetch, write = false, mailbox = null }) {
  const token = (write ? env.EMAIL_MCP_WRITE_API_KEY : env.EMAIL_MCP_API_KEY)?.trim();
  const url = emailMcpUrl(env);
  if (!token || !url) throw Object.assign(new Error('The email MCP connection is not configured.'), { mailError: true });
  // The email app lets a mailbox argument win over the header, so a person's call never carries one.
  const own = { ...args };
  if (mailbox) delete own.mailbox;
  const response = await fetchImpl(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(22000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(mailbox ? { 'X-A2Z-Mailbox': mailbox } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++counter, method: 'tools/call', params: { name, arguments: own } }),
  });
  if (response.status === 429) throw Object.assign(new Error('Email rate limit'), { retryAfter: Number(response.headers.get('retry-after')) || 30 });
  if (!response.ok) throw Object.assign(new Error(response.status === 401 ? 'The email MCP key was rejected.' : 'The email app is unavailable.'), { mailError: true });
  const data = await response.json();
  if (data.error) throw Object.assign(new Error(data.error.message || 'Email tool error'), { mailError: true });
  if (data.result?.isError) throw Object.assign(new Error(data.result.content?.[0]?.text || 'Email tool error'), { mailError: true });
  const result = data.result?.structuredContent ?? JSON.parse(data.result?.content?.[0]?.text || '{}');
  if (mailbox) assertMailbox(mailbox, result?._meta?.mailbox);
  return result;
}

// Email KPIs for the dashboard. Returns null when the email app is unavailable (never zeros).
const cache = new Map();
export const clearEmailMetrics = () => cache.clear();
// mailbox: the signed-in person's own address, or null for a service key. Cached per mailbox. A reply for another mailbox throws.
export async function emailMetrics(range, { env, mailbox = null, fetchImpl = fetch, now = Date.now } = {}) {
  const token = env.EMAIL_MCP_API_KEY?.trim();
  const base = emailMcpUrl(env);
  if (!token || !base) return null;
  const url = new URL(emailMetricsPath, base);
  if (range?.from) url.searchParams.set('dateFrom', range.from);
  if (range?.to) url.searchParams.set('dateTo', range.to);
  const cacheKey = JSON.stringify([mailbox, url.href]);
  const hit = cache.get(cacheKey);
  if (hit && now() - hit.at < 5 * 60 * 1000) return hit.value;
  let value;
  try {
    const response = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', ...(mailbox ? { 'X-A2Z-Mailbox': mailbox } : {}) }, redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    value = await response.json();
  } catch { return null; }
  assertMailbox(mailbox, value?.mailbox);
  cache.set(cacheKey, { at: now(), value });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return value;
}
