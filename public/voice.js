import { openCallPage } from './call-page.mjs';
import { createKokoro } from './kokoro-tts.mjs';
import { createTailnetVoice } from './voice-tailnet.mjs';
import { isInterruption, isNoiseTranscript } from './voice-noise.mjs';
import { createChunkPlayer } from './voice-chunks.mjs';
import { createTurnJoiner } from './voice-endpoint.mjs';
import { initialRoute, reduceRoute, routeQuiet, routeText } from './voice-status.mjs';
import { createOnce } from './voice-once.mjs';

const panel = `
  <div class="call" data-stage data-state="idle" data-mic-state="off">
    <header class="call-head">
      <h1 id="voice-title">Call Jose</h1>
      <p class="voice-meta"><span data-micstate class="micchip">Mic off</span><span data-route class="micchip" aria-live="polite" hidden></span><span data-duration>00:00</span><span data-timings></span></p>
    </header>
    <div class="avatar-wrap">
      <svg class="jose" viewBox="0 0 200 200" role="img" aria-label="Jose, your A2Z assistant" focusable="false">
        <defs><clipPath id="jose-clip"><circle cx="100" cy="100" r="92"/></clipPath></defs>
        <circle class="halo" cx="100" cy="100" r="94" fill="none" stroke-width="3"/>
        <circle class="ring" cx="100" cy="100" r="94" fill="none" stroke-width="3"/>
        <g clip-path="url(#jose-clip)">
          <circle cx="100" cy="100" r="92" fill="#1a211c"/>
          <g class="avatar">
            <path d="M24 200C24 160 66 150 100 150s76 10 76 50z" fill="#1f9d8f"/>
            <path d="M84 150l16 30 16-30z" fill="#f7f8fb"/>
            <path d="M95 160h10l4 34h-18z" fill="#d94235"/>
            <rect x="88" y="128" width="24" height="26" rx="8" fill="#a8734a"/>
            <g class="head">
              <circle cx="60" cy="108" r="7" fill="#b9814f"/><circle cx="140" cy="108" r="7" fill="#b9814f"/>
              <ellipse cx="100" cy="106" rx="40" ry="46" fill="#c98e5f"/>
              <path d="M62 92c0-10 5-14 5-14h66s5 4 5 14c-8-8-18-10-38-10s-30 2-38 10z" fill="#120d0a"/>
              <path class="brow brow-l" d="M73 97q10-5 20 0" fill="none" stroke="#120d0a" stroke-width="4" stroke-linecap="round"/>
              <path class="brow brow-r" d="M107 97q10-5 20 0" fill="none" stroke="#120d0a" stroke-width="4" stroke-linecap="round"/>
              <g class="eyes"><ellipse cx="84" cy="110" rx="4.5" ry="5.5" fill="#120d0a"/><ellipse cx="116" cy="110" rx="4.5" ry="5.5" fill="#120d0a"/></g>
              <path d="M97 114q-4 12 0 14h6q4-2 0-14" fill="#b9814f"/>
              <ellipse class="mouth" cx="100" cy="140" rx="8" ry="3" fill="#7a2f26"/>
              <path d="M76 132q12-10 24-4 12-6 24 4-12 7-24 3-12 4-24-3z" fill="#120d0a"/>
              <g class="hat">
                <ellipse cx="100" cy="76" rx="90" ry="15" fill="#f2c75a" stroke="#d94235" stroke-width="3"/>
                <path d="M72 76C70 36 130 36 128 76z" fill="#f2c75a"/>
                <path d="M71 66h58l1 10H71z" fill="#d94235"/>
              </g>
            </g>
          </g>
        </g>
      </svg>
      <span class="pill" data-pill aria-hidden="true">Ready to connect</span>
    </div>
    <p class="call-caption" data-status role="status">Ready to connect</p>
    <p class="call-help" data-help hidden></p>
    <p data-partial class="voice-meta call-partial"></p>
    <div class="voice-log" data-log role="log" aria-label="Conversation"></div>
    <form class="voice-text">
      <label for="voice-question">Message Jose</label>
      <div><input id="voice-question" data-text maxlength="1000" placeholder="Type a message" autocomplete="off" enterkeyhint="send" disabled required><button disabled>Send</button></div>
      <div class="voice-approval" role="group" aria-label="Approve Jose’s last action" data-approval hidden><button type="button" data-confirm>Confirm</button><button type="button" data-cancel>Cancel</button></div>
    </form>
    <div class="voice-options">
      <label class="voice-option"><input type="checkbox" data-speak checked> Speak replies</label>
      <label class="voice-option"><input type="checkbox" data-fastvoice> Use fast local voice</label>
      <details class="voice-details"><summary>Voice details</summary><p class="voice-facts" data-facts></p></details>
    </div>
    <div class="voice-controls" role="group" aria-label="Call controls">
      <button type="button" class="btn-start" data-start>Start call</button>
      <button type="button" class="btn-mic" data-mic disabled>Enable mic</button>
      <button type="button" class="btn-tab" data-tab hidden>Open call in a new tab</button>
      <button type="button" data-browser hidden>Use browser recognition</button>
      <button type="button" data-interrupt disabled>Interrupt</button>
      <button type="button" class="btn-end" data-end disabled>End call</button>
    </div>
  </div>
`;

