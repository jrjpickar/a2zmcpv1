// Runs on HighLevel's own page (agency Custom JavaScript; see docs/HIGHLEVEL-IFRAME.md). It shows the floating Call Jose window over
// all of HighLevel, so a call goes on while the person changes pages. HighLevel does not let its Custom Page frame open a Tailscale
// address, so the window has to live here. It reads nothing from HighLevel. It takes one thing from the A2Z page: a call link.
import { createCallWidget } from './call-widget.mjs';

const DASHBOARD = new URL(import.meta.url).origin;
const CALL = 'https://a2z-mcp.tail24a93f.ts.net';
const allowOrigin = url => url.origin === CALL && url.pathname === '/voice.html';

export function startLoader(win = window) {
  if (win.top !== win || win.a2zCallLoader) return null;
  win.a2zCallLoader = true;
  let page = null; // the A2Z frame that asked last
  const waiting = new Map();
  const tell = message => { try { page?.postMessage(message, DASHBOARD); } catch { /* the person left that page */ } };
  const frameOf = source => [...win.document.querySelectorAll('iframe')].find(item => item.contentWindow === source);
  const getLink = () => new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('Open the Jose page in the HighLevel menu, then press Call Jose.')); }, 12000);
    waiting.set(id, { resolve, reject, timer });
    if (!page || !frameOf(page)) { clearTimeout(timer); waiting.delete(id); return reject(new Error('Open the Jose page in the HighLevel menu, then press Call Jose.')); }
    tell({ type: 'a2z-call-need-link', id });
  });
  const widget = createCallWidget({ win, getLink, allowOrigin, onClose: () => tell({ type: 'a2z-call-closed' }) });
  win.addEventListener('message', event => {
    if (event.origin !== DASHBOARD || !event.data || typeof event.data !== 'object') return;
    const frame = frameOf(event.source);
    if (!frame) return;
    const { type, id, url, error } = event.data;
    if (type === 'a2z-call-hello') { page = event.source; tell({ type: 'a2z-call-host', open: widget.isOpen }); }
    else if (type === 'a2z-call-open') {
      page = event.source;
      widget.open({ startLeft: Math.max(12, Math.round(frame.getBoundingClientRect().left) + 12) });
      tell({ type: 'a2z-call-opened' });
    } else if (type === 'a2z-call-link' && waiting.has(id)) {
      const { resolve, reject, timer } = waiting.get(id);
      waiting.delete(id);
      clearTimeout(timer);
      if (typeof url === 'string') resolve(url); else reject(new Error(typeof error === 'string' ? error.slice(0, 200) : 'Call Jose is unavailable.'));
    }
  });
  return widget;
}
if (typeof window !== 'undefined') startLoader();
