// The view page for brain_snapshot (MCP Apps). Static HTML that holds no data of its own: it renders the structuredContent
// the tool returned. It makes no network requests; Refresh calls brain_snapshot again through the host. Owner connections and people in BRAIN_SNAPSHOT_USERS.
export const BRAIN_MCP_URI = 'ui://a2z/brain.html';
export const MIME_MCP_APP = 'text/html;profile=mcp-app';

export const brainToolMeta = Object.freeze({ ui: { resourceUri: BRAIN_MCP_URI } });

const page = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>A2Z brain</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#14171a;--mut:#5b6670;--line:#dde2e6;--card:#f5f7f8;--ok:#177a3c;--warn:#a15c00;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#16191c;--fg:#eceff1;--mut:#9aa6af;--line:#2d3338;--card:#1e2327;--ok:#4cc57a;--warn:#f0a63a;--bad:#ff7b6f}}
*{box-sizing:border-box}body{margin:0;padding:14px;font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{display:flex;gap:8px;align-items:center;justify-content:space-between;margin-bottom:12px}h1{font-size:16px;margin:0}
.sub{color:var(--mut);font-size:12px}button{font:inherit;padding:5px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer}
section{border:1px solid var(--line);border-radius:8px;background:var(--card);padding:10px 12px;margin-bottom:12px}
h2{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut);margin:0 0 8px;display:flex;justify-content:space-between}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.empty{color:var(--mut)}
dl{margin:0;display:grid;grid-template-columns:minmax(110px,max-content) 1fr;gap:3px 12px}dt{color:var(--mut)}dd{margin:0;min-width:0}
dl dl{margin-top:2px;padding-left:8px;border-left:2px solid var(--line)}
pre{margin:0;white-space:pre-wrap;word-break:break-word;font:12px/1.4 ui-monospace,monospace;max-height:220px;overflow:auto}
</style></head><body><header><div><h1>A2Z brain</h1><div class="sub" id="meta">Waiting for data</div></div><button id="refresh">Refresh</button></header><main id="root"></main>
<script>
const root = document.getElementById('root'), meta = document.getElementById('meta');
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const TITLES = { operating: 'Operating state (30 days)', joseMemory: 'Jose memory', callBrain: 'Call brain' };
function value(v, depth) {
  if (v === null || v === undefined) return el('span', 'empty', 'Not available');
  if (typeof v === 'string') return v.length > 120 || v.includes('\n') ? el('pre', '', v) : el('span', '', v);
  if (typeof v !== 'object') return el('span', '', String(v));
  if (depth > 4) return el('pre', '', JSON.stringify(v, null, 1));
  const entries = Array.isArray(v) ? v.map((x, i) => [String(i + 1), x]) : Object.entries(v);
  if (!entries.length) return el('span', 'empty', Array.isArray(v) ? 'None' : 'Empty');
  const dl = el('dl');
  for (const [k, x] of entries.slice(0, 60)) { const dd = el('dd'); dd.append(value(x, depth + 1)); dl.append(el('dt', '', k), dd); }
  if (entries.length > 60) dl.append(el('dt', 'empty', '...'), el('dd', 'empty', (entries.length - 60) + ' more not shown'));
  return dl;
}
function render(r) {
  root.replaceChildren();
  if (!r || typeof r !== 'object') { root.append(el('p', 'empty', 'No data came back. Missing data is not zero.')); return; }
  meta.textContent = r.asOf ? 'As of ' + new Date(r.asOf).toLocaleString() : '';
  for (const key of ['operating', 'joseMemory', 'callBrain']) {
    const s = r[key]; if (!s) continue;
    const box = el('section'), h = el('h2'); h.append(el('span', '', TITLES[key]));
    h.append(el('span', s.status === 'ok' ? 'ok' : 'bad', s.status === 'ok' ? 'ok' : 'unavailable'));
    box.append(h);
    box.append(s.status === 'ok' ? value(s.data, 0) : el('p', 'bad', 'Unavailable: ' + (s.error || 'could not be read') + '. This is not zero data.'));
    root.append(box);
  }
}
let nextId = 1; const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*'); setTimeout(() => { if (pending.delete(id)) reject(new Error('timeout')); }, 30000); });
window.addEventListener('message', e => {
  const m = e.data; if (!m || m.jsonrpc !== '2.0') return;
  if (m.id !== undefined && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); return; }
  if (m.method === 'ui/notifications/tool-result') render((m.params && (m.params.structuredContent || m.params.result && m.params.result.structuredContent)) || null);
});
document.getElementById('refresh').onclick = async () => {
  try { const out = await send('tools/call', { name: 'brain_snapshot', arguments: {} }); render(out && out.structuredContent); }
  catch { meta.textContent = 'Refresh failed. The data shown may be old.'; }
};
send('ui/initialize', { protocolVersion: '2025-11-21', appInfo: { name: 'a2z-brain', version: '1.0.0' }, appCapabilities: {} })
  .then(() => parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*')).catch(() => {});
</script></body></html>`;

export const brainResources = [{ uri: BRAIN_MCP_URI, name: 'a2z-brain', title: 'A2Z brain', description: 'Read-only view of brain_snapshot', mimeType: MIME_MCP_APP }];
export function readBrainResource(uri) {
  if (uri !== BRAIN_MCP_URI) return null;
  return { uri, mimeType: MIME_MCP_APP, text: page, _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } };
}
