import { mountVoice } from './voice.js';
import { browserKind, chromeLink } from './voice-browser.mjs';

const launch = new URLSearchParams(location.hash.slice(1)).get('launch') || '';
const fullLink = location.href;
history.replaceState(null, '', location.pathname + location.search);
const preset = new URLSearchParams(location.search).get('preset');
const call = mountVoice(document.getElementById('voice-panel'), { launch, getPreset: () => ['today', 'wtd', 'mtd', '30d', 'ytd'].includes(preset) ? preset : 'mtd' });
if (!launch) call.unavailable();
else {
  // The link is only redeemed when Start is pressed, so it is safe to move it to Chrome first.
  const kind = browserKind(navigator.userAgent, navigator.userAgentData?.brands || []);
  if (kind !== 'ok') {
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
