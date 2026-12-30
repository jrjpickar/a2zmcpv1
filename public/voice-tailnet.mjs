// Jose's Kokoro voice from the office Mac, asked for directly by the page over Tailscale (deploy/tts).
// Same shape as createKokoro, so the page can use either. The Mac checks a short-lived pass; no key reaches the page.
import { shortPieces } from './kokoro-tts.mjs';
import { createChunkPlayer } from './voice-chunks.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createTailnetVoice({ tailnet, voice }, { fetchImpl = (...args) => fetch(...args), createPlayer = createChunkPlayer, retryMs = 300 } = {}) {
  let context = null, loaded = null, pass = '', acknowledgement = null;
  const closing = new AbortController();

  function preload() {
    return loaded ??= (async () => {
      const response = await fetchImpl(tailnet + '/health', { cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([closing.signal, AbortSignal.timeout(2500)]) });
      if (!response.ok || !(await response.json()).ok) throw new Error('Office voice is not ready.');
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
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await fetchImpl(tailnet + '/', {
          method: 'POST', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + pass },
          body: JSON.stringify({ text, voice }), signal: AbortSignal.any([signal, closing.signal, AbortSignal.timeout(Math.min(10000 + Math.floor(playing), 25000))]),
        });
      } catch (error) {
        // A short network break is asked again once. A timeout or a stop is not.
        if (error?.name !== 'TypeError' || attempt) throw error;
        await wait(retryMs);
        signal.throwIfAborted();
        continue;
      }
      if (response.ok) return response.arrayBuffer();
      // Another caller is being served. Wait briefly, twice at most.
      if (response.status !== 503 || attempt === 2) throw new Error('Office voice failed (' + response.status + ').');
      await wait(retryMs);
      signal.throwIfAborted();
    }
  }

  function setPass(value) {
    pass = value || '';
    if (pass && !acknowledgement) synthesize('One moment.', closing.signal).then(audio => { acknowledgement = audio; }).catch(() => {});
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

  return { where: ' (office Mac)', preload, unlock, setPass, speak, stream, ack, dispose };
}
