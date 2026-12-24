// The A2Z dashboard as an in-chat widget. One HTML page, served as an MCP App (Claude and other MCP Apps hosts)
// and as an OpenAI Apps SDK widget (ChatGPT). It shows the a2z_operating_report result the tool call returned.
// The page makes no network requests. Refresh calls the tool through the host. "Open full dashboard" opens
// DASHBOARD_URL (https only) in the user's browser.
export const WIDGET_MCP_URI = 'ui://a2z/dashboard.html';
export const WIDGET_OPENAI_URI = 'ui://widget/a2z-dashboard.html';
export const MIME_MCP_APP = 'text/html;profile=mcp-app';
export const MIME_OPENAI = 'text/html+skybridge';

export const reportToolMeta = Object.freeze({
  ui: { resourceUri: WIDGET_MCP_URI },
  'openai/outputTemplate': WIDGET_OPENAI_URI,
  'openai/toolInvocation/invoking': 'Pulling the A2Z numbers',
  'openai/toolInvocation/invoked': 'A2Z dashboard ready',
  'openai/widgetAccessible': true,
});

const page = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>A2Z dashboard</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#14171a;--mut:#5b6670;--line:#dde2e6;--card:#f5f7f8;--ok:#177a3c;--warn:#a15c00;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#16191c;--fg:#eceff1;--mut:#9aa6af;--line:#2d3338;--card:#1e2327;--ok:#4cc57a;--warn:#f0a63a;--bad:#ff7b6f}}
*{box-sizing:border-box}body{margin:0;padding:14px;font:14px/1.4 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-bottom:12px}
h1{font-size:16px;margin:0}h2{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut);margin:16px 0 6px}
.sub{color:var(--mut);font-size:12px}.row{display:flex;gap:6px;flex-wrap:wrap}
button,select{font:inherit;padding:5px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);cursor:pointer}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}
.tile b{display:block;font-size:20px}.tile span{color:var(--mut);font-size:12px}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:5px 6px;border-bottom:1px solid var(--line);font-size:13px}th{color:var(--mut);font-weight:500}td.n,th.n{text-align:right}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.empty{color:var(--mut)}
</style></head><body><header><div><h1>A2Z operating dashboard</h1><div class="sub" id="meta">Waiting for data</div></div>
<div class="row"><select id="preset" aria-label="Range"><option value="today">Today</option><option value="wtd">Week to date</option><option value="mtd">Month to date</option><option value="30d">Last 30 days</option><option value="ytd">Year to date</option></select>
<button id="refresh">Refresh</button><button id="open" hidden>Open full dashboard</button></div></header><main id="root"></main>
<script>
const DASHBOARD_URL = __DASHBOARD_URL__;
const root = document.getElementById('root'), meta = document.getElementById('meta'), preset = document.getElementById('preset');
const money = v => typeof v === 'number' ? '$' + Math.round(v).toLocaleString('en-US') : 'Not available';
const num = v => typeof v === 'number' ? v.toLocaleString('en-US') : 'Not available';
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
function tile(label, value) { const t = el('div', 'tile'); t.append(el('b', '', value), el('span', '', label)); return t; }
function section(title) { root.append(el('h2', '', title)); }
// A short report (model view) carries the same groups without kpis. Shape it like the full one.
const full = r => (!r || typeof r !== 'object' || r.kpis || !r.funnel ? r : { ...r, kpis: { funnel: r.funnel, workforce: r.workforce, runway: r.runway, pipelines: (r.pipelines || []).map(p => ({ name: p[0], count: p[1], amount: p[2] })) } });
const pick = r => full(r && (r._meta && r._meta['a2z/report'] || r.structuredContent || r.result && r.result.structuredContent) || null);
function render(r) {
  root.replaceChildren();
  if (!r || typeof r !== 'object' || !r.kpis) { root.append(el('p', 'empty', 'No report data came back. Missing data is not zero.')); return; }
  meta.textContent = (r.mode === 'sample' ? 'SAMPLE DATA. ' : '') + (r.range ? r.range.from + ' to ' + r.range.to : '') + (r.generatedAt ? ' | generated ' + new Date(r.generatedAt).toLocaleString() : '');
  const k = r.kpis;
  if (k.funnel) { section('Funnel'); const g = el('div', 'grid'); g.append(tile('Leads', num(k.funnel.leads)), tile('Proposals', num(k.funnel.proposals)), tile('Wins', num(k.funnel.wins))); root.append(g); }
  if (Array.isArray(k.pipelines) && k.pipelines.length) {
    section('Won sales by pipeline'); const t = el('table'); const h = el('tr'); ['Pipeline', 'Jobs', 'Amount', 'Missing value'].forEach((x, i) => h.append(el('th', i ? 'n' : '', x))); t.append(h);
    for (const p of k.pipelines) { const tr = el('tr'); tr.append(el('td', '', p.name || p.id), el('td', 'n', num(p.count)), el('td', 'n', money(p.amount)), el('td', 'n' + (p.missingValue ? ' warn' : ''), num(p.missingValue))); t.append(tr); }
    root.append(t);
  }
  if (k.workforce) { section('Workforce' + (k.workforce.asOf ? ' as of ' + k.workforce.asOf : '')); const g = el('div', 'grid'); g.append(tile('Workers', num(k.workforce.workers)), tile('Booked', num(k.workforce.booked)), tile('Available', num(k.workforce.available)), tile('Jobs', num(k.workforce.jobs))); root.append(g); }
  if (k.runway) { section('Runway'); const g = el('div', 'grid'); g.append(tile('Cash', money(k.runway.cash)), tile('Monthly burn', money(k.runway.monthlyBurn)), tile(k.runway.estimated ? 'Months (estimated)' : 'Months', typeof k.runway.months === 'number' ? k.runway.months.toFixed(1) : 'Not available')); root.append(g); }
  const sources = r.system && r.system.sources;
  if (sources) {
    section('System health'); const t = el('table');
    for (const [name, s] of Object.entries(sources)) { const tr = el('tr'); const st = String(s && s.status || 'unknown'); tr.append(el('td', '', name), el('td', st === 'ok' || st === 'live' ? 'ok' : st === 'error' || st === 'down' ? 'bad' : 'warn', st), el('td', 'sub', (s && s.detail) || '')); t.append(tr); }
    root.append(t);
  }
}
// ---- host bridge: ChatGPT (window.openai) and MCP Apps hosts (postMessage JSON-RPC) ----
let nextId = 1; const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, { resolve, reject }); parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*'); setTimeout(() => { if (pending.delete(id)) reject(new Error('timeout')); }, 20000); });
window.addEventListener('message', e => {
  const m = e.data; if (!m || m.jsonrpc !== '2.0') return;
  if (m.id !== undefined && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); return; }
  if (m.method === 'ui/notifications/tool-result') render(pick(m.params));
});
async function refresh() {
  const args = { preset: preset.value };
  try {
    if (window.openai && window.openai.callTool) { const out = await window.openai.callTool('a2z_operating_report', args); render(pick(out)); }
    else { const out = await send('tools/call', { name: 'a2z_operating_report', arguments: args }); render(pick(out)); }
  } catch { meta.textContent = 'Refresh failed. The numbers shown may be old.'; }
}
document.getElementById('refresh').onclick = refresh; preset.onchange = refresh;
if (DASHBOARD_URL) {
  const b = document.getElementById('open'); b.hidden = false;
  b.onclick = () => { if (window.openai && window.openai.openExternal) window.openai.openExternal({ href: DASHBOARD_URL }); else send('ui/open-link', { url: DASHBOARD_URL }).catch(() => {}); };
}
if (window.openai) {
  const show = () => { if (window.openai.toolOutput) render(pick({ _meta: window.openai.toolResponseMetadata, structuredContent: window.openai.toolOutput })); };
  show(); window.addEventListener('openai:set_globals', show);
} else {
  send('ui/initialize', { protocolVersion: '2025-11-21', appInfo: { name: 'a2z-dashboard', version: '1.0.0' }, appCapabilities: {} })
    .then(() => parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*')).catch(() => {});
}
</script></body></html>`;

// The dashboard link is injected as a JSON string literal, and only when it is a plain https URL.
export function widgetHtml(env = process.env) {
  let link = '';
  try {
    const url = new URL(env.DASHBOARD_URL || '');
    if (url.protocol === 'https:' && !url.username && !url.password) link = url.href;
  } catch { /* no link */ }
  return page.replace('__DASHBOARD_URL__', JSON.stringify(link).replace(/</g, '\\u003c'));
}

export const resources = env => [
  { uri: WIDGET_MCP_URI, name: 'a2z-dashboard', title: 'A2Z dashboard', description: 'Operating numbers from a2z_operating_report', mimeType: MIME_MCP_APP },
  { uri: WIDGET_OPENAI_URI, name: 'a2z-dashboard-chatgpt', title: 'A2Z dashboard (ChatGPT)', description: 'Operating numbers from a2z_operating_report', mimeType: MIME_OPENAI },
];
export function readResource(uri, env) {
  const entry = resources(env).find(item => item.uri === uri);
  if (!entry) return null;
  return { uri, mimeType: entry.mimeType, text: widgetHtml(env), _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } }, 'openai/widgetPrefersBorder': true,
    'openai/widgetDescription': 'A2Z operating dashboard: funnel, won sales by pipeline, workforce, runway and system health.',
    'openai/widgetCSP': { connect_domains: [], resource_domains: [] } } };
}
