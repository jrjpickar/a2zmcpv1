// Call links, and the ways to show a call: over HighLevel (ghl-call-loader.mjs), in this page (call-widget.mjs), or in a small window.
// Every way opens the same Call Jose page that /call-a2z opens, signed in as this person.

// The address of a new call. It works once, for two minutes. local: this server also runs the call, so the page can sign in by itself.
export async function callLink(getHeaders = () => ({}), getPreset = () => 'mtd') {
  const response = await fetch('/api/voice', { method: 'POST', headers: { 'Content-Type': 'application/json', ...await getHeaders() },
    body: JSON.stringify({ action: 'launch' }), signal: AbortSignal.timeout(10000) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Call Jose unavailable.');
  if (value.local === true) return 'local';
  const target = new URL(value.url, window.location.href);
  const local = target.origin === window.location.origin && ['localhost', '127.0.0.1'].includes(target.hostname);
  if (!(local || (target.protocol === 'https:' && target.hostname.endsWith('.ts.net'))) || target.pathname !== '/voice.html') throw new Error('Invalid Call Jose link.');
  target.searchParams.set('preset', getPreset());
  return target.href;
}

// Call it straight from a click, or the browser blocks the window. false: it was blocked. Throws when the server gives no link.
export async function openCallPage(getHeaders, getPreset) {
  const height = Math.min(680, window.screen?.availHeight || 680);
  const top = (window.screen?.availTop || 0) + (window.screen?.availHeight || height) - height;
  const tab = window.open('', '_blank', 'popup=yes,width=400,height=' + height + ',left=' + ((window.screen?.availLeft || 0) + 12) + ',top=' + top);
  if (!tab) return false;
  tab.opener = null;
  try {
    const link = await callLink(getHeaders, getPreset);
    if (link === 'local') { tab.close(); return 'local'; }
    tab.location.replace(link);
    return true;
  } catch (error) { tab.close(); throw error; }
}

// May a frame in this page open a Tailscale address? Chrome counts it as "local network", and the page around us can forbid that.
// Browsers without the rule have nothing to forbid.
export function localNetworkAllowed(doc = document) {
  const policy = doc.permissionsPolicy || doc.featurePolicy;
  try {
    const known = policy?.features?.() || [];
    const name = ['local-network', 'local-network-access'].find(item => known.includes(item));
    return !name || policy.allowsFeature(name);
  } catch { return true; }
}
