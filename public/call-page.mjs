// Opens the same Call Jose page /call-a2z opens, signed in as this person. Call it straight from a click, or the browser blocks the tab.
// false: the tab was blocked. Throws when the server gives no link.
export async function openCallPage(getHeaders = () => ({})) {
  const tab = window.open('', '_blank');
  if (!tab) return false;
  tab.opener = null;
  try {
    const response = await fetch('/api/voice', { method: 'POST', headers: { 'Content-Type': 'application/json', ...await getHeaders() },
      body: JSON.stringify({ action: 'launch' }), signal: AbortSignal.timeout(10000) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Call Jose unavailable.');
    tab.location.replace(new URL(value.url, window.location.href).href);
    return true;
  } catch (error) { tab.close(); throw error; }
}
