// Jose inside Claude and ChatGPT: one HTML page (MCP Apps, with the ChatGPT aliases). It shows Jose, his last reply and a message box.
// A message typed here goes straight to jose_chat through the host, so it spends no tokens of the chat's own model.
// The page makes no network requests and cannot write: a change is handed to the chat ("ui/message"), where preview and confirm apply.
import { MIME_MCP_APP, MIME_OPENAI } from './dashboard-widget.mjs';

export const JOSE_MCP_URI = 'ui://a2z/jose.html';
export const JOSE_OPENAI_URI = 'ui://widget/a2z-jose.html';
export const joseToolMeta = Object.freeze({
  ui: { resourceUri: JOSE_MCP_URI }, 'openai/outputTemplate': JOSE_OPENAI_URI, 'openai/widgetAccessible': true,
  'openai/toolInvocation/invoking': 'Asking Jose', 'openai/toolInvocation/invoked': 'Jose answered',
});

const page = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Jose</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#14171a;--mut:#5b6670;--line:#d5dbe0;--card:#f3f6f5;--me:#17685f;--mefg:#fff;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#131714;--fg:#eceff1;--mut:#a3aea5;--line:#333c35;--card:#1d231f;--me:#2a8f83;--mefg:#fff;--bad:#ff9a90}}
*{box-sizing:border-box}body{margin:0;padding:14px;font:15px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{display:flex;align-items:center;gap:10px;margin-bottom:10px}header svg{width:52px;height:52px;flex:none}h1{font-size:16px;margin:0}
#state{color:var(--mut);font-size:13px}#state.bad{color:var(--bad)}
#log{display:flex;flex-direction:column;gap:8px;max-height:340px;overflow:auto;overscroll-behavior:contain}
.msg{max-width:88%;padding:9px 12px;border-radius:14px;white-space:pre-wrap;overflow-wrap:anywhere}.jose{align-self:flex-start;background:var(--card)}.me{align-self:flex-end;background:var(--me);color:var(--mefg)}
.row{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}button{font:inherit;min-height:44px;padding:0 14px;border:1px solid var(--line);border-radius:22px;background:var(--bg);color:var(--fg);cursor:pointer}
button:disabled,input:disabled{opacity:.55;cursor:default}.go{background:var(--me);border-color:var(--me);color:var(--mefg);font-weight:600}
form{display:flex;gap:8px;margin:0}input{flex:1;min-width:0;min-height:44px;padding:0 14px;font:inherit;font-size:16px;border:1px solid var(--line);border-radius:22px;background:var(--bg);color:var(--fg)}
:focus-visible{outline:3px solid var(--me);outline-offset:2px}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
</style></head><body>
<header><svg viewBox="0 0 200 200" role="img" aria-label="Jose"><circle cx="100" cy="100" r="98" fill="#1a211c"/><path d="M30 190C32 160 66 150 100 150s68 10 70 40a98 98 0 0 1-140 0z" fill="#1f9d8f"/><ellipse cx="100" cy="106" rx="40" ry="46" fill="#c98e5f"/><ellipse cx="84" cy="110" rx="4.5" ry="5.5" fill="#120d0a"/><ellipse cx="116" cy="110" rx="4.5" ry="5.5" fill="#120d0a"/><ellipse cx="100" cy="141" rx="8" ry="3" fill="#7a2f26"/><path d="M76 132q12-10 24-4 12-6 24 4-12 7-24 3-12 4-24-3z" fill="#120d0a"/><ellipse cx="100" cy="76" rx="88" ry="15" fill="#f2c75a" stroke="#d94235" stroke-width="3"/><path d="M72 76C70 36 130 36 128 76z" fill="#f2c75a"/><path d="M71 66h58l1 10H71z" fill="#d94235"/></svg>
<div><h1>Jose</h1><div id="state" role="status">Ready</div></div></header>
<div id="log" role="log" aria-label="Conversation with Jose"></div><div class="row" id="actions"></div>
<form id="form"><label class="sr" for="text">Message Jose</label><input id="text" maxlength="2000" placeholder="Message Jose" autocomplete="off" enterkeyhint="send"><button class="go" id="send">Send</button></form>
<script>
const $ = id => document.getElementById(id), log = $('log'), state = $('state'), actions = $('actions');
const STARTERS = ['What needs attention today?', 'How are we doing this month?', 'List awarded jobs'];
let conversationId, busy = false, shown = '';
const gpt = window.openai;
let nextId = 1; const pending = new Map();
const send = (method, params, ms) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*'); setTimeout(() => { if (pending.delete(id)) reject(new Error('timeout')); }, ms || 30000); });
const notify = (method, params) => parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
function line(who, text) { const e = document.createElement('div'); e.className = 'msg ' + who; e.textContent = text; log.append(e); while (log.children.length > 40) log.firstChild.remove(); log.scrollTop = log.scrollHeight; }
function status(text, bad) { state.textContent = text; state.className = bad ? 'bad' : ''; }
function button(label, run, cls) { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; if (cls) b.className = cls; b.onclick = run; actions.append(b); }
function openLink(url) { if (gpt && gpt.openExternal) gpt.openExternal({ href: url }); else send('ui/open-link', { url }).catch(() => status('The link did not open.', true)); }
function handOver(text) {
  const done = gpt && gpt.sendFollowUpMessage ? gpt.sendFollowUpMessage({ prompt: text }) : send('ui/message', { role: 'user', content: [{ type: 'text', text }] });
  Promise.resolve(done).then(() => status('Handed to the chat. Nothing changes until you confirm there.'), () => status('Ask for this in the chat box instead.', true));
}
function show(r, asked) {
  actions.replaceChildren();
  if (typeof r.conversationId === 'string') conversationId = r.conversationId;
  if (typeof r.reply === 'string' && r.reply) line('jose', r.reply);
  if (Array.isArray(r.choices)) r.choices.slice(0, 8).forEach((id, i) => { if (typeof id === 'string') button(String(i + 1), () => ask('What is the status of this job?', id, 'Number ' + (i + 1))); });
  if (Array.isArray(r.links)) r.links.slice(0, 6).forEach(l => { let u; try { u = new URL(l.url || l.href); } catch { return; } if (u.protocol === 'https:') button(l.label || l.title || 'Open link', () => openLink(u.href)); });
  if (r.suggestedTool && asked) button('Do this in the chat', () => handOver('Use Jose to do this: "' + asked + '". Show me the exact change and wait for my confirm.'), 'go');
  status('Ready');
}
async function ask(text, jobId, label) {
  if (busy || !text) return;
  busy = true; $('send').disabled = $('text').disabled = true; actions.replaceChildren(); line('me', label || text); status('Jose is thinking');
  try {
    const args = { message: text }; if (conversationId) args.conversationId = conversationId; if (jobId) args.jobId = jobId;
    const out = gpt && gpt.callTool ? await gpt.callTool('jose_chat', args) : await send('tools/call', { name: 'jose_chat', arguments: args });
    const r = out && (out.structuredContent || out.result && out.result.structuredContent);
    if (out && out.isError || !r) throw new Error(out && out.content && out.content[0] && out.content[0].text || 'Jose did not answer. Try again.');
    show(r, text);
  } catch (error) { status(error.message === 'timeout' ? 'Jose took too long. Try again.' : error.message, true); $('text').value = label ? '' : text; }
  finally { busy = false; $('send').disabled = $('text').disabled = false; $('text').focus(); }
}
$('form').onsubmit = event => { event.preventDefault(); const text = $('text').value.trim(); if (!text || busy) return; $('text').value = ''; ask(text); };
function first(r, input) {
  if (!r || typeof r !== 'object') return;
  const key = JSON.stringify(r); if (key === shown) return; shown = key;
  const asked = input && typeof input.message === 'string' ? input.message : '';
  if (asked) line('me', asked);
  show(r, asked);
  if (r.opened) for (const s of STARTERS) button(s, () => ask(s));
}
let input = null;
window.addEventListener('message', e => {
  if (e.source !== parent) return;
  const m = e.data; if (!m || m.jsonrpc !== '2.0') return;
  if (m.id !== undefined && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message || 'Jose did not answer.')) : p.resolve(m.result); return; }
  if (m.method === 'ui/notifications/tool-input') input = m.params && m.params.arguments;
  if (m.method === 'ui/notifications/tool-result') { const p = m.params || {}; if (p.isError) status(p.content && p.content[0] && p.content[0].text || 'Jose did not answer.', true); else first(p.structuredContent, input); }
});
if (gpt) { const render = () => { if (window.openai.toolOutput) first(window.openai.toolOutput, window.openai.toolInput); }; render(); window.addEventListener('openai:set_globals', render); }
else {
  send('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'a2z-jose', version: '1.0.0' }, appCapabilities: {} }).then(() => {
    notify('ui/notifications/initialized', {});
    const size = () => notify('ui/notifications/size-changed', { height: Math.ceil(document.documentElement.getBoundingClientRect().height) });
    new ResizeObserver(size).observe(document.documentElement); size();
  }).catch(() => status('This app cannot run Jose here. Ask in the chat instead.', true));
}
</script></body></html>`;

export const joseResources = [
  { uri: JOSE_MCP_URI, name: 'a2z-jose', title: 'Jose', description: 'Talk to Jose, the A2Z assistant', mimeType: MIME_MCP_APP },
  { uri: JOSE_OPENAI_URI, name: 'a2z-jose-chatgpt', title: 'Jose (ChatGPT)', description: 'Talk to Jose, the A2Z assistant', mimeType: MIME_OPENAI },
];
export function readJoseResource(uri) {
  const entry = joseResources.find(item => item.uri === uri);
  return entry ? { uri, mimeType: entry.mimeType, text: page, _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } }, 'openai/widgetPrefersBorder': true,
    'openai/widgetDescription': 'Jose, the A2Z assistant. The reply is already shown in the widget, so do not repeat it.', 'openai/widgetCSP': { connect_domains: [], resource_domains: [] } } } : null;
}
