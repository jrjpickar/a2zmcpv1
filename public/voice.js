import { createKokoro } from './kokoro-tts.mjs';
import { isInterruption, isNoiseTranscript } from './voice-noise.mjs';
import { createChunkPlayer } from './voice-chunks.mjs';
import { createTurnJoiner } from './voice-endpoint.mjs';

const panel = `
  <h1 id="voice-title">Call Jose</h1>
  <p data-status role="status">Ready to connect</p>
  <p class="voice-meta"><span data-duration>00:00</span><span data-timings></span></p>
  <div class="voice-controls">
    <button type="button" data-start>Start call</button>
    <button type="button" data-mic disabled>Enable mic</button>
    <button type="button" data-browser hidden>Use browser recognition</button>
    <button type="button" data-interrupt disabled>Interrupt</button>
    <button type="button" data-end disabled>Hang up</button>
  </div>
  <label class="voice-option"><input type="checkbox" data-speak checked> Speak replies</label>
  <label class="voice-option"><input type="checkbox" data-fastvoice> Use fast local voice</label>
  <div class="voice-log" data-log role="log" aria-label="Conversation"></div>
  <p data-partial class="voice-meta"></p>
  <form class="voice-text">
    <label for="voice-question">Message Jose</label>
    <div><input id="voice-question" data-text maxlength="1000" enterkeyhint="send" disabled required><button disabled>Send</button></div>
  </form>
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

export function mountVoice(root, { launch, getHeaders = () => ({}), getPreset = () => 'mtd' } = {}) {
  root.insertAdjacentHTML('beforeend', panel);
  const get = name => root.querySelector('[data-' + name + ']');
  const form = root.querySelector('form');
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  try { get('fastvoice').checked = window.localStorage.getItem('a2z-voice-fast') === '1'; } catch { /* storage can be unavailable */ }
  let token, expires, started, pending, playback, mic, openingMic, connection, ready = false, vadPlaying = false, spoken = '';
  let modes = [], history = [], preset = getPreset(), kokoro = null, serverTts = false, audioContext = null;
  let voiceConfig = '', voiceState = '', configuredTts = null, closed = false;

  const status = text => { get('status').textContent = text; };
  function controls() {
    get('start').disabled = Boolean(connection) || ready || Boolean(!token && launch === '');
    get('start').textContent = ready ? 'Call connected' : token ? 'Reconnect' : 'Start call';
    get('mic').disabled = !ready || !modes.length || Boolean(openingMic);
    get('mic').textContent = mic ? 'Mute mic' : openingMic ? 'Opening mic…' : 'Enable mic';
    get('browser').hidden = !(ready && Recognition && modes.includes('browser') && modes.some(mode => mode !== 'browser'));
    get('browser').disabled = Boolean(openingMic) || mic?.type === 'browser';
    get('end').disabled = !token && !connection;
    get('interrupt').disabled = !pending && !playback;
    if (Boolean(playback) !== vadPlaying) {
      vadPlaying = Boolean(playback);
      mic?.port?.postMessage({ type: 'playback', on: vadPlaying });
    }
    get('text').disabled = form.querySelector('button').disabled = !ready;
  }
  function addLine(who, value, links = []) {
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
    const signature = JSON.stringify(config);
    if (kokoro && voiceConfig === signature) return;
    kokoro?.dispose();
    voiceConfig = signature;
    voiceState = 'Voice loading…';
    const engine = kokoro = createKokoro(config);
    engine.preload().then(() => {
      if (kokoro !== engine || closed) return;
      voiceState = 'Voice ready';
      if (ready && !pending && !playback) idle();
      else if (!ready && !connection) status('Ready to connect · Voice ready');
    }).catch(() => {
      if (kokoro !== engine) return;
      engine.dispose(); kokoro = null; voiceState = 'Using browser voice';
      if (ready && !pending && !playback) idle();
    });
  }
  async function request(action, data = {}, { headers, signal, keepalive = false, onEvent } = {}) {
    const response = await fetch(action === 'turn' ? '/api/ask' : '/api/voice', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { 'x-a2z-voice': token } : {}), ...headers },
      body: JSON.stringify({ action, ...data, ...(onEvent ? { stream: true } : {}) }), signal: AbortSignal.any([AbortSignal.timeout(action === 'turn' ? 30000 : 10000), ...(signal ? [signal] : [])]), keepalive,
    });
    if (onEvent && response.ok && response.headers.get('content-type')?.startsWith('application/x-ndjson') && response.body) return await readEvents(response, onEvent);
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error || 'Call Jose unavailable.'), { status: response.status });
    return value;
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
    if (final.type === 'error') throw Object.assign(new Error(final.error || 'Call Jose unavailable.'), { status: final.status || 503 });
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
    if (pending) {
      const { id, controller } = pending;
      pending = null;
      controller.abort();
      void request('cancel', { id }, { keepalive: true }).catch(() => {});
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
    controls();
  }
  function disconnect(message, clearToken = false) {
    ready = false;
    interrupt(false);
    stopMic();
    if (clearToken) {
      token = null;
      history = [];
      get('log').replaceChildren();
    }
    status(message);
    controls();
  }
  function end() {
    connection?.abort();
    connection = null;
    if (token) void request('end', {}, { keepalive: true }).catch(() => {});
    disconnect(launch === '' ? 'Call ended. Run /call-a2z for a new link.' : 'Call ended.', true);
    history = [];
    get('log').replaceChildren();
    get('timings').textContent = '';
    get('duration').textContent = '00:00';
    started = null;
  }
  async function start() {
    if (connection || ready || (!token && launch === '')) return;
    const controller = new AbortController();
    connection = controller;
    status(token ? 'Reconnecting…' : 'Connecting…');
    controls();
    try {
      // Populate and unlock the local speech engine during the user gesture when available.
      window.speechSynthesis?.getVoices();
      void kokoro?.unlock().catch(() => {});
      const response = token ? await request('resume', {}, { signal: controller.signal })
        : await request('start', launch ? { launch } : {}, { headers: launch ? {} : await getHeaders(), signal: controller.signal });
      if (connection !== controller) return;
      if (response.token) {
        token = response.token;
        if (launch) launch = '';
        started = Date.now();
        preset = getPreset();
      }
      expires = response.expires;
      modes = response.stt;
      serverTts = response.tts?.engine === 'server';
      if (serverTts) {
        audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
        void audioContext.resume().catch(() => {});
      }
      prepareVoice(response.tts);
      void kokoro?.unlock().catch(() => {});
      ready = true;
      idle();
    } catch (error) {
      if (connection === controller) {
        if (error.status === 401 && token) disconnect('Session expired. Start a new call.', true);
        else if (error.name === 'TimeoutError') status('Voice connection timed out. Try again.');
        else if (error instanceof TypeError) status('Network error. Try connecting again.');
        else status(error.message || 'Connection failed.');
      }
    } finally {
      if (connection === controller) connection = null;
      controls();
    }
  }

  function speak(result, at) {
    if (!get('speak').checked) return idle();
    function finished(owner, message) {
      if (playback !== owner) return;
      playback = null;
      if (message) status(message);
      else idle();
      controls();
    }
    const startTime = () => {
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
          if (playback === owner) get('timings').textContent = get('timings').textContent.replace(/ · Kokoro \d+ ms \/ \d+ ms audio/g, '') + ' · Kokoro ' + generationMs + ' ms / ' + audioMs + ' ms audio';
        },
      });
      const owner = { stop: () => job.stop() };
      playback = owner;
      status('Preparing voice…');
      job.done.then(() => finished(owner), () => {
        if (kokoro === engine) {
          engine.dispose();
          kokoro = null;
        }
        if (playback !== owner) return;
        playback = null;
        browserSpeech();
      });
      controls();
    }
    if (get('fastvoice').checked) return browserSpeech();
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
      browserSpeech();
    };
    audio.onerror = fallback;
    void audio.play().catch(fallback);
    controls();
  }

  async function send(input, at = performance.now()) {
    if (!ready) return;
    interrupt(false);
    const current = { id: crypto.randomUUID(), controller: new AbortController() };
    pending = current;
    if (input.text) addLine('You', input.text);
    status(input.audio ? 'Transcribing…' : 'Thinking…');
    get('timings').textContent = '';
    controls();
    let shown = Boolean(input.text), shownAnswer = false;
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
          pieceTiming = 'Kokoro ' + generationMs + ' ms / ' + audioMs + ' ms audio';
          if (completedResult && playback === sentenceOwner) get('timings').textContent = get('timings').textContent.replace(/ · Kokoro \d+ ms \/ \d+ ms audio/g, '') + ' · ' + pieceTiming;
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
        if (kokoro === engine) { engine.dispose(); kokoro = null; voiceState = 'Using browser voice'; }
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
      controls();
      return job;
    }
    const onEvent = event => {
      if (pending !== current) return;
      if (event.type === 'transcript' && !shown && event.text) {
        shown = true;
        addLine('You', event.text);
        status('Thinking…');
      } else if (event.type === 'answer' && event.answer && !shownAnswer) {
        shownAnswer = true;
        addLine('Jose', event.answer, event.deskLinks);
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
        chunkPlayer().add(event.audio.base64);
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
    try {
      const result = await request('turn', { id: current.id, ...input, history, preset, speak: get('speak').checked && !kokoro && !get('fastvoice').checked,
        ...(kokoro && !get('fastvoice').checked && get('speak').checked ? { textStream: true } : {}), ...(serverTts && !get('fastvoice').checked ? { audioStream: true } : {}),
      }, { signal: current.controller.signal, onEvent });
      if (pending !== current) return;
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
      if (!shownAnswer) addLine('Jose', result.answer, result.deskLinks);
      preset = result.preset;
      if (result.timings.lookupMs == null) {
        history = [...history, { role: 'user', content: result.transcript }, { role: 'assistant', content: result.answer }].slice(-6);
      }
      const { sttMs, mcpMs, reasoningMs, ttsMs, lookupMs, modelMs, storageMs } = result.timings;
      const segments = ['STT ' + sttMs + ' ms'];
      if (lookupMs != null) segments.push('Desk ' + lookupMs + ' ms', 'Model ' + modelMs + ' ms', 'Storage ' + storageMs + ' ms');
      else if (result.timings.deskMs != null) segments.push('Desk ' + result.timings.deskMs + ' ms', 'Storage ' + storageMs + ' ms');
      else if (mcpMs != null) segments.push('MCP ' + mcpMs + ' ms', 'Brain ' + reasoningMs + ' ms');
      if (ttsMs != null) segments.push('TTS ' + ttsMs + ' ms');
      if (result.ttsFirstMs != null) segments.push('TTS first piece ' + result.ttsFirstMs + ' ms');
      if (firstSoundMs != null) segments.push('First sound ' + firstSoundMs + ' ms');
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
          if (result.audioComplete === false) { status('Reply ready · Jose’s voice was interrupted'); controls(); }
          else idle();
        });
        return;
      }
      chunkJob?.stop();
      if (serverTts && !get('fastvoice').checked && get('speak').checked && !result.audio) {
        status('Reply ready · Jose’s voice is unavailable');
        controls();
        return;
      }
      speak(result, at);
    } catch (error) {
      stopAck();
      sentenceJob?.stop();
      chunkJob?.stop();
      if (pending !== current) return;
      pending = null;
      if (error.status === 401) return disconnect(error.message, true);
      if (error.name === 'TimeoutError') return disconnect('Voice request timed out. Reconnect to continue.');
      if (!error.status) return disconnect('Network error. Reconnect to continue.');
      status(error.message);
      controls();
    }
  }
  async function enableMic(forceBrowser = false) {
    if (!ready || openingMic) return;
    if (!window.isSecureContext) return status('Microphone requires a secure HTTPS connection.');
    const server = modes.some(mode => mode !== 'browser');
    const browser = (forceBrowser || !server) && modes.includes('browser') && Recognition;
    if (!server && !browser) return status('Speech recognition is unavailable. You can type a message.');
    stopMic();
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
            status('Hearing you…');
          }
          if (text && !isNoiseTranscript(text)) joiner.add(text);
        };
        recognition.onerror = event => {
          if (mic !== current || event.error === 'no-speech') return;
          stopMic();
          const problems = {
            'not-allowed': 'Microphone permission denied. Allow access or use text.',
            'audio-capture': 'No microphone found. Connect a device or use text.',
            network: 'Speech recognition network error. Try again or use text.',
          };
          status(problems[event.error] || 'Browser recognition unavailable. You can type a message.');
        };
        recognition.onend = () => {
          if (mic !== current) return;
          try { recognition.start(); } catch { stopMic(); idle(); }
        };
        recognition.start();
        mic = current;
        return idle();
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
        const resume = context.resume();
        void resume.catch(() => {});
        const setup = async () => {
          stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
          if (openingMic !== attempt) return stop();
          await resume;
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
            if (!pending && !playback) status('Hearing you…');
          } else if (data.type === 'noise') {
            if (!pending && !playback) idle();
          } else if (data.type === 'utterance') {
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
          status('Microphone disconnected. Re-enable it or use text.');
        };
        mic = current;
        idle();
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
        status(messages[error.name] || error.message);
      }
    } finally {
      clearTimeout(timer);
      if (openingMic === attempt) openingMic = null;
      controls();
    }
  }

  get('start').onclick = start;
  get('end').onclick = end;
  get('mic').onclick = () => {
    if (!mic) return void enableMic();
    stopMic();
    if (!pending && !playback) idle();
  };
  get('browser').onclick = () => void enableMic(true);
  get('interrupt').onclick = () => interrupt();
  get('speak').onchange = () => {
    if (!get('speak').checked && playback) {
      stopPlayback();
      idle();
    }
  };
  get('fastvoice').onchange = () => {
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
    if (token && Date.now() >= expires) disconnect(launch === '' ? 'Session expired. Run /call-a2z again.' : 'Session expired. Start a new call.', true);
  }
  let clock;
  function scheduleClock() {
    clearInterval(clock);
    if (document.hidden) return;
    updateClock();
    clock = setInterval(updateClock, 500);
  }
  document.addEventListener('visibilitychange', scheduleClock);
  scheduleClock();
  window.addEventListener('offline', () => { if (ready) disconnect('Offline. Reconnect when your connection returns.'); });
  window.addEventListener('pagehide', () => { end(); kokoro?.dispose(); kokoro = null; });
  root.addEventListener('close', end);
  controls();
  // Loading is independent of the call session. A launch link is redeemed only by Start.
  if (launch !== '') void request('prepare', { ...(launch ? { launch } : {}) }, { headers: getHeaders() })
    .then(response => { if (!closed && !ready && !connection) prepareVoice(response.tts); }).catch(() => {});
  return { unavailable() { closed = true; kokoro?.dispose(); kokoro = null; clearInterval(clock); document.removeEventListener('visibilitychange', scheduleClock); status('Open a fresh link from /call-a2z.'); } };
}
