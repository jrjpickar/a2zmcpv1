// Opens the same Call Jose page /call-a2z opens, signed in as this person. Call it straight from a click, or the browser blocks the tab.
// false: the tab was blocked. Throws when the server gives no link.
export async function openCallPage(getHeaders = () => ({}), getPreset = () => 'mtd') {
  const tab = window.open('', '_blank');
  if (!tab) return false;
  tab.opener = null;
  try {
    const response = await fetch('/api/voice', { method: 'POST', headers: { 'Content-Type': 'application/json', ...await getHeaders() },
      body: JSON.stringify({ action: 'launch' }), signal: AbortSignal.timeout(10000) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Call Jose unavailable.');
    if (value.local === true) { tab.close(); return 'local'; }
    const target = new URL(value.url, window.location.href);
    const local = target.origin === window.location.origin && ['localhost', '127.0.0.1'].includes(target.hostname);
    if (!(local || (target.protocol === 'https:' && target.hostname.endsWith('.ts.net'))) || target.pathname !== '/voice.html') throw new Error('Invalid Call Jose link.');
    target.searchParams.set('preset', getPreset());
    tab.location.replace(target.href);
    return true;
  } catch (error) { tab.close(); throw error; }
}
