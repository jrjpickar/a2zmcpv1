const status = document.getElementById('status');
const token = new URLSearchParams(location.hash.slice(1)).get('ticket');
history.replaceState(null, '', location.pathname);
try {
  if (!token) throw new Error('Request a fresh admin link from Slack.');
  const response = await fetch('/api/admin-session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'redeem', token }), signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error((await response.json()).error);
  location.replace('/#settings');
} catch (error) { status.textContent = error.message || 'Admin sign-in failed.'; }