function wavBase64(samples) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (const [offset, label] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) bytes.set(new TextEncoder().encode(label), offset);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, bytes.length - 44, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export function mountVoice(root, { launch, getHeaders = () => ({}), getPreset = () => 'mtd', canOpenTab = false, onState = () => {} } = {}) {
  // True when the page around this frame does not let it use the microphone. Chrome reports it; other browsers fail on the first try.
  const micBarred = () => { try { return (document.permissionsPolicy || document.featurePolicy)?.allowsFeature('microphone') === false; } catch { return false; } };
  root.insertAdjacentHTML('beforeend', panel);
  const get = name => root.querySelector('[data-' + name + ']');
  const form = root.querySelector('form');
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  try { get('fastvoice').checked = window.localStorage.getItem('a2z-voice-fast') === '1'; } catch { /* storage can be unavailable */ }
  let token, expires, started, pending, playback, mic, openingMic, connection, ready = false, vadPlaying = false, spoken = '';
  let modes = [], history = [], preset = getPreset(), kokoro = null, serverTts = false, privateMode = false, audioContext = null;
  // The last interrupted turn whose answer was on the page and had started to sound. The next turn names it, in case the cancel was lost.
  let toldTurn = null;
  let voiceConfig = '', voiceState = '', configuredTts = null, closed = false, tailnetDown = false, ttsPass = '', ttsBackupPasses = [];
  // Presentation state. Every value here is set from a real call event, never from a timer.
  let failure = null, micIssue = '', hearing = false, soundHeld = false;
  // Speech choices that failed on this call. Order: server (our VM, then Groq), browser, typing. Pressing a mic button tries them again.
  let serverDown = false, browserDown = false;
  const serverSpeech = () => !serverDown && modes.some(mode => mode !== 'browser');
  const browserSpeech = () => Boolean(!browserDown && Recognition && modes.includes('browser'));

  // The iPhone keyboard covers the page without resizing it. Keep the call inside the part that can be seen.
  const view = window.visualViewport;
  const fit = () => {
    const small = view.scale === 1 && view.height < window.innerHeight - 80;
    const style = document.documentElement.style;
    if (small) { style.setProperty('--call-height', Math.round(view.height) + 'px'); window.scrollTo?.(0, 0); }
    else style.removeProperty('--call-height');
  };
  view?.addEventListener?.('resize', fit);

  const LABELS = { idle: 'Ready to connect', connecting: 'Connecting', reconnecting: 'Reconnecting', offline: 'Disconnected',
    ready: 'Connected · mic off', listening: 'Listening', hearing: 'Hearing you', thinking: 'Thinking', speaking: 'Speaking', error: 'Connection problem' };
  function stateOf() {
    if (failure) return 'error';
    if (connection) return token ? 'reconnecting' : 'connecting';
    if (!ready) return token ? 'offline' : 'idle';
    if (playback) return 'speaking';
    if (pending) return 'thinking';
    if (mic) return hearing ? 'hearing' : 'listening';
    return 'ready';
  }
  function render() {
    const state = stateOf();
    const micState = mic ? 'on' : openingMic ? 'opening' : micIssue ? 'blocked' : 'off';
    const stage = get('stage');
    stage.setAttribute?.('data-state', state === 'hearing' ? 'listening' : state);
    stage.setAttribute?.('data-hearing', state === 'hearing' ? 'true' : 'false');
    stage.setAttribute?.('data-mic-state', micState);
    get('pill').textContent = LABELS[state];
    get('micstate').textContent = { on: 'Mic on', opening: 'Opening mic…', blocked: 'Mic blocked', off: 'Mic off' }[micState];
    const barred = canOpenTab && micBarred() ? 'HighLevel does not let this page use the microphone. Open the call in a new tab to talk, or type here.' : '';
    const help = failure?.help || barred || micIssue || (ready && soundHeld ? 'Tap here once to hear Jose.' : '') || (ready && !modes.length ? 'Jose cannot hear you: voice input is not set up here. Type your message.' : state === 'ready' ? 'Jose cannot hear you while the mic is off. Enable the mic or type a message.' : '');
    get('help').textContent = help;
    get('help').hidden = !help;
    // done: this link is used up, so the page around the call must bring a new one.
    onState({ state, label: LABELS[state], mic: Boolean(mic), live: ready || Boolean(connection), done: launch === '' && !token && !connection });
  }
  // opts.error marks a failure the avatar must show as such. opts.help adds a next step under it.
  const status = (text, opts) => {
    get('status').textContent = text;
    failure = opts?.error ? { help: opts.help || '' } : null;
    render();
  };
  function controls() {
    get('start').disabled = Boolean(connection) || ready || Boolean(!token && launch === '');
    get('start').textContent = ready ? 'Call connected' : token ? 'Reconnect' : 'Start call';
    get('start').hidden = ready;
    get('mic').disabled = !ready || !modes.length || Boolean(openingMic);
    get('mic').textContent = mic ? 'Mute mic' : openingMic ? 'Opening mic…' : micIssue ? 'Try mic again' : 'Enable mic';
    get('tab').hidden = !canOpenTab || !(micIssue || micBarred());
    get('browser').hidden = !(ready && Recognition && modes.includes('browser') && modes.some(mode => mode !== 'browser'));
    get('browser').disabled = Boolean(openingMic) || mic?.type === 'browser';
    get('end').disabled = !token && !connection;
    get('interrupt').disabled = !pending && !playback;
    if (Boolean(playback) !== vadPlaying) {
      vadPlaying = Boolean(playback);
      mic?.port?.postMessage({ type: 'playback', on: vadPlaying });
    }
    get('text').disabled = form.querySelector('button').disabled = !ready;
    render();
  }
  // One tap tells the weekly review that an answer was wrong. Only the reason is sent; the server keeps a masked copy of the last turns.
  const REASONS = [['wrong_name', 'Wrong name'], ['wrong_job', 'Wrong job'], ['wrong_system', 'Wrong place'], ['cut_me_off', 'Cut me off'], ['too_slow', 'Too slow'], ['other', 'Something else']];
  function addFeedback(line, id) {
    const box = document.createElement('span');
    box.className = 'voice-feedback';
    const note = document.createElement('span');
    note.setAttribute?.('role', 'status');
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = 'Jose got that wrong';
    open.onclick = () => {
      open.remove();
      const buttons = REASONS.map(([kind, label]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.onclick = async () => {
          for (const item of buttons) item.disabled = true;
          try { await request('feedback', { id, kind }); for (const item of buttons) item.remove(); note.textContent = 'Thanks. Saved for review.'; }
          catch { for (const item of buttons) item.disabled = false; note.textContent = 'Not saved. Try again.'; }
        };
        return button;
      });
      box.prepend(...buttons);
      buttons[0].focus();
    };
    box.append(open, note);
    line.append(box);
  }
  function addLine(who, value, links = [], turnId = '') {
    const line = document.createElement('p');
    const name = document.createElement('strong');
    name.textContent = who + ' ';
    line.append(name, document.createTextNode(value));
    for (const link of links) {
      try {
        const url = new URL(link.url);
        if (url.protocol !== 'https:' || url.username || url.password) continue;
        const anchor = document.createElement('a');
        anchor.href = url.href; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
        anchor.textContent = link.label;
        line.append(document.createElement('br'), anchor);
      } catch { /* Skip invalid result URLs. */ }
    }
    if (turnId) addFeedback(line, turnId);
    get('log').append(line);
    while (get('log').children.length > 40) get('log').firstChild.remove();
    get('log').scrollTop = get('log').scrollHeight;
  }
  function idle() {
    status((mic ? 'Listening' : 'Connected · mic off') + (voiceState ? ' · ' + voiceState : ''));
    controls();
  }
  function prepareVoice(config) {
    if (closed) return;
    configuredTts = config;
    if (get('fastvoice').checked) {
      kokoro?.dispose(); kokoro = null; voiceConfig = ''; voiceState = 'Local voice';
      return;
    }
    if (config?.engine !== 'kokoro') {
      kokoro?.dispose(); kokoro = null; voiceConfig = ''; voiceState = '';
      return;
    }
    const signature = JSON.stringify([config, tailnetDown]);
    if (kokoro && voiceConfig === signature) return;
    kokoro?.dispose();
    voiceConfig = signature;
    voiceState = 'Voice loading…';
    const engine = kokoro = config.tailnet && !tailnetDown ? createTailnetVoice(config) : createKokoro(config);
    engine.setPass?.(ttsPass, ttsBackupPasses);
    engine.preload().then(() => {
      if (kokoro !== engine || closed) return;
      voiceState = 'Voice ready';
      if (ready && !pending && !playback) idle();
      else if (!ready && !connection) status('Ready to connect · Voice ready');
    }).catch(() => {
      if (kokoro !== engine) return;
      dropVoice(engine);
      if (ready && !pending && !playback) idle();
    });
  }
  // The office voice falls back to the same voice in the browser. Only when that fails too is the system voice used.
  function dropVoice(engine) {
    engine.dispose(); kokoro = null; voiceState = 'Using browser voice';
    if (engine.where) { tailnetDown = true; prepareVoice(configuredTts); }
  }
  async function request(action, data = {}, { headers, signal, keepalive = false, onEvent } = {}) {
    // The limit is silence, not length: every piece of a streamed answer starts it again.
    const quiet = new AbortController();
    let silence;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => quiet.abort(new DOMException('Timed out', 'TimeoutError')), action === 'turn' ? 30000 : 10000);
    };
    heard();
    try {
      const response = await fetch(action === 'turn' ? '/api/ask' : '/api/voice', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'x-a2z-voice': token } : {}), ...headers },
      body: JSON.stringify({ action, ...data, ...(onEvent ? { stream: true } : {}) }), signal: AbortSignal.any([quiet.signal, ...(signal ? [signal] : [])]), keepalive,
    });
      if (onEvent && response.ok && response.headers.get('content-type')?.startsWith('application/x-ndjson') && response.body) return await readEvents(response, event => { heard(); onEvent(event); });
      const value = await response.json();
      if (!response.ok) throw Object.assign(new Error(value.error || 'Call Jose unavailable.'), { status: response.status, code: value.code });
      return value;
    } finally { clearTimeout(silence); }
  }
  // Streamed turn: newline-delimited events (transcript, ack, then result or error) arrive as Jose works.
  async function readEvents(response, onEvent) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    let final;
    const handle = line => {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.type === 'result' || event.type === 'error') final = event;
      else onEvent(event);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split('\n');
      buffered = lines.pop();
      lines.forEach(handle);
    }
    handle(buffered);
    if (!final) throw Object.assign(new Error('Call Jose unavailable.'), { status: 502 });
    if (final.type === 'error') throw Object.assign(new Error(final.error || 'Call Jose unavailable.'), { status: final.status || 503, code: final.code });
    const { type, ...result } = final;
    return result;
  }
  // Unfinished sentences: the audio path holds them on the server's word (heldText), the browser path in the joiner.
  const HELD_WAIT_MS = 2500;
  let heldText = '', heldTimer = null;
  function releaseHeld() { clearTimeout(heldTimer); heldTimer = null; heldText = ''; get('partial').textContent = ''; }
  const joiner = createTurnJoiner({ flush: text => { if (ready) void send({ text, force: true }); } });
  function stopPlayback() {
    const current = playback;
    playback = null;
    current?.stop();
    controls();
  }
  function interrupt(showStatus = true) {
    if (pending || playback) count('interruptions');
    if (pending) {
      const { id, controller, told } = pending;
      if (told) toldTurn = id;
      pending = null;
      controller.abort();
      void request('cancel', { id, ...(told && { told: true }) }, { keepalive: true }).catch(() => {});
    }
    stopPlayback();
    window.speechSynthesis?.cancel();
    if (showStatus) { joiner.cancel(); releaseHeld(); }
    if (showStatus && ready) idle();
    controls();
  }
  function stopMic() {
    const attempt = openingMic;
    openingMic = null;
    attempt?.stop?.();
    const current = mic;
    mic = null;
    current?.stop();
    get('partial').textContent = '';
    hearing = false;
    controls();
  }
  // A phone that turns its screen off suspends the page and drops the call. Keep it on only while a call is open.
  let awake = null;
  async function keepAwake() {
    if (!ready || awake || document.hidden || !navigator.wakeLock) return;
    const lock = await navigator.wakeLock.request('screen').catch(() => null);
    if (!lock) return;
    if (!ready || awake) { void lock.release().catch(() => {}); return; }
    awake = lock;
    lock.addEventListener('release', () => { if (awake === lock) awake = null; });
  }
  // A dropped line is picked up again without a tap, with the mic as it was. It stops after a few tries, or when the session has ended.
  const RETRY_MS = [600, 2000, 5000, 10000];
  let retries = 0, retryTimer = null, micWasOn = false;
  function recover() {
    clearTimeout(retryTimer);
    // Retries are used up: say so, instead of Reconnecting for good.
    if (token && !closed && !ready && retries >= RETRY_MS.length) setRoute({ type: 'gaveUp' });
    if (!token || closed || ready || retries >= RETRY_MS.length) return;
    retryTimer = setTimeout(async () => {
      if (!token || closed || ready || connection || navigator.onLine === false) return;
      await start(false);
      if (!ready) return recover();
      retries = 0;
      if (micWasOn) { micWasOn = false; void enableMic(); }
    }, RETRY_MS[retries++]);
  }
  // Route status: the one short line and the Voice details section. Only fixed words and codes are shown, never hosts or raw errors.
  let route = initialRoute(), firstAudio = null;
  const guards = createOnce();
  const tally = { duplicates: 0, interruptions: 0 };
  function setRoute(event) {
    route = reduceRoute(route, { ...event, at: Date.now() });
    refresh();
  }
  function refresh() {
    const line = get('route');
    line.textContent = routeText(route);
    line.hidden = routeQuiet(route);
    get('facts').textContent = [
      'Worker: ' + (route.role || 'not reported yet'),
      'Last switch: ' + (route.at ? new Date(route.at).toLocaleTimeString() : 'none'),
      'Last error code: ' + (route.code || 'none'),
      'First audio: ' + (firstAudio == null ? 'none yet' : firstAudio + ' ms'),
      'Switches: ' + route.switches,
      'Duplicates dropped: ' + tally.duplicates,
      'Interruptions: ' + tally.interruptions,
    ].join('\n');
  }
  function count(name) { tally[name]++; refresh(); }
  // Approval: a pending action shows Confirm and Cancel. A click sends the words the voice path already understands, plus the approval id.
  // The buttons stay through a drop; a click while offline is not sent, and the buttons wait for the call to come back.
  let approval = null;
  // Voice refused for isolation (DENIED) keeps the mic off until the call ends.
  let denied = false;
  function showApproval(next) { approval = next; get('approval').hidden = false; }
  function hideApproval() { approval = null; get('approval').hidden = true; }
  function decide(text) {
    if (!approval) return;
    if (!ready) return status('Reconnect the call, then confirm.', { help: 'Your choice is kept until the call is back.' });
    const offered = approval;
    hideApproval();
    void send({ text, approvalId: offered.id }, undefined, offered);
  }
  get('confirm').onclick = () => decide('confirm');
  get('cancel').onclick = () => decide('cancel');
  // A long task returns a reference. The call stays usable. Each state is written to the log once, keyed by task id:
  // its result can come back on a later turn, so the turn id is not the key.
  function taskNotice(task) {
    const text = task.state === 'done' ? 'Your background task is finished.' : task.state === 'running' ? 'Still working in the background. You can keep talking.' : '';
    if (text && guards.once(String(task.id), 'task', task.state)) addLine('Jose', text);
  }
  refresh();
  function dropped(message, opts) {
    setRoute({ type: 'lost' });
    micWasOn ||= Boolean(mic || openingMic);
    disconnect(message, false, opts);
    recover();
  }
  function disconnect(message, clearToken = false, opts) {
    clearTimeout(retryTimer);
    ready = false;
    void awake?.release().catch(() => {});
    awake = null;
    interrupt(false);
    stopMic();
    if (clearToken) {
      token = null;
      history = [];
      get('log').replaceChildren();
    }
    status(message, opts);
    controls();
  }
  function end() {
    connection?.abort();
    connection = null;
    retries = 0;
    micWasOn = false;
    denied = false;
    hideApproval();
    setRoute({ type: 'ended' });
    if (token) void request('end', {}, { keepalive: true }).catch(() => {});
    micIssue = '';
    disconnect(launch === '' ? 'Call ended. Open a fresh Call Jose link.' : 'Call ended.', true);
    history = [];
    get('log').replaceChildren();
    get('timings').textContent = '';
    get('duration').textContent = '00:00';
    started = null;
  }
  // Phones let a page speak later only if it spoke once during a tap.
  let deviceVoiceUnlocked = false;
  function unlockDeviceVoice() {
    if (deviceVoiceUnlocked || !window.speechSynthesis || !(navigator.maxTouchPoints > 0)) return;
    deviceVoiceUnlocked = true;
    try { window.speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch { /* the reply text still shows */ }
  }
  // tapped: the person asked for the call (Call Jose, Start or Reconnect), so the mic comes on with it. A new call always does;
  // a dropped one gets the mic back only if it was on. Someone who muted stays muted.
  async function start(tapped = true) {
    if (connection || ready || (!token && launch === '')) return;
    const wantMic = tapped && (!token || micWasOn);
    const controller = new AbortController();
    connection = controller;
    let openMic = false;
    serverDown = browserDown = false;
    status(token ? 'Reconnecting…' : 'Connecting…');
    controls();
    try {
      // Populate and unlock the local speech engine during the user gesture when available.
      window.speechSynthesis?.getVoices();
      unlockDeviceVoice();
      void kokoro?.unlock().catch(() => {});
      const response = token ? await request('resume', {}, { signal: controller.signal })
        : await request('start', launch ? { launch } : {}, { headers: launch ? {} : await getHeaders(), signal: controller.signal });
      if (connection !== controller) return;
      if (response.token) {
        token = response.token;
        denied = false; // a new call starts clean
        if (launch) launch = '';
        started = Date.now();
        preset = getPreset();
      }
      expires = response.expires;
      modes = response.stt;
      privateMode = response.tts?.engine === 'private';
      serverTts = response.tts?.engine === 'server' || privateMode;
      if (privateMode) get('fastvoice').checked = false;
      const fastLabel = get('fastvoice').closest?.('label');
      if (fastLabel) fastLabel.hidden = privateMode;
      if (serverTts) {
        audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
        void audioContext.resume().catch(() => {});
      }
      tailnetDown = false;
      prepareVoice(response.tts);
      ttsPass = response.ttsPass; ttsBackupPasses = response.ttsBackupPasses || [];
      kokoro?.setPass?.(ttsPass, ttsBackupPasses);
      void kokoro?.unlock().catch(() => {});
      ready = true;
      setRoute({ type: 'resumed' });
      void keepAwake();
      idle();
      openMic = wantMic && modes.length > 0;
    } catch (error) {
      if (connection === controller) {
        if (error.status === 401 && token) disconnect('Session expired. Start a new call.', true, { error: true, help: 'This call link has expired. Open Call Jose from the dashboard or Slack.' });
        else if (error.name === 'TimeoutError') status('Voice connection timed out. Try again.', { error: true, help: 'Jose did not answer in time. Check your network, then press ' + (token ? 'Reconnect.' : 'Start call.') });
        else if (error instanceof TypeError) status('Network error. Try connecting again.', { error: true, help: 'The request never reached Jose. Check your Wi-Fi or data connection, then try again.' });
        else status(error.message || 'Connection failed.', { error: true, help: 'If this keeps happening, open a fresh link with /call-a2z in Slack.' });
      }
    } finally {
      if (connection === controller) connection = null;
      controls();
    }
    if (openMic && ready) {
      micWasOn = false;
      await enableMic();
      checkSound();
    }
  }
  // A call that opened without a tap on this page can be silent until one. Any tap turns the sound on.
  function checkSound() {
    soundHeld = ready && audioContext?.state === 'suspended';
    render();
  }
  root.addEventListener('pointerdown', () => {
    if (!ready) return;
    void kokoro?.unlock().catch(() => {});
    if (audioContext?.state === 'suspended') void audioContext.resume().then(checkSound, () => {});
  });

  function speak(result, at) {
    if (!get('speak').checked) return idle();
    function finished(owner, message) {
      if (playback !== owner) return;
      playback = null;
      if (message) status(message);
      else idle();
      controls();
    }
    let heard = false;
    const startTime = () => {
      heard = true;
      get('timings').textContent += ' · First answer audio ' + Math.round(performance.now() - at) + ' ms';
      status('Speaking');
    };
    function browserSpeech() {
      const engine = window.speechSynthesis;
      const voice = engine?.getVoices().find(item => item.localService && /^en([-_]|$)/i.test(item.lang));
      if (!voice) {
        status('Reply ready · local speech voice unavailable');
        controls();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(result.answer);
      utterance.voice = voice;
      const owner = { stop: () => engine.cancel() };
      playback = owner;
      utterance.onstart = () => { if (playback === owner) startTime(); };
      utterance.onend = () => finished(owner);
      utterance.onerror = () => finished(owner, 'Reply ready · playback unavailable');
      engine.speak(utterance);
      controls();
    }
    function kokoroSpeech() {
      const engine = kokoro;
      const job = engine.speak(result.answer, {
        onStart: () => { if (playback === owner) startTime(); },
        onChunk: ({ generationMs, audioMs }) => {
          if (playback === owner) get('timings').textContent = get('timings').textContent.replace(/ · Kokoro(?: \(office Mac\))? \d+ ms \/ \d+ ms audio/g, '') + ' · Kokoro' + (engine.where || '') + ' ' + generationMs + ' ms / ' + audioMs + ' ms audio';
        },
      });
      const owner = { stop: () => job.stop() };
      playback = owner;
      status('Preparing voice…');
      job.done.then(() => finished(owner), () => {
        if (kokoro === engine) dropVoice(engine);
        if (playback !== owner) return;
        if (engine.where && heard) return finished(owner, 'Reply ready · playback unavailable');
        playback = null;
        if (engine.where) return speak(result, at);
        browserSpeech();
      });
      controls();
    }
    if (privateMode && !result.audio) {
      status('Reply ready · private voice unavailable'); controls(); return;
    }
    if (get('fastvoice').checked && !privateMode) return browserSpeech();
    if (kokoro) return kokoroSpeech();
    if (!result.audio) return browserSpeech();
    const samples = Uint8Array.from(atob(result.audio.base64), byte => byte.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([samples], { type: result.audio.type }));
    const audio = new Audio(url);
    const owner = { stop: () => { audio.pause(); URL.revokeObjectURL(url); } };
    playback = owner;
    audio.onplaying = () => { if (playback === owner) startTime(); };
    audio.onended = () => { owner.stop(); finished(owner); };
    const fallback = () => {
      if (playback !== owner) return;
      owner.stop();
      playback = null;
      if (privateMode) { status('Reply ready · private voice unavailable'); controls(); return; }
      browserSpeech();
    };
    audio.onerror = fallback;
    void audio.play().catch(fallback);
    controls();
  }

  // The office voice failed. The caller still hears the words, in this device's own voice, and the page says so.
  function backupVoice(text, silent) {
    const engine = window.speechSynthesis;
    const voices = (engine?.getVoices() || []).filter(item => /^en([-_]|$)/i.test(item.lang));
    const voice = voices.find(item => item.localService) || null;
    if (!text || !voice || !get('speak').checked) { status(silent); controls(); return; }
    const words = new SpeechSynthesisUtterance(text);
    words.voice = voice;
    const owner = { stop: () => { clearTimeout(guard); engine.cancel(); } };
    const finish = () => {
      if (playback !== owner) return;
      clearTimeout(guard);
      playback = null;
      idle();
    };
    // Some browsers never report the end. Do not leave the call stuck on "Speaking".
    const guard = setTimeout(() => { if (playback === owner) { engine.cancel(); finish(); } }, 5000 + text.length * 120);
    words.onend = words.onerror = finish;
    playback = owner;
    engine.speak(words);
    status('Speaking · backup voice');
    controls();
  }

  async function send(input, at = performance.now(), offered = null) {
    if (!ready) return;
    interrupt(false);
    const current = { id: crypto.randomUUID(), controller: new AbortController() };
    pending = current;
    if (input.text) addLine('You', input.text);
    status(input.audio ? 'Transcribing…' : 'Thinking…');
    get('timings').textContent = '';
    controls();
    let shown = Boolean(input.text), shownAnswer = false;
    // The turn id is made once per send. Any retry must reuse it, so the server can say "already handled".
    let ackJob = null, sentenceJob = null, sentenceOwner = null, sentenceFailed = false, sentenceStarted = false, completedResult = null, pieceTiming = '';
    let chunkJob = null, chunkOwner = null, answered = false, firstSoundMs = null;
    function stopAck() {
      ackJob?.stop();
      if (playback === ackJob) playback = null;
      ackJob = null;
    }
    function sentencePlayer() {
      if (sentenceJob) return sentenceJob;
      stopAck();
      const engine = kokoro;
      const job = sentenceJob = engine.stream({
        onStart() {
          if (playback !== sentenceOwner) return;
          sentenceStarted = true;
          firstSoundMs = Math.round(performance.now() - at);
          status('Speaking');
          get('timings').textContent = (completedResult ? get('timings').textContent + ' · ' : '') + 'First answer audio ' + firstSoundMs + ' ms';
        },
        onChunk({ generationMs, audioMs }) {
          pieceTiming = 'Kokoro' + (engine.where || '') + ' ' + generationMs + ' ms / ' + audioMs + ' ms audio';
          if (completedResult && playback === sentenceOwner) get('timings').textContent = get('timings').textContent.replace(/ · Kokoro(?: \(office Mac\))? \d+ ms \/ \d+ ms audio/g, '') + ' · ' + pieceTiming;
        },
      });
      sentenceOwner = { stop: () => job.stop() };
      playback = sentenceOwner;
      status('Preparing voice…');
      void job.done.then(() => {
        if (playback !== sentenceOwner) return;
        playback = null;
        if (!pending) idle();
        controls();
      }, () => {
        sentenceFailed = true;
        if (kokoro === engine) dropVoice(engine);
        if (playback === sentenceOwner) {
          playback = null;
          if (completedResult && !sentenceStarted && get('speak').checked) speak(completedResult, at);
          else if (!pending) status('Reply ready · playback unavailable');
          controls();
        }
      });
      controls();
      return job;
    }
    function chunkPlayer() {
      if (chunkJob) return chunkJob;
      const job = chunkJob = createChunkPlayer({ context: audioContext, onStart: () => {
        if (playback !== chunkOwner) return;
        firstSoundMs = Math.round(performance.now() - at);
        status('Speaking');
        const line = get('timings');
        if (line.textContent) line.textContent += ' · First sound ' + firstSoundMs + ' ms';
      } });
      chunkOwner = { stop: () => job.stop() };
      playback = chunkOwner;
      void audioContext.resume?.().catch(() => {}); // a phone call or a locked screen pauses it
      controls();
      return job;
    }
    const onEvent = event => {
      if (pending !== current) return;
      // A switched or replayed stream can repeat a piece. Each transcript, answer and audio piece is handled once.
      if (['transcript', 'answer'].includes(event.type) && !guards.once(current.id, event.type)) return count('duplicates');
      // Sentences and audio are numbered by the server (seq), each kind on its own, so sentence 0 never blocks audio 0.
      if (['sentence', 'audio'].includes(event.type) && typeof event.seq === 'number' && !guards.once(current.id, event.type, event.seq)) return count('duplicates');
      if (event.type === 'transcript' && !shown && event.text) {
        shown = true;
        addLine('You', event.text);
        status('Thinking…');
      } else if (event.type === 'answer' && event.answer && !shownAnswer) {
        shownAnswer = true;
        addLine('Jose', event.answer, event.deskLinks, current.id);
      } else if (event.type === 'sentence' && event.text) {
        if (kokoro && !get('fastvoice').checked && get('speak').checked && !sentenceFailed) {
          spoken = answered ? spoken + ' ' + event.text : event.text;
          answered = true;
          sentencePlayer().add(event.text);
        }
      } else if (event.type === 'audio' && serverTts && !get('fastvoice').checked && audioContext && get('speak').checked && event.audio?.base64) {
        // Server speech arrives in short pieces. They queue and play without gaps.
        if (event.kind === 'ack' && answered) return;
        if (event.kind === 'answer') {
          spoken = answered ? spoken + ' ' + event.text : event.text;
          answered = true;
        } else spoken = event.text;
        chunkPlayer().add(event.audio.base64, event.kind === 'answer' ? { onPlay: () => { if (shownAnswer) current.told = true; } } : {});
      } else if (event.type === 'ack' && event.text && kokoro && !get('fastvoice').checked && get('speak').checked && !ackJob && !answered) {
        // Reuse the warm-up audio. Synthesizing filler here would occupy the model and delay the answer.
        // While the model is loading, display the acknowledgement without adding speech work.
        if (voiceState !== 'Voice ready') return;
        spoken = 'One moment.';
        const job = kokoro.ack();
        const owner = { stop: () => job.stop() };
        playback = owner;
        ackJob = owner;
        void job.done.catch(() => {}).then(() => { if (playback === owner) playback = null; controls(); });
        controls();
      }
    };
    const told = toldTurn;
    try {
      const result = await request('turn', { id: current.id, ...input, ...(told && { told }), history, preset, speak: get('speak').checked && !kokoro && !get('fastvoice').checked,
        ...(kokoro && !get('fastvoice').checked && get('speak').checked ? { textStream: true } : {}), ...(serverTts && !get('fastvoice').checked ? { audioStream: true } : {}),
      }, { signal: current.controller.signal, onEvent });
      if (toldTurn === told) toldTurn = null;
      if (pending !== current) return;
      if (result.worker) setRoute({ type: 'served', role: result.worker });
      if (result.task?.id) taskNotice(result.task);
      // A new answer without an approval removes the old buttons. A finished approval does too.
      if (result.approval?.id && result.approval.expires > Date.now()) showApproval(result.approval); else hideApproval();
      completedResult = result;
      stopAck();
      pending = null;
      if (result.held) {
        // The sentence stopped mid-way. Wait for the rest; if nothing comes, answer what was said.
        heldText = result.transcript;
        get('partial').textContent = heldText + ' …';
        clearTimeout(heldTimer);
        heldTimer = setTimeout(() => { const text = heldText; releaseHeld(); if (text && ready) void send({ text, force: true }); }, HELD_WAIT_MS);
        return idle();
      }
      if (!result.answer) return idle();
      if (!shown) addLine('You', result.transcript);
      spoken = result.answer;
      if (!shownAnswer) addLine('Jose', result.answer, result.deskLinks, current.id);
      preset = result.preset;
      if (result.timings.lookupMs == null) {
        history = [...history, { role: 'user', content: result.transcript }, { role: 'assistant', content: result.answer }].slice(-6);
      }
      const { sttMs, mcpMs, reasoningMs, ttsMs, lookupMs, modelMs, storageMs } = result.timings;
      const by = { vm: ' (A2Z server)', groq: ' (Groq)' }[result.timings.sttBy] || '';
      const segments = ['STT ' + sttMs + ' ms' + by];
      if (lookupMs != null) segments.push('Desk ' + lookupMs + ' ms', 'Model ' + modelMs + ' ms', 'Storage ' + storageMs + ' ms');
      else if (result.timings.deskMs != null) segments.push('Desk ' + result.timings.deskMs + ' ms', 'Storage ' + storageMs + ' ms');
      else if (mcpMs != null) segments.push('MCP ' + mcpMs + ' ms', 'Brain ' + reasoningMs + ' ms');
      if (ttsMs != null) segments.push('TTS ' + ttsMs + ' ms');
      if (result.ttsFirstMs != null) segments.push('TTS first piece ' + result.ttsFirstMs + ' ms');
      if (firstSoundMs != null) segments.push('First sound ' + firstSoundMs + ' ms');
      if (firstSoundMs != null) { firstAudio = firstSoundMs; refresh(); }
      if (pieceTiming) segments.push(pieceTiming);
      get('timings').textContent = segments.join(' · ');
      if (sentenceJob) {
        sentenceJob.end();
        if (sentenceFailed) {
          if (!sentenceStarted) speak(result, at);
          else status('Reply ready · playback unavailable');
        }
        return;
      }
      if (chunkJob && result.audioChunks > 0) {
        const owner = chunkOwner;
        chunkJob.end();
        void chunkJob.done.then(() => {
          if (playback !== owner) return;
          playback = null;
          if (result.audioComplete === false) backupVoice(result.unspoken, 'Reply ready · Jose’s voice was interrupted');
          else idle();
        });
        return;
      }
      chunkJob?.stop();
      if (privateMode && get('speak').checked && !result.audio) {
        status('Reply ready · private voice unavailable'); controls(); return;
      }
      if (serverTts && !get('fastvoice').checked && get('speak').checked && !result.audio) {
        return backupVoice(result.answer, 'Reply ready · Jose’s voice is unavailable');
      }
      speak(result, at);
    } catch (error) {
      stopAck();
      sentenceJob?.stop();
      chunkJob?.stop();
      if (pending !== current) return;
      pending = null;
      if (current.told) toldTurn = current.id;
      if (error.code) setRoute({ type: 'failure', code: error.code });
      // A click refused before the server ran it keeps the choice open. A timeout may have run it, so it is not offered again.
      if (offered && (error.status === 429 || error.status === 503 || (!error.status && error.name !== 'TimeoutError')) && offered.expires > Date.now()) showApproval(offered);
      // Voice refused for isolation. The mic stops and stays off for this call; typing stays on and nothing goes to another route.
      if (error.code === 'DENIED') {
        denied = true;
        micWasOn = false;
        stopMic();
        return status('Voice temporarily unavailable', { error: true, help: 'Type your message instead. Voice is off for this call.' });
      }
      if (error.code === 'already_handled') return status('Jose already has that message. It was not sent again.', { help: 'Wait for the answer, or type something new.' });
      if (error.code === 'approval_changed') {
        hideApproval();
        return status(error.message, { help: 'Check the Desk before you ask Jose for it again.' });
      }
      if (error.status === 401) return disconnect(error.message, true, { error: true, help: 'This call link has expired. Open Call Jose from the dashboard or Slack.' });
      if (error.name === 'TimeoutError') return dropped('Voice request timed out. Reconnecting…', { error: true, help: 'Jose took too long to reply. The call comes back by itself. Your message was not sent again, so Jose may already have answered it.' });
      if (!error.status) return dropped('Connection dropped. Reconnecting…', { error: true, help: 'The call comes back by itself. Your message was not sent again, so Jose may already have answered it.' });
      if (input.audio && error.code === 'speech_unavailable') {
        // No server choice answered. Move to the browser once and keep the call. The words just said are gone, so say that.
        if (mic?.type === 'worklet') {
          serverDown = true;
          if (browserSpeech()) return void enableMic(true, 'Switched to your browser’s speech recognition. Please say that again.');
          serverDown = false; // nothing else to move to: keep listening, the next try may work
        }
        controls();
        return status('Jose could not turn that into text.', { error: true, help: 'The speech service is not answering. Say it again, or type your message.' });
      }
      status(error.message, { error: true, help: 'Jose could not finish that request. You can send it again.' });
      controls();
    }
  }
  const NO_SPEECH = 'No speech service is working right now, so Jose cannot hear you. Your connection is fine. Type your message instead.';
  const installed = () => navigator.standalone === true || Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
  async function enableMic(forceBrowser = false, notice = '') {
    if (denied) return status('Voice temporarily unavailable', { error: true, help: 'Type your message instead. Voice is off for this call.' });
    if (!ready || openingMic) return;
    if (!window.isSecureContext) { micIssue = 'The microphone only works on a secure HTTPS page. You can still type to Jose.'; return status('Microphone requires a secure HTTPS connection.'); }
    const server = serverSpeech();
    const browser = (forceBrowser || !server) && browserSpeech();
    if (!server && !browser) { micIssue = 'Voice input is not available in this browser. Type a message instead.'; return status('Speech recognition is unavailable. You can type a message.'); }
    stopMic();
    micIssue = '';
    const attempt = {};
    let timer;
    openingMic = attempt;
    status('Opening microphone…');
    controls();
    try {
      if (browser) {
        const recognition = new Recognition();
        recognition.lang = 'en-US';
        recognition.continuous = true;
        recognition.interimResults = true;
        const current = { type: 'browser', stop: () => { recognition.onend = null; recognition.abort(); } };
        recognition.onresult = event => {
          if (mic !== current) return;
          const final = [];
          const partial = [];
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const result = event.results[i];
            (result.isFinal ? final : partial).push(result[0].transcript);
          }
          get('partial').textContent = partial.join(' ');
          const text = final.join(' ').trim().slice(0, 1000);
          if (pending || playback) {
            // Speaking over Jose (or while he works) interrupts him. Echo of his own reply and one-word blips do not.
            if (!isInterruption(text || partial.join(' '), spoken)) return;
            interrupt(false);
            hearing = true;
            status('Hearing you…');
          }
          if (text && !isNoiseTranscript(text)) joiner.add(text);
        };
        recognition.onerror = event => {
          if (mic !== current || event.error === 'no-speech') return;
          stopMic();
          if (event.error === 'network') {
            // The browser could not reach its own speech vendor. That is common inside a frame, and is not the caller's connection.
            browserDown = true;
            if (serverSpeech()) return void enableMic(false, 'Switched to Jose’s own speech service.');
            micIssue = NO_SPEECH;
            return status('Speech recognition is unavailable. You can type a message.');
          }
          const problems = {
            'not-allowed': 'Microphone permission denied. Allow access or use text.',
            'audio-capture': 'No microphone found. Connect a device or use text.',
          };
          const helpers = {
            'not-allowed': 'Allow the microphone for this site in your browser, then press Try mic again.',
            'audio-capture': 'Plug in or turn on a microphone, then press Try mic again.',
          };
          micIssue = helpers[event.error] || 'Browser speech recognition is unavailable. Type a message instead.';
          status(problems[event.error] || 'Browser recognition unavailable. You can type a message.');
        };
        recognition.onend = () => {
          if (mic !== current) return;
          try { recognition.start(); } catch { stopMic(); idle(); }
        };
        recognition.start();
        mic = current;
        idle();
        if (notice) status('Listening · ' + notice);
        return;
      }

      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext || !navigator.mediaDevices?.getUserMedia) throw new Error('Microphone needs HTTPS or localhost and a supported browser.');
      const context = new AudioContext();
      let stream;
      const stop = () => {
        stream?.getTracks().forEach(track => track.stop());
        if (context.state !== 'closed') void context.close().catch(() => {});
      };
      attempt.stop = stop;
      try {
        void context.resume().catch(() => {});
        const setup = async () => {
          stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
          if (openingMic !== attempt) return stop();
          // iPhones start sound for a page only after a tap, or once the mic is allowed. So ask again now that it is.
          if (context.state === 'suspended') await Promise.race([context.resume(), new Promise(resolve => setTimeout(resolve, 2500))]);
          if (context.state === 'suspended') throw Object.assign(new Error('One tap needed. Press Enable mic to talk.'), { name: 'NeedsTap' });
          void audioContext?.resume?.().catch(() => {});
          if (!context.audioWorklet || context.sampleRate < 16000) throw new Error('This browser cannot process the microphone. Use text or browser recognition.');
          await context.audioWorklet.addModule('/voice-vad.js', { credentials: 'same-origin' });
        };
        const deadline = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Microphone setup timed out. Try again or use text.')), 10000);
        });
        await Promise.race([setup(), deadline]);
        if (openingMic !== attempt) return stop();
        const processor = new AudioWorkletNode(context, 'a2z-voice-capture');
        const source = context.createMediaStreamSource(stream);
        const current = { type: 'worklet', stop, port: processor.port };
        source.connect(processor).connect(context.destination); // The worklet emits silent audio to the sink.
        processor.port.onmessage = ({ data }) => {
          if (mic !== current) return;
          if (data.type === 'onset') {
            if (!pending && !playback) { hearing = true; status('Hearing you…'); }
          } else if (data.type === 'noise') {
            hearing = false;
            if (!pending && !playback) idle();
          } else if (data.type === 'utterance') {
            hearing = false;
            // Speaking over the reply (or while Jose is still working) interrupts it and starts the new turn.
            const endedAt = performance.now() - Math.max(0, context.currentTime - data.endedAt) * 1000;
            // Words held from an unfinished sentence go with the next piece so the server hears one sentence.
            const prefix = heldText;
            releaseHeld();
            void send({ audio: wavBase64(data.samples), ...(prefix ? { prefix } : {}) }, endedAt);
          }
        };
        for (const track of stream.getTracks()) track.onended = () => {
          if (mic !== current) return;
          stopMic();
          micIssue = 'The microphone was unplugged or taken by another app. Reconnect it, then press Enable mic.';
          status('Microphone disconnected. Re-enable it or use text.');
        };
        mic = current;
        // A mic opened while Jose is talking must know it, or his own voice counts as the caller.
        if (playback) processor.port.postMessage({ type: 'playback', on: true });
        idle();
        if (notice) status('Listening · ' + notice);
      } catch (error) {
        stop();
        throw error;
      }
    } catch (error) {
      if (openingMic === attempt) {
        const messages = {
          NotAllowedError: 'Microphone permission denied. Allow access or use text.',
          NotFoundError: 'No microphone found. Connect a device or use text.',
          NotReadableError: 'Microphone is busy or unavailable. Check your device or use text.',
        };
        const helpers = {
          NeedsTap: 'Your phone wants one tap before Jose can listen. Press Try mic again.',
          // An installed app has no address bar, so its steps are in the phone's own settings.
          NotAllowedError: installed() ? 'Turn on the microphone for Jose (or Chrome) in your phone settings, then press Try mic again.'
            : 'Allow the microphone for this site: tap the lock or settings icon beside the address, switch Microphone on, then press Try mic again.',
          NotFoundError: 'Plug in or turn on a microphone, then press Try mic again.',
          NotReadableError: 'Close other apps or tabs that are using the microphone, then press Try mic again.',
        };
        micIssue = helpers[error.name] || 'The microphone could not start. You can type a message instead.';
        status(messages[error.name] || error.message);
      }
    } finally {
      clearTimeout(timer);
      if (openingMic === attempt) openingMic = null;
      controls();
    }
  }

  // HighLevel decides whether its frame may use the microphone. A normal tab always may ask.
  get('tab').onclick = async () => {
    try {
      if (!await openCallPage(getHeaders)) return status('The browser blocked the new tab. Allow pop-ups for this page, or type a message.');
      if (ready) end();
    } catch (error) { status(error.message); }
  };
  get('start').onclick = () => start();
  get('end').onclick = end;
  get('mic').onclick = () => {
    if (!mic) { serverDown = browserDown = false; return void enableMic(); }
    stopMic();
    if (!pending && !playback) idle();
  };
  get('browser').onclick = () => { browserDown = false; void enableMic(true); };
  get('interrupt').onclick = () => interrupt();
  get('speak').onchange = () => {
    if (!get('speak').checked && playback) {
      stopPlayback();
      idle();
    }
  };
  get('fastvoice').onchange = () => {
    if (privateMode) { get('fastvoice').checked = false; return; }
    try { window.localStorage.setItem('a2z-voice-fast', get('fastvoice').checked ? '1' : '0'); } catch { /* keep this page's choice */ }
    interrupt(false);
    prepareVoice(configuredTts);
    if (ready) idle();
  };
  form.onsubmit = event => {
    event.preventDefault();
    const text = get('text').value.trim();
    if (!ready || !text) return;
    get('text').value = '';
    void send({ text });
  };
  function updateClock() {
    if (!started || document.hidden) return;
    const seconds = Math.floor((Math.min(Date.now(), expires) - started) / 1000);
    get('duration').textContent = [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
    if (token && Date.now() >= expires) disconnect(launch === '' ? 'Session expired. Open a fresh Call Jose link.' : 'Session expired. Start a new call.', true, { error: true, help: 'This call link has expired. Open Call Jose from the dashboard or Slack.' });
  }
  let clock;
  function scheduleClock() {
    clearInterval(clock);
    if (document.hidden) return;
    if (ready) void audioContext?.resume?.().catch(() => {});
    void keepAwake(); // the browser drops it whenever the page is hidden
    updateClock();
    clock = setInterval(updateClock, 500);
  }
  document.addEventListener('visibilitychange', scheduleClock);
  scheduleClock();
  window.addEventListener('offline', () => { if (ready) dropped('Offline. Waiting for your connection…', { error: true, help: 'You are offline. The call comes back when your connection does.' }); });
  window.addEventListener('online', () => { retries = 0; recover(); });
  window.addEventListener('pagehide', () => { end(); kokoro?.dispose(); kokoro = null; });
  root.addEventListener('close', end);
  controls();
  // Loading is independent of the call session. A launch link is redeemed only by Start.
  if (launch !== '') void Promise.resolve(launch ? {} : getHeaders()).then(headers => request('prepare', { ...(launch ? { launch } : {}) }, { headers }))
    .then(response => { if (!closed && !ready && !connection) prepareVoice(response.tts); }).catch(() => {});
  return { start, unavailable() { closed = true; kokoro?.dispose(); kokoro = null; clearInterval(clock); document.removeEventListener('visibilitychange', scheduleClock); status('Open a fresh link from /call-a2z.', { error: true, help: 'This page needs a call link. Run /call-a2z in Slack to get one.' }); } };
}
