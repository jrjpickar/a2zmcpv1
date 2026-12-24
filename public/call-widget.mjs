// The floating Call Jose window: starts at the lower left, drags anywhere, shrinks to a small bar, and stays inside the screen.
// Used by the dashboard (app.js) and by the loader on HighLevel's own page (ghl-call-loader.mjs), so it imports nothing.
// The call itself is /voice.html in a frame. This file never sees audio, words or keys, only the call state.
const STYLE = `
:host { all: initial; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.box { position: fixed; z-index: 2147483000; display: flex; flex-direction: column; overflow: hidden; color: #f3f0ea; background: #101411;
  border: 1px solid #39443b; border-radius: 16px; box-shadow: 0 18px 50px #000a, 0 2px 8px #0006; font: 500 14px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif; }
.bar { display: flex; align-items: center; gap: 8px; flex: none; min-height: 48px; padding: 2px 4px 2px 14px; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; background: #171d18; }
.box.moving .bar { cursor: grabbing; }
.bar:focus-visible, button:focus-visible { outline: 3px solid #fff; outline-offset: -3px; border-radius: 12px; }
.dot { flex: none; width: 10px; height: 10px; border-radius: 50%; background: #6c776d; }
.box[data-state="connecting"] .dot, .box[data-state="reconnecting"] .dot, .box[data-state="thinking"] .dot { background: #e6b072; }
.box[data-state="ready"] .dot, .box[data-state="listening"] .dot, .box[data-state="hearing"] .dot { background: #7bd6a4; }
.box[data-state="speaking"] .dot { background: #8fb8ff; }
.box[data-state="error"] .dot { background: #ff8585; }
.name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.name b { font-weight: 650; } .name span { color: #b8c0b8; margin-left: 6px; }
button { font: inherit; color: inherit; cursor: pointer; border: 0; background: transparent; }
.bar button { flex: none; width: 44px; height: 44px; font-size: 20px; line-height: 1; border-radius: 12px; }
.bar button:hover { background: #2a332c; }
.body { position: relative; flex: 1; min-height: 0; background: #101411; }
iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
.box.moving iframe { pointer-events: none; }
.note { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center; gap: 12px; padding: 20px; text-align: center; background: #101411; }
.note p { margin: 0; } .note button { min-height: 48px; border: 1px solid #39443b; border-radius: 12px; font-weight: 650; }
.note button.main { background: #7bd6a4; color: #07140d; border-color: #7bd6a4; }
.box.small .body { visibility: hidden; position: absolute; width: 1px; height: 1px; }
`;
const GAP = 12, READY_MS = 9000, LINK_MS = 100000;

// Keep the box fully on screen. Pure, so it can be tested.
export function clampBox({ x, y, width, height }, view) {
  const maxX = Math.max(GAP, view.width - width - GAP), maxY = Math.max(GAP, view.height - height - GAP);
  return { x: Math.min(maxX, Math.max(GAP, x)), y: Math.min(maxY, Math.max(GAP, y)) };
}
export function boxSize(view, small) {
  const phone = view.width <= 640;
  if (small) return { width: Math.min(260, view.width - 2 * GAP), height: 50 };
  return { width: phone ? view.width - 2 * GAP : Math.min(380, view.width - 2 * GAP), height: Math.min(phone ? Math.round(view.height * 0.8) : 600, view.height - 2 * GAP) };
}

