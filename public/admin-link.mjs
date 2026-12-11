const card = document.getElementById('card');
const title = document.getElementById('gate-title');
const status = document.getElementById('status');
const actions = document.getElementById('actions');
const retry = document.getElementById('retry');

// Copy for each screen. The one-time link is never written to the page, the console or any message.
const SCREENS = {
  checking: ['Verifying your admin link', 'One moment. This takes a few seconds.'],
  success: ['You are signed in', 'Opening your dashboard settings.'],
  missing: ['Open your link from Slack', 'This page needs a one-time admin link. In Slack, ask JARVIS for an admin link, then open it on this device.'],
  expired: ['This link cannot be used', 'It may have expired, already been used, or been opened from the wrong address. Ask JARVIS in Slack for a new admin link.'],
  unavailable: ['Sign-in is unavailable', 'We could not reach A2Z just now. Check your connection and try again. Your link may still be valid.'],
  error: ['Sign-in did not complete', 'Something went wrong while checking your link. Ask JARVIS in Slack for a new admin link.'],
};

function show(state) {
  const [heading, text] = SCREENS[state];
  const settled = state !== 'checking' && state !== 'success';
  card.dataset.state = state;
  card.setAttribute('aria-busy', state === 'checking' ? 'true' : 'false');
  title.textContent = heading;
  status.textContent = text;
  actions.hidden = !settled;
  retry.hidden = state !== 'unavailable';
  document.title = heading + ' · A2Z';
  // Move focus to the heading on a final problem screen so keyboard and screen reader users land on it.
  if (settled) title.focus();
}

const token = new URLSearchParams(location.hash.slice(1)).get('ticket');
history.replaceState(null, '', location.pathname);

async function redeem() {
  show('checking');
  try {
    const response = await fetch('/api/admin-session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'redeem', token }), signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      show('success');
      setTimeout(() => location.replace('/#settings'), 900);
    } else if (response.status === 403) show('expired');
    else if (response.status >= 500 || response.status === 429) show('unavailable');
    else show('error');
  } catch {
    // Timeouts and dropped connections mean the server never answered, so the link may still be good.
    show('unavailable');
  }
}

retry.addEventListener('click', redeem);
if (token) await redeem();
else show('missing');
