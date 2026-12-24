// Makes the key form easy on a phone: Paste, Show, "keep me signed in" on for a personal key, and how to install the app.
// Used by the private server's sign-in page and by the form on the dashboard page. The key stays in the field and is never stored here.
export const cleanKey = value => String(value ?? '').replace(/^\s*Bearer\s+/i, '').replace(/[\s"'`“”‘’]/g, '');
export const isPersonKey = value => cleanKey(value).startsWith('a2z_');

// An iPhone keeps a Home Screen app apart from the browser, so signing in must happen inside the app there.
export function installHint({ userAgent = '', standalone = false, touch = 0 } = {}) {
  if (standalone) return null;
  if (/iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touch > 1)) {
    return { kind: 'ios', text: 'On iPhone, add the app first: tap Share, then Add to Home Screen. Open Jose from there and paste your key.' };
  }
  if (/Android/.test(userAgent)) return { kind: 'android', text: 'Want Jose as an app? Open the Chrome menu and tap Install app or Add to Home screen.' };
  return null;
}

export function easySignIn(form, { win = window } = {}) {
  const doc = form.ownerDocument, input = form.querySelector('#key'), stay = form.querySelector('#remember');
  const button = (text, run) => { const item = doc.createElement('button'); item.type = 'button'; item.textContent = text; item.className = 'signin-tool'; item.onclick = run; return item; };
  let chosen = false;
  stay.addEventListener('change', () => { chosen = true; });
  const tidy = () => { if (!chosen && isPersonKey(input.value)) stay.checked = true; };
  input.addEventListener('input', tidy);
  form.addEventListener('submit', () => { input.value = cleanKey(input.value); tidy(); }, { capture: true });
  const tools = doc.createElement('div');
  tools.className = 'signin-tools';
  const show = button('Show', () => { const hidden = input.type === 'password'; input.type = hidden ? 'text' : 'password'; show.textContent = hidden ? 'Hide' : 'Show'; });
  if (win.navigator.clipboard?.readText) {
    const paste = button('Paste key', async () => {
      try { input.value = cleanKey(await win.navigator.clipboard.readText()); tidy(); }
      catch { /* not allowed: the person can still paste by hand */ }
      if (isPersonKey(input.value)) form.requestSubmit(); else input.focus();
    });
    tools.append(paste);
  }
  tools.append(show);
  input.after(tools);
  const hint = installHint({ userAgent: win.navigator.userAgent, touch: win.navigator.maxTouchPoints, standalone: win.navigator.standalone === true || win.matchMedia('(display-mode: standalone)').matches });
  if (!hint) return;
  const box = doc.createElement('p');
  box.className = 'install-hint';
  box.textContent = hint.text;
  hint.kind === 'ios' ? form.before(box) : form.after(box);
  win.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    box.replaceChildren(button('Install the Jose app', () => { void event.prompt(); }));
  });
}

if (typeof document !== 'undefined' && document.body?.dataset.signin === 'page') easySignIn(document.getElementById('signin'));
