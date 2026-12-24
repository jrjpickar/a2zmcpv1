import { mountVoice } from './voice.js';
import { browserKind, chromeLink } from './voice-browser.mjs';

const launch = new URLSearchParams(location.hash.slice(1)).get('launch') || '';
const fullLink = location.href;
history.replaceState(null, '', location.pathname + location.search);
const preset = new URLSearchParams(location.search).get('preset');
// Inside the floating call window (call-widget.mjs) the page around the call is told its state: never words, sound or keys.
const embedded = window.parent !== window;
let latest = { state: 'idle', label: '' };
const report = value => { latest = value; if (embedded) window.parent.postMessage({ type: 'a2z-call', ...value }, '*'); };
// ?local=1: our own dashboard, on this same address, signs the call in. Another site's page cannot be read here, so it gets nothing.
let own = null;
if (embedded && !launch && new URLSearchParams(location.search).get('local') === '1') { try { own = window.parent.a2zCall || null; } catch { /* another site */ } }
if (embedded) document.documentElement.classList.add('embedded');
const panel = document.getElementById('voice-panel');
const call = mountVoice(panel, { ...(own ? { getHeaders: own.headers } : { launch }), onState: report,
  getPreset: () => (own ? own.preset() : ['today', 'wtd', 'mtd', '30d', 'ytd'].includes(preset) ? preset : 'mtd') });
if (embedded) {
  window.addEventListener('message', event => {
    if (event.source === window.parent && event.data?.type === 'a2z-call-end') panel.dispatchEvent(new Event('close'));
  });
  report(latest);
}
if (!launch && !own) call.unavailable();
// Pressing Call Jose is the go-ahead: connect and turn the mic on at once.
else if (embedded) void call.start();
else {
  // The link is only redeemed when Start is pressed, so it is safe to move it to Chrome first.
  const kind = browserKind(navigator.userAgent, navigator.userAgentData?.brands || []);
  if (kind === 'ok') void call.start();
  else {
    const note = document.createElement('p');
    note.className = 'voice-browser-note';
    note.setAttribute('role', 'status');
    note.textContent = 'Call Jose works best in Chrome. ';
    const button = document.createElement('button');
    button.type = 'button';
    if (kind === 'ios') {
      button.textContent = 'Open in Chrome';
      button.onclick = () => { location.href = chromeLink(fullLink); };
    } else {
      button.textContent = 'Copy link for Chrome';
      button.onclick = async () => {
        try { await navigator.clipboard.writeText(fullLink); button.textContent = 'Copied. Paste it in Chrome.'; }
        catch { button.textContent = 'Copy failed. Open a fresh Call Jose link in Chrome.'; }
      };
    }
    note.append(button);
    document.getElementById('voice-panel').before(note);
  }
}