// getLink(): resolves to a fresh call address. openWindow(): opens the call in its own window, straight from the tap.
export function createCallWidget({ win = window, getLink, openWindow, onClose = () => {}, allowOrigin }) {
  const doc = win.document;
  let host = null, box, frame, note, bar, stateText, smallButton;
  let small = false, spot = null, left = GAP, loaded = null, readyTimer = null, live = false, ready = false, opening = 0;
  try { spot = JSON.parse(win.localStorage.getItem('a2z-call-spot')); } catch { /* storage can be unavailable */ }
  if (!(Number.isFinite(spot?.x) && Number.isFinite(spot?.up))) spot = null;

  const viewport = () => ({ width: win.innerWidth, height: win.visualViewport?.scale === 1 ? Math.min(win.innerHeight, win.visualViewport.height) : win.innerHeight });
  // The place is kept from the bottom left corner, so it stays put when the window changes size or the box shrinks.
  function layout() {
    if (!host) return;
    const view = viewport(), size = boxSize(view, small);
    const at = clampBox({ x: spot ? spot.x : left, y: view.height - size.height - (spot ? spot.up : GAP), ...size }, view);
    Object.assign(box.style, { width: size.width + 'px', height: size.height + 'px', left: at.x + 'px', top: at.y + (win.visualViewport?.scale === 1 ? win.visualViewport.offsetTop : 0) + 'px' });
  }
  function moveTo(x, y) {
    const view = viewport(), size = boxSize(view, small), at = clampBox({ x, y, ...size }, view);
    spot = { x: at.x, up: view.height - at.y - size.height };
    layout();
  }
  const keepSpot = () => { try { win.localStorage.setItem('a2z-call-spot', JSON.stringify(spot)); } catch { /* keep it for this page only */ } };
  function setSmall(value) {
    small = value;
    box.classList.toggle('small', small);
    smallButton.textContent = small ? '▢' : '–';
    smallButton.setAttribute('aria-label', small ? 'Open the call window' : 'Shrink the call window');
    layout();
  }
  function setState({ state = 'idle', label = '', mic = false }) {
    box.dataset.state = state;
    stateText.textContent = label + (mic && state === 'ready' ? ' · mic on' : '');
  }
  function showNote(text, buttons = []) {
    note.replaceChildren(Object.assign(doc.createElement('p'), { textContent: text }), ...buttons.map(([name, run], i) => {
      const button = Object.assign(doc.createElement('button'), { type: 'button', textContent: name, className: i ? '' : 'main' });
      button.onclick = run;
      return button;
    }));
    note.hidden = false;
  }

  function build() {
    host = doc.createElement('div');
    host.id = 'a2z-call-widget';
    const root = host.attachShadow({ mode: 'open' });
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync(STYLE);
    root.adoptedStyleSheets = [sheet];
    const make = (tag, props = {}) => Object.assign(doc.createElement(tag), props);
    box = make('section', { className: 'box' });
    box.setAttribute('aria-label', 'Call Jose');
    bar = make('div', { className: 'bar', tabIndex: 0 });
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Call window. Drag it, or press the arrow keys, to move it.');
    const name = make('div', { className: 'name' });
    stateText = make('span');
    stateText.setAttribute('role', 'status');
    name.append(make('b', { textContent: 'Jose' }), stateText);
    smallButton = make('button', { type: 'button' });
    smallButton.onclick = () => setSmall(!small);
    const shut = make('button', { type: 'button', textContent: '×' });
    shut.setAttribute('aria-label', 'End and close the call');
    shut.onclick = close;
    bar.append(make('span', { className: 'dot' }), name, smallButton, shut);
    const body = make('div', { className: 'body' });
    note = make('div', { className: 'note', hidden: true });
    body.append(note);
    box.append(bar, body);
    root.append(box);
    doc.documentElement.append(host); // outside <body>, so a page that redraws itself does not end the call

    let drag = null;
    bar.addEventListener('pointerdown', event => {
      if (event.button || event.target.closest('button')) return;
      const at = box.getBoundingClientRect();
      drag = { id: event.pointerId, dx: event.clientX - at.left, dy: event.clientY - at.top, x: event.clientX, y: event.clientY, moved: false };
      bar.setPointerCapture(event.pointerId);
    });
    bar.addEventListener('pointermove', event => {
      if (event.pointerId !== drag?.id) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
      drag.moved = true;
      box.classList.add('moving');
      moveTo(event.clientX - drag.dx, event.clientY - drag.dy - (win.visualViewport?.scale === 1 ? win.visualViewport.offsetTop : 0));
    });
    const drop = event => {
      if (event.pointerId !== drag?.id) return;
      const { moved } = drag;
      drag = null;
      box.classList.remove('moving');
      if (moved) keepSpot();
      else if (small && event.type === 'pointerup') setSmall(false); // a tap on the small bar opens it
    };
    bar.addEventListener('pointerup', drop);
    bar.addEventListener('pointercancel', drop);
    bar.addEventListener('keydown', event => {
      const step = { ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24] }[event.key];
      if (!step || event.target !== bar) return;
      event.preventDefault();
      const at = box.getBoundingClientRect();
      moveTo(at.left + step[0], at.top + step[1]);
      keepSpot();
    });
    win.addEventListener('resize', layout);
    win.visualViewport?.addEventListener('resize', layout);
    win.visualViewport?.addEventListener('scroll', layout);
    win.addEventListener('message', onMessage);
  }

  function onMessage(event) {
    if (!frame || event.source !== frame.contentWindow || event.origin !== new URL(loaded.url).origin || event.data?.type !== 'a2z-call') return;
    if (!ready) { ready = true; clearTimeout(readyTimer); note.hidden = true; }
    live = event.data.live === true;
    setState(event.data);
    if (event.data.done === true) showNote('The call has ended.', [['Call again', renew], ['Close', close]]);
    else note.hidden = true;
  }

  function load(url) {
    frame?.remove();
    ready = live = false;
    loaded = { url, at: Date.now() };
    frame = doc.createElement('iframe');
    frame.title = 'Call with Jose';
    // local-network: Chrome counts a Tailscale address as local and asks the person once.
    frame.allow = ['microphone', 'autoplay', 'screen-wake-lock', 'clipboard-write', 'local-network-access', 'local-network'].map(name => name + ' ' + new URL(url).origin).join('; ');
    frame.referrerPolicy = 'no-referrer';
    frame.src = url;
    note.before(frame);
    note.hidden = true;
    setState({ state: 'connecting', label: 'Opening' });
    clearTimeout(readyTimer);
    readyTimer = setTimeout(() => {
      setState({ state: 'error', label: 'Not reached' });
      showNote('Jose’s private line has not answered. Check that Tailscale is on. If the browser asks to reach devices on your network, choose Allow.',
        [['Try again', renew], ...(openWindow ? [['Open in its own window', () => { openWindow(); close(); }]] : [])]);
    }, READY_MS);
  }
  async function renew() {
    const turn = ++opening;
    setState({ state: 'connecting', label: 'Opening' });
    showNote('Opening the line to Jose…');
    try {
      // A link works once and for two minutes. An unused fresh one can be tried again as it is.
      const url = loaded && !ready && Date.now() - loaded.at < LINK_MS ? loaded.url : await getLink();
      if (turn !== opening || !host) return;
      if (allowOrigin && !allowOrigin(new URL(url))) throw new Error('Invalid Call Jose link.');
      load(url);
    } catch (error) {
      if (turn !== opening || !host) return;
      setState({ state: 'error', label: 'No line' });
      showNote(error.message || 'Call Jose is unavailable.', [['Try again', renew], ['Close', close]]);
    }
  }
  // url: a link already in hand. startLeft: where the lower left corner is, when a menu covers the screen's own corner.
  function open({ url, startLeft = GAP } = {}) {
    left = startLeft;
    if (host) {
      setSmall(false);
      bar.focus({ preventScroll: true });
      if (live || (frame && ready && note.hidden)) return; // never replace a call that is open
    } else { build(); setSmall(false); }
    if (url) {
      if (allowOrigin && !allowOrigin(new URL(url))) return showNote('Invalid Call Jose link.', [['Close', close]]);
      opening++;
      load(url);
    } else void renew();
  }
  function close() {
    if (!host) return;
    opening++;
    clearTimeout(readyTimer);
    const old = { host, frame };
    // Let the call page end its session and free the microphone before the frame goes.
    try { if (ready) old.frame.contentWindow.postMessage({ type: 'a2z-call-end' }, new URL(loaded.url).origin); } catch { /* already gone */ }
    old.host.style.display = 'none';
    setTimeout(() => old.host.remove(), 400);
    win.removeEventListener('resize', layout);
    win.visualViewport?.removeEventListener('resize', layout);
    win.visualViewport?.removeEventListener('scroll', layout);
    win.removeEventListener('message', onMessage);
    host = frame = loaded = null;
    live = ready = small = false;
    onClose();
  }
  return { open, close, get isOpen() { return Boolean(host); }, get isLive() { return live; } };
}
