// Gapless playback of streamed speech pieces (wav or mp3, as base64 or an ArrayBuffer). Pieces may arrive any time; they play in order.
export function createChunkPlayer({ context, onStart = () => {} }) {
  let next = 0, ended = false, stopped = false, started = false, chain = Promise.resolve(), pending = 0, finish;
  const sources = new Set();
  const done = new Promise(resolve => { finish = resolve; });
  const settle = () => { if ((ended || stopped) && !pending && !sources.size) finish(); };
  function add(audio, { skip = false } = {}) {
    if (stopped || skip) return;
    pending++;
    chain = chain.then(async () => {
      if (stopped) return;
      const bytes = typeof audio === 'string' ? Uint8Array.from(atob(audio), char => char.charCodeAt(0)).buffer : audio;
      const buffer = await context.decodeAudioData(bytes);
      if (stopped) return;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const at = Math.max(context.currentTime + 0.03, next);
      source.start(at);
      next = at + buffer.duration;
      sources.add(source);
      source.onended = () => { sources.delete(source); settle(); };
      if (!started) { started = true; onStart(); }
    }).catch(() => {}).finally(() => { pending--; settle(); });
  }
  return {
    add,
    end() { ended = true; settle(); },
    stop() {
      stopped = true;
      for (const source of sources) { try { source.stop(); } catch { /* already stopped */ } }
      sources.clear();
      settle();
    },
    get started() { return started; },
    done,
  };
}
