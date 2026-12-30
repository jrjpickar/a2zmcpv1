// Jose's Kokoro voice from the office Mac, asked for directly by the page over Tailscale (deploy/tts).
// Same shape as createKokoro, so the page can use either. The Mac checks a short-lived pass; no key reaches the page.
import { shortPieces } from './kokoro-tts.mjs';
import { createChunkPlayer } from './voice-chunks.mjs';
import { createVoiceSwitch } from './voice-switch.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createTailnetVoice({ tailnet, tailnetBackups = [], voice }, { fetchImpl = (...args) => fetch(...args), createPlayer = createChunkPlayer, retryMs = 300, hedgeMs = 3000 } = {}) {
  const hosts = [tailnet, ...tailnetBackups], { first } = createVoiceSwitch(hosts);
  let context = null, loaded = null, passes = new Map(), acknowledgement = null;
  const closing = new AbortController();

  function preload() {
    return loaded ??= (async () => {
      // Ready when one of them is. The first sentence finds out about the others.
      await Promise.any(hosts.map(async host => {
        const response = await fetchImpl(host + '/health', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([closing.signal, AbortSignal.timeout(2500)]) });
        if (!response.ok || !(await response.json()).ok) throw new Error('Office voice is not ready.');
      }));
    })();
  }

  async function unlock() {
    const AudioEngine = window.AudioContext || window.webkitAudioContext;
    if (!AudioEngine) throw new Error('Browser audio is unavailable.');
    context ??= new AudioEngine();
    await context.resume();
  }

  // playing: how long earlier words still sound. The next piece may take that much longer before anyone hears a gap.
  async function synthesize(text, signal, playing = 0) {
    const limit = AbortSignal.any([signal, closing.signal, AbortSignal.timeout(Math.min(10000 + Math.floor(playing), 25000))]);
    const make = async (host, stop) => {
      const response = await fetchImpl(host + '/', {
        method: 'POST', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (passes.get(host) || '') },
        body: JSON.stringify({ text, voice }), signal: stop,
      });
      if (!response.ok) throw Object.assign(new Error('Office voice failed (' + response.status + ').'), { busy: response.status === 503 });
      const audio = await response.arrayBuffer();
      return { audio, playMs: Math.max(0, (audio.byteLength - 44) / 48) };
    };
    for (let attempt = 0; ; attempt++) {
      try { return (await first(make, { signal: limit, hedgeMs: Math.max(hedgeMs, playing) })).audio; }
      catch (error) {
        // Every computer said no. When the last one was busy, wait briefly, twice at most. A short network break is asked again once.
        // A timeout or a stop is not.
        if (limit.aborted || attempt >= (error?.busy ? 2 : error?.name === 'TypeError' ? 1 : 0)) throw error;
        await wait(retryMs);
        limit.throwIfAborted();
      }
    }
  }

  function setPass(value, backups = []) {
    passes = new Map(hosts.map((host, i) => [host, (i ? backups[i - 1] : value) || '']));
    if (value && !acknowledgement) synthesize('One moment.', closing.signal).then(audio => { acknowledgement = audio; }).catch(() => {});
  }

  function stream({ onStart, onChunk } = {}) {
    const controller = new AbortController();
    const pieces = [];
    let ended = false, stopped = false, player = null, playsUntil = 0, wake = () => {};
    const done = (async () => {
      await Promise.all([unlock(), preload()]);
      if (stopped) return;
      player = createPlayer({ context, onStart });
      try {
        // One piece at a time: the Mac makes speech serially, so asking ahead would only take another caller's place.
        for (;;) {
          while (!pieces.length && !ended && !stopped) await new Promise(resolve => { wake = resolve; });
          if (stopped || !pieces.length) break;
          const started = performance.now();
          const audio = await synthesize(pieces.shift(), controller.signal, Math.max(0, playsUntil - started));
          if (stopped) break;
          // 24 kHz mono 16-bit WAV: 48 bytes a millisecond after the 44 byte header.
          const audioMs = Math.round((audio.byteLength - 44) / 48);
          playsUntil = Math.max(performance.now(), playsUntil) + audioMs;
          player.add(audio);
          onChunk?.({ generationMs: Math.round(performance.now() - started), audioMs });
        }
        player.end();
        await player.done;
      } catch (error) {
        if (stopped) return;
        // Let words already queued finish, so a failure never cuts one in half.
        player.end();
        await player.done;
        throw error;
      }
    })();
    void done.catch(() => {});
    return {
      done,
      add(text) { if (!stopped && !ended) { pieces.push(...shortPieces(text)); wake(); } },
      end() { ended = true; wake(); },
      stop() { stopped = true; controller.abort(); player?.stop(); wake(); },
    };
  }

  function speak(text, options) {
    const job = stream(options);
    job.add(text);
    job.end();
    return job;
  }

  // Only the ready-made clip. Making one now would delay the answer.
  function ack() {
    if (!acknowledgement || !context) return { done: Promise.resolve(), stop() {} };
    const player = createPlayer({ context });
    player.add(acknowledgement.slice(0));
    player.end();
    return { done: player.done, stop: () => player.stop() };
  }

  function dispose() {
    closing.abort();
    void context?.close().catch(() => {});
    context = null;
  }

  return { where: ' (office voice)', preload, unlock, setPass, speak, stream, ack, dispose };
}
